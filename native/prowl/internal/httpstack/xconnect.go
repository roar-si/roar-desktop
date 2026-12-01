package httpstack

import (
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
)

// RFC 8441 — WebSockets over HTTP/2 — needs the server to advertise
// SETTINGS_ENABLE_CONNECT_PROTOCOL and to accept a CONNECT carrying
// :protocol. Go's HTTP/2 server (net/http's, which x/net/http2.Server runs
// on) implements both but keeps them off unless the process starts with
// GODEBUG containing http2xconnect=1, read once at package initialisation —
// no code in the process can turn it on later. Every launcher of the daemon
// sets it (ExtendedConnectGODEBUG): the service definitions on all three
// platforms, the per-account engine's spawn, and the tests. Roar's handler
// answers the extended CONNECT (session.ServeHTTP routes it to the same
// WebSocket path as HTTP/3's RFC 9220). A daemon started without it never
// advertises the setting, so browsers keep opening WebSockets over HTTP/1.1
// — still captured, by the same path.

// ExtendedConnectGODEBUG is the GODEBUG setting every launcher passes.
const ExtendedConnectGODEBUG = "http2xconnect=1"

// ExtendedConnectEnabled reports whether this process started with it.
func ExtendedConnectEnabled() bool {
	return strings.Contains(os.Getenv("GODEBUG"), ExtendedConnectGODEBUG)
}

// extendedConnectWebSocket reports whether a request is an RFC 8441 or RFC
// 9220 WebSocket: a CONNECT whose :protocol is websocket. HTTP/2 carries the
// pseudo-header in the request's header map; HTTP/3 in its Proto.
func extendedConnectWebSocket(protocol string, r *http.Request) bool {
	if r.Method != http.MethodConnect {
		return false
	}
	switch protocol {
	case ipc.ProtoHTTP2:
		return strings.EqualFold(r.Header.Get(":protocol"), "websocket")
	case ipc.ProtoHTTP3:
		return strings.EqualFold(r.Proto, "websocket")
	}
	return false
}

// h2StreamConn presents an HTTP/2 extended CONNECT stream as the connection
// the WebSocket splice reads and writes: the request body is the client's
// direction, the response body the server's, flushed with every write.
type h2StreamConn struct {
	body interface {
		Read([]byte) (int, error)
		Close() error
	}
	writer     http.ResponseWriter
	controller *http.ResponseController
	mu         sync.Mutex
	once       sync.Once
}

func newH2StreamConn(w http.ResponseWriter, r *http.Request) *h2StreamConn {
	return &h2StreamConn{body: r.Body, writer: w, controller: http.NewResponseController(w)}
}

func (c *h2StreamConn) Read(b []byte) (int, error) { return c.body.Read(b) }

func (c *h2StreamConn) Write(b []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	n, err := c.writer.Write(b)
	if err != nil {
		return n, err
	}
	return n, c.controller.Flush()
}

// CloseWrite has nothing to send: the stream's end is the handler returning,
// which follows the splice.
func (c *h2StreamConn) CloseWrite() error { return nil }

func (c *h2StreamConn) Close() error {
	c.once.Do(func() { _ = c.body.Close() })
	return nil
}

func (c *h2StreamConn) LocalAddr() net.Addr  { return &net.TCPAddr{} }
func (c *h2StreamConn) RemoteAddr() net.Addr { return &net.TCPAddr{} }

func (c *h2StreamConn) SetDeadline(t time.Time) error {
	_ = c.controller.SetReadDeadline(t)
	return c.controller.SetWriteDeadline(t)
}
func (c *h2StreamConn) SetReadDeadline(t time.Time) error  { return c.controller.SetReadDeadline(t) }
func (c *h2StreamConn) SetWriteDeadline(t time.Time) error { return c.controller.SetWriteDeadline(t) }
