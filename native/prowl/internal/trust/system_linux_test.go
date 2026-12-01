//go:build linux

package trust

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestLinuxStoreWritesOnlyItsOwnAnchor drives the file-based store against a
// temporary anchors directory, with a refresh command that records its calls.
func TestLinuxStoreWritesOnlyItsOwnAnchor(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "anchors")
	calls := filepath.Join(t.TempDir(), "calls")
	sys := linuxStore{dir: dir, refresh: []string{"sh", "-c", "echo refresh >> " + calls}, label: "test"}
	ctx := context.Background()
	store := &Store{record: filepath.Join(t.TempDir(), RecordName), system: sys, now: time.Now}

	// A file that is not Roar's sits beside it and must survive everything.
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(dir, "corporate-root.crt")
	if err := os.WriteFile(other, []byte("someone else's root"), 0o644); err != nil {
		t.Fatal(err)
	}

	certificate, _ := Parse(newAuthority(t, AuthorityName, true))
	entry, err := store.Install(ctx, certificate)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(entry.Location) != dir || !strings.HasPrefix(filepath.Base(entry.Location), "roar-network-ca-") || !strings.HasSuffix(entry.Location, ".crt") {
		t.Fatalf("the anchor is %s", entry.Location)
	}
	if present, _ := sys.contains(ctx, entry); !present {
		t.Fatal("the store does not report the anchor it wrote")
	}
	if _, err := store.RemoveAll(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(entry.Location); !os.IsNotExist(err) {
		t.Fatalf("the anchor survived removal: %v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("another root was touched: %v", err)
	}
	data, _ := os.ReadFile(calls)
	if got := strings.Count(string(data), "refresh"); got != 2 {
		t.Fatalf("the bundle was rebuilt %d times, want once per change (2)", got)
	}

	// A record pointing outside the anchors directory is refused, never deleted.
	if err := sys.remove(ctx, Entry{Location: other}); err == nil {
		t.Fatal("a non-Roar file was accepted for removal")
	}
	if err := sys.remove(ctx, Entry{Location: "/etc/passwd"}); err == nil {
		t.Fatal("a path outside the anchors directory was accepted for removal")
	}
}

// TestLinuxStoreRefreshFailureRollsBack checks that a failing bundle rebuild
// does not leave an anchor behind that the record never listed.
func TestLinuxStoreRefreshFailureRollsBack(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "anchors")
	sys := linuxStore{dir: dir, refresh: []string{"false"}, label: "test"}
	store := &Store{record: filepath.Join(t.TempDir(), RecordName), system: sys, now: time.Now}
	certificate, _ := Parse(newAuthority(t, AuthorityName, true))
	if _, err := store.Install(context.Background(), certificate); err == nil {
		t.Fatal("a failed rebuild was reported as success")
	}
	if _, err := os.Stat(sys.locationFor(certificate.Fingerprint)); !os.IsNotExist(err) {
		t.Fatalf("the anchor remained after a failed rebuild: %v", err)
	}
}

// TestLinuxStoreSystemBundle is the production store, as root.
func TestLinuxStoreSystemBundle(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "1" || os.Geteuid() != 0 {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 and run as root to change the system CA bundle")
	}
	sys := platformSystem()
	if _, ok := sys.(unsupportedStore); ok {
		t.Fatalf("this machine has no supported layout: %+v", sys)
	}
	ctx := context.Background()
	store := &Store{record: filepath.Join(t.TempDir(), RecordName), system: sys, now: time.Now}
	certificate, _ := Parse(newAuthority(t, AuthorityName, true))
	entry, err := store.Install(ctx, certificate)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sys.remove(ctx, entry) })
	if present, _ := sys.contains(ctx, entry); !present {
		t.Fatal("the system store does not hold the anchor")
	}
	if _, err := store.RemoveAll(ctx); err != nil {
		t.Fatal(err)
	}
	if present, _ := sys.contains(ctx, entry); present {
		t.Fatal("the anchor survived removal")
	}
}
