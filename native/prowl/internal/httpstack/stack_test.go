package httpstack

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/andybalholm/brotli"
	"github.com/coder/websocket"
	"golang.org/x/net/http2"

	"roar.app/prowl/internal/ipc"
)

func TestDecryptedHTTP2TunnelSpeaksHTTP2OnBothSides(t *testing.T) {
	upstream, roots := tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		fmt.Fprintf(w, `{"proto":%q}`, r.Proto)
	}), true)
	h := newHarness(t, harnessOptions{roots: roots})
	got := h.do(h.client(true), http.MethodGet, upstream.URL+"/h2?q=1", "", nil)
	if got.status != 200 || got.proto != "HTTP/2.0" || got.body != `{"proto":"HTTP/2.0"}` {
		t.Fatalf("response = %+v", got)
	}
	start, finish := h.recorder.finishedURL(t, "/h2?q=1")
	if start.Protocol != ipc.ProtoHTTP2 || start.Scheme != "https" || start.Inspection != ipc.InspectionDecrypted {
		t.Fatalf("start = %+v", start)
	}
	if finish.TLS == nil || finish.TLS.ALPN == nil || *finish.TLS.ALPN != "h2" || finish.TLS.UpstreamProtocol == nil || *finish.TLS.UpstreamProtocol != ipc.ProtoHTTP2 {
		t.Fatalf("tls = %+v", finish.TLS)
	}
	if finish.TLS.Version == nil || *finish.TLS.Version != "TLSv1.3" {
		t.Fatalf("the client handshake version was not recorded: %v", finish.TLS.Version)
	}
}

func TestDecryptedHTTP1TunnelFollowsAnHTTP1OnlyServer(t *testing.T) {
	upstream, roots := tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, r.Proto)
	}), false)
	h := newHarness(t, harnessOptions{roots: roots})
	// The client offers h2; the server speaks only HTTP/1.1, so both sides
	// are HTTP/1.1.
	got := h.do(h.client(true), http.MethodGet, upstream.URL+"/h1", "", nil)
	if got.status != 200 || got.proto != "HTTP/1.1" || got.body != "HTTP/1.1" {
		t.Fatalf("response = %+v", got)
	}
	start, finish := h.recorder.finishedURL(t, "/h1")
	if start.Protocol != ipc.ProtoHTTP1 || finish.TLS == nil || *finish.TLS.UpstreamProtocol != ipc.ProtoHTTP1 {
		t.Fatalf("start = %+v tls = %+v", start, finish.TLS)
	}
}

func TestRequestRulesRunInsideADecryptedTunnel(t *testing.T) {
	upstream, roots := tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "real")
	}), true)
	h := newHarness(t, harnessOptions{roots: roots, rules: []ipc.Rule{
		rule("Mock h2", "request", ipc.RuleMatch{Protocols: []string{"http/2"}}, ipc.RuleAction{Type: "mock", Status: intp(200), Body: strp("from rule"), Headers: ipc.HeaderMap{{Name: "x-rule", Value: "1"}}}),
	}})
	got := h.do(h.client(true), http.MethodGet, upstream.URL+"/mocked", "", nil)
	if got.body != "from rule" || got.headers.Get("x-rule") != "1" {
		t.Fatalf("response = %+v", got)
	}
}

func TestServerSentEventsStreamAsTheyArriveAndAreRecorded(t *testing.T) {
	release := make(chan struct{})
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		w.WriteHeader(200)
		fmt.Fprint(w, "event: greeting\ndata: hello\n\n")
		w.(http.Flusher).Flush()
		<-release
		fmt.Fprint(w, "id: 7\ndata: line one\ndata: line two\n\n")
	}))
	h := newHarness(t, harnessOptions{})
	request, _ := http.NewRequest(http.MethodGet, upstream.URL+"/events", nil)
	resp, err := h.client(false).Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	reader := bufio.NewReader(resp.Body)
	// The first event reaches the client while the server is still holding
	// the stream open: the stack does not buffer an event stream.
	first, err := reader.ReadString('\n')
	if err != nil || first != "event: greeting\n" {
		t.Fatalf("first line = %q, %v", first, err)
	}
	close(release)
	rest, _ := io.ReadAll(reader)
	if !strings.Contains(string(rest), "data: line two") {
		t.Fatalf("rest = %q", rest)
	}
	_, finish := h.recorder.finishedURL(t, "/events")
	if !finish.SSE || len(finish.Messages) != 2 {
		t.Fatalf("finish sse=%v messages=%+v", finish.SSE, finish.Messages)
	}
	if finish.Messages[0].Text != "event: greeting\ndata: hello" || finish.Messages[1].Text != "event: message\nid: 7\ndata: line one\nline two" {
		t.Fatalf("messages = %+v", finish.Messages)
	}
}

