package httpstack

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/ipc"
)

// The explicit proxy listener: proxy mode's capture path, and the daemon's
// replacement for the control plane's legacy loopback proxy. It accepts
// absolute-form requests and CONNECT tunnels on loopback only, terminates TLS
// inside a tunnel exactly as the transparent path does, and records every
// exchange through the same stack.

const (
	connectPeekTimeout = 10 * time.Second
	connectPeekLimit   = 64 << 10
)

var (
	connectBracketed = regexp.MustCompile(`^\[([^\]]+)\]:(\d+)$`)
	connectPlain     = regexp.MustCompile(`^([^:]+):(\d+)$`)
	connectHostOnly  = regexp.MustCompile(`^\[([^\]]+)\]$|^([^:]+)$`)
)

// ProxyListener is a running explicit proxy.
type ProxyListener struct {
	stack    *Stack
	listener net.Listener
	server   *http.Server
	port     int
	host     string

	sharedOnce sync.Once
	shared     *upstream
	done       chan struct{}
}

// ListenProxy starts the explicit proxy on a loopback address. Port 0 takes a
// free port; Port reports the one in use.
func (s *Stack) ListenProxy(host string, port int) (*ProxyListener, error) {
	switch host {
	case "127.0.0.1", "::1":
	default:
		return nil, fmt.Errorf("httpstack: the proxy may only listen on loopback, not %q", host)
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return nil, fmt.Errorf("The proxy could not listen on %s: %w", net.JoinHostPort(host, strconv.Itoa(port)), err)
	}
	proxy := &ProxyListener{stack: s, listener: listener, host: host, port: listener.Addr().(*net.TCPAddr).Port, done: make(chan struct{})}
	proxy.server = &http.Server{
		Handler:           proxy,
		ReadHeaderTimeout: 2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          log.New(io.Discard, "", 0),
		BaseContext:       func(net.Listener) context.Context { return s.ctx },
	}
	go func() {
		defer close(proxy.done)
		_ = proxy.server.Serve(listener)
	}()
	s.logger.Info("httpstack: proxy listening", "address", listener.Addr().String())
	return proxy, nil
}

// Port is the port the proxy accepts on.
func (p *ProxyListener) Port() int { return p.port }

// Host is the address the proxy accepts on.
func (p *ProxyListener) Host() string { return p.host }

// Close stops accepting and ends every connection.
func (p *ProxyListener) Close() error {
	err := p.server.Close()
	<-p.done
	if p.shared != nil {
		p.shared.close()
	}
	return err
}

func (p *ProxyListener) sharedUpstream() *upstream {
	p.sharedOnce.Do(func() { p.shared = newUpstream(p.stack, "", netip.AddrPort{}, nil, nil, false) })
	return p.shared
}

func (p *ProxyListener) client(r *http.Request) netip.AddrPort {
	addr, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil {
		return netip.AddrPort{}
	}
	return netip.AddrPortFrom(addr.Addr().Unmap(), addr.Port())
}

// ServeHTTP answers one proxy request.
func (p *ProxyListener) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodConnect {
		p.connect(w, r)
		return
	}
	session := &session{
		stack:     p.stack,
		conn:      Connection{Source: ipc.SourceProxy, Client: p.client(r)},
		scheme:    "http",
		protocol:  ipc.ProtoHTTP1,
		shared:    p.sharedUpstream,
		proxyPort: p.port,
	}
	session.ServeHTTP(w, r)
}

