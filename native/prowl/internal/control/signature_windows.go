//go:build windows

package control

import (
	"errors"
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The Windows half of executable-signature enforcement. WinVerifyTrust asks the
// operating system's own Authenticode policy whether a file is validly signed;
// the signer's certificate thumbprint is then read from the file's embedded
// PKCS#7 and compared with the identities the daemon was configured to accept.
//
// Doing this through the platform's verification is deliberate: it honours the
// same trust settings, revocation policy and chain rules that Windows uses to
// decide whether to run the file at all, instead of a private check that could
// disagree with the operating system. The one thing it does not do is trust a
// signature merely because the chain validates — the policy still names the
// signer, so a valid signature by another vendor is refused.

var (
	wintrust                              = windows.NewLazySystemDLL("wintrust.dll")
	crypt32                               = windows.NewLazySystemDLL("crypt32.dll")
	procWinVerifyTrust                    = wintrust.NewProc("WinVerifyTrust")
	procCryptQueryObject                  = crypt32.NewProc("CryptQueryObject")
	procCryptMsgGetParam                  = crypt32.NewProc("CryptMsgGetParam")
	procCryptMsgClose                     = crypt32.NewProc("CryptMsgClose")
	procCertFindCertificateInStore        = crypt32.NewProc("CertFindCertificateInStore")
	procCertFreeCertificateContext        = crypt32.NewProc("CertFreeCertificateContext")
	procCertGetCertificateContextProperty = crypt32.NewProc("CertGetCertificateContextProperty")
	procCertCloseStore                    = crypt32.NewProc("CertCloseStore")
	procCertGetNameStringW                = crypt32.NewProc("CertGetNameStringW")
)

// WinVerifyTrust's action GUID for the generic Authenticode verification.
var genericVerifyV2 = windows.GUID{
	Data1: 0x00AAC56B,
	Data2: 0xCD44,
	Data3: 0x11D0,
	Data4: [8]byte{0x8C, 0xC2, 0x00, 0xC0, 0x4F, 0xC2, 0x95, 0xEE},
}

const (
	wtdUINone            = 2
	wtdRevokeNone        = 0
	wtdChoiceFile        = 1
	wtdStateActionVerify = 1
	wtdStateActionClose  = 2

	certQueryObjectFile              = 1
	certQueryContentPKCS7SignedEmbed = 0x400
	certQueryFormatBinary            = 0x2
	cmsgSignerCertInfoParam          = 7
	x509AsnEncoding                  = 0x1
	pkcs7AsnEncoding                 = 0x10000
	certFindSubjectCert              = 0x000b0000
	certHashPropID                   = 3
)

// winTrustFileInfo mirrors WINTRUST_FILE_INFO.
type winTrustFileInfo struct {
	Size         uint32
	FilePath     *uint16
	FileHandle   uintptr
	KnownSubject *windows.GUID
}

// winTrustData mirrors WINTRUST_DATA. The union is represented by its only
// member this code uses, the file choice.
type winTrustData struct {
	Size               uint32
	PolicyCallbackData uintptr
	SIPClientData      uintptr
	UIChoice           uint32
	RevocationChecks   uint32
	UnionChoice        uint32
	File               *winTrustFileInfo
	StateAction        uint32
	StateData          uintptr
	URLReference       *uint16
	ProvFlags          uint32
	UIContext          uint32
	SignatureSettings  uintptr
}

// verifyPeerExecutable runs WinVerifyTrust over the peer's image and reads the
// signer's thumbprint. A path that cannot be read, an unsigned file, or a
// signature Windows does not trust is an invalid verdict with a reason.
func verifyPeerExecutable(path string) SignatureVerdict {
	if strings.TrimSpace(path) == "" {
		return SignatureVerdict{Checked: true, Reason: "the connecting process's executable path could not be read"}
	}
	pointer, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return SignatureVerdict{Checked: true, Reason: fmt.Sprintf("the executable path %q is not a valid Windows path: %v", path, err)}
	}
	file := winTrustFileInfo{Size: uint32(unsafe.Sizeof(winTrustFileInfo{})), FilePath: pointer}
	data := winTrustData{
		Size:             uint32(unsafe.Sizeof(winTrustData{})),
		UIChoice:         wtdUINone,
		RevocationChecks: wtdRevokeNone,
		UnionChoice:      wtdChoiceFile,
		File:             &file,
		StateAction:      wtdStateActionVerify,
	}
	status, _, _ := procWinVerifyTrust.Call(0, uintptr(unsafe.Pointer(&genericVerifyV2)), uintptr(unsafe.Pointer(&data)))
	// Release the verification state whatever the outcome; leaking it in a
	// service that verifies every connection would grow without bound.
	data.StateAction = wtdStateActionClose
	_, _, _ = procWinVerifyTrust.Call(0, uintptr(unsafe.Pointer(&genericVerifyV2)), uintptr(unsafe.Pointer(&data)))

	if code := int32(status); code != 0 {
		return SignatureVerdict{Checked: true, Reason: trustFailure(code)}
	}
	signer, err := signingThumbprint(pointer)
	if err != nil {
		// The signature is valid but the signer could not be read. That is enough
		// for a policy with no identity list, and never enough for one that names
		// an identity — permits() refuses an empty signer in that case.
		return SignatureVerdict{Checked: true, Valid: true, Reason: "the signature is valid, but its signer could not be read: " + err.Error()}
	}
	return SignatureVerdict{Checked: true, Valid: true, Signer: signer}
}

