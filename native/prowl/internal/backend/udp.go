package backend

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"time"

	"roar.app/prowl/internal/dns"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/quic"
	"roar.app/prowl/internal/rules"
)

// The UDP path.
//
// Every datagram session the tunnel delivers is classified by its first
// datagrams, in this order:
//
//  1. DNS (port 53, when DNS interception is on): each query is decided by
//     the connection rules or forwarded to the resolver the application
//     chose, and reported as its own flow.
//  2. A tuple whose first packet carries a connection ID the router knows: a
//     QUIC client that migrated or was rebound. A terminated connection's
//     tuple joins its endpoint; a blind one is relayed and counted as the
//     same connection's migration.
//  3. A QUIC Initial: its ClientHello is read without terminating anything.
//     The connection is terminated (HTTP/3 with a Roar leaf) only when QUIC
//     interception and decryption are on, the client offered h3 without
//     ECH, no connection rule passes or blocks it, a leaf is available, and
//     the client trusts Roar's leaf for QUIC (trust.go). Anything else is
//     relayed blind and reported as metadata only: version, connection IDs,
//     visible server name, bytes, timing, process. QUIC is never blocked and
//     never forced to fall back — unless a rule the person wrote blocks it.
//  4. Anything else is a UDP relay: a per-tuple upstream socket, an idle
//     timeout, datagram records, block and redirect rules, and DTLS detected
//     and relayed blind.

// sniffWait bounds how long the UDP path waits for the rest of a QUIC
// client's first flight once its first Initial arrived.
const sniffWait = time.Second

// handleUDP runs one datagram session.
func (b *Backend) handleUDP(session *netstack.UDPSession) {
	b.mu.RLock()
	state := b.live
	config := b.config.Flow
	b.mu.RUnlock()
	if state.flows == nil || state.dialer == nil {
		session.Conn.Close()
		return
	}
	handle, err := state.flows.Start(flow.Key{Protocol: ipc.ProtoUDP, Client: session.Source, Server: session.Destination})
	if err != nil {
		session.Conn.Close()
		return
	}
	defer state.flows.Finish(handle)
	handle.Track(session.Conn)

	// The session exists because a datagram arrived, so this read returns at
	// once; the deadline only guards a session the stack tore down first.
	first, err := readDatagram(session.Conn, config.UDPIdleTimeout)
	if err != nil {
		return
	}
	switch {
	case state.dns != nil && session.Destination.Port() == 53 && dns.DescribeMessage(first) != nil:
		state.dns.ServeUDP(handle.Context(), session.Source, session.Destination, session.Conn, [][]byte{first})
	case state.router != nil && state.router.Lookup(first) != nil:
		b.continueQUIC(handle, session, state, first)
	case state.router != nil && state.router.Correlate(session.Source, session.Destination, first) != nil:
		blind := state.router.Correlate(session.Source, session.Destination, first)
		blind.Join(session.Source)
		blind.Leave(b.relayBlindTuple(handle, session, state, [][]byte{first}, blind))
	case quic.LooksLikeQUIC(first):
		b.handleQUIC(handle, session, state, first)
	default:
		b.relayUDP(handle, session, state, [][]byte{first}, nil)
	}
}

// readDatagram reads one datagram within the idle bound.
func readDatagram(conn net.Conn, idle time.Duration) ([]byte, error) {
	if idle > 0 {
		_ = conn.SetReadDeadline(time.Now().Add(idle))
	}
	buf := make([]byte, 65535)
	n, err := conn.Read(buf)
	_ = conn.SetReadDeadline(time.Time{})
	if n > 0 {
		return buf[:n], nil
	}
	if err == nil {
		err = errors.New("backend: an empty datagram")
	}
	return nil, err
}

