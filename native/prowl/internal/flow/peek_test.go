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
	first, err := Peek(server, 64*1024, 200*time.Millisecond)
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
	first, err := Peek(server, 64*1024, 200*time.Millisecond)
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

	first, err := Peek(server, 8, 5*time.Second)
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

	first, err := Peek(server, 64*1024, 5*time.Second)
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
	if _, err := Peek(server, 64*1024, 200*time.Millisecond); err != nil {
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

	if _, err := Peek(server, 0, time.Second); !errors.Is(err, ErrConfig) {
		t.Fatalf("a zero limit = %v, want ErrConfig", err)
	}
	if _, err := Peek(server, 64*1024, 0); !errors.Is(err, ErrConfig) {
		t.Fatalf("a zero timeout = %v, want ErrConfig", err)
	}
}
