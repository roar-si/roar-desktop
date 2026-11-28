package httpstack

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The upstream side of one downstream connection.
//
// Each downstream connection gets its own transport, for three reasons the
// plan sets out. The connection the data plane dialed before the client's
// handshake (dial before handshake) is reused for the first request to the
// original destination, so the upstream 5-tuple the flow reported is the one
// that carries its traffic. Requests to the original authority are pinned to
// the address the client itself connected to — the daemon does not resolve the
// name again and land somewhere the client never chose. And the protocol
// follows the downstream: an HTTP/2 client is served over HTTP/2 upstream when
// the server offers it, an HTTP/1.1 client over HTTP/1.1, with fallback only
// before any request bytes are sent.

// UpstreamTimeout bounds the wait for a response's headers, as the reference
// proxy does.
const UpstreamTimeout = 60 * time.Second

// upstreamTLSHandshakeTimeout bounds an upstream TLS handshake.
const upstreamTLSHandshakeTimeout = 15 * time.Second

type upstream struct {
	stack *Stack
	// origin is host:port, lowercased, of the destination the client chose;
	// pinned is the address it connected to (transparent mode only).
	origin string
	pinned netip.AddrPort
	// first is the connection dialed before the client's handshake, used once
	// for the original destination.
	mu        sync.Mutex
	firstTLS  *tls.Conn
	firstRaw  net.Conn
	allowH2   bool
	transport *http.Transport
}

func newUpstream(stack *Stack, origin string, pinned netip.AddrPort, firstRaw net.Conn, firstTLS *tls.Conn, allowH2 bool) *upstream {
	u := &upstream{stack: stack, origin: strings.ToLower(origin), pinned: pinned, firstRaw: firstRaw, firstTLS: firstTLS, allowH2: allowH2}
	transport := &http.Transport{
		DialContext:            u.dialPlain,
		DialTLSContext:         u.dialTLS,
		ForceAttemptHTTP2:      allowH2,
		DisableCompression:     true,
		ResponseHeaderTimeout:  UpstreamTimeout,
		MaxIdleConnsPerHost:    16,
		IdleConnTimeout:        30 * time.Second,
		MaxResponseHeaderBytes: 64 << 10,
		ExpectContinueTimeout:  0,
	}
	if !allowH2 {
		// An empty map turns HTTP/2 off entirely for this transport.
		transport.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	u.transport = transport
	return u
}

func (u *upstream) close() {
	u.mu.Lock()
	if u.firstTLS != nil {
		_ = u.firstTLS.Close()
		u.firstTLS = nil
	}
	if u.firstRaw != nil {
		_ = u.firstRaw.Close()
		u.firstRaw = nil
	}
	u.mu.Unlock()
	u.transport.CloseIdleConnections()
}

func (u *upstream) takeFirstRaw(address string) net.Conn {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.firstRaw != nil && strings.EqualFold(address, u.origin) {
		conn := u.firstRaw
		u.firstRaw = nil
		return conn
	}
	return nil
}

func (u *upstream) takeFirstTLS(address string) *tls.Conn {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.firstTLS != nil && strings.EqualFold(address, u.origin) {
		conn := u.firstTLS
		u.firstTLS = nil
		return conn
	}
	return nil
}

func (u *upstream) dialPlain(ctx context.Context, _ string, address string) (net.Conn, error) {
	if conn := u.takeFirstRaw(address); conn != nil {
		return conn, nil
	}
	return u.dialTCP(ctx, address)
}

func (u *upstream) dialTLS(ctx context.Context, _ string, address string) (net.Conn, error) {
	if conn := u.takeFirstTLS(address); conn != nil {
		return conn, nil
	}
	raw, err := u.dialTCP(ctx, address)
	if err != nil {
		return nil, err
	}
	host, _, _ := net.SplitHostPort(address)
	conn, err := u.stack.upstreamTLS(ctx, raw, host, u.offeredALPN())
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	return conn, nil
}

func (u *upstream) offeredALPN() []string {
	if u.allowH2 {
		return []string{"h2", "http/1.1"}
	}
	return []string{"http/1.1"}
}

// dialTCP dials an authority: the pinned address for the original one, every
// resolved address in turn for any other.
func (u *upstream) dialTCP(ctx context.Context, address string) (net.Conn, error) {
	if u.pinned.IsValid() && strings.EqualFold(address, u.origin) {
		return u.stack.dial(ctx, u.pinned)
	}
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("httpstack: %q has no usable port", address)
	}
	addresses, err := u.stack.resolve(ctx, host)
	if err != nil {
		return nil, err
	}
	var failures []error
	for _, addr := range addresses {
		conn, err := u.stack.dial(ctx, netip.AddrPortFrom(addr, uint16(port)))
		if err == nil {
			return conn, nil
		}
		failures = append(failures, err)
		if ctx.Err() != nil {
			break
		}
	}
	if len(failures) == 0 {
		return nil, fmt.Errorf("httpstack: %s resolved to no address", host)
	}
	return nil, errors.Join(failures...)
}