// signingThumbprint reads the SHA-1 thumbprint of the certificate that signed a
// file, in the hex form `certutil -hashfile` prints. It asks the file's own
// PKCS#7 signer set, not the whole certificate store, so a co-installed
// certificate cannot stand in for the signer.
func signingThumbprint(path *uint16) (string, error) {
	var thumbprint string
	err := withSignerCertificate(path, func(context uintptr) error {
		var hashSize uint32
		if ok, _, _ := procCertGetCertificateContextProperty.Call(context, certHashPropID, 0, uintptr(unsafe.Pointer(&hashSize))); ok == 0 || hashSize == 0 {
			return errors.New("the signer's certificate has no thumbprint")
		}
		hash := make([]byte, hashSize)
		if ok, _, _ := procCertGetCertificateContextProperty.Call(context, certHashPropID, uintptr(unsafe.Pointer(&hash[0])), uintptr(unsafe.Pointer(&hashSize))); ok == 0 {
			return errors.New("reading the signer's certificate thumbprint failed")
		}
		var builder strings.Builder
		for _, octet := range hash[:hashSize] {
			fmt.Fprintf(&builder, "%02X", octet)
		}
		thumbprint = builder.String()
		return nil
	})
	return thumbprint, err
}

// certNameSimpleDisplay is CERT_NAME_SIMPLE_DISPLAY_TYPE: the subject's
// common name, or its organisation when it has none — the publisher name
// Windows itself shows in a file's signature properties.
const certNameSimpleDisplay = 4

// signerDisplayName reads the publisher name of the certificate that signed a
// file, from the file's own signer set.
func signerDisplayName(path *uint16) (string, error) {
	var name string
	err := withSignerCertificate(path, func(context uintptr) error {
		size, _, _ := procCertGetNameStringW.Call(context, certNameSimpleDisplay, 0, 0, 0, 0)
		if size <= 1 {
			return errors.New("the signer's certificate names no subject")
		}
		buffer := make([]uint16, size)
		procCertGetNameStringW.Call(context, certNameSimpleDisplay, 0, 0, uintptr(unsafe.Pointer(&buffer[0])), size)
		name = strings.TrimSpace(windows.UTF16ToString(buffer))
		if name == "" {
			return errors.New("the signer's certificate names no subject")
		}
		return nil
	})
	return name, err
}

