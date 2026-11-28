package httpstack

import (
	"crypto/tls"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"sync"

	quicgo "github.com/quic-go/quic-go"

	"roar.app/prowl/internal/ipc"
)

// HTTP/3 downstream.
//
// The daemon's QUIC layer terminates a client's QUIC connection with a Roar
// leaf and hands each request stream to the session built here, which is the
// same exchange machinery HTTP/1.1 and HTTP/2 use — the same rules,
// breakpoints, body capture and taps — reporting one flow per request stream
// with the connection's QUIC facts.
//
// Early data. A request that arrived in 0-RTT — before the handshake completed
// — can be replayed by anyone who recorded it, so it is served only when that
// is harmless: GET, HEAD and OPTIONS. Any other method in early data is
// answered 425 Too Early (RFC 8470), which tells the client to retry once the
// handshake is done; a user-authored request rule that sets `Early-Data: 1`
// explicitly accepts the risk, and the request is then forwarded with that
// header so the origin can make its own decision (RFC 8470 §5.1).

// H3Conn describes one terminated QUIC connection.
type H3Conn struct {
	// Connection is the downstream: Source, Client (the address the
	// connection was first seen from) and Destination (the original one).
	Connection Connection
	// ServerName is the SNI the client asked for; empty for an IP.
	ServerName string
	// Conn is the terminated connection.
	Conn *quicgo.Conn
	// QUIC returns the connection's current facts: version, IDs, 0-RTT and
	// migration, as the QUIC layer tracks them.
	QUIC func() *ipc.QUICInfo
	// Observe re-reads the connection's client address and reports a
	// migration it finds; it is called when an exchange finishes, since
	// quic-go may switch paths only after a request was already handed on.
	Observe func()
	// Early reports whether a request's bytes arrived in 0-RTT. The QUIC
	// layer answers exactly, from the packets; nil falls back to whether
	// the handshake had completed when the request was handled.
	Early func(r *http.Request) bool
}

// H3Session is one terminated QUIC connection's HTTP/3 service.
type H3Session struct {
	*session
	conn H3Conn

	mu     sync.Mutex
	client netip.AddrPort
	live   map[string]struct{}
}

// NewH3Session builds the HTTP/3 service for a terminated connection. Close
// releases its upstream when the connection ends.
func (s *Stack) NewH3Session(conn H3Conn) *H3Session {
	host := conn.ServerName
	if host == "" {
		host = conn.Connection.Destination.Addr().Unmap().String()
	}
	port := int(conn.Connection.Destination.Port())
	state := conn.Conn.ConnectionState()
	version := tlsVersionName(state.TLS.Version)
	cipher := tls.CipherSuiteName(state.TLS.CipherSuite)
	alpn := state.TLS.NegotiatedProtocol
	downTLS := &ipc.TLSInfo{Version: &version, Cipher: &cipher}
	if alpn != "" {
		downTLS.ALPN = &alpn
	}
	upstream := newUpstream(s, net.JoinHostPort(host, strconv.Itoa(port)), conn.Connection.Destination, nil, nil, true)
	upstream.enableH3(conn.ServerName, true)
	h := &H3Session{
		conn:   conn,
		client: conn.Connection.Client,
		live:   map[string]struct{}{},
	}
	h.session = &session{
		stack:    s,
		conn:     conn.Connection,
		scheme:   "https",
		host:     host,
		port:     port,
		protocol: ipc.ProtoHTTP3,
		downTLS:  downTLS,
		upstream: upstream,
		h3:       h,
	}
	return h
}

// Close releases the session's upstream connections.
func (h *H3Session) Close() { h.session.upstream.close() }

// Migrated records that the client moved to a new address. Every exchange
// still in flight is updated with the new client endpoint and the
// connection's migration facts; its flow keeps its id.
func (h *H3Session) Migrated(client netip.AddrPort) {
	h.mu.Lock()
	h.client = client
	ids := make([]string, 0, len(h.live))
	for id := range h.live {
		ids = append(ids, id)
	}
	h.mu.Unlock()
	info := h.conn.QUIC()
	endpoint := &ipc.Endpoint{Address: client.Addr().Unmap().String(), Port: int(client.Port())}
	for _, id := range ids {
		h.stack.emit(ipc.Event{Type: ipc.EventFlowUpdated, ID: id, QUIC: info, Client: endpoint})
	}
}

func (h *H3Session) currentClient() netip.AddrPort {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.client
}

func (h *H3Session) track(id string, live bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if live {
		h.live[id] = struct{}{}
	} else {
		delete(h.live, id)
	}
}

// early reports whether a request arrived in 0-RTT.
func (h *H3Session) early(r *http.Request) bool {
	if h.conn.Early != nil {
		return h.conn.Early(r)
	}
	select {
	case <-h.conn.Conn.HandshakeComplete():
		return false
	default:
		return true
	}
}

// idempotentEarly lists the methods served from early data without a rule.
func idempotentEarly(method string) bool {
	return method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions
}

// attribute names the process behind an exchange's client: by its UDP socket
// for an HTTP/3 session, by its TCP socket otherwise.
func (s *session) attribute(flowID string) {
	if !s.conn.Client.IsValid() {
		return
	}
	if s.h3 != nil {
		if s.stack.config.AttributeDatagram != nil {
			s.stack.config.AttributeDatagram(flowID, s.h3.currentClient())
		}
		return
	}
	if s.stack.config.Attribute != nil {
		s.stack.config.Attribute(flowID, s.conn.Client)
	}
}
