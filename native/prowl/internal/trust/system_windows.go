//go:build windows

package trust

import (
	"context"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// windowsStore is the LocalMachine Root store: the roots every account on the
// machine trusts, and the store Chromium, Edge and the system TLS stack read.
type windowsStore struct {
	// storeName is the system store's name; Root outside tests.
	storeName string
	// location is CERT_SYSTEM_STORE_LOCAL_MACHINE outside tests.
	location uint32
	label    string
}

func platformSystem() system {
	return windowsStore{storeName: "ROOT", location: windows.CERT_SYSTEM_STORE_LOCAL_MACHINE, label: `LocalMachine\Root`}
}

func (s windowsStore) name() string { return s.label }

// open opens the store for writing. LocalMachine requires administrator
// rights, which is the point: the elevated command is the only writer.
func (s windowsStore) open() (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(s.storeName)
	if err != nil {
		return 0, err
	}
	store, err := windows.CertOpenStore(windows.CERT_STORE_PROV_SYSTEM, 0, 0,
		s.location|windows.CERT_STORE_OPEN_EXISTING_FLAG, uintptr(unsafe.Pointer(name)))
	if err != nil {
		return 0, fmt.Errorf("trust: opening the %s store: %w", s.label, err)
	}
	return store, nil
}

func (s windowsStore) add(_ context.Context, certificate Certificate) (string, error) {
	store, err := s.open()
	if err != nil {
		return "", err
	}
	defer windows.CertCloseStore(store, 0)
	der := certificate.Cert.Raw
	created, err := windows.CertCreateCertificateContext(windows.X509_ASN_ENCODING|windows.PKCS_7_ASN_ENCODING, &der[0], uint32(len(der)))
	if err != nil {
		return "", fmt.Errorf("trust: preparing the certificate: %w", err)
	}
	defer windows.CertFreeCertificateContext(created)
	if err := windows.CertAddCertificateContextToStore(store, created, windows.CERT_STORE_ADD_REPLACE_EXISTING, nil); err != nil {
		return "", fmt.Errorf("trust: adding the certificate to %s: %w", s.label, err)
	}
	return "", nil
}

func (s windowsStore) remove(_ context.Context, entry Entry) error {
	store, err := s.open()
	if err != nil {
		return err
	}
	defer windows.CertCloseStore(store, 0)
	// Collect first, delete after: deleting frees the context the enumeration
	// would continue from.
	var matches []*windows.CertContext
	var current *windows.CertContext
	for {
		current, err = windows.CertEnumCertificatesInStore(store, current)
		if err != nil || current == nil {
			break
		}
		if matchesEntry(current, entry) {
			matches = append(matches, windows.CertDuplicateCertificateContext(current))
		}
	}
	for _, match := range matches {
		// CertDeleteCertificateFromStore frees the context it is given, success
		// or not.
		if err := windows.CertDeleteCertificateFromStore(match); err != nil {
			return fmt.Errorf("trust: removing %s from %s: %w", entry.Thumbprint, s.label, err)
		}
	}
	return nil
}

func (s windowsStore) contains(_ context.Context, entry Entry) (bool, error) {
	store, err := s.open()
	if err != nil {
		return false, err
	}
	defer windows.CertCloseStore(store, 0)
	var current *windows.CertContext
	for {
		current, err = windows.CertEnumCertificatesInStore(store, current)
		if err != nil || current == nil {
			return false, nil
		}
		if matchesEntry(current, entry) {
			windows.CertFreeCertificateContext(current)
			return true, nil
		}
	}
}

// matchesEntry compares the store's DER with the recorded fingerprint. The DER
// is the certificate's identity; names can be duplicated by anyone.
func matchesEntry(context *windows.CertContext, entry Entry) bool {
	if context.EncodedCert == nil || context.Length == 0 {
		return false
	}
	der := unsafe.Slice(context.EncodedCert, context.Length)
	return fingerprintOf(der) == entry.Fingerprint
}
