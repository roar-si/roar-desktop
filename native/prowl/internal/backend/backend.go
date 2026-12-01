// Package backend implements the engine's Backend: the component that turns
// interception on and off and, between the two, turns the tunnel's flows into
// relays.
//
// It wires four layers together, each of which owns its own decisions: the
// tunnel device (internal/tun) provides whole IP packets; the route manager
// (internal/routes) steers the machine's traffic into it and restores the
// machine afterwards; the protocol stack (internal/netstack) turns packets
// into accepted connections and datagram sessions, handing the backend the
// original destination of each; and the flow layer (internal/flow) tracks the
// resulting relays, bounds them, and dials the upstream sockets. What is left
// for this package is the order of operations, the failure paths, and the
// connection semantics the plan assigns to the backend:
//
//   - Dial before handshake. A TCP connection is dialed upstream first, and
//     the client's handshake completes only after the dial succeeded. An
//     unreachable destination therefore reaches the application as a real
//     connection failure — a reset — and never as a connection that opens and
//     dies. The dial is bounded by the flow layer's timeout.
//
//   - The peek. After the upstream connection exists, the client's first bytes
//     are buffered for protocol identification with the plan's 5 s timeout and
//     64 KiB cap, and the peek ends as soon as the client has said enough, so
//     a request is never held for the timeout. The upstream is watched at the
//     same time: a server-first protocol (SSH, SMTP, MySQL) ends the peek with
//     its banner, which is relayed to the client the moment it arrives, never
//     blocked behind a client that is correctly waiting for it. Bytes that
//     arrived on either side are relayed first, so nothing is lost to the
//     peek.
//
//   - The protocol stack above the peek. A connection whose first bytes are a
//     TLS ClientHello or an HTTP request is handed to internal/httpstack with
//     its upstream already dialed; the stack terminates TLS with a leaf from
//     the control plane, applies the rules and breakpoints, and reports one
//     flow per exchange. Everything else — a server-first protocol, an unknown
//     one, TLS the person chose not to decrypt or for which no leaf exists —
//     is a blind splice recorded as `passthrough`, with the peeked bytes handed
//     to the upstream socket untouched.
//
//   - The explicit proxy listener. Proxy mode runs the same stack behind a
//     loopback HTTP proxy, with or without the tunnel.
//
//   - Fail-open teardown. Every step of Start that can fail after an earlier
//     step succeeded undoes the earlier step before reporting the failure; and
//     Stop is idempotent, so the engine's watchdog can order a teardown after
//     a control-plane loss and a user can order one at the same moment
//     without harm.
package backend

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"time"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/dns"
	"roar.app/prowl/internal/engine"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netmon"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/quic"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/rules"
	"roar.app/prowl/internal/tun"
	"roar.app/prowl/internal/wire"
)

// HTTPConfig is the protocol stack's shared state. The rule engine, the
// breakpoints, the leaf cache and the body store outlive an interception run:
// the engine's method table reaches them between runs, and a leaf cached in
// one run still serves the next. A nil Certs runs no TLS interception.
type HTTPConfig struct {
	Rules       *rules.Engine
	Certs       *certs.Cache
	Breakpoints *httpstack.Breakpoints
	Bodies      *httpstack.BodyStore
	// RootCAs verifies upstream servers. Nil is the system pool.
	RootCAs *x509.CertPool
}

// Emitter pushes events to the control plane. It is satisfied by the engine's
// emitter and by the control server; a nil emitter means the backend runs
// without reporting flows, which is a caller's choice, not a failure.
type Emitter interface {
	Emit(event ipc.Event)
}

