//go:build !windows

package control

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
)

// Listen opens the daemon's Unix socket. Its mode and group are the operating
// system's half of the authentication: root owns the socket and only the
// install group may connect, so an unrelated account cannot reach the endpoint
// even before it fails the token check.
func Listen(endpoint Endpoint) (Listener, error) {
	if err := endpoint.validate(); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(endpoint.Path), 0o755); err != nil {
		return nil, fmt.Errorf("control: creating %s: %w", filepath.Dir(endpoint.Path), err)
	}
	// A stale socket from a killed daemon would make Listen fail; removing it
	// here is safe because the daemon holds the only claim to this path.
	if info, err := os.Lstat(endpoint.Path); err == nil && info.Mode()&os.ModeSocket != 0 {
		if err := os.Remove(endpoint.Path); err != nil {
			return nil, fmt.Errorf("control: removing the stale socket %s: %w", endpoint.Path, err)
		}
	}
	inner, err := net.Listen("unix", endpoint.Path)
	if err != nil {
		return nil, fmt.Errorf("control: opening %s: %w", endpoint.Path, err)
	}
	if err := os.Chmod(endpoint.Path, os.FileMode(endpoint.socketMode())); err != nil {
		inner.Close()
		os.Remove(endpoint.Path)
		return nil, fmt.Errorf("control: setting the socket mode on %s: %w", endpoint.Path, err)
	}
	return &unixListener{inner: inner, path: endpoint.Path, policy: endpoint.Peers}, nil
}

// unixListener wraps a Unix socket listener and reads peer credentials.
type unixListener struct {
	inner  net.Listener
	path   string
	policy PeerPolicy
}

func (l *unixListener) Accept() (net.Conn, error) { return l.inner.Accept() }
func (l *unixListener) Addr() string              { return l.path }

func (l *unixListener) Close() error {
	err := l.inner.Close()
	os.Remove(l.path)
	return err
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
	return peer, nil
}

// permits reports whether a peer is inside the endpoint's policy. Root is
// always allowed so an administrator's `doctor` run works; otherwise either the
// uid or one of the peer's groups must be listed.
func (p PeerPolicy) permits(peer Peer) bool {
	if peer.UID == 0 {
		return true
	}
	for _, uid := range p.AllowedUIDs {
		if peer.UID == uid {
			return true
		}
	}
	groups := peer.Groups
	if len(groups) == 0 && peer.GID != 0 {
		groups = []uint32{peer.GID}
	}
	if len(groups) == 0 {
		groups = peerGroups(peer.UID)
	}
	for _, gid := range groups {
		for _, allowed := range p.AllowedGIDs {
			if gid == allowed {
				return true
			}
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

var _ = syscall.Getpid