func websocketEcho(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
		if err != nil {
			return
		}
		defer conn.CloseNow()
		for {
			kind, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			if err := conn.Write(r.Context(), kind, append([]byte("echo: "), data...)); err != nil {
				return
			}
		}
	})
}

func TestWebSocketThroughTheProxyIsSplicedAndTapped(t *testing.T) {
	upstream := plainUpstream(t, websocketEcho(t))
	h := newHarness(t, harnessOptions{})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	target := "ws://" + strings.TrimPrefix(upstream.URL, "http://") + "/socket"
	conn, _, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPClient: h.client(false)})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte("hi")); err != nil {
		t.Fatal(err)
	}
	_, data, err := conn.Read(ctx)
	if err != nil || string(data) != "echo: hi" {
		t.Fatalf("read %q, %v", data, err)
	}
	if err := conn.Write(ctx, websocket.MessageBinary, []byte{1, 2, 3}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.Read(ctx); err != nil {
		t.Fatal(err)
	}
	conn.Close(websocket.StatusNormalClosure, "bye")
	_, finish := h.recorder.finishedURL(t, "/socket")
	if !finish.WebSocket || finish.Status == nil || *finish.Status != 101 {
		t.Fatalf("finish = %+v", finish)
	}
	var texts []string
	for _, message := range finish.Messages {
		texts = append(texts, message.Direction+":"+message.Kind+":"+message.Text)
	}
	joined := strings.Join(texts, "|")
	for _, want := range []string{"down:open:WebSocket open", "up:text:hi", "down:text:echo: hi", "up:binary:Binary message, 3 bytes.", "up:close:Close 1000: bye"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("messages %q lack %q", joined, want)
		}
	}
}

func TestSecureWebSocketThroughADecryptedTunnel(t *testing.T) {
	upstream, roots := tlsUpstream(t, websocketEcho(t), false)
	h := newHarness(t, harnessOptions{roots: roots})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	target := "wss://" + strings.TrimPrefix(upstream.URL, "https://") + "/secure"
	conn, _, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPClient: h.client(false)})
	if err != nil {
		t.Fatalf("dial: %v; events: %s", err, describeEvents(h.recorder.snapshot()))
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte("secret")); err != nil {
		t.Fatal(err)
	}
	if _, data, err := conn.Read(ctx); err != nil || string(data) != "echo: secret" {
		t.Fatalf("read %q, %v", data, err)
	}
	conn.Close(websocket.StatusNormalClosure, "")
	start, finish := h.recorder.finishedURL(t, "/secure")
	if start.Scheme != "https" || !finish.WebSocket {
		t.Fatalf("start = %+v finish = %+v", start, finish)
	}
}

func TestUnreachableUpstreamIsA502(t *testing.T) {
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	address := listener.Addr().String()
	listener.Close()
	h := newHarness(t, harnessOptions{})
	got := h.do(h.client(false), http.MethodGet, "http://"+address+"/gone", "", nil)
	if got.status != 502 || !strings.Contains(got.body, "Roar could not reach") {
		t.Fatalf("response = %+v", got)
	}
	_, finish := h.recorder.finishedURL(t, "/gone")
	if finish.Error == nil {
		t.Fatal("the failure was not recorded")
	}
}

func TestResponsesWithoutABodyKeepTheirFraming(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/empty" {
			w.WriteHeader(204)
			return
		}
		w.Header().Set("content-length", "11")
		w.WriteHeader(200)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, "hello world")
		}
	}))
	h := newHarness(t, harnessOptions{})
	client := h.client(false)
	if got := h.do(client, http.MethodGet, upstream.URL+"/empty", "", nil); got.status != 204 || got.body != "" {
		t.Fatalf("204 = %+v", got)
	}
	head := h.do(client, http.MethodHead, upstream.URL+"/head", "", nil)
	if head.status != 200 || head.headers.Get("content-length") != "11" {
		t.Fatalf("HEAD = %+v", head)
	}
}

