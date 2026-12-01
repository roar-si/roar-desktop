// Package trust places Roar's certificate authority in the machine's trust
// store, and removes it again.
//
// It is the per-machine counterpart of the control plane's per-user trust: the
// Windows LocalMachine Root store, the macOS System keychain, and the Linux
// system CA bundle. Placing a root that every account on the machine trusts is
// an administrator's decision, so this package is driven by the elevated
// `roar-prowl trust` command, run on the person's explicit action through the
// platform's elevation prompt. It is deliberately not a control-channel method:
// the channel admits every account the install names, and a standard account
// must not be able to make the whole machine trust a root it chose.
//
// Two rules hold everywhere:
//
//   - Only Roar's authority is accepted: a self-signed CA certificate whose
//     subject is Roar's. The command is not a general-purpose root installer.
//   - Every placement is recorded, and removal acts on the record. Uninstalling
//     the helper removes exactly the authorities this package placed and nothing
//     else in the store, whatever their names.
package trust

import (
	"bytes"
	"context"
	"crypto/sha1" //nolint:gosec // the Windows store and the macOS keychain address certificates by SHA-1 thumbprint; it is an identifier here, not a security decision
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// AuthorityName is the subject common name of Roar's certificate authority, as
// the control plane's CertificateAuthority creates it.
const AuthorityName = "Roar Network CA"

// RecordName is the file in the state directory that lists what was placed.
const RecordName = "trust.json"

// maxCertificatePEM bounds the input. A CA certificate is a few kilobytes; the
// bound keeps a mistaken path from being read into memory whole.
const maxCertificatePEM = 64 << 10

// ErrNotRoarAuthority means the certificate offered is not Roar's authority.
var ErrNotRoarAuthority = errors.New("trust: the certificate is not Roar's certificate authority")

// Entry is one authority placed in the system store.
type Entry struct {
	// Fingerprint is the SHA-256 of the certificate's DER, lowercase hex.
	Fingerprint string `json:"fingerprint"`
	// Thumbprint is the SHA-1 of the DER, uppercase hex: the identifier the
	// Windows store and the macOS keychain use.
	Thumbprint string `json:"thumbprint"`
	Subject    string `json:"subject"`
	// Store names where it was placed, such as "LocalMachine\\Root".
	Store string `json:"store"`
	// Location is the file that carries it, on platforms whose store is a
	// directory of files. Empty elsewhere.
	Location    string    `json:"location,omitempty"`
	NotAfter    time.Time `json:"notAfter"`
	InstalledAt time.Time `json:"installedAt"`
	// Certificate is the authority's PEM. It is public, and removal on macOS
	// needs the certificate itself to clear its trust settings.
	Certificate string `json:"certificate,omitempty"`
	// Present is whether the store still holds it, filled by List.
	Present bool `json:"present"`
}

// Certificate is a validated authority ready to place.
type Certificate struct {
	Cert *x509.Certificate
	// PEM is the canonical encoding written to stores that take files.
	PEM         []byte
	Fingerprint string
	Thumbprint  string
}

// system is one platform's store.
type system interface {
	// name is the store's human name, recorded in each Entry.
	name() string
	// add places the certificate and returns the file it lives in, if any.
	add(ctx context.Context, certificate Certificate) (location string, err error)
	// remove takes it out. Removing an absent certificate is not an error.
	remove(ctx context.Context, entry Entry) error
	// contains reports whether the store holds it now.
	contains(ctx context.Context, entry Entry) (bool, error)
}

// Store is the machine's trust store plus the record of what Roar placed in it.
type Store struct {
	mu     sync.Mutex
	record string
	system system
	now    func() time.Time
}

// New returns the platform's store, recording placements in stateDir.
func New(stateDir string) *Store {
	return &Store{record: filepath.Join(stateDir, RecordName), system: platformSystem(), now: time.Now}
}

// Parse validates that text is exactly one PEM certificate that is Roar's
// self-signed authority.
func Parse(text []byte) (Certificate, error) {
	if len(text) > maxCertificatePEM {
		return Certificate{}, fmt.Errorf("trust: the certificate file is larger than %d bytes", maxCertificatePEM)
	}
	block, rest := pem.Decode(text)
	if block == nil || block.Type != "CERTIFICATE" {
		return Certificate{}, errors.New("trust: the file does not hold a PEM certificate")
	}
	if extra, _ := pem.Decode(rest); extra != nil {
		return Certificate{}, errors.New("trust: the file holds more than one PEM block; give the authority alone")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return Certificate{}, fmt.Errorf("trust: the certificate does not parse: %w", err)
	}
	if !cert.BasicConstraintsValid || !cert.IsCA {
		return Certificate{}, fmt.Errorf("%w: it is not a CA certificate", ErrNotRoarAuthority)
	}
	if cert.Subject.CommonName != AuthorityName {
		return Certificate{}, fmt.Errorf("%w: its subject is %q, not %q", ErrNotRoarAuthority, cert.Subject.CommonName, AuthorityName)
	}
	if !bytes.Equal(cert.RawSubject, cert.RawIssuer) {
		return Certificate{}, fmt.Errorf("%w: it is not self-issued", ErrNotRoarAuthority)
	}
	if err := cert.CheckSignatureFrom(cert); err != nil {
		return Certificate{}, fmt.Errorf("%w: it is not self-signed: %v", ErrNotRoarAuthority, err)
	}
	thumb := sha1.Sum(cert.Raw) //nolint:gosec // identifier, see the import
	return Certificate{
		Cert:        cert,
		PEM:         pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw}),
		Fingerprint: fingerprintOf(cert.Raw),
		Thumbprint:  strings.ToUpper(hex.EncodeToString(thumb[:])),
	}, nil
}

