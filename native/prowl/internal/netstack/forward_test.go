package netstack

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/tun"

	wgtun "golang.zx2c4.com/wireguard/tun"
	wgnetstack "golang.zx2c4.com/wireguard/tun/netstack"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
)

// The forwarder tests run two real gVisor stacks against each other: the one
// under test, over a bridge standing in for the tunnel device, and a client
// stack (the wireguard module's own netstack) that speaks ordinary net.Conn
// through its end of the bridge. The client dials addresses that belong to
// nobody — RFC 5737 documentation space — which is what makes these tests prove
// the two properties transparent interception lives on: the stack accepts
// packets addressed to hosts it is not (promiscuous mode) and answers as those
// hosts (spoofing). Both directions of the device are exercised, because every
// packet either stack sends crosses the bridge as a whole IP packet laid out
// with the tunnel's headroom.

// clientV4 and clientV6 are the client stack's own addresses.
var (
	clientV4 = netip.MustParseAddr("192.0.2.10")
	clientV6 = netip.MustParseAddr("2001:db8::10")
)

// bridgeDevice is the netstack's tunnel: on one side the protocol stack under
// test, on the other a real client stack's device. Packets the client stack
// writes come out of its device and arrive here as reads; packets the stack
// under test writes are handed to the client's device, whose stack receives
// them as if the tunnel had delivered them.
type bridgeDevice struct {
	client     wgtun.Device
	net        *wgnetstack.Net
	fromClient chan []byte
	done       chan struct{}
	closeOnce  sync.Once
}

// newClientBridge builds the client stack and the bridge between it and the
// stack under test. The pump that drains the client's device starts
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

// Read implements Device. One packet per call, placed at the tunnel's headroom.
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

// Write implements Device: each packet is injected into the client stack as a
// packet it received, which is what a tunnel does with the stack's replies.
func (b *bridgeDevice) Write(packets [][]byte) error {
	_, err := b.client.Write(packets, tun.Headroom)
	return err
}

// Name implements Device.
func (b *bridgeDevice) Name() string { return "bridge" }

// MTU implements Device.
func (b *bridgeDevice) MTU() (int, error) { return 1500, nil }

// Events implements Device. The client's events pass through; nothing consumes
// them here.
func (b *bridgeDevice) Events() <-chan tun.Event { return b.client.Events() }

// Close implements Device.
func (b *bridgeDevice) Close() error {
	b.closeOnce.Do(func() {
		close(b.done)
		b.client.Close()
	})
	return nil
}

// startStack opens the stack under test over a fresh bridge. Cleanups run with
// the bridge first, so its pump is gone before the stack's read loop is asked
// to stop; both orders are safe because every step checks for a close, but
// this one leaves nothing waiting.
func startStack(t *testing.T, config Config) (*Stack, *bridgeDevice) {
	t.Helper()
	device := newClientBridge(t)
	s, err := Open(config, device)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { s.Close() })
	return s, device
}

// dialTCP connects the client stack to addr through the tunnel.
func dialTCP(t *testing.T, client *bridgeDevice, addr netip.AddrPort) net.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := client.net.DialContextTCPAddrPort(ctx, addr)
	if err != nil {
		t.Fatalf("dialing %s: %v", addr, err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

// dialUDP connects the client stack to addr over UDP through the tunnel.
func dialUDP(t *testing.T, client *bridgeDevice, addr netip.AddrPort) *gonet.UDPConn {
	t.Helper()
	conn, err := client.net.DialUDPAddrPort(netip.AddrPort{}, addr)
	if err != nil {
		t.Fatalf("dialing UDP %s: %v", addr, err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

// collectRequests returns a TCP handler that records every request it receives
// and, unless the test decides otherwise, accepts it and echoes the
// connection's bytes back until the client hangs up. Failures are reported
// through t; Errorf is safe from the handler's goroutine, Fatal is not.
//
// The request is published to the test only after the handshake is settled.
// Publishing first let a test that only inspects the request return, run its
// cleanup and close the stack while CreateEndpoint was still in flight, which
// aborted the handshake and failed the run as "operation aborted" — a race in
// the harness, not in the stack, that showed up only on the slower arm64
// runner.
func collectRequests(t *testing.T, requests chan<- *TCPRequest, accept func(*TCPRequest) bool) TCPHandler {
	return func(request *TCPRequest) {
		if !accept(request) {
			request.Reject()
			requests <- request
			return
		}
		conn, err := request.Accept()
		if err != nil {
			t.Errorf("accepting the connection to %s: %v", request.Destination, err)
			return
		}
		// A nil accept here is what a test that only inspects the request leaves
		// behind. The connection is already established, so the test may finish
		// and close the stack while this goroutine is still running.
		requests <- request
		defer conn.Close()
		_, _ = io.Copy(conn, conn)
	}
}

/* ───────────── TCP ───────────── */

// TestTCPReportsTheOriginalDestination is the heart of transparent
// interception: the client dials a documentation address the stack does not
// own, and the request the handler receives must name that address as the
// destination — taken from the forwarder's connection identifier, not from any
// proxy header — and the client's real address as the source.
func TestTCPReportsTheOriginalDestination(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	_, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return true })})

	destination := netip.MustParseAddrPort("203.0.113.7:443")
	dialTCP(t, device, destination)

	select {
	case request := <-requests:
		if request.Destination != destination {
			t.Fatalf("the request's destination = %s, want %s", request.Destination, destination)
		}
		if request.Source.Addr() != clientV4 {
			t.Fatalf("the request's source = %s, want the client's %s", request.Source, clientV4)
		}
		if request.Source.Port() == 0 {
			t.Fatal("the request's source port is zero")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no connection request reached the handler")
	}
}

// TestTCPRelayRoundTrip proves the accepted connection carries data both ways
// with the stack's own protocol machinery: the client writes, the handler's
// connection receives, the echo comes back through the device's reply
// direction, and a half-close ends the stream without killing the connection
// in the other direction.
func TestTCPRelayRoundTrip(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	_, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return true })})

	conn := dialTCP(t, device, netip.MustParseAddrPort("203.0.113.7:443"))

	if _, err := conn.Write([]byte("hello through the tunnel")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len("hello through the tunnel"))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if string(got) != "hello through the tunnel" {
		t.Fatalf("the echo = %q, want the bytes written", got)
	}

	// Half-close: the client is done sending, the echo has been received, and
	// the server's copy then ends, which the client sees as EOF.
	if err := conn.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatalf("CloseWrite: %v", err)
	}
	if _, err := conn.Read(got); !errors.Is(err, io.EOF) {
		t.Fatalf("reading after the half-close = %v, want io.EOF", err)
	}
}