func TestRewriteURLMovesTheRequestAndIsReported(t *testing.T) {
	moved := make(chan string, 1)
	target := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		moved <- r.Host + r.RequestURI
		_, _ = io.WriteString(w, "moved")
	}))
	original := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "original")
	}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{
		rule("Move", "request", ipc.RuleMatch{URL: "*/from"}, ipc.RuleAction{Type: "rewrite_url", URL: target.URL + "/to"}),
	}})
	got := h.do(h.client(false), http.MethodGet, original.URL+"/from", "", map[string]string{"authorization": "Bearer x"})
	if got.body != "moved" {
		t.Fatalf("response = %+v", got)
	}
	if seen := <-moved; seen != strings.TrimPrefix(target.URL, "http://")+"/to" {
		t.Fatalf("the moved request reached %q", seen)
	}
	_, finish := h.recorder.finishedURL(t, "/from")
	if finish.FinalURL == nil || *finish.FinalURL != target.URL+"/to" {
		t.Fatalf("final url = %v", finish.FinalURL)
	}
	eventually(t, "the rule-origin warning", func() bool { return h.recorder.hasDiagnostic("carrying authorization") })
}

func TestAbortRuleClosesWithoutAResponse(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Abort", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "abort"})}})
	request, _ := http.NewRequest(http.MethodGet, upstream.URL+"/abort", nil)
	if _, err := h.client(false).Do(request); err == nil {
		t.Fatal("an aborted exchange produced a response")
	}
	_, finish := h.recorder.finishedURL(t, "/abort")
	if finish.Error == nil || *finish.Error != "Aborted by a network rule." {
		t.Fatalf("error = %v", finish.Error)
	}
}

func TestExpiredBreakpointEndsTheExchange(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Pause", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "breakpoint"})}})
	done := make(chan error, 1)
	go func() {
		request, _ := http.NewRequest(http.MethodGet, upstream.URL+"/expire", nil)
		_, err := h.client(false).Do(request)
		done <- err
	}()
	held := h.recorder.waitFor(t, "breakpoint", func(event ipc.Event) bool { return event.Type == ipc.EventBreakpoint })
	if _, err := h.stack.config.Breakpoints.Resume(context.Background(), ipc.BreakpointResumeParams{ID: held.ID, Stage: "request", Expired: true}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err == nil {
		t.Fatal("an expired breakpoint answered the client")
	}
	_, finish := h.recorder.finishedURL(t, "/expire")
	if finish.Error == nil || *finish.Error != ErrBreakpointExpired.Error() {
		t.Fatalf("error = %v", finish.Error)
	}
}

func TestBreakpointWithoutAControlPlaneIsRefused(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	h := newHarness(t, harnessOptions{available: func() bool { return false }, rules: []ipc.Rule{rule("Pause", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "breakpoint"})}})
	got := h.do(h.client(false), http.MethodGet, upstream.URL+"/nobody", "", nil)
	if got.status != 503 || !strings.Contains(got.body, "could not pause") {
		t.Fatalf("response = %+v", got)
	}
}

func TestLargeBodiesWaitInTheStoreAndAreReadInChunks(t *testing.T) {
	payload := bytes.Repeat([]byte("0123456789abcdef"), 40_000) // 640 KiB
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/octet-stream")
		_, _ = w.Write(payload)
	}))
	h := newHarness(t, harnessOptions{bodyLimit: 1 << 20})
	got := h.do(h.client(false), http.MethodGet, upstream.URL+"/big", "", nil)
	if len(got.body) != len(payload) {
		t.Fatalf("the client received %d bytes", len(got.body))
	}
	_, finish := h.recorder.finishedURL(t, "/big")
	chunk := finish.Bodies.Response
	if chunk == nil || chunk.Stored != int64(len(payload)) || chunk.Data != "" {
		t.Fatalf("the body was not held in the store: %+v", chunk)
	}
	if body := h.bodyOf(finish.ID, chunk, PartResponse); body != string(payload) {
		t.Fatal("the stored body differs from what the server sent")
	}
	// A body read to the end is released.
	if _, _, err := h.stack.config.Bodies.Read(finish.ID, PartResponse, 0, 10); !errors.Is(err, ErrBodyUnavailable) {
		t.Fatalf("a collected body was kept: %v", err)
	}
}

