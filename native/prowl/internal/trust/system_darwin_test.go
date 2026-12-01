//go:build darwin

package trust

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestDarwinStoreSystemKeychain is the production store, as root. Changing
// admin trust settings may require an interactive authorization on some
// macOS versions; the test reports that refusal verbatim rather than hiding it.
func TestDarwinStoreSystemKeychain(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "1" || os.Geteuid() != 0 {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 and run as root to change the System keychain")
	}
	sys := platformSystem()
	ctx := context.Background()
	store := &Store{record: filepath.Join(t.TempDir(), RecordName), system: sys, now: time.Now}
	certificate, _ := Parse(newAuthority(t, AuthorityName, true))
	entry, err := store.Install(ctx, certificate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sys.remove(ctx, entry) })
	if present, err := sys.contains(ctx, entry); err != nil || !present {
		t.Fatalf("the System keychain does not hold it: %v %v", present, err)
	}
	if _, err := store.RemoveAll(ctx); err != nil {
		t.Fatal(err)
	}
	if present, _ := sys.contains(ctx, entry); present {
		t.Fatal("the certificate survived removal")
	}
}
