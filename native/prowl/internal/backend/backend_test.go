package backend

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/engine"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/tun"
	"roar.app/prowl/internal/wire"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
)

// shortFlow is the flow configuration every data-plane test uses: the plan's
// shapes at test-friendly times.
func shortFlow() flow.Config {
	return flow.Config{
		DialTimeout:    2 * time.Second,
		PeekTimeout:    300 * time.Millisecond,
		PeekLimit:      64 * 1024,
		IdleTimeout:    2 * time.Second,
		UDPIdleTimeout: 500 * time.Millisecond,
		QueueCapacity:  16,
	}
}

// quietLogger keeps test output clean.
func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// refusingDialer fails every dial. The lifecycle tests never relay, so a dial
// would be a test bug; the fake routing table's "eth0" is not a real interface
// and the production dialer would refuse the start resolving it.
type refusingDialer struct{}

func (refusingDialer) Dial(context.Context, netip.AddrPort) (net.Conn, error) {
	return nil, errors.New("no upstream dial was expected in this test")
}

func (refusingDialer) DialDatagram(context.Context, netip.AddrPort) (net.Conn, error) {
	return nil, errors.New("no upstream dial was expected in this test")
}

// startedBackend returns a backend whose tunnel is a fake device and whose
// routes are recorded, already started in transparent mode.
func startedBackend(t *testing.T, config Config) (*Backend, *fakeDevice, *fakeRoutes) {
	t.Helper()
	device := newFakeDevice("roar-test0")
	fake := newFakeRoutes()
	config.OpenTunnel = func(tun.Config) (netstack.Device, error) { return device, nil }
	config.Routes = fake
	config.Dialer = refusingDialer{}
	config.Logger = quietLogger()
	if config.Flow.MaxFlows == 0 {
		config.Flow = shortFlow()
	}
	backend := New(config)
	if _, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true}); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Stop(context.Background()) })
	return backend, device, fake
}

func TestStartInstallsAndStopRestores(t *testing.T) {
	backend, device, fake := startedBackend(t, Config{})

	status := backend.Snapshot()
	if status.Interface != "roar-test0" {
		t.Fatalf("the backend reports interface %q, want the device's name", status.Interface)
	}
	if len(status.Addresses) != 2 {
		t.Fatalf("the backend reports %d addresses, want the stack's two", len(status.Addresses))
	}
	if status.BypassInterface != "eth0" {
		t.Fatalf("the backend bypasses through %q, want the machine's default route's interface", status.BypassInterface)
	}
	if len(status.Routes) != 2 {
		t.Fatalf("the backend reports %d routes, want the two /1 splits", len(status.Routes))
	}
	for _, route := range status.Routes {
		if route.Network != "0.0.0.0/1" && route.Network != "128.0.0.0/1" {
			t.Fatalf("the route report includes %q, which does not steer into the tunnel", route.Network)
		}
	}
	if status.Flows != 0 {
		t.Fatalf("a fresh backend reports %d flows", status.Flows)
	}
	added, _ := fake.snapshot()
	if len(added) == 0 {
		t.Fatal("no route was installed")
	}
	// The /1 splits steer into the tunnel; the reserved-prefix exceptions are
	// machine routes through the bypass interface by design.
	for _, entry := range added {
		if entry.Destination.Bits() == 1 && entry.Interface != "roar-test0" {
			t.Fatalf("the split %s was installed through %q, not the tunnel", entry.Destination, entry.Interface)
		}
		if entry.Destination.Bits() > 1 && entry.Interface != "eth0" {
			t.Fatalf("the exception %s was installed through %q, not the machine's own path", entry.Destination, entry.Interface)
		}
	}

	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("stopping: %v", err)
	}
	_, deleted := fake.snapshot()
	if len(deleted) == 0 {
		t.Fatal("stopping removed no routes")
	}
	// The splits' deletions go through the tunnel; the exceptions' through
	// the machine's own path, exactly as they were installed.
	for _, entry := range deleted {
		if entry.Destination.Bits() == 1 && entry.Interface != "roar-test0" {
			t.Fatalf("a restore deleted the split %s through %q", entry.Destination, entry.Interface)
		}
		if entry.Destination.Bits() > 1 && entry.Interface != "eth0" {
			t.Fatalf("a restore deleted the exception %s through %q", entry.Destination, entry.Interface)
		}
	}
	if !device.wasClosed() {
		t.Fatal("stopping left the tunnel open")
	}
	if after := backend.Snapshot(); after.Interface != "" || len(after.Routes) != 0 {
		t.Fatalf("a stopped backend still reports %+v", after)
	}

	// Stop is idempotent: the fail-open teardown and a user stop can race.
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("a second stop = %v, want nil", err)
	}
}