// continueQUIC attaches a tuple the router traced to a known connection.
func (b *Backend) continueQUIC(handle *flow.Handle, session *netstack.UDPSession, state liveState, first []byte) {
	route := state.router.Lookup(first)
	switch {
	case route.Endpoint != nil && state.quic != nil:
		state.quic.Continue(route.Endpoint, session.Source, session.Conn, [][]byte{first})
	case route.Blind != nil:
		route.Blind.Join(session.Source)
		totals := b.relayBlindTuple(handle, session, state, [][]byte{first}, route.Blind)
		route.Blind.Leave(totals)
	default:
		b.relayUDP(handle, session, state, [][]byte{first}, nil)
	}
}

// handleQUIC reads a QUIC client's first flight and terminates or relays it.
func (b *Backend) handleQUIC(handle *flow.Handle, session *netstack.UDPSession, state liveState, first []byte) {
	prefix := [][]byte{first}
	var sniffer quic.Sniffer
	hello, err := sniffer.Feed(first)
	deadline := time.Now().Add(sniffWait)
	for hello == nil && err == nil {
		_ = session.Conn.SetReadDeadline(deadline)
		buf := make([]byte, 65535)
		n, readErr := session.Conn.Read(buf)
		if n > 0 {
			prefix = append(prefix, buf[:n])
			hello, err = sniffer.Feed(buf[:n])
		}
		if readErr != nil && hello == nil && err == nil {
			err = readErr
		}
	}
	_ = session.Conn.SetReadDeadline(time.Time{})
	if err != nil || hello == nil {
		// QUIC the daemon cannot read — another version, a truncated flight:
		// relayed blind as UDP, never dropped.
		b.relayUDP(handle, session, state, prefix, nil)
		return
	}

	host := hello.ServerName
	verdict := rules.ConnectionVerdict{}
	if state.http != nil {
		verdict = state.http.ConnectionVerdict(rules.ConnQUIC, host, session.Destination)
	}
	if verdict.Action == rules.VerdictBlock {
		b.recordBlocked(handle, session, ipc.TransportQUIC, protocolForALPN(hello.ALPN), host, verdict)
		return
	}
	terminate, reason, owner := b.decideQUIC(handle.Context(), state, session, hello, verdict)
	if terminate {
		hello.OwnerPID = owner.PID
		if err := state.quic.Terminate(session.Destination, session.Source, session.Conn, prefix, hello); err == nil {
			return
		}
		reason = "The QUIC endpoint could not be opened."
	}
	b.relayBlindQUIC(handle, session, state, prefix, hello, reason, verdict, owner)
}

// decideQUIC applies the termination conditions in order and says why a
// connection is relayed blind when it is.
func (b *Backend) decideQUIC(ctx context.Context, state liveState, session *netstack.UDPSession, hello *quic.Hello, verdict rules.ConnectionVerdict) (bool, string, ipc.ProcessInfo) {
	host := hello.ServerName
	switch {
	case state.quic == nil:
		return false, "QUIC interception is off.", ipc.ProcessInfo{}
	case !state.params.Decrypt || b.config.HTTP.Certs == nil:
		return false, "HTTPS decryption is off.", ipc.ProcessInfo{}
	case verdict.Action == rules.VerdictPassthrough:
		return false, "A network rule passes this host through without decryption.", ipc.ProcessInfo{}
	case hello.ECH && state.http.RealECH(host):
		state.http.Diagnostic(ipc.LevelInfo, "ech", host, fmt.Sprintf("A QUIC connection to %s used Encrypted Client Hello. Roar cannot recover the inner server name, so it relayed the connection with its metadata only.", describeQUICHost(host, session.Destination)))
		return false, "The client used Encrypted Client Hello; the real server name is encrypted.", ipc.ProcessInfo{}
	case !containsString(hello.ALPN, "h3"):
		return false, "The QUIC client did not offer HTTP/3.", ipc.ProcessInfo{}
	}
	trusted, owner := b.trustedQUIC(ctx, session.Source, host)
	if !trusted {
		return false, "This client does not trust Roar's certificate for QUIC, so its connection is relayed with its metadata only (it is never blocked or forced to fall back).", owner
	}
	leafCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if _, err := b.config.HTTP.Certs.Get(leafCtx, host, session.Destination.Addr(), []string{"h3"}); err != nil {
		state.http.Diagnostic(ipc.LevelWarning, "leaf", host, fmt.Sprintf("No certificate was available for %s, so its QUIC connection was relayed without decryption.", describeQUICHost(host, session.Destination)))
		return false, "No certificate was available for this host.", owner
	}
	return true, "", owner
}

