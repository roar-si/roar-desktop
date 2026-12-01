// Package dns is the daemon's DNS subsystem: plain DNS over UDP and TCP port
// 53 is intercepted, each query is decided by the connection rules (block
// with NXDOMAIN, answer with mocked addresses, send to another resolver) or
// forwarded to the resolver the application chose through the bypass socket,
// and every exchange is reported as a flow with its question and answer.
// HTTPS and SVCB answers that offer h3 feed the HTTP stack's HTTP/3
// discovery, and an ECH configuration in them is recorded, never stripped.
//
// DNS over HTTPS is inspected as the HTTPS (or HTTP/3) exchange it is — the
// HTTP stack recognises application/dns-message bodies (DescribeMessage) —
// and DNS over TLS or QUIC is relayed blind with its metadata, since its
// encryption is the point.
package dns

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// Emitter pushes events to the control plane.
type Emitter interface {
	Emit(event ipc.Event)
}

// Config is what the subsystem needs.
type Config struct {
	Logger  *slog.Logger
	Emitter Emitter
	Rules   *rules.Engine
	// DialDatagram opens a connected UDP socket to a resolver, bound like
	// every upstream socket. Dial opens a TCP connection.
	DialDatagram func(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
	Dial         func(ctx context.Context, destination netip.AddrPort) (net.Conn, error)
	// Discovery receives every name an HTTPS/SVCB answer says offers h3.
	Discovery func(host string, port int, ttl time.Duration)
	// ECHConfigs receives every ECHConfigList an HTTPS/SVCB answer carries,
	// so the HTTP stack can tell real Encrypted Client Hello from GREASE.
	ECHConfigs func(list []byte)
	// Attribute names a flow's process. Nil attributes nothing.
	Attribute func(flowID string, client netip.AddrPort)
	// Now is the clock.
	Now func() time.Time
}

// QueryTimeout bounds one upstream answer.
const QueryTimeout = 5 * time.Second

// IdleTimeout bounds a silent client tuple.
const IdleTimeout = 30 * time.Second

// Server handles intercepted DNS.
type Server struct {
	config Config
	logger *slog.Logger
	now    func() time.Time
	run    string
	next   atomic.Uint64
}

// New builds the subsystem.
func New(config Config) *Server {
	if config.Logger == nil {
		config.Logger = slog.Default()
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.Rules == nil {
		config.Rules = rules.New()
	}
	return &Server{config: config, logger: config.Logger, now: config.Now, run: strconv.FormatInt(config.Now().UnixMilli()%1_000_000_000, 36)}
}

func (s *Server) newFlowID() string {
	return "d" + s.run + "-" + strconv.FormatUint(s.next.Add(1), 36)
}

func (s *Server) emit(event ipc.Event) {
	if s.config.Emitter != nil {
		s.config.Emitter.Emit(event)
	}
}

// Totals is what a served tuple moved.
type Totals struct {
	Sent, Received int64
	Queries        int64
}

// ServeUDP answers the queries one client tuple sends until it goes idle.
// prefix holds datagrams already read from the tuple.
func (s *Server) ServeUDP(ctx context.Context, client, destination netip.AddrPort, conn net.Conn, prefix [][]byte) Totals {
	var totals Totals
	var mu sync.Mutex
	var wg sync.WaitGroup
	handle := func(query []byte) {
		defer wg.Done()
		answer := s.exchange(ctx, client, destination, query, false)
		if answer == nil {
			return
		}
		if _, err := conn.Write(answer); err == nil {
			mu.Lock()
			totals.Received += int64(len(answer))
			mu.Unlock()
		}
	}
	for _, query := range prefix {
		totals.Sent += int64(len(query))
		totals.Queries++
		wg.Add(1)
		go handle(query)
	}
	buf := make([]byte, 65535)
	for ctx.Err() == nil {
		_ = conn.SetReadDeadline(s.now().Add(IdleTimeout))
		n, err := conn.Read(buf)
		if n > 0 {
			mu.Lock()
			totals.Sent += int64(n)
			totals.Queries++
			mu.Unlock()
			wg.Add(1)
			go handle(append([]byte(nil), buf[:n]...))
		}
		if err != nil {
			break
		}
	}
	wg.Wait()
	return totals
}

// ServeTCP answers DNS over TCP (two-byte length prefixes, RFC 1035 §4.2.2)
// on one client connection until either side closes. prefix holds bytes
// the peek already read.
func (s *Server) ServeTCP(ctx context.Context, client, destination netip.AddrPort, conn net.Conn, prefix []byte) Totals {
	var totals Totals
	reader := io.MultiReader(strings.NewReader(string(prefix)), conn)
	var writeMu sync.Mutex
	var wg sync.WaitGroup
	for ctx.Err() == nil {
		_ = conn.SetReadDeadline(s.now().Add(IdleTimeout))
		var length [2]byte
		if _, err := io.ReadFull(reader, length[:]); err != nil {
			break
		}
		query := make([]byte, binary.BigEndian.Uint16(length[:]))
		if _, err := io.ReadFull(reader, query); err != nil {
			break
		}
		totals.Sent += int64(len(query)) + 2
		totals.Queries++
		wg.Add(1)
		go func() {
			defer wg.Done()
			answer := s.exchange(ctx, client, destination, query, true)
			if answer == nil {
				return
			}
			framed := binary.BigEndian.AppendUint16(nil, uint16(len(answer)))
			framed = append(framed, answer...)
			writeMu.Lock()
			defer writeMu.Unlock()
			if _, err := conn.Write(framed); err == nil {
				totals.Received += int64(len(framed))
			}
		}()
	}
	wg.Wait()
	return totals
}

// exchange decides and answers one query, reporting it as a flow. It returns
// the answer to send, or nil when there is none to send (an unreadable
// query, or a resolver that never answered).
func (s *Server) exchange(ctx context.Context, client, destination netip.AddrPort, query []byte, overTCP bool) []byte {
	var request dnsmessage.Message
	if err := request.Unpack(query); err != nil || len(request.Questions) == 0 || request.Header.Response {
		// Not DNS the daemon can read: relay it as it is, unreported as an
		// exchange (the UDP flow records it).
		answer, _ := s.forward(ctx, destination, query, overTCP)
		return answer
	}
	question := request.Questions[0]
	qname := strings.TrimSuffix(question.Name.String(), ".")
	qtype := TypeName(question.Type)
	id := s.newFlowID()
	started := s.now()
	transport := ipc.TransportUDP
	if overTCP {
		transport = ipc.TransportTCP
	}
	info := &ipc.DNSInfo{QName: qname, QType: qtype, Answers: []string{}}
	s.emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: &ipc.FlowStart{
		ID: id, Source: ipc.SourceTransparent, Protocol: ipc.ProtoDNS, Transport: transport,
		Method: qtype, URL: "dns://" + qname + "/" + qtype, Host: qname, Port: int(destination.Port()),
		Client:    ipc.Endpoint{Address: client.Addr().Unmap().String(), Port: int(client.Port())},
		Server:    ipc.Endpoint{Address: destination.Addr().Unmap().String(), Port: int(destination.Port())},
		StartedAt: started.UnixMilli(), Inspection: ipc.InspectionDecrypted, DNS: info,
	}})
	if s.config.Attribute != nil {
		s.config.Attribute(id, client)
	}
	finish := ipc.FlowFinish{ID: id, RequestHeaders: []ipc.Header{}, ResponseHeaders: []ipc.Header{}, Rules: []string{}, RuleTrace: []ipc.RuleTraceEntry{}, Messages: []ipc.Message{}, RequestBytes: int64(len(query))}

	verdict := rules.ConnectionVerdict{}
	if s.config.Rules.HasConnectionRules(rules.ConnDNS) {
		verdict = s.config.Rules.Connection(rules.ConnectionQuery{Protocol: rules.ConnDNS, Host: qname, Destination: destination, QType: qtype})
		finish.RuleTrace = verdict.Trace
		finish.Rules = verdict.Matched
	}
	var answer []byte
	var err error
	resolver := destination
	switch verdict.Action {
	case rules.VerdictBlock:
		answer, err = reply(request, dnsmessage.RCodeNameError, nil)
		finish.Mocked = true
	case rules.VerdictMock:
		answer, err = reply(request, dnsmessage.RCodeSuccess, verdict.Answers)
		finish.Mocked = true
	case rules.VerdictRedirect:
		resolver = verdict.Redirect
		answer, err = s.forward(ctx, resolver, query, overTCP)
	default:
		answer, err = s.forward(ctx, resolver, query, overTCP)
	}
	finish.EndedAt = s.now().UnixMilli()
	if resolver != destination {
		finish.Server = &ipc.Endpoint{Address: resolver.Addr().Unmap().String(), Port: int(resolver.Port())}
		final := "dns://" + qname + "/" + qtype
		finish.FinalURL = &final
	}
	if err != nil {
		message := err.Error()
		finish.Error = &message
	} else {
		finish.ResponseBytes = int64(len(answer))
		finish.DNS = s.describe(answer, info)
	}
	s.emit(ipc.Event{Type: ipc.EventFlowFinished, Finish: &finish})
	return answer
}