func TestStartRefusesNonTransparentMode(t *testing.T) {
	backend := New(Config{Logger: quietLogger(), Routes: newFakeRoutes()})
	_, err := backend.Start(context.Background(), ipc.StartParams{Transparent: false})
	var refusal *engine.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("a proxy-mode start = %v, want a typed refusal", err)
	}
	if refusal.Code != wire.ErrInvalidArgument {
		t.Fatalf("the refusal code = %s, want %s", refusal.Code, wire.ErrInvalidArgument)
	}
}

func TestAFailedTunnelOpenLeavesNothingBehind(t *testing.T) {
	fake := newFakeRoutes()
	want := errors.New("no wintun.dll")
	backend := New(Config{
		Logger:     quietLogger(),
		Routes:     fake,
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return nil, want },
	})

	_, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true})
	var refusal *engine.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("a failed tunnel open = %v, want a typed refusal", err)
	}
	if refusal.Code != wire.ErrTun {
		t.Fatalf("the refusal code = %s, want %s", refusal.Code, wire.ErrTun)
	}
	added, deleted := fake.snapshot()
	if len(added) != 0 || len(deleted) != 0 {
		t.Fatalf("a failed tunnel open touched the routing table: added %d deleted %d", len(added), len(deleted))
	}
}

func TestAFailedRouteApplyClosesTheTunnel(t *testing.T) {
	device := newFakeDevice("roar-test0")
	fake := newFakeRoutes()
	// The failure has to come from a route write, not from an earlier step. The
	// fake table's "eth0" is not a real interface, so without a dialer of its own
	// the backend refuses while resolving the bypass interface — on a machine
	// where eth0 does exist (a Linux CI runner) it instead reaches Apply, where
	// nothing fails and the assertion below sees no error at all. Installing the
	// first route is what has to fail here.
	fake.addErr = errors.New("the prefix is taken")
	backend := New(Config{
		Logger:     quietLogger(),
		Routes:     fake,
		Dialer:     refusingDialer{},
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return device, nil },
	})

	_, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true})
	var refusal *engine.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("a failed route apply = %v, want a typed refusal", err)
	}
	if refusal.Code != wire.ErrRouteConflict {
		t.Fatalf("the refusal code = %s, want %s", refusal.Code, wire.ErrRouteConflict)
	}
	if !device.wasClosed() {
		t.Fatal("a failed start left the tunnel open")
	}
	if after := backend.Snapshot(); after.Interface != "" {
		t.Fatalf("a failed start reports %+v", after)
	}
}

func TestAMachineWithNoDefaultRouteRefusesToStart(t *testing.T) {
	device := newFakeDevice("roar-test0")
	fake := newFakeRoutes()
	fake.table.Defaults = nil
	backend := New(Config{
		Logger:     quietLogger(),
		Routes:     fake,
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return device, nil },
	})

	_, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true})
	var refusal *engine.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("a start with no default route = %v, want a typed refusal", err)
	}
	if refusal.Code != wire.ErrRouteConflict {
		t.Fatalf("the refusal code = %s, want %s", refusal.Code, wire.ErrRouteConflict)
	}
	if !device.wasClosed() {
		t.Fatal("the tunnel was left open after the refusal")
	}
}