func describeQUICHost(host string, destination netip.AddrPort) string {
	if host != "" {
		return host
	}
	return destination.String()
}

// protocolForALPN names a blind QUIC flow's application protocol by what the
// client offered: HTTP/3, DNS over QUIC, or plain UDP for anything else.
func protocolForALPN(alpn []string) string {
	switch {
	case containsString(alpn, "h3"):
		return ipc.ProtoHTTP3
	case containsString(alpn, "doq"):
		return ipc.ProtoDNS
	default:
		return ipc.ProtoUDP
	}
}

// relayBlindQUIC relays a QUIC connection without terminating it, reported
// as a metadata-only flow, and registers it with the router so a migrated
// client's tuple is counted as the same connection.
func (b *Backend) relayBlindQUIC(handle *flow.Handle, session *netstack.UDPSession, state liveState, prefix [][]byte, hello *quic.Hello, reason string, verdict rules.ConnectionVerdict, owner ipc.ProcessInfo) {
	blind := quic.NewBlindConn(state.router, hello, session.Source, session.Destination)
	protocol := protocolForALPN(hello.ALPN)
	host := hello.ServerName
	if host == "" {
		host = session.Destination.Addr().Unmap().String()
	}
	start := &ipc.FlowStart{
		ID: handle.ID, Source: ipc.SourceTransparent, Protocol: protocol, Transport: ipc.TransportQUIC,
		Scheme: "https", Host: host, Port: int(session.Destination.Port()),
		Client:    endpointOf(session.Source),
		Server:    endpointOf(session.Destination),
		StartedAt: handle.StartedAt().UnixMilli(), Inspection: ipc.InspectionMetadataOnly, QUIC: blind.Info(),
	}
	if protocol == ipc.ProtoHTTP3 {
		start.URL = "https://" + hostPort(host, session.Destination.Port()) + "/"
	}
	if owner.Status != "" {
		copied := owner
		start.Process = &copied
	}
	// From here the flow is one the control plane saw, which is what makes
	// it one a capture's packet comment may name.
	handle.SetAnnounced()
	b.emitEvent(ipc.Event{Type: ipc.EventFlowStarted, Flow: start})
	if owner.Status == "" {
		b.attribute(handle, ipc.ProtoUDP, session.Source)
	}
	blind.OnMigrate = func(client netip.AddrPort, info *ipc.QUICInfo) {
		endpoint := endpointOf(client)
		b.emitEvent(ipc.Event{Type: ipc.EventFlowUpdated, ID: handle.ID, QUIC: info, Client: &endpoint})
	}
	finished := make(chan struct{})
	blind.OnEnd = func(totals quic.BlindTotals) {
		defer close(finished)
		finish := ipc.FlowFinish{
			ID: handle.ID, EndedAt: time.Now().UnixMilli(),
			RequestBytes: totals.Sent, ResponseBytes: totals.Received,
			RequestHeaders: []ipc.Header{}, ResponseHeaders: []ipc.Header{},
			Rules: nonNil(verdict.Matched), RuleTrace: nonNilTrace(verdict.Trace), Messages: []ipc.Message{},
			QUIC:      blind.Info(),
			Datagrams: &ipc.DatagramCounts{Sent: totals.DatagramsSent, Received: totals.DatagramsReceived, Dropped: totals.Dropped},
		}
		if reason != "" {
			finish.Messages = append(finish.Messages, ipc.Message{Seq: 1, At: handle.StartedAt().UnixMilli(), Direction: ipc.DirectionUp, Kind: "notice", Text: reason})
		}
		if totals.Err != nil && !errors.Is(totals.Err, flow.ErrIdleTimeout) && !errors.Is(totals.Err, flow.ErrClosed) {
			message := totals.Err.Error()
			finish.Error = &message
		}
		b.emitEvent(ipc.Event{Type: ipc.EventFlowFinished, Finish: &finish})
	}
	totals := b.relayBlindTuple(handle, session, state, prefix, blind)
	blind.Leave(totals)
	// A migrated tuple may outlive this one; the flow ends with the last.
	select {
	case <-finished:
	case <-time.After(b.config.Flow.UDPIdleTimeout + 5*time.Second):
	}
}

