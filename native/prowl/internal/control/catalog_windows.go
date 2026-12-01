package control

import (
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Catalog signatures: a file Windows ships is often signed by listing its hash
// in a signed security catalog (.cat) rather than by carrying a signature. The
// catalog administrator finds the catalog for a hash, WinVerifyTrust checks the
// file as a member of that catalog, and the publisher is the catalog's signer.

var (
	procCryptCATAdminAcquireContext2         = wintrust.NewProc("CryptCATAdminAcquireContext2")
	procCryptCATAdminCalcHashFromFileHandle2 = wintrust.NewProc("CryptCATAdminCalcHashFromFileHandle2")
	procCryptCATAdminEnumCatalogFromHash     = wintrust.NewProc("CryptCATAdminEnumCatalogFromHash")
	procCryptCATCatalogInfoFromContext       = wintrust.NewProc("CryptCATCatalogInfoFromContext")
	procCryptCATAdminReleaseCatalogContext   = wintrust.NewProc("CryptCATAdminReleaseCatalogContext")
	procCryptCATAdminReleaseContext          = wintrust.NewProc("CryptCATAdminReleaseContext")
)

const (
	wtdChoiceCatalog            = 2
	certQueryContentPKCS7Signed = 0x100
)

// catalogInfo mirrors CATALOG_INFO.
type catalogInfo struct {
	Size        uint32
	CatalogFile [windows.MAX_PATH]uint16
}

// winTrustCatalogInfo mirrors WINTRUST_CATALOG_INFO.
type winTrustCatalogInfo struct {
	Size                 uint32
	CatalogVersion       uint32
	CatalogFilePath      *uint16
	MemberTag            *uint16
	MemberFilePath       *uint16
	MemberFile           uintptr
	CalculatedFileHash   *byte
	CalculatedFileHashSz uint32
	CatalogContext       uintptr
	CatAdmin             uintptr
}

// winTrustCatalogData is WINTRUST_DATA with the union holding the catalog
// choice; the layout is winTrustData's.
type winTrustCatalogData struct {
	Size               uint32
	PolicyCallbackData uintptr
	SIPClientData      uintptr
	UIChoice           uint32
	RevocationChecks   uint32
	UnionChoice        uint32
	Catalog            *winTrustCatalogInfo
	StateAction        uint32
	StateData          uintptr
	URLReference       *uint16
	ProvFlags          uint32
	UIContext          uint32
	SignatureSettings  uintptr
}

// catalogSignerName names the publisher of the catalog that validly lists the
// file, or "" when no installed catalog lists it.
func catalogSignerName(path string) string {
	// Current catalogs list SHA-256 hashes; older ones SHA-1.
	for _, algorithm := range []string{"SHA256", "SHA1"} {
		if name, err := catalogSigner(path, algorithm); err == nil && name != "" {
			return name
		}
	}
	return ""
}

func catalogSigner(path, algorithm string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	algorithmName, err := windows.UTF16PtrFromString(algorithm)
	if err != nil {
		return "", err
	}
	var admin uintptr
	if ok, _, callErr := procCryptCATAdminAcquireContext2.Call(uintptr(unsafe.Pointer(&admin)), 0, uintptr(unsafe.Pointer(algorithmName)), 0, 0); ok == 0 {
		return "", callErr
	}
	defer procCryptCATAdminReleaseContext.Call(admin, 0)

	var size uint32
	procCryptCATAdminCalcHashFromFileHandle2.Call(admin, file.Fd(), uintptr(unsafe.Pointer(&size)), 0, 0)
	if size == 0 || size > 64 {
		return "", errors.New("the file's catalog hash could not be computed")
	}
	hash := make([]byte, size)
	if ok, _, callErr := procCryptCATAdminCalcHashFromFileHandle2.Call(admin, file.Fd(), uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&hash[0])), 0); ok == 0 {
		return "", callErr
	}
	catalog, _, _ := procCryptCATAdminEnumCatalogFromHash.Call(admin, uintptr(unsafe.Pointer(&hash[0])), uintptr(size), 0, 0)
	if catalog == 0 {
		return "", errors.New("no installed catalog lists the file")
	}
	defer procCryptCATAdminReleaseCatalogContext.Call(admin, catalog, 0)
	info := catalogInfo{Size: uint32(unsafe.Sizeof(catalogInfo{}))}
	if ok, _, callErr := procCryptCATCatalogInfoFromContext.Call(catalog, uintptr(unsafe.Pointer(&info)), 0); ok == 0 {
		return "", callErr
	}

	// The file must verify as a member of that catalog, not merely share it.
	tag, err := windows.UTF16PtrFromString(strings.ToUpper(hex.EncodeToString(hash)))
	if err != nil {
		return "", err
	}
	memberPath, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	member := winTrustCatalogInfo{
		Size:                 uint32(unsafe.Sizeof(winTrustCatalogInfo{})),
		CatalogFilePath:      &info.CatalogFile[0],
		MemberTag:            tag,
		MemberFilePath:       memberPath,
		MemberFile:           file.Fd(),
		CalculatedFileHash:   &hash[0],
		CalculatedFileHashSz: size,
		CatAdmin:             admin,
	}
	data := winTrustCatalogData{
		Size:             uint32(unsafe.Sizeof(winTrustCatalogData{})),
		UIChoice:         wtdUINone,
		RevocationChecks: wtdRevokeNone,
		UnionChoice:      wtdChoiceCatalog,
		Catalog:          &member,
		StateAction:      wtdStateActionVerify,
	}
	status, _, _ := procWinVerifyTrust.Call(0, uintptr(unsafe.Pointer(&genericVerifyV2)), uintptr(unsafe.Pointer(&data)))
	data.StateAction = wtdStateActionClose
	_, _, _ = procWinVerifyTrust.Call(0, uintptr(unsafe.Pointer(&genericVerifyV2)), uintptr(unsafe.Pointer(&data)))
	if code := int32(status); code != 0 {
		return "", errors.New(trustFailure(code))
	}

	var name string
	err = withSignerCertificateOf(&info.CatalogFile[0], certQueryContentPKCS7Signed, func(certificate uintptr) error {
		count, _, _ := procCertGetNameStringW.Call(certificate, certNameSimpleDisplay, 0, 0, 0, 0)
		if count <= 1 {
			return errors.New("the catalog's signer names no subject")
		}
		buffer := make([]uint16, count)
		procCertGetNameStringW.Call(certificate, certNameSimpleDisplay, 0, 0, uintptr(unsafe.Pointer(&buffer[0])), count)
		name = strings.TrimSpace(windows.UTF16ToString(buffer))
		return nil
	})
	return name, err
}