func TestTheTunnelPrivilegeIsANamedRefusal(t *testing.T) {
	backend := New(Config{
		Logger: quietLogger(),
		Routes: newFakeRoutes(),
		OpenTunnel: func(tun.Config) (netstack.Device, error) {
			return nil, tun.ErrPrivilege
		},
	})
	_, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true})
	var refusal *engine.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("a privilege refusal = %v, want a typed refusal", err)
	}
	if refusal.Code != wire.ErrNoPrivilege {
		t.Fatalf("the refusal code = %s, want %s", refusal.Code, wire.ErrNoPrivilege)
	}
}

// upstreamListener is a TCP listener that echoes what it receives, after an
// optional banner.
type upstreamListener struct {
	listener net.Listener
	addr     netip.AddrPort
}

func newUpstreamListener(t *testing.T, banner []byte) *upstreamListener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listening for the upstream: %v", err)
	}
	t.Cleanup(func() { listener.Close() })
	parsed, err := netip.ParseAddrPort(listener.Addr().String())
	if err != nil {
		t.Fatalf("parsing the upstream's address: %v", err)
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serveUpstream(conn, banner)
		}
	}()
	return &upstreamListener{listener: listener, addr: parsed}
}

func serveUpstream(conn net.Conn, banner []byte) {
	defer conn.Close()
	if len(banner) > 0 {
		if _, err := conn.Write(banner); err != nil {
			return
		}
	}
	_, _ = io.Copy(conn, conn)
}

// intercepted is the address a client dials through the tunnel: the test's
// upstream port at a documentation address nobody owns, which is the shape of
// real interception. The backend's dialer is what makes the destination
// reachable — in production by binding out of the tunnel, in these tests by
// redirecting to the loopback listener the test runs.
func intercepted(addr netip.AddrPort) netip.AddrPort {
	return netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), addr.Port())
}

// dataPlaneBackend is a backend over a two-stack bridge, with upstream dials
// redirected to loopback so the test's own listeners are reachable.
func dataPlaneBackend(t *testing.T, config Config) (*Backend, *bridgeDevice) {
	t.Helper()
	bridge := newClientBridge(t)
	config.OpenTunnel = func(tun.Config) (netstack.Device, error) { return bridge, nil }
	config.Routes = newFakeRoutes()
	config.Logger = quietLogger()
	if config.Dialer == nil {
		config.Dialer = loopbackDialer{inner: &flow.Dialer{Timeout: 5 * time.Second}}
	}
	if config.Flow.MaxFlows == 0 {
		config.Flow = shortFlow()
	}
	backend := New(config)
	if _, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true}); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Stop(context.Background()) })
	return backend, bridge
}

func TestARelayCarriesBytesBothWays(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	backend, bridge := dataPlaneBackend(t, Config{Emitter: events})

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("through the daemon")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len("through the daemon"))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if string(got) != "through the daemon" {
		t.Fatalf("the echo = %q", got)
	}

	// The client hangs up; the relay ends cleanly and the events name the
	// flow with its tuples and byte counts.
	if err := conn.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatalf("half-closing: %v", err)
	}
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("reading after the half-close = %v, want io.EOF", err)
	}

	finish := events.waitForFinish(t, "tcp-1")
	if finish.Error != nil {
		t.Fatalf("a clean relay reported the error %q", *finish.Error)
	}
	if finish.RequestBytes != int64(len("through the daemon")) {
		t.Fatalf("requestBytes = %d, want the bytes the client sent", finish.RequestBytes)
	}
	if finish.ResponseBytes != int64(len("through the daemon")) {
		t.Fatalf("responseBytes = %d, want the echoed bytes", finish.ResponseBytes)
	}
	if finish.UpstreamLocalPort == nil || *finish.UpstreamLocalPort == 0 {
		t.Fatalf("the finish event names no upstream local port: %+v", finish)
	}

	starts := 0
	for _, event := range events.collected() {
		if event.Type == ipc.EventFlowStarted && event.Flow != nil && event.Flow.ID == "tcp-1" {
			starts++
			flow := event.Flow
			if flow.Source != ipc.SourceTransparent || flow.Protocol != ipc.ProtoTCP || flow.Transport != ipc.TransportTCP {
				t.Fatalf("the flow start mislabels the flow: %+v", flow)
			}
			if flow.Inspection != ipc.InspectionPassthrough {
				t.Fatalf("a phase-1 flow is recorded as %q, want passthrough", flow.Inspection)
			}
			want := intercepted(upstream.addr)
			if flow.Server.Address != want.Addr().String() || flow.Server.Port != int(want.Port()) {
				t.Fatalf("the flow's server endpoint = %+v, want the original destination %s", flow.Server, want)
			}
			if flow.Client.Port == 0 {
				t.Fatal("the flow's client endpoint has no port")
			}
		}
	}
	if starts != 1 {
		t.Fatalf("the flow started %d times", starts)
	}

	if status := backend.Snapshot(); status.Flows != 0 {
		t.Fatalf("a finished flow is still counted: %d live", status.Flows)
	}
}

