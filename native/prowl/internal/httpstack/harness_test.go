package httpstack

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/certs/certstest"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// The harness wires a stack the way the daemon does — a leaf cache over a test
// authority playing the control plane, the rule engine, breakpoints and a body
// store — with an emitter that records every event, so each test can assert on
// what the control plane would receive.

type recorder struct {
	mu     sync.Mutex
	events []ipc.Event
	notify chan struct{}
}

func newRecorder() *recorder { return &recorder{notify: make(chan struct{}, 1)} }

func (r *recorder) Emit(event ipc.Event) {
	r.mu.Lock()
	r.events = append(r.events, event)
	r.mu.Unlock()
	select {
	case r.notify <- struct{}{}:
	default:
	}
}

func (r *recorder) snapshot() []ipc.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]ipc.Event, len(r.events))
	copy(out, r.events)
	return out
}

// waitFor polls the recorded events until match finds one.
func (r *recorder) waitFor(t *testing.T, what string, match func(ipc.Event) bool) ipc.Event {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		for _, event := range r.snapshot() {
			if match(event) {
				return event
			}
		}
		select {
		case <-r.notify:
		case <-time.After(20 * time.Millisecond):
		case <-deadline:
			t.Fatalf("no %s event arrived; recorded: %s", what, describeEvents(r.snapshot()))
			return ipc.Event{}
		}
	}
}

func describeEvents(events []ipc.Event) string {
	var parts []string
	for _, event := range events {
		switch event.Type {
		case ipc.EventFlowStarted:
			parts = append(parts, fmt.Sprintf("started(%s %s %s)", event.Flow.ID, event.Flow.Method, event.Flow.URL))
		case ipc.EventFlowFinished:
			status := 0
			if event.Finish.Status != nil {
				status = *event.Finish.Status
			}
			errText := ""
			if event.Finish.Error != nil {
				errText = *event.Finish.Error
			}
			parts = append(parts, fmt.Sprintf("finished(%s %d %q)", event.Finish.ID, status, errText))
		default:
			parts = append(parts, event.Type+"("+event.Message+")")
		}
	}
	return strings.Join(parts, ", ")
}

// finished waits for the flow-finished event of the flow whose start matched.
func (r *recorder) finished(t *testing.T, startMatch func(*ipc.FlowStart) bool) (*ipc.FlowStart, *ipc.FlowFinish) {
	t.Helper()
	started := r.waitFor(t, "flow-started", func(event ipc.Event) bool {
		return event.Type == ipc.EventFlowStarted && startMatch(event.Flow)
	})
	finished := r.waitFor(t, "flow-finished", func(event ipc.Event) bool {
		return event.Type == ipc.EventFlowFinished && event.Finish.ID == started.Flow.ID
	})
	return started.Flow, finished.Finish
}

func (r *recorder) finishedURL(t *testing.T, contains string) (*ipc.FlowStart, *ipc.FlowFinish) {
	t.Helper()
	return r.finished(t, func(flow *ipc.FlowStart) bool { return strings.Contains(flow.URL, contains) })
}

func (r *recorder) hasDiagnostic(contains string) bool {
	for _, event := range r.snapshot() {
		if event.Type == ipc.EventDiagnostic && strings.Contains(event.Message, contains) {
			return true
		}
	}
	return false
}

type harness struct {
	t         *testing.T
	stack     *Stack
	recorder  *recorder
	authority *certstest.Authority
	rules     *rules.Engine
	certs     *certs.Cache
	proxy     *ProxyListener
	roots     *x509.CertPool
}

type harnessOptions struct {
	rules     []ipc.Rule
	bodyLimit int
	decrypt   *bool
	roots     *x509.CertPool
	available func() bool
	// TLS trust options (trust.go): the process attributor, the decrypt
	// scope, the protected hosts and the trusted trees.
	processes    ProcessLookup
	decryptScope string
	protected    []string
	tlsTrust     []ipc.TrustedProcess
}