// ParseFile reads and validates a certificate file.
func ParseFile(path string) (Certificate, error) {
	file, err := os.Open(path)
	if err != nil {
		return Certificate{}, fmt.Errorf("trust: opening %s: %w", path, err)
	}
	defer file.Close()
	text, err := io.ReadAll(io.LimitReader(file, maxCertificatePEM+1))
	if err != nil {
		return Certificate{}, fmt.Errorf("trust: reading %s: %w", path, err)
	}
	return Parse(text)
}

// Install places the authority and records it. Installing one already placed
// re-places it, which repairs a store someone edited by hand.
func (s *Store) Install(ctx context.Context, certificate Certificate) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := s.load()
	if err != nil {
		return Entry{}, err
	}
	location, err := s.system.add(ctx, certificate)
	if err != nil {
		return Entry{}, err
	}
	entry := Entry{
		Fingerprint: certificate.Fingerprint,
		Thumbprint:  certificate.Thumbprint,
		Subject:     certificate.Cert.Subject.String(),
		Store:       s.system.name(),
		Location:    location,
		NotAfter:    certificate.Cert.NotAfter.UTC(),
		InstalledAt: s.now().UTC(),
		Certificate: string(certificate.PEM),
		Present:     true,
	}
	kept := entries[:0]
	for _, existing := range entries {
		if existing.Fingerprint != entry.Fingerprint {
			kept = append(kept, existing)
		}
	}
	kept = append(kept, entry)
	if err := s.save(kept); err != nil {
		// The store holds it but the record does not: take it back out so an
		// uninstall cannot miss it later.
		_ = s.system.remove(ctx, entry)
		return Entry{}, err
	}
	return entry, nil
}

// Uninstall removes one authority. An authority the record does not list is
// removed from the store too when it is Roar's — the person asked for exactly
// this certificate — and the result says it was not recorded.
func (s *Store) Uninstall(ctx context.Context, certificate Certificate) (Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := s.load()
	if err != nil {
		return Entry{}, err
	}
	target := Entry{
		Fingerprint: certificate.Fingerprint,
		Thumbprint:  certificate.Thumbprint,
		Subject:     certificate.Cert.Subject.String(),
		Store:       s.system.name(),
		NotAfter:    certificate.Cert.NotAfter.UTC(),
		Certificate: string(certificate.PEM),
	}
	kept := entries[:0]
	for _, existing := range entries {
		if existing.Fingerprint == target.Fingerprint {
			target = existing
			if target.Certificate == "" {
				target.Certificate = string(certificate.PEM)
			}
			continue
		}
		kept = append(kept, existing)
	}
	if target.Location == "" {
		target.Location = locationFor(s.system, certificate.Fingerprint)
	}
	if err := s.system.remove(ctx, target); err != nil {
		return Entry{}, err
	}
	target.Present = false
	return target, s.save(kept)
}

// List returns the recorded authorities with whether each is still present.
func (s *Store) List(ctx context.Context) ([]Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := s.load()
	if err != nil {
		return nil, err
	}
	for i := range entries {
		present, err := s.system.contains(ctx, entries[i])
		if err != nil {
			return nil, err
		}
		entries[i].Present = present
	}
	return entries, nil
}

// RemoveAll removes every recorded authority, which is what uninstalling the
// helper does. It removes as many as it can and reports each failure; the
// record keeps the ones it could not remove so a retry finds them.
func (s *Store) RemoveAll(ctx context.Context) ([]Entry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := s.load()
	if err != nil {
		return nil, err
	}
	var removed, failed []Entry
	var problems []error
	for _, entry := range entries {
		if err := s.system.remove(ctx, entry); err != nil {
			failed = append(failed, entry)
			problems = append(problems, fmt.Errorf("%s: %w", entry.Thumbprint, err))
			continue
		}
		entry.Present = false
		removed = append(removed, entry)
	}
	if len(failed) == 0 {
		if err := os.Remove(s.record); err != nil && !errors.Is(err, os.ErrNotExist) {
			problems = append(problems, fmt.Errorf("removing %s: %w", s.record, err))
		}
	} else if err := s.save(failed); err != nil {
		problems = append(problems, err)
	}
	return removed, errors.Join(problems...)
}

// load reads the record. A missing record is an empty one.
func (s *Store) load() ([]Entry, error) {
	data, err := os.ReadFile(s.record)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("trust: reading %s: %w", s.record, err)
	}
	var entries []Entry
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil, fmt.Errorf("trust: %s is not a valid record: %w", s.record, err)
	}
	return entries, nil
}

// save writes the record atomically: a torn record would lose track of a root.
func (s *Store) save(entries []Entry) error {
	sort.Slice(entries, func(i, j int) bool { return entries[i].InstalledAt.Before(entries[j].InstalledAt) })
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.record), 0o755); err != nil {
		return fmt.Errorf("trust: creating %s: %w", filepath.Dir(s.record), err)
	}
	temp := s.record + ".tmp"
	if err := os.WriteFile(temp, append(data, '\n'), 0o644); err != nil {
		return fmt.Errorf("trust: writing %s: %w", temp, err)
	}
	if err := os.Rename(temp, s.record); err != nil {
		_ = os.Remove(temp)
		return fmt.Errorf("trust: replacing %s: %w", s.record, err)
	}
	return nil
}

// locationFor is where a file-based store keeps a certificate, so an
// unrecorded authority can still be removed by name.
func locationFor(sys system, fingerprint string) string {
	if locator, ok := sys.(interface{ locationFor(string) string }); ok {
		return locator.locationFor(fingerprint)
	}
	return ""
}

// fingerprintOf is the SHA-256 of a certificate's DER, lowercase hex: the
// identity every platform's removal compares against.
func fingerprintOf(der []byte) string {
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:])
}