func TestAnUnreachableUpstreamResetsTheClient(t *testing.T) {
	// Nothing listens on this port on loopback, and the dialer dials the
	// documentation address as-is: unreachable by construction.
	events := &recordingEmitter{}
	_, bridge := dataPlaneBackend(t, Config{
		Emitter: events,
		Dialer:  &flow.Dialer{Timeout: 2 * time.Second},
		Flow:    shortFlow(),
	})

	dead := netip.MustParseAddrPort("203.0.113.7:1")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	start := time.Now()
	_, err := bridge.net.DialContextTCPAddrPort(ctx, dead)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("a dial to an unreachable upstream succeeded")
	}
	if elapsed > 5*time.Second {
		t.Fatalf("the refusal took %s to reach the client; dial-before-handshake is supposed to make failure fast", elapsed)
	}

	finish := events.waitForFinish(t, "tcp-1")
	if finish.Error == nil {
		t.Fatal("a flow whose upstream dial failed reported no error")
	}
}

func TestServerFirstProtocolsGetTheirBanner(t *testing.T) {
	// The upstream speaks first and the client waits for it: the peek's
	// timeout must expire with the client silent and the banner must then
	// arrive, not be blocked behind a client that is correctly quiet.
	banner := []byte("SSH-2.0-roar-test\r\n")
	upstream := newUpstreamListener(t, banner)
	_, bridge := dataPlaneBackend(t, Config{})

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	got := make([]byte, len(banner))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the banner: %v", err)
	}
	if string(got) != string(banner) {
		t.Fatalf("the banner = %q, want %q", got, banner)
	}

	// After the passthrough, the client's own bytes still reach the upstream
	// and its echo comes back.
	if _, err := conn.Write([]byte("hello\r\n")); err != nil {
		t.Fatalf("writing after the banner: %v", err)
	}
	echo := make([]byte, 7)
	if _, err := io.ReadFull(conn, echo); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if string(echo) != "hello\r\n" {
		t.Fatalf("the echo = %q", echo)
	}
}

func TestPeekedBytesReachTheUpstream(t *testing.T) {
	// A client-first protocol the stack does not terminate has its first
	// bytes relayed: the peek borrows them, it does not swallow them. (HTTP
	// and TLS are served by the protocol stack; httpstack_test.go covers them.)
	greeting := []byte{0x00, 0x01, 'r', 'o', 'a', 'r', '-', 'b', 'i', 'n', 'a', 'r', 'y', '\r', '\n'}
	upstream := newUpstreamListener(t, nil)
	_, bridge := dataPlaneBackend(t, Config{})

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write(greeting); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len(greeting))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if string(got) != string(greeting) {
		t.Fatalf("the echoed bytes = %q; the peek ate the client's first bytes", got)
	}
}

