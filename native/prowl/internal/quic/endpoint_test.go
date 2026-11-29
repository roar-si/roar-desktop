package quic

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	quicgo "github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/certs/certstest"
	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

/* ───────────── Event recorder ───────────── */

type recorder struct {
	mu     sync.Mutex
	events []ipc.Event
}

func (r *recorder) Emit(event ipc.Event) {
	r.mu.Lock()
	r.events = append(r.events, event)
	r.mu.Unlock()
}

func (r *recorder) snapshot() []ipc.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]ipc.Event(nil), r.events...)
}

func (r *recorder) waitFor(t *testing.T, what string, match func(ipc.Event) bool) ipc.Event {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		for _, event := range r.snapshot() {
			if match(event) {
				return event
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	var seen []string
	for _, event := range r.snapshot() {
		line := event.Type
		if event.Flow != nil {
			line += " " + event.Flow.Protocol + " " + event.Flow.URL
		}
		if event.Finish != nil && event.Finish.Error != nil {
			line += " error=" + *event.Finish.Error
		}
		if event.Message != "" {
			line += " " + event.Message
		}
		seen = append(seen, line)
	}
	t.Fatalf("no %s event; saw:\n%s", what, strings.Join(seen, "\n"))
	return ipc.Event{}
}

func (r *recorder) exchange(t *testing.T, path string) (*ipc.FlowStart, *ipc.FlowFinish) {
	t.Helper()
	start := r.waitFor(t, "start of "+path, func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowStarted && strings.HasSuffix(e.Flow.URL, path)
	})
	finish := r.waitFor(t, "finish of "+path, func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowFinished && e.Finish.ID == start.Flow.ID
	})
	return start.Flow, finish.Finish
}

/* ───────────── Origins ───────────── */

// originCA is the real server's authority — not Roar's — so the test proves
// the upstream verifies against its own roots.
type originCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	pool *x509.CertPool
}

func newOriginCA(t *testing.T) *originCA {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "origin test CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return &originCA{cert: cert, key: key, pool: pool}
}

func (ca *originCA) leaf(t *testing.T, name string) tls.Certificate {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: name},
		DNSNames:     []string{name},
		IPAddresses:  []net.IP{net.IPv4(127, 0, 0, 1)},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// origin is a real server reachable over HTTP/3 (UDP) and HTTPS (TCP), with
// a WebSocket echo on the TCP side.
type origin struct {
	udp      netip.AddrPort
	tcp      netip.AddrPort
	h3       *http3.Server
	packet   net.PacketConn
	listener net.Listener
	mu       sync.Mutex
	seen     []seenRequest
}

type seenRequest struct {
	proto     string
	method    string
	path      string
	earlyData string
	tag       string
}

func (o *origin) record(r *http.Request) {
	o.mu.Lock()
	o.seen = append(o.seen, seenRequest{proto: r.Proto, method: r.Method, path: r.URL.Path, earlyData: r.Header.Get("Early-Data"), tag: r.Header.Get("X-Roar-Test")})
	o.mu.Unlock()
}

func (o *origin) requests() []seenRequest {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]seenRequest(nil), o.seen...)
}

func startOrigin(t *testing.T, ca *originCA, withH3 bool) *origin {
	t.Helper()
	o := &origin{}
	cert := ca.leaf(t, "origin.test")
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		o.record(r)
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		for {
			kind, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			if err := conn.Write(context.Background(), kind, append([]byte("echo:"), data...)); err != nil {
				return
			}
		}
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		o.record(r)
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/plain")
		fmt.Fprintf(w, "%s %s %s body=%s", r.Proto, r.Method, r.URL.Path, body)
	})
	listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h2", "http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	o.listener = listener
	o.tcp = listener.Addr().(*net.TCPAddr).AddrPort()
	server := &http.Server{Handler: mux}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	if withH3 {
		packet, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		o.packet = packet
		o.udp = packet.LocalAddr().(*net.UDPAddr).AddrPort()
		o.h3 = &http3.Server{Handler: mux, TLSConfig: http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{cert}})}
		go func() { _ = o.h3.Serve(packet) }()
		t.Cleanup(func() { _ = o.h3.Close(); _ = packet.Close() })
	}
	return o
}