func TestBodyTextDecodesTheEncodingsTheReferenceDecodes(t *testing.T) {
	var gz bytes.Buffer
	writer := gzip.NewWriter(&gz)
	_, _ = writer.Write([]byte(`{"a":1}`))
	_ = writer.Close()
	var br bytes.Buffer
	brWriter := brotli.NewWriter(&br)
	_, _ = brWriter.Write([]byte("brotli text"))
	_ = brWriter.Close()
	cases := []struct {
		name, contentType, encoding string
		data                        []byte
		truncated                   bool
		want                        *string
	}{
		{"gzip json", "application/json", "gzip", gz.Bytes(), false, strp(`{"a":1}`)},
		{"brotli text", "text/plain", "br", br.Bytes(), false, strp("brotli text")},
		{"cut compressed is binary", "text/plain", "gzip", gz.Bytes()[:5], true, nil},
		{"image is binary", "image/png", "", []byte("PNG"), false, nil},
		{"unknown encoding is binary", "text/plain", "zstd", []byte("x"), false, nil},
		{"latin-1 charset", "text/plain; charset=iso-8859-1", "", []byte{0x63, 0x61, 0x66, 0xe9}, false, strp("café")},
		{"untyped utf-8 text", "", "", []byte("plain"), false, strp("plain")},
		{"untyped binary", "", "", []byte{0, 1, 2}, false, nil},
	}
	for _, c := range cases {
		got := BodyText(c.data, c.contentType, c.encoding, c.truncated, 1<<20)
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("%s: got %v, want %v", c.name, deref(got), deref(c.want))
		}
	}
}

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

/* ───────────── Transparent connections ───────────── */

// transparentPair is a client connection and the stack's end of it, with the
// upstream already dialed — what the data plane hands the stack after the peek.
type transparentPair struct {
	client net.Conn
	server net.Conn
}

func pipePair(t *testing.T) transparentPair {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, _ := listener.Accept()
		accepted <- conn
	}()
	client, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	server := <-accepted
	t.Cleanup(func() { client.Close(); server.Close() })
	return transparentPair{client: client, server: server}
}

// serveTransparent runs the stack's end the way the backend does: peek until
// Enough, then hand over with the bytes replayed.
func serveTransparent(t *testing.T, h *harness, pair transparentPair, destination string) chan error {
	t.Helper()
	result := make(chan error, 1)
	go func() {
		var peek []byte
		buffer := make([]byte, 4096)
		_ = pair.server.SetReadDeadline(time.Now().Add(5 * time.Second))
		for !Enough(peek) {
			n, err := pair.server.Read(buffer)
			peek = append(peek, buffer[:n]...)
			if err != nil {
				result <- err
				return
			}
		}
		_ = pair.server.SetReadDeadline(time.Time{})
		dest := netip.MustParseAddrPort(destination)
		upstream, err := net.Dial("tcp", destination)
		if err != nil {
			result <- err
			return
		}
		client := netip.MustParseAddrPort(pair.client.LocalAddr().String())
		_, err = h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, peek), peek, Connection{Source: ipc.SourceTransparent, Client: client, Destination: dest, Upstream: upstream})
		result <- err
	}()
	return result
}

func TestTransparentTLSIsDecryptedWithTheSNIAndPinnedToTheOriginalDestination(t *testing.T) {
	upstream, roots := tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s %s", r.Proto, r.Host)
	}), true)
	h := newHarness(t, harnessOptions{roots: roots})
	pair := pipePair(t)
	destination := strings.TrimPrefix(upstream.URL, "https://")
	port := destination[strings.LastIndex(destination, ":")+1:]
	done := serveTransparent(t, h, pair, destination)
	// The client resolved example.com itself and connected to the origin's
	// address; the httptest certificate covers example.com.
	tlsConn := tls.Client(pair.client, &tls.Config{ServerName: "example.com", RootCAs: h.authority.Pool(), NextProtos: []string{"h2", "http/1.1"}})
	if err := tlsConn.Handshake(); err != nil {
		t.Fatalf("handshake: %v", err)
	}
	if tlsConn.ConnectionState().NegotiatedProtocol != "h2" {
		t.Fatalf("negotiated %q", tlsConn.ConnectionState().NegotiatedProtocol)
	}
	transport := &http2.Transport{}
	clientConn, err := transport.NewClientConn(tlsConn)
	if err != nil {
		t.Fatal(err)
	}
	request, _ := http.NewRequest(http.MethodGet, "https://example.com:"+port+"/transparent", nil)
	resp, err := clientConn.RoundTrip(request)
	if err != nil {
		t.Fatalf("round trip: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "HTTP/2.0 example.com:"+port {
		t.Fatalf("body = %q", body)
	}
	start, _ := h.recorder.finishedURL(t, "/transparent")
	if start.Source != ipc.SourceTransparent || start.URL != "https://example.com:"+port+"/transparent" || start.Server.Address != "127.0.0.1" {
		t.Fatalf("start = %+v", start)
	}
	_ = clientConn.Close()
	tlsConn.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("ServeIdentified: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the stack did not finish after the client closed")
	}
}

