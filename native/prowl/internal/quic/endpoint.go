package quic

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"sync"
	"sync/atomic"
	"time"

	quicgo "github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
)

// Endpoint terminates QUIC for one original destination (IP and port). It
// owns a quic-go Transport over a packet connection assembled from every
// client 5-tuple the tunnel delivered for that destination, so quic-go's own
// connection-ID demultiplexing separates the connections and follows a client
// that migrates; and it serves HTTP/3 on every connection it accepts.
type Endpoint struct {
	destination netip.AddrPort
	mux         *Mux
	conn        *muxConn
	transport   *quicgo.Transport
	server      *http3.Server
	logger      *slog.Logger

	idsMu sync.Mutex
	ids   [][]byte

	conns    atomic.Int64
	closed   atomic.Bool
	lastUsed atomic.Int64
}

// maxRememberedIDs bounds the connection IDs an endpoint keeps for
// unregistering at close; the oldest are unregistered first.
const maxRememberedIDs = 4096

func (e *Endpoint) remember(id []byte) {
	e.idsMu.Lock()
	defer e.idsMu.Unlock()
	e.ids = append(e.ids, append([]byte(nil), id...))
	if len(e.ids) > maxRememberedIDs {
		e.mux.config.Router.Unregister(e.ids[0])
		e.ids = e.ids[1:]
	}
}

// connKey carries a terminated connection's state into its request contexts.
type connKey struct{}

// connState is one terminated connection: its HTTP/3 session and the QUIC
// facts its flows report.
type connState struct {
	session *httpstack.H3Session
	hello   *Hello
	conn    *quicgo.Conn

	mu             sync.Mutex
	first          netip.AddrPort
	current        netip.AddrPort
	migrationCount int
}

func (c *connState) info() *ipc.QUICInfo {
	c.mu.Lock()
	defer c.mu.Unlock()
	state := c.conn.ConnectionState()
	return &ipc.QUICInfo{
		Version:        VersionName(uint32(state.Version)),
		DCID:           HexID(c.hello.DCID),
		SCID:           HexID(c.hello.SCID),
		ALPN:           state.TLS.NegotiatedProtocol,
		ZeroRTT:        state.Used0RTT,
		Migrated:       c.migrationCount > 0,
		MigrationCount: c.migrationCount,
		ConnectionID:   HexID(c.hello.DCID),
	}
}

// observe compares the connection's current client address with the last one
// seen; a change is a migration, reported to the session's live flows.
func (c *connState) observe() {
	addr, ok := c.conn.RemoteAddr().(*net.UDPAddr)
	if !ok {
		return
	}
	current := addr.AddrPort()
	c.mu.Lock()
	if current == c.current || !current.IsValid() {
		c.mu.Unlock()
		return
	}
	c.current = current
	c.migrationCount++
	c.mu.Unlock()
	c.session.Migrated(current)
}

// newEndpoint opens the terminating endpoint for a destination.
func newEndpoint(mux *Mux, destination netip.AddrPort) (*Endpoint, error) {
	e := &Endpoint{destination: destination, mux: mux, logger: mux.logger}
	e.conn = newMuxConn(destination, mux.config.IdleTimeout, e.touch)
	e.touch()
	e.transport = &quicgo.Transport{
		Conn:                  e.conn,
		ConnectionIDGenerator: &idGenerator{router: mux.config.Router, endpoint: e},
		ConnContext:           withEarlyStreams,
	}
	tlsConfig := &tls.Config{
		MinVersion: tls.VersionTLS13,
		NextProtos: []string{http3.NextProtoH3},
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			return e.leafConfig(hello)
		},
	}
	listener, err := e.transport.ListenEarly(http3.ConfigureTLSConfig(tlsConfig), &quicgo.Config{
		Allow0RTT:       true,
		MaxIdleTimeout:  mux.config.IdleTimeout,
		KeepAlivePeriod: 0,
		// The limits are generous on purpose. A client resuming with 0-RTT
		// remembers the limits of whichever server issued its ticket — the
		// real origin, when its first connection was relayed — and Chromium
		// aborts a rejected 0-RTT attempt whose new limits are lower than the
		// remembered ones instead of retrying in 1-RTT. Limits at least as
		// high as the large public servers' keep that retry possible.
		MaxIncomingStreams:             1000,
		MaxIncomingUniStreams:          1000,
		InitialStreamReceiveWindow:     6 << 20,
		MaxStreamReceiveWindow:         16 << 20,
		InitialConnectionReceiveWindow: 15 << 20,
		MaxConnectionReceiveWindow:     24 << 20,
		EnableDatagrams:                true,
		Tracer:                         earlyTracer,
	})
	if err != nil {
		_ = e.conn.Close()
		return nil, err
	}
	e.server = &http3.Server{
		Handler:         http.HandlerFunc(e.serveHTTP),
		EnableDatagrams: true,
		MaxHeaderBytes:  64 << 10,
		IdleTimeout:     mux.config.IdleTimeout,
		ConnContext:     e.connContext,
		Logger:          slog.New(slog.DiscardHandler),
	}
	go func() {
		err := e.server.ServeListener(listener)
		if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, quicgo.ErrServerClosed) && !e.closed.Load() {
			e.logger.Warn("quic: the HTTP/3 server stopped", "destination", destination, "error", err)
		}
	}()
	go e.reap()
	return e, nil
}

