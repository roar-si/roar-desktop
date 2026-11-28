package httpstack

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	quicgo "github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"roar.app/prowl/internal/ipc"
)

// HTTP/3 upstream.
//
// The plan's upstream selection: a request that arrived over HTTP/3 tries
// HTTP/3 to the origin first, then HTTP/2, then HTTP/1.1 — and falls back only
// before any request byte was sent, so a request is never sent twice. A
// request that arrived over HTTP/1.1 or HTTP/2 uses HTTP/3 upstream only when
// the person chose `upstreamHttp3: always` and the origin advertised h3 (an
// Alt-Svc header the daemon saw, or an HTTPS/SVCB record its DNS subsystem
// read). Upstream 0-RTT stays off: an early request can be replayed by an
// attacker, and the daemon does not take that risk on the client's behalf.

// Upstream HTTP/3 modes, as the settings spell them.
const (
	UpstreamHTTP3Auto   = "auto"
	UpstreamHTTP3Always = "always"
	UpstreamHTTP3Never  = "never"
)

// h3HandshakeTimeout bounds the upstream QUIC handshake; past it the request
// falls back to TCP, which it may since nothing was sent.
const h3HandshakeTimeout = 5 * time.Second

// errH3Unavailable reports an origin that could not be reached over HTTP/3
// before any request byte was sent, so the caller may fall back.
var errH3Unavailable = errors.New("httpstack: the origin was not reachable over HTTP/3")

// h3Upstream is one downstream connection's HTTP/3 path to its origin: one
// QUIC connection, opened on first use over a socket bound like every other
// upstream socket, and reused for every request to that origin.
type h3Upstream struct {
	stack      *Stack
	origin     string
	serverName string
	pinned     netip.AddrPort

	mu     sync.Mutex
	client *http3.ClientConn
	conn   *quicgo.Conn
	failed error
}

func newH3Upstream(stack *Stack, origin, serverName string, pinned netip.AddrPort) *h3Upstream {
	return &h3Upstream{stack: stack, origin: strings.ToLower(origin), serverName: serverName, pinned: pinned}
}

// available reports whether HTTP/3 has not already failed for this origin.
func (h *h3Upstream) available() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.failed == nil
}

// connect opens (or returns) the QUIC connection. A failure here happened
// before any request byte was sent.
func (h *h3Upstream) connect(ctx context.Context) (*http3.ClientConn, *quicgo.Conn, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.failed != nil {
		return nil, nil, h.failed
	}
	if h.client != nil {
		select {
		case <-h.conn.Context().Done():
			h.client, h.conn = nil, nil
		default:
			return h.client, h.conn, nil
		}
	}
	destination := h.pinned
	if !destination.IsValid() {
		host, portText, err := net.SplitHostPort(h.origin)
		if err != nil {
			h.failed = err
			return nil, nil, err
		}
		port, _ := strconv.Atoi(portText)
		addresses, err := h.stack.resolve(ctx, host)
		if err != nil || len(addresses) == 0 {
			h.failed = fmt.Errorf("%w: %s did not resolve", errH3Unavailable, host)
			return nil, nil, h.failed
		}
		destination = netip.AddrPortFrom(preferIPv6(addresses), uint16(port))
	}
	socket, err := h.stack.dialDatagram(ctx, destination)
	if err != nil {
		h.failed = fmt.Errorf("%w: %v", errH3Unavailable, err)
		return nil, nil, h.failed
	}
	handshakeCtx, cancel := context.WithTimeout(ctx, h3HandshakeTimeout)
	defer cancel()
	tlsConfig := &tls.Config{
		RootCAs:    h.stack.config.RootCAs,
		NextProtos: []string{http3.NextProtoH3},
		MinVersion: tls.VersionTLS13,
		ServerName: strings.Trim(h.serverName, "[]"),
	}
	conn, err := quicgo.Dial(handshakeCtx, &connectedPacketConn{Conn: socket, remote: net.UDPAddrFromAddrPort(destination)}, net.UDPAddrFromAddrPort(destination), tlsConfig, &quicgo.Config{
		HandshakeIdleTimeout: h3HandshakeTimeout,
		MaxIdleTimeout:       30 * time.Second,
		KeepAlivePeriod:      15 * time.Second,
	})
	if err != nil {
		_ = socket.Close()
		// A certificate the system roots reject is a verification failure,
		// not a reason to try TCP: TCP would present the same certificate.
		if isTLSFailure(err) && strings.Contains(err.Error(), "certificate") {
			h.failed = err
			return nil, nil, err
		}
		h.failed = fmt.Errorf("%w: %v", errH3Unavailable, err)
		return nil, nil, h.failed
	}
	context.AfterFunc(conn.Context(), func() { _ = socket.Close() })
	transport := &http3.Transport{DisableCompression: true, MaxResponseHeaderBytes: 64 << 10}
	h.client = transport.NewClientConn(conn)
	h.conn = conn
	return h.client, h.conn, nil
}

