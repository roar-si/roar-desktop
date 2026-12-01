package quic

import (
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"time"

	quicgo "github.com/quic-go/quic-go"

	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
)

// Config is what the QUIC layer needs.
type Config struct {
	Logger *slog.Logger
	// Stack serves the HTTP/3 requests of terminated connections.
	Stack *httpstack.Stack
	// Certs issues the leaves terminated connections are answered with.
	Certs *certs.Cache
	// Router is shared with the data plane's UDP path, which looks a new
	// tuple's first datagram up in it.
	Router *Router
	// IdleTimeout bounds a silent tuple and a silent connection.
	IdleTimeout time.Duration
	// OnRejected is told when a client the data plane chose to terminate
	// refused Roar's leaf during the handshake: its next connections to the
	// host must be relayed blind rather than fail again.
	OnRejected func(hello *Hello, host string, cause error)
}

// DefaultIdleTimeout is QUIC's usual idle bound (RFC 9000 §10.1 leaves it to
// the endpoints; browsers use 30 s or more).
const DefaultIdleTimeout = 60 * time.Second

// Mux owns the terminating endpoints, one per original destination.
type Mux struct {
	config Config
	logger *slog.Logger

	mu        sync.Mutex
	endpoints map[netip.AddrPort]*Endpoint
	hellos    map[[2]netip.AddrPort]*Hello
	closed    bool
}

// NewMux builds the QUIC layer for one interception run.
func NewMux(config Config) *Mux {
	if config.Logger == nil {
		config.Logger = slog.Default()
	}
	if config.Router == nil {
		config.Router = NewRouter()
	}
	if config.IdleTimeout <= 0 {
		config.IdleTimeout = DefaultIdleTimeout
	}
	return &Mux{
		config:    config,
		logger:    config.Logger,
		endpoints: map[netip.AddrPort]*Endpoint{},
		hellos:    map[[2]netip.AddrPort]*Hello{},
	}
}

// Router is the connection-ID router this layer registers with.
func (m *Mux) Router() *Router { return m.config.Router }

// endpoint returns the destination's endpoint, opening it on first use.
func (m *Mux) endpoint(destination netip.AddrPort) (*Endpoint, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, net.ErrClosed
	}
	if e, ok := m.endpoints[destination]; ok && !e.closed.Load() {
		return e, nil
	}
	e, err := newEndpoint(m, destination)
	if err != nil {
		return nil, err
	}
	m.endpoints[destination] = e
	return e, nil
}

func (m *Mux) drop(e *Endpoint) {
	m.mu.Lock()
	if m.endpoints[e.destination] == e {
		delete(m.endpoints, e.destination)
	}
	m.mu.Unlock()
}

// takeHello returns (and forgets) the hello sniffed for a tuple, so the
// connection's flows report the IDs and facts the client's Initial carried.
func (m *Mux) takeHello(client, destination netip.AddrPort) *Hello {
	key := [2]netip.AddrPort{unmap(client), destination}
	m.mu.Lock()
	defer m.mu.Unlock()
	hello := m.hellos[key]
	delete(m.hellos, key)
	return hello
}

// Terminate serves a new client connection: the tuple's sniffed datagrams
// and every later one go to the destination's endpoint, which completes the
// handshake with a Roar leaf and serves HTTP/3. It blocks until the tuple
// goes idle or the layer closes.
func (m *Mux) Terminate(destination, client netip.AddrPort, socket net.Conn, prefix [][]byte, hello *Hello) error {
	e, err := m.endpoint(destination)
	if err != nil {
		return err
	}
	m.mu.Lock()
	if len(m.hellos) > 4096 {
		m.hellos = map[[2]netip.AddrPort]*Hello{}
	}
	m.hellos[[2]netip.AddrPort{unmap(client), destination}] = hello
	m.mu.Unlock()
	e.attach(unmap(client), socket, prefix)
	return nil
}

// Continue attaches a tuple whose first datagram the router traced to a
// terminated connection — a migrated or rebound client. It blocks like
// Terminate.
func (m *Mux) Continue(e *Endpoint, client netip.AddrPort, socket net.Conn, prefix [][]byte) {
	e.attach(unmap(client), socket, prefix)
}

// Close ends every endpoint.
func (m *Mux) Close() {
	m.mu.Lock()
	m.closed = true
	endpoints := make([]*Endpoint, 0, len(m.endpoints))
	for _, e := range m.endpoints {
		endpoints = append(endpoints, e)
	}
	m.endpoints = map[netip.AddrPort]*Endpoint{}
	m.mu.Unlock()
	for _, e := range endpoints {
		e.Close()
	}
}

// Endpoints reports how many destinations are being terminated.
func (m *Mux) Endpoints() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.endpoints)
}

func unmap(addr netip.AddrPort) netip.AddrPort {
	return netip.AddrPortFrom(addr.Addr().Unmap(), addr.Port())
}

// BlindConn is a QUIC connection relayed blind: what the daemon can honestly
// say about it is what its packets expose. It learns the server's connection
// IDs from the server's long headers so a migrated client's tuple is
// correlated with it, counts the migrations, and sums the bytes of every
// tuple the connection used.
type BlindConn struct {
	router *Router
	hello  *Hello
	// OnMigrate is called with the new client endpoint and the facts after a
	// migration; OnEnd once the last tuple ends, with the totals.
	OnMigrate func(client netip.AddrPort, info *ipc.QUICInfo)
	OnEnd     func(totals BlindTotals)

	destination netip.AddrPort
	client      netip.Addr

	mu         sync.Mutex
	ids        [][]byte
	tuples     int
	migrations int
	totals     BlindTotals
	clients    map[netip.AddrPort]bool
}

