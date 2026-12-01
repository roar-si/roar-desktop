package backend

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
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	quicgo "github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"golang.org/x/net/dns/dnsmessage"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/certs/certstest"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/rules"
	"roar.app/prowl/internal/tun"
)

// Phase 3 through the real data plane: a client stack behind the tunnel,
// gVisor in the daemon, and the UDP path's classification above it.

// mappingDialer reaches the test's real servers: a destination behind the
// tunnel maps to a loopback address by port, so a server on a random port
// can stand in for 203.0.113.7:443 or :53.
type mappingDialer struct {
	mu   sync.Mutex
	tcp  map[uint16]netip.AddrPort
	udp  map[uint16]netip.AddrPort
	base flow.Dialer
}

func newMappingDialer() *mappingDialer {
	return &mappingDialer{tcp: map[uint16]netip.AddrPort{}, udp: map[uint16]netip.AddrPort{}, base: flow.Dialer{Timeout: 5 * time.Second}}
}

func (d *mappingDialer) mapTCP(port uint16, to netip.AddrPort) {
	d.mu.Lock()
	d.tcp[port] = to
	d.mu.Unlock()
}
func (d *mappingDialer) mapUDP(port uint16, to netip.AddrPort) {
	d.mu.Lock()
	d.udp[port] = to
	d.mu.Unlock()
}

func (d *mappingDialer) Dial(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	d.mu.Lock()
	to, ok := d.tcp[destination.Port()]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("no TCP mapping for %s", destination)
	}
	return d.base.Dial(ctx, to)
}

func (d *mappingDialer) DialDatagram(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	d.mu.Lock()
	to, ok := d.udp[destination.Port()]
	d.mu.Unlock()
	if !ok {
		return nil, fmt.Errorf("no UDP mapping for %s", destination)
	}
	return d.base.DialDatagram(ctx, to)
}

// selfAttributor attributes every flow to this test process, which is what
// the QUIC trust check walks from.
type selfAttributor struct{}

func (selfAttributor) Run(ctx context.Context) { <-ctx.Done() }
func (selfAttributor) Lookup(context.Context, string, netip.AddrPort) ipc.ProcessInfo {
	path, _ := os.Executable()
	return ipc.ProcessInfo{PID: os.Getpid(), Name: "test", Path: path, Source: "test", Status: ipc.StatusResolved}
}

type phase3Fixture struct {
	backend   *Backend
	bridge    *bridgeDevice
	events    *recordingEmitter
	authority *certstest.Authority
	dialer    *mappingDialer
}

func startPhase3Backend(t *testing.T, params ipc.StartParams, roots *x509.CertPool, ruleSet ...ipc.Rule) *phase3Fixture {
	t.Helper()
	events := &recordingEmitter{}
	authority := certstest.MustNew()
	engine := rules.New()
	if len(ruleSet) > 0 {
		if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: ruleSet}); err != nil {
			t.Fatal(err)
		}
	}
	bridge := newClientBridge(t)
	dialer := newMappingDialer()
	flowConfig := shortFlow()
	flowConfig.UDPIdleTimeout = 3 * time.Second
	backend := New(Config{
		Emitter:    events,
		OpenTunnel: func(tun.Config) (netstack.Device, error) { return bridge, nil },
		Routes:     newFakeRoutes(),
		Logger:     quietLogger(),
		Dialer:     dialer,
		Flow:       flowConfig,
		Processes:  selfAttributor{},
		HTTP: HTTPConfig{
			Rules:       engine,
			Certs:       certs.New(authority, certs.Config{}),
			Breakpoints: httpstack.NewBreakpoints(events, nil, 0),
			Bodies:      httpstack.NewBodyStore(0, 0, nil),
			RootCAs:     roots,
		},
	})
	params.Transparent = true
	params.BodyLimit = 1 << 20
	if _, err := backend.Start(context.Background(), params); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Stop(context.Background()) })
	return &phase3Fixture{backend: backend, bridge: bridge, events: events, authority: authority, dialer: dialer}
}