// connect opens a CONNECT tunnel: TLS inside it is intercepted like any other,
// anything else is relayed blind.
func (p *ProxyListener) connect(w http.ResponseWriter, r *http.Request) {
	raw := r.RequestURI
	var host string
	port := 0
	if match := connectBracketed.FindStringSubmatch(raw); match != nil {
		host, port = match[1], atoi(match[2])
	} else if match := connectPlain.FindStringSubmatch(raw); match != nil {
		host, port = match[1], atoi(match[2])
	} else if match := connectHostOnly.FindStringSubmatch(raw); match != nil {
		host, port = match[1]+match[2], 443
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "This connection cannot carry a tunnel.", http.StatusInternalServerError)
		return
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	if host == "" || port < 1 || port > 65535 {
		_, _ = io.WriteString(conn, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
		return
	}
	if port == p.port && isLoopbackName(host) {
		_, _ = io.WriteString(conn, "HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\n")
		return
	}
	if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	var pending []byte
	if n := buffered.Reader.Buffered(); n > 0 {
		pending, _ = buffered.Reader.Peek(n)
		pending = append([]byte(nil), pending...)
	}
	connection := Connection{Source: ipc.SourceProxy, Client: p.client(r), Host: host, Port: port}
	if addr, err := netip.ParseAddr(host); err == nil {
		connection.Destination = netip.AddrPortFrom(addr.Unmap(), uint16(port))
	}
	stack := p.stack
	peek := pending
	if !stack.Settings().Decrypt {
		p.tunnel(conn, peek, connection, Outcome{Scheme: "https", Host: host, Reason: "HTTPS decryption is off."})
		return
	}
	if len(peek) == 0 || (peek[0] == 0x16 && !Enough(peek)) {
		more, err := flow.Peek(WithPrefix(conn, peek), connectPeekLimit, connectPeekTimeout, Enough)
		if err != nil && len(more) == 0 {
			return
		}
		peek = more
	}
	if len(peek) == 0 {
		return
	}
	if peek[0] != 0x16 {
		stack.diagnostic(ipc.LevelInfo, "capture", host, fmt.Sprintf("The CONNECT tunnel to %s did not begin with TLS, so it was passed through without inspection.", net.JoinHostPort(host, strconv.Itoa(port))))
		p.tunnel(conn, peek, connection, Outcome{Host: host, Reason: "The tunnel did not begin with TLS."})
		return
	}
	outcome, err := stack.serveTLS(r.Context(), WithPrefix(conn, peek), peek, connection)
	if errors.Is(err, ErrPassthrough) {
		p.tunnel(conn, peek, connection, outcome)
	}
}

// tunnel relays a CONNECT tunnel blind and records it as a passthrough flow.
func (p *ProxyListener) tunnel(conn net.Conn, peek []byte, connection Connection, outcome Outcome) {
	stack := p.stack
	id := stack.newFlowID()
	host := connection.Host
	authority := net.JoinHostPort(host, strconv.Itoa(connection.Port))
	client := ipc.Endpoint{}
	if connection.Client.IsValid() {
		client = ipc.Endpoint{Address: connection.Client.Addr().String(), Port: int(connection.Client.Port())}
	}
	scheme := outcome.Scheme
	url := ""
	if scheme == "https" {
		url = "https://" + authorityForURL(host, connection.Port, 443) + "/"
	}
	stack.emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: &ipc.FlowStart{
		ID: id, Source: ipc.SourceProxy, Protocol: ipc.ProtoTCP, Transport: ipc.TransportTCP, Scheme: scheme, URL: url,
		Host: host, Port: connection.Port, Client: client, Server: ipc.Endpoint{Address: host, Port: connection.Port},
		StartedAt: stack.now().UnixMilli(), Inspection: ipc.InspectionPassthrough,
	}})
	if stack.config.Attribute != nil && connection.Client.IsValid() {
		stack.config.Attribute(id, connection.Client)
	}
	finish := ipc.FlowFinish{ID: id, RequestHeaders: []ipc.Header{}, ResponseHeaders: []ipc.Header{}, Rules: []string{}, RuleTrace: []ipc.RuleTraceEntry{}, Messages: []ipc.Message{}}
	defer func() {
		finish.EndedAt = stack.now().UnixMilli()
		stack.emit(ipc.Event{Type: ipc.EventFlowFinished, Finish: &finish})
	}()
	ctx, cancel := context.WithTimeout(stack.ctx, 10*time.Second)
	upstream, err := newUpstream(stack, "", netip.AddrPort{}, nil, nil, false).dialTCP(ctx, authority)
	cancel()
	if err != nil {
		message := fmt.Sprintf("Roar could not reach %s: %s", authority, err)
		finish.Error = &message
		return
	}
	defer upstream.Close()
	if !stack.track(conn) {
		return
	}
	defer stack.untrack(conn)
	if local, ok := upstream.LocalAddr().(*net.TCPAddr); ok {
		port := local.Port
		finish.UpstreamLocalPort = &port
	}
	if remote, ok := upstream.RemoteAddr().(*net.TCPAddr); ok {
		ip, _ := netip.AddrFromSlice(remote.IP)
		finish.Server = &ipc.Endpoint{Address: ip.Unmap().String(), Port: remote.Port}
	}
	if len(peek) > 0 {
		if _, err := upstream.Write(peek); err != nil {
			message := err.Error()
			finish.Error = &message
			return
		}
	}
	outcomeRelay := flow.Relay(stack.ctx, conn, upstream, 5*time.Minute)
	finish.RequestBytes = int64(len(peek)) + outcomeRelay.Sent
	finish.ResponseBytes = outcomeRelay.Received
	if outcomeRelay.Err != nil {
		message := outcomeRelay.Err.Error()
		finish.Error = &message
	}
}

func authorityForURL(host string, port, defaultPort int) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	if port == defaultPort {
		return host
	}
	return host + ":" + strconv.Itoa(port)
}

func isLoopbackName(host string) bool {
	switch strings.ToLower(strings.Trim(host, "[]")) {
	case "127.0.0.1", "localhost", "::1":
		return true
	}
	return false
}

func atoi(value string) int {
	n, err := strconv.Atoi(value)
	if err != nil {
		return 0
	}
	return n
}
