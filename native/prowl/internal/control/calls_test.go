package control

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

func callHarness(t *testing.T) *harness {
	t.Helper()
	return newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
}

// authenticatedClient connects the production Go client and completes the
// handshake, with handler answering the daemon's requests.
func authenticatedClient(t *testing.T, h *harness, handler RequestHandler) *Client {
	t.Helper()
	client := NewClient(h.listener.connect())
	t.Cleanup(func() { client.Close() })
	client.HandleRequests(handler)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := client.Hello(ctx, testToken, "test"); err != nil {
		t.Fatalf("hello: %v", err)
	}
	return client
}

func waitForControlPlane(t *testing.T, server *Server) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !server.HasControlPlane() {
		if time.Now().After(deadline) {
			t.Fatal("the authenticated connection never registered")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestCallReachesTheControlPlaneAndDecodesItsAnswer(t *testing.T) {
	h := callHarness(t)
	authenticatedClient(t, h, func(method string, params json.RawMessage) (any, *wire.Error) {
		if method != MethodLeaf {
			return nil, wire.UnknownMethod(method)
		}
		var request ipc.LeafRequest
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("bad leaf request")
		}
		return ipc.LeafResult{Certificate: "cert for " + request.Host, Key: "key", SPKI: "spki", ExpiresAt: 99, Serial: "01"}, nil
	})
	waitForControlPlane(t, h.server)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var leaf ipc.LeafResult
	if err := h.server.Call(ctx, MethodLeaf, ipc.LeafRequest{Host: "example.com"}, &leaf); err != nil {
		t.Fatalf("Call: %v", err)
	}
	if leaf.Certificate != "cert for example.com" || leaf.ExpiresAt != 99 {
		t.Fatalf("leaf = %+v", leaf)
	}
}

func TestCallCarriesTheControlPlanesRefusal(t *testing.T) {
	h := callHarness(t)
	authenticatedClient(t, h, func(string, json.RawMessage) (any, *wire.Error) {
		return nil, wire.Errorf(wire.ErrCaUnavailable, "The authority is not ready.")
	})
	waitForControlPlane(t, h.server)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := h.server.Call(ctx, MethodLeaf, ipc.LeafRequest{Host: "example.com"}, nil)
	var rpcErr *wire.Error
	if !errors.As(err, &rpcErr) || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrCaUnavailable {
		t.Fatalf("err = %v, want E_CA_UNAVAILABLE", err)
	}
}

func TestCallWithoutAControlPlaneFailsAtOnce(t *testing.T) {
	h := callHarness(t)
	// A connected but unauthenticated peer is not a control plane.
	newTestClient(t, h.listener.connect())
	err := h.server.Call(context.Background(), MethodLeaf, ipc.LeafRequest{Host: "example.com"}, nil)
	if !errors.Is(err, ErrNoControlPlane) {
		t.Fatalf("err = %v, want ErrNoControlPlane", err)
	}
}

func TestCallIsAbandonedWhenTheConnectionCloses(t *testing.T) {
	h := callHarness(t)
	release := make(chan struct{})
	client := authenticatedClient(t, h, func(string, json.RawMessage) (any, *wire.Error) {
		<-release
		return ipc.LeafResult{}, nil
	})
	defer close(release)
	waitForControlPlane(t, h.server)
	result := make(chan error, 1)
	go func() {
		result <- h.server.Call(context.Background(), MethodLeaf, ipc.LeafRequest{Host: "example.com"}, nil)
	}()
	time.Sleep(50 * time.Millisecond)
	client.Close()
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("a call whose connection closed reported success")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the call did not end when its connection closed")
	}
}

func TestCallHonoursItsDeadline(t *testing.T) {
	h := callHarness(t)
	release := make(chan struct{})
	defer close(release)
	authenticatedClient(t, h, func(string, json.RawMessage) (any, *wire.Error) {
		<-release
		return ipc.LeafResult{}, nil
	})
	waitForControlPlane(t, h.server)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := h.server.Call(ctx, MethodLeaf, ipc.LeafRequest{Host: "slow.test"}, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the deadline", err)
	}
}

func TestCallGoesToTheNewestControlPlane(t *testing.T) {
	h := callHarness(t)
	authenticatedClient(t, h, func(string, json.RawMessage) (any, *wire.Error) {
		return ipc.LeafResult{Serial: "old"}, nil
	})
	waitForControlPlane(t, h.server)
	authenticatedClient(t, h, func(string, json.RawMessage) (any, *wire.Error) {
		return ipc.LeafResult{Serial: "new"}, nil
	})
	deadline := time.Now().Add(5 * time.Second)
	for h.server.AuthenticatedConnections() < 2 {
		if time.Now().After(deadline) {
			t.Fatal("the second connection never authenticated")
		}
		time.Sleep(5 * time.Millisecond)
	}
	var leaf ipc.LeafResult
	if err := h.server.Call(context.Background(), MethodLeaf, ipc.LeafRequest{Host: "a"}, &leaf); err != nil {
		t.Fatalf("Call: %v", err)
	}
	if leaf.Serial != "new" {
		t.Fatalf("the call reached the %q control plane, want the newest", leaf.Serial)
	}
}

func TestAnAnswerOnAnUnauthenticatedConnectionIsIgnored(t *testing.T) {
	h := callHarness(t)
	client := newTestClient(t, h.listener.connect())
	// An answer to an id the daemon never sent must not crash or reach anyone,
	// and the connection keeps working.
	frame, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": "d1", "result": map[string]any{}})
	if err := wire.WriteFrame(client.conn, frame); err != nil {
		t.Fatalf("write: %v", err)
	}
	if _, rpcErr := client.call(t, MethodHello, ipc.HelloParams{Protocol: wire.ProtocolVersion, ClientVersion: "1", Token: testToken}); rpcErr != nil {
		t.Fatalf("hello after a stray answer: %v", rpcErr)
	}
}
