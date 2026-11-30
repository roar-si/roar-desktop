package flow

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"
)

// netipAddrPort converts a socket's address into the form the dialer takes.
func netipAddrPort(addr net.Addr) netip.AddrPort {
	if ap, ok := addr.(*net.TCPAddr); ok {
		return ap.AddrPort()
	}
	if ap, ok := addr.(*net.UDPAddr); ok {
		return ap.AddrPort()
	}
	parsed, err := netip.ParseAddrPort(addr.String())
	if err != nil {
		panic("a test socket address was not an addrport: " + err.Error())
	}
	return parsed
}

// udpSocketPair returns a connected UDP pair over loopback: writes on one
// arrive as reads on the other, the way a connected upstream socket and a
// session's datagram connection behave. Both ends are connected, because the
// relay writes on both, and a Go UDP socket refuses a Write until it is
// connected.
func udpSocketPair(t *testing.T) (a, b *net.UDPConn) {
	t.Helper()
	// Reserve b's port first, so b can be bound to it while a dials it.
	reserved, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("reserving the UDP pair: %v", err)
	}
	bAddr := reserved.LocalAddr().(*net.UDPAddr)
	reserved.Close()

	a, err = net.DialUDP("udp", nil, bAddr)
	if err != nil {
		t.Fatalf("dialling the UDP pair: %v", err)
	}
	t.Cleanup(func() { a.Close() })

	b, err = net.DialUDP("udp", bAddr, a.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatalf("binding the UDP pair's second end: %v", err)
	}
	t.Cleanup(func() { b.Close() })
	return a, b
}

func TestDatagramRelayMovesBothWays(t *testing.T) {
	m, _ := NewManager(Config{UDPIdleTimeout: 5 * time.Second})
	defer m.Close()

	clientEnd, client := udpSocketPair(t)
	upstreamEnd, upstream := udpSocketPair(t)
	outcome := make(chan Outcome, 1)
	go func() { outcome <- m.RelayDatagrams(context.Background(), client, upstream, 5*time.Second) }()

	if _, err := clientEnd.Write([]byte("query")); err != nil {
		t.Fatalf("writing the query: %v", err)
	}
	got := make([]byte, 16)
	if n, err := io.ReadFull(upstreamEnd, got[:5]); err != nil {
		t.Fatalf("reading at the upstream: %v", err)
	} else if string(got[:n]) != "query" {
		t.Fatalf("the relayed datagram = %q", got[:n])
	}

	if _, err := upstreamEnd.Write([]byte("answer")); err != nil {
		t.Fatalf("writing the answer: %v", err)
	}
	reply := make([]byte, 6)
	if _, err := io.ReadFull(clientEnd, reply); err != nil {
		t.Fatalf("reading at the client: %v", err)
	}
	if string(reply) != "answer" {
		t.Fatalf("the reply = %q", reply)
	}

	_ = client.Close()
	_ = upstream.Close()
	select {
	case out := <-outcome:
		if out.Err == nil || errors.Is(out.Err, ErrClosed) {
			// Closed from outside is a legitimate end here; the test closed
			// the sockets under the relay.
		} else {
			t.Fatalf("the relay ended with %v", out.Err)
		}
		if out.Sent != 5 || out.Received != 6 {
			t.Fatalf("sent %d received %d, want 5 and 6", out.Sent, out.Received)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end after both sockets closed")
	}
	if m.Dropped() != 0 {
		t.Fatalf("a quiet relay counted %d drops", m.Dropped())
	}
}

func TestDatagramRelayEndsOnTheIdleTimeout(t *testing.T) {
	m, _ := NewManager(Config{})
	defer m.Close()

	_, client := udpSocketPair(t)
	_, upstream := udpSocketPair(t)
	outcome := make(chan Outcome, 1)
	go func() { outcome <- m.RelayDatagrams(context.Background(), client, upstream, 100*time.Millisecond) }()

	select {
	case out := <-outcome:
		if !errors.Is(out.Err, ErrIdleTimeout) {
			t.Fatalf("an idle datagram relay ended with %v, want ErrIdleTimeout", out.Err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("an idle datagram relay never ended")
	}
}

// blockedConn is an upstream that never drains: every Write blocks until the
// conn is closed, then fails. A real UDP socket absorbs datagrams in kernel
// buffers whose size this suite cannot control, so backpressure from an unread
// socket is a scheduling race — one CI runner lost it. A conn whose writer is
// blocked fills the queue behind it deterministically, on every platform.
type blockedConn struct {
	once   sync.Once
	closed chan struct{}
}

func newBlockedConn() *blockedConn {
	return &blockedConn{closed: make(chan struct{})}
}

func (c *blockedConn) Read(p []byte) (int, error) {
	<-c.closed
	return 0, net.ErrClosed
}

func (c *blockedConn) Write(p []byte) (int, error) {
	<-c.closed
	return 0, net.ErrClosed
}

func (c *blockedConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return nil
}

func (c *blockedConn) LocalAddr() net.Addr              { return &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)} }
func (c *blockedConn) RemoteAddr() net.Addr             { return &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)} }
func (c *blockedConn) SetDeadline(time.Time) error      { return nil }
func (c *blockedConn) SetReadDeadline(time.Time) error  { return nil }
func (c *blockedConn) SetWriteDeadline(time.Time) error { return nil }