// forward sends a query to a resolver through the bypass socket and returns
// its answer.
func (s *Server) forward(ctx context.Context, resolver netip.AddrPort, query []byte, overTCP bool) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, QueryTimeout)
	defer cancel()
	if overTCP {
		dial := s.config.Dial
		if dial == nil {
			dial = func(ctx context.Context, d netip.AddrPort) (net.Conn, error) {
				var dialer net.Dialer
				return dialer.DialContext(ctx, "tcp", d.String())
			}
		}
		conn, err := dial(ctx, resolver)
		if err != nil {
			return nil, fmt.Errorf("the resolver %s could not be reached: %w", resolver, err)
		}
		defer conn.Close()
		deadline, _ := ctx.Deadline()
		_ = conn.SetDeadline(deadline)
		framed := binary.BigEndian.AppendUint16(nil, uint16(len(query)))
		if _, err := conn.Write(append(framed, query...)); err != nil {
			return nil, err
		}
		var length [2]byte
		if _, err := io.ReadFull(conn, length[:]); err != nil {
			return nil, fmt.Errorf("the resolver %s did not answer: %w", resolver, err)
		}
		answer := make([]byte, binary.BigEndian.Uint16(length[:]))
		if _, err := io.ReadFull(conn, answer); err != nil {
			return nil, err
		}
		return answer, nil
	}
	dial := s.config.DialDatagram
	if dial == nil {
		dial = func(ctx context.Context, d netip.AddrPort) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "udp", d.String())
		}
	}
	conn, err := dial(ctx, resolver)
	if err != nil {
		return nil, fmt.Errorf("the resolver %s could not be reached: %w", resolver, err)
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)
	if _, err := conn.Write(query); err != nil {
		return nil, err
	}
	want := binary.BigEndian.Uint16(query[:2])
	buf := make([]byte, 65535)
	for {
		n, err := conn.Read(buf)
		if err != nil {
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				return nil, fmt.Errorf("the resolver %s did not answer within %s", resolver, QueryTimeout)
			}
			return nil, err
		}
		// An answer must carry the query's ID; anything else is not ours.
		if n >= 2 && binary.BigEndian.Uint16(buf[:2]) == want {
			return append([]byte(nil), buf[:n]...), nil
		}
	}
}

