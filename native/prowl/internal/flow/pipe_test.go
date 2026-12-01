package flow

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

// tcpPair returns one loopback TCP connection pair: the test holds one end and
// hands the other to the relay. Real TCP is used rather than net.Pipe because
// the half-close tests need CloseWrite, and because the kernel's buffers are
// part of the backpressure the relay depends on.
func tcpPair(t *testing.T) (testSide, relaySide net.Conn) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	t.Cleanup(func() { listener.Close() })

	type result struct {
		conn net.Conn
		err  error
	}
	accepted := make(chan result, 1)
	go func() {
		conn, err := listener.Accept()
		accepted <- result{conn, err}
	}()

	dialer := &net.Dialer{Timeout: 5 * time.Second}
	testSide, err = dialer.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatalf("dialling the test pair: %v", err)
	}
	t.Cleanup(func() { testSide.Close() })

	select {
	case r := <-accepted:
		if r.err != nil {
			t.Fatalf("accepting the test pair: %v", r.err)
		}
		relaySide = r.conn
		t.Cleanup(func() { relaySide.Close() })
		return testSide, relaySide
	case <-time.After(5 * time.Second):
		t.Fatal("the test pair was never accepted")
		return nil, nil
	}
}

// startRelay runs Relay over the pair and delivers the outcome when it ends.
func startRelay(ctx context.Context, client, upstream net.Conn, idle time.Duration) <-chan Outcome {
	out := make(chan Outcome, 1)
	go func() { out <- Relay(ctx, client, upstream, idle) }()
	return out
}

func TestRelayMovesBytesBothWays(t *testing.T) {
	clientEnd, client := tcpPair(t)
	upstreamEnd, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 5*time.Second)

	if _, err := clientEnd.Write([]byte("ping through the relay")); err != nil {
		t.Fatalf("writing from the client: %v", err)
	}
	got := make([]byte, len("ping through the relay"))
	if _, err := io.ReadFull(upstreamEnd, got); err != nil {
		t.Fatalf("reading at the upstream: %v", err)
	}
	if string(got) != "ping through the relay" {
		t.Fatalf("the relayed bytes = %q", got)
	}

	if _, err := upstreamEnd.Write([]byte("pong")); err != nil {
		t.Fatalf("writing from the upstream: %v", err)
	}
	reply := make([]byte, 4)
	if _, err := io.ReadFull(clientEnd, reply); err != nil {
		t.Fatalf("reading at the client: %v", err)
	}
	if string(reply) != "pong" {
		t.Fatalf("the relayed reply = %q", reply)
	}

	// Both ends hang up: the relay ends cleanly with the byte counts.
	_ = clientEnd.(*net.TCPConn).CloseWrite()
	_ = upstreamEnd.(*net.TCPConn).CloseWrite()
	select {
	case out := <-outcome:
		if out.Err != nil {
			t.Fatalf("a clean two-way close reported %v", out.Err)
		}
		if out.Sent != int64(len("ping through the relay")) {
			t.Fatalf("sent = %d, want %d", out.Sent, len("ping through the relay"))
		}
		if out.Received != int64(len("pong")) {
			t.Fatalf("received = %d, want %d", out.Received, len("pong"))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end after both sides closed")
	}
}

