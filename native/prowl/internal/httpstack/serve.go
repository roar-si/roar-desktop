package httpstack

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/http2"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/rules"
)

// clientHandshakeTimeout bounds the client's TLS handshake with Roar's leaf.
const clientHandshakeTimeout = 15 * time.Second

// ServeIdentified serves a connection the relay identified by its first bytes.
// conn must replay those bytes (WithPrefix). It returns ErrPassthrough, with
// what it learned, when the connection is not one the stack terminates — not
// TLS or HTTP, TLS with decryption off, or TLS for which no leaf is available —
// and the caller relays it blind with the same replayed bytes.
func (s *Stack) ServeIdentified(ctx context.Context, conn net.Conn, peek []byte, connection Connection) (Outcome, error) {
	switch {
	case IsTLSClientHello(peek):
		return s.serveTLS(ctx, conn, peek, connection)
	case IsHTTPRequest(peek):
		s.servePlain(ctx, conn, connection)
		return Outcome{}, nil
	default:
		return Outcome{Reason: "The connection is neither TLS nor HTTP."}, ErrPassthrough
	}
}

// serveTLS terminates a TLS connection. The order is the plan's: the upstream
// TCP connection exists already (dial before handshake), the ClientHello names
// the server and the protocols, the control plane issues the leaf, the
// upstream TLS handshake runs with the client's protocols, and only then does
// the client's handshake complete — offering exactly the protocol the server
// chose, so both sides of the exchange speak the same one.
func (s *Stack) serveTLS(ctx context.Context, conn net.Conn, peek []byte, connection Connection) (Outcome, error) {
	hello, err := ParseClientHello(peek)
	if err != nil {
		return Outcome{Scheme: "https", Reason: "The TLS ClientHello could not be read."}, ErrPassthrough
	}
	serverName := strings.TrimSuffix(strings.ToLower(hello.ServerName), ".")
	host := serverName
	if host == "" {
		host = connection.Host
	}
	outcome := Outcome{Scheme: "https", Host: host}
	if !s.Settings().Decrypt {
		outcome.Reason = "HTTPS decryption is off."
		return outcome, ErrPassthrough
	}
	if verdict := s.connectionVerdict(rules.ConnTCP, host, connection); verdict.Action == rules.VerdictPassthrough {
		outcome.Reason = "A network rule passes this host through without decryption."
		outcome.Rules, outcome.Trace = verdict.Matched, verdict.Trace
		return outcome, ErrPassthrough
	}
	if s.protectedRelay(host) {
		// Roar's own AI providers and service endpoints: the app's own
		// connections never depend on its capture, so they are always
		// relayed whole, recorded with their metadata.
		outcome.Reason = "Roar relays its own AI providers and service hosts without decryption."
		return outcome, ErrPassthrough
	}
	if hello.ECH && s.RealECH(serverName) {
		// The real server name is encrypted to the server's ECH key; only the
		// outer, public name is visible. Terminating would present a leaf for
		// the public name, which the client treats as an ECH rejection, so the
		// connection is relayed blind and reported as what it is.
		outcome.Reason = "The client used Encrypted Client Hello; the real server name is encrypted, so the connection was relayed blind."
		outcome.Inspection = ipc.InspectionMetadataOnly
		s.diagnostic(ipc.LevelInfo, "ech", host, fmt.Sprintf("A connection to %s used Encrypted Client Hello. Roar cannot recover the inner server name, so it relayed the connection with its metadata only. ECH configuration in DNS is left untouched.", describeHost(host, connection)))
		return outcome, ErrPassthrough
	}
	if len(hello.ALPN) > 0 && !contains(hello.ALPN, "h2") && !contains(hello.ALPN, "http/1.1") {
		outcome.Reason = fmt.Sprintf("The TLS client asked for %s, not HTTP, so the connection was relayed without decryption.", strings.Join(hello.ALPN, ", "))
		return outcome, ErrPassthrough
	}
	if len(hello.ALPN) == 0 && connection.Source == ipc.SourceTransparent && !httpsPort(connection.Destination.Port()) {
		outcome.Reason = fmt.Sprintf("The TLS client offered no application protocol on port %d, so it is not known to be HTTPS; the connection was relayed without decryption.", connection.Destination.Port())
		return outcome, ErrPassthrough
	}
	if s.config.Certs == nil {
		outcome.Reason = "This daemon has no certificate source."
		return outcome, ErrPassthrough
	}
	// The client's process decides the two trust questions that follow. An
	// unattributable process is relayed wherever the answer needs one.
	process, processKnown := s.clientProcess(ctx, connection)
	if processKnown && s.trust.wasRejected(process.PID, host, s.now()) {
		outcome.Reason = "The client refused Roar's certificate for this host earlier, so the connection is relayed without decryption and recorded with its metadata."
		return outcome, ErrPassthrough
	}
	if s.Settings().DecryptScope == "trusted" && !s.inTrustedTree(ctx, connection) {
		outcome.Reason = "HTTPS decryption is limited to the applications that trust Roar, so this connection is relayed without decryption and recorded with its metadata."
		return outcome, ErrPassthrough
	}
	leaf, err := s.config.Certs.Get(ctx, leafName(serverName, connection), connection.Destination.Addr(), hello.ALPN)
	if err != nil {
		outcome.Reason = leafFailure(err)
		s.diagnostic(ipc.LevelWarning, "leaf", host, fmt.Sprintf("%s The connection to %s was relayed without decryption.", outcome.Reason, describeHost(host, connection)))
		return outcome, ErrPassthrough
	}

	port := connection.Port
	if port == 0 {
		port = int(connection.Destination.Port())
	}
	authorityHost := host
	if authorityHost == "" {
		authorityHost = connection.Destination.Addr().Unmap().String()
	}
	// The upstream: the connection the data plane dialed before the client's
	// handshake, or one dialed now for a CONNECT tunnel.
	var upstreamTLS *tls.Conn
	var upstreamErr error
	raw := connection.Upstream
	if raw == nil {
		probe := newUpstream(s, "", netip.AddrPort{}, nil, nil, false)
		raw, upstreamErr = probe.dialTCP(ctx, net.JoinHostPort(authorityHost, strconv.Itoa(port)))
	}
	if upstreamErr == nil {
		upstreamTLS, upstreamErr = s.upstreamTLS(ctx, raw, authorityHost, offeredProtocols(hello.ALPN))
		if upstreamErr != nil {
			_ = raw.Close()
		}
	}
	var downstreamProtocols []string
	switch {
	case upstreamTLS != nil && upstreamTLS.ConnectionState().NegotiatedProtocol == "h2":
		downstreamProtocols = []string{"h2"}
	case contains(hello.ALPN, "http/1.1"):
		downstreamProtocols = []string{"http/1.1"}
	case upstreamTLS == nil && contains(hello.ALPN, "h2"):
		// No server to follow: the client's own protocol, so its requests can
		// be read and answered with the failure.
		downstreamProtocols = []string{"h2"}
	}
	server := tls.Server(conn, &tls.Config{
		Certificates: []tls.Certificate{*leaf.Certificate},
		NextProtos:   downstreamProtocols,
		MinVersion:   tls.VersionTLS12,
	})
	handshakeCtx, cancel := context.WithTimeout(ctx, clientHandshakeTimeout)
	err = server.HandshakeContext(handshakeCtx)
	cancel()
	if err != nil {
		if upstreamTLS != nil {
			_ = upstreamTLS.Close()
		}
		// A certificate-class alert is the client saying it will not accept
		// Roar's leaf: remember it, so the client's next connections to this
		// host are relayed instead of failing again (trust.go). The QUIC
		// path keeps the same memory.
		if processKnown && certificateRefusal(err) {
			s.trust.noteRejected(process.PID, host, s.now())
		}
		message := fmt.Sprintf("The client did not accept Roar's certificate for %s. The application may pin certificates; Roar diagnoses that and does not bypass the pin.", authorityHost)
		if isECHRequired(err) {
			// The client used real ECH: its outer name is a public name. The
			// next connection to it is relayed blind with its metadata.
			s.NoteECHRequired(serverName)
			message = fmt.Sprintf("The client used Encrypted Client Hello with the public name %s and refused a connection without it. Its next connections are relayed with their metadata only.", authorityHost)
			s.diagnostic(ipc.LevelInfo, "ech", authorityHost, message)
		} else {
			s.diagnostic(ipc.LevelWarning, "pinning", authorityHost, message+" ("+err.Error()+")")
		}
		s.recordConnectionFailure(connection, authorityHost, port, message)
		return outcome, nil
	}

	state := server.ConnectionState()
	protocol := ipc.ProtoHTTP1
	if state.NegotiatedProtocol == "h2" {
		protocol = ipc.ProtoHTTP2
	}
	version := tlsVersionName(state.Version)
	cipher := tls.CipherSuiteName(state.CipherSuite)
	downTLS := &ipc.TLSInfo{Version: &version, Cipher: &cipher}
	if state.NegotiatedProtocol != "" {
		alpn := state.NegotiatedProtocol
		downTLS.ALPN = &alpn
	}
	pinned := netip.AddrPort{}
	if connection.Upstream != nil {
		pinned = connection.Destination
	}
	session := &session{
		stack:    s,
		conn:     connection,
		scheme:   "https",
		host:     authorityHost,
		port:     port,
		protocol: protocol,
		downTLS:  downTLS,
		upstream: newUpstream(s, net.JoinHostPort(authorityHost, strconv.Itoa(port)), pinned, nil, upstreamTLS, protocol == ipc.ProtoHTTP2),
		// A server that could not be reached, or whose certificate failed
		// verification, answers every request in the tunnel with the failure
		// — the reference proxy's behavior — and the client is never told
		// the server spoke.
		upstreamErr: upstreamErr,
	}
	switch {
	case upstreamErr != nil && isClientCertRefusal(upstreamErr):
		s.diagnostic(ipc.LevelError, "mtls", authorityHost, fmt.Sprintf("%s requires a client certificate (mutual TLS). Roar cannot present the application's certificate without its private key, so it cannot decrypt this connection. Pass the host through to let the application authenticate directly.", authorityHost))
	case upstreamErr != nil && isTLSFailure(upstreamErr):
		s.diagnostic(ipc.LevelError, "tls-upstream", authorityHost, tlsFailureMessage(upstreamErr)+" Roar verifies server certificates. It does not disable verification to make an intercepted connection succeed.")
	}
	defer session.upstream.close()
	s.serveSession(ctx, server, session)
	return outcome, nil
}