// BlindTotals sums a blind connection's traffic across its tuples.
type BlindTotals struct {
	Sent, Received                   int64
	DatagramsSent, DatagramsReceived int64
	Dropped                          int64
	Err                              error
}

// NewBlindConn tracks a blind connection whose first tuple is client,
// toward destination.
func NewBlindConn(router *Router, hello *Hello, client, destination netip.AddrPort) *BlindConn {
	b := &BlindConn{router: router, hello: hello, clients: map[netip.AddrPort]bool{unmap(client): true}, tuples: 1, destination: destination, client: unmap(client).Addr()}
	router.trackBlind(b, b.client, destination, true)
	return b
}

// plausibleShortHeader reports a short-header datagram from a new tuple of
// the same client address that fits this connection: its destination ID is
// as long as the server's chosen IDs, and it is not from a tuple already
// known.
func (b *BlindConn) plausibleShortHeader(datagram []byte, client netip.AddrPort) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.clients[unmap(client)] || len(b.ids) == 0 {
		return false
	}
	length := len(b.ids[0])
	return len(datagram) >= 1+length+16 // the ID, a packet number and an AEAD tag at least
}

// Info is the connection's QUIC facts as a metadata-only flow reports them.
func (b *BlindConn) Info() *ipc.QUICInfo {
	b.mu.Lock()
	defer b.mu.Unlock()
	alpn := ""
	if len(b.hello.ALPN) > 0 {
		alpn = b.hello.ALPN[0]
		if len(b.hello.ALPN) > 1 {
			for _, protocol := range b.hello.ALPN {
				if protocol == "h3" {
					alpn = protocol
				}
			}
		}
	}
	return &ipc.QUICInfo{
		Version:        VersionName(b.hello.Version),
		DCID:           HexID(b.hello.DCID),
		SCID:           HexID(b.hello.SCID),
		ALPN:           alpn,
		ZeroRTT:        b.hello.ZeroRTT,
		Migrated:       b.migrations > 0,
		MigrationCount: b.migrations,
		ConnectionID:   HexID(b.hello.DCID),
	}
}

// ObserveServer reads a datagram the server sent and registers the
// connection IDs its long headers choose, so later short-header packets on a
// new client tuple are traced to this connection.
func (b *BlindConn) ObserveServer(datagram []byte) {
	rest := datagram
	for len(rest) > 0 && rest[0]&0x80 != 0 {
		header, err := ParseHeader(rest, 0)
		if err != nil || header.Version == 0 {
			return
		}
		if len(header.SCID) > 0 {
			b.mu.Lock()
			known := false
			for _, id := range b.ids {
				if string(id) == string(header.SCID) {
					known = true
					break
				}
			}
			if !known && len(b.ids) < 64 {
				b.ids = append(b.ids, header.SCID)
				b.mu.Unlock()
				b.router.Register(header.SCID, &Route{Blind: b})
			} else {
				b.mu.Unlock()
			}
		}
		// Coalesced packets: advance by the length field.
		offset := 7 + len(header.DCID) + len(header.SCID)
		if header.Type == TypeRetry {
			return
		}
		if header.Type == TypeInitial {
			tokenLength, n, err := readVarint(rest[offset:])
			if err != nil {
				return
			}
			offset += n + int(tokenLength)
			if offset > len(rest) {
				return
			}
		}
		length, n, err := readVarint(rest[offset:])
		if err != nil {
			return
		}
		end := offset + n + int(length)
		if end > len(rest) || end <= offset {
			return
		}
		rest = rest[end:]
	}
}

// Join records a further tuple of this connection. A tuple from a client
// address not seen before is a migration.
func (b *BlindConn) Join(client netip.AddrPort) {
	b.mu.Lock()
	b.tuples++
	migrated := !b.clients[unmap(client)]
	if migrated {
		b.clients[unmap(client)] = true
		b.migrations++
	}
	callback := b.OnMigrate
	b.mu.Unlock()
	if migrated && callback != nil {
		callback(unmap(client), b.Info())
	}
}

// Leave records that a tuple ended with its own totals; the last one to
// leave ends the connection.
func (b *BlindConn) Leave(totals BlindTotals) {
	b.mu.Lock()
	b.totals.Sent += totals.Sent
	b.totals.Received += totals.Received
	b.totals.DatagramsSent += totals.DatagramsSent
	b.totals.DatagramsReceived += totals.DatagramsReceived
	b.totals.Dropped += totals.Dropped
	if b.totals.Err == nil {
		b.totals.Err = totals.Err
	}
	b.tuples--
	last := b.tuples <= 0
	final := b.totals
	ids := b.ids
	b.mu.Unlock()
	if !last {
		return
	}
	for _, id := range ids {
		b.router.Unregister(id)
	}
	b.router.trackBlind(b, b.client, b.destination, false)
	if b.OnEnd != nil {
		b.OnEnd(final)
	}
}

// CertificateRefusal reports a handshake the client ended because of the
// certificate: a TLS alert (carried as QUIC crypto error 0x100 plus the alert)
// about the certificate, its authority, a missing client certificate, or
// Encrypted Client Hello. Any other handshake failure says nothing about
// whether the client accepts Roar's leaf.
func CertificateRefusal(err error) bool {
	var transport *quicgo.TransportError
	if !errors.As(err, &transport) {
		return false
	}
	code := uint64(transport.ErrorCode)
	if code < 0x100 || code > 0x1ff {
		return false
	}
	switch code - 0x100 {
	case 42, 43, 44, 45, 46, 48, 116, 121: // bad, unsupported, revoked, expired, unknown certificate; unknown CA; certificate required; ECH required
		return true
	}
	return false
}
