package backend

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/certs/certstest"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/rules"
	"roar.app/prowl/internal/tun"
)

// The protocol stack through the real data plane: a client stack behind the
// tunnel, gVisor in the daemon, the relay's peek, and the HTTP stack above it,
// with the upstream dialed before the client's handshake.

type stackFixture struct {
	backend   *Backend
	bridge    *bridgeDevice
	events    *recordingEmitter
	authority *certstest.Authority
	leaves    *certs.Cache
}

func startStackBackend(t *testing.T, params ipc.StartParams, roots *x509.CertPool, ruleSet ...ipc.Rule) *stackFixture {
	t.Helper()
	events := &recordingEmitter{}
	authority := certstest.MustNew()
	engine := rules.New()
	if len(ruleSet) > 0 {
		if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: ruleSet}); err != nil {
			t.Fatal(err)
		}
	}
	leaves := certs.New(authority, certs.Config{})
	bridge := newClientBridge(t)
	config := Config{
		Emitter:    events,
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return bridge, nil },
		Routes:     newFakeRoutes(),
		Logger:     quietLogger(),
		Dialer:     loopbackDialer{inner: &flow.Dialer{Timeout: 5 * time.Second}},
		Flow:       shortFlow(),
		HTTP: HTTPConfig{
			Rules:       engine,
			Certs:       leaves,
			Breakpoints: httpstack.NewBreakpoints(events, nil, 0),
			Bodies:      httpstack.NewBodyStore(0, 0, nil),
			RootCAs:     roots,
		},
	}
	backend := New(config)
	params.Transparent = true
	if params.BodyLimit == 0 {
		params.BodyLimit = 1 << 20
	}
	if _, err := backend.Start(context.Background(), params); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Stop(context.Background()) })
	return &stackFixture{backend: backend, bridge: bridge, events: events, authority: authority, leaves: leaves}
}

func (f *stackFixture) started(t *testing.T, match func(*ipc.FlowStart) bool) *ipc.FlowStart {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		for _, event := range f.events.collected() {
			if event.Type == ipc.EventFlowStarted && match(event.Flow) {
				return event.Flow
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no matching flow started; events: %d", len(f.events.collected()))
	return nil
}

func portOf(t *testing.T, raw string) uint16 {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	address, err := netip.ParseAddrPort(parsed.Host)
	if err != nil {
		t.Fatal(err)
	}
	return address.Port()
}

func TestAnHTTPRequestThroughTheTunnelIsServedByTheStack(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "host=%s rule=%s", r.Host, r.Header.Get("x-rule"))
	}))
	defer upstream.Close()
	port := portOf(t, upstream.URL)
	fixture := startStackBackend(t, ipc.StartParams{}, nil, ipc.Rule{
		ID: "r1", Name: "Tag", Order: 1, Stage: "request", Actions: []ipc.RuleAction{{Type: "set_header", Name: "x-rule", Value: "yes"}},
	})
	conn := dialTCP(t, fixture.bridge, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), port))
	fmt.Fprintf(conn, "GET /through HTTP/1.1\r\nHost: example.test:%d\r\nConnection: close\r\n\r\n", port)
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("reading the response: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	if string(body) != fmt.Sprintf("host=example.test:%d rule=yes", port) {
		t.Fatalf("body = %q", body)
	}
	start := fixture.started(t, func(flow *ipc.FlowStart) bool { return strings.Contains(flow.URL, "/through") })
	if start.Source != ipc.SourceTransparent || start.Protocol != ipc.ProtoHTTP1 || start.Server.Address != "203.0.113.7" {
		t.Fatalf("start = %+v", start)
	}
	finish := fixture.events.waitForFinish(t, start.ID)
	if finish.Status == nil || *finish.Status != 200 || len(finish.Rules) != 1 {
		t.Fatalf("finish = %+v", finish)
	}
	// The connection itself is reported as its exchange, not as a second,
	// connection-level row.
	for _, event := range fixture.events.collected() {
		if event.Type == ipc.EventFlowStarted && event.Flow.Protocol == ipc.ProtoTCP {
			t.Fatalf("a served connection was also reported as a raw relay: %+v", event.Flow)
		}
	}
}

func tlsOrigin(t *testing.T, http2Enabled bool) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s %s", r.Proto, r.Host)
	}))
	server.EnableHTTP2 = http2Enabled
	server.StartTLS()
	t.Cleanup(server.Close)
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	return server, pool
}

