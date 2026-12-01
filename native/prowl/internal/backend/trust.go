package backend

import (
	"context"
	"net/netip"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/procattr"
	"roar.app/prowl/internal/proctree"
)

// QUIC trust.
//
// The daemon terminates a client's QUIC only when that client trusts Roar's
// leaf for QUIC: managed Chrome, started with Roar's SPKI pin, and the app's
// own browser. Every other client's QUIC — an unmanaged Chrome, any other
// program — is relayed blind with its metadata, because terminating it would
// fail the client's handshake, and a failed QUIC handshake makes a browser
// fall back to TCP: exactly the blocking and forced fallback the plan rules
// out.
//
// A trusted client is identified by its process: the root of a trusted tree
// (the browser process the app started) or a descendant running the root's
// executable or, on macOS, an executable inside the root's application
// bundle (Chrome's network service runs in "Google Chrome Helper"). A
// descendant running some other program — a tool the app started — never
// received the pin and is not trusted. The matching itself is proctree's,
// shared with the TLS path.

// quicTrust is the set of trusted process trees.
type quicTrust struct {
	mu sync.RWMutex
	// rejected remembers trusted clients that refused Roar's leaf anyway,
	// by process and host, so their next connections are relayed blind
	// instead of failing again.
	rejected proctree.Rejections
	entries  []ipc.TrustedProcess
}

// SetQUICTrust replaces the trusted process trees.
func (b *Backend) SetQUICTrust(entries []ipc.TrustedProcess) int {
	clean := make([]ipc.TrustedProcess, 0, len(entries))
	for _, entry := range entries {
		if entry.PID > 0 {
			clean = append(clean, entry)
		}
	}
	b.trust.mu.Lock()
	b.trust.entries = clean
	b.trust.mu.Unlock()
	return len(clean)
}

// trustedQUIC decides whether a client's QUIC may be terminated, and returns
// the client's process (resolved or not) for the flow.
func (b *Backend) trustedQUIC(ctx context.Context, client netip.AddrPort, host string) (bool, ipc.ProcessInfo) {
	b.trust.mu.RLock()
	entries := append([]ipc.TrustedProcess(nil), b.trust.entries...)
	b.trust.mu.RUnlock()
	if b.config.Processes == nil {
		return false, ipc.ProcessInfo{}
	}
	info := b.config.Processes.Lookup(ctx, ipc.ProtoUDP, client)
	if len(entries) == 0 || info.Status != ipc.StatusResolved || info.PID <= 0 {
		return false, info
	}
	path := info.Path
	if path == "" {
		path = procattr.PathOf(info.PID)
	}
	if !proctree.BelongsTo(entries, info.PID, path) {
		return false, info
	}
	if b.trust.wasRejected(info.PID, host) {
		return false, info
	}
	return true, info
}

// noteRejected records that a trusted client refused Roar's leaf for a host.
func (t *quicTrust) noteRejected(pid int, host string) {
	t.rejected.Note(pid, host, time.Now())
}

func (t *quicTrust) wasRejected(pid int, host string) bool {
	return t.rejected.Was(pid, host, time.Now())
}

// sameProgram reports whether a client's executable belongs to a trusted
// root: the same file, or a file inside the root's application bundle.
func sameProgram(root, client string) bool {
	return proctree.SameProgram(root, client)
}