func TestTheFlowTableBoundRefusesAndCounts(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	bound := shortFlow()
	bound.MaxFlows = 1
	backend, bridge := dataPlaneBackend(t, Config{Emitter: events, Flow: bound})

	first := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := first.Write([]byte("occupying")); err != nil {
		t.Fatalf("writing on the first flow: %v", err)
	}
	got := make([]byte, len("occupying"))
	if _, err := io.ReadFull(first, got); err != nil {
		t.Fatalf("reading the first flow's echo: %v", err)
	}

	// The second flow cannot be registered. Its dial is reset — the client
	// sees a real refusal — and the refusal is counted where the status
	// reports drops.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := bridge.net.DialContextTCPAddrPort(ctx, intercepted(upstream.addr)); err == nil {
		t.Fatal("a second flow was admitted past the bound")
	}

	var drops int64
	for i := 0; i < 100; i++ {
		drops = backend.Snapshot().Drops.Queue
		if drops > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if drops == 0 {
		t.Fatal("the refused flow was never counted")
	}
	first.Close()
}

func TestStopEndsLiveFlowsPromptly(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	backend, bridge := dataPlaneBackend(t, Config{})

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("before the stop")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len("before the stop"))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}

	// A teardown must not wait for the idle timeout to reclaim a live relay.
	stopped := make(chan error, 1)
	go func() { stopped <- backend.Stop(context.Background()) }()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("stopping: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the teardown did not finish promptly")
	}

	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := conn.Read(make([]byte, 1)); err == nil {
		t.Fatal("the client's connection survived the teardown")
	}
}

func TestSetDegradedDoesNotDisturbTheDataPlane(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	backend, bridge := dataPlaneBackend(t, Config{})

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("first")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, 5)
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading: %v", err)
	}

	// In this phase every flow is a blind splice that depends on no
	// certificate, so a degraded control plane restricts nothing; the flag is
	// recorded for the phases that terminate TLS.
	backend.SetDegraded(true)
	if !backend.Degraded() {
		t.Fatal("the degraded flag was not recorded")
	}
	if _, err := conn.Write([]byte("second")); err != nil {
		t.Fatalf("writing while degraded: %v", err)
	}
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading while degraded: %v", err)
	}
	backend.SetDegraded(false)
	if backend.Degraded() {
		t.Fatal("the degraded flag was not cleared")
	}
}

func TestARelayCarriesDatagramsBothWays(t *testing.T) {
	upstreamAddr, echo := udpEcho(t)
	events := &recordingEmitter{}
	_, bridge := dataPlaneBackend(t, Config{Emitter: events})

	destination := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), upstreamAddr.Port())
	conn := dialUDP(t, bridge, destination)
	if _, err := conn.Write([]byte("query")); err != nil {
		t.Fatalf("writing the datagram: %v", err)
	}
	got := make([]byte, 16)
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := conn.Read(got)
	if err != nil {
		t.Fatalf("reading the reply: %v", err)
	}
	if string(got[:n]) != "query" {
		t.Fatalf("the reply = %q, want the echoed datagram", got[:n])
	}

	// The upstream can speak unprompted: a push from the socket the relay
	// dialed — its connected peer — reaches the client through the bounded
	// queue. A datagram from any other source would be refused by the
	// upstream socket's own connected filter, exactly as the kernel behaves.
	relaySource := echo.lastSender(t)
	if err := echo.push(t, relaySource, []byte("push")); err != nil {
		t.Fatalf("writing the pushed datagram: %v", err)
	}
	n, err = conn.Read(got)
	if err != nil {
		t.Fatalf("reading the pushed datagram: %v", err)
	}
	if string(got[:n]) != "push" {
		t.Fatalf("the pushed datagram = %q", got[:n])
	}

	// The session ends by its idle timeout, and the finish event carries the
	// datagram counts both ways: the query, the echo of it, and the push.
	finish := events.waitForFinish(t, "udp-1")
	if finish.RequestBytes != 5 || finish.ResponseBytes != 9 {
		t.Fatalf("the datagram relay counted %d sent and %d received, want 5 and 9",
			finish.RequestBytes, finish.ResponseBytes)
	}
}

// udpEcho is a UDP socket that echoes every datagram back to its sender and
// remembers the last sender, so a test can push to the relay's own socket.
type udpEchoServer struct {
	conn *net.UDPConn

	mu    sync.Mutex
	last  *net.UDPAddr
	lastC chan struct{}
}