// TestTCPWorksOverIPv6 is the round trip again over the other family.
func TestTCPWorksOverIPv6(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	_, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return true })})

	destination := netip.MustParseAddrPort("[2001:db8:ffff::7]:443")
	conn := dialTCP(t, device, destination)

	select {
	case request := <-requests:
		if request.Destination != destination {
			t.Fatalf("the request's destination = %s, want %s", request.Destination, destination)
		}
		if request.Source.Addr() != clientV6 {
			t.Fatalf("the request's source = %s, want the client's %s", request.Source, clientV6)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no connection request reached the handler")
	}

	if _, err := conn.Write([]byte("six")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, 3)
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if string(got) != "six" {
		t.Fatalf("the echo = %q, want the bytes written", got)
	}
}

// TestTCPRejectResetsTheClient pins the refusal contract: a handler that
// rejects must leave the client in no doubt — the dial fails, and what it
// fails with is a refused connection, not a timeout and not a success.
func TestTCPRejectResetsTheClient(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	_, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return false })})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := device.net.DialContextTCPAddrPort(ctx, netip.MustParseAddrPort("203.0.113.7:443"))
	if err == nil {
		t.Fatal("a rejected request dialled successfully")
	}
	// The handler records the request after it rejects it, and the client's
	// dial can fail on the reset before the record lands, so the record is
	// waited for rather than expected already present.
	select {
	case <-requests:
	case <-time.After(5 * time.Second):
		t.Fatal("the handler never saw the request it was asked to reject")
	}
	var maybeTimeout interface{ Timeout() bool }
	if errors.As(err, &maybeTimeout) && maybeTimeout.Timeout() {
		t.Fatalf("the rejection surfaced as a timeout: %v", err)
	}
}

// TestTCPFlowsRunConcurrently proves the stack holds several independent flows
// at once: two clients dial two destinations, and each echo comes back on its
// own connection.
func TestTCPFlowsRunConcurrently(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	_, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return true })})

	var wg sync.WaitGroup
	for i, destination := range []netip.AddrPort{
		netip.MustParseAddrPort("203.0.113.7:443"),
		netip.MustParseAddrPort("198.51.100.5:80"),
	} {
		wg.Add(1)
		go func(i int, destination netip.AddrPort) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			conn, err := device.net.DialContextTCPAddrPort(ctx, destination)
			if err != nil {
				t.Errorf("dialing %s: %v", destination, err)
				return
			}
			defer conn.Close()
			message := []byte("flow " + string(rune('0'+i)))
			if _, err := conn.Write(message); err != nil {
				t.Errorf("writing on %s: %v", destination, err)
				return
			}
			got := make([]byte, len(message))
			if _, err := io.ReadFull(conn, got); err != nil {
				t.Errorf("reading the echo on %s: %v", destination, err)
				return
			}
			if string(got) != string(message) {
				t.Errorf("the echo on %s = %q, want %q", destination, got, message)
			}
		}(i, destination)
	}
	wg.Wait()

	if got := len(requests); got != 2 {
		t.Fatalf("%d requests reached the handler, want 2", got)
	}
}

// TestCloseEndsAcceptedFlows proves teardown reaches the data plane: once the
// stack is closed, a connection it had accepted is over, not silently frozen.
func TestCloseEndsAcceptedFlows(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	s, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return true })})

	conn := dialTCP(t, device, netip.MustParseAddrPort("203.0.113.7:443"))
	if _, err := conn.Write([]byte("before the close")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len("before the close"))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}

	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := conn.Write([]byte("after the close")); err == nil {
		t.Fatal("a write on a connection whose stack was closed succeeded")
	}
}

