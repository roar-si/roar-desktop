package httpstack

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The reference proxy's own tests (tests/unit/network-proxy.test.ts), ported
// to the daemon's explicit proxy listener case for case: the same upstream,
// the same client, the same assertions on what the client receives and on the
// flow the control plane is told about.

func TestProxyCapturesAPlainHTTPExchangeWithItsBodiesAndEvents(t *testing.T) {
	type seenRequest struct{ url, host string }
	seen := make(chan seenRequest, 1)
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- seenRequest{r.RequestURI, r.Host}
		w.Header().Set("content-type", "text/plain")
		w.Header().Set("x-upstream", "yes")
		_, _ = io.WriteString(w, "world")
	}))
	h := newHarness(t, harnessOptions{})
	target := upstream.URL + "/hello?x=1"
	got := h.do(h.client(false), http.MethodGet, target, "", nil)
	if got.status != 200 || got.body != "world" || got.headers.Get("x-upstream") != "yes" {
		t.Fatalf("response = %+v", got)
	}
	request := <-seen
	if request.url != "/hello?x=1" || request.host != strings.TrimPrefix(upstream.URL, "http://") {
		t.Fatalf("upstream saw %+v", request)
	}
	start, finish := h.recorder.finishedURL(t, "/hello?x=1")
	if start.Method != "GET" || start.URL != target || start.Scheme != "http" || start.Source != ipc.SourceProxy || start.Protocol != ipc.ProtoHTTP1 {
		t.Fatalf("start = %+v", start)
	}
	if finish.Status == nil || *finish.Status != 200 {
		t.Fatalf("finish status = %v", finish.Status)
	}
	if !headerIn(finish.ResponseHeaders, "x-upstream", "yes") {
		t.Fatalf("response headers = %+v", finish.ResponseHeaders)
	}
	if body := h.bodyOf(finish.ID, finish.Bodies.Response, PartResponse); body != "world" {
		t.Fatalf("response body = %q", body)
	}
	if got.headers.Get(FlowHeader) != start.ID {
		t.Fatalf("the response did not name its flow: %q vs %q", got.headers.Get(FlowHeader), start.ID)
	}
}

func TestProxyAppliesRequestAndResponseRulesAndExplainsThem(t *testing.T) {
	received := make(chan string, 1)
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.Header.Get("x-from-rule")
		w.Header().Set("content-type", "text/plain")
		_, _ = io.WriteString(w, "ok")
	}))
	responseRule := rule("Add response header", "response", ipc.RuleMatch{}, ipc.RuleAction{Type: "set_header", Name: "x-response-rule", Value: "yes"})
	responseRule.Order = 20
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{
		rule("Add request header", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "set_header", Name: "x-from-rule", Value: "yes"}),
		responseRule,
	}})
	got := h.do(h.client(false), http.MethodGet, upstream.URL+"/rules", "", nil)
	if got.headers.Get("x-response-rule") != "yes" {
		t.Fatalf("response headers = %v", got.headers)
	}
	if value := <-received; value != "yes" {
		t.Fatalf("upstream received x-from-rule=%q", value)
	}
	_, finish := h.recorder.finishedURL(t, "/rules")
	if len(finish.RuleTrace) != 2 {
		t.Fatalf("trace = %+v", finish.RuleTrace)
	}
	if finish.RuleTrace[0].Actions[0] != "Set request header x-from-rule to yes." || finish.RuleTrace[1].Actions[0] != "Set response header x-response-rule to yes." {
		t.Fatalf("trace actions = %+v", finish.RuleTrace)
	}
	if strings.Join(finish.Rules, ",") != "Add request header,Add response header" {
		t.Fatalf("rules = %v", finish.Rules)
	}
	// The recorded headers are the ones the rule changed and the client
	// received, not the copy read from the server before the rules ran.
	if !headerIn(finish.ResponseHeaders, "x-response-rule", "yes") {
		t.Fatalf("recorded response headers = %+v", finish.ResponseHeaders)
	}
}