/* ───────────── The interceptor under test ───────────── */

// interceptor plays the tunnel: one UDP socket stands for the original
// destination, every client 5-tuple that reaches it is a session like the
// netstack's, and each new tuple is classified the way the data plane does —
// a ClientHello is terminated, a tuple the router knows continues its
// connection.
type interceptor struct {
	t         *testing.T
	socket    *net.UDPConn
	dest      netip.AddrPort
	mux       *Mux
	stack     *httpstack.Stack
	recorder  *recorder
	authority *certstest.Authority
	rules     *rules.Engine

	mu     sync.Mutex
	tuples map[netip.AddrPort]*tupleConn
}

func newInterceptor(t *testing.T, o *origin, ca *originCA, ruleSet []ipc.Rule) *interceptor {
	t.Helper()
	socket, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	authority := certstest.MustNew()
	engine := rules.New()
	if len(ruleSet) > 0 {
		if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: ruleSet}); err != nil {
			t.Fatal(err)
		}
	}
	rec := &recorder{}
	cache := certs.New(authority, certs.Config{})
	stack := httpstack.New(httpstack.Config{
		Emitter: rec,
		Rules:   engine,
		Certs:   cache,
		RootCAs: ca.pool,
		// The bypass dialer reaches the real server: the destination the
		// client chose is this interceptor's own socket, standing in for it.
		Dial: func(ctx context.Context, _ netip.AddrPort) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", o.tcp.String())
		},
		DialDatagram: func(ctx context.Context, _ netip.AddrPort) (net.Conn, error) {
			if !o.udp.IsValid() {
				return nil, fmt.Errorf("this origin has no HTTP/3")
			}
			var d net.Dialer
			return d.DialContext(ctx, "udp", o.udp.String())
		},
	}, httpstack.Settings{BodyLimit: 1 << 20, Decrypt: true})
	i := &interceptor{
		t:         t,
		socket:    socket,
		dest:      socket.LocalAddr().(*net.UDPAddr).AddrPort(),
		stack:     stack,
		recorder:  rec,
		authority: authority,
		rules:     engine,
		tuples:    map[netip.AddrPort]*tupleConn{},
	}
	i.mux = NewMux(Config{Stack: stack, Certs: cache, Router: NewRouter(), IdleTimeout: 10 * time.Second})
	go i.read()
	t.Cleanup(func() {
		i.mux.Close()
		stack.Close()
		_ = socket.Close()
	})
	return i
}

func (i *interceptor) read() {
	buf := make([]byte, 65535)
	for {
		n, from, err := i.socket.ReadFromUDPAddrPort(buf)
		if err != nil {
			return
		}
		from = unmap(from)
		data := append([]byte(nil), buf[:n]...)
		i.mu.Lock()
		tuple, ok := i.tuples[from]
		if !ok {
			tuple = &tupleConn{socket: i.socket, peer: from, in: make(chan []byte, 256), done: make(chan struct{})}
			i.tuples[from] = tuple
		}
		i.mu.Unlock()
		if !ok {
			go i.classify(tuple, data)
			continue
		}
		select {
		case tuple.in <- data:
		default:
		}
	}
}

// classify is the data plane's decision for a new tuple, reduced to what the
// QUIC layer owns.
func (i *interceptor) classify(tuple *tupleConn, first []byte) {
	defer func() {
		i.mu.Lock()
		delete(i.tuples, tuple.peer)
		i.mu.Unlock()
	}()
	if route := i.mux.Router().Lookup(first); route != nil && route.Endpoint != nil {
		i.mux.Continue(route.Endpoint, tuple.peer, tuple, [][]byte{first})
		return
	}
	var sniffer Sniffer
	prefix := [][]byte{first}
	hello, err := sniffer.Feed(first)
	for hello == nil && err == nil {
		select {
		case next := <-tuple.in:
			prefix = append(prefix, next)
			hello, err = sniffer.Feed(next)
		case <-time.After(2 * time.Second):
			err = fmt.Errorf("timeout")
		}
	}
	if err != nil {
		i.t.Logf("classify: %v", err)
		return
	}
	_ = i.mux.Terminate(i.dest, tuple.peer, tuple, prefix, hello)
}