func TestDatagramRelayDropsUnderLoadAndCountsTheDrops(t *testing.T) {
	// The upstream never drains: every write into it blocks until the test
	// ends the relay. The relay's queue (capacity 2 here) fills behind the
	// blocked writer, and every datagram that arrives after that is a counted
	// drop — deterministically, without betting on how much a kernel buffers
	// for an unread socket. The client's reader — this test — keeps sending,
	// which is exactly the "load" shape: a producer faster than its consumer.
	m, _ := NewManager(Config{QueueCapacity: 2, UDPIdleTimeout: 5 * time.Second})
	defer m.Close()

	clientEnd, client := udpSocketPair(t)
	upstream := newBlockedConn()

	outcome := make(chan Outcome, 1)
	go func() { outcome <- m.RelayDatagrams(context.Background(), client, upstream, 5*time.Second) }()

	datagram := make([]byte, 8192)
	sent := 0
	deadline := time.Now().Add(5 * time.Second)
	for m.Dropped() == 0 && time.Now().Before(deadline) {
		if _, err := clientEnd.Write(datagram); err != nil {
			break
		}
		sent += len(datagram)
		time.Sleep(time.Millisecond)
	}
	if m.Dropped() == 0 {
		t.Fatal("an upstream that never drains produced no counted drop")
	}

	// Ending the relay unblocks the writer, drains what the queues accepted
	// and reports the outcome.
	_ = client.Close()
	_ = upstream.Close()
	select {
	case out := <-outcome:
		// Every byte the queues accepted stays within what the test wrote,
		// and every byte the queues refused was counted: the relay drops
		// under load with a counter instead of blocking the packet path.
		if out.Sent > int64(sent) {
			t.Fatalf("the relay claims %d sent, more than the %d written", out.Sent, sent)
		}
		if out.DatagramsDropped == 0 {
			t.Fatal("the outcome counted no drops after the queue refused datagrams")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the loaded relay never ended")
	}
}

func TestDatagramRelayCarriesMaximumSizedDatagrams(t *testing.T) {
	// A datagram at the platform's maximum must arrive whole: the relay's own
	// buffers (maxDatagramSize) are sized so it never truncates one.
	//
	// The payload is the platform's own limit, not an assumed 65507. Darwin caps
	// UDP payloads at net.inet.udp.maxdgram (9216 by default) and the loopback
	// send fails with EMSGSIZE above it, so a fixed 64 KiB payload asserts
	// something the operating system refuses to do rather than something the
	// relay does.
	payload := make([]byte, maxDatagramPayload(t))
	m, _ := NewManager(Config{UDPIdleTimeout: 5 * time.Second})
	defer m.Close()

	clientEnd, client := udpSocketPair(t)
	upstreamEnd, upstream := udpSocketPair(t)
	outcome := make(chan Outcome, 1)
	go func() { outcome <- m.RelayDatagrams(context.Background(), client, upstream, 5*time.Second) }()

	for i := range payload {
		payload[i] = byte(i)
	}
	if _, err := clientEnd.Write(payload); err != nil {
		t.Fatalf("writing a maximum datagram (%d bytes): %v", len(payload), err)
	}

	got := make([]byte, len(payload))
	upstreamEnd.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := io.ReadFull(upstreamEnd, got)
	if err != nil {
		t.Fatalf("reading a maximum datagram: %v", err)
	}
	if n != len(payload) {
		t.Fatalf("the datagram arrived with %d bytes, want %d", n, len(payload))
	}
	for i := range got {
		if got[i] != byte(i) {
			t.Fatalf("the datagram was corrupted at byte %d", i)
			break
		}
	}
	_ = client.Close()
	_ = upstream.Close()
	<-outcome
}

func TestDatagramRelayEndsWhenTheManagerCloses(t *testing.T) {
	m, _ := NewManager(Config{UDPIdleTimeout: time.Minute})
	defer m.Close()

	_, client := udpSocketPair(t)
	_, upstream := udpSocketPair(t)
	outcome := make(chan Outcome, 1)
	go func() { outcome <- m.RelayDatagrams(m.Context(), client, upstream, time.Minute) }()

	// The relay is parked with a minute's idle timeout; only the teardown
	// can end it, and it must do so promptly.
	m.Close()

	select {
	case out := <-outcome:
		if !errors.Is(out.Err, ErrClosed) {
			t.Fatalf("a torn-down relay ended with %v, want ErrClosed", out.Err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a torn-down relay never ended")
	}
}

func TestDatagramRelayRefusesNothingWhenIdleZeroMeansNoTimeout(t *testing.T) {
	// idle == 0 means no idle timeout at all; the relay stays until its
	// sockets close. The test proves a quiet relay survives past where a
	// zero-config default would have cut it off, using a short window.
	m, _ := NewManager(Config{})
	defer m.Close()

	_, client := udpSocketPair(t)
	_, upstream := udpSocketPair(t)
	done := make(chan Outcome, 1)
	go func() { done <- m.RelayDatagrams(context.Background(), client, upstream, 0) }()

	select {
	case out := <-done:
		t.Fatalf("a relay with no idle timeout ended on its own with %v", out.Err)
	case <-time.After(300 * time.Millisecond):
		// Still running: exactly what a timeout-less relay should do.
	}
	_ = client.Close()
	_ = upstream.Close()
}

func TestDialReachesALocalListener(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	defer listener.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			accepted <- conn
		}
	}()

	destination := netipAddrPort(listener.Addr())
	conn, err := (&Dialer{Timeout: 5 * time.Second}).Dial(context.Background(), destination)
	if err != nil {
		t.Fatalf("dialling: %v", err)
	}
	defer conn.Close()

	if _, err := conn.Write([]byte("hello")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	select {
	case upstream := <-accepted:
		buf := make([]byte, 5)
		if _, err := io.ReadFull(upstream, buf); err != nil {
			t.Fatalf("reading at the listener: %v", err)
		}
		if string(buf) != "hello" {
			t.Fatalf("the dialled connection carried %q", buf)
		}
		upstream.Close()
	case <-time.After(5 * time.Second):
		t.Fatal("the dial never reached the listener")
	}
}

func TestDialDatagramReachesALocalSocket(t *testing.T) {
	listener, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	defer listener.Close()

	conn, err := (&Dialer{Timeout: 5 * time.Second}).DialDatagram(context.Background(), netipAddrPort(listener.LocalAddr()))
	if err != nil {
		t.Fatalf("dialling a datagram socket: %v", err)
	}
	defer conn.Close()

	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	buf := make([]byte, 4)
	listener.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, _, err := listener.ReadFromUDP(buf)
	if err != nil {
		t.Fatalf("reading at the listener: %v", err)
	}
	if string(buf[:n]) != "ping" {
		t.Fatalf("the datagram = %q", buf[:n])
	}
}

func TestDialFailsFastOnAnUnreachableDestination(t *testing.T) {
	// 203.0.113.1 is RFC 5737 documentation space: nothing answers there.
	// The dial must fail — the plan's rule that an unreachable destination is
	// a real failure, not an open-then-die connection — and the timeout must
	// bound it rather than let the SYN retransmissions run.
	start := time.Now()
	_, err := (&Dialer{Timeout: 500 * time.Millisecond}).Dial(context.Background(),
		netip.MustParseAddrPort("203.0.113.1:9"))
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("dialling an address that owns nothing succeeded")
	}
	if elapsed > 5*time.Second {
		t.Fatalf("the dial took %s to fail with a 500 ms timeout", elapsed)
	}
}

func TestDialRefusesAnUnusableDestination(t *testing.T) {
	if _, err := (&Dialer{}).Dial(context.Background(), netip.MustParseAddrPort("192.0.2.1:0")); !errors.Is(err, ErrConfig) {
		t.Fatalf("a port-zero destination = %v, want ErrConfig", err)
	}
}

func TestResolveInterfaceFindsWhatExists(t *testing.T) {
	ifaces, err := net.Interfaces()
	if err != nil || len(ifaces) == 0 {
		t.Skipf("this machine reports no interfaces: %v", err)
	}
	iface := ifaces[0]
	index, err := ResolveInterface(iface.Name)
	if err != nil {
		t.Fatalf("resolving %q: %v", iface.Name, err)
	}
	if index != iface.Index {
		t.Fatalf("resolving %q = %d, want its index %d", iface.Name, index, iface.Index)
	}
	if _, err := ResolveInterface("roar-no-such-interface"); err == nil {
		t.Fatal("a nonexistent interface resolved")
	}
}
