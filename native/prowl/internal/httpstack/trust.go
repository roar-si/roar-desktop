package httpstack

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/procattr"
	"roar.app/prowl/internal/proctree"
)

// TLS process trust.
//
// Terminating a TLS connection hands the client a leaf Roar's authority
// issued, so the decision needs the same care the QUIC path already applies:
// a client that cannot trust the leaf must be relayed, not broken. Three
// facts decide:
//
//   - Protected hosts — Roar's own AI providers and service endpoints — are
//     relayed without decryption whatever the rules and settings say, so the
//     app's own connections never depend on its capture.
//   - A client that refused Roar's leaf with a certificate-class alert is
//     remembered per process and host for ten minutes; its next connections
//     to that host are relayed blind and recorded as passthrough instead of
//     failing again. The connection that revealed the refusal is the client's
//     own abort; the memory is what keeps it from repeating forever.
//   - When the start's decrypt scope is "trusted", only the process trees the
//     control plane named may have their TLS terminated. A process that
//     cannot be attributed is relayed: the scope's answer must not depend on
//     whether attribution happened to be fast.
//
// The process-tree matching is proctree's, shared with the QUIC path.

// ProcessLookup names the process behind a client endpoint. It is satisfied
// by the backend's process attributor; nil disables every process-dependent
// decision, which then answers "relay" wherever the answer needs a process.
type ProcessLookup interface {
	Lookup(ctx context.Context, protocol string, client netip.AddrPort) ipc.ProcessInfo
}

// tlsTrust is the stack's process trust state for one interception run.
type tlsTrust struct {
	mu       sync.RWMutex
	trusted  []ipc.TrustedProcess
	rejected proctree.Rejections
}

// setTrusted replaces the trusted process trees, dropping entries without a
// pid the way the QUIC path does.
func (t *tlsTrust) setTrusted(entries []ipc.TrustedProcess) int {
	clean := make([]ipc.TrustedProcess, 0, len(entries))
	for _, entry := range entries {
		if entry.PID > 0 {
			clean = append(clean, entry)
		}
	}
	t.mu.Lock()
	t.trusted = clean
	t.mu.Unlock()
	return len(clean)
}

func (t *tlsTrust) trustedEntries() []ipc.TrustedProcess {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.trusted
}

// noteRejected records a client's certificate refusal for one host.
func (t *tlsTrust) noteRejected(pid int, host string, now time.Time) {
	t.rejected.Note(pid, host, now)
}

// wasRejected reports whether the process refused Roar's leaf for the host
// recently, so its next connections are relayed without decryption.
func (t *tlsTrust) wasRejected(pid int, host string, now time.Time) bool {
	return t.rejected.Was(pid, host, now)
}

// The certificate-class alerts a client sends when it refuses a leaf.
// crypto/tls keeps its alert constants unexported, so they are named here
// from the TLS specification: bad_certificate, unsupported_certificate and
// unknown_ca — the same set the QUIC path counts as refusals.
const (
	alertBadCertificate         = tls.AlertError(42)
	alertUnsupportedCertificate = tls.AlertError(46)
	alertUnknownCA              = tls.AlertError(48)
)

// certificateRefusal reports a client handshake failure whose alert names the
// certificate itself as the problem — the same alerts the QUIC path counts as
// refusals. Any other failure (a reset, a version mismatch, a timeout) says
// nothing about trust and is not remembered.
//
// crypto/tls delivers the client's alert two ways: wrapped in the handshake
// error as an AlertError, or — the path a refusing client actually takes —
// as permanentError{net.OpError{Op: "remote error", Err: alert}} whose alert
// type is unexported, so the alert is recognized through its message.
func certificateRefusal(err error) bool {
	if alert, ok := peerAlert(err); ok {
		return isCertificateAlert(alert)
	}
	return false
}

func peerAlert(err error) (tls.AlertError, bool) {
	var direct tls.AlertError
	if errors.As(err, &direct) {
		return direct, true
	}
	var opErr *net.OpError
	if !errors.As(err, &opErr) || opErr.Op != "remote error" || opErr.Err == nil {
		return 0, false
	}
	switch opErr.Err.Error() {
	case "tls: bad certificate":
		return alertBadCertificate, true
	case "tls: unsupported certificate":
		return alertUnsupportedCertificate, true
	case "tls: unknown CA":
		return alertUnknownCA, true
	}
	return 0, false
}

func isCertificateAlert(alert tls.AlertError) bool {
	switch alert {
	case alertBadCertificate, alertUnsupportedCertificate, alertUnknownCA:
		return true
	}
	return false
}

// clientProcess resolves the owning process of a connection's client
// endpoint. ok is false when attribution is off or has not answered; callers
// treat an unknown process as one no process-dependent rule can clear.
func (s *Stack) clientProcess(ctx context.Context, connection Connection) (ipc.ProcessInfo, bool) {
	if s.config.Processes == nil {
		return ipc.ProcessInfo{}, false
	}
	info := s.config.Processes.Lookup(ctx, ipc.ProtoTCP, connection.Client)
	if info.Status != ipc.StatusResolved || info.PID <= 0 {
		return info, false
	}
	return info, true
}

// inTrustedTree reports whether the connection's client belongs to one of the
// trusted process trees.
func (s *Stack) inTrustedTree(ctx context.Context, connection Connection) bool {
	entries := s.trust.trustedEntries()
	if len(entries) == 0 {
		return false
	}
	info, ok := s.clientProcess(ctx, connection)
	if !ok {
		return false
	}
	path := info.Path
	if path == "" {
		path = procattr.PathOf(info.PID)
	}
	return proctree.BelongsTo(entries, info.PID, path)
}

// SetTLSTrust replaces the process trees whose TLS the stack may terminate in
// the "trusted" decrypt scope, and returns how many entries it holds.
func (s *Stack) SetTLSTrust(entries []ipc.TrustedProcess) int {
	return s.trust.setTrusted(entries)
}

// SetProtectedHosts replaces the hosts the stack always relays without
// decryption, and returns how many it holds.
func (s *Stack) SetProtectedHosts(hosts []string) int {
	clean := make(map[string]struct{}, len(hosts))
	for _, host := range hosts {
		name := normalizeHostKey(host)
		if name == "" {
			continue
		}
		clean[name] = struct{}{}
	}
	s.protectedMu.Lock()
	s.protected = clean
	s.protectedMu.Unlock()
	return len(clean)
}

// protectedRelay reports whether the host is one of Roar's protected service
// destinations, which are always relayed without decryption.
func (s *Stack) protectedRelay(host string) bool {
	name := normalizeHostKey(host)
	if name == "" {
		return false
	}
	s.protectedMu.RLock()
	defer s.protectedMu.RUnlock()
	_, ok := s.protected[name]
	return ok
}

// normalizeHostKey lowercases a host and strips a trailing dot and any
// bracketed IPv6 spelling, so a ClientHello's server name and a configured
// host compare equal.
func normalizeHostKey(host string) string {
	name := strings.ToLower(strings.TrimSpace(host))
	name = strings.TrimSuffix(name, ".")
	name = strings.TrimPrefix(name, "[")
	name = strings.TrimSuffix(name, "]")
	return name
}
