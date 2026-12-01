package flow

import (
	"bytes"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

func TestPeekWaitsOutAServerFirstClient(t *testing.T) {
	clientEnd, server := tcpPair(t)
	// The client says nothing — the shape of SSH, SMTP and MySQL, where the
	// server speaks first. The peek must end at the timeout with nothing,
	// and must end because the timeout passed, not instantly.
	start := time.Now()
	first, err := Peek(server, 64*1024, 200*time.Millisecond, nil)
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("peeking a silent client: %v", err)
	}
	if len(first) != 0 {
		t.Fatalf("a silent client produced %q", first)
	}
	if elapsed < 150*time.Millisecond {
		t.Fatalf("the peek returned after %s, before its timeout could mean anything", elapsed)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("the peek took %s for a 200 ms timeout", elapsed)
	}
	_ = clientEnd.Close()
}

func TestPeekReturnsPartialBytesWhenTheClientStalls(t *testing.T) {
	clientEnd, server := tcpPair(t)
	if _, err := clientEnd.Write([]byte("GET /")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	first, err := Peek(server, 64*1024, 200*time.Millisecond, nil)
	if err != nil {
		t.Fatalf("peeking: %v", err)
	}
	if string(first) != "GET /" {
		t.Fatalf("the peeked bytes = %q, want %q", first, "GET /")
	}
	_ = clientEnd.Close()
}

func TestPeekStopsAtTheLimitWithoutLosingTheRest(t *testing.T) {
	clientEnd, server := tcpPair(t)
	payload := bytes.Repeat([]byte{0xAB}, 256)
	go func() {
		_, _ = clientEnd.Write(payload)
	}()

	first, err := Peek(server, 8, 5*time.Second, nil)
	if err != nil {
		t.Fatalf("peeking: %v", err)
	}
	if len(first) != 8 {
		t.Fatalf("the peek returned %d bytes, want its limit of 8", len(first))
	}
	if !bytes.Equal(first, payload[:8]) {
		t.Fatalf("the peeked bytes = % x, want the payload's head", first)
	}

	// Everything past the limit is still in the stream: the peek read
	// exactly its limit, so the relay that follows loses nothing.
	rest := make([]byte, len(payload)-8)
	if _, err := io.ReadFull(server, rest); err != nil {
		t.Fatalf("reading past the peek: %v", err)
	}
	if !bytes.Equal(rest, payload[8:]) {
		t.Fatal("the bytes past the peek's limit did not survive")
	}
}

func TestPeekTreatsAClientHangupAsAnAnswer(t *testing.T) {
	clientEnd, server := tcpPair(t)
	if _, err := clientEnd.Write([]byte("complete request")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	if err := clientEnd.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatalf("half-closing: %v", err)
	}

	first, err := Peek(server, 64*1024, 5*time.Second, nil)
	if err != nil {
		t.Fatalf("peeking a finished client: %v", err)
	}
	if string(first) != "complete request" {
		t.Fatalf("the peeked bytes = %q", first)
	}
}

func TestPeekLeavesNoDeadlineBehind(t *testing.T) {
	clientEnd, server := tcpPair(t)
	if _, err := clientEnd.Write([]byte("hi")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	// The peek ends by timeout — the client stalls after "hi" — so the
	// deadline it armed is already in the past when it returns.
	if _, err := Peek(server, 64*1024, 200*time.Millisecond, nil); err != nil {
		t.Fatalf("peeking: %v", err)
	}

	// The client speaks again, after the peek has ended. A read that
	// inherited the peek's expired deadline would fail immediately; without
	// one it waits like an ordinary read and receives what comes.
	go func() {
		time.Sleep(100 * time.Millisecond)
		_, _ = clientEnd.Write([]byte("again"))
	}()
	got := make([]byte, 5)
	if _, err := io.ReadFull(server, got); err != nil {
		t.Fatalf("reading after the peek = %v; the peek left its deadline behind", err)
	}
	if string(got) != "again" {
		t.Fatalf("the bytes after the peek = %q", got)
	}
}

func TestPeekRefusesAnImpossibleConfiguration(t *testing.T) {
	clientEnd, server := tcpPair(t)
	defer clientEnd.Close()
	defer server.Close()

	if _, err := Peek(server, 0, time.Second, nil); !errors.Is(err, ErrConfig) {
		t.Fatalf("a zero limit = %v, want ErrConfig", err)
	}
	if _, err := Peek(server, 64*1024, 0, nil); !errors.Is(err, ErrConfig) {
		t.Fatalf("a zero timeout = %v, want ErrConfig", err)
	}
}

func TestPeekEndsWhenTheClientHasSaidEnough(t *testing.T) {
	clientEnd, server := tcpPair(t)
	if _, err := clientEnd.Write([]byte("GET / HTTP/1.1\r\n\r\n")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	// The client then waits for its answer. With a check that is satisfied,
	// the peek must return at once — not at its five-second timeout.
	start := time.Now()
	first, err := Peek(server, 64*1024, 5*time.Second, AnyBytes)
	if err != nil {
		t.Fatalf("peeking: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("the peek held a complete request for %s", elapsed)
	}
	if string(first) != "GET / HTTP/1.1\r\n\r\n" {
		t.Fatalf("the peeked bytes = %q", first)
	}
}

func TestPeekKeepsReadingUntilTheCheckIsSatisfied(t *testing.T) {
	clientEnd, server := tcpPair(t)
	go func() {
		_, _ = clientEnd.Write([]byte("GET / HT"))
		time.Sleep(100 * time.Millisecond)
		_, _ = clientEnd.Write([]byte("TP/1.1\r\n\r\n"))
	}()
	headComplete := func(b []byte) bool { return bytes.Contains(b, []byte("\r\n\r\n")) }
	first, err := Peek(server, 64*1024, 5*time.Second, headComplete)
	if err != nil {
		t.Fatalf("peeking: %v", err)
	}
	if string(first) != "GET / HTTP/1.1\r\n\r\n" {
		t.Fatalf("the peek stopped at %q, before its check was satisfied", first)
	}
}

func TestIdentifyRelaysAClientFirstRequestWithoutWaiting(t *testing.T) {
	clientEnd, clientSide := tcpPair(t)
	upstreamEnd, upstreamSide := tcpPair(t)
	_ = upstreamEnd
	if _, err := clientEnd.Write([]byte("hello")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	start := time.Now()
	got, err := Identify(clientSide, upstreamSide, 64*1024, 5*time.Second, AnyBytes)
	if err != nil {
		t.Fatalf("identifying: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("a client-first request waited %s", elapsed)
	}
	if string(got.Client) != "hello" || len(got.Upstream) != 0 || got.ServerFirst || got.UpstreamEOF {
		t.Fatalf("identification = %+v", got)
	}
	assertNoDeadline(t, upstreamSide, upstreamEnd)
	assertNoDeadline(t, clientSide, clientEnd)
}

func TestIdentifyRelaysAServerFirstBannerAtOnce(t *testing.T) {
	clientEnd, clientSide := tcpPair(t)
	upstreamEnd, upstreamSide := tcpPair(t)
	if _, err := upstreamEnd.Write([]byte("SSH-2.0-test\r\n")); err != nil {
		t.Fatalf("writing the banner: %v", err)
	}
	// The client is silent, correctly waiting for the banner. The banner must
	// end the identification immediately, not at the five-second timeout.
	start := time.Now()
	got, err := Identify(clientSide, upstreamSide, 64*1024, 5*time.Second, AnyBytes)
	if err != nil {
		t.Fatalf("identifying: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("a server-first banner waited %s", elapsed)
	}
	if !got.ServerFirst || string(got.Upstream) != "SSH-2.0-test\r\n" || len(got.Client) != 0 {
		t.Fatalf("identification = %+v", got)
	}
	assertNoDeadline(t, clientSide, clientEnd)
	assertNoDeadline(t, upstreamSide, upstreamEnd)
}

func TestIdentifyEndsWhenTheUpstreamCloses(t *testing.T) {
	_, clientSide := tcpPair(t)
	upstreamEnd, upstreamSide := tcpPair(t)
	if err := upstreamEnd.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatalf("half-closing: %v", err)
	}
	start := time.Now()
	got, err := Identify(clientSide, upstreamSide, 64*1024, 5*time.Second, AnyBytes)
	if err != nil {
		t.Fatalf("identifying: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("an upstream close waited %s", elapsed)
	}
	if !got.ServerFirst || !got.UpstreamEOF {
		t.Fatalf("identification = %+v", got)
	}
}

func TestIdentifyWaitsOutTwoSilentSides(t *testing.T) {
	clientEnd, clientSide := tcpPair(t)
	upstreamEnd, upstreamSide := tcpPair(t)
	start := time.Now()
	got, err := Identify(clientSide, upstreamSide, 64*1024, 200*time.Millisecond, AnyBytes)
	if err != nil {
		t.Fatalf("identifying: %v", err)
	}
	if elapsed := time.Since(start); elapsed < 150*time.Millisecond {
		t.Fatalf("identification ended after %s, before its timeout", elapsed)
	}
	if got.ServerFirst || len(got.Client) != 0 || len(got.Upstream) != 0 {
		t.Fatalf("identification = %+v", got)
	}
	assertNoDeadline(t, clientSide, clientEnd)
	assertNoDeadline(t, upstreamSide, upstreamEnd)
}

func TestIdentifyRefusesAnImpossibleConfiguration(t *testing.T) {
	_, clientSide := tcpPair(t)
	_, upstreamSide := tcpPair(t)
	if _, err := Identify(clientSide, upstreamSide, 0, time.Second, AnyBytes); !errors.Is(err, ErrConfig) {
		t.Fatalf("a zero limit = %v, want ErrConfig", err)
	}
	if _, err := Identify(clientSide, upstreamSide, 1, 0, AnyBytes); !errors.Is(err, ErrConfig) {
		t.Fatalf("a zero timeout = %v, want ErrConfig", err)
	}
}

// assertNoDeadline proves the identification step left no read deadline on
// conn: a late write from peer must still be read.
func assertNoDeadline(t *testing.T, conn, peer net.Conn) {
	t.Helper()
	go func() {
		time.Sleep(50 * time.Millisecond)
		_, _ = peer.Write([]byte("late"))
	}()
	got := make([]byte, 4)
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading after identification = %v; a deadline was left behind", err)
	}
	if string(got) != "late" {
		t.Fatalf("read %q after identification", got)
	}
}
