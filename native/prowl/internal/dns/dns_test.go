package dns

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

type recorder struct {
	mu     sync.Mutex
	events []ipc.Event
}

func (r *recorder) Emit(e ipc.Event) { r.mu.Lock(); r.events = append(r.events, e); r.mu.Unlock() }

func (r *recorder) finished(t *testing.T, qname string) (*ipc.FlowStart, *ipc.FlowFinish) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		var start *ipc.FlowStart
		for _, e := range r.events {
			if e.Type == ipc.EventFlowStarted && e.Flow.Host == qname {
				start = e.Flow
			}
			if start != nil && e.Type == ipc.EventFlowFinished && e.Finish.ID == start.ID {
				r.mu.Unlock()
				return start, e.Finish
			}
		}
		r.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no finished flow for %s", qname)
	return nil, nil
}

// resolver is a real DNS server over UDP and TCP that answers A, AAAA and
// HTTPS questions for any name.
type resolver struct {
	udp     *net.UDPConn
	tcp     net.Listener
	queries atomic.Int64
}

func answerFor(query []byte) []byte {
	var m dnsmessage.Message
	if m.Unpack(query) != nil {
		return nil
	}
	q := m.Questions[0]
	out := dnsmessage.Message{Header: dnsmessage.Header{ID: m.Header.ID, Response: true, RecursionAvailable: true}, Questions: m.Questions}
	header := dnsmessage.ResourceHeader{Name: q.Name, Class: dnsmessage.ClassINET, TTL: 300}
	switch q.Type {
	case dnsmessage.TypeA:
		header.Type = dnsmessage.TypeA
		out.Answers = append(out.Answers, dnsmessage.Resource{Header: header, Body: &dnsmessage.AResource{A: [4]byte{198, 51, 100, 20}}})
	case dnsmessage.TypeHTTPS:
		header.Type = dnsmessage.TypeHTTPS
		https := &dnsmessage.HTTPSResource{SVCBResource: dnsmessage.SVCBResource{Priority: 1, Target: dnsmessage.MustNewName(".")}}
		https.SetParam(dnsmessage.SVCParamALPN, []byte{2, 'h', '3', 2, 'h', '2'})
		https.SetParam(dnsmessage.SVCParamECH, []byte{0, 4, 1, 2, 3, 4})
		out.Answers = append(out.Answers, dnsmessage.Resource{Header: header, Body: https})
	}
	packed, _ := out.Pack()
	return packed
}

func startResolver(t *testing.T) *resolver {
	t.Helper()
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	tcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	r := &resolver{udp: udp, tcp: tcp}
	go func() {
		buf := make([]byte, 65535)
		for {
			n, from, err := udp.ReadFromUDP(buf)
			if err != nil {
				return
			}
			r.queries.Add(1)
			if answer := answerFor(buf[:n]); answer != nil {
				_, _ = udp.WriteToUDP(answer, from)
			}
		}
	}()
	go func() {
		for {
			conn, err := tcp.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				var length [2]byte
				if _, err := io.ReadFull(conn, length[:]); err != nil {
					return
				}
				query := make([]byte, binary.BigEndian.Uint16(length[:]))
				if _, err := io.ReadFull(conn, query); err != nil {
					return
				}
				r.queries.Add(1)
				answer := answerFor(query)
				_, _ = conn.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(answer))), answer...))
			}()
		}
	}()
	t.Cleanup(func() { _ = udp.Close(); _ = tcp.Close() })
	return r
}

func (r *resolver) udpAddr() netip.AddrPort { return r.udp.LocalAddr().(*net.UDPAddr).AddrPort() }
func (r *resolver) tcpAddr() netip.AddrPort { return r.tcp.Addr().(*net.TCPAddr).AddrPort() }

func query(t *testing.T, name string, qtype dnsmessage.Type) []byte {
	t.Helper()
	m := dnsmessage.Message{Header: dnsmessage.Header{ID: uint16(time.Now().UnixNano()), RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name + "."), Type: qtype, Class: dnsmessage.ClassINET}}}
	packed, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return packed
}