func udpEcho(t *testing.T) (netip.AddrPort, *udpEchoServer) {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening for the UDP upstream: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	server := &udpEchoServer{conn: conn, lastC: make(chan struct{})}
	go server.serve()
	return conn.LocalAddr().(*net.UDPAddr).AddrPort(), server
}

func (s *udpEchoServer) serve() {
	buf := make([]byte, 65535)
	for {
		n, from, err := s.conn.ReadFromUDP(buf)
		if err != nil {
			return
		}
		s.mu.Lock()
		first := s.last == nil
		s.last = from
		s.mu.Unlock()
		if first {
			close(s.lastC)
		}
		if _, err := s.conn.WriteToUDP(buf[:n], from); err != nil {
			return
		}
	}
}

// lastSender is the address the relay's upstream socket dialed from.
func (s *udpEchoServer) lastSender(t *testing.T) *net.UDPAddr {
	t.Helper()
	select {
	case <-s.lastC:
	case <-time.After(5 * time.Second):
		t.Fatal("no datagram ever reached the UDP upstream")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.last
}

// push sends one datagram from the upstream's own socket, so it passes the
// relay's connected upstream socket's source filter.
func (s *udpEchoServer) push(t *testing.T, to *net.UDPAddr, datagram []byte) error {
	t.Helper()
	_, err := s.conn.WriteToUDP(datagram, to)
	return err
}

// productionPeekFlow is shortFlow with the production identification timeout,
// which the latency tests below need: a short timeout would hide a peek that
// waits it out.
func productionPeekFlow() flow.Config {
	config := shortFlow()
	config.PeekTimeout = flow.DefaultPeekTimeout
	config.IdleTimeout = 10 * time.Second
	// dataPlaneBackend substitutes shortFlow for a configuration without a
	// flow bound, which would quietly put the short peek timeout back.
	config.MaxFlows = flow.DefaultMaxFlows
	return config
}

func TestAClientFirstRequestIsNotHeldForThePeekTimeout(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	_, bridge := dataPlaneBackend(t, Config{Flow: productionPeekFlow()})

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	start := time.Now()
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, 4)
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("the request took %s to come back; the peek held it for its %s timeout", elapsed, flow.DefaultPeekTimeout)
	}
}

func TestAServerFirstBannerIsNotHeldForThePeekTimeout(t *testing.T) {
	banner := []byte("SSH-2.0-roar-test\r\n")
	upstream := newUpstreamListener(t, banner)
	_, bridge := dataPlaneBackend(t, Config{Flow: productionPeekFlow()})

	start := time.Now()
	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	got := make([]byte, len(banner))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the banner: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("the banner took %s; it was held for the %s peek timeout", elapsed, flow.DefaultPeekTimeout)
	}
	if string(got) != string(banner) {
		t.Fatalf("the banner = %q", got)
	}
}

func TestStopRemovesTheRoutesBeforeTheTunnelCloses(t *testing.T) {
	// On Windows and macOS closing the tunnel removes the interface and its
	// routes with it, so a restore that ran afterwards would be asked to delete
	// routes through an interface that no longer exists — and until it ran, the
	// machine would be routed into a closed tunnel. Every route must come out
	// while the device is still open.
	backend, device, fake := startedBackend(t, Config{})
	var deletedAfterClose []routes.Entry
	fake.onDelete = func(entry routes.Entry) {
		if device.wasClosed() {
			deletedAfterClose = append(deletedAfterClose, entry)
		}
	}
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("stopping: %v", err)
	}
	if _, deleted := fake.snapshot(); len(deleted) == 0 {
		t.Fatal("stop deleted no routes")
	}
	if len(deletedAfterClose) != 0 {
		t.Fatalf("these routes were deleted after the tunnel closed: %v", deletedAfterClose)
	}
	if !device.wasClosed() {
		t.Fatal("stop left the tunnel open")
	}
}