func TestProxyAppliesAResponseBreakpointMockToTheClientAndTheRecordedFlow(t *testing.T) {
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/plain")
		w.Header().Set("x-server", "yes")
		_, _ = io.WriteString(w, "real body")
	}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Pause", "response", ipc.RuleMatch{}, ipc.RuleAction{Type: "breakpoint"})}})
	done := make(chan response, 1)
	go func() { done <- h.do(h.client(false), http.MethodGet, upstream.URL+"/answer", "", nil) }()
	held := h.recorder.waitFor(t, "breakpoint", func(event ipc.Event) bool { return event.Type == ipc.EventBreakpoint })
	if held.Stage != "response" || held.Breakpoint.Status == nil || *held.Breakpoint.Status != 200 {
		t.Fatalf("held = %+v %+v", held, held.Breakpoint)
	}
	if held.Breakpoint.Body == nil || *held.Breakpoint.Body != "real body" {
		t.Fatalf("the held view did not carry the response body: %+v", held.Breakpoint.Body)
	}
	_, err := h.stack.config.Breakpoints.Resume(context.Background(), ipc.BreakpointResumeParams{
		ID: held.ID, Stage: "response",
		Mock: &ipc.BreakpointMock{Status: 418, Body: strp("mocked answer"), MimeType: "text/plain", Headers: ipc.HeaderMap{{Name: "x-mocked", Value: "yes"}}},
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	got := <-done
	if got.status != 418 || got.body != "mocked answer" || got.headers.Get("x-mocked") != "yes" {
		t.Fatalf("response = %+v", got)
	}
	_, finish := h.recorder.finishedURL(t, "/answer")
	if finish.Status == nil || *finish.Status != 418 || !finish.Mocked {
		t.Fatalf("finish = %+v", finish)
	}
	if !headerIn(finish.ResponseHeaders, "x-mocked", "yes") {
		t.Fatalf("recorded headers = %+v", finish.ResponseHeaders)
	}
	if body := h.bodyOf(finish.ID, finish.Bodies.Response, PartResponse); body != "mocked answer" {
		t.Fatalf("recorded body = %q", body)
	}
}

func TestProxyRecordsAWebSocketHandshakeRefusedByABreakpointAsThe503ItSends(t *testing.T) {
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Pause", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "breakpoint"})}})
	// The registry refuses a hold once its bound is reached; a handshake that
	// meets that refusal is answered with 503 and must be recorded that way.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for i := 0; i < maxHeld; i++ {
		go func() {
			_, _ = h.stack.config.Breakpoints.Hold(ctx, "request", ipc.BreakpointDetail{FlowID: "f_fill", Method: "GET", URL: "http://fill.test/", Reason: "Filling the bound."})
		}()
	}
	eventually(t, "the registry to fill", func() bool { return h.stack.config.Breakpoints.Count() == maxHeld })
	got := h.do(h.client(false), http.MethodGet, "http://127.0.0.1:9/ws", "", map[string]string{"Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="})
	if got.status != 503 || !strings.Contains(got.body, "Too many flows are waiting at breakpoints") {
		t.Fatalf("response = %+v", got)
	}
	_, finish := h.recorder.finishedURL(t, "/ws")
	if finish.Status == nil || *finish.Status != 503 || finish.WebSocket {
		t.Fatalf("finish = %+v", finish)
	}
	if len(finish.ResponseHeaders) != 1 || !headerIn(finish.ResponseHeaders, "content-type", "text/plain; charset=utf-8") {
		t.Fatalf("recorded headers = %+v", finish.ResponseHeaders)
	}
	if finish.Error == nil || !strings.Contains(*finish.Error, "Too many flows are waiting at breakpoints") {
		t.Fatalf("error = %v", finish.Error)
	}
	if body := h.bodyOf(finish.ID, finish.Bodies.Response, PartResponse); !strings.Contains(body, "Too many flows are waiting at breakpoints") {
		t.Fatalf("recorded body = %q", body)
	}
}

func TestProxyAnswersAMockWithoutContactingTheServer(t *testing.T) {
	var calls atomic.Int32
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = io.WriteString(w, "real")
	}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Mock", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "mock", Status: intp(201), Body: strp("mocked"), MimeType: "text/plain"})}})
	got := h.do(h.client(false), http.MethodGet, upstream.URL+"/mocked", "", nil)
	if got.status != 201 || got.body != "mocked" {
		t.Fatalf("response = %+v", got)
	}
	time.Sleep(100 * time.Millisecond)
	if calls.Load() != 0 {
		t.Fatalf("the server was contacted %d times", calls.Load())
	}
	_, finish := h.recorder.finishedURL(t, "/mocked")
	if !finish.Mocked || finish.StatusText == nil || *finish.StatusText != "Mocked by Roar" {
		t.Fatalf("finish = %+v", finish)
	}
}

