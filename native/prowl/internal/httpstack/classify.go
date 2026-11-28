package httpstack

import (
	"bytes"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"time"
)

// Protocol identification over the peek. The relay buffers a connection's
// first bytes; these functions decide when it has seen enough and what it saw:
// a complete TLS ClientHello, the start of an HTTP/1.x request, or neither —
// in which case the flow is relayed blind.

// httpMethods are the request methods the stack recognizes in a peek. An
// unknown token is not HTTP the stack can parse, so it is relayed blind.
var httpMethods = [][]byte{
	[]byte("GET "), []byte("POST "), []byte("PUT "), []byte("DELETE "), []byte("HEAD "),
	[]byte("OPTIONS "), []byte("PATCH "), []byte("CONNECT "), []byte("TRACE "),
}

// http2Preface opens a cleartext HTTP/2 connection with prior knowledge, which
// the stack relays blind rather than misreading as HTTP/1.
var http2Preface = []byte("PRI * HTTP/2.0")

// Enough reports whether the peek has seen enough to identify the protocol:
// the whole ClientHello for TLS (it may span records and segments), a method
// and a space for HTTP, any byte for anything else.
func Enough(buffered []byte) bool {
	if len(buffered) == 0 {
		return false
	}
	if buffered[0] == 0x16 {
		complete, valid := clientHelloComplete(buffered)
		return complete || !valid
	}
	if couldBeHTTP(buffered) {
		return IsHTTPRequest(buffered) || len(buffered) >= 16
	}
	return true
}

// couldBeHTTP reports whether the bytes so far are a prefix of a known method.
func couldBeHTTP(buffered []byte) bool {
	for _, method := range append(httpMethods, http2Preface) {
		n := len(buffered)
		if n > len(method) {
			n = len(method)
		}
		if bytes.Equal(buffered[:n], method[:n]) {
			return true
		}
	}
	return false
}

// IsHTTPRequest reports bytes that begin an HTTP/1.x request.
func IsHTTPRequest(buffered []byte) bool {
	if bytes.HasPrefix(buffered, http2Preface) {
		return false
	}
	for _, method := range httpMethods {
		if bytes.HasPrefix(buffered, method) {
			return true
		}
	}
	return false
}

// IsTLSClientHello reports bytes that hold a complete TLS ClientHello.
func IsTLSClientHello(buffered []byte) bool {
	complete, valid := clientHelloComplete(buffered)
	return complete && valid
}

// clientHelloComplete walks TLS handshake records and reports whether the
// first handshake message — the ClientHello — has fully arrived, and whether
// what arrived is shaped like one at all.
func clientHelloComplete(buffered []byte) (complete, valid bool) {
	var handshake []byte
	rest := buffered
	for len(rest) >= 5 {
		if rest[0] != 0x16 {
			return false, false
		}
		if rest[1] != 0x03 {
			return false, false
		}
		length := int(rest[3])<<8 | int(rest[4])
		if length == 0 || length > 1<<14+2048 {
			return false, false
		}
		if len(rest) < 5+length {
			handshake = append(handshake, rest[5:]...)
			break
		}
		handshake = append(handshake, rest[5:5+length]...)
		rest = rest[5+length:]
		if len(handshake) >= 4 {
			if handshake[0] != 0x01 {
				return false, false
			}
			need := int(handshake[1])<<16 | int(handshake[2])<<8 | int(handshake[3])
			if need > 1<<16 {
				return false, false
			}
			if len(handshake) >= 4+need {
				return true, true
			}
		}
	}
	if len(handshake) >= 1 && handshake[0] != 0x01 {
		return false, false
	}
	return false, true
}

// ClientHello is what the stack needs from a ClientHello to choose a leaf and
// an upstream.
type ClientHello struct {
	ServerName string
	ALPN       []string
	// ECH reports an encrypted ClientHello extension: the visible server
	// name is the outer, public one.
	ECH bool
}

// errHelloRead stops the parse once the ClientHello is in hand.
var errHelloRead = errors.New("httpstack: client hello read")

// ParseClientHello reads a complete ClientHello with the standard library's own
// parser: a TLS server is run over the buffered bytes and stopped as soon as it
// has parsed the hello, so the stack never maintains a TLS parser of its own.
func ParseClientHello(buffered []byte) (ClientHello, error) {
	if !IsTLSClientHello(buffered) {
		return ClientHello{}, errors.New("httpstack: the bytes are not a complete TLS ClientHello")
	}
	var hello ClientHello
	got := false
	config := &tls.Config{
		GetConfigForClient: func(info *tls.ClientHelloInfo) (*tls.Config, error) {
			hello.ServerName = info.ServerName
			hello.ALPN = append([]string(nil), info.SupportedProtos...)
			for _, extension := range info.Extensions {
				if extension == 0xfe0d {
					hello.ECH = true
				}
			}
			got = true
			return nil, errHelloRead
		},
	}
	conn := &replayConn{reader: bytes.NewReader(buffered)}
	server := tls.Server(conn, config)
	_ = server.SetDeadline(time.Now().Add(time.Second))
	err := server.Handshake()
	if got {
		return hello, nil
	}
	if err == nil {
		err = errors.New("httpstack: the ClientHello could not be read")
	}
	return ClientHello{}, err
}

// replayConn feeds buffered bytes to a TLS server and discards what it writes.
type replayConn struct {
	reader *bytes.Reader
}

func (c *replayConn) Read(p []byte) (int, error) {
	if c.reader.Len() == 0 {
		return 0, io.EOF
	}
	return c.reader.Read(p)
}
func (c *replayConn) Write(p []byte) (int, error)      { return len(p), nil }
func (c *replayConn) Close() error                     { return nil }
func (c *replayConn) LocalAddr() net.Addr              { return &net.TCPAddr{} }
func (c *replayConn) RemoteAddr() net.Addr             { return &net.TCPAddr{} }
func (c *replayConn) SetDeadline(time.Time) error      { return nil }
func (c *replayConn) SetReadDeadline(time.Time) error  { return nil }
func (c *replayConn) SetWriteDeadline(time.Time) error { return nil }

// prefixedConn replays bytes the peek already read before reading the
// connection itself.
type prefixedConn struct {
	net.Conn
	prefix []byte
}

// WithPrefix returns conn with prefix read first.
func WithPrefix(conn net.Conn, prefix []byte) net.Conn {
	if len(prefix) == 0 {
		return conn
	}
	return &prefixedConn{Conn: conn, prefix: append([]byte(nil), prefix...)}
}

func (c *prefixedConn) Read(p []byte) (int, error) {
	if len(c.prefix) > 0 {
		n := copy(p, c.prefix)
		c.prefix = c.prefix[n:]
		return n, nil
	}
	return c.Conn.Read(p)
}

// CloseWrite half-closes the underlying connection when it supports it.
func (c *prefixedConn) CloseWrite() error {
	if closer, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return closer.CloseWrite()
	}
	return nil
}
