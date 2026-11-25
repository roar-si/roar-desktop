//go:build !windows

package control

import (
	"os"
	"path/filepath"
	"testing"
)

// testPeer is the policy that admits the account running the test. The test
// process is its own peer, so its uid and primary gid are what the socket's
// policy must admit; root is always admitted and is what the kernel CI job runs
// as.
func testPeer(t *testing.T) (PeerPolicy, func()) {
	t.Helper()
	return PeerPolicy{AllowedUIDs: []uint32{uint32(os.Getuid())}, AllowedGIDs: []uint32{uint32(os.Getgid())}}, func() {}
}

// testEndpoint returns a socket path short enough for sockaddr_un on every Unix
// platform. t.TempDir on macOS can exceed the 104-byte sun_path limit once the
// test name is appended, so the path is built under the system temporary
// directory with a short name instead.
func testEndpoint(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "prowl")
	if err != nil {
		t.Fatalf("creating a temporary directory: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "control.sock")
}