func TestAZeroFlowConfigurationRelaysWithTheDefaults(t *testing.T) {
	// The production daemon builds its backend with a zero flow.Config. Every
	// bound the relay reads must then be the default, not zero — a zero peek
	// limit fails every TCP flow before a byte moves.
	upstream := newUpstreamListener(t, nil)
	bridge := newClientBridge(t)
	backend := New(Config{
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return bridge, nil },
		Routes:     newFakeRoutes(),
		Logger:     quietLogger(),
		Dialer:     loopbackDialer{inner: &flow.Dialer{Timeout: 5 * time.Second}},
	})
	if _, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true}); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Stop(context.Background()) })

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("zero config")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len("zero config"))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo through a zero-configured backend: %v", err)
	}
}

// primedDevice is a tunnel that already holds datagrams when the stack opens
// it — a busy machine at the moment interception starts. Its first reads
// return them, one session each; afterwards it blocks until it is closed.
type primedDevice struct {
	*fakeDevice
	mu      sync.Mutex
	pending [][]byte
}

func (d *primedDevice) Read(bufs [][]byte, sizes []int) (int, error) {
	d.mu.Lock()
	if len(d.pending) > 0 {
		n := 0
		for n < len(bufs) && len(d.pending) > 0 {
			packet := d.pending[0]
			d.pending = d.pending[1:]
			copy(bufs[n][tun.Headroom:], packet)
			sizes[n] = len(packet)
			n++
		}
		d.mu.Unlock()
		return n, nil
	}
	d.mu.Unlock()
	return d.fakeDevice.Read(bufs, sizes)
}

// udpDatagram builds an IPv4 UDP datagram from 192.0.2.10:sourcePort to
// 203.0.113.7:53, with no UDP checksum (legal for IPv4).
func udpDatagram(sourcePort uint16) []byte {
	payload := []byte("query")
	packet := make([]byte, header.IPv4MinimumSize+header.UDPMinimumSize+len(payload))
	header.IPv4(packet).Encode(&header.IPv4Fields{
		TotalLength: uint16(len(packet)),
		TTL:         64,
		Protocol:    uint8(header.UDPProtocolNumber),
		SrcAddr:     tcpip.AddrFrom4([4]byte{192, 0, 2, 10}),
		DstAddr:     tcpip.AddrFrom4([4]byte{203, 0, 113, 7}),
	})
	header.IPv4(packet).SetChecksum(^header.IPv4(packet).CalculateChecksum())
	header.UDP(packet[header.IPv4MinimumSize:]).Encode(&header.UDPFields{
		SrcPort: sourcePort,
		DstPort: 53,
		Length:  uint16(header.UDPMinimumSize + len(payload)),
	})
	copy(packet[header.IPv4MinimumSize+header.UDPMinimumSize:], payload)
	return packet
}

func TestTrafficWaitingAtStartDoesNotCrashTheDaemon(t *testing.T) {
	// The stack delivers packets to the handlers the moment it opens. When
	// the live state was published only after the stack had opened, a
	// datagram already waiting could meet a nil flow manager and the daemon
	// panicked — two runs in four of the privileged suite's restart, on a
	// real machine. That window is too narrow to hit reliably in process, so
	// this test pins the outcome rather than the race: every datagram waiting
	// at start becomes a flow. The privileged suite is the reproducer.
	device := &primedDevice{fakeDevice: newFakeDevice("roar-test0")}
	const sessions = 256
	for port := uint16(0); port < sessions; port++ {
		device.pending = append(device.pending, udpDatagram(40_000+port))
	}
	events := &recordingEmitter{}
	backend := New(Config{
		Logger:     quietLogger(),
		Routes:     newFakeRoutes(),
		Dialer:     refusingDialer{},
		Emitter:    events,
		Flow:       shortFlow(),
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return device, nil },
	})
	if _, err := backend.Start(context.Background(), ipc.StartParams{Transparent: true}); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	defer backend.Stop(context.Background())
	// Every session is reported: the waiting traffic was relayed (here,
	// refused by the dialer), not dropped by a crashed handler.
	events.waitForFinish(t, fmt.Sprintf("udp-%d", sessions))
}