// UpstreamDialer opens the daemon's upstream sockets. *flow.Dialer is the
// production implementation; the seam exists because the binding to the
// bypass interface is a decision taken from the routing table at start, and
// because tests stand in a dialer of their own.
type UpstreamDialer interface {
	Dial(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
	DialDatagram(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
}

// ProcessAttributor names the process behind a flow's client endpoint. The
// process-attribution resolver is the production implementation; nil disables
// attribution entirely, and the flows are reported without a process.
type ProcessAttributor interface {
	// Run keeps the socket-table snapshots warm until ctx is done. It is
	// started with interception and stopped with it, so a daemon that is not
	// intercepting reads no tables.
	Run(ctx context.Context)
	// Lookup attributes a flow's client endpoint. It is bounded on its own —
	// the packet path never waits for it — and always answers, resolved or
	// unresolved with the mechanism that was tried.
	Lookup(ctx context.Context, protocol string, client netip.AddrPort) ipc.ProcessInfo
}

// Config is what the backend needs to run. The zero Tunnel configuration is a
// valid tunnel on every platform; the zero Flow configuration takes the flow
// layer's defaults.
type Config struct {
	// Logger receives the backend's own decisions. Nil means the default.
	Logger *slog.Logger
	// Tunnel is the tunnel configuration: name and MTU.
	Tunnel tun.Config
	// Flow bounds and times the relays. Zero means the defaults.
	Flow flow.Config
	// OpenTunnel creates the device. Nil opens the platform tunnel with
	// tun.Open and gives its host side the protocol stack's peer addresses
	// (openAddressedTunnel), which needs the platform's privilege.
	OpenTunnel func(tun.Config) (netstack.Device, error)
	// Routes is the platform routing table. Nil uses routes.NewSystem().
	Routes routes.System
	// Dialer opens the upstream sockets. Nil builds one from the machine's
	// pre-existing default-route interface, which is the production behavior.
	Dialer UpstreamDialer
	// ResolveInterface is the platform's interface-index lookup, used when a
	// reinstall rebuilds the upstream dialer. Nil uses flow.ResolveInterface,
	// the production behavior.
	ResolveInterface func(name string) (int, error)
	// Resolvers lists the machine's DNS servers for DNS interception's host
	// routes. Nil reads the platform's (routes.SystemResolvers).
	Resolvers func(tunnel string) ([]netip.Addr, error)
	// Processes attributes flows to the processes that own their sockets.
	// Nil disables attribution: flows are reported without a process, which
	// is the honest answer of a build that cannot know.
	Processes ProcessAttributor
	// Emitter receives flow events.
	Emitter Emitter
	// Packets receives a copy of every packet that crosses the tunnel, for
	// live capture. Nil taps nothing, and the tunnel is handed to the
	// protocol stack untouched.
	Packets PacketTap
	// JournalPath is where the installed route set is recorded so a crash can be
	// recovered by `doctor --fix`. Empty disables the record, which is what a
	// test wants; the daemon always names the file in its state directory.
	JournalPath string
	// HTTP is the protocol stack's shared state.
	HTTP HTTPConfig
}

// Backend is the daemon's data plane. It is constructed once and driven by the
// engine: Start, then a lifetime of flows, then Stop.
type Backend struct {
	config  Config
	logger  *slog.Logger
	emitter Emitter

	// opMu serialises Start and Stop, which the engine also serialises; the
	// extra lock keeps the backend honest on its own.
	opMu sync.Mutex

	mu sync.RWMutex
	// live is everything Start put in place and Stop takes down. A nil stack
	// means the data plane is not running.
	live liveState

	degraded bool

	// trust is the set of client processes whose QUIC may be terminated.
	trust quicTrust

	// tunnels names the tunnels this backend opened: zero time while open,
	// the close time after. The network monitor never classifies one of them
	// as a VPN while it is open or within ownTunnelGrace of closing.
	tunnelsMu sync.Mutex
	tunnels   map[string]time.Time
}

// ownTunnelGrace is how long a closed tunnel's name stays the daemon's own.
// The operating system withdraws a closed tunnel's routes within moments; past
// this window the name may belong to someone else's tunnel (a VPN client can be
// handed the same utun number), and that one must be detected.
const ownTunnelGrace = 30 * time.Second

// OwnTunnel reports whether an interface is a tunnel this backend opened and
// still owns or closed within the grace window.
func (b *Backend) OwnTunnel(name string) bool {
	if name == "" {
		return false
	}
	b.tunnelsMu.Lock()
	defer b.tunnelsMu.Unlock()
	closed, ok := b.tunnels[name]
	return ok && (closed.IsZero() || time.Since(closed) < ownTunnelGrace)
}

func (b *Backend) recordTunnel(name string, closed bool) {
	if name == "" {
		return
	}
	b.tunnelsMu.Lock()
	defer b.tunnelsMu.Unlock()
	if b.tunnels == nil {
		b.tunnels = map[string]time.Time{}
	}
	if closed {
		b.tunnels[name] = time.Now()
	} else {
		b.tunnels[name] = time.Time{}
	}
	for tunnel, at := range b.tunnels {
		if !at.IsZero() && time.Since(at) >= ownTunnelGrace {
			delete(b.tunnels, tunnel)
		}
	}
}

// liveState is the running data plane. It is replaced wholesale by Start and
// cleared by Stop, always under Backend.mu.
type liveState struct {
	stack        *netstack.Stack
	flows        *flow.Manager
	routeManager *routes.Manager
	dialer       UpstreamDialer

	interfaceName string
	addresses     []string
	bypass        string
	routeSet      []ipc.Route
	// captureLan is the start choice the route reinstall replays: a network
	// change rebuilds the plan, and it must rebuild it the way the person
	// asked for, not the plan's default.
	captureLan bool
	// processesCtx drives the attribution resolver's refresh loop, and
	// processesCancel ends it with Stop.
	processesCtx    context.Context
	processesCancel context.CancelFunc

	// active marks a running data plane in either mode; stack is nil in
	// proxy-only mode, which has no tunnel.
	active bool
	// http is the protocol stack for this run, and proxy its explicit
	// listener when proxy mode was asked for.
	http  *httpstack.Stack
	proxy *httpstack.ProxyListener
	// params are the start's choices: decryption, QUIC and DNS
	// interception, the upstream HTTP/3 mode.
	params ipc.StartParams
	// quic terminates trusted clients' QUIC, dns serves intercepted DNS, and
	// router correlates QUIC connection IDs across tuples; quic and dns are
	// nil when their interception is off.
	quic   *quic.Mux
	dns    *dns.Server
	router *quic.Router
	// resolvers are the DNS servers steered into the tunnel, for the status.
	resolvers []string
}

// ErrNoBypass reports that the machine no longer has a default route to bind
// upstream sockets to. A reinstall that finds this state must fail open, and
// the monitor's reactor is what turns the error into that teardown.
var ErrNoBypass = errors.New("backend: the machine has no default route to bind upstream sockets to")

// New builds a backend. Nothing is opened here: Start does the privileged
// work, so a constructed backend is cheap and side-effect free.
func New(config Config) *Backend {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	// The relay reads its bounds from this copy on every flow, so the zero
	// values a production build passes must already mean the defaults here:
	// a raw zero Flow made every TCP flow fail its peek ("the peek limit is
	// 0") while the flow manager, which defaults its own copy, ran fine.
	config.Flow = config.Flow.WithDefaults()
	return &Backend{config: config, logger: logger, emitter: config.Emitter}
}

// Start turns interception on.
//
// The order is the plan's: the tunnel first (nothing else can work without
// it), then the route set (installed through the tunnel's name), then the
// protocol stack over the tunnel with this backend's handlers. Any failure
// undoes everything before it, so a Start either completes or leaves the
// machine exactly as it found it.
func (b *Backend) Start(ctx context.Context, params ipc.StartParams) (engine.BackendStatus, error) {
	b.opMu.Lock()
	defer b.opMu.Unlock()

	b.mu.RLock()
	running := b.live.active
	b.mu.RUnlock()
	if running {
		return b.Snapshot(), engine.Refuse(wire.ErrAlreadyRunning, "Interception is already on.")
	}
	if !params.Transparent && params.Proxy == nil {
		return b.Snapshot(), engine.Refuse(wire.ErrInvalidArgument,
			"Start needs the tunnel, the proxy listener, or both.")
	}
	if !params.Transparent {
		return b.startProxyOnly(ctx, params)
	}

	openTunnel := b.config.OpenTunnel
	if openTunnel == nil {
		openTunnel = openAddressedTunnel
	}
	device, err := openTunnel(b.config.Tunnel)
	if err != nil {
		return engine.BackendStatus{}, tunnelRefusal(err)
	}
	// The flow table exists before the tap is installed, so the tap's
	// comments can name the flow behind each packet from the first one.
	flows, err := flow.NewManager(b.config.Flow)
	if err != nil {
		_ = device.Close()
		return engine.BackendStatus{}, engine.Refuse(wire.ErrInvalidArgument, "%s", err)
	}
	// The tap sees exactly what the stack sees, in both directions; it is in
	// place from the first packet, so a capture started at any moment of this
	// run has the tunnel's whole traffic from then on. It is also handed the
	// flow table, so each packet's comment can name the flow it belonged to.
	device = tapDevice(device, b.config.Packets, flows)
	b.recordTunnel(device.Name(), false)
	defer func() {
		// A start that did not complete closed the tunnel again.
		if b.TunnelName() != device.Name() {
			b.recordTunnel(device.Name(), true)
		}
	}()

	system := b.config.Routes
	if system == nil {
		system = routes.NewSystem()
	}
	// The bypass interface is the machine's own path to the internet, read
	// before the route set exists: upstream sockets bind to it so the daemon
	// never relays its own traffic back into the tunnel.
	table, err := system.Read(ctx)
	if err != nil {
		_ = device.Close()
		return engine.BackendStatus{}, engine.Refuse(wire.ErrRouteConflict, "Reading the routing table: %s", err)
	}
	bypass, ok := netmon.BypassInterface(table, device.Name())
	if !ok {
		_ = device.Close()
		return engine.BackendStatus{}, engine.Refuse(wire.ErrRouteConflict,
			"The machine has no default route to bind upstream sockets to, so interception cannot keep its own traffic out of the tunnel.")
	}

	dialer := b.config.Dialer
	if dialer == nil {
		// The production dialer binds to the bypass interface, and binding on
		// Windows and macOS is by index, resolved once here so a dial carries
		// no name lookup. An interface that cannot be resolved has vanished
		// since the table was read; starting would mean dialing into the
		// tunnel, so the start is refused instead.
		index, err := flow.ResolveInterface(bypass)
		if err != nil {
			_ = device.Close()
			return engine.BackendStatus{}, engine.Refuse(wire.ErrRouteConflict, "%s", err)
		}
		dialer = &flow.Dialer{Interface: bypass, Index: index}
	}
	// The upstream tee: the daemon's own sockets bypass the tunnel, so its
	// upstream leg is captured through synthesised packets rather than the
	// tap on the device.
	dialer = withTap(dialer, b.config.Packets)

	manager := routes.NewManager(system)
	resolvers := b.dnsResolvers(params.DNS, device.Name())
	plan, err := manager.Apply(ctx, routes.Options{Tunnel: device.Name(), CaptureLan: params.CaptureLan, Resolvers: resolvers, JournalPath: b.config.JournalPath})
	if err != nil {
		_ = device.Close()
		return engine.BackendStatus{}, engine.Refuse(wire.ErrRouteConflict, "%s", err)
	}

	state := liveState{
		flows:         flows,
		routeManager:  manager,
		dialer:        dialer,
		interfaceName: device.Name(),
		bypass:        bypass,
		routeSet:      routeReport(plan),
		captureLan:    params.CaptureLan,
		active:        true,
		params:        params,
		resolvers:     resolverStrings(resolvers),
		router:        quic.NewRouter(),
	}
	state.http = b.newStack(params)
	state.quic, state.dns = b.newUDPServices(params, state.http, state.router)

	// Process attribution runs for exactly as long as interception does: the
	// snapshots are warm from the first flow, and a stopped daemon reads no
	// tables. The lifetime is the backend's own, not the start request's.
	if b.config.Processes != nil {
		runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		state.processesCtx = runCtx
		state.processesCancel = cancel
		go b.config.Processes.Run(runCtx)
	}

	// The handlers read the flow manager and the dialer from the live state,
	// and the stack delivers packets to them the moment it opens — on a busy
	// machine the first datagram is already waiting. The live state is
	// therefore published before the stack exists; published after, a packet
	// in between met a nil flow manager and the daemon crashed.
	b.mu.Lock()
	b.live = state
	b.mu.Unlock()

	stack, err := netstack.Open(netstack.Config{TCP: b.handleTCP, UDP: b.handleUDP}, device)
	if err != nil {
		// The stack owns the device only once Open succeeds; a failed Open
		// leaves it open for this cleanup.
		b.mu.Lock()
		b.live = liveState{}
		b.mu.Unlock()
		if state.processesCancel != nil {
			state.processesCancel()
		}
		state.http.Close()
		if state.quic != nil {
			state.quic.Close()
		}
		flows.Close()
		if restoreErr := manager.Restore(ctx); restoreErr != nil {
			b.logger.Error("backend: restoring the routes after a failed start", "error", restoreErr)
		}
		_ = device.Close()
		return engine.BackendStatus{}, engine.Refuse(wire.ErrTun, "Starting the protocol stack: %s", err)
	}
	state.stack = stack
	state.addresses = stack.Addresses()

	b.mu.Lock()
	b.live.stack = stack
	b.live.addresses = state.addresses
	b.mu.Unlock()

	if params.Proxy != nil {
		proxy, err := state.http.ListenProxy(params.Proxy.Host, params.Proxy.Port)
		if err != nil {
			// The whole start is undone: the person asked for both paths.
			_ = b.stopLocked(ctx)
			return engine.BackendStatus{}, engine.Refuse(wire.ErrUnavailable, "%s", err)
		}
		b.mu.Lock()
		b.live.proxy = proxy
		b.mu.Unlock()
	}

	b.logger.Info("backend: interception started",
		"interface", state.interfaceName,
		"bypass", state.bypass,
		"routes", len(state.routeSet),
		"captureLan", params.CaptureLan)
	return b.Snapshot(), nil
}

// Stop turns interception off and restores the machine. It is idempotent, so a
// fail-open teardown can run after a partial start and a user's stop can race
// the watchdog's without harm.
//
// The routes go first, so the machine is never routed into a tunnel that is
// already gone: from that moment new connections take the machine's own path.
// It is also the only order that works on Windows and macOS, where closing the
// tunnel removes the interface and its routes with it — a restore that ran
// afterwards would be asked to delete routes through an interface that no
// longer exists. The stack closes second, which ends every accepted flow and
// unblocks the read loop; the flow manager closes last, which cancels every
// dial in progress and closes every socket a relay holds. This is the same
// order the failed-start path in Start already uses.
func (b *Backend) Stop(ctx context.Context) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	return b.stopLocked(ctx)
}

// stopLocked is Stop under the operation lock.
func (b *Backend) stopLocked(ctx context.Context) error {
	b.mu.Lock()
	state := b.live
	b.live = liveState{}
	b.mu.Unlock()

	if state.stack == nil && state.flows == nil && state.routeManager == nil && state.http == nil && state.proxy == nil && state.quic == nil {
		return nil
	}
	defer b.recordTunnel(state.interfaceName, true)

	var failures []error
	if state.processesCancel != nil {
		state.processesCancel()
	}
	// The proxy listener and the protocol stack go first: they hold client
	// connections the routes are about to stop delivering, and a held
	// breakpoint must be released rather than left waiting for a stack that
	// is gone.
	if state.proxy != nil {
		if err := state.proxy.Close(); err != nil {
			b.logger.Warn("backend: closing the proxy listener", "error", err)
		}
	}
	if b.config.HTTP.Breakpoints != nil {
		_, _ = b.config.HTTP.Breakpoints.Clear(ctx)
	}
	if state.quic != nil {
		state.quic.Close()
	}
	if state.http != nil {
		state.http.Close()
	}
	if state.routeManager != nil {
		if err := state.routeManager.Restore(ctx); err != nil {
			failures = append(failures, fmt.Errorf("restoring the routing table: %w", err))
		}
	}
	if state.stack != nil {
		if err := state.stack.Close(); err != nil {
			failures = append(failures, fmt.Errorf("closing the protocol stack: %w", err))
		}
	}
	if state.flows != nil {
		state.flows.Close()
	}
	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	b.logger.Info("backend: interception stopped")
	return nil
}

// SendDial opens the TCP connection a network_send executes over. While
// interception runs it is the data plane's own upstream dialer — bound to the
// bypass interface, so the send never re-enters the tunnel, and tapped by a
// live capture like any other upstream leg; while it is off there is no tunnel
// to avoid, and the send dials directly.
func (b *Backend) SendDial(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	b.mu.RLock()
	dialer := b.live.dialer
	b.mu.RUnlock()
	if dialer == nil {
		var direct net.Dialer
		return direct.DialContext(ctx, "tcp", destination.String())
	}
	return dialer.Dial(ctx, destination)
}

// OwnPorts names the loopback ports the data plane listens on — the explicit
// proxy listener in proxy mode — so a send can never be pointed back into the
// daemon.
func (b *Backend) OwnPorts() []int {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.live.proxy == nil {
		return nil
	}
	return []int{b.live.proxy.Port()}
}

// TunnelName names the interface the data plane runs through, or empty when
// interception is off. The network monitor watches on its behalf.
func (b *Backend) TunnelName() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.live.interfaceName
}

