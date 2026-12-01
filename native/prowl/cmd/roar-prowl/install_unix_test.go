//go:build !windows

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// TestRemoveInstalledBinaryOnlyTouchesTheHelperLocation: the path comes from a
// record on disk, so anything but the platform's helper location is left alone.
func TestRemoveInstalledBinaryOnlyTouchesTheHelperLocation(t *testing.T) {
	victim := filepath.Join(t.TempDir(), "important")
	if err := os.WriteFile(victim, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := removeInstalledBinary(victim, &out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(victim); err != nil {
		t.Fatalf("a file outside the helper location was removed: %v", err)
	}
}

// TestInstallBinaryCopyPlacesARootOwnedCopy runs as root (the CI privileged
// job, or WSL as root): the copy must be root-owned, 0755, and a byte-exact
// copy, and copying onto itself is a no-op repair.
func TestInstallBinaryCopyPlacesARootOwnedCopy(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("handing the copy to root needs root")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	if err := os.WriteFile(src, []byte("helper bytes"), 0o700); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(dir, "lib", "roar", "roar-prowl")
	got, err := installBinaryCopy(src, dst)
	if err != nil || got != dst {
		t.Fatalf("copy: %q %v", got, err)
	}
	info, err := os.Stat(dst)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o755 {
		t.Fatalf("mode %o", info.Mode().Perm())
	}
	if uid, _, _ := statUIDGID(dst); uid != 0 {
		t.Fatalf("owner %d", uid)
	}
	data, _ := os.ReadFile(dst)
	if string(data) != "helper bytes" {
		t.Fatalf("content %q", data)
	}
	if _, err := os.Stat(dst + ".new"); !os.IsNotExist(err) {
		t.Fatal("the staging file was left behind")
	}
	if again, err := installBinaryCopy(dst, dst); err != nil || again != dst {
		t.Fatalf("copying onto itself: %q %v", again, err)
	}
	if _, err := installBinaryCopy(src, "relative/path"); err == nil {
		t.Fatal("a relative destination was accepted")
	}
}
