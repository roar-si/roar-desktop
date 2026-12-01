package quic

import (
	"crypto/rand"
	"net/netip"
	"sync"

	quicgo "github.com/quic-go/quic-go"
)

// Router maps QUIC connection IDs to the connection they belong to, across
// every destination. It is how the daemon correlates a datagram that arrives
// on a 5-tuple it has never seen — a client that migrated to a new address or
// was rebound by a NAT — with the connection it continues, without decrypting
// anything: a short-header packet's only routing information is its
// destination connection ID, and that ID was chosen by the server side.
//
// Two kinds of connection register here. A terminated connection's IDs are
// chosen by the daemon's own QUIC server (IDGenerator), so every one is known
// the moment it is issued. A blind connection's IDs are chosen by the real
// server, and the daemon learns them from the source connection ID of the
// server's long-header packets as they pass.
type Router struct {
	mu      sync.Mutex
	routes  map[string]*Route
	lengths map[int]int
	// blind indexes live blind connections by client address and server,
	// for the migrations connection IDs cannot reveal (Correlate).
	blind map[blindKey]map[*BlindConn]struct{}
}

type blindKey struct {
	client      netip.Addr
	destination netip.AddrPort
}

// Route is where a connection ID leads.
type Route struct {
	// Endpoint is the terminating endpoint for a connection the daemon serves.
	Endpoint *Endpoint
	// Blind is the relay for a connection the daemon relays with metadata.
	Blind *BlindConn
}

// maxRoutes bounds the table. A connection ID is a few bytes; the bound is
// against a hostile flood of server long headers, not ordinary use.
const maxRoutes = 1 << 17

// NewRouter builds an empty router.
func NewRouter() *Router {
	return &Router{routes: map[string]*Route{}, lengths: map[int]int{}, blind: map[blindKey]map[*BlindConn]struct{}{}}
}

// Register records that id leads to route.
func (r *Router) Register(id []byte, route *Route) {
	if len(id) == 0 || route == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	key := string(id)
	if _, ok := r.routes[key]; !ok {
		if len(r.routes) >= maxRoutes {
			return
		}
		r.lengths[len(id)]++
	}
	r.routes[key] = route
}

// Unregister forgets id.
func (r *Router) Unregister(id []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := string(id)
	if _, ok := r.routes[key]; ok {
		delete(r.routes, key)
		if r.lengths[len(id)]--; r.lengths[len(id)] <= 0 {
			delete(r.lengths, len(id))
		}
	}
}

// Lookup finds the route for a datagram by its first packet's destination
// connection ID. A long header names the ID's length; a short header does
// not, so every length currently registered is tried.
func (r *Router) Lookup(datagram []byte) *Route {
	if len(datagram) == 0 {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if datagram[0]&0x80 != 0 {
		header, err := ParseHeader(datagram, 0)
		if err != nil {
			return nil
		}
		return r.routes[string(header.DCID)]
	}
	for length := range r.lengths {
		if len(datagram) < 1+length {
			continue
		}
		if route, ok := r.routes[string(datagram[1:1+length])]; ok {
			return route
		}
	}
	return nil
}

// trackBlind indexes a live blind connection.
func (r *Router) trackBlind(b *BlindConn, client netip.Addr, destination netip.AddrPort, live bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := blindKey{client: client.Unmap(), destination: destination}
	if live {
		if r.blind[key] == nil {
			r.blind[key] = map[*BlindConn]struct{}{}
		}
		r.blind[key][b] = struct{}{}
		return
	}
	delete(r.blind[key], b)
	if len(r.blind[key]) == 0 {
		delete(r.blind, key)
	}
}

// Correlate finds the blind connection a new tuple most plausibly continues
// when its connection ID is unknown. A migrating client switches to a
// connection ID the server issued inside the encrypted connection, which no
// observer can see — by design. What remains observable is the time window:
// a short-header packet from the same client address to the same server,
// carrying a destination ID of the server's chosen length, while exactly one
// blind connection to that server is live. Ambiguity (two candidates) is
// never guessed: the tuple is then its own flow.
func (r *Router) Correlate(client netip.AddrPort, destination netip.AddrPort, datagram []byte) *BlindConn {
	if len(datagram) == 0 || datagram[0]&0x80 != 0 || datagram[0]&0x40 == 0 {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	candidates := r.blind[blindKey{client: client.Addr().Unmap(), destination: destination}]
	var found *BlindConn
	for b := range candidates {
		if !b.plausibleShortHeader(datagram, client) {
			continue
		}
		if found != nil {
			return nil
		}
		found = b
	}
	return found
}

// Len reports how many IDs are registered.
func (r *Router) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.routes)
}

// serverIDLength is the length of the connection IDs the daemon's QUIC server
// issues. Eight bytes is what quic-go and the large public servers use.
const serverIDLength = 8

// idGenerator issues the terminating server's connection IDs and registers
// each with the router, so a migrated client's short-header packets find
// their endpoint. It implements quic-go's ConnectionIDGenerator.
type idGenerator struct {
	router   *Router
	endpoint *Endpoint
}

func (g *idGenerator) GenerateConnectionID() (quicgo.ConnectionID, error) {
	id := make([]byte, serverIDLength)
	if _, err := rand.Read(id); err != nil {
		return quicgo.ConnectionID{}, err
	}
	g.endpoint.remember(id)
	g.router.Register(id, &Route{Endpoint: g.endpoint})
	return quicgo.ConnectionIDFromBytes(id), nil
}

func (g *idGenerator) ConnectionIDLen() int { return serverIDLength }