// Bypass names the interface the upstream sockets are bound to, or empty when
// interception is off. The monitor compares it with a fresh classification to
// decide whether the machine's path moved.
func (b *Backend) Bypass() string {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.live.bypass
}

// Reinstall rebuilds the route set and the upstream binding against the
// machine's current topology. The network monitor calls it after a change it
// has classified — a moved bypass interface, or the tunnel's routes wiped by
// an interface flap. It is a no-op while interception is off.
//
// Any failure is returned for the monitor to fail open on: a route set that
// is half old and half new is exactly the state that blackholes a machine,
// so a reinstall that cannot complete must tear everything down instead.
func (b *Backend) Reinstall(ctx context.Context) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	b.mu.RLock()
	state := b.live
	b.mu.RUnlock()
	if state.stack == nil {
		return nil
	}
	return b.reinstall(ctx, state)
}

// Resume reinstates what sleep removed: the same rebuild a reinstall does,
// named separately because the monitor's wake path is a different decision —
// the machine's topology may have moved while it was asleep.
func (b *Backend) Resume(ctx context.Context) error {
	return b.Reinstall(ctx)
}

// Suspend removes the route set before the machine sleeps, so the kernel
// cannot wake holding routes to an interface the power state took away. The
// tunnel and the stack stay up; Resume puts the routes back.
func (b *Backend) Suspend(ctx context.Context) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	b.mu.RLock()
	state := b.live
	b.mu.RUnlock()
	if state.routeManager == nil {
		return nil
	}
	if err := state.routeManager.Restore(ctx); err != nil {
		return fmt.Errorf("backend: removing the routes for sleep: %w", err)
	}
	b.logger.Info("backend: the route set is down for sleep")
	return nil
}