// ask sends one query through ServeUDP over a real pair of UDP sockets, as
// the tunnel's session would deliver it, and returns the answer.
func ask(t *testing.T, server *Server, destination netip.AddrPort, q []byte) dnsmessage.Message {
	t.Helper()
	client, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session, err := net.DialUDP("udp", nil, client.LocalAddr().(*net.UDPAddr))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		server.ServeUDP(ctx, client.LocalAddr().(*net.UDPAddr).AddrPort(), destination, session, nil)
		close(done)
	}()
	defer func() { cancel(); _ = session.Close(); <-done }()
	if _, err := client.WriteToUDP(q, session.LocalAddr().(*net.UDPAddr)); err != nil {
		t.Fatal(err)
	}
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 65535)
	n, _, err := client.ReadFromUDP(buf)
	if err != nil {
		t.Fatalf("no answer: %v", err)
	}
	var m dnsmessage.Message
	if err := m.Unpack(buf[:n]); err != nil {
		t.Fatal(err)
	}
	return m
}

func newServer(t *testing.T, rec *recorder, ruleSet []ipc.Rule, discovery func(string, int, time.Duration)) *Server {
	t.Helper()
	engine := rules.New()
	if len(ruleSet) > 0 {
		if _, err := engine.Update(context.Background(), ipc.RulesUpdateParams{Version: 1, Rules: ruleSet}); err != nil {
			t.Fatal(err)
		}
	}
	return New(Config{Emitter: rec, Rules: engine, Discovery: discovery})
}

func TestForwardsAndReportsAQuery(t *testing.T) {
	r := startResolver(t)
	rec := &recorder{}
	server := newServer(t, rec, nil, nil)
	answer := ask(t, server, r.udpAddr(), query(t, "www.example.test", dnsmessage.TypeA))
	if len(answer.Answers) != 1 {
		t.Fatalf("answers %+v", answer.Answers)
	}
	start, finish := rec.finished(t, "www.example.test")
	if start.Protocol != ipc.ProtoDNS || start.Transport != ipc.TransportUDP || start.Method != "A" || start.URL != "dns://www.example.test/A" {
		t.Fatalf("start %+v", start)
	}
	if finish.DNS == nil || finish.DNS.RCode != "NOERROR" || len(finish.DNS.Answers) != 1 || finish.DNS.Answers[0] != "A 198.51.100.20" {
		t.Fatalf("dns %+v", finish.DNS)
	}
	if finish.Error != nil || finish.ResponseBytes == 0 {
		t.Fatalf("finish %+v", finish)
	}
}

func TestRulesBlockMockAndRedirect(t *testing.T) {
	r := startResolver(t)
	other := startResolver(t)
	body := "192.0.2.55"
	rec := &recorder{}
	server := newServer(t, rec, []ipc.Rule{
		{ID: "b", Name: "block ads", Order: 1, Stage: "request", Match: ipc.RuleMatch{Hosts: []string{"ads.example.test"}, Protocols: []string{"dns"}}, Actions: []ipc.RuleAction{{Type: "block"}}},
		{ID: "m", Name: "lab", Order: 2, Stage: "request", Match: ipc.RuleMatch{Hosts: []string{"lab.example.test"}, Protocols: []string{"dns"}}, Actions: []ipc.RuleAction{{Type: "mock", Body: &body}}},
		{ID: "r", Name: "other resolver", Order: 3, Stage: "request", Match: ipc.RuleMatch{Hosts: []string{"elsewhere.example.test"}, Protocols: []string{"dns"}}, Actions: []ipc.RuleAction{{Type: "redirect", To: other.udpAddr().String()}}},
	}, nil)

	blocked := ask(t, server, r.udpAddr(), query(t, "ads.example.test", dnsmessage.TypeA))
	if blocked.Header.RCode != dnsmessage.RCodeNameError {
		t.Fatalf("blocked rcode %v", blocked.Header.RCode)
	}
	_, finish := rec.finished(t, "ads.example.test")
	if !finish.Mocked || finish.DNS.RCode != "NXDOMAIN" || len(finish.Rules) != 1 {
		t.Fatalf("block flow %+v", finish)
	}

	mocked := ask(t, server, r.udpAddr(), query(t, "lab.example.test", dnsmessage.TypeA))
	if len(mocked.Answers) != 1 || mocked.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{192, 0, 2, 55} {
		t.Fatalf("mock answers %+v", mocked.Answers)
	}
	if r.queries.Load() != 0 {
		t.Fatalf("a blocked or mocked query reached the resolver (%d)", r.queries.Load())
	}

	redirected := ask(t, server, r.udpAddr(), query(t, "elsewhere.example.test", dnsmessage.TypeA))
	if len(redirected.Answers) != 1 || other.queries.Load() != 1 || r.queries.Load() != 0 {
		t.Fatalf("redirect: answers %d other %d original %d", len(redirected.Answers), other.queries.Load(), r.queries.Load())
	}
	_, finish = rec.finished(t, "elsewhere.example.test")
	if finish.Server == nil || finish.Server.Port != int(other.udpAddr().Port()) {
		t.Fatalf("the redirect's resolver is not recorded: %+v", finish.Server)
	}
}