// roundTrip sends one request over HTTP/3. errH3Unavailable means nothing
// was sent and the caller may fall back.
func (h *h3Upstream) roundTrip(ctx context.Context, request *http.Request) (*upstreamResult, error) {
	client, conn, err := h.connect(ctx)
	if err != nil {
		return nil, err
	}
	requestCtx, cancel := context.WithCancel(ctx)
	request = request.WithContext(requestCtx)
	// The response headers must arrive within the upstream timeout, as for
	// TCP; the body then streams for as long as the exchange needs.
	timer := time.AfterFunc(UpstreamTimeout, cancel)
	response, err := client.RoundTrip(request)
	timer.Stop()
	if err != nil {
		cancel()
		return nil, err
	}
	state := conn.ConnectionState()
	version := tlsVersionName(state.TLS.Version)
	cipher := tls.CipherSuiteName(state.TLS.CipherSuite)
	protocol := ipc.ProtoHTTP3
	info := &ipc.TLSInfo{Version: &version, Cipher: &cipher, UpstreamProtocol: &protocol}
	if len(state.TLS.PeerCertificates) > 0 {
		if subject := state.TLS.PeerCertificates[0].Subject.CommonName; subject != "" {
			info.UpstreamSubject = &subject
		}
	}
	var server *ipc.Endpoint
	if addr, ok := conn.RemoteAddr().(*net.UDPAddr); ok {
		ip, _ := netip.AddrFromSlice(addr.IP)
		server = &ipc.Endpoint{Address: ip.Unmap().String(), Port: addr.Port}
	}
	var local *int
	if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok {
		port := addr.Port
		local = &port
	}
	return &upstreamResult{response: response, tls: info, server: server, localPort: local, cancel: cancel}, nil
}

func (h *h3Upstream) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.client != nil {
		_ = h.client.CloseWithError(0, "")
		h.client, h.conn = nil, nil
	}
}

// preferIPv6 is the plan's 250 ms IPv6 head start reduced to its decision for
// a single QUIC attempt: an IPv6 address when there is one.
func preferIPv6(addresses []netip.Addr) netip.Addr {
	for _, addr := range addresses {
		if addr.Is6() && !addr.Is4In6() {
			return addr
		}
	}
	return addresses[0]
}

// connectedPacketConn presents a connected UDP socket — the upstream socket
// the bypass-bound dialer opens — as the packet connection quic-go reads and
// writes. Every packet goes to and comes from the one remote.
type connectedPacketConn struct {
	net.Conn
	remote *net.UDPAddr
}

func (c *connectedPacketConn) ReadFrom(b []byte) (int, net.Addr, error) {
	n, err := c.Conn.Read(b)
	return n, c.remote, err
}

func (c *connectedPacketConn) WriteTo(b []byte, _ net.Addr) (int, error) {
	return c.Conn.Write(b)
}

// altSvcCache remembers origins that advertised HTTP/3, from Alt-Svc headers
// and from HTTPS/SVCB DNS records, for `upstreamHttp3: always`.
type altSvcCache struct {
	mu      sync.Mutex
	origins map[string]time.Time
}

const altSvcMaxAge = 24 * time.Hour

// note records that host:port offers h3 until expiry.
func (c *altSvcCache) note(authority string, until time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.origins == nil {
		c.origins = map[string]time.Time{}
	}
	if len(c.origins) > 8192 {
		c.origins = map[string]time.Time{}
	}
	c.origins[strings.ToLower(authority)] = until
}

// advertises reports a live h3 advertisement for host:port.
func (c *altSvcCache) advertises(authority string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	until, ok := c.origins[strings.ToLower(authority)]
	return ok && now.Before(until)
}

// flush forgets every advertisement, as a network change requires.
func (c *altSvcCache) flush() {
	c.mu.Lock()
	c.origins = nil
	c.mu.Unlock()
}

// noteAltSvc reads an Alt-Svc response header (RFC 7838) for an h3 offer on
// the same host and records it.
func (s *Stack) noteAltSvc(authority string, values []string) {
	host, _, err := net.SplitHostPort(authority)
	if err != nil {
		return
	}
	for _, value := range values {
		if strings.TrimSpace(value) == "clear" {
			continue
		}
		for _, entry := range strings.Split(value, ",") {
			entry = strings.TrimSpace(entry)
			if !strings.HasPrefix(entry, "h3=") {
				continue
			}
			parts := strings.Split(entry, ";")
			target := strings.Trim(strings.TrimPrefix(parts[0], "h3="), `"`)
			targetHost, targetPort, err := net.SplitHostPort(target)
			if err != nil || (targetHost != "" && !strings.EqualFold(targetHost, host)) {
				continue
			}
			maxAge := altSvcMaxAge
			for _, parameter := range parts[1:] {
				parameter = strings.TrimSpace(parameter)
				if seconds, ok := strings.CutPrefix(parameter, "ma="); ok {
					if n, err := strconv.Atoi(seconds); err == nil && n >= 0 {
						maxAge = time.Duration(n) * time.Second
					}
				}
			}
			s.altSvc.note(net.JoinHostPort(host, targetPort), s.now().Add(maxAge))
		}
	}
}

// NoteHTTPSRecord records an HTTPS/SVCB answer that offers h3 for host:port,
// which the DNS subsystem calls as answers pass.
func (s *Stack) NoteHTTPSRecord(host string, port int, ttl time.Duration) {
	if ttl <= 0 {
		ttl = time.Minute
	}
	s.altSvc.note(net.JoinHostPort(strings.TrimSuffix(strings.ToLower(host), "."), strconv.Itoa(port)), s.now().Add(ttl))
}

// FlushDiscovery forgets every Alt-Svc and HTTPS-record advertisement, which
// a network change invalidates.
func (s *Stack) FlushDiscovery() { s.altSvc.flush() }

// AdvertisesH3 reports whether host:port advertised HTTP/3.
func (s *Stack) AdvertisesH3(authority string) bool { return s.altSvc.advertises(authority, s.now()) }

func (s *Stack) dialDatagram(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	if s.config.DialDatagram != nil {
		return s.config.DialDatagram(ctx, destination)
	}
	var dialer net.Dialer
	dialer.Timeout = 10 * time.Second
	return dialer.DialContext(ctx, "udp", destination.String())
}