// reinstall does the work Reinstall and Resume share, against the live state
// they read under the operation lock.
func (b *Backend) reinstall(ctx context.Context, state liveState) error {
	system := b.config.Routes
	if system == nil {
		system = routes.NewSystem()
	}
	table, err := system.Read(ctx)
	if err != nil {
		return fmt.Errorf("backend: reading the routing table for a reinstall: %w", err)
	}
	bypass, ok := netmon.BypassInterface(table, state.interfaceName)
	if !ok {
		return ErrNoBypass
	}
	// Binding on Windows and macOS is by index, resolved here so a dial
	// carries no name lookup. An interface that cannot be resolved has
	// vanished since the table was read — the same no-bypass situation.
	resolve := b.config.ResolveInterface
	if resolve == nil {
		resolve = flow.ResolveInterface
	}
	index, err := resolve(bypass)
	if err != nil {
		return ErrNoBypass
	}
	dialer := withTap(&flow.Dialer{Interface: bypass, Index: index}, b.config.Packets)

	// The old route set comes out before the new one goes in; the manager
	// then builds a fresh plan against the table just read. A restore that
	// fails leaves the machine half-covered, which the caller fails open on.
	if err := state.routeManager.Restore(ctx); err != nil {
		return fmt.Errorf("backend: removing the old route set: %w", err)
	}
	// A network change can bring new resolvers with it.
	resolvers := b.dnsResolvers(state.params.DNS, state.interfaceName)
	plan, err := state.routeManager.Apply(ctx, routes.Options{Tunnel: state.interfaceName, CaptureLan: state.captureLan, Resolvers: resolvers, JournalPath: b.config.JournalPath})
	if err != nil {
		return fmt.Errorf("backend: installing the route set again: %w", err)
	}

	b.mu.Lock()
	live := b.live
	live.dialer = dialer
	live.bypass = bypass
	live.routeSet = routeReport(plan)
	live.resolvers = resolverStrings(resolvers)
	b.live = live
	b.mu.Unlock()
	// A new path invalidates what the old one learned about HTTP/3.
	if live.http != nil {
		live.http.FlushDiscovery()
	}
	b.logger.Info("backend: interception reinstalled",
		"bypass", bypass, "routes", len(live.routeSet))
	return nil
}

// Snapshot reports what the backend has in place right now, without changing
// anything. It is what the engine's status endpoint reports.
func (b *Backend) Snapshot() engine.BackendStatus {
	b.mu.RLock()
	state := b.live
	b.mu.RUnlock()

	status := engine.BackendStatus{}
	if state.proxy != nil {
		status.Proxy = &ipc.ProxyParams{Host: state.proxy.Host(), Port: state.proxy.Port()}
	}
	if state.stack == nil {
		return status
	}
	status.Interface = state.interfaceName
	status.Addresses = state.addresses
	status.Routes = state.routeSet
	status.BypassInterface = state.bypass
	status.Resolvers = state.resolvers

	stats := state.stack.Stats()
	status.Bytes = ipc.ByteCounts{In: stats.BytesIn, Out: stats.BytesOut}
	status.Drops = ipc.DropCounts{
		Tun:   stats.Dropped,
		Queue: state.flows.Refused() + state.flows.Dropped(),
	}
	status.Flows = state.flows.Live()
	return status
}