func TestHTTPSRecordsFeedDiscoveryAndRecordECH(t *testing.T) {
	r := startResolver(t)
	rec := &recorder{}
	var noted []string
	var mu sync.Mutex
	server := newServer(t, rec, nil, func(host string, port int, ttl time.Duration) {
		mu.Lock()
		noted = append(noted, host)
		mu.Unlock()
		if port != 443 || ttl != 300*time.Second {
			t.Errorf("discovery port %d ttl %s", port, ttl)
		}
	})
	var echLists [][]byte
	server.config.ECHConfigs = func(list []byte) {
		mu.Lock()
		echLists = append(echLists, append([]byte(nil), list...))
		mu.Unlock()
	}
	answer := ask(t, server, r.udpAddr(), query(t, "h3.example.test", dnsmessage.TypeHTTPS))
	if len(answer.Answers) != 1 {
		t.Fatalf("answers %+v", answer.Answers)
	}
	if _, ok := answer.Answers[0].Body.(*dnsmessage.HTTPSResource).GetParam(dnsmessage.SVCParamECH); !ok {
		t.Fatal("the ECH configuration was stripped from the answer")
	}
	_, finish := rec.finished(t, "h3.example.test")
	if !finish.DNS.ECHPresent || finish.DNS.Answers[0] != "HTTPS 1 . alpn=h3,h2 ech" {
		t.Fatalf("dns %+v", finish.DNS)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(noted) != 1 || noted[0] != "h3.example.test" {
		t.Fatalf("discovery %v", noted)
	}
	if len(echLists) != 1 || string(echLists[0]) != string([]byte{0, 4, 1, 2, 3, 4}) {
		t.Fatalf("the ECH configuration was not handed on: %v", echLists)
	}
}

func TestDNSOverTCP(t *testing.T) {
	r := startResolver(t)
	rec := &recorder{}
	server := newServer(t, rec, nil, nil)
	server.config.Dial = func(ctx context.Context, d netip.AddrPort) (net.Conn, error) {
		var dialer net.Dialer
		return dialer.DialContext(ctx, "tcp", r.tcpAddr().String())
	}
	clientSide, serverSide := net.Pipe()
	done := make(chan Totals)
	go func() {
		done <- server.ServeTCP(context.Background(), netip.MustParseAddrPort("10.0.0.2:40000"), r.tcpAddr(), serverSide, nil)
	}()
	q := query(t, "tcp.example.test", dnsmessage.TypeA)
	go func() { _, _ = clientSide.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(q))), q...)) }()
	var length [2]byte
	_ = clientSide.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(clientSide, length[:]); err != nil {
		t.Fatal(err)
	}
	answer := make([]byte, binary.BigEndian.Uint16(length[:]))
	if _, err := io.ReadFull(clientSide, answer); err != nil {
		t.Fatal(err)
	}
	_ = clientSide.Close()
	totals := <-done
	if totals.Queries != 1 {
		t.Fatalf("totals %+v", totals)
	}
	start, finish := rec.finished(t, "tcp.example.test")
	if start.Transport != ipc.TransportTCP || finish.DNS.RCode != "NOERROR" {
		t.Fatalf("start %+v finish %+v", start, finish.DNS)
	}
}

func TestDescribeMessageRefusesNonDNS(t *testing.T) {
	if DescribeMessage([]byte("GET / HTTP/1.1")) != nil {
		t.Fatal("text was read as DNS")
	}
}