// reply builds an answer to request with an rcode and, for success, the
// addresses that fit the question's type.
func reply(request dnsmessage.Message, rcode dnsmessage.RCode, addresses []netip.Addr) ([]byte, error) {
	question := request.Questions[0]
	response := dnsmessage.Message{
		Header: dnsmessage.Header{
			ID: request.Header.ID, Response: true, OpCode: request.Header.OpCode,
			RecursionDesired: request.Header.RecursionDesired, RecursionAvailable: true, RCode: rcode,
		},
		Questions: []dnsmessage.Question{question},
	}
	for _, addr := range addresses {
		header := dnsmessage.ResourceHeader{Name: question.Name, Class: dnsmessage.ClassINET, TTL: 60}
		switch {
		case question.Type == dnsmessage.TypeA && addr.Is4():
			header.Type = dnsmessage.TypeA
			response.Answers = append(response.Answers, dnsmessage.Resource{Header: header, Body: &dnsmessage.AResource{A: addr.As4()}})
		case question.Type == dnsmessage.TypeAAAA && addr.Is6():
			header.Type = dnsmessage.TypeAAAA
			response.Answers = append(response.Answers, dnsmessage.Resource{Header: header, Body: &dnsmessage.AAAAResource{AAAA: addr.As16()}})
		}
	}
	return response.Pack()
}

// describe reads an answer into the flow's DNS facts, and feeds HTTP/3
// discovery from its HTTPS/SVCB records.
func (s *Server) describe(answer []byte, base *ipc.DNSInfo) *ipc.DNSInfo {
	info := DescribeMessage(answer)
	if info == nil {
		copied := *base
		copied.RCode = "unreadable"
		return &copied
	}
	info.QName, info.QType = base.QName, base.QType
	if s.config.Discovery != nil || s.config.ECHConfigs != nil {
		var message dnsmessage.Message
		if message.Unpack(answer) == nil {
			for _, resource := range message.Answers {
				https, ok := resource.Body.(*dnsmessage.HTTPSResource)
				if !ok {
					continue
				}
				if list, ok := https.GetParam(dnsmessage.SVCParamECH); ok && s.config.ECHConfigs != nil {
					s.config.ECHConfigs(list)
				}
				if s.config.Discovery == nil {
					continue
				}
				if alpn, ok := https.GetParam(dnsmessage.SVCParamALPN); ok && alpnHasH3(alpn) {
					port := 443
					if value, ok := https.GetParam(dnsmessage.SVCParamPort); ok && len(value) == 2 {
						port = int(binary.BigEndian.Uint16(value))
					}
					name := strings.TrimSuffix(resource.Header.Name.String(), ".")
					s.config.Discovery(name, port, time.Duration(resource.Header.TTL)*time.Second)
				}
			}
		}
	}
	return info
}

