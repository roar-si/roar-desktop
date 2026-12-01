// Package proctree decides whether a process belongs to a named process tree,
// and remembers clients that refused Roar's certificate so their next
// connections can be relayed instead of failing again.
//
// The two questions are the data plane's whole process-aware trust model, and
// they are the same for QUIC and for TLS over TCP: the QUIC path
// (internal/backend/trust.go) and the TLS path (internal/httpstack/trust.go)
// both ask them, so the answers live here once.
package proctree

import (
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/procattr"
)

// MaxAncestry bounds the walk from a client process to a registered root.
const MaxAncestry = 24

// BelongsTo reports whether the process `pid`, running `path`, is a
// registered root or a descendant of one that runs the root's executable: the
// root's registered path, the same program, or — for a launcher script that
// execs the real program under the same pid (Linux's /usr/bin/google-chrome) —
// what that pid runs now. A descendant running some other program never
// received Roar's pin and is not a member.
func BelongsTo(entries []ipc.TrustedProcess, pid int, path string) bool {
	for depth := 0; depth < MaxAncestry && pid > 0; depth++ {
		for _, entry := range entries {
			// The root's executable is read again: a launcher may have exec'd
			// the browser under the registered pid, so the path the app
			// started is not the one the process now runs.
			if entry.PID == pid && (SameProgram(entry.Path, path) || SameProgram(procattr.PathOf(entry.PID), path)) {
				return true
			}
		}
		parent, err := procattr.ParentOf(pid)
		if err != nil || parent == pid {
			break
		}
		pid = parent
	}
	return false
}

// SameProgram reports whether a client's executable belongs to a trusted
// root: the same file, or a file inside the root's application bundle.
func SameProgram(root, client string) bool {
	if root == "" || client == "" {
		return false
	}
	root, client = Canonical(root), Canonical(client)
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

// Canonical resolves symbolic links where it can, so a link to the browser
// and the browser itself compare equal.
func Canonical(path string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(path)
}

// rejectionMemory is how long a refused leaf keeps a host blind for a client.
const rejectionMemory = 10 * time.Minute

// maxRejections bounds the memory; past it the map is rebuilt, dropping every
// entry rather than half-remembering.
const maxRejections = 4096

// Rejections remembers which (host, process) pairs refused Roar's leaf, so
// their next connections are relayed blind instead of failing again. Only
// certificate-class refusals are recorded; any other handshake failure says
// nothing about trust.
type Rejections struct {
	mu      sync.Mutex
	entries map[string]time.Time
}

// Key names one client's refusal of one host.
func RejectionKey(host string, pid int) string {
	return strings.ToLower(host) + "\x00" + strconv.Itoa(pid)
}

// Note records that the process refused Roar's leaf for the host.
func (r *Rejections) Note(pid int, host string, now time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.entries == nil || len(r.entries) > maxRejections {
		r.entries = map[string]time.Time{}
	}
	r.entries[RejectionKey(host, pid)] = now
}

// Was reports whether the process refused Roar's leaf for the host recently
// enough that its next connections should be relayed without decryption.
func (r *Rejections) Was(pid int, host string, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	at, ok := r.entries[RejectionKey(host, pid)]
	return ok && now.Sub(at) < rejectionMemory
}