// SetDegraded records that the control plane has gone quiet. Plaintext HTTP
// and TLS flows whose leaves are cached continue; a new TLS host is relayed
// blind, never blackholed and never held for an app that is not there.
func (b *Backend) SetDegraded(degraded bool) {
	b.mu.Lock()
	b.degraded = degraded
	b.mu.Unlock()
	// Degraded means only flows whose leaves are cached are decrypted; a new
	// TLS host is relayed blind until the control plane returns.
	if b.config.HTTP.Certs != nil {
		b.config.HTTP.Certs.SetDegraded(degraded)
	}
}

// Degraded reports whether the control plane is currently considered silent.
func (b *Backend) Degraded() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.degraded
}

// flowRecord is what one flow's finish event will report. The handler
// goroutine fills it as the flow proceeds; the deferred emit reads it once the
// flow has ended, on every return path.
type flowRecord struct {
	// started records that the flow-started event went out, so the finish
	// event is published exactly when a start was.
	started      bool
	err          error
	sent         int64
	received     int64
	upstreamPort *int
	// rules and trace name the connection rule that decided the flow.
	rules []string
	trace []ipc.RuleTraceEntry
}

// handleTCP runs one intercepted connection attempt: dial upstream first,
// complete the client's handshake second, peek third, relay last.
func (b *Backend) handleTCP(request *netstack.TCPRequest) {
	b.mu.RLock()
	flows, dialer, config, stack := b.live.flows, b.live.dialer, b.config.Flow, b.live.http
	b.mu.RUnlock()
	if flows == nil || dialer == nil {
		// A request the stack delivered while Stop was tearing the data plane
		// down: there is nothing to relay it with, and the truthful answer is
		// a reset.
		request.Reject()
		return
	}

	handle, err := flows.Start(flow.Key{
		Protocol: ipc.ProtoTCP,
		Client:   request.Source,
		Server:   request.Destination,
	})
	if err != nil {
		// The table is full or the teardown has begun. The client is reset —
		// the truth: the daemon declined it — and the refusal is already
		// counted by the manager.
		request.Reject()
		return
	}
	record := &flowRecord{}
	// The connection's own flow is published only when the connection is
	// relayed blind or fails before identification: a connection the
	// protocol stack serves is reported as its exchanges instead, one flow
	// each, and a connection-level row beside them would count it twice.
	defer func() {
		// The flow leaves the table before its finish event is published, so
		// a status read after the event sees the slot free.
		flows.Finish(handle)
		if record.started {
			b.emitFinish(handle, record)
		}
	}()
	begin := func(outcome httpstack.Outcome) {
		if record.started {
			return
		}
		record.started = true
		b.emitStartFor(handle, ipc.ProtoTCP, ipc.TransportTCP, request.Destination, outcome)
		b.attribute(handle, ipc.ProtoTCP, request.Source)
	}

	// Dial before handshake: the upstream dial carries the client's SYN
	// retransmissions on its back. A dial that fails resets the client, so an
	// unreachable destination is a real connection failure for the
	// application, while one that succeeds is followed immediately by the
	// client's handshake — no window in which the client believes in a
	// connection the daemon cannot carry.
	upstream, err := dialer.Dial(handle.Context(), request.Destination)
	if err != nil {
		begin(httpstack.Outcome{})
		record.err = err
		request.Reject()
		b.logger.Info("backend: the upstream dial failed",
			"flow", handle.ID, "destination", request.Destination, "error", err)
		return
	}
	handle.Track(upstream)

	client, err := request.Accept()
	if err != nil {
		// The client is gone before its handshake completed; the upstream
		// socket is tracked and closes with the flow.
		begin(httpstack.Outcome{})
		record.err = err
		b.logger.Info("backend: the client's handshake failed", "flow", handle.ID, "error", err)
		return
	}
	handle.Track(client)

	// The peek: buffer just enough to identify a protocol, for just long
	// enough, while watching the upstream. A client that speaks is relayed as
	// soon as it has said enough — in this phase its first bytes, since no
	// protocol stack sits above the peek — so a request is never held for the
	// timeout. An upstream that speaks first is the server-first case (SSH,
	// SMTP, MySQL): its banner ends the peek and reaches the client the moment
	// it arrives. Both are handed on untouched.
	first, err := flow.Identify(client, upstream, config.PeekLimit, config.PeekTimeout, httpstack.Enough)
	if err != nil {
		begin(httpstack.Outcome{})
		record.err = err
		b.logger.Info("backend: the peek failed", "flow", handle.ID, "error", err)
		return
	}
	// DNS over TCP goes to the DNS subsystem, which reports each query.
	if dnsServer := b.liveDNS(); dnsServer != nil && request.Destination.Port() == 53 && len(first.Upstream) == 0 && len(first.Client) > 2 {
		if dns.DescribeMessage(first.Client[2:]) != nil || len(first.Client) < 14 {
			_ = upstream.Close()
			dnsServer.ServeTCP(handle.Context(), request.Source, request.Destination, client, first.Client)
			return
		}
	}
	// A client that spoke first, in TLS or HTTP, goes to the protocol stack
	// with its upstream already connected. The stack declines what it does
	// not terminate, and the relay below carries it blind. The connection's
	// process is named quietly — the stack reports this connection as its
	// exchanges, so a flow-updated event for it would name a flow the
	// control plane never saw start, but the capture's packet comments still
	// want the process.
	var outcome httpstack.Outcome
	if stack != nil && len(first.Upstream) == 0 && (httpstack.IsTLSClientHello(first.Client) || httpstack.IsHTTPRequest(first.Client)) {
		b.attributeQuiet(handle, ipc.ProtoTCP, request.Source)
		connection := httpstack.Connection{
			Source:      ipc.SourceTransparent,
			Client:      request.Source,
			Destination: request.Destination,
			Upstream:    upstream,
		}
		served, err := stack.ServeIdentified(handle.Context(), httpstack.WithPrefix(client, first.Client), first.Client, connection)
		if !errors.Is(err, httpstack.ErrPassthrough) {
			return
		}
		outcome = served
		record.rules, record.trace = served.Rules, served.Trace
	}
	begin(outcome)
	if len(first.Upstream) > 0 {
		if _, err := client.Write(first.Upstream); err != nil {
			record.err = err
			b.logger.Info("backend: relaying the upstream's first bytes failed", "flow", handle.ID, "error", err)
			return
		}
		record.received += int64(len(first.Upstream))
	}
	if len(first.Client) > 0 {
		if _, err := upstream.Write(first.Client); err != nil {
			record.err = err
			b.logger.Info("backend: relaying the peeked bytes failed", "flow", handle.ID, "error", err)
			return
		}
		// The peek relayed these bytes itself; they belong to the flow's
		// request count exactly as much as the relay's own copies do.
		record.sent += int64(len(first.Client))
	}

	relayed := flow.Relay(handle.Context(), client, upstream, config.IdleTimeout)
	record.end(relayed, upstreamLocalPort(upstream))
}