// tupleConn is one client 5-tuple as a connected datagram socket.
type tupleConn struct {
	socket *net.UDPConn
	peer   netip.AddrPort
	in     chan []byte
	done   chan struct{}
	once   sync.Once
	due    time.Time
	mu     sync.Mutex
}

func (c *tupleConn) Read(b []byte) (int, error) {
	c.mu.Lock()
	due := c.due
	c.mu.Unlock()
	var timeout <-chan time.Time
	if !due.IsZero() {
		timer := time.NewTimer(time.Until(due))
		defer timer.Stop()
		timeout = timer.C
	}
	select {
	case data := <-c.in:
		return copy(b, data), nil
	case <-c.done:
		return 0, net.ErrClosed
	case <-timeout:
		return 0, &net.OpError{Op: "read", Err: timeoutError{}}
	}
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func (c *tupleConn) Write(b []byte) (int, error) { return c.socket.WriteToUDPAddrPort(b, c.peer) }
func (c *tupleConn) Close() error {
	c.once.Do(func() { close(c.done) })
	return nil
}
func (c *tupleConn) LocalAddr() net.Addr  { return c.socket.LocalAddr() }
func (c *tupleConn) RemoteAddr() net.Addr { return net.UDPAddrFromAddrPort(c.peer) }
func (c *tupleConn) SetDeadline(t time.Time) error {
	return c.SetReadDeadline(t)
}
func (c *tupleConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.due = t
	c.mu.Unlock()
	return nil
}
func (c *tupleConn) SetWriteDeadline(time.Time) error { return nil }

/* ───────────── Clients ───────────── */

// client is an HTTP/3 client that trusts Roar's authority, as managed Chrome
// does with Roar's SPKI pin.
func (i *interceptor) client(t *testing.T, cache tls.ClientSessionCache) (*http3.Transport, *net.UDPConn) {
	t.Helper()
	socket, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	transport := &http3.Transport{
		TLSClientConfig: &tls.Config{RootCAs: i.authority.Pool(), ServerName: "origin.test", ClientSessionCache: cache},
		Dial: func(ctx context.Context, _ string, tlsConf *tls.Config, conf *quicgo.Config) (*quicgo.Conn, error) {
			tr := &quicgo.Transport{Conn: socket}
			return tr.DialEarly(ctx, net.UDPAddrFromAddrPort(i.dest), tlsConf, conf)
		},
	}
	t.Cleanup(func() { _ = transport.Close(); _ = socket.Close() })
	return transport, socket
}

func get(t *testing.T, rt http.RoundTripper, method, path, body string) (*http.Response, string) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	request, _ := http.NewRequest(method, "https://origin.test"+path, reader)
	response, err := rt.RoundTrip(request)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	data, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	return response, string(data)
}

/* ───────────── Tests ───────────── */

func TestHTTP3DownstreamAndUpstream(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, true)
	i := newInterceptor(t, o, ca, []ipc.Rule{{
		ID: "tag", Name: "tag h3", Stage: "request",
		Match:   ipc.RuleMatch{Protocols: []string{"http/3"}},
		Actions: []ipc.RuleAction{{Type: "set_header", Name: "X-Roar-Test", Value: "tagged"}},
	}})
	transport, _ := i.client(t, nil)
	response, body := get(t, transport, http.MethodGet, "/hello", "")
	if response.StatusCode != 200 || response.ProtoMajor != 3 {
		t.Fatalf("status %d proto %s", response.StatusCode, response.Proto)
	}
	if !strings.HasPrefix(body, "HTTP/3.0 GET /hello") {
		t.Fatalf("the origin was not reached over HTTP/3: %q", body)
	}
	start, finish := i.recorder.exchange(t, "/hello")
	if start.Protocol != ipc.ProtoHTTP3 || start.Transport != ipc.TransportQUIC || start.Inspection != ipc.InspectionDecrypted {
		t.Fatalf("start %+v", start)
	}
	if start.QUIC == nil || start.QUIC.Version != "1" || start.QUIC.ALPN != "h3" || start.QUIC.DCID == "" {
		t.Fatalf("QUIC facts %+v", start.QUIC)
	}
	if finish.TLS == nil || finish.TLS.UpstreamProtocol == nil || *finish.TLS.UpstreamProtocol != ipc.ProtoHTTP3 {
		t.Fatalf("upstream protocol %+v", finish.TLS)
	}
	if finish.TLS.ALPN == nil || *finish.TLS.ALPN != "h3" {
		t.Fatalf("downstream ALPN %+v", finish.TLS)
	}
	seen := o.requests()
	if len(seen) != 1 || seen[0].tag != "tagged" {
		t.Fatalf("the h3 rule did not apply: %+v", seen)
	}
	if len(finish.Rules) != 1 || finish.Rules[0] != "tag h3" {
		t.Fatalf("rules %v", finish.Rules)
	}

	// A POST with a body over the same connection.
	_, body = get(t, transport, http.MethodPost, "/submit", "payload")
	if !strings.Contains(body, "body=payload") {
		t.Fatalf("POST body %q", body)
	}
}

