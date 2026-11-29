package trust

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// newAuthority makes a self-signed CA the way the control plane does, with the
// given common name, returning its PEM.
func newAuthority(t *testing.T, commonName string, isCA bool) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	template := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: commonName},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  isCA,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// signedBy makes a CA certificate with Roar's name that another key signed, so
// it is self-issued in name but not self-signed.
func signedBy(t *testing.T) []byte {
	t.Helper()
	issuerKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	subjectKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(7),
		Subject:               pkix.Name{CommonName: AuthorityName},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	issuer := *template
	issuer.SubjectKeyId = []byte{1}
	der, err := x509.CreateCertificate(rand.Reader, template, &issuer, &subjectKey.PublicKey, issuerKey)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func TestParseAcceptsOnlyRoarsSelfSignedAuthority(t *testing.T) {
	good := newAuthority(t, AuthorityName, true)
	parsed, err := Parse(good)
	if err != nil {
		t.Fatalf("Roar's authority was refused: %v", err)
	}
	if len(parsed.Fingerprint) != 64 || strings.ToLower(parsed.Fingerprint) != parsed.Fingerprint {
		t.Fatalf("fingerprint %q is not lowercase SHA-256 hex", parsed.Fingerprint)
	}
	if len(parsed.Thumbprint) != 40 || strings.ToUpper(parsed.Thumbprint) != parsed.Thumbprint {
		t.Fatalf("thumbprint %q is not uppercase SHA-1 hex", parsed.Thumbprint)
	}

	refusals := map[string][]byte{
		"another subject":       newAuthority(t, "Evil Root CA", true),
		"a leaf, not a CA":      newAuthority(t, AuthorityName, false),
		"not self-signed":       signedBy(t),
		"two certificates":      append(append([]byte{}, good...), good...),
		"no PEM at all":         []byte("not a certificate"),
		"a key, not a cert":     pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte{1, 2, 3}}),
		"larger than the bound": append(append([]byte{}, good...), make([]byte, maxCertificatePEM)...),
	}
	for name, text := range refusals {
		t.Run(name, func(t *testing.T) {
			if _, err := Parse(text); err == nil {
				t.Fatalf("%s was accepted", name)
			}
		})
	}
	if _, err := Parse(newAuthority(t, "Evil Root CA", true)); !errors.Is(err, ErrNotRoarAuthority) {
		t.Fatalf("another subject's refusal is %v, want ErrNotRoarAuthority", err)
	}
}

// fakeSystem is an in-memory store that can be told to fail removals.
type fakeSystem struct {
	held       map[string]bool
	failRemove map[string]bool
}

func (f *fakeSystem) name() string { return "fake" }
func (f *fakeSystem) add(_ context.Context, c Certificate) (string, error) {
	f.held[c.Fingerprint] = true
	return "", nil
}
func (f *fakeSystem) remove(_ context.Context, e Entry) error {
	if f.failRemove[e.Fingerprint] {
		return errors.New("store refused")
	}
	delete(f.held, e.Fingerprint)
	return nil
}
func (f *fakeSystem) contains(_ context.Context, e Entry) (bool, error) {
	return f.held[e.Fingerprint], nil
}

func TestStoreRecordsExactlyWhatItPlacedAndRemovesByRecord(t *testing.T) {
	dir := t.TempDir()
	fake := &fakeSystem{held: map[string]bool{}, failRemove: map[string]bool{}}
	store := &Store{record: filepath.Join(dir, RecordName), system: fake, now: time.Now}
	ctx := context.Background()

	first, _ := Parse(newAuthority(t, AuthorityName, true))
	second, _ := Parse(newAuthority(t, AuthorityName, true))
	if _, err := store.Install(ctx, first); err != nil {
		t.Fatal(err)
	}
	// Installing twice keeps one record entry.
	if _, err := store.Install(ctx, first); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Install(ctx, second); err != nil {
		t.Fatal(err)
	}
	listed, err := store.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(listed) != 2 || !listed[0].Present || !listed[1].Present {
		t.Fatalf("listed %+v, want two present entries", listed)
	}
	if listed[0].Certificate == "" {
		t.Fatal("the record does not carry the certificate macOS removal needs")
	}

	// Someone removed one by hand: List says so rather than pretending.
	delete(fake.held, second.Fingerprint)
	listed, _ = store.List(ctx)
	for _, entry := range listed {
		if entry.Fingerprint == second.Fingerprint && entry.Present {
			t.Fatal("a certificate removed from the store is still reported present")
		}
	}

	// Uninstall of one removes it from the store and the record.
	if _, err := store.Uninstall(ctx, first); err != nil {
		t.Fatal(err)
	}
	if fake.held[first.Fingerprint] {
		t.Fatal("uninstall left the certificate in the store")
	}
	listed, _ = store.List(ctx)
	if len(listed) != 1 || listed[0].Fingerprint != second.Fingerprint {
		t.Fatalf("after uninstall the record is %+v", listed)
	}

	// RemoveAll keeps what it could not remove, so a retry finds it.
	_, _ = store.Install(ctx, first)
	fake.failRemove[first.Fingerprint] = true
	removed, err := store.RemoveAll(ctx)
	if err == nil {
		t.Fatal("a refused removal was not reported")
	}
	if len(removed) != 1 || removed[0].Fingerprint != second.Fingerprint {
		t.Fatalf("removed %+v, want only the second", removed)
	}
	listed, _ = store.List(ctx)
	if len(listed) != 1 || listed[0].Fingerprint != first.Fingerprint {
		t.Fatalf("the record after a partial RemoveAll is %+v, want the one that failed", listed)
	}
	delete(fake.failRemove, first.Fingerprint)
	if _, err := store.RemoveAll(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(store.record); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a fully removed record still exists: %v", err)
	}
	if len(fake.held) != 0 {
		t.Fatalf("the store still holds %v", fake.held)
	}
}

func TestStoreRefusesACorruptRecord(t *testing.T) {
	dir := t.TempDir()
	record := filepath.Join(dir, RecordName)
	if err := os.WriteFile(record, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	store := &Store{record: record, system: &fakeSystem{held: map[string]bool{}}, now: time.Now}
	certificate, _ := Parse(newAuthority(t, AuthorityName, true))
	if _, err := store.Install(context.Background(), certificate); err == nil {
		t.Fatal("a corrupt record was overwritten, which would lose track of placed roots")
	}
	data, _ := os.ReadFile(record)
	if string(data) != "{not json" {
		t.Fatalf("the corrupt record was modified: %q", data)
	}
}