func TestTransparentPlainHTTPUsesTheHostHeaderAndTheOriginalAddress(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "host=%s", r.Host)
	}))
	h := newHarness(t, harnessOptions{})
	pair := pipePair(t)
	destination := strings.TrimPrefix(upstream.URL, "http://")
	port := destination[strings.LastIndex(destination, ":")+1:]
	serveTransparent(t, h, pair, destination)
	fmt.Fprintf(pair.client, "GET /plain HTTP/1.1\r\nHost: site.test:%s\r\nConnection: close\r\n\r\n", port)
	resp, err := http.ReadResponse(bufio.NewReader(pair.client), nil)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	if string(body) != "host=site.test:"+port {
		t.Fatalf("body = %q", body)
	}
	start, _ := h.recorder.finishedURL(t, "/plain")
	if start.URL != "http://site.test:"+port+"/plain" || start.Source != ipc.SourceTransparent {
		t.Fatalf("start = %+v", start)
	}
}

func TestTransparentTLSWithoutALeafIsPassedThrough(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.certs.SetDegraded(true)
	pair := pipePair(t)
	hello := clientHelloBytes(t, "uncached.test")
	outcome, err := h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, hello), hello, Connection{Source: ipc.SourceTransparent, Destination: netip.MustParseAddrPort("192.0.2.1:443")})
	if !errors.Is(err, ErrPassthrough) || outcome.Scheme != "https" || outcome.Host != "uncached.test" {
		t.Fatalf("outcome = %+v, err = %v", outcome, err)
	}
	eventually(t, "the leaf diagnostic", func() bool { return h.recorder.hasDiagnostic("relayed without decryption") })
}

func TestTransparentTLSWithDecryptionOffIsPassedThrough(t *testing.T) {
	h := newHarness(t, harnessOptions{decrypt: boolp(false)})
	pair := pipePair(t)
	hello := clientHelloBytes(t, "private.test")
	outcome, err := h.stack.ServeIdentified(context.Background(), WithPrefix(pair.server, hello), hello, Connection{Source: ipc.SourceTransparent, Destination: netip.MustParseAddrPort("192.0.2.1:443")})
	if !errors.Is(err, ErrPassthrough) || outcome.Reason != "HTTPS decryption is off." {
		t.Fatalf("outcome = %+v, err = %v", outcome, err)
	}
}

func TestUnknownProtocolsArePassedThrough(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	pair := pipePair(t)
	peek := []byte("SSH-2.0-OpenSSH\r\n")
	if _, err := h.stack.ServeIdentified(context.Background(), pair.server, peek, Connection{Source: ipc.SourceTransparent}); !errors.Is(err, ErrPassthrough) {
		t.Fatalf("err = %v", err)
	}
}

// clientHelloBytes captures a real ClientHello for a server name.
func clientHelloBytes(t *testing.T, serverName string) []byte {
	t.Helper()
	client, server := net.Pipe()
	defer server.Close()
	go func() {
		conn := tls.Client(client, &tls.Config{ServerName: serverName, NextProtos: []string{"h2", "http/1.1"}, InsecureSkipVerify: true})
		_ = conn.Handshake()
		client.Close()
	}()
	var hello []byte
	buffer := make([]byte, 4096)
	_ = server.SetReadDeadline(time.Now().Add(5 * time.Second))
	for !IsTLSClientHello(hello) {
		n, err := server.Read(buffer)
		hello = append(hello, buffer[:n]...)
		if err != nil {
			t.Fatalf("capturing the hello: %v", err)
		}
	}
	return hello
}

