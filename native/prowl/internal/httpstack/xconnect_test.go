package httpstack

import (
	"bytes"
	"crypto/tls"
	"encoding/binary"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"

	"roar.app/prowl/internal/ipc"
)

// TestWebSocketOverHTTP2ExtendedConnect drives RFC 8441 by hand: inside a
// decrypted tunnel, an HTTP/2 client sees SETTINGS_ENABLE_CONNECT_PROTOCOL,
// opens a WebSocket with an extended CONNECT, exchanges a message with a real
// WebSocket server behind Roar, and the flow records it as a tapped WebSocket.
func TestWebSocketOverHTTP2ExtendedConnect(t *testing.T) {
	// The HTTP/2 server reads GODEBUG once, before any code runs, so the test
	// runs itself in a process started the way every launcher starts the
	// daemon.
	if !ExtendedConnectEnabled() {
		command := exec.Command(os.Args[0], "-test.run", "^TestWebSocketOverHTTP2ExtendedConnect$", "-test.count", "1")
		command.Env = append(os.Environ(), "GODEBUG="+ExtendedConnectGODEBUG)
		output, err := command.CombinedOutput()
		if err != nil {
			t.Fatalf("the test, started with GODEBUG=%s: %v\n%s", ExtendedConnectGODEBUG, err, output)
		}
		if !strings.Contains(string(output), "PASS") {
			t.Fatalf("the child run did not pass:\n%s", output)
		}
		return
	}
	// An origin that speaks HTTP/2, which is when a browser opens RFC 8441
	// WebSockets: Roar's client side follows the protocol the origin chose.
	upstream, roots := tlsUpstream(t, websocketEcho(t), true)
	h := newHarness(t, harnessOptions{roots: roots})
	authority := strings.TrimPrefix(upstream.URL, "https://")
	raw, reader := h.rawConnect(authority)
	conn := tls.Client(&bufferedConn{Conn: raw, reader: reader}, &tls.Config{
		RootCAs:    h.authority.Pool(),
		ServerName: "127.0.0.1",
		NextProtos: []string{"h2"},
	})
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	if err := conn.Handshake(); err != nil {
		t.Fatalf("TLS through the tunnel: %v", err)
	}
	if conn.ConnectionState().NegotiatedProtocol != "h2" {
		t.Fatalf("negotiated %q, want h2", conn.ConnectionState().NegotiatedProtocol)
	}

	if _, err := conn.Write([]byte(http2.ClientPreface)); err != nil {
		t.Fatal(err)
	}
	framer := http2.NewFramer(conn, conn)
	framer.ReadMetaHeaders = hpack.NewDecoder(4096, nil)
	if err := framer.WriteSettings(); err != nil {
		t.Fatal(err)
	}

	// The server's SETTINGS must advertise extended CONNECT.
	advertised := false
	for settled := false; !settled; {
		frame, err := framer.ReadFrame()
		if err != nil {
			t.Fatalf("reading the server's settings: %v", err)
		}
		if settings, ok := frame.(*http2.SettingsFrame); ok && !settings.IsAck() {
			if value, ok := settings.Value(http2.SettingEnableConnectProtocol); ok && value == 1 {
				advertised = true
			}
			if err := framer.WriteSettingsAck(); err != nil {
				t.Fatal(err)
			}
			settled = true
		}
	}
	if !advertised {
		t.Fatal("the HTTP/2 server did not advertise SETTINGS_ENABLE_CONNECT_PROTOCOL")
	}

	var block bytes.Buffer
	encoder := hpack.NewEncoder(&block)
	for _, field := range []hpack.HeaderField{
		{Name: ":method", Value: "CONNECT"},
		{Name: ":protocol", Value: "websocket"},
		{Name: ":scheme", Value: "https"},
		{Name: ":path", Value: "/over-h2"},
		{Name: ":authority", Value: authority},
		{Name: "sec-websocket-version", Value: "13"},
	} {
		_ = encoder.WriteField(field)
	}
	if err := framer.WriteHeaders(http2.HeadersFrameParam{StreamID: 1, BlockFragment: block.Bytes(), EndHeaders: true}); err != nil {
		t.Fatal(err)
	}

	// The answer is 200 on the stream; then the stream carries frames.
	status := ""
	for status == "" {
		frame, err := framer.ReadFrame()
		if err != nil {
			t.Fatalf("reading the CONNECT answer: %v; events: %s", err, describeEvents(h.recorder.snapshot()))
		}
		if headers, ok := frame.(*http2.MetaHeadersFrame); ok && headers.StreamID == 1 {
			status = headers.PseudoValue("status")
		}
		if reset, ok := frame.(*http2.RSTStreamFrame); ok {
			t.Fatalf("the stream was reset: %v", reset.ErrCode)
		}
	}
	if status != "200" {
		t.Fatalf("the extended CONNECT was answered %s, want 200", status)
	}

	// A masked client text frame, as RFC 6455 requires.
	message := []byte("over two")
	mask := [4]byte{1, 2, 3, 4}
	frame := []byte{0x81, 0x80 | byte(len(message))}
	frame = append(frame, mask[:]...)
	for index, octet := range message {
		frame = append(frame, octet^mask[index%4])
	}
	if err := framer.WriteData(1, false, frame); err != nil {
		t.Fatal(err)
	}

	var received []byte
	want := "echo: over two"
	for len(received) < 2+len(want) {
		next, err := framer.ReadFrame()
		if err != nil {
			t.Fatalf("reading the echo: %v", err)
		}
		if data, ok := next.(*http2.DataFrame); ok && data.StreamID == 1 {
			received = append(received, data.Data()...)
			_ = framer.WriteWindowUpdate(0, uint32(len(data.Data())))
			_ = framer.WriteWindowUpdate(1, uint32(len(data.Data())))
		}
	}
	if received[0] != 0x81 || int(received[1]) != len(want) || string(received[2:2+len(want)]) != want {
		t.Fatalf("the server's frame was % x", received)
	}

	// Closing the stream ends the WebSocket and its flow.
	closeFrame := []byte{0x88, 0x82}
	closeFrame = append(closeFrame, mask[:]...)
	code := make([]byte, 2)
	binary.BigEndian.PutUint16(code, 1000)
	for index, octet := range code {
		closeFrame = append(closeFrame, octet^mask[index%4])
	}
	_ = framer.WriteData(1, true, closeFrame)

	start, finish := h.recorder.finishedURL(t, "/over-h2")
	if start.Protocol != ipc.ProtoHTTP2 || start.Method != "CONNECT" || !finish.WebSocket {
		t.Fatalf("start = %+v finish = %+v", start, finish)
	}
	for _, header := range start.RequestHeaders {
		if header.Name == ":protocol" {
			t.Fatal("the :protocol pseudo-header was recorded as a request header")
		}
	}
	sawMessage := false
	for _, event := range h.recorder.snapshot() {
		for _, recorded := range event.Messages {
			if strings.Contains(recorded.Text, "over two") {
				sawMessage = true
			}
		}
		if event.Finish != nil {
			for _, recorded := range event.Finish.Messages {
				if strings.Contains(recorded.Text, "over two") {
					sawMessage = true
				}
			}
		}
	}
	if !sawMessage {
		t.Fatalf("the WebSocket message was not tapped; events: %s", describeEvents(h.recorder.snapshot()))
	}
}