func (f *phase3Fixture) waitFor(t *testing.T, what string, match func(ipc.Event) bool) ipc.Event {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		for _, event := range f.events.collected() {
			if match(event) {
				return event
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	var seen []string
	for _, event := range f.events.collected() {
		line := event.Type
		if event.Flow != nil {
			line += fmt.Sprintf(" %s/%s %s %s", event.Flow.Protocol, event.Flow.Transport, event.Flow.Inspection, event.Flow.URL)
		}
		if event.Finish != nil && event.Finish.Error != nil {
			line += " error=" + *event.Finish.Error
		}
		if event.Message != "" {
			line += " " + event.Message
		}
		seen = append(seen, line)
	}
	t.Fatalf("no %s; saw:\n%s", what, strings.Join(seen, "\n"))
	return ipc.Event{}
}

func (f *phase3Fixture) flow(t *testing.T, what string, match func(*ipc.FlowStart) bool) (*ipc.FlowStart, *ipc.FlowFinish) {
	t.Helper()
	start := f.waitFor(t, "start of "+what, func(e ipc.Event) bool { return e.Type == ipc.EventFlowStarted && match(e.Flow) })
	finish := f.waitFor(t, "finish of "+what, func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowFinished && e.Finish.ID == start.Flow.ID
	})
	return start.Flow, finish.Finish
}

var behindTunnel = netip.MustParseAddr("203.0.113.7")

/* ───────────── DNS ───────────── */

func dnsResolver(t *testing.T) netip.AddrPort {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		buf := make([]byte, 65535)
		for {
			n, from, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			var m dnsmessage.Message
			if m.Unpack(buf[:n]) != nil {
				continue
			}
			out := dnsmessage.Message{Header: dnsmessage.Header{ID: m.Header.ID, Response: true}, Questions: m.Questions,
				Answers: []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: m.Questions[0].Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 30},
					Body: &dnsmessage.AResource{A: [4]byte{198, 51, 100, 77}}}}}
			packed, _ := out.Pack()
			_, _ = conn.WriteToUDP(packed, from)
		}
	}()
	return conn.LocalAddr().(*net.UDPAddr).AddrPort()
}

func TestDNSIsInterceptedAnsweredAndRuled(t *testing.T) {
	body := "192.0.2.99"
	f := startPhase3Backend(t, ipc.StartParams{DNS: true}, nil, ipc.Rule{
		ID: "m", Name: "lab", Stage: "request",
		Match:   ipc.RuleMatch{Hosts: []string{"lab.test"}, Protocols: []string{"dns"}},
		Actions: []ipc.RuleAction{{Type: "mock", Body: &body}},
	})
	f.dialer.mapUDP(53, dnsResolver(t))
	ask := func(name string) dnsmessage.Message {
		conn := dialUDP(t, f.bridge, netip.AddrPortFrom(behindTunnel, 53))
		q := dnsmessage.Message{Header: dnsmessage.Header{ID: 4242, RecursionDesired: true},
			Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name + "."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}}}
		packed, _ := q.Pack()
		if _, err := conn.Write(packed); err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		buf := make([]byte, 65535)
		n, err := conn.Read(buf)
		if err != nil {
			t.Fatalf("no answer for %s: %v", name, err)
		}
		var answer dnsmessage.Message
		if err := answer.Unpack(buf[:n]); err != nil {
			t.Fatal(err)
		}
		return answer
	}
	answer := ask("www.example.test")
	if len(answer.Answers) != 1 || answer.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{198, 51, 100, 77} {
		t.Fatalf("forwarded answer %+v", answer.Answers)
	}
	start, finish := f.flow(t, "the DNS flow", func(s *ipc.FlowStart) bool { return s.Protocol == ipc.ProtoDNS && s.Host == "www.example.test" })
	if start.Transport != ipc.TransportUDP || finish.DNS == nil || finish.DNS.Answers[0] != "A 198.51.100.77" {
		t.Fatalf("start %+v dns %+v", start, finish.DNS)
	}
	mocked := ask("lab.test")
	if mocked.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{192, 0, 2, 99} {
		t.Fatalf("mocked answer %+v", mocked.Answers)
	}
	// Each DNS query is its own flow; no UDP relay flow is reported for it.
	for _, event := range f.events.collected() {
		if event.Type == ipc.EventFlowStarted && event.Flow.Protocol == ipc.ProtoUDP && event.Flow.Port == 53 {
			t.Fatal("a DNS tuple was also reported as a UDP relay")
		}
	}
}

