// Package relay connects the host to Roar and moves bytes both ways. The
// connection is a Windows named pipe or a Unix socket; after a short token
// handshake everything on it is native-messaging framing, relayed verbatim.
package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"time"

	"roar.app/bridge/internal/wire"
)

// ProtocolVersion must match Roar's and the extension's protocol version.
const ProtocolVersion = 1

// HandshakeTimeout bounds one exchange with Roar.
const HandshakeTimeout = 10 * time.Second

// Welcome is Roar's acceptance of the host.
type Welcome struct {
	Type       string `json:"type"`
	Protocol   int    `json:"protocol"`
	AppVersion string `json:"appVersion,omitempty"`
}

// Hello is what the host sends first: who it is, which extension origin
// Chrome said it serves, and the token from Roar's discovery file — so both
// ends hold something the other can check.
type Hello struct {
	Type        string `json:"type"`
	Protocol    int    `json:"protocol"`
	HostVersion string `json:"hostVersion,omitempty"`
	Origin      string `json:"origin"`
	Token       string `json:"token,omitempty"`
	PID         int    `json:"pid,omitempty"`
}

// Dial connects to Roar's endpoint: a named pipe on Windows, a Unix socket
// elsewhere. The path is whatever the discovery file named.
func Dial(ctx context.Context, endpoint string) (net.Conn, error) {
	if endpoint == "" {
		return nil, errors.New("Roar did not name a bridge endpoint")
	}
	var dialer net.Dialer
	if len(endpoint) > 4 && endpoint[:4] == `\\.\` {
		return dialPipe(ctx, endpoint)
	}
	return dialer.DialContext(ctx, "unix", endpoint)
}

// Handshake introduces the host to Roar and waits for the welcome. An error
// here carries Roar's own reason when it sent one. The handshake frames are
// the first two messages of the bridge's framing, like everything after them.
func Handshake(conn net.Conn, hello Hello) (Welcome, error) {
	if err := conn.SetDeadline(time.Now().Add(HandshakeTimeout)); err != nil {
		return Welcome{}, err
	}
	defer conn.SetDeadline(time.Time{}) // the relay itself has no deadline
	payload, err := json.Marshal(hello)
	if err != nil {
		return Welcome{}, err
	}
	if err := wire.WriteMessage(conn, payload); err != nil {
		return Welcome{}, fmt.Errorf("Roar did not accept the handshake: %w", err)
	}
	replyBytes, err := wire.ReadMessage(conn)
	if err != nil {
		return Welcome{}, fmt.Errorf("Roar did not answer the handshake: %w", err)
	}
	var reply struct {
		Type  string `json:"type"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(replyBytes, &reply); err != nil {
		return Welcome{}, fmt.Errorf("Roar answered the handshake with something that is not JSON: %w", err)
	}
	switch reply.Type {
	case "host-welcome":
		return Welcome{Type: reply.Type, Protocol: ProtocolVersion}, nil
	case "host-bye":
		return Welcome{}, fmt.Errorf("Roar refused the bridge: %s", reply.Error)
	default:
		return Welcome{}, fmt.Errorf("Roar answered the handshake with %q", reply.Type)
	}
}

// Relay copies both directions until either side ends. It returns the first
// error; an ordinary end (Chrome or Roar went away, stdin closed) surfaces as
// a nil error because io.Copy reports EOF as success. When one side ends the
// other's stream is closed too, so a host whose Roar has quit does not sit
// holding a native-messaging port that can never work again: Chrome sees the
// port end and the extension can reconnect once Roar is back.
func Relay(conn net.Conn, stdin io.Reader, stdout io.Writer) error {
	done := make(chan error, 2)
	go func() {
		_, err := io.Copy(conn, stdin)
		if err == nil {
			conn.Close() // stdin ended: Roar must learn the extension is gone
		}
		done <- err
	}()
	go func() {
		_, err := io.Copy(stdout, conn)
		done <- err
	}()
	first := <-done
	conn.Close()
	// Unblock the copy that is still waiting on the other stream.
	if closer, ok := stdin.(io.Closer); ok {
		_ = closer.Close()
	}
	if closer, ok := stdout.(io.Closer); ok {
		_ = closer.Close()
	}
	<-done
	return first
}
