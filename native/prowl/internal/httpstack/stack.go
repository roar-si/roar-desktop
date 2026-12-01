// Package httpstack is the daemon's protocol stack above the relay: TLS
// interception with leaves from the control plane's authority, HTTP/1.1 and
// HTTP/2 servers, HTTP/1.1 and HTTP/2 upstreams, WebSocket and Server-Sent
// Events, the rule engine and breakpoints at every exchange's request and
// response boundaries, and the explicit proxy listener for proxy mode.
//
// It is a port of the control plane's reference proxy
// (src/main/network/proxy.ts) onto the daemon, held to it by the same tests: an
// exchange the reference would answer with a mock, a 502, a 408 or a streamed
// body is answered the same way here, and the flow it records says the same
// things. Two sources feed it: the transparent data plane hands it a
// connection the relay identified as TLS or HTTP (with the upstream already
// dialed — dial before handshake), and the proxy listener hands it absolute-form
// requests and CONNECT tunnels.
package httpstack

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// Emitter pushes events to the control plane.
type Emitter interface {
	Emit(event ipc.Event)
}

// Config is what the stack needs. Rules, Certs, Breakpoints and Bodies are
// shared with the engine's method table, which is how the control plane
// reaches them.
type Config struct {
	Logger      *slog.Logger
	Emitter     Emitter
	Rules       *rules.Engine
	Certs       *certs.Cache
	Breakpoints *Breakpoints
	Bodies      *BodyStore
	// Dial opens an upstream TCP connection. Nil dials directly; the
	// transparent data plane passes its dialer bound to the bypass interface
	// so the daemon never relays its own traffic back into the tunnel.
	Dial func(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
	// DialDatagram opens a connected upstream UDP socket for HTTP/3. Nil
	// dials directly; the data plane passes its bypass-bound dialer.
	DialDatagram func(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
	// Resolve looks a host name up. Nil uses the system resolver.
	Resolve func(ctx context.Context, host string) ([]netip.Addr, error)
	// Attribute names the process behind a flow's client endpoint, and
	// reports it with a flow-updated event. Nil attributes nothing.
	Attribute func(flowID string, client netip.AddrPort)
	// AttributeDatagram does the same for an HTTP/3 exchange, whose client
	// owns a UDP socket. Nil attributes nothing.
	AttributeDatagram func(flowID string, client netip.AddrPort)
	// RootCAs verifies upstream servers. Nil is the system pool.
	RootCAs *x509.CertPool
	// Processes attributes a connection's client endpoint to its owning
	// process, for the TLS trust decisions: the rejection memory and the
	// "trusted" decrypt scope (see trust.go). Nil disables them — wherever a
	// decision needs a process, the connection is relayed instead.
	Processes ProcessLookup
	// Now is the clock. Nil is time.Now.
	Now func() time.Time
}

// Settings are the person's choices for this run.
type Settings struct {
	// BodyLimit is the largest body kept per exchange.
	BodyLimit int
	// Decrypt terminates TLS; off relays every TLS connection blind.
	Decrypt bool
	// UpstreamHTTP3 is auto, always or never (UpstreamHTTP3*). Empty is auto.
	UpstreamHTTP3 string
	// DecryptScope limits TLS termination: empty or "all" terminates for
	// every client that accepts the leaf, "trusted" only for the process
	// trees SetTLSTrust named (trust.go).
	DecryptScope string
}

// Stack is the protocol stack for one interception run.
type Stack struct {
	config   Config
	logger   *slog.Logger
	now      func() time.Time
	settings atomic.Pointer[Settings]
	nextFlow atomic.Uint64
	run      string

	mu       sync.Mutex
	conns    map[net.Conn]struct{}
	closed   bool
	ctx      context.Context
	cancel   context.CancelFunc
	diagnose diagnosticLimiter
	altSvc   altSvcCache
	ech      echNames

	clientCertMu    sync.Mutex
	clientCertHosts map[string]time.Time

	// trust is the process state of TLS termination: the trusted trees of
	// the "trusted" scope and the clients' certificate refusals (trust.go).
	trust tlsTrust
	// protected are the hosts always relayed without decryption: Roar's own
	// AI providers and service endpoints.
	protectedMu sync.RWMutex
	protected   map[string]struct{}
}

// New builds a stack.
func New(config Config, settings Settings) *Stack {
	if config.Logger == nil {
		config.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.Rules == nil {
		config.Rules = rules.New()
	}
	if config.Bodies == nil {
		config.Bodies = NewBodyStore(0, 0, config.Now)
	}
	if config.Breakpoints == nil {
		config.Breakpoints = NewBreakpoints(config.Emitter, nil, 0)
	}
	ctx, cancel := context.WithCancel(context.Background())
	stack := &Stack{
		config: config,
		logger: config.Logger,
		now:    config.Now,
		conns:  map[net.Conn]struct{}{},
		ctx:    ctx,
		cancel: cancel,
		run:    strconv.FormatInt(config.Now().UnixMilli()%1_000_000_000, 36),
	}
	stack.diagnose.last = map[string]time.Time{}
	stack.SetSettings(settings)
	return stack
}

// SetSettings replaces the person's choices; exchanges already running keep
// the ones they started with.
func (s *Stack) SetSettings(settings Settings) {
	if settings.BodyLimit < 1024 {
		settings.BodyLimit = 2 << 20
	}
	s.settings.Store(&settings)
}

// Settings returns the current choices.
func (s *Stack) Settings() Settings { return *s.settings.Load() }

// Close ends every connection the stack is serving.
func (s *Stack) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	conns := make([]net.Conn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.conns = map[net.Conn]struct{}{}
	s.mu.Unlock()
	s.cancel()
	for _, conn := range conns {
		_ = conn.Close()
	}
}

// track registers a connection for Close, reporting false once closed.
func (s *Stack) track(conn net.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.conns[conn] = struct{}{}
	return true
}

func (s *Stack) untrack(conn net.Conn) {
	s.mu.Lock()
	delete(s.conns, conn)
	s.mu.Unlock()
}

// newFlowID names an exchange's flow. Ids are unique within a daemon run: the
// run prefix keeps an id from repeating across restarts, which the control
// plane's history keys on.
func (s *Stack) newFlowID() string {
	return "h" + s.run + "-" + strconv.FormatUint(s.nextFlow.Add(1), 36)
}

func (s *Stack) dial(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	if s.config.Dial != nil {
		return s.config.Dial(ctx, destination)
	}
	var dialer net.Dialer
	dialer.Timeout = 10 * time.Second
	return dialer.DialContext(ctx, "tcp", destination.String())
}

func (s *Stack) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	if addr, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{addr.Unmap()}, nil
	}
	if s.config.Resolve != nil {
		return s.config.Resolve(ctx, host)
	}
	resolved, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	out := make([]netip.Addr, 0, len(resolved))
	for _, addr := range resolved {
		out = append(out, addr.Unmap())
	}
	return out, nil
}

func (s *Stack) emit(event ipc.Event) {
	if s.config.Emitter != nil {
		s.config.Emitter.Emit(event)
	}
}

// diagnostic reports a condition the person can act on, at most once a minute
// per host and kind so a busy page cannot flood the history.
func (s *Stack) diagnostic(level, kind, host, message string) {
	if !s.diagnose.allow(kind+"\x00"+host, s.now()) {
		return
	}
	event := ipc.Event{Type: ipc.EventDiagnostic, Level: level, Message: message, Kind: diagnosticKinds[kind]}
	if event.Kind != "" && event.Kind != ipc.DiagnosticRuleOrigin {
		event.Host = strings.SplitN(host, "|", 2)[0]
	}
	s.emit(event)
}

// diagnosticKinds maps the stack's diagnostic reasons onto the wire's kinds.
var diagnosticKinds = map[string]string{
	"pinning":      ipc.DiagnosticPinning,
	"tls-upstream": ipc.DiagnosticTLSUpstream,
	"leaf":         ipc.DiagnosticLeaf,
	"rule-origin":  ipc.DiagnosticRuleOrigin,
	"mtls":         ipc.DiagnosticMTLS,
	"ech":          ipc.DiagnosticECH,
	"quic":         ipc.DiagnosticQUIC,
	"capture":      "capture",
}

// Diagnostic reports a condition on behalf of another layer (the QUIC path),
// under the same once-a-minute limit.
func (s *Stack) Diagnostic(level, kind, host, message string) {
	s.diagnostic(level, kind, host, message)
}

type diagnosticLimiter struct {
	mu   sync.Mutex
	last map[string]time.Time
}

func (d *diagnosticLimiter) allow(key string, now time.Time) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if last, ok := d.last[key]; ok && now.Sub(last) < time.Minute {
		return false
	}
	if len(d.last) > 4096 {
		d.last = map[string]time.Time{}
	}
	d.last[key] = now
	return true
}