/* ───────────── UDP ───────────── */

func TestUDPRulesBlockRedirectAndRecordDTLS(t *testing.T) {
	echoAddr, _ := udpEcho(t)
	otherAddr, other := udpEcho(t)
	f := startPhase3Backend(t, ipc.StartParams{}, nil,
		ipc.Rule{ID: "b", Name: "no 9999", Order: 1, Stage: "request", Match: ipc.RuleMatch{URL: "udp://*:9999/", Protocols: []string{"udp"}}, Actions: []ipc.RuleAction{{Type: "block"}}},
		ipc.Rule{ID: "r", Name: "move 7000", Order: 2, Stage: "request", Match: ipc.RuleMatch{URL: "udp://*:7000/", Protocols: []string{"udp"}}, Actions: []ipc.RuleAction{{Type: "redirect", To: "203.0.113.7:7001"}}},
	)
	f.dialer.mapUDP(6000, echoAddr)
	f.dialer.mapUDP(7001, otherAddr)
	f.dialer.mapUDP(9999, echoAddr)

	// Blocked: nothing is relayed, and the flow says why.
	blocked := dialUDP(t, f.bridge, netip.AddrPortFrom(behindTunnel, 9999))
	_, _ = blocked.Write([]byte("hello"))
	_, finish := f.flow(t, "the blocked flow", func(s *ipc.FlowStart) bool { return s.Port == 9999 })
	if finish.Error == nil || len(finish.Rules) != 1 || finish.Rules[0] != "no 9999" {
		t.Fatalf("blocked finish %+v", finish)
	}

	// Redirected: the datagram reaches the other server.
	moved := dialUDP(t, f.bridge, netip.AddrPortFrom(behindTunnel, 7000))
	_, _ = moved.Write([]byte("moved"))
	_ = moved.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 64)
	if n, err := moved.Read(buf); err != nil || string(buf[:n]) != "moved" {
		t.Fatalf("redirected reply %q %v", buf[:n], err)
	}
	other.lastSender(t)

	// DTLS: relayed blind, recorded as such, with datagram counts.
	dtls := dialUDP(t, f.bridge, netip.AddrPortFrom(behindTunnel, 6000))
	record := append([]byte{22, 0xfe, 0xfd}, make([]byte, 30)...)
	_, _ = dtls.Write(record)
	_ = dtls.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := dtls.Read(buf); err != nil {
		t.Fatalf("the DTLS echo did not come back: %v", err)
	}
	_, finish = f.flow(t, "the DTLS flow", func(s *ipc.FlowStart) bool { return s.Port == 6000 })
	if finish.Datagrams == nil || !finish.Datagrams.DTLS || finish.Datagrams.Sent != 1 || finish.Datagrams.Received != 1 {
		t.Fatalf("datagrams %+v", finish.Datagrams)
	}
	_, finish = f.flow(t, "the redirected flow", func(s *ipc.FlowStart) bool { return s.Port == 7000 })
	if finish.Server == nil || finish.Server.Port != 7001 {
		t.Fatalf("the redirect target is not recorded: %+v", finish.Server)
	}
}

/* ───────────── QUIC ───────────── */

type h3Origin struct {
	udp, tcp netip.AddrPort
	roots    *x509.CertPool
}