// servePlain serves cleartext HTTP/1.1 the relay identified. Each request's
// authority is its Host header; the first request's is pinned to the address
// the client connected to, whose connection the data plane already dialed.
func (s *Stack) servePlain(ctx context.Context, conn net.Conn, connection Connection) {
	session := &session{stack: s, conn: connection, scheme: "http", protocol: ipc.ProtoHTTP1}
	session.lazyPlain = true
	defer func() {
		if session.upstream != nil {
			session.upstream.close()
		} else if connection.Upstream != nil {
			_ = connection.Upstream.Close()
		}
	}()
	s.serveSession(ctx, conn, session)
}

// serveSession runs the HTTP server for one connection until it closes.
func (s *Stack) serveSession(ctx context.Context, conn net.Conn, session *session) {
	if !s.track(conn) {
		_ = conn.Close()
		return
	}
	defer s.untrack(conn)
	serveCtx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	if session.protocol == ipc.ProtoHTTP2 {
		server := &http2.Server{MaxConcurrentStreams: 100}
		server.ServeConn(conn, &http2.ServeConnOpts{
			Context: serveCtx,
			Handler: session,
			BaseConfig: &http.Server{
				ErrorLog:       log.New(io.Discard, "", 0),
				MaxHeaderBytes: 64 << 10,
			},
		})
		_ = conn.Close()
		return
	}
	done := make(chan struct{})
	var once sync.Once
	listener := &oneConnListener{conn: conn, done: done}
	server := &http.Server{
		Handler:           session,
		ReadHeaderTimeout: 2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          log.New(io.Discard, "", 0),
		BaseContext:       func(net.Listener) context.Context { return serveCtx },
		ConnState: func(_ net.Conn, state http.ConnState) {
			if state == http.StateClosed || state == http.StateHijacked {
				once.Do(func() { close(done) })
			}
		},
	}
	go func() {
		<-serveCtx.Done()
		_ = server.Close()
		once.Do(func() { close(done) })
	}()
	_ = server.Serve(listener)
	<-done
	session.hijacked.Wait()
}