func TestProxyBlocksAnExchangeWithTheRuleReason(t *testing.T) {
	var calls atomic.Int32
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = io.WriteString(w, "real")
	}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Block", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "block", Reason: strp("Not in this test.")})}})
	got := h.do(h.client(false), http.MethodGet, upstream.URL+"/blocked", "", nil)
	if got.status != 403 || got.body != "Not in this test." {
		t.Fatalf("response = %+v", got)
	}
	time.Sleep(50 * time.Millisecond)
	if calls.Load() != 0 {
		t.Fatal("a blocked request reached the server")
	}
}

func TestProxyRefusesARequestAddressedToItsOwnPort(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	got := h.do(h.client(false), http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/loop", h.proxy.Port()), "", nil)
	if got.status != 508 || !strings.Contains(got.body, "would forward to itself") {
		t.Fatalf("response = %+v", got)
	}
}

func echoServer(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}()
		}
	}()
	return listener.Addr().String()
}

func readUntil(t *testing.T, reader io.Reader, marker string) string {
	t.Helper()
	var buffer []byte
	chunk := make([]byte, 4096)
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(string(buffer), marker) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %q, read %q", marker, buffer)
		}
		if conn, ok := reader.(net.Conn); ok {
			_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		}
		n, err := reader.Read(chunk)
		buffer = append(buffer, chunk[:n]...)
		if err != nil && !strings.Contains(string(buffer), marker) {
			t.Fatalf("reading: %v (read %q)", err, buffer)
		}
	}
	return string(buffer)
}

func TestProxyPassesAConnectTunnelThroughUntouchedWhenHTTPSCaptureIsOff(t *testing.T) {
	echo := echoServer(t)
	h := newHarness(t, harnessOptions{decrypt: boolp(false)})
	conn, reader := h.rawConnect(echo)
	if _, err := io.WriteString(conn, "ping"); err != nil {
		t.Fatal(err)
	}
	if got := readUntil(t, reader, "ping"); !strings.Contains(got, "ping") {
		t.Fatalf("echoed %q", got)
	}
	conn.Close()
	_, finish := h.recorder.finished(t, func(flow *ipc.FlowStart) bool { return flow.Inspection == ipc.InspectionPassthrough })
	if finish.RequestBytes < 4 {
		t.Fatalf("the tunnel's bytes were not counted: %+v", finish)
	}
}

func TestProxyPassesANonTLSConnectThroughAndExplainsWhy(t *testing.T) {
	echo := echoServer(t)
	h := newHarness(t, harnessOptions{})
	conn, reader := h.rawConnect(echo)
	if _, err := io.WriteString(conn, "GET / HTTP/1.1\r\nHost: echo\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	got := readUntil(t, reader, "Host: echo")
	if !strings.Contains(got, "GET / HTTP/1.1") {
		t.Fatalf("echoed %q", got)
	}
	eventually(t, "the capture diagnostic", func() bool { return h.recorder.hasDiagnostic("did not begin with TLS") })
}

func TestProxyDecryptsAConnectTunnelAndRefusesAnUntrustedUpstreamCertificate(t *testing.T) {
	// The origin's certificate is not in the stack's root pool.
	upstream, _ := tlsUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "secret")
	}), false)
	h := newHarness(t, harnessOptions{})
	address := strings.TrimPrefix(upstream.URL, "https://")
	conn, reader := h.rawConnect(address)
	secure := tls.Client(&bufferedConn{Conn: conn, reader: reader}, &tls.Config{ServerName: "127.0.0.1", RootCAs: h.authority.Pool(), NextProtos: []string{"http/1.1"}})
	if err := secure.Handshake(); err != nil {
		t.Fatalf("the client did not accept Roar's leaf: %v", err)
	}
	fmt.Fprintf(secure, "GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", address)
	// The stack decrypted the request, then refused the untrusted upstream.
	answer := readUntil(t, secure, "HTTP/1.1 502")
	if !strings.Contains(answer, "502") {
		t.Fatalf("answer = %q", answer)
	}
	eventually(t, "the tls-upstream diagnostic", func() bool { return h.recorder.hasDiagnostic("could not verify the server's certificate") })
	start, finish := h.recorder.finished(t, func(flow *ipc.FlowStart) bool { return flow.Scheme == "https" && flow.Method == "GET" })
	if start.Scheme != "https" || finish.Error == nil || finish.Status == nil || *finish.Status != 502 {
		t.Fatalf("start = %+v finish = %+v", start, finish)
	}
	if finish.TLS == nil || finish.TLS.Version == nil {
		t.Fatalf("the flow's TLS facts are missing: %+v", finish.TLS)
	}
}