func TestClientHelloIdentificationAndParsing(t *testing.T) {
	hello := clientHelloBytes(t, "Example.COM")
	if !Enough(hello) || !IsTLSClientHello(hello) {
		t.Fatal("a complete hello was not recognized")
	}
	for cut := 1; cut < len(hello); cut += 37 {
		if IsTLSClientHello(hello[:cut]) || Enough(hello[:cut]) {
			t.Fatalf("a hello cut at %d of %d was taken as complete", cut, len(hello))
		}
	}
	parsed, err := ParseClientHello(hello)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.EqualFold(parsed.ServerName, "example.com") || strings.Join(parsed.ALPN, ",") != "h2,http/1.1" {
		t.Fatalf("parsed = %+v", parsed)
	}
	if !Enough([]byte("GET ")) || !IsHTTPRequest([]byte("POST /x HTTP/1.1")) || IsHTTPRequest([]byte("PRI * HTTP/2.0\r\n")) {
		t.Fatal("HTTP identification is wrong")
	}
	if Enough([]byte("GE")) {
		t.Fatal("two bytes of a method were taken as enough")
	}
	if !Enough([]byte{0x00, 0x01}) {
		t.Fatal("bytes that are neither TLS nor HTTP must end the peek at once")
	}
}

/* ───────────── Taps ───────────── */

func TestFrameTapReassemblesFragmentsAndBoundsLargeMessages(t *testing.T) {
	var got []string
	tap := newFrameTap(func(direction, kind, text string, bytes int64, truncated bool) {
		got = append(got, fmt.Sprintf("%s:%s:%s:%d:%v", direction, kind, text, bytes, truncated))
	}, nil)
	frame := func(fin bool, opcode byte, payload []byte, masked bool) []byte {
		first := opcode
		if fin {
			first |= 0x80
		}
		out := []byte{first}
		length := len(payload)
		maskBit := byte(0)
		if masked {
			maskBit = 0x80
		}
		switch {
		case length < 126:
			out = append(out, maskBit|byte(length))
		case length < 65536:
			out = append(out, maskBit|126, byte(length>>8), byte(length))
		default:
			out = append(out, maskBit|127, 0, 0, 0, 0, byte(length>>24), byte(length>>16), byte(length>>8), byte(length))
		}
		if masked {
			mask := []byte{1, 2, 3, 4}
			out = append(out, mask...)
			for i, b := range payload {
				out = append(out, b^mask[i&3])
			}
			return out
		}
		return append(out, payload...)
	}
	stream := append(frame(false, 1, []byte("hel"), true), frame(true, 0, []byte("lo"), true)...)
	// Deliver one byte at a time: framing must not depend on chunking.
	for _, b := range stream {
		tap.push(ipc.DirectionUp, []byte{b})
	}
	tap.push(ipc.DirectionDown, frame(true, 2, make([]byte, 70_000), false))
	tap.push(ipc.DirectionDown, frame(true, 8, append([]byte{0x03, 0xe8}, []byte("done")...), false))
	want := []string{
		"up:text:hello:5:false",
		"down:binary:Binary message of 70000 bytes was larger than the capture bound.:70000:true",
		"down:close:Close 1000: done:6:false",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestSSETapFollowsTheEventStreamRules(t *testing.T) {
	var got []string
	tap := newSSETap(func(text string, bytes int64, truncated bool) { got = append(got, text) })
	input := ": comment\r\nevent: a\r\ndata: one\r\n\r\nretry: 10\ndata:two\ndata: three\n\nid: x\ndata: é"
	for i := 0; i < len(input); i++ {
		tap.push([]byte{input[i]})
	}
	tap.end()
	want := []string{"event: a\ndata: one", "event: message\nretry: 10\ndata: two\nthree", "event: message\nid: x\ndata: é"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %q, want %q", got, want)
	}
}

/* ───────────── Concurrency ───────────── */

func TestManyConcurrentExchangesEachRecordOneFlow(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.URL.Query().Get("n"))
	}))
	h := newHarness(t, harnessOptions{})
	client := h.client(false)
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			got := h.do(client, http.MethodGet, fmt.Sprintf("%s/n?n=%d", upstream.URL, i), "", nil)
			if got.body != fmt.Sprint(i) {
				t.Errorf("exchange %d answered %q", i, got.body)
			}
		}(i)
	}
	wg.Wait()
	eventually(t, "every flow to finish", func() bool {
		finished := 0
		for _, event := range h.recorder.snapshot() {
			if event.Type == ipc.EventFlowFinished {
				finished++
			}
		}
		return finished == 40
	})
}

var _ = url.Parse