// Connection describes a downstream connection handed to the stack.
type Connection struct {
	// Source is ipc.SourceTransparent or ipc.SourceProxy.
	Source string
	// Client is the application's end of the connection.
	Client netip.AddrPort
	// Destination is where the client meant to connect: the original
	// destination (transparent), or the CONNECT target's address when known.
	Destination netip.AddrPort
	// Host names the destination for a CONNECT tunnel, whose address is not
	// yet resolved.
	Host string
	// Port is the destination port.
	Port int
	// Upstream is the connection the data plane dialed before the client's
	// handshake; nil means the stack dials its own.
	Upstream net.Conn
}

// ErrPassthrough tells the caller the stack declined the connection and it must
// be relayed blind. The bytes already read are the caller's to replay.
var ErrPassthrough = errors.New("httpstack: the connection is relayed blind")

// Outcome reports what the stack did with a connection it declined, so the
// transparent data plane can record its passthrough flow accurately.
type Outcome struct {
	// Scheme is "https" for a TLS connection the stack did not decrypt.
	Scheme string
	// Host is the server name the client asked for, when it sent one.
	Host string
	// Reason says why the connection was relayed blind.
	Reason string
	// Inspection is metadata-only when the connection's encryption cannot be
	// opened at all (Encrypted Client Hello); empty means passthrough.
	Inspection string
	// Rules names the connection rule that chose passthrough, with its trace.
	Rules []string
	Trace []ipc.RuleTraceEntry
}

func (c Connection) authority(host string) string {
	if host == "" {
		host = c.Destination.Addr().Unmap().String()
	}
	port := c.Port
	if port == 0 {
		port = int(c.Destination.Port())
	}
	return net.JoinHostPort(host, strconv.Itoa(port))
}

func (c Connection) String() string {
	return fmt.Sprintf("%s %s -> %s", c.Source, c.Client, c.authority(c.Host))
}