// bufferedConn reads first from a reader that already holds bytes of conn.
type bufferedConn struct {
	net.Conn
	reader io.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

func TestProxyKeepsOnlyTheConfiguredBodyBytesWhileForwardingTheWholeBody(t *testing.T) {
	size := make(chan int, 1)
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		size <- len(data)
		w.Header().Set("content-type", "text/plain")
		_, _ = io.WriteString(w, strings.Repeat("b", 3_000))
	}))
	h := newHarness(t, harnessOptions{bodyLimit: 1_024})
	got := h.do(h.client(false), http.MethodPost, upstream.URL+"/large", strings.Repeat("a", 5_000), nil)
	if got.status != 200 || len(got.body) != 3_000 {
		t.Fatalf("response = %d, %d bytes", got.status, len(got.body))
	}
	if forwarded := <-size; forwarded != 5_000 {
		t.Fatalf("the server received %d bytes, want 5000", forwarded)
	}
	_, finish := h.recorder.finishedURL(t, "/large")
	request, responseBody := finish.Bodies.Request, finish.Bodies.Response
	if request == nil || request.Size != 5_000 || !request.Truncated || len(h.bodyOf(finish.ID, request, PartRequest)) != 1_024 {
		t.Fatalf("request body = %+v", request)
	}
	if responseBody == nil || responseBody.Size != 3_000 || !responseBody.Truncated || len(h.bodyOf(finish.ID, responseBody, PartResponse)) != 1_024 {
		t.Fatalf("response body = %+v", responseBody)
	}
}

func TestProxyPausesAtABreakpointAndResumesWithAPatch(t *testing.T) {
	received := make(chan string, 1)
	upstream := plainUpstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.Header.Get("x-added")
		w.Header().Set("content-type", "text/plain")
		_, _ = io.WriteString(w, "done")
	}))
	h := newHarness(t, harnessOptions{rules: []ipc.Rule{rule("Pause", "request", ipc.RuleMatch{}, ipc.RuleAction{Type: "breakpoint"})}})
	done := make(chan response, 1)
	go func() {
		done <- h.do(h.client(false), http.MethodPost, upstream.URL+"/pause", "hello", map[string]string{"content-type": "text/plain"})
	}()
	held := h.recorder.waitFor(t, "breakpoint", func(event ipc.Event) bool { return event.Type == ipc.EventBreakpoint })
	if held.Stage != "request" || held.Breakpoint.Method != "POST" || held.Breakpoint.Body == nil || !strings.Contains(*held.Breakpoint.Body, "hello") {
		t.Fatalf("held = %+v", held.Breakpoint)
	}
	if _, err := h.stack.config.Breakpoints.Resume(context.Background(), ipc.BreakpointResumeParams{ID: held.ID, Stage: "request", Headers: []ipc.Header{{Name: "x-added", Value: "yes"}}}); err != nil {
		t.Fatalf("Resume: %v", err)
	}
	got := <-done
	if got.status != 200 || got.body != "done" {
		t.Fatalf("response = %+v", got)
	}
	if value := <-received; value != "yes" {
		t.Fatalf("the patch did not reach the server: %q", value)
	}
	_, finish := h.recorder.finishedURL(t, "/pause")
	if len(finish.RuleTrace) == 0 || finish.RuleTrace[0].Actions[0] != "Paused at the request breakpoint." {
		t.Fatalf("trace = %+v", finish.RuleTrace)
	}
}