func TestRelayPreservesTheHalfClose(t *testing.T) {
	// The classic shape: a client sends its request, half-closes, and keeps
	// reading. The relay must forward the FIN and keep the other direction
	// open, or every request-then-wait protocol breaks behind the daemon.
	clientEnd, client := tcpPair(t)
	upstreamEnd, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 5*time.Second)

	if _, err := clientEnd.Write([]byte("GET /")); err != nil {
		t.Fatalf("writing the request: %v", err)
	}
	if err := clientEnd.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatalf("half-closing the test's client end: %v", err)
	}

	got := make([]byte, 5)
	if _, err := io.ReadFull(upstreamEnd, got); err != nil {
		t.Fatalf("reading the request at the upstream: %v", err)
	}
	// The relay forwarded the FIN: the upstream sees EOF right after the
	// request's bytes, which is what a half-close means on the wire.
	if _, err := upstreamEnd.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("reading after the client's half-close = %v, want io.EOF (the forwarded FIN)", err)
	}

	// The upstream can still speak after the client's half-close, and the
	// client still hears it: the flow's other direction is alive.
	if _, err := upstreamEnd.Write([]byte("200 OK")); err != nil {
		t.Fatalf("writing the response: %v", err)
	}
	response := make([]byte, 6)
	if _, err := io.ReadFull(clientEnd, response); err != nil {
		t.Fatalf("reading the response at the client: %v", err)
	}
	if string(response) != "200 OK" {
		t.Fatalf("the response = %q", response)
	}
	_ = upstreamEnd.Close()

	select {
	case out := <-outcome:
		if out.Err != nil {
			t.Fatalf("a half-close relay reported %v", out.Err)
		}
		if out.Sent != 5 || out.Received != 6 {
			t.Fatalf("sent %d received %d, want 5 and 6", out.Sent, out.Received)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end after the upstream closed")
	}
}