func TestHTTP3FallsBackToTCPBeforeSending(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, false) // the origin speaks only TCP
	i := newInterceptor(t, o, ca, nil)
	transport, _ := i.client(t, nil)
	response, body := get(t, transport, http.MethodPost, "/once", "exactly-once")
	if response.StatusCode != 200 || !strings.HasPrefix(body, "HTTP/2.0 POST /once body=exactly-once") {
		t.Fatalf("status %d body %q", response.StatusCode, body)
	}
	_, finish := i.recorder.exchange(t, "/once")
	if finish.TLS == nil || finish.TLS.UpstreamProtocol == nil || *finish.TLS.UpstreamProtocol != ipc.ProtoHTTP2 {
		t.Fatalf("upstream protocol %+v", finish.TLS)
	}
	if n := len(o.requests()); n != 1 {
		t.Fatalf("the request reached the origin %d times", n)
	}
}

// resumed earns a session ticket on a first connection, then dials a second
// one with 0-RTT and returns it before its handshake completes.
func (i *interceptor) resumed(t *testing.T) (*http3.ClientConn, *quicgo.Conn) {
	t.Helper()
	cache := tls.NewLRUClientSessionCache(8)
	first, _ := i.client(t, cache)
	get(t, first, http.MethodGet, "/ticket", "")
	_ = first.Close()
	time.Sleep(100 * time.Millisecond)
	socket, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = socket.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	conn, err := (&quicgo.Transport{Conn: socket}).DialEarly(ctx, net.UDPAddrFromAddrPort(i.dest),
		&tls.Config{RootCAs: i.authority.Pool(), ServerName: "origin.test", NextProtos: []string{"h3"}, ClientSessionCache: cache},
		&quicgo.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.CloseWithError(0, "") })
	return (&http3.Transport{}).NewClientConn(conn), conn
}

// sendEarly writes a request on a new stream at once, without waiting for
// the handshake: on a resumed connection its bytes travel in 0-RTT.
func sendEarly(t *testing.T, client *http3.ClientConn, method, path string) *http.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stream, err := client.OpenRequestStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	request, _ := http.NewRequest(method, "https://origin.test"+path, nil)
	if err := stream.SendRequestHeader(request); err != nil {
		t.Fatal(err)
	}
	_ = stream.Close()
	response, err := stream.ReadResponse()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(response.Body)
	return response
}

func TestHTTP3ZeroRTTRefusesAnEarlyPost(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, true)
	i := newInterceptor(t, o, ca, nil)
	client, conn := i.resumed(t)
	response := sendEarly(t, client, http.MethodPost, "/early-post")
	if !conn.ConnectionState().Used0RTT {
		t.Fatal("the server did not accept 0-RTT")
	}
	start, finish := i.recorder.exchange(t, "/early-post")
	if response.StatusCode != http.StatusTooEarly || finish.Status == nil || *finish.Status != http.StatusTooEarly {
		t.Fatalf("an early POST was answered %d", response.StatusCode)
	}
	if !start.QUIC.ZeroRTT {
		t.Fatalf("the flow does not record 0-RTT: %+v", start.QUIC)
	}
	for _, seen := range o.requests() {
		if seen.path == "/early-post" {
			t.Fatal("the refused early POST reached the origin")
		}
	}

	// The same connection after its handshake: a POST is no longer early.
	<-conn.HandshakeComplete()
	_, body := get(t, client, http.MethodPost, "/late-post", "after")
	if !strings.Contains(body, "POST /late-post body=after") {
		t.Fatalf("a POST after the handshake was not forwarded: %q", body)
	}
}