// SignerName names the publisher whose valid, trusted signature an executable
// carries, or "" for an unsigned file, a signature Windows does not trust, or
// a file that cannot be read. It is what process attribution records as a
// process's signer.
func SignerName(path string) string {
	pointer, err := windows.UTF16PtrFromString(path)
	if err != nil || strings.TrimSpace(path) == "" {
		return ""
	}
	if verdict := verifyPeerExecutable(path); verdict.Valid {
		if name, err := signerDisplayName(pointer); err == nil {
			return name
		}
		return ""
	}
	// Most of what Windows itself ships is signed through a security catalog,
	// not an embedded signature: the file's hash is listed in a signed .cat.
	return catalogSignerName(path)
}

// withSignerCertificate finds the certificate that signed a file in the
// file's own PKCS#7 signer set and hands its context to use, freeing it after.
func withSignerCertificate(path *uint16, use func(context uintptr) error) error {
	return withSignerCertificateOf(path, certQueryContentPKCS7SignedEmbed, use)
}

// withSignerCertificateOf is withSignerCertificate for a file of the given
// CERT_QUERY content kinds: an image's embedded signature, or a catalog.
func withSignerCertificateOf(path *uint16, content uintptr, use func(context uintptr) error) error {
	var encodingType, contentType, formatType uint32
	var store, message uintptr
	ok, _, callErr := procCryptQueryObject.Call(
		certQueryObjectFile,
		uintptr(unsafe.Pointer(path)),
		content,
		certQueryFormatBinary,
		0,
		uintptr(unsafe.Pointer(&encodingType)),
		uintptr(unsafe.Pointer(&contentType)),
		uintptr(unsafe.Pointer(&formatType)),
		uintptr(unsafe.Pointer(&store)),
		uintptr(unsafe.Pointer(&message)),
		0,
	)
	if ok == 0 {
		return fmt.Errorf("reading the file's signature: %w", callErr)
	}
	defer procCertCloseStore.Call(store, 0)
	defer procCryptMsgClose.Call(message)

	// The signer's CERT_INFO is passed straight back to the certificate lookup,
	// so its contents are never interpreted here.
	var size uint32
	if ok, _, callErr = procCryptMsgGetParam.Call(message, cmsgSignerCertInfoParam, 0, 0, uintptr(unsafe.Pointer(&size))); ok == 0 {
		return fmt.Errorf("reading the signer size: %w", callErr)
	}
	if size == 0 {
		return errors.New("the signed file carries no signer")
	}
	info := make([]byte, size)
	if ok, _, callErr = procCryptMsgGetParam.Call(message, cmsgSignerCertInfoParam, 0, uintptr(unsafe.Pointer(&info[0])), uintptr(unsafe.Pointer(&size))); ok == 0 {
		return fmt.Errorf("reading the signer: %w", callErr)
	}
	context, _, _ := procCertFindCertificateInStore.Call(store, x509AsnEncoding|pkcs7AsnEncoding, 0, certFindSubjectCert, uintptr(unsafe.Pointer(&info[0])), 0)
	if context == 0 {
		return errors.New("the signer's certificate is not in the file's own store")
	}
	defer procCertFreeCertificateContext.Call(context)
	return use(context)
}

// trustFailure turns WinVerifyTrust's HRESULT into a sentence. Only the common
// cases are named; anything else keeps its code so a support report has a value
// to search for.
func trustFailure(code int32) string {
	switch uint32(code) {
	case 0x800B0100:
		return "the executable is not signed"
	case 0x800B0003:
		return "the executable's signature has an unknown subject form"
	case 0x800B0101:
		return "the executable's signature has expired"
	case 0x800B0109:
		return "the executable is signed, but its certificate chain is not trusted on this machine"
	case 0x80096004:
		return "the executable's signature does not cover the file"
	case 0x800B010A:
		return "the executable's certificate chain could not be built"
	}
	return fmt.Sprintf("WinVerifyTrust rejected the executable's signature (0x%08X)", uint32(code))
}
