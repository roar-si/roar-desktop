package backend

import (
	"context"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/tun"

	wgtun "golang.zx2c4.com/wireguard/tun"
	wgnetstack "golang.zx2c4.com/wireguard/tun/netstack"
)

// The backend tests run against two kinds of tunnel. The lifecycle tests use
// fakeDevice, a device that does nothing but close cleanly, because Start and
// Stop never read a packet. The data-plane tests use the same arrangement the
// netstack's own forwarder tests use: two real protocol stacks against each
// other, the one under test over a bridge standing in for the tunnel and a
// client stack (the wireguard module's netstack) whose dial is an ordinary
// net.Conn dial. The client dials RFC 5737 addresses nobody owns, which is
// what keeps the test honest about interception: the backend relays to the
// original destination through the dialer the test provides.

// fakeDevice is a tunnel that exists for lifecycle tests: it reports a name
// and an MTU and closes cleanly, and its reads block until it is closed.
type fakeDevice struct {
	name string

	mu     sync.Mutex
	closed bool
	done   chan struct{}
}

func newFakeDevice(name string) *fakeDevice {
	return &fakeDevice{name: name, done: make(chan struct{})}
}

func (d *fakeDevice) Read(bufs [][]byte, sizes []int) (int, error) {
	<-d.done
	return 0, tun.ErrClosed
}

func (d *fakeDevice) Write(packets [][]byte) error { return nil }

func (d *fakeDevice) Name() string { return d.name }

func (d *fakeDevice) MTU() (int, error) { return 1500, nil }

func (d *fakeDevice) Events() <-chan tun.Event {
	events := make(chan tun.Event)
	close(events)
	return events
}

func (d *fakeDevice) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return nil
	}
	d.closed = true
	close(d.done)
	return nil
}

func (d *fakeDevice) wasClosed() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.closed
}

// bridgeDevice is the netstack's tunnel in the data-plane tests: on one side
// the stack under test, on the other a real client stack's device.
type bridgeDevice struct {
	client     wgtun.Device
	net        *wgnetstack.Net
	fromClient chan []byte
	done       chan struct{}
	closeOnce  sync.Once
}

// clientV4 and clientV6 are the client stack's own addresses.
var (
	clientV4 = netip.MustParseAddr("192.0.2.10")
	clientV6 = netip.MustParseAddr("2001:db8::10")
)

// newClientBridge builds the client stack and the bridge between it and the
// backend's stack. The pump that drains the client's device starts
// immediately, so a dial never waits for the test to begin reading.
func newClientBridge(t *testing.T) *bridgeDevice {
	t.Helper()
	client, clientNet, err := wgnetstack.CreateNetTUN(
		[]netip.Addr{clientV4, clientV6}, nil /* dns */, 1500)
	if err != nil {
		t.Fatalf("creating the client stack: %v", err)
	}
	b := &bridgeDevice{
		client:     client,
		net:        clientNet,
		fromClient: make(chan []byte, 64),
		done:       make(chan struct{}),
	}
	go b.pump()
	t.Cleanup(func() { b.Close() })
	return b
}

// pump moves packets from the client's device into the bridge. The client's
// netTun blocks its stack's write path until a read consumes each packet, so
// the pump must always be running — through Close as well: netTun.Close shuts
// its stack down, which waits for every endpoint's lock, while a write still
// in flight holds one and waits for this read. After the bridge closes the
// pump keeps draining, discarding, until the device itself reports closed.
func (b *bridgeDevice) pump() {
	defer close(b.fromClient)
	bufs := [][]byte{make([]byte, tun.MaxPacketSize)}
	sizes := []int{0}
	for {
		_, err := b.client.Read(bufs, sizes, 0)
		if err != nil {
			return
		}
		packet := make([]byte, sizes[0])
		copy(packet, bufs[0][:sizes[0]])
		select {
		case b.fromClient <- packet:
		case <-b.done:
			// Closed: dropped, and the drain continues until Read fails.
		}
	}
}

// Read implements netstack.Device: one packet per call, at the tunnel's
// headroom.
func (b *bridgeDevice) Read(bufs [][]byte, sizes []int) (int, error) {
	select {
	case packet, ok := <-b.fromClient:
		if !ok {
			return 0, tun.ErrClosed
		}
		if len(packet) > len(bufs[0])-tun.Headroom {
			return 0, tun.ErrMalformed
		}
		copy(bufs[0][tun.Headroom:], packet)
		sizes[0] = len(packet)
		return 1, nil
	case <-b.done:
		return 0, tun.ErrClosed
	}
}

// Write implements netstack.Device: each packet is injected into the client
// stack as a packet it received, which is what a tunnel does with the stack's
// replies.
func (b *bridgeDevice) Write(packets [][]byte) error {
	_, err := b.client.Write(packets, tun.Headroom)
	return err
}

func (b *bridgeDevice) Name() string             { return "bridge" }
func (b *bridgeDevice) MTU() (int, error)        { return 1500, nil }
func (b *bridgeDevice) Events() <-chan tun.Event { return b.client.Events() }