// DescribeMessage reads a DNS message (a query or an answer) into the facts a
// flow reports. It returns nil for bytes that are not DNS.
func DescribeMessage(message []byte) *ipc.DNSInfo {
	var m dnsmessage.Message
	if err := m.Unpack(message); err != nil {
		return nil
	}
	info := &ipc.DNSInfo{Answers: []string{}}
	if len(m.Questions) > 0 {
		info.QName = strings.TrimSuffix(m.Questions[0].Name.String(), ".")
		info.QType = TypeName(m.Questions[0].Type)
	}
	if m.Header.Response {
		info.RCode = RCodeName(m.Header.RCode)
	}
	for _, resource := range m.Answers {
		line, ech := describeResource(resource)
		if line != "" {
			info.Answers = append(info.Answers, line)
		}
		info.ECHPresent = info.ECHPresent || ech
		if len(info.Answers) >= 64 {
			break
		}
	}
	return info
}

func describeResource(resource dnsmessage.Resource) (string, bool) {
	switch body := resource.Body.(type) {
	case *dnsmessage.AResource:
		return "A " + netip.AddrFrom4(body.A).String(), false
	case *dnsmessage.AAAAResource:
		return "AAAA " + netip.AddrFrom16(body.AAAA).String(), false
	case *dnsmessage.CNAMEResource:
		return "CNAME " + strings.TrimSuffix(body.CNAME.String(), "."), false
	case *dnsmessage.MXResource:
		return fmt.Sprintf("MX %d %s", body.Pref, strings.TrimSuffix(body.MX.String(), ".")), false
	case *dnsmessage.NSResource:
		return "NS " + strings.TrimSuffix(body.NS.String(), "."), false
	case *dnsmessage.PTRResource:
		return "PTR " + strings.TrimSuffix(body.PTR.String(), "."), false
	case *dnsmessage.TXTResource:
		return "TXT " + strings.Join(body.TXT, ""), false
	case *dnsmessage.HTTPSResource:
		return describeSVCB("HTTPS", &body.SVCBResource)
	case *dnsmessage.SVCBResource:
		return describeSVCB("SVCB", body)
	default:
		return TypeName(resource.Header.Type), false
	}
}

func describeSVCB(kind string, r *dnsmessage.SVCBResource) (string, bool) {
	parts := []string{kind, strconv.Itoa(int(r.Priority)), r.Target.String()}
	ech := false
	if alpn, ok := r.GetParam(dnsmessage.SVCParamALPN); ok {
		parts = append(parts, "alpn="+strings.Join(alpnList(alpn), ","))
	}
	if _, ok := r.GetParam(dnsmessage.SVCParamECH); ok {
		parts = append(parts, "ech")
		ech = true
	}
	return strings.Join(parts, " "), ech
}

// alpnList decodes an SVCB alpn value: length-prefixed protocol IDs.
func alpnList(value []byte) []string {
	var out []string
	for len(value) > 0 {
		n := int(value[0])
		if 1+n > len(value) {
			break
		}
		out = append(out, string(value[1:1+n]))
		value = value[1+n:]
	}
	return out
}

func alpnHasH3(value []byte) bool {
	for _, protocol := range alpnList(value) {
		if protocol == "h3" {
			return true
		}
	}
	return false
}

// TypeName spells a record type the way flows report it.
func TypeName(t dnsmessage.Type) string {
	return strings.TrimPrefix(t.String(), "Type")
}

// RCodeName spells a response code the way flows report it.
func RCodeName(code dnsmessage.RCode) string {
	switch code {
	case dnsmessage.RCodeSuccess:
		return "NOERROR"
	case dnsmessage.RCodeFormatError:
		return "FORMERR"
	case dnsmessage.RCodeServerFailure:
		return "SERVFAIL"
	case dnsmessage.RCodeNameError:
		return "NXDOMAIN"
	case dnsmessage.RCodeNotImplemented:
		return "NOTIMP"
	case dnsmessage.RCodeRefused:
		return "REFUSED"
	default:
		return strconv.Itoa(int(code))
	}
}