// end records the relay's result, on top of whatever earlier steps already
// relayed — the peek's bytes are part of the request's count. The relay's own
// error is the flow's cause of death unless an earlier step already recorded
// one — a failed dial outranks whatever the teardown of its sockets then
// produced.
func (r *flowRecord) end(outcome flow.Outcome, upstreamPort *int) {
	r.sent += outcome.Sent
	r.received += outcome.Received
	r.upstreamPort = upstreamPort
	if r.err == nil {
		r.err = outcome.Err
	}
}

// emitStart publishes a flow-started event for a relay with no application
// protocol identified.
func (b *Backend) emitStart(handle *flow.Handle, protocol, transport string, destination netip.AddrPort) {
	b.emitStartFor(handle, protocol, transport, destination, httpstack.Outcome{})
}

// emitStartFor publishes a flow-started event for a relayed connection. A TLS
// connection relayed blind names its server and its scheme, which is all a
// passthrough flow can honestly say; anything else keeps an empty scheme.
func (b *Backend) emitStartFor(handle *flow.Handle, protocol, transport string, destination netip.AddrPort, outcome httpstack.Outcome) {
	if b.emitter == nil {
		return
	}
	// From here the flow is one the control plane saw, which is what makes
	// it one a capture's packet comment may name.
	handle.SetAnnounced()
	host := destination.Addr().String()
	if outcome.Host != "" {
		host = outcome.Host
	}
	inspection := ipc.InspectionPassthrough
	if outcome.Inspection != "" {
		inspection = outcome.Inspection
	}
	// DNS over TLS (port 853) is relayed blind; it is still DNS.
	if protocol == ipc.ProtoTCP && destination.Port() == 853 && outcome.Scheme == "https" {
		protocol = ipc.ProtoDNS
	}
	b.emitter.Emit(ipc.Event{
		Type: ipc.EventFlowStarted,
		Flow: &ipc.FlowStart{
			ID:        handle.ID,
			Source:    ipc.SourceTransparent,
			Protocol:  protocol,
			Transport: transport,
			Scheme:    outcome.Scheme,
			Host:      host,
			Port:      int(destination.Port()),
			Client: ipc.Endpoint{
				Address: handle.Key.Client.Addr().String(),
				Port:    int(handle.Key.Client.Port()),
			},
			Server: ipc.Endpoint{
				Address: destination.Addr().String(),
				Port:    int(destination.Port()),
			},
			StartedAt:  handle.StartedAt().UnixMilli(),
			Inspection: inspection,
		},
	})
}

// emitFinish publishes the flow-finished event. There is no silent close: a
// flow that ended on a dial failure, a reset or an idle timeout says so.
func (b *Backend) emitFinish(handle *flow.Handle, record *flowRecord) {
	if b.emitter == nil {
		return
	}
	finish := ipc.FlowFinish{
		ID:            handle.ID,
		EndedAt:       time.Now().UnixMilli(),
		RequestBytes:  record.sent,
		ResponseBytes: record.received,
		Rules:         nonNil(record.rules),
		RuleTrace:     nonNilTrace(record.trace),
	}
	if record.upstreamPort != nil {
		finish.UpstreamLocalPort = record.upstreamPort
	}
	if record.err != nil {
		message := record.err.Error()
		finish.Error = &message
	}
	b.emitter.Emit(ipc.Event{Type: ipc.EventFlowFinished, Finish: &finish})
}

// attributionRetryDelay is how long a miss waits before its one retry. The
// resolver refreshes every 500 ms, so the retry lands on the snapshot that
// registers the connection — a short-lived process's socket is in the table
// by then or it is gone for good.
const attributionRetryDelay = 600 * time.Millisecond

// feedWait is how long a flow still unresolved after its retry waits for the
// platform's event feed, whose real-time delivery lags by about a second.
const feedWait = 3 * time.Second

// feedAttributor is a ProcessAttributor with an event feed behind its
// snapshots (procattr.Resolver on Windows, with ETW).
type feedAttributor interface {
	AwaitFeed(ctx context.Context, protocol string, client netip.AddrPort, wait time.Duration) (ipc.ProcessInfo, bool)
}

// lateAttribution names, from the event feed, a flow its lookups left
// unresolved. The unresolved answer has already been reported, so a flow is
// never without one; this is the correction, when the feed saw the socket.
func (b *Backend) lateAttribution(ctx context.Context, protocol string, client netip.AddrPort, info ipc.ProcessInfo) (ipc.ProcessInfo, bool) {
	if info.Status == ipc.StatusResolved {
		return info, false
	}
	feed, ok := b.config.Processes.(feedAttributor)
	if !ok {
		return info, false
	}
	return feed.AwaitFeed(ctx, protocol, client, feedWait)
}

// attributeExchange names the process behind one of the protocol stack's
// exchange flows. The exchange's context is not the connection's, so the
// lookup is bounded on its own and outlives the exchange like any other.
func (b *Backend) attributeExchange(id string, client netip.AddrPort) {
	if b.config.Processes == nil || b.emitter == nil {
		return
	}
	go func() {
		ctx := context.Background()
		info := b.config.Processes.Lookup(ctx, ipc.ProtoTCP, client)
		if info.Status != ipc.StatusResolved {
			time.Sleep(attributionRetryDelay)
			info = b.config.Processes.Lookup(ctx, ipc.ProtoTCP, client)
		}
		b.emitUpdate(id, info)
		if late, ok := b.lateAttribution(ctx, ipc.ProtoTCP, client, info); ok {
			b.emitUpdate(id, late)
		}
	}()
}

