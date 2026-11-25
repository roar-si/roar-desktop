//go:build !windows

package control

import (
	"net"
	"os"
	"testing"
)

// TestListenReclaimsAStaleSocket is the crash-recovery path. A daemon that is
// killed leaves its socket file behind but not its lock, because the kernel
// drops an advisory lock when the last descriptor closes. The next start must
// therefore treat the leftover socket as debris and bind over it.
func TestListenReclaimsAStaleSocket(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	path := testEndpoint(t)

	// A real Unix socket that no process serves: the state a killed daemon
	// leaves. Go's own listener removes the path when it closes, so the
	// unlink-on-close behaviour is switched off here: the debris this test needs
	// is exactly what a process that never ran its teardown leaves behind.
	stale, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatalf("creating a stale socket: %v", err)
	}
	stale.SetUnlinkOnClose(false)
	if err := stale.Close(); err != nil {
		t.Fatalf("closing the stale listener: %v", err)
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("the stale socket was not left on disk: %v", err)
	}

	listener, err := Listen(Endpoint{Path: path, Peers: policy})
	if err != nil {
		t.Fatalf("listening over a stale socket: %v", err)
	}
	defer listener.Close()
	if listener.Addr() != path {
		t.Fatalf("listener addr = %q, want %q", listener.Addr(), path)
	}
	if info, err := os.Lstat(path); err != nil {
		t.Fatalf("statting the reclaimed socket: %v", err)
	} else if info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("the reclaimed path is not a socket: %v", info.Mode())
	}
}

// TestListenLeavesAForeignFileAlone pins the safety rule in removeStaleSocket:
// only a socket is debris. Anything else at the path belongs to someone else,
// so starting fails loudly rather than deleting a file the daemon never created.
func TestListenLeavesAForeignFileAlone(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	path := testEndpoint(t)

	const contents = "this file is not a control socket\n"
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("writing the foreign file: %v", err)
	}

	if listener, err := Listen(Endpoint{Path: path, Peers: policy}); err == nil {
		listener.Close()
		t.Fatal("listening over a regular file succeeded")
	}

	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("the foreign file was removed: %v", err)
	}
	if string(got) != contents {
		t.Fatalf("the foreign file was modified: %q", got)
	}
}

// TestListenIsAvailableAfterClose proves the lock is released with the
// listener, which is what lets a service manager restart the daemon in place.
func TestListenIsAvailableAfterClose(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	endpoint := Endpoint{Path: testEndpoint(t), Peers: policy}

	first, err := Listen(endpoint)
	if err != nil {
		t.Fatalf("first listen: %v", err)
	}
	if err := first.Close(); err != nil {
		t.Fatalf("closing the first listener: %v", err)
	}

	second, err := Listen(endpoint)
	if err != nil {
		t.Fatalf("listening again after a clean close: %v", err)
	}
	defer second.Close()
}

// TestListenCreatesTheSocketMode pins the operating system's half of the
// authentication: the socket is group-accessible, not world-accessible.
func TestListenCreatesTheSocketMode(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	path := testEndpoint(t)

	listener, err := Listen(Endpoint{Path: path, Peers: policy})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()

	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("statting the socket: %v", err)
	}
	// The umask applies to the bind, which is why Listen chmods afterwards.
	// Assert the exact mode the policy documents rather than a subset.
	if got, want := info.Mode().Perm(), os.FileMode(defaultSocketMode); got != want {
		t.Fatalf("socket mode = %04o, want %04o", got, want)
	}
}