// leafConfig answers a client's handshake with the leaf for its server name.
// The leaf was fetched when the connection was accepted for interception, so
// this is a cache read; a cache miss (the leaf expired in between) is fetched
// within the handshake's own bound.
func (e *Endpoint) leafConfig(hello *tls.ClientHelloInfo) (*tls.Config, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	leaf, err := e.mux.config.Certs.Get(ctx, hello.ServerName, e.destination.Addr(), []string{http3.NextProtoH3})
	if err != nil {
		return nil, err
	}
	return http3.ConfigureTLSConfig(&tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{*leaf.Certificate},
		NextProtos:   []string{http3.NextProtoH3},
	}), nil
}

// connContext builds a connection's HTTP/3 session the first time the server
// sees it.
func (e *Endpoint) connContext(ctx context.Context, conn *quicgo.Conn) context.Context {
	client, _ := conn.RemoteAddr().(*net.UDPAddr)
	var clientAddr netip.AddrPort
	if client != nil {
		clientAddr = client.AddrPort()
	}
	hello := e.mux.takeHello(clientAddr, e.destination)
	if hello == nil {
		hello = &Hello{Version: uint32(conn.ConnectionState().Version), ServerName: conn.ConnectionState().TLS.ServerName}
	}
	state := &connState{hello: hello, conn: conn, first: clientAddr, current: clientAddr}
	state.session = e.mux.config.Stack.NewH3Session(httpstack.H3Conn{
		Connection: httpstack.Connection{
			Source:      ipc.SourceTransparent,
			Client:      clientAddr,
			Destination: e.destination,
		},
		ServerName: conn.ConnectionState().TLS.ServerName,
		Conn:       conn,
		QUIC:       state.info,
		Observe:    state.observe,
		Early:      earlyRequest(conn),
	})
	e.conns.Add(1)
	go func() {
		// A client that refuses the leaf ends the connection before its
		// handshake completes; that is a pinning refusal, reported and
		// remembered so the client's next connection is relayed blind.
		select {
		case <-conn.HandshakeComplete():
		case <-conn.Context().Done():
			cause := context.Cause(conn.Context())
			host := conn.ConnectionState().TLS.ServerName
			if e.mux.config.OnRejected != nil {
				e.mux.config.OnRejected(hello, host, cause)
			}
		}
	}()
	go func() {
		// Migration is observed while the connection lives; quic-go switches
		// the remote address only after validating the new path.
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-conn.Context().Done():
				state.session.Close()
				e.conns.Add(-1)
				e.touch()
				return
			case <-ticker.C:
				state.observe()
			}
		}
	}()
	return context.WithValue(ctx, connKey{}, state)
}

func (e *Endpoint) serveHTTP(w http.ResponseWriter, r *http.Request) {
	state, ok := r.Context().Value(connKey{}).(*connState)
	if !ok {
		http.Error(w, "Roar lost this connection's state.", http.StatusInternalServerError)
		return
	}
	state.observe()
	state.session.ServeHTTP(w, r)
}

// attach adds a client 5-tuple to this endpoint and blocks until the tuple
// goes idle or the endpoint closes.
func (e *Endpoint) attach(client netip.AddrPort, socket net.Conn, prefix [][]byte) {
	e.touch()
	e.conn.attach(client, socket, prefix)
}

func (e *Endpoint) touch() { e.lastUsed.Store(time.Now().UnixNano()) }

// reap closes the endpoint once it has served no connection and no client
// tuple for a grace period, so a destination visited once does not hold a
// transport for the life of the run.
func (e *Endpoint) reap() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		if e.closed.Load() {
			return
		}
		idle := time.Since(time.Unix(0, e.lastUsed.Load()))
		if e.conns.Load() == 0 && e.conn.clients() == 0 && idle > endpointGrace {
			e.mux.drop(e)
			e.Close()
			return
		}
	}
}

// endpointGrace is how long an unused endpoint survives.
const endpointGrace = 30 * time.Second

// Close ends every connection and the transport.
func (e *Endpoint) Close() {
	if !e.closed.CompareAndSwap(false, true) {
		return
	}
	_ = e.server.Close()
	_ = e.transport.Close()
	_ = e.conn.Close()
	e.idsMu.Lock()
	for _, id := range e.ids {
		e.mux.config.Router.Unregister(id)
	}
	e.ids = nil
	e.idsMu.Unlock()
}

// muxConn is a net.PacketConn assembled from client 5-tuples: every datagram a
// tuple delivers is read with that tuple's client address, and every write to
// an address goes out through that tuple's socket. quic-go sees one socket
// bound to the destination with many peers — exactly a server's view.
type muxConn struct {
	local  *net.UDPAddr
	idle   time.Duration
	onUse  func()
	in     chan datagram
	done   chan struct{}
	closed sync.Once

	mu      sync.Mutex
	peers   map[netip.AddrPort]net.Conn
	readDue time.Time
	wake    chan struct{}

	dropped atomic.Int64
}