func (b *bridgeDevice) Close() error {
	// The client's device is deliberately left open. wireguard-go's
	// netTun.Close closes its packet channel while its own TCP processors may
	// still be sending a reset on it — an upstream race the race detector
	// reports from whichever test tears down at the wrong moment, and a send on
	// a closed channel that could panic. The client stack lives only as long as
	// the test binary, and the pump keeps draining it, so nothing it writes can
	// block; the daemon's side of the bridge is what Close ends.
	b.closeOnce.Do(func() {
		close(b.done)
	})
	return nil
}

// fakeRoutes is a routing table that records what the route manager asked of
// it, so the tests can assert what was installed and what was restored
// without touching a real kernel.
type fakeRoutes struct {
	mu sync.Mutex

	table   routes.Table
	readErr error
	addErr  error
	appErr  error

	added    []routes.Entry
	deleted  []routes.Entry
	applied  []routes.Change
	reverted []routes.Change

	// onDelete, when set, runs as each route is deleted, so a test can observe
	// what else had already happened at that moment.
	onDelete func(routes.Entry)
}

// newFakeRoutes returns a table with one machine default route through eth0,
// which is the shape every backend start expects.
func newFakeRoutes() *fakeRoutes {
	return &fakeRoutes{
		table: routes.Table{
			Defaults: []routes.Entry{{
				Destination: netip.MustParsePrefix("0.0.0.0/0"),
				Gateway:     netip.MustParseAddr("10.0.0.1"),
				Interface:   "eth0",
				Metric:      100,
			}},
		},
	}
}

func (f *fakeRoutes) Read(context.Context) (routes.Table, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.table, f.readErr
}

func (f *fakeRoutes) Add(_ context.Context, entry routes.Entry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.addErr != nil {
		return f.addErr
	}
	f.added = append(f.added, entry)
	return nil
}

func (f *fakeRoutes) Delete(_ context.Context, entry routes.Entry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleted = append(f.deleted, entry)
	if f.onDelete != nil {
		f.onDelete(entry)
	}
	return nil
}

func (f *fakeRoutes) Apply(_ context.Context, change routes.Change) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.appErr != nil {
		return f.appErr
	}
	f.applied = append(f.applied, change)
	return nil
}

func (f *fakeRoutes) Revert(_ context.Context, change routes.Change) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reverted = append(f.reverted, change)
	return nil
}

func (f *fakeRoutes) snapshot() (added, deleted []routes.Entry) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]routes.Entry(nil), f.added...), append([]routes.Entry(nil), f.deleted...)
}

// setTable replaces the table a Read reports, which is how a test moves the
// machine's path underneath a running backend.
func (f *fakeRoutes) setTable(table routes.Table) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.table = table
}

// recordingEmitter keeps every event the backend publishes, in order.
type recordingEmitter struct {
	mu     sync.Mutex
	events []ipc.Event
}

func (r *recordingEmitter) Emit(event ipc.Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, event)
}

func (r *recordingEmitter) collected() []ipc.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]ipc.Event(nil), r.events...)
}

// waitForFinish blocks until a flow-finished event for id arrives.
func (r *recordingEmitter) waitForFinish(t *testing.T, id string) ipc.FlowFinish {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		for _, event := range r.events {
			if event.Type == ipc.EventFlowFinished && event.Finish != nil && event.Finish.ID == id {
				finish := *event.Finish
				r.mu.Unlock()
				return finish
			}
		}
		r.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no flow-finished event arrived for %s", id)
	return ipc.FlowFinish{}
}

// loopbackDialer redirects upstream dials to the loopback address of the same
// port. The data-plane tests' clients dial RFC 5737 documentation addresses,
// which is what a real interception looks like; the upstream they are meant to
// reach is a listener the test runs on loopback. The production dialer dials
// the original destination; this one makes the destination reachable.
type loopbackDialer struct {
	inner UpstreamDialer
}

func (d loopbackDialer) Dial(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	return d.inner.Dial(ctx, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), destination.Port()))
}

func (d loopbackDialer) DialDatagram(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	return d.inner.DialDatagram(ctx, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), destination.Port()))
}

// dialTCP connects the client stack to addr through the tunnel.
func dialTCP(t *testing.T, bridge *bridgeDevice, addr netip.AddrPort) net.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := bridge.net.DialContextTCPAddrPort(ctx, addr)
	if err != nil {
		t.Fatalf("dialing %s through the tunnel: %v", addr, err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

// dialUDP connects the client stack to addr over UDP through the tunnel.
func dialUDP(t *testing.T, bridge *bridgeDevice, addr netip.AddrPort) net.Conn {
	t.Helper()
	conn, err := bridge.net.DialUDPAddrPort(netip.AddrPort{}, addr)
	if err != nil {
		t.Fatalf("dialing UDP %s through the tunnel: %v", addr, err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}