// relayBlindTuple relays one tuple of a blind QUIC connection, teaching the
// connection the server's IDs as its long headers pass.
func (b *Backend) relayBlindTuple(handle *flow.Handle, session *netstack.UDPSession, state liveState, prefix [][]byte, blind *quic.BlindConn) quic.BlindTotals {
	upstream, err := state.dialer.DialDatagram(handle.Context(), session.Destination)
	if err != nil {
		return quic.BlindTotals{Err: err}
	}
	handle.Track(upstream)
	outcome := state.flows.RelayDatagramsWith(handle.Context(), session.Conn, upstream, b.config.Flow.UDPIdleTimeout, flow.DatagramOptions{
		Prefix: prefix,
		Observe: func(fromClient bool, datagram []byte) {
			if !fromClient {
				blind.ObserveServer(datagram)
			}
		},
	})
	return quic.BlindTotals{
		Sent: outcome.Sent, Received: outcome.Received,
		DatagramsSent: outcome.DatagramsSent, DatagramsReceived: outcome.DatagramsReceived,
		Dropped: outcome.DatagramsDropped, Err: outcome.Err,
	}
}

// relayUDP relays a plain UDP tuple, with the connection rules applied and
// DTLS recognised. hello is unused; it keeps the call sites uniform.
func (b *Backend) relayUDP(handle *flow.Handle, session *netstack.UDPSession, state liveState, prefix [][]byte, _ *quic.Hello) {
	verdict := rules.ConnectionVerdict{}
	if state.http != nil {
		verdict = state.http.ConnectionVerdict(rules.ConnUDP, "", session.Destination)
	}
	if verdict.Action == rules.VerdictBlock {
		b.recordBlocked(handle, session, ipc.TransportUDP, ipc.ProtoUDP, "", verdict)
		return
	}
	target := session.Destination
	if verdict.Action == rules.VerdictRedirect {
		target = verdict.Redirect
	}
	dtls := len(prefix) > 0 && isDTLS(prefix[0])
	record := &flowRecord{}
	b.emitStart(handle, ipc.ProtoUDP, ipc.TransportUDP, session.Destination)
	b.attribute(handle, ipc.ProtoUDP, session.Source)
	upstream, err := state.dialer.DialDatagram(handle.Context(), target)
	if err != nil {
		record.err = err
		b.emitUDPFinish(handle, record, verdict, target, session.Destination, nil, dtls)
		return
	}
	handle.Track(upstream)
	outcome := state.flows.RelayDatagramsWith(handle.Context(), session.Conn, upstream, b.config.Flow.UDPIdleTimeout, flow.DatagramOptions{Prefix: prefix})
	record.end(outcome, upstreamLocalPort(upstream))
	b.emitUDPFinish(handle, record, verdict, target, session.Destination, &outcome, dtls)
}

