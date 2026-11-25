package control

import (
	"errors"
	"fmt"
	"net"
	"time"
)

// Peer is who opened a control connection, as far as the operating system will
// say. It is evidence for the audit trail and for a refusal message; it is not
// the authentication mechanism, which is the endpoint's own access control plus
// the install token.
type Peer struct {
	// UID and GID are the Unix peer credentials. On Windows they are zero and
	// User carries the account name instead.
	UID uint32
	GID uint32
	// Groups are the supplementary groups the platform reported for the peer.
	// macOS fills this from LOCAL_PEERCRED; Linux leaves it empty and the
	// policy falls back to the account database.
	Groups []uint32
	// PID is the peer's process id where the platform reports it. Zero means
	// the platform does not offer it (macOS reports only uid and gid).
	PID uint32
	// User is the account name, when one can be resolved.
	User string
	// Executable is the peer's image path when it could be read. It is
	// recorded, not enforced: signature enforcement is a separate decision.
	Executable string
}

// PeerPolicy is who may open the endpoint at all. It is the first of the two
// authentication layers; a peer that passes it still needs the token.
type PeerPolicy struct {
	// AllowedUIDs and AllowedGIDs are the Unix accounts and groups the socket
	// grants access to. Root is always allowed so `doctor` works.
	AllowedUIDs []uint32
	AllowedGIDs []uint32
	// AllowedAccounts are Windows account names written into the pipe's
	// discretionary ACL. SYSTEM and Administrators are always included.
	AllowedAccounts []string
}

// Endpoint is where the daemon listens and who it admits.
type Endpoint struct {
	// Path is `\\.\pipe\roar-prowl` on Windows and an absolute Unix socket path
	// elsewhere.
	Path  string
	Peers PeerPolicy
	// SocketMode is the Unix socket's mode. 0660 is the shape the installer
	// creates: root owns it and the install group may connect.
	SocketMode uint32
}

// Listener is a stream listener together with the way to read a peer's
// identity from the connections it accepts. The daemon consumes this rather
// than a bare net.Listener so peer inspection cannot be forgotten at a call site.
//
// Close is idempotent and safe to call from more than one goroutine: the server
// closes the listener to unblock Accept when its context ends, and the daemon's
// teardown closes it again, so an implementation must treat the second call as
// a repeat rather than as a second close.
type Listener interface {
	Accept() (net.Conn, error)
	Close() error
	// Peer describes an accepted connection. An error means the peer could not
	// be identified, which the server treats as a refusal.
	Peer(net.Conn) (Peer, error)
	// Addr is the endpoint for diagnostics.
	Addr() string
}

// ErrPeerRejected means the peer is outside the endpoint's policy.
var ErrPeerRejected = errors.New("control: the peer is not permitted to use this endpoint")

// ErrNoEndpoint means the daemon has nowhere to listen, which is an install
// defect rather than a transient failure.
var ErrNoEndpoint = errors.New("control: no control endpoint is configured")

// DefaultHeartbeatLost is how long the daemon waits for the control plane
// before deciding the channel is gone.
const DefaultHeartbeatLost = 10 * time.Second

// DefaultDegradedGrace is how long the daemon keeps a privileged interception
// running after the channel is lost, serving only flows it already has a leaf
// for. Past it, it fails open rather than staying a MITM without its control
// plane.
const DefaultDegradedGrace = 10 * time.Second

// defaultSocketMode is the Unix socket's mode when the caller does not set one.
const defaultSocketMode = 0o660

// socketMode returns the configured mode, or the default.
func (e Endpoint) socketMode() uint32 {
	if e.SocketMode == 0 {
		return defaultSocketMode
	}
	return e.SocketMode
}

// validate rejects an endpoint that cannot be listened on.
func (e Endpoint) validate() error {
	if e.Path == "" {
		return ErrNoEndpoint
	}
	if len(e.Peers.AllowedAccounts) == 0 && len(e.Peers.AllowedUIDs) == 0 && len(e.Peers.AllowedGIDs) == 0 {
		return fmt.Errorf("%w: no peer policy is configured, so every connection would be admitted", ErrPeerRejected)
	}
	return nil
}