// newStack builds the protocol stack for a run. The upstream dialer is read
// from the live state on every dial, so a network change that rebinds it
// reaches the stack's next connection.
func (b *Backend) newStack(params ipc.StartParams) *httpstack.Stack {
	config := b.config.HTTP
	dial := func(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
		b.mu.RLock()
		dialer := b.live.dialer
		b.mu.RUnlock()
		if dialer == nil {
			var direct net.Dialer
			direct.Timeout = 10 * time.Second
			return direct.DialContext(ctx, "tcp", destination.String())
		}
		return dialer.Dial(ctx, destination)
	}
	dialDatagram := func(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
		b.mu.RLock()
		dialer := b.live.dialer
		b.mu.RUnlock()
		if dialer == nil {
			var direct net.Dialer
			direct.Timeout = 10 * time.Second
			return direct.DialContext(ctx, "udp", destination.String())
		}
		return dialer.DialDatagram(ctx, destination)
	}
	stack := httpstack.New(httpstack.Config{
		Logger:            b.logger,
		Emitter:           b.emitter,
		Rules:             config.Rules,
		Certs:             config.Certs,
		Breakpoints:       config.Breakpoints,
		Bodies:            config.Bodies,
		Dial:              dial,
		DialDatagram:      dialDatagram,
		Attribute:         b.attributeExchange,
		AttributeDatagram: b.attributeDatagram,
		RootCAs:           config.RootCAs,
		Processes:         b.config.Processes,
	}, httpstack.Settings{BodyLimit: params.BodyLimit, Decrypt: params.Decrypt && config.Certs != nil, UpstreamHTTP3: params.UpstreamHTTP3, DecryptScope: params.DecryptScope})
	// The start carries the trust state the stack's TLS decisions need: the
	// trusted trees of the "trusted" scope and Roar's protected hosts. The
	// control plane replaces the trees later with tls.trust.
	stack.SetTLSTrust(params.TLSTrust)
	stack.SetProtectedHosts(params.ProtectedHosts)
	return stack
}

// SetTLSTrust replaces the process trees whose TLS the running stack may
// terminate in the "trusted" decrypt scope, and returns how many entries it
// holds. Zero means no run is active to hold them; the next start receives
// them as params.
func (b *Backend) SetTLSTrust(entries []ipc.TrustedProcess) int {
	b.mu.RLock()
	stack := b.live.http
	b.mu.RUnlock()
	if stack == nil {
		return 0
	}
	return stack.SetTLSTrust(entries)
}

// startProxyOnly runs the explicit proxy listener without the tunnel: proxy
// mode, which needs no privilege beyond a loopback port. Its upstream dials
// go through an unbound dialer — proxy mode installs no route set to escape —
// and the capture's tee wraps it like any other.
func (b *Backend) startProxyOnly(ctx context.Context, params ipc.StartParams) (engine.BackendStatus, error) {
	state := liveState{active: true, dialer: withTap(&flow.Dialer{}, b.config.Packets)}
	if b.config.Processes != nil {
		runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		state.processesCtx = runCtx
		state.processesCancel = cancel
		go b.config.Processes.Run(runCtx)
	}
	b.mu.Lock()
	b.live = state
	b.mu.Unlock()
	stack := b.newStack(params)
	proxy, err := stack.ListenProxy(params.Proxy.Host, params.Proxy.Port)
	if err != nil {
		stack.Close()
		if state.processesCancel != nil {
			state.processesCancel()
		}
		b.mu.Lock()
		b.live = liveState{}
		b.mu.Unlock()
		return engine.BackendStatus{}, engine.Refuse(wire.ErrUnavailable, "%s", err)
	}
	b.mu.Lock()
	b.live.http = stack
	b.live.proxy = proxy
	b.mu.Unlock()
	b.logger.Info("backend: proxy mode started", "proxy", fmt.Sprintf("%s:%d", proxy.Host(), proxy.Port()))
	return b.Snapshot(), nil
}

// attribute names a flow's process and reports it as a flow-updated event.
// It runs beside the relay, never in it: the lookup is bounded on its own,
// and the flow's events were already published without it. A miss is retried
// once — the plan's answer to short-lived flows — and the outcome, resolved
// or finally unresolved with the mechanism that was tried, is what the
// control plane sees.
func (b *Backend) attribute(handle *flow.Handle, protocol string, client netip.AddrPort) {
	if b.config.Processes == nil || b.emitter == nil {
		return
	}
	go func() {
		// The lookups outlive the flow on purpose: a flow that ends before its
		// attribution lands must still be reported, resolved or unresolved —
		// returning early would make a short-lived flow's process silently
		// missing, which is exactly what the retry exists to prevent. Each
		// lookup is bounded on its own.
		lookupCtx := context.WithoutCancel(handle.Context())
		info := b.config.Processes.Lookup(lookupCtx, protocol, client)
		if info.Status != ipc.StatusResolved {
			// The retry waits for the next snapshot, or for the flow's end,
			// whichever comes first: at the end the socket may still be in
			// the table, and later it is gone for good.
			select {
			case <-handle.Context().Done():
			case <-time.After(attributionRetryDelay):
			}
			info = b.config.Processes.Lookup(lookupCtx, protocol, client)
		}
		handle.SetProcess(info)
		b.emitUpdate(handle.ID, info)
		if late, ok := b.lateAttribution(lookupCtx, protocol, client, info); ok {
			handle.SetProcess(late)
			b.emitUpdate(handle.ID, late)
		}
	}()
}

// attributeQuiet names a flow's process without reporting it: the packets a
// capture taps belong to this flow's tuple, and their comments carry the
// process once it is known, but the flow itself is one the protocol stack
// reports as its exchanges — a flow-updated event for the connection would
// name a flow the control plane never saw start.
func (b *Backend) attributeQuiet(handle *flow.Handle, protocol string, client netip.AddrPort) {
	if b.config.Processes == nil {
		return
	}
	go func() {
		lookupCtx := context.WithoutCancel(handle.Context())
		info := b.config.Processes.Lookup(lookupCtx, protocol, client)
		if info.Status != ipc.StatusResolved {
			select {
			case <-handle.Context().Done():
			case <-time.After(attributionRetryDelay):
			}
			info = b.config.Processes.Lookup(lookupCtx, protocol, client)
		}
		handle.SetProcess(info)
		if late, ok := b.lateAttribution(lookupCtx, protocol, client, info); ok {
			handle.SetProcess(late)
		}
	}()
}

// emitUpdate publishes a flow's process attribution once it is known.
func (b *Backend) emitUpdate(id string, info ipc.ProcessInfo) {
	if b.emitter == nil {
		return
	}
	b.emitter.Emit(ipc.Event{Type: ipc.EventFlowUpdated, ID: id, Process: &info})
}

// routeReport renders the plan's tunnel routes the way the status reports
// them: the splits plus every takeover the plan is holding, since both are
// routes that steer traffic into the tunnel.
func routeReport(plan routes.RouteSet) []ipc.Route {
	out := make([]ipc.Route, 0, len(plan.Add)+len(plan.Takeovers))
	add := func(entry routes.Entry) {
		route := ipc.Route{Network: entry.Destination.String()}
		if !entry.OnLink() {
			route.Via = entry.Gateway.String()
		}
		if entry.Metric != 0 {
			metric := entry.Metric
			route.Metric = &metric
		}
		out = append(out, route)
	}
	for _, entry := range plan.Add {
		add(entry)
	}
	for _, change := range plan.Takeovers {
		add(change.After)
	}
	return out
}