func TestHTTP3ZeroRTTForwardsAnEarlyGetMarked(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, true)
	i := newInterceptor(t, o, ca, nil)
	client, _ := i.resumed(t)
	response := sendEarly(t, client, http.MethodGet, "/early-get")
	if response.StatusCode != 200 {
		t.Fatalf("status %d", response.StatusCode)
	}
	i.recorder.exchange(t, "/early-get")
	var seen *seenRequest
	for _, request := range o.requests() {
		if request.path == "/early-get" {
			request := request
			seen = &request
		}
	}
	if seen == nil || seen.earlyData != "1" {
		t.Fatalf("an early GET was not forwarded with Early-Data: 1: %+v", seen)
	}
	for _, request := range o.requests() {
		if request.path == "/ticket" && request.earlyData != "" {
			t.Fatal("a request after the handshake carried Early-Data")
		}
	}
}

func TestHTTP3ZeroRTTRuleAcceptsTheRisk(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, true)
	i := newInterceptor(t, o, ca, []ipc.Rule{{
		ID: "early", Name: "allow early writes", Stage: "request",
		Match:   ipc.RuleMatch{URL: "*/early-allowed"},
		Actions: []ipc.RuleAction{{Type: "set_header", Name: "Early-Data", Value: "1"}},
	}})
	client, _ := i.resumed(t)
	response := sendEarly(t, client, http.MethodPost, "/early-allowed")
	if response.StatusCode != 200 {
		t.Fatalf("a rule-allowed early POST was answered %d", response.StatusCode)
	}
	found := false
	for _, request := range o.requests() {
		if request.path == "/early-allowed" && request.earlyData == "1" {
			found = true
		}
	}
	if !found {
		t.Fatal("the rule-allowed early POST did not reach the origin marked as early data")
	}
}

func TestHTTP3ClientMigrationKeepsTheFlowAndCountsIt(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, true)
	i := newInterceptor(t, o, ca, nil)
	socket, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	tr := &quicgo.Transport{Conn: socket}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := tr.Dial(ctx, net.UDPAddrFromAddrPort(i.dest), &tls.Config{RootCAs: i.authority.Pool(), ServerName: "origin.test", NextProtos: []string{"h3"}}, &quicgo.Config{})
	if err != nil {
		t.Fatal(err)
	}
	client := (&http3.Transport{}).NewClientConn(conn)
	get(t, client, http.MethodGet, "/before", "")
	firstStart, _ := i.recorder.exchange(t, "/before")

	// Migrate to a new local socket: quic-go probes the path and switches.
	moved, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer moved.Close()
	path, err := conn.AddPath(&quicgo.Transport{Conn: moved})
	if err != nil {
		t.Fatal(err)
	}
	if err := path.Probe(ctx); err != nil {
		t.Fatalf("probing the new path: %v", err)
	}
	if err := path.Switch(); err != nil {
		t.Fatal(err)
	}
	// `Switch` asks the client to move, but the server only learns of the move
	// from the first packet it receives on the new path. On a loaded runner the
	// request that follows `Switch` can still leave on the old path, so fresh
	// paths are requested until an exchange reports the move, bounded by a
	// deadline. This asserts the behaviour rather than one packet schedule.
	var migrated *ipc.QUICInfo
	var endpoint ipc.Endpoint
	deadline := time.Now().Add(10 * time.Second)
	for attempt := 0; migrated == nil; attempt++ {
		if time.Now().After(deadline) {
			t.Fatalf("the client did not migrate after %d requests", attempt)
		}
		requestPath := fmt.Sprintf("/after/%d", attempt)
		_, body := get(t, client, http.MethodGet, requestPath, "")
		if !strings.Contains(body, requestPath) {
			t.Fatalf("after migration %s: %q", requestPath, body)
		}
		// quic-go may hand the request on before it switches the connection to
		// the new path, so the move shows on the start or, at the latest, on
		// the finish.
		start, finish := i.recorder.exchange(t, requestPath)
		switch {
		case start.QUIC != nil && start.QUIC.Migrated:
			migrated, endpoint = start.QUIC, start.Client
		case finish.QUIC != nil && finish.QUIC.Migrated && finish.Client != nil:
			migrated, endpoint = finish.QUIC, *finish.Client
		}
		if migrated == nil {
			time.Sleep(25 * time.Millisecond)
		}
	}
	if migrated.MigrationCount < 1 {
		t.Fatalf("the migration count is %d", migrated.MigrationCount)
	}
	if firstStart.QUIC == nil || migrated.ConnectionID != firstStart.QUIC.ConnectionID {
		t.Fatal("the migrated exchange does not name the same connection")
	}
	movedPort := moved.LocalAddr().(*net.UDPAddr).Port
	if endpoint.Port != movedPort || firstStart.Client.Port == movedPort {
		t.Fatalf("client endpoints before %d after %d (moved socket %d)", firstStart.Client.Port, endpoint.Port, movedPort)
	}
}