func TestTLSThroughTheTunnelIsDecryptedAndSpeaksHTTP2(t *testing.T) {
	upstream, roots := tlsOrigin(t, true)
	port := portOf(t, upstream.URL)
	fixture := startStackBackend(t, ipc.StartParams{Decrypt: true}, roots)
	conn := dialTCP(t, fixture.bridge, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), port))
	client := tls.Client(conn, &tls.Config{ServerName: "example.com", RootCAs: fixture.authority.Pool(), NextProtos: []string{"h2", "http/1.1"}})
	if err := client.Handshake(); err != nil {
		t.Fatalf("the client did not accept Roar's leaf: %v", err)
	}
	if client.ConnectionState().NegotiatedProtocol != "h2" {
		t.Fatalf("negotiated %q", client.ConnectionState().NegotiatedProtocol)
	}
	clientConn, err := (&http2.Transport{}).NewClientConn(client)
	if err != nil {
		t.Fatal(err)
	}
	request, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("https://example.com:%d/secure", port), nil)
	resp, err := clientConn.RoundTrip(request)
	if err != nil {
		t.Fatalf("round trip: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != fmt.Sprintf("HTTP/2.0 example.com:%d", port) {
		t.Fatalf("body = %q", body)
	}
	start := fixture.started(t, func(flow *ipc.FlowStart) bool { return strings.Contains(flow.URL, "/secure") })
	if start.Protocol != ipc.ProtoHTTP2 || start.Inspection != ipc.InspectionDecrypted || start.Scheme != "https" {
		t.Fatalf("start = %+v", start)
	}
	finish := fixture.events.waitForFinish(t, start.ID)
	if finish.TLS == nil || finish.TLS.UpstreamProtocol == nil || *finish.TLS.UpstreamProtocol != ipc.ProtoHTTP2 {
		t.Fatalf("tls = %+v", finish.TLS)
	}
	_ = clientConn.Close()
}

func TestTLSWithDecryptionOffIsAPassthroughFlowNamingTheServer(t *testing.T) {
	upstream, roots := tlsOrigin(t, false)
	port := portOf(t, upstream.URL)
	fixture := startStackBackend(t, ipc.StartParams{Decrypt: false}, nil)
	conn := dialTCP(t, fixture.bridge, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), port))
	// The client trusts the real origin: a blind relay hands it the server's
	// own certificate.
	client := tls.Client(conn, &tls.Config{ServerName: "example.com", RootCAs: roots})
	if err := client.Handshake(); err != nil {
		t.Fatalf("a passthrough handshake failed: %v", err)
	}
	fmt.Fprintf(client, "GET /blind HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(client), nil)
	if err != nil {
		t.Fatalf("reading: %v", err)
	}
	resp.Body.Close()
	start := fixture.started(t, func(flow *ipc.FlowStart) bool { return flow.Protocol == ipc.ProtoTCP })
	if start.Scheme != "https" || start.Host != "example.com" || start.Inspection != ipc.InspectionPassthrough {
		t.Fatalf("start = %+v", start)
	}
	if issued, _ := fixture.leaves.Stats(); issued != 0 {
		t.Fatalf("a leaf was issued with decryption off")
	}
}

func TestDegradedRelaysANewTLSHostBlindAndKeepsCachedOnes(t *testing.T) {
	upstream, roots := tlsOrigin(t, false)
	port := portOf(t, upstream.URL)
	fixture := startStackBackend(t, ipc.StartParams{Decrypt: true}, roots)
	fixture.backend.SetDegraded(true)
	conn := dialTCP(t, fixture.bridge, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), port))
	client := tls.Client(conn, &tls.Config{ServerName: "example.com", RootCAs: roots})
	if err := client.Handshake(); err != nil {
		t.Fatalf("an uncached host was not relayed blind while degraded: %v", err)
	}
	client.Close()
	start := fixture.started(t, func(flow *ipc.FlowStart) bool { return flow.Protocol == ipc.ProtoTCP })
	if start.Inspection != ipc.InspectionPassthrough {
		t.Fatalf("start = %+v", start)
	}
	if fixture.authority.Requests.Load() != 0 {
		t.Fatal("a degraded daemon asked the control plane for a leaf")
	}
}

func TestProxyOnlyModeRunsWithoutATunnel(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "via proxy")
	}))
	defer upstream.Close()
	events := &recordingEmitter{}
	opened := false
	backend := New(Config{
		Emitter: events,
		Logger:  quietLogger(),
		OpenTunnel: func(tun.Config) (netstack.Device, error) {
			opened = true
			return nil, fmt.Errorf("no tunnel in proxy mode")
		},
		Routes: newFakeRoutes(),
		HTTP: HTTPConfig{
			Rules:       rules.New(),
			Breakpoints: httpstack.NewBreakpoints(events, nil, 0),
			Bodies:      httpstack.NewBodyStore(0, 0, nil),
		},
	})
	if _, err := backend.Start(context.Background(), ipc.StartParams{Proxy: &ipc.ProxyParams{Host: "127.0.0.1"}, BodyLimit: 1 << 20}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	snapshot := backend.Snapshot()
	if snapshot.Proxy == nil || snapshot.Proxy.Port == 0 || opened || snapshot.Interface != "" {
		t.Fatalf("snapshot = %+v, tunnel opened = %v", snapshot, opened)
	}
	proxyURL, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d", snapshot.Proxy.Port))
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}, Timeout: 10 * time.Second}
	resp, err := client.Get(upstream.URL + "/p")
	if err != nil {
		t.Fatalf("through the proxy: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "via proxy" {
		t.Fatalf("body = %q", body)
	}
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if _, err := net.DialTimeout("tcp", proxyURL.Host, time.Second); err == nil {
		t.Fatal("the proxy listener outlived Stop")
	}
	if backend.Snapshot().Proxy != nil {
		t.Fatal("a stopped backend still reports a proxy")
	}
}