/* ───────────── UDP ───────────── */

// TestUDPSessionsCarryTheOriginalDestination proves the UDP forwarder hands
// over a session whose destination is the address the client actually sent to,
// that the first datagram is already in the session when the handler sees it,
// and that the reply leaves with the original destination as its source — the
// client's ReadFrom must see 203.0.113.7:53, not anything the stack owns.
func TestUDPSessionsCarryTheOriginalDestination(t *testing.T) {
	sessions := make(chan *UDPSession, 16)
	var once sync.Once
	_, device := startStack(t, Config{UDP: func(session *UDPSession) {
		once.Do(func() { sessions <- session })
	}})

	conn := dialUDP(t, device, netip.MustParseAddrPort("203.0.113.7:53"))

	if _, err := conn.Write([]byte("query")); err != nil {
		t.Fatalf("writing the datagram: %v", err)
	}

	var session *UDPSession
	select {
	case session = <-sessions:
	case <-time.After(10 * time.Second):
		t.Fatal("no UDP session reached the handler")
	}
	if session.Destination != (netip.MustParseAddrPort("203.0.113.7:53")) {
		t.Fatalf("the session's destination = %s, want 203.0.113.7:53", session.Destination)
	}
	if session.Source.Addr() != clientV4 {
		t.Fatalf("the session's source = %s, want the client's %s", session.Source, clientV4)
	}

	datagram := make([]byte, 64)
	n, err := session.Conn.Read(datagram)
	if err != nil {
		t.Fatalf("reading the first datagram: %v", err)
	}
	if string(datagram[:n]) != "query" {
		t.Fatalf("the first datagram = %q, want %q", datagram[:n], "query")
	}

	if _, err := session.Conn.Write([]byte("answer")); err != nil {
		t.Fatalf("writing the reply: %v", err)
	}
	reply := make([]byte, 64)
	n, remote, err := conn.ReadFrom(reply)
	if err != nil {
		t.Fatalf("reading the reply: %v", err)
	}
	if string(reply[:n]) != "answer" {
		t.Fatalf("the reply = %q, want %q", reply[:n], "answer")
	}
	if udp, ok := remote.(*net.UDPAddr); !ok {
		t.Fatalf("the reply's source address is %T, want *net.UDPAddr", remote)
	} else if got := udp.AddrPort(); got != netip.MustParseAddrPort("203.0.113.7:53") {
		t.Fatalf("the reply's source = %s, want the spoofed original destination", got)
	}
}

// TestUDPSessionReusesTheTupleForLaterDatagrams pins the session model: the
// handler is called once per 5-tuple, and every later datagram on the same
// tuple lands in the existing session through the stack's demuxer — not in a
// second session and not on the floor.
func TestUDPSessionReusesTheTupleForLaterDatagrams(t *testing.T) {
	var mu sync.Mutex
	sessionCount := 0
	sessions := make(chan *UDPSession, 16)
	_, device := startStack(t, Config{UDP: func(session *UDPSession) {
		mu.Lock()
		sessionCount++
		mu.Unlock()
		sessions <- session
	}})

	conn := dialUDP(t, device, netip.MustParseAddrPort("203.0.113.7:53"))

	var session *UDPSession
	for _, query := range []string{"first", "second"} {
		if _, err := conn.Write([]byte(query)); err != nil {
			t.Fatalf("writing %q: %v", query, err)
		}
		if session == nil {
			select {
			case session = <-sessions:
			case <-time.After(10 * time.Second):
				t.Fatal("no UDP session reached the handler")
			}
		}
		datagram := make([]byte, 64)
		n, err := session.Conn.Read(datagram)
		if err != nil {
			t.Fatalf("reading %q from the session: %v", query, err)
		}
		if string(datagram[:n]) != query {
			t.Fatalf("the datagram = %q, want %q", datagram[:n], query)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if sessionCount != 1 {
		t.Fatalf("the handler was called %d times for one 5-tuple, want 1", sessionCount)
	}
}

/* ───────────── Stats ───────────── */

// TestStatsCountBothDirections proves the counters describe real traffic after
// real flows, in both directions of the device.
func TestStatsCountBothDirections(t *testing.T) {
	requests := make(chan *TCPRequest, 16)
	s, device := startStack(t, Config{TCP: collectRequests(t, requests, func(*TCPRequest) bool { return true })})

	conn := dialTCP(t, device, netip.MustParseAddrPort("203.0.113.7:443"))
	if _, err := conn.Write([]byte("count me")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len("count me"))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}

	stats := s.Stats()
	if stats.PacketsIn == 0 || stats.BytesIn == 0 {
		t.Fatalf("nothing was counted inbound: %+v", stats)
	}
	if stats.PacketsOut == 0 || stats.BytesOut == 0 {
		t.Fatalf("nothing was counted outbound: %+v", stats)
	}
	if stats.Dropped != 0 || stats.Malformed != 0 || stats.ReadErrors != 0 {
		t.Fatalf("a clean round trip counted drops or errors: %+v", stats)
	}
}