// oneConnListener hands one connection to an http.Server, then blocks until
// that connection is done so Serve does not return early.
type oneConnListener struct {
	mu   sync.Mutex
	conn net.Conn
	done chan struct{}
}

func (l *oneConnListener) Accept() (net.Conn, error) {
	l.mu.Lock()
	conn := l.conn
	l.conn = nil
	l.mu.Unlock()
	if conn != nil {
		return conn, nil
	}
	<-l.done
	return nil, net.ErrClosed
}

func (l *oneConnListener) Close() error { return nil }

func (l *oneConnListener) Addr() net.Addr { return &net.TCPAddr{} }

// recordConnectionFailure records a TLS connection that failed before any
// exchange could run, so the failure is visible in the history.
func (s *Stack) recordConnectionFailure(connection Connection, host string, port int, message string) {
	id := s.newFlowID()
	authority := host
	if strings.Contains(host, ":") {
		authority = "[" + host + "]"
	}
	if port != 443 {
		authority += ":" + strconv.Itoa(port)
	}
	server := ipc.Endpoint{Address: host, Port: port}
	if connection.Destination.IsValid() {
		server = ipc.Endpoint{Address: connection.Destination.Addr().Unmap().String(), Port: int(connection.Destination.Port())}
	}
	client := ipc.Endpoint{}
	if connection.Client.IsValid() {
		client = ipc.Endpoint{Address: connection.Client.Addr().Unmap().String(), Port: int(connection.Client.Port())}
	}
	now := s.now().UnixMilli()
	s.emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: &ipc.FlowStart{
		ID: id, Source: connection.Source, Protocol: ipc.ProtoTCP, Transport: ipc.TransportTCP, Scheme: "https",
		URL: "https://" + authority + "/", Host: host, Port: port, Client: client, Server: server,
		StartedAt: now, Inspection: ipc.InspectionDecrypted,
	}})
	if s.config.Attribute != nil && connection.Client.IsValid() {
		s.config.Attribute(id, connection.Client)
	}
	passthrough := ipc.InspectionPassthrough
	s.emit(ipc.Event{Type: ipc.EventFlowFinished, Finish: &ipc.FlowFinish{
		ID: id, EndedAt: s.now().UnixMilli(), Error: &message, Inspection: &passthrough,
		RequestHeaders: []ipc.Header{}, ResponseHeaders: []ipc.Header{}, Rules: []string{}, RuleTrace: []ipc.RuleTraceEntry{}, Messages: []ipc.Message{},
	}})
}

