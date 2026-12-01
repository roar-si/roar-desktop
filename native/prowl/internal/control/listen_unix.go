//go:build !windows

package control

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
)

// instanceLockPath is the file whose exclusive lock says which process owns the
// endpoint. It sits beside the socket rather than being the socket itself: the
// kernel drops an advisory lock when the process dies, which is exactly how a
// crashed daemon stops owning the endpoint, and it does that without the socket
// having to exist for the question to be answerable.
func instanceLockPath(socketPath string) string {
	return socketPath + ".lock"
}

// claimEndpoint takes the endpoint's exclusive lock and returns the open file
// that holds it. The lock is released by closing the file, so the caller keeps
// it for exactly as long as it serves.
//
// The sequence is lock-then-inspect-then-remove-then-bind. Locking first is what
// makes it safe: two daemons racing to start serialize here, and the loser
// fails with ErrInstanceHeld instead of unlinking the winner's socket. Holding
// the lock also means the probe in the caller is only an early, friendly
// refusal — the correctness comes from the lock, not the probe.
func claimEndpoint(socketPath string) (*os.File, error) {
	lockPath := instanceLockPath(socketPath)
	file, err := os.OpenFile(lockPath, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("control: opening %s: %w", lockPath, err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrInstanceHeld
		}
		return nil, fmt.Errorf("control: locking %s: %w", lockPath, err)
	}
	// A stale socket is what a killed daemon leaves; its lock was released by the
	// kernel when it died, so reaching this point with the lock held means no live
	// process can be using the path.
	if err := removeStaleSocket(socketPath); err != nil {
		release(file)
		return nil, err
	}
	return file, nil
}

// removeStaleSocket deletes a socket left by a dead daemon. A path that is not a
// socket is left alone: removing it would delete something the daemon does not
// own, and binding will report the conflict instead.
func removeStaleSocket(socketPath string) error {
	info, err := os.Lstat(socketPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("control: inspecting %s: %w", socketPath, err)
	}
	if info.Mode()&os.ModeSocket == 0 {
		return nil
	}
	if err := os.Remove(socketPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("control: removing the stale socket %s: %w", socketPath, err)
	}
	return nil
}

// release drops the endpoint lock.
func release(file *os.File) {
	// Closing the descriptor releases the lock; the explicit unlock only makes the
	// order obvious and covers a caller that keeps the descriptor open.
	_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	file.Close()
}

// Listen opens the daemon's Unix socket. Its mode and group are the operating
// system's half of the authentication: root owns the socket and only the
// install group may connect, so an unrelated account cannot reach the endpoint
// even before it fails the token check.
//
// Listen fails with ErrInstanceHeld when another daemon owns the endpoint. The
// lock it takes lives until the returned listener is closed.
func Listen(endpoint Endpoint) (Listener, error) {
	if err := endpoint.validate(); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(endpoint.Path), 0o755); err != nil {
		return nil, fmt.Errorf("control: creating %s: %w", filepath.Dir(endpoint.Path), err)
	}
	claim, err := claimEndpoint(endpoint.Path)
	if err != nil {
		return nil, err
	}
	inner, err := net.Listen("unix", endpoint.Path)
	if err != nil {
		release(claim)
		return nil, fmt.Errorf("control: opening %s: %w", endpoint.Path, err)
	}
	if err := os.Chmod(endpoint.Path, os.FileMode(endpoint.socketMode())); err != nil {
		inner.Close()
		os.Remove(endpoint.Path)
		release(claim)
		return nil, fmt.Errorf("control: setting the socket mode on %s: %w", endpoint.Path, err)
	}
	return &unixListener{inner: inner, path: endpoint.Path, policy: endpoint.Peers, claim: claim}, nil
}

// unixListener wraps a Unix socket listener, holds the endpoint lock and reads
// peer credentials.
type unixListener struct {
	inner  net.Listener
	path   string
	policy PeerPolicy
	claim  *os.File

	// Close runs its work once. The listener is closed from two places by
	// design: Server.Serve closes it to interrupt a blocked Accept when the
	// context ends, and the daemon's own teardown closes it again. Without this
	// guard those two calls would remove the path twice and race on claim.
	closeOnce sync.Once
	closeErr  error
}