// openAddressedTunnel opens the platform tunnel and gives its host side the
// addresses the operating system needs before it will route through it: the
// host's half of each point-to-point link whose other half the protocol stack
// holds (198.18.0.2/30 against the stack's 198.18.0.1/30, and the IPv6
// equivalent). Windows and macOS skip a route through an interface they cannot
// take a source address from, so an unaddressed tunnel would leave the route
// set steering nothing. An addressing failure closes the device and is a
// tunnel refusal: the machine is left exactly as it was.
func openAddressedTunnel(config tun.Config) (netstack.Device, error) {
	device, err := tun.Open(config)
	if err != nil {
		return nil, err
	}
	hosts := []netip.Prefix{
		routes.TunnelHostAddress(netstack.DefaultAddress),
		routes.TunnelHostAddress(netstack.DefaultAddress6),
	}
	if err := routes.AssignTunnelAddresses(device.Name(), hosts); err != nil {
		_ = device.Close()
		return nil, fmt.Errorf("%w: addressing the tunnel: %w", tun.ErrUnavailable, err)
	}
	return device, nil
}

// tunnelRefusal maps the tunnel package's typed refusals onto the daemon's
// typed errors, because the control plane answers E_NO_PRIVILEGE with "run the
// service" and E_TUN with "check the driver", and those are different fixes.
func tunnelRefusal(err error) error {
	switch {
	case errors.Is(err, tun.ErrPrivilege):
		return engine.Refuse(wire.ErrNoPrivilege, "%s", err)
	case errors.Is(err, tun.ErrConfig):
		return engine.Refuse(wire.ErrInvalidArgument, "%s", err)
	case errors.Is(err, tun.ErrUnavailable):
		return engine.Refuse(wire.ErrTun, "%s", err)
	default:
		return engine.Refuse(wire.ErrTun, "Opening the tunnel: %s", err)
	}
}

// upstreamLocalPort is the port the upstream socket dialed from, which packet
// captures correlate against. A socket whose address is not an IP one reports
// nothing rather than a made-up port.
func upstreamLocalPort(conn net.Conn) *int {
	switch addr := conn.LocalAddr().(type) {
	case *net.TCPAddr:
		port := addr.Port
		return &port
	case *net.UDPAddr:
		port := addr.Port
		return &port
	default:
		return nil
	}
}

// newUDPServices builds the run's QUIC and DNS layers, each only when its
// interception is on. QUIC termination also needs a certificate source; the
// router exists either way, since blind QUIC is correlated through it too.
func (b *Backend) newUDPServices(params ipc.StartParams, stack *httpstack.Stack, router *quic.Router) (*quic.Mux, *dns.Server) {
	if len(params.QUICTrust) > 0 {
		b.SetQUICTrust(params.QUICTrust)
	}
	var mux *quic.Mux
	if params.QUIC && b.config.HTTP.Certs != nil {
		mux = quic.NewMux(quic.Config{
			Logger: b.logger,
			Stack:  stack,
			Certs:  b.config.HTTP.Certs,
			Router: router,
			OnRejected: func(hello *quic.Hello, host string, cause error) {
				if hello == nil {
					return
				}
				if !quic.CertificateRefusal(cause) {
					// Not the leaf: a transport failure is not a reason to
					// stop terminating this client's QUIC for the host.
					stack.Diagnostic(ipc.LevelInfo, "quic", host, fmt.Sprintf("A QUIC connection for %s ended during its handshake (%v).", host, cause))
					return
				}
				b.trust.noteRejected(hello.OwnerPID, host)
				if httpstack.IsECHRequired(cause) {
					stack.NoteECHRequired(host)
				}
				stack.Diagnostic(ipc.LevelWarning, "pinning", host, fmt.Sprintf("A QUIC client did not accept Roar's certificate for %s (%v). Its next connections to the host are relayed with their metadata only; Roar does not bypass the pin.", host, cause))
			},
		})
	}
	var server *dns.Server
	if params.DNS {
		dial := func(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
			b.mu.RLock()
			dialer := b.live.dialer
			b.mu.RUnlock()
			if dialer == nil {
				return nil, errors.New("backend: the data plane is not running")
			}
			return dialer.Dial(ctx, destination)
		}
		dialDatagram := func(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
			b.mu.RLock()
			dialer := b.live.dialer
			b.mu.RUnlock()
			if dialer == nil {
				return nil, errors.New("backend: the data plane is not running")
			}
			return dialer.DialDatagram(ctx, destination)
		}
		server = dns.New(dns.Config{
			Logger:       b.logger,
			Emitter:      b.emitter,
			Rules:        b.config.HTTP.Rules,
			Dial:         dial,
			DialDatagram: dialDatagram,
			Discovery:    stack.NoteHTTPSRecord,
			ECHConfigs:   stack.NoteECHConfigs,
			Attribute: func(id string, client netip.AddrPort) {
				b.attributeDatagram(id, client)
			},
		})
	}
	return mux, server
}

// liveDNS is the running DNS subsystem, or nil.
func (b *Backend) liveDNS() *dns.Server {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.live.dns
}

// attributeDatagram names the process behind a DNS query's flow.
func (b *Backend) attributeDatagram(id string, client netip.AddrPort) {
	if b.config.Processes == nil || b.emitter == nil {
		return
	}
	go func() {
		ctx := context.Background()
		info := b.config.Processes.Lookup(ctx, ipc.ProtoUDP, client)
		if info.Status != ipc.StatusResolved {
			time.Sleep(attributionRetryDelay)
			info = b.config.Processes.Lookup(ctx, ipc.ProtoUDP, client)
		}
		b.emitUpdate(id, info)
		if late, ok := b.lateAttribution(ctx, ipc.ProtoUDP, client, info); ok {
			b.emitUpdate(id, late)
		}
	}()
}

// dnsResolvers reads the machine's DNS servers when DNS interception is on, so
// the route set can steer them into the tunnel. A failure to read them is
// logged and leaves DNS to whatever the splits reach; it never stops a start.
func (b *Backend) dnsResolvers(enabled bool, tunnel string) []netip.Addr {
	if !enabled {
		return nil
	}
	read := b.config.Resolvers
	if read == nil {
		read = routes.SystemResolvers
	}
	resolvers, err := read(tunnel)
	if err != nil {
		b.logger.Warn("backend: reading the DNS resolvers", "error", err)
		return nil
	}
	return resolvers
}

func resolverStrings(addresses []netip.Addr) []string {
	out := make([]string, 0, len(addresses))
	for _, address := range addresses {
		out = append(out, address.String())
	}
	return out
}