// startH3Origin serves "origin.test" over HTTP/3 and HTTPS with its own
// authority.
func startH3Origin(t *testing.T) *h3Origin {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTemplate := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "origin CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	caDER, _ := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &caKey.PublicKey, caKey)
	ca, _ := x509.ParseCertificate(caDER)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leafTemplate := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "origin.test"}, DNSNames: []string{"origin.test"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	leafDER, _ := x509.CreateCertificate(rand.Reader, leafTemplate, ca, &key.PublicKey, caKey)
	cert := tls.Certificate{Certificate: [][]byte{leafDER}, PrivateKey: key}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "%s %s", r.Proto, r.URL.Path)
	})
	packet, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http3.Server{Handler: handler, TLSConfig: http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{cert}})}
	go func() { _ = server.Serve(packet) }()
	listener, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h2", "http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	tcpServer := &http.Server{Handler: handler}
	go func() { _ = tcpServer.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close(); _ = packet.Close(); _ = tcpServer.Close() })
	return &h3Origin{udp: packet.LocalAddr().(*net.UDPAddr).AddrPort(), tcp: listener.Addr().(*net.TCPAddr).AddrPort(), roots: roots}
}

// quicClient dials origin.test at 203.0.113.7:443 from the client stack.
func quicClient(t *testing.T, f *phase3Fixture, roots *x509.CertPool) (*http3.ClientConn, *quicgo.Conn, *quicgo.Transport) {
	t.Helper()
	socket, err := f.bridge.net.ListenUDPAddrPort(netip.AddrPortFrom(clientV4, 0))
	if err != nil {
		t.Fatal(err)
	}
	transport := &quicgo.Transport{Conn: socket}
	t.Cleanup(func() { _ = transport.Close(); _ = socket.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := transport.Dial(ctx, net.UDPAddrFromAddrPort(netip.AddrPortFrom(behindTunnel, 443)),
		&tls.Config{ServerName: "origin.test", RootCAs: roots, NextProtos: []string{"h3"}}, &quicgo.Config{})
	if err != nil {
		t.Fatalf("the QUIC handshake through the tunnel failed: %v", err)
	}
	t.Cleanup(func() { _ = conn.CloseWithError(0, "") })
	return (&http3.Transport{}).NewClientConn(conn), conn, transport
}

func h3Get(t *testing.T, client *http3.ClientConn, path string) string {
	t.Helper()
	request, _ := http.NewRequest(http.MethodGet, "https://origin.test"+path, nil)
	response, err := client.RoundTrip(request)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	body, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	return string(body)
}

func TestTrustedQUICIsTerminatedAsHTTP3(t *testing.T) {
	origin := startH3Origin(t)
	executable, _ := os.Executable()
	f := startPhase3Backend(t, ipc.StartParams{QUIC: true, Decrypt: true, QUICTrust: []ipc.TrustedProcess{{PID: os.Getpid(), Path: executable}}}, origin.roots)
	f.dialer.mapUDP(443, origin.udp)
	f.dialer.mapTCP(443, origin.tcp)
	// The client trusts Roar's authority, as managed Chrome does with the pin.
	client, _, _ := quicClient(t, f, f.authority.Pool())
	if body := h3Get(t, client, "/through"); body != "HTTP/3.0 /through" {
		t.Fatalf("body %q", body)
	}
	start, finish := f.flow(t, "the exchange", func(s *ipc.FlowStart) bool { return strings.HasSuffix(s.URL, "/through") })
	if start.Protocol != ipc.ProtoHTTP3 || start.Transport != ipc.TransportQUIC || start.Inspection != ipc.InspectionDecrypted {
		t.Fatalf("start %+v", start)
	}
	if start.QUIC == nil || start.QUIC.DCID == "" || start.QUIC.ALPN != "h3" {
		t.Fatalf("QUIC facts %+v", start.QUIC)
	}
	if finish.TLS == nil || finish.TLS.UpstreamProtocol == nil || *finish.TLS.UpstreamProtocol != ipc.ProtoHTTP3 {
		t.Fatalf("upstream %+v", finish.TLS)
	}
	// The exchange is attributed by the client's UDP socket.
	f.waitFor(t, "the exchange's process", func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowUpdated && e.ID == start.ID && e.Process != nil && e.Process.PID == os.Getpid()
	})
}

func TestUntrustedQUICIsRelayedBlindWithItsMetadata(t *testing.T) {
	origin := startH3Origin(t)
	f := startPhase3Backend(t, ipc.StartParams{QUIC: true, Decrypt: true}, origin.roots) // no trusted process
	f.dialer.mapUDP(443, origin.udp)
	// The client trusts only the real origin: an unmanaged browser. Its
	// handshake must reach the origin untouched and succeed.
	client, conn, _ := quicClient(t, f, origin.roots)
	if body := h3Get(t, client, "/blind"); body != "HTTP/3.0 /blind" {
		t.Fatalf("body %q", body)
	}
	if subject := conn.ConnectionState().TLS.PeerCertificates[0].Subject.CommonName; subject != "origin.test" {
		t.Fatalf("the client saw %q's certificate, not the origin's", subject)
	}
	start := f.waitFor(t, "the metadata-only flow", func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowStarted && e.Flow.Transport == ipc.TransportQUIC && e.Flow.Inspection == ipc.InspectionMetadataOnly
	}).Flow
	if start.Protocol != ipc.ProtoHTTP3 || start.Host != "origin.test" || start.QUIC == nil || start.QUIC.Version != "1" || start.QUIC.DCID == "" {
		t.Fatalf("start %+v quic %+v", start, start.QUIC)
	}
	if start.Process == nil || start.Process.PID != os.Getpid() {
		t.Fatalf("the blind flow is not attributed: %+v", start.Process)
	}
	_ = conn.CloseWithError(0, "")
	finish := f.waitFor(t, "the metadata-only finish", func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowFinished && e.Finish.ID == start.ID
	}).Finish
	if finish.RequestBytes == 0 || finish.ResponseBytes == 0 || finish.Datagrams == nil || finish.Datagrams.Sent == 0 {
		t.Fatalf("the blind flow's counts are missing: %+v %+v", finish, finish.Datagrams)
	}
}