func (l *unixListener) Accept() (net.Conn, error) { return l.inner.Accept() }
func (l *unixListener) Addr() string              { return l.path }

// Close releases the socket, its path and the endpoint lock. It is idempotent
// and safe to call from several goroutines; every caller observes the result of
// the single close.
func (l *unixListener) Close() error {
	l.closeOnce.Do(func() {
		l.closeErr = l.inner.Close()
		os.Remove(l.path)
		if l.claim != nil {
			release(l.claim)
			l.claim = nil
		}
	})
	return l.closeErr
}

// Peer reads the connecting process's credentials and enforces the policy.
// Linux reports the pid too; macOS reports only uid and gid, so a caller that
// needs the peer's image path asks for it by pid and gets nothing there rather
// than a guess.
func (l *unixListener) Peer(conn net.Conn) (Peer, error) {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return Peer{}, errors.New("control: a connection that is not a Unix socket cannot be identified")
	}
	raw, err := unixConn.SyscallConn()
	if err != nil {
		return Peer{}, fmt.Errorf("control: reading the peer's socket: %w", err)
	}
	var peer Peer
	var credErr error
	if err := raw.Control(func(fd uintptr) { peer, credErr = readPeerCredentials(int(fd)) }); err != nil {
		return Peer{}, fmt.Errorf("control: reading the peer's credentials: %w", err)
	}
	if credErr != nil {
		return Peer{}, credErr
	}
	if !l.policy.permits(peer) {
		return peer, fmt.Errorf("%w: uid %d gid %d", ErrPeerRejected, peer.UID, peer.GID)
	}
	// Resolving the executable is measurable work, so it happens only when a
	// signature policy will use it. Linux and macOS name the peer's pid; a
	// platform that does not leaves the path empty and a required policy refuses.
	if peerSignatureCheckNeeded(l.policy.Signature) && peer.Executable == "" {
		peer.Executable = executableForPID(peer.PID)
	}
	return enforceSignature(l.policy.Signature, peer)
}

// permits reports whether a peer is inside the endpoint's policy. Root is
// always allowed so an administrator's `doctor` run works; otherwise either the
// uid or one of the peer's groups must be listed.
//
// The groups are the union of what the kernel reported for the connection and
// what the account database says now. Neither alone is complete: Linux's
// SO_PEERCRED carries only the primary gid, so a supplementary group such as
// the install group is invisible in it, and a process started before an
// installer added its account to a group carries the old list until the next
// sign-in. The database is the installer's own record of membership.
func (p PeerPolicy) permits(peer Peer) bool {
	return p.permitsWith(peer, peerGroups)
}

// permitsWith is permits with the account-database lookup supplied, so the
// decision is testable without real accounts.
func (p PeerPolicy) permitsWith(peer Peer, database func(uid uint32) []uint32) bool {
	if peer.UID == 0 {
		return true
	}
	for _, uid := range p.AllowedUIDs {
		if peer.UID == uid {
			return true
		}
	}
	if len(p.AllowedGIDs) == 0 {
		return false
	}
	member := func(gid uint32) bool {
		for _, allowed := range p.AllowedGIDs {
			if gid == allowed {
				return true
			}
		}
		return false
	}
	if member(peer.GID) {
		return true
	}
	for _, gid := range peer.Groups {
		if member(gid) {
			return true
		}
	}
	for _, gid := range database(peer.UID) {
		if member(gid) {
			return true
		}
	}
	return false
}

// DefaultEndpoint is the socket path the app connects to, per platform.
func DefaultEndpoint() string {
	if runtime.GOOS == "darwin" {
		return "/var/run/roar-prowl.sock"
	}
	return "/run/roar-prowl.sock"
}

// TokenPath is the file the installer writes the per-install token to.
func TokenPath(stateDir string) string {
	return filepath.Join(stateDir, "token")
}