func TestRelayEndsOnTheIdleTimeout(t *testing.T) {
	clientEnd, client := tcpPair(t)
	_, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 100*time.Millisecond)

	select {
	case out := <-outcome:
		if !errors.Is(out.Err, ErrIdleTimeout) {
			t.Fatalf("an idle relay ended with %v, want ErrIdleTimeout", out.Err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("an idle relay never ended")
	}

	// Both sockets are closed, so the peers see the flow end rather than
	// hanging until their own timeouts.
	clientEnd.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := clientEnd.Read(make([]byte, 1)); err == nil {
		t.Fatal("the client's socket is still open after an idle teardown")
	}
}

func TestRelaySurvivesTrafficSlowerThanTheIdleTimeout(t *testing.T) {
	clientEnd, client := tcpPair(t)
	upstreamEnd, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 200*time.Millisecond)

	// Exchange one byte in each direction every 50 ms. The idle deadline
	// bounds silence in each direction, so both directions must stay fresher
	// than the timeout for the relay to hold.
	for i := 0; i < 10; i++ {
		if _, err := clientEnd.Write([]byte("x")); err != nil {
			t.Fatalf("writing byte %d: %v", i, err)
		}
		one := make([]byte, 1)
		if _, err := io.ReadFull(upstreamEnd, one); err != nil {
			t.Fatalf("reading byte %d at the upstream: %v", i, err)
		}
		if _, err := upstreamEnd.Write([]byte("y")); err != nil {
			t.Fatalf("answering byte %d: %v", i, err)
		}
		if _, err := io.ReadFull(clientEnd, one); err != nil {
			t.Fatalf("reading the answer %d at the client: %v", i, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	// Both directions fall silent here, so both ends hang up: a half-close
	// ends each direction cleanly instead of letting the idle timeout do it.
	_ = clientEnd.(*net.TCPConn).CloseWrite()
	_ = upstreamEnd.(*net.TCPConn).CloseWrite()

	select {
	case out := <-outcome:
		if out.Err != nil {
			t.Fatalf("steady traffic tripped the idle timeout: %v", out.Err)
		}
		if out.Sent != 10 || out.Received != 10 {
			t.Fatalf("sent %d received %d, want 10 and 10", out.Sent, out.Received)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end after the upstream half-closed")
	}
}

func TestRelayReportsAFailureAndClosesBothSides(t *testing.T) {
	clientEnd, client := tcpPair(t)
	upstreamEnd, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 5*time.Second)

	// The upstream side dies mid-flow: a RST, not a FIN, because a clean
	// close is a half-close the relay must keep running through. The relay
	// must end — not park the client's direction on a dead socket — and
	// report the failure.
	if reset, ok := upstreamEnd.(*net.TCPConn); ok {
		_ = reset.SetLinger(0)
	}
	_ = upstreamEnd.Close()

	select {
	case out := <-outcome:
		if out.Err == nil {
			t.Fatal("a relay whose upstream failed reported no error")
		}
		if errors.Is(out.Err, ErrIdleTimeout) {
			t.Fatalf("an upstream failure was reported as an idle timeout: %v", out.Err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end after its upstream failed")
	}

	// The client's socket is closed too: the failure was a fact about the
	// flow, not about one direction of it.
	clientEnd.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := clientEnd.Read(make([]byte, 1)); err == nil {
		t.Fatal("the client's socket is still open after its peer failed")
	}
}

func TestRelayCountsLargeTransfersWithoutLoss(t *testing.T) {
	// Backpressure, exercised rather than asserted: two mebibytes through a
	// relay whose reader at the far end drains slowly. The kernel's window
	// closes as the relay's fixed buffer fills; nothing is lost and the
	// counts land exactly.
	const total = 2 << 20
	clientEnd, client := tcpPair(t)
	upstreamEnd, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 30*time.Second)

	payload := make([]byte, total)
	if _, err := rand.Read(payload); err != nil {
		t.Fatalf("building the payload: %v", err)
	}
	go func() {
		_, _ = clientEnd.Write(payload)
		_ = clientEnd.(*net.TCPConn).CloseWrite()
	}()

	drained := make(chan error, 1)
	go func() {
		received := 0
		buf := make([]byte, 32*1024)
		for received < total {
			n, err := upstreamEnd.Read(buf)
			received += n
			if err != nil {
				drained <- err
				return
			}
			time.Sleep(time.Millisecond) // a deliberately slow reader
		}
		// The upstream is done receiving: its half-close is what lets the
		// relay's other direction end.
		_ = upstreamEnd.(*net.TCPConn).CloseWrite()
		drained <- nil
	}()

	select {
	case err := <-drained:
		if err != nil {
			t.Fatalf("draining the transfer: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the transfer never drained")
	}

	select {
	case out := <-outcome:
		if out.Err != nil {
			t.Fatalf("the relay reported %v", out.Err)
		}
		if out.Sent != total {
			t.Fatalf("sent = %d, want %d", out.Sent, total)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end after the transfer")
	}
}

func TestRelayEndsWhenTheContextIsCancelled(t *testing.T) {
	clientEnd, client := tcpPair(t)
	_, upstream := tcpPair(t)
	ctx, cancel := context.WithCancel(context.Background())
	outcome := startRelay(ctx, client, upstream, time.Minute)

	// Nothing is moving; only the cancellation can end this relay, and it
	// must do so promptly rather than wait for the minute's idle timeout.
	cancel()

	select {
	case out := <-outcome:
		if !errors.Is(out.Err, ErrClosed) {
			t.Fatalf("a cancelled relay ended with %v, want ErrClosed", out.Err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a cancelled relay never ended")
	}

	// The teardown closed the sockets, so the peers see the end.
	clientEnd.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := clientEnd.Read(make([]byte, 1)); err == nil {
		t.Fatal("the client's socket is still open after the cancellation")
	}
}

func TestRelayIsTransparentToContent(t *testing.T) {
	// Binary content, including bytes that look like protocol control
	// characters, arrives byte-identical.
	clientEnd, client := tcpPair(t)
	upstreamEnd, upstream := tcpPair(t)
	outcome := startRelay(context.Background(), client, upstream, 5*time.Second)

	payload := []byte{0x00, 0xFF, 0x10, 0x03, 0x7F, 0x80, 0xFE, 0x16, 0xFE, 0x00}
	if _, err := clientEnd.Write(payload); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len(payload))
	if _, err := io.ReadFull(upstreamEnd, got); err != nil {
		t.Fatalf("reading: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("the relayed bytes = % x, want % x", got, payload)
	}
	_ = clientEnd.(*net.TCPConn).CloseWrite()
	_ = upstreamEnd.(*net.TCPConn).CloseWrite()

	select {
	case out := <-outcome:
		if out.Err != nil {
			t.Fatalf("the relay reported %v", out.Err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the relay did not end")
	}
}