func TestHTTP3WebSocketOverExtendedConnect(t *testing.T) {
	ca := newOriginCA(t)
	o := startOrigin(t, ca, true)
	i := newInterceptor(t, o, ca, nil)
	socket, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := (&quicgo.Transport{Conn: socket}).Dial(ctx, net.UDPAddrFromAddrPort(i.dest), &tls.Config{RootCAs: i.authority.Pool(), ServerName: "origin.test", NextProtos: []string{"h3"}}, &quicgo.Config{})
	if err != nil {
		t.Fatal(err)
	}
	client := (&http3.Transport{}).NewClientConn(conn)
	select {
	case <-client.ReceivedSettings():
	case <-ctx.Done():
		t.Fatal("no SETTINGS")
	}
	if !client.Settings().EnableExtendedConnect {
		t.Fatal("Roar's HTTP/3 server does not offer extended CONNECT")
	}
	stream, err := client.OpenRequestStream(ctx)
	if err != nil {
		t.Fatal(err)
	}
	request, _ := http.NewRequest(http.MethodConnect, "https://origin.test/ws", nil)
	request.Proto = "websocket"
	request.Header.Set("Sec-WebSocket-Version", "13")
	if err := stream.SendRequestHeader(request); err != nil {
		t.Fatal(err)
	}
	response, err := stream.ReadResponse()
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != 200 {
		t.Fatalf("extended CONNECT answered %d", response.StatusCode)
	}
	// One masked text frame "ping" (RFC 6455 §5.2), carried in DATA frames.
	mask := []byte{1, 2, 3, 4}
	payload := []byte("ping")
	frame := []byte{0x81, 0x80 | byte(len(payload))}
	frame = append(frame, mask...)
	for j, b := range payload {
		frame = append(frame, b^mask[j%4])
	}
	if _, err := stream.Write(frame); err != nil {
		t.Fatal(err)
	}
	reply := make([]byte, 64)
	_ = stream.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := stream.Read(reply)
	if err != nil {
		t.Fatal(err)
	}
	if n < 2 || string(reply[2:n]) != "echo:ping" {
		t.Fatalf("reply %q", reply[:n])
	}
	stream.CancelRead(0x10c)
	_ = stream.Close()
	start, finish := i.recorder.exchange(t, "/ws")
	if start.Protocol != ipc.ProtoHTTP3 || start.Method != http.MethodConnect {
		t.Fatalf("start %+v", start)
	}
	if !finish.WebSocket {
		t.Fatal("not recorded as a WebSocket")
	}
	var up, down bool
	for _, message := range finish.Messages {
		if message.Direction == ipc.DirectionUp && message.Text == "ping" {
			up = true
		}
		if message.Direction == ipc.DirectionDown && message.Text == "echo:ping" {
			down = true
		}
	}
	if !up || !down {
		t.Fatalf("the frame tap missed messages: %+v", finish.Messages)
	}
}