type datagram struct {
	data []byte
	from netip.AddrPort
}

// inbound bounds the datagrams waiting for quic-go. A full queue drops with a
// counter rather than blocking a tuple's reader, which would stall the
// tunnel's read loop behind it.
const inbound = 2048

func newMuxConn(local netip.AddrPort, idle time.Duration, onUse func()) *muxConn {
	return &muxConn{
		local: net.UDPAddrFromAddrPort(local),
		idle:  idle,
		onUse: onUse,
		in:    make(chan datagram, inbound),
		done:  make(chan struct{}),
		peers: map[netip.AddrPort]net.Conn{},
		wake:  make(chan struct{}),
	}
}

func (c *muxConn) clients() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.peers)
}

// attach reads one client tuple into the connection until it idles out or
// the connection closes. The datagrams the sniffer already read are
// delivered first, in order.
func (c *muxConn) attach(client netip.AddrPort, socket net.Conn, prefix [][]byte) {
	c.mu.Lock()
	if old, ok := c.peers[client]; ok && old != socket {
		_ = old.Close()
	}
	c.peers[client] = socket
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		if c.peers[client] == socket {
			delete(c.peers, client)
		}
		c.mu.Unlock()
		_ = socket.Close()
	}()
	for _, data := range prefix {
		if !c.deliver(datagram{data: data, from: client}) {
			return
		}
	}
	// Close closes every attached socket, which ends this loop.
	for {
		if c.idle > 0 {
			_ = socket.SetReadDeadline(time.Now().Add(c.idle))
		}
		buf := make([]byte, 65535)
		n, err := socket.Read(buf)
		if n > 0 {
			c.onUse()
			if !c.deliver(datagram{data: buf[:n], from: client}) {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (c *muxConn) deliver(d datagram) bool {
	select {
	case <-c.done:
		return false
	default:
	}
	select {
	case c.in <- d:
	default:
		c.dropped.Add(1)
	}
	return true
}

func (c *muxConn) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		c.mu.Lock()
		due := c.readDue
		wake := c.wake
		c.mu.Unlock()
		var timer *time.Timer
		var expired <-chan time.Time
		if !due.IsZero() {
			wait := time.Until(due)
			if wait <= 0 {
				return 0, nil, os.ErrDeadlineExceeded
			}
			timer = time.NewTimer(wait)
			expired = timer.C
		}
		stop := func() {
			if timer != nil {
				timer.Stop()
			}
		}
		select {
		case d := <-c.in:
			stop()
			n := copy(b, d.data)
			return n, net.UDPAddrFromAddrPort(d.from), nil
		case <-c.done:
			stop()
			return 0, nil, net.ErrClosed
		case <-expired:
			return 0, nil, os.ErrDeadlineExceeded
		case <-wake:
			// The deadline changed; wait again under the new one.
			stop()
		}
	}
}

func (c *muxConn) WriteTo(b []byte, addr net.Addr) (int, error) {
	udp, ok := addr.(*net.UDPAddr)
	if !ok {
		return 0, errors.New("quic: not a UDP address")
	}
	peer := udp.AddrPort()
	peer = netip.AddrPortFrom(peer.Addr().Unmap(), peer.Port())
	c.mu.Lock()
	socket := c.peers[peer]
	c.mu.Unlock()
	if socket == nil {
		// The tuple idled out or the client is gone: the packet is lost, as
		// it would be on a real network, and QUIC's recovery owns the rest.
		return len(b), nil
	}
	c.onUse()
	return socket.Write(b)
}

func (c *muxConn) Close() error {
	c.closed.Do(func() {
		close(c.done)
		c.mu.Lock()
		for _, socket := range c.peers {
			_ = socket.Close()
		}
		c.mu.Unlock()
	})
	return nil
}

func (c *muxConn) LocalAddr() net.Addr { return c.local }

func (c *muxConn) SetDeadline(t time.Time) error { return c.SetReadDeadline(t) }

func (c *muxConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.readDue = t
	close(c.wake)
	c.wake = make(chan struct{})
	c.mu.Unlock()
	return nil
}

func (c *muxConn) SetWriteDeadline(time.Time) error { return nil }

var _ net.PacketConn = (*muxConn)(nil)

// earlyRequest answers, for one connection, whether a request's bytes arrived
// in 0-RTT: its stream appeared in a 0-RTT packet, or the handshake had not
// completed when it was handled.
func earlyRequest(conn *quicgo.Conn) func(r *http.Request) bool {
	streams := earlyStreamsOf(conn.Context())
	return func(r *http.Request) bool {
		if id, ok := requestStreamID(r.Body); ok && streams != nil && streams.has(id) {
			return true
		}
		select {
		case <-conn.HandshakeComplete():
			return false
		default:
			return true
		}
	}
}