// upstreamTLS opens TLS to a server over an established connection, verifying
// its certificate against the system's roots. Verification is never disabled
// to make an intercepted connection succeed.
func (s *Stack) upstreamTLS(ctx context.Context, raw net.Conn, serverName string, alpn []string) (*tls.Conn, error) {
	config := &tls.Config{
		RootCAs:    s.config.RootCAs,
		NextProtos: alpn,
		MinVersion: tls.VersionTLS12,
	}
	name := strings.TrimSuffix(strings.TrimPrefix(serverName, "["), "]")
	if ip := net.ParseIP(name); ip == nil && name != "" {
		config.ServerName = name
	} else if name != "" {
		// An address has no SNI; the certificate must still cover the address.
		config.ServerName = name
	}
	conn := tls.Client(raw, config)
	handshakeCtx, cancel := context.WithTimeout(ctx, upstreamTLSHandshakeTimeout)
	defer cancel()
	if err := conn.HandshakeContext(handshakeCtx); err != nil {
		return nil, err
	}
	return conn, nil
}

// upstreamResult is the server's response and what the exchange learned about
// the connection that carried it.
type upstreamResult struct {
	response  *http.Response
	tls       *ipc.TLSInfo
	server    *ipc.Endpoint
	localPort *int
	cancel    context.CancelFunc
}

// roundTrip sends one request upstream and returns once the response headers
// arrived. The response body stays open for the exchange to stream.
func (u *upstream) roundTrip(ctx context.Context, request *http.Request) (*upstreamResult, error) {
	requestCtx, cancel := context.WithCancel(ctx)
	result := &upstreamResult{cancel: cancel}
	var mu sync.Mutex
	trace := &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			mu.Lock()
			defer mu.Unlock()
			result.tls, result.server, result.localPort = connectionFacts(info.Conn, info.Reused)
		},
	}
	request = request.WithContext(httptrace.WithClientTrace(requestCtx, trace))
	response, err := u.transport.RoundTrip(request)
	if err != nil {
		cancel()
		return nil, err
	}
	mu.Lock()
	defer mu.Unlock()
	result.response = response
	if result.tls != nil {
		protocol := ipc.ProtoHTTP1
		if response.ProtoMajor == 2 {
			protocol = ipc.ProtoHTTP2
		}
		result.tls.UpstreamProtocol = &protocol
	}
	return result, nil
}

// connectionFacts reads the TLS facts, the server address and the local port
// of an upstream connection.
func connectionFacts(conn net.Conn, reused bool) (*ipc.TLSInfo, *ipc.Endpoint, *int) {
	var server *ipc.Endpoint
	var local *int
	if conn == nil {
		return nil, nil, nil
	}
	if addr, ok := conn.RemoteAddr().(*net.TCPAddr); ok {
		ip, _ := netip.AddrFromSlice(addr.IP)
		server = &ipc.Endpoint{Address: ip.Unmap().String(), Port: addr.Port}
	}
	if addr, ok := conn.LocalAddr().(*net.TCPAddr); ok {
		port := addr.Port
		local = &port
	}
	info := &ipc.TLSInfo{UpstreamReused: reused}
	if tlsConn, ok := conn.(*tls.Conn); ok {
		state := tlsConn.ConnectionState()
		version := tlsVersionName(state.Version)
		cipher := tls.CipherSuiteName(state.CipherSuite)
		info.Version = &version
		info.Cipher = &cipher
		if len(state.PeerCertificates) > 0 {
			subject := state.PeerCertificates[0].Subject.CommonName
			if subject != "" {
				info.UpstreamSubject = &subject
			}
		}
	}
	return info, server, local
}

// tlsVersionName names a version the way the reference reports it.
func tlsVersionName(version uint16) string {
	switch version {
	case tls.VersionTLS13:
		return "TLSv1.3"
	case tls.VersionTLS12:
		return "TLSv1.2"
	case tls.VersionTLS11:
		return "TLSv1.1"
	case tls.VersionTLS10:
		return "TLSv1"
	default:
		return fmt.Sprintf("0x%04x", version)
	}
}

// isTLSFailure reports an upstream certificate or handshake failure.
func isTLSFailure(err error) bool {
	if err == nil {
		return false
	}
	var verification *tls.CertificateVerificationError
	var unknown x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	var alert tls.AlertError
	var record tls.RecordHeaderError
	if errors.As(err, &verification) || errors.As(err, &unknown) || errors.As(err, &hostname) ||
		errors.As(err, &invalid) || errors.As(err, &alert) || errors.As(err, &record) {
		return true
	}
	return strings.Contains(err.Error(), "tls: ")
}

// isTimeout reports an upstream that did not answer in time.
func isTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// tlsFailureMessage is the reference's wording for an untrusted server.
func tlsFailureMessage(err error) string {
	return "Roar could not verify the server's certificate: " + err.Error()
}