func TestBlindQUICMigrationIsCorrelated(t *testing.T) {
	origin := startH3Origin(t)
	f := startPhase3Backend(t, ipc.StartParams{QUIC: true, Decrypt: true}, origin.roots)
	f.dialer.mapUDP(443, origin.udp)
	client, conn, _ := quicClient(t, f, origin.roots)
	h3Get(t, client, "/before")
	start := f.waitFor(t, "the metadata-only flow", func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowStarted && e.Flow.Inspection == ipc.InspectionMetadataOnly
	}).Flow

	moved, err := f.bridge.net.ListenUDPAddrPort(netip.AddrPortFrom(clientV4, 0))
	if err != nil {
		t.Fatal(err)
	}
	defer moved.Close()
	path, err := conn.AddPath(&quicgo.Transport{Conn: moved})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := path.Probe(ctx); err != nil {
		t.Fatalf("probing the new path through the tunnel: %v", err)
	}
	if err := path.Switch(); err != nil {
		t.Fatal(err)
	}
	if body := h3Get(t, client, "/after"); body != "HTTP/3.0 /after" {
		t.Fatalf("after migration %q", body)
	}
	update := f.waitFor(t, "the migration update", func(e ipc.Event) bool {
		return e.Type == ipc.EventFlowUpdated && e.ID == start.ID && e.QUIC != nil && e.QUIC.Migrated
	})
	if update.Client == nil || update.Client.Port == start.Client.Port || update.QUIC.MigrationCount != 1 {
		t.Fatalf("update %+v client %+v", update.QUIC, update.Client)
	}
	// The migrated tuple is the same connection, not a second flow.
	count := 0
	for _, event := range f.events.collected() {
		if event.Type == ipc.EventFlowStarted && event.Flow.Transport == ipc.TransportQUIC {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("%d QUIC flows were reported for one connection", count)
	}
}