func newHarness(t *testing.T, options harnessOptions) *harness {
	t.Helper()
	recorder := newRecorder()
	authority := certstest.MustNew()
	engine := rules.New()
	if len(options.rules) > 0 {
		if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: options.rules}); err != nil {
			t.Fatalf("installing rules: %v", err)
		}
	}
	cache := certs.New(authority, certs.Config{})
	decrypt := true
	if options.decrypt != nil {
		decrypt = *options.decrypt
	}
	limit := options.bodyLimit
	if limit == 0 {
		limit = 2 << 20
	}
	roots := options.roots
	if roots == nil {
		roots = x509.NewCertPool()
	}
	stack := New(Config{
		Emitter:     recorder,
		Rules:       engine,
		Certs:       cache,
		Breakpoints: NewBreakpoints(recorder, options.available, 0),
		RootCAs:     roots,
		Processes:   options.processes,
	}, Settings{BodyLimit: limit, Decrypt: decrypt, DecryptScope: options.decryptScope})
	stack.SetProtectedHosts(options.protected)
	stack.SetTLSTrust(options.tlsTrust)
	proxy, err := stack.ListenProxy("127.0.0.1", 0)
	if err != nil {
		t.Fatalf("ListenProxy: %v", err)
	}
	h := &harness{t: t, stack: stack, recorder: recorder, authority: authority, rules: engine, certs: cache, proxy: proxy, roots: roots}
	t.Cleanup(func() {
		_ = proxy.Close()
		stack.Close()
	})
	return h
}

// client is an HTTP client that sends every request through the proxy and
// trusts Roar's authority, the way a configured browser does.
func (h *harness) client(http2 bool) *http.Client {
	proxyURL, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", h.proxy.Port()))
	transport := &http.Transport{
		Proxy:              http.ProxyURL(proxyURL),
		TLSClientConfig:    &tls.Config{RootCAs: h.authority.Pool()},
		ForceAttemptHTTP2:  http2,
		DisableCompression: true,
		DisableKeepAlives:  false,
	}
	if !http2 {
		transport.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	h.t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

type response struct {
	status  int
	headers http.Header
	body    string
	proto   string
}

func (h *harness) do(client *http.Client, method, target string, body string, headers map[string]string) response {
	h.t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	request, err := http.NewRequest(method, target, reader)
	if err != nil {
		h.t.Fatalf("building the request: %v", err)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	resp, err := client.Do(request)
	if err != nil {
		h.t.Fatalf("%s %s: %v", method, target, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		h.t.Fatalf("reading the response: %v", err)
	}
	return response{status: resp.StatusCode, headers: resp.Header, body: string(data), proto: resp.Proto}
}

// rawConnect opens a CONNECT tunnel by hand and returns the connection once
// the proxy answered.
func (h *harness) rawConnect(target string) (net.Conn, *bufio.Reader) {
	h.t.Helper()
	conn, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", h.proxy.Port()))
	if err != nil {
		h.t.Fatalf("dialing the proxy: %v", err)
	}
	h.t.Cleanup(func() { conn.Close() })
	fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
	reader := bufio.NewReader(conn)
	resp, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
	if err != nil {
		h.t.Fatalf("reading the CONNECT answer: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		h.t.Fatalf("CONNECT answered %d", resp.StatusCode)
	}
	return conn, reader
}

func rule(name, stage string, match ipc.RuleMatch, actions ...ipc.RuleAction) ipc.Rule {
	return ipc.Rule{ID: "r_" + strings.ReplaceAll(strings.ToLower(name), " ", "_"), Name: name, Order: 10, Stage: stage, Match: match, Actions: actions}
}

func intp(v int) *int       { return &v }
func strp(v string) *string { return &v }
func boolp(v bool) *bool    { return &v }

// bodyOf decodes a finish event's inline body, or reads it from the store.
func (h *harness) bodyOf(id string, chunk *ipc.BodyChunk, part string) string {
	h.t.Helper()
	if chunk == nil {
		return ""
	}
	if chunk.Stored > 0 {
		var out []byte
		offset := 0
		for {
			data, total, err := h.stack.config.Bodies.Read(id, part, offset, BodyChunkBytes)
			if err != nil {
				h.t.Fatalf("reading the stored body: %v", err)
			}
			out = append(out, data...)
			offset += len(data)
			if offset >= total {
				break
			}
		}
		return string(out)
	}
	if chunk.Encoding == "utf8" {
		return chunk.Data
	}
	data, err := base64.StdEncoding.DecodeString(chunk.Data)
	if err != nil {
		h.t.Fatalf("decoding the inline body: %v", err)
	}
	return string(data)
}

func headerIn(headers []ipc.Header, name, value string) bool {
	for _, header := range headers {
		if strings.EqualFold(header.Name, name) && header.Value == value {
			return true
		}
	}
	return false
}

// tlsUpstream is an HTTPS origin whose certificate the stack's root pool
// trusts, serving HTTP/2 when http2 is set.
func tlsUpstream(t *testing.T, handler http.Handler, http2 bool) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	server := httptest.NewUnstartedServer(handler)
	server.EnableHTTP2 = http2
	server.StartTLS()
	t.Cleanup(server.Close)
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	return server, pool
}

func plainUpstream(t *testing.T, handler http.Handler) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("%s was not reached in time", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}
