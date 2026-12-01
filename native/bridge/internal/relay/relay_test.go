package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"testing"
	"time"

	"roar.app/bridge/internal/wire"
)

func TestHandshake(t *testing.T) {
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()

	go func() {
		raw, err := wire.ReadMessage(server)
		if err != nil {
			t.Error(err)
			return
		}
		var hello Hello
		if err := json.Unmarshal(raw, &hello); err != nil {
			t.Error(err)
			return
		}
		if hello.Type != "host-hello" || hello.Protocol != ProtocolVersion || hello.Origin == "" {
			t.Errorf("unexpected hello: %+v", hello)
		}
		if err := wire.WriteMessage(server, []byte(`{"type":"host-welcome","protocol":1,"appVersion":"1.0.0"}`)); err != nil {
			t.Error(err)
		}
	}()

	welcome, err := Handshake(client, Hello{Type: "host-hello", Protocol: ProtocolVersion, Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"})
	if err != nil {
		t.Fatalf("Handshake: %v", err)
	}
	if welcome.Protocol != ProtocolVersion {
		t.Fatalf("welcome: %+v", welcome)
	}
}

func TestHandshakeRefusal(t *testing.T) {
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()

	go func() {
		if _, err := wire.ReadMessage(server); err != nil {
			return
		}
		if err := wire.WriteMessage(server, []byte(`{"type":"host-bye","error":"unknown token"}`)); err != nil {
			return
		}
	}()

	_, err := Handshake(client, Hello{Type: "host-hello", Protocol: ProtocolVersion, Origin: "x"})
	if err == nil || err.Error() != "Roar refused the bridge: unknown token" {
		t.Fatalf("a refusal came back as %v", err)
	}
}

func TestHandshakeTimesOut(t *testing.T) {
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()
	go func() {
		_, _ = io.Copy(io.Discard, server)
	}()

	started := time.Now()
	if _, err := Handshake(client, Hello{Type: "host-hello", Protocol: ProtocolVersion, Origin: "x"}); err == nil {
		t.Fatal("a silent Roar passed the handshake")
	} else if elapsed := time.Since(started); elapsed < HandshakeTimeout/2 {
		t.Fatalf("the handshake gave up after %v", elapsed)
	}
}

func TestRelayMovesBytesBothWays(t *testing.T) {
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()

	fromHost := bytes.Repeat([]byte("extension-to-roar"), 1000)
	toHost := bytes.Repeat([]byte("roar-to-extension"), 1000)
	out := &bytes.Buffer{}

	// stdin is a pipe so the relay keeps running while the Roar direction is exercised.
	stdinRead, stdinWrite := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- Relay(client, stdinRead, out) }()

	if _, err := stdinWrite.Write(fromHost); err != nil {
		t.Fatalf("writing to stdin: %v", err)
	}
	if _, err := io.ReadFull(server, make([]byte, len(fromHost))); err != nil {
		t.Fatalf("reading what the extension sent: %v", err)
	}
	if _, err := server.Write(toHost); err != nil {
		t.Fatalf("writing to the host: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for out.Len() < len(toHost) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if out.Len() != len(toHost) {
		t.Fatalf("the relay delivered %d of %d bytes", out.Len(), len(toHost))
	}
	if err := stdinWrite.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("Relay: %v", err)
	}
}

func TestDialRefusesEmptyEndpoint(t *testing.T) {
	if _, err := Dial(context.Background(), ""); err == nil {
		t.Fatal("an empty endpoint was accepted")
	}
}
