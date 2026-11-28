package backend

import (
	"context"
	"net/netip"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/procattr"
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
// received the pin and is not trusted.

// quicTrust is the set of trusted process trees.
type quicTrust struct {
	mu      sync.RWMutex
	entries []ipc.TrustedProcess
	// rejected remembers trusted clients that refused Roar's leaf anyway,
	// by process and host, so their next connections are relayed blind
	// instead of failing again.
	rejected map[string]time.Time
}

// rejectionMemory is how long a refused leaf keeps a host blind for a client.
const rejectionMemory = 10 * time.Minute

// maxAncestry bounds the walk from a client process to its trusted root.
const maxAncestry = 24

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
	pid := info.PID
	for depth := 0; depth < maxAncestry && pid > 0; depth++ {
		for _, entry := range entries {
			// The root's executable is read again: a launcher script (Linux's
			// /usr/bin/google-chrome) execs the browser under the same pid, so
			// the path the app started is not the one the process now runs.
			if entry.PID == pid && (sameProgram(entry.Path, path) || sameProgram(procattr.PathOf(entry.PID), path)) {
				if b.trust.wasRejected(info.PID, host) {
					return false, info
				}
				return true, info
			}
		}
		parent, err := procattr.ParentOf(pid)
		if err != nil || parent == pid {
			break
		}
		pid = parent
	}
	return false, info
}

// noteRejected records that a trusted client refused Roar's leaf for a host.
func (t *quicTrust) noteRejected(pid int, host string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.rejected == nil || len(t.rejected) > 4096 {
		t.rejected = map[string]time.Time{}
	}
	t.rejected[rejectionKey(pid, host)] = time.Now()
}

func (t *quicTrust) wasRejected(pid int, host string) bool {
	t.mu.RLock()
	defer t.mu.RUnlock()
	at, ok := t.rejected[rejectionKey(pid, host)]
	return ok && time.Since(at) < rejectionMemory
}

func rejectionKey(pid int, host string) string {
	return strings.ToLower(host) + "\x00" + strconv.Itoa(pid)
}

// sameProgram reports whether a client's executable belongs to a trusted
// root: the same file, or a file inside the root's application bundle.
func sameProgram(root, client string) bool {
	if root == "" || client == "" {
		return false
	}
	root, client = canonical(root), canonical(client)
	equal := func(a, b string) bool {
		if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
			return strings.EqualFold(a, b)
		}
		return a == b
	}
	if equal(root, client) {
		return true
	}
	if index := strings.Index(root, ".app"+string(filepath.Separator)); index >= 0 {
		bundle := root[:index+len(".app")+1]
		return len(client) > len(bundle) && equal(client[:len(bundle)], bundle)
	}
	return false
}

// canonical resolves symbolic links where it can, so a link to the browser
// and the browser itself compare equal.
func canonical(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(path)
}