// emitUDPFinish reports a UDP relay's end with its datagram records.
func (b *Backend) emitUDPFinish(handle *flow.Handle, record *flowRecord, verdict rules.ConnectionVerdict, target, destination netip.AddrPort, outcome *flow.Outcome, dtls bool) {
	finish := ipc.FlowFinish{
		ID: handle.ID, EndedAt: time.Now().UnixMilli(),
		RequestBytes: record.sent, ResponseBytes: record.received,
		RequestHeaders: []ipc.Header{}, ResponseHeaders: []ipc.Header{},
		Rules: nonNil(verdict.Matched), RuleTrace: nonNilTrace(verdict.Trace), Messages: []ipc.Message{},
		UpstreamLocalPort: record.upstreamPort,
		Datagrams:         &ipc.DatagramCounts{DTLS: dtls},
	}
	if outcome != nil {
		finish.Datagrams.Sent = outcome.DatagramsSent
		finish.Datagrams.Received = outcome.DatagramsReceived
		finish.Datagrams.Dropped = outcome.DatagramsDropped
	}
	if target != destination {
		server := endpointOf(target)
		finish.Server = &server
	}
	if record.err != nil && !errors.Is(record.err, flow.ErrIdleTimeout) {
		message := record.err.Error()
		finish.Error = &message
	}
	b.emitEvent(ipc.Event{Type: ipc.EventFlowFinished, Finish: &finish})
}

// recordBlocked reports a connection a rule blocked: it is not relayed.
func (b *Backend) recordBlocked(handle *flow.Handle, session *netstack.UDPSession, transport, protocol, host string, verdict rules.ConnectionVerdict) {
	if host == "" {
		host = session.Destination.Addr().Unmap().String()
	}
	handle.SetAnnounced()
	b.emitEvent(ipc.Event{Type: ipc.EventFlowStarted, Flow: &ipc.FlowStart{
		ID: handle.ID, Source: ipc.SourceTransparent, Protocol: protocol, Transport: transport,
		Host: host, Port: int(session.Destination.Port()),
		Client: endpointOf(session.Source), Server: endpointOf(session.Destination),
		StartedAt: handle.StartedAt().UnixMilli(), Inspection: ipc.InspectionPassthrough,
	}})
	b.attribute(handle, ipc.ProtoUDP, session.Source)
	message := verdict.Reason
	b.emitEvent(ipc.Event{Type: ipc.EventFlowFinished, Finish: &ipc.FlowFinish{
		ID: handle.ID, EndedAt: time.Now().UnixMilli(), Error: &message, Mocked: true,
		RequestHeaders: []ipc.Header{}, ResponseHeaders: []ipc.Header{},
		Rules: nonNil(verdict.Matched), RuleTrace: nonNilTrace(verdict.Trace), Messages: []ipc.Message{},
	}})
}

// isDTLS reports a DTLS record (RFC 9147): a content type of 20–25 and a
// DTLS version (0xfeff 1.0, 0xfefd 1.2, 0xfefc 1.3), or the DTLS 1.3
// unified header (top bits 001).
func isDTLS(datagram []byte) bool {
	if len(datagram) >= 13 && datagram[0] >= 20 && datagram[0] <= 25 && datagram[1] == 0xfe && datagram[2] >= 0xfc {
		return true
	}
	return len(datagram) >= 4 && datagram[0]&0xe0 == 0x20
}

func endpointOf(addr netip.AddrPort) ipc.Endpoint {
	return ipc.Endpoint{Address: addr.Addr().Unmap().String(), Port: int(addr.Port())}
}

func hostPort(host string, port uint16) string {
	if port == 443 {
		if addr, err := netip.ParseAddr(host); err == nil && addr.Is6() {
			return "[" + host + "]"
		}
		return host
	}
	return net.JoinHostPort(host, fmt.Sprint(port))
}

func containsString(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

func nonNilTrace(values []ipc.RuleTraceEntry) []ipc.RuleTraceEntry {
	if values == nil {
		return []ipc.RuleTraceEntry{}
	}
	return values
}

// emitEvent publishes an event when the backend reports flows.
func (b *Backend) emitEvent(event ipc.Event) {
	if b.emitter != nil {
		b.emitter.Emit(event)
	}
}