// leafName is the name a leaf is issued for: the SNI, or the CONNECT host for
// a proxy client that sent none.
func leafName(serverName string, connection Connection) string {
	if serverName != "" {
		return serverName
	}
	if connection.Host != "" {
		if _, err := netip.ParseAddr(strings.Trim(connection.Host, "[]")); err != nil {
			return connection.Host
		}
	}
	return ""
}

// leafFailure explains why no leaf was available.
func leafFailure(err error) string {
	switch {
	case errors.Is(err, certs.ErrNotCached):
		return "Roar's app is not responding, so no new certificate could be issued."
	case errors.Is(err, context.DeadlineExceeded):
		return "Roar's app did not issue a certificate in time."
	default:
		return "Roar's certificate authority could not issue a certificate (" + err.Error() + ")."
	}
}

func describeHost(host string, connection Connection) string {
	if host != "" {
		return host
	}
	return connection.Destination.String()
}

// offeredProtocols is what Roar offers the server: the client's own HTTP
// protocols, in its order.
func offeredProtocols(client []string) []string {
	var out []string
	for _, protocol := range client {
		if protocol == "h2" || protocol == "http/1.1" {
			out = append(out, protocol)
		}
	}
	return out
}

func contains(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

// httpsPort lists the ports a TLS client without ALPN is assumed to speak
// HTTPS on.
func httpsPort(port uint16) bool { return port == 443 || port == 8443 }

// connectionVerdict asks the connection rules about a connection, when any
// could decide it.
func (s *Stack) connectionVerdict(protocol, host string, connection Connection) rules.ConnectionVerdict {
	if s.config.Rules == nil || !s.config.Rules.HasConnectionRules(protocol) {
		return rules.ConnectionVerdict{}
	}
	destination := connection.Destination
	if !destination.IsValid() && connection.Port > 0 {
		destination = netip.AddrPortFrom(netip.IPv4Unspecified(), uint16(connection.Port))
	}
	return s.config.Rules.Connection(rules.ConnectionQuery{Protocol: protocol, Host: host, Destination: destination})
}

// ConnectionVerdict exposes the connection rules to the data plane.
func (s *Stack) ConnectionVerdict(protocol, host string, destination netip.AddrPort) rules.ConnectionVerdict {
	return s.connectionVerdict(protocol, host, Connection{Destination: destination})
}
