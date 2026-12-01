//go:build windows

package trust

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// TestWindowsStoreAgainstARealStore drives the crypt32 path against a real,
// private CurrentUser store. A custom store name is used because adding to the
// user's Root store raises a confirmation dialog no test can answer; the code
// path — open, add, enumerate, delete — is the one LocalMachine Root uses.
func TestWindowsStoreAgainstARealStore(t *testing.T) {
	sys := windowsStore{storeName: "RoarProwlTrustTest", location: windows.CERT_SYSTEM_STORE_CURRENT_USER, label: `CurrentUser\RoarProwlTrustTest`}
	// The test store may not exist yet; create it once without the
	// open-existing flag the production store uses.
	name, _ := windows.UTF16PtrFromString(sys.storeName)
	created, err := windows.CertOpenStore(windows.CERT_STORE_PROV_SYSTEM, 0, 0, sys.location, uintptr(unsafe.Pointer(name)))
	if err != nil {
		t.Fatalf("creating the test store: %v", err)
	}
	windows.CertCloseStore(created, 0)
	runRealStore(t, sys)
}

// TestWindowsStoreLocalMachineRoot is the production store, which needs an
// administrator. It runs under the privileged opt-in the data-plane suite uses.
func TestWindowsStoreLocalMachineRoot(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "1" {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 in an elevated shell to change LocalMachine\\Root")
	}
	runRealStore(t, platformSystem())
}

func runRealStore(t *testing.T, sys system) {
	t.Helper()
	ctx := context.Background()
	store := &Store{record: filepath.Join(t.TempDir(), RecordName), system: sys, now: time.Now}
	certificate, err := Parse(newAuthority(t, AuthorityName, true))
	if err != nil {
		t.Fatal(err)
	}
	entry := Entry{Fingerprint: certificate.Fingerprint, Thumbprint: certificate.Thumbprint}
	t.Cleanup(func() { _ = sys.remove(ctx, entry) })

	if _, err := store.Install(ctx, certificate); err != nil {
		t.Fatalf("install: %v", err)
	}
	if present, err := sys.contains(ctx, entry); err != nil || !present {
		t.Fatalf("after install the store holds it: %v, %v", present, err)
	}
	if _, err := store.RemoveAll(ctx); err != nil {
		t.Fatalf("remove all: %v", err)
	}
	if present, err := sys.contains(ctx, entry); err != nil || present {
		t.Fatalf("after removal the store holds it: %v, %v", present, err)
	}
	// Removing what is already gone is not an error.
	if err := sys.remove(ctx, entry); err != nil {
		t.Fatalf("removing an absent certificate: %v", err)
	}
}