func TestRouterTracesShortHeadersToTheirConnection(t *testing.T) {
	router := NewRouter()
	blind := NewBlindConn(router, &Hello{Version: Version1, DCID: []byte{9, 9, 9, 9, 9, 9, 9, 9}}, netip.MustParseAddrPort("10.0.0.2:5000"), netip.MustParseAddrPort("203.0.113.1:443"))
	// A server Initial choosing the 8-byte ID 0xa1..a8.
	serverInitial := []byte{0xc0, 0, 0, 0, 1, 4, 1, 2, 3, 4, 8, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0, 1, 0}
	blind.ObserveServer(serverInitial)
	short := []byte{0x40, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xff}
	route := router.Lookup(short)
	if route == nil || route.Blind != blind {
		t.Fatal("a short header carrying the server's ID was not traced")
	}
	var migrated netip.AddrPort
	blind.OnMigrate = func(client netip.AddrPort, info *ipc.QUICInfo) {
		migrated = client
		if !info.Migrated || info.MigrationCount != 1 {
			t.Errorf("info %+v", info)
		}
	}
	blind.Join(netip.MustParseAddrPort("10.0.0.2:6000"))
	if migrated.Port() != 6000 {
		t.Fatalf("migration not reported: %v", migrated)
	}
	var totals BlindTotals
	blind.OnEnd = func(t BlindTotals) { totals = t }
	blind.Leave(BlindTotals{Sent: 10})
	if totals.Sent != 0 {
		t.Fatal("the connection ended while a tuple remained")
	}
	blind.Leave(BlindTotals{Sent: 5, Received: 7})
	if totals.Sent != 15 || totals.Received != 7 {
		t.Fatalf("totals %+v", totals)
	}
	if router.Lookup(short) != nil {
		t.Fatal("the ended connection's IDs are still routed")
	}
}

func TestCorrelationNeverGuessesBetweenTwoConnections(t *testing.T) {
	router := NewRouter()
	server := netip.MustParseAddrPort("203.0.113.1:443")
	serverInitial := func(id byte) []byte {
		return []byte{0xc0, 0, 0, 0, 1, 4, 1, 2, 3, 4, 8, id, id, id, id, id, id, id, id, 0, 1, 0}
	}
	first := NewBlindConn(router, &Hello{Version: Version1}, netip.MustParseAddrPort("10.0.0.2:5000"), server)
	first.ObserveServer(serverInitial(0xa1))
	short := append([]byte{0x40}, make([]byte, 40)...)
	if router.Correlate(netip.MustParseAddrPort("10.0.0.2:6000"), server, short) != first {
		t.Fatal("the only live connection was not correlated")
	}
	if router.Correlate(netip.MustParseAddrPort("10.0.0.3:6000"), server, short) != nil {
		t.Fatal("another client address was correlated")
	}
	if router.Correlate(netip.MustParseAddrPort("10.0.0.2:6000"), netip.MustParseAddrPort("203.0.113.2:443"), short) != nil {
		t.Fatal("another server was correlated")
	}
	second := NewBlindConn(router, &Hello{Version: Version1}, netip.MustParseAddrPort("10.0.0.2:5001"), server)
	second.ObserveServer(serverInitial(0xb1))
	if router.Correlate(netip.MustParseAddrPort("10.0.0.2:6000"), server, short) != nil {
		t.Fatal("an ambiguous tuple was guessed")
	}
	second.Leave(BlindTotals{})
	if router.Correlate(netip.MustParseAddrPort("10.0.0.2:6000"), server, short) != first {
		t.Fatal("the ended connection still made the tuple ambiguous")
	}
}

func TestOnlyCertificateAlertsCountAsRefusals(t *testing.T) {
	refusal := func(alert uint64) error {
		return &quicgo.TransportError{ErrorCode: quicgo.TransportErrorCode(0x100 + alert), Remote: true}
	}
	for _, alert := range []uint64{42, 46, 48, 116, 121} {
		if !CertificateRefusal(refusal(alert)) {
			t.Errorf("alert %d is a certificate refusal", alert)
		}
	}
	if CertificateRefusal(refusal(40)) {
		t.Error("a handshake failure alert is not about the certificate")
	}
	if CertificateRefusal(&quicgo.TransportError{ErrorCode: quicgo.InternalError, Remote: true}) {
		t.Error("an internal error (a rejected 0-RTT attempt) is not a certificate refusal")
	}
	if CertificateRefusal(context.Canceled) {
		t.Error("a cancelled handshake is not a certificate refusal")
	}
}
