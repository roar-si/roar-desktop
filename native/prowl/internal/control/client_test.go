package control

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// clientFixture serves the real endpoint on this platform — a Unix socket or a
// named pipe — with the method table a client exercises. The in-memory harness
// in server_test.go covers dispatch; this covers the dial, the framing and the
// peer check that only the operating system can run.
type clientFixture struct {
	endpoint string
	token    string
	serveErr chan error
	stop     context.CancelFunc
	served   chan struct{}
}

func newClientFixture(t *testing.T) *clientFixture {
	t.Helper()
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	endpoint := Endpoint{Path: testEndpoint(t), Peers: policy}
	token, err := GenerateToken()
	if err != nil {
		t.Fatalf("generating a token: %v", err)
	}
	tokens := NewTokenSet([]byte(token))
	methods := []Method{
		{Name: MethodHello, Handle: helloHandler(tokens, wire.ProtocolVersion)},
		{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
			return ipc.StatusResult{State: ipc.StateIdle}, nil
		}},
		{Name: "system.refuse", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
			return nil, wire.Errorf(wire.ErrUnavailable, "This build cannot do that.")
		}},
	}
	server, err := NewServer(tokens, methods, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("building the server: %v", err)
	}
	listener, err := Listen(endpoint)
	if err != nil {
		t.Fatalf("listening on %s: %v", endpoint.Path, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	fixture := &clientFixture{
		endpoint: endpoint.Path,
		token:    token,
		serveErr: make(chan error, 1),
		stop:     cancel,
		served:   make(chan struct{}),
	}
	go func() {
		defer close(fixture.served)
		fixture.serveErr <- server.Serve(ctx, listener)
	}()
	t.Cleanup(func() {
		cancel()
		<-fixture.served
		if err := <-fixture.serveErr; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	return fixture
}

// dial opens a client and fails the test if the dial does.
func (f *clientFixture) dial(t *testing.T) *Client {
	t.Helper()
	client, err := Dial(context.Background(), f.endpoint)
	if err != nil {
		t.Fatalf("dialing %s: %v", f.endpoint, err)
	}
	return client
}

// authenticate dials and completes the handshake.
func (f *clientFixture) authenticate(t *testing.T) *Client {
	t.Helper()
	client := f.dial(t)
	if _, err := client.Hello(context.Background(), f.token, "test"); err != nil {
		client.Close()
		t.Fatalf("handshake: %v", err)
	}
	return client
}

/* ───────────── Dial and framing ───────────── */

func TestClientHandshakeAndCall(t *testing.T) {
	fixture := newClientFixture(t)
	ctx := context.Background()
	client := fixture.dial(t)
	defer client.Close()

	hello, err := client.Hello(ctx, fixture.token, "test")
	if err != nil {
		t.Fatalf("handshake: %v", err)
	}
	if hello.Protocol != wire.ProtocolVersion {
		t.Fatalf("protocol = %d, want %d", hello.Protocol, wire.ProtocolVersion)
	}
	var status ipc.StatusResult
	if err := client.Call(ctx, "system.status", nil, &status); err != nil {
		t.Fatalf("status: %v", err)
	}
	if status.State != ipc.StateIdle {
		t.Fatalf("state = %q, want %q", status.State, ipc.StateIdle)
	}
}

func TestClientRejectsBadToken(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.dial(t)
	defer client.Close()

	_, err := client.Hello(context.Background(), "not-the-token", "test")
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a wire refusal", err)
	}
	if refusal.Data == nil || refusal.Data.Code != wire.ErrPipeAuth {
		t.Fatalf("code = %+v, want %s", refusal.Data, wire.ErrPipeAuth)
	}
}

func TestClientSurfacesApplicationRefusal(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.authenticate(t)
	defer client.Close()

	err := client.Call(context.Background(), "system.refuse", nil, nil)
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a wire refusal", err)
	}
	if refusal.Data == nil || refusal.Data.Code != wire.ErrUnavailable {
		t.Fatalf("code = %+v, want %s", refusal.Data, wire.ErrUnavailable)
	}
	if refusal.Message != "This build cannot do that." {
		t.Fatalf("message = %q", refusal.Message)
	}
}

func TestClientUnknownMethod(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.authenticate(t)
	defer client.Close()

	err := client.Call(context.Background(), "system.notAThing", nil, nil)
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a wire refusal", err)
	}
	if refusal.Code != wire.CodeMethodNotFound {
		t.Fatalf("code = %d, want %d", refusal.Code, wire.CodeMethodNotFound)
	}
}

func TestServerRefusesUnauthenticatedCall(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.dial(t)
	defer client.Close()

	err := client.Call(context.Background(), "system.status", nil, nil)
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("err = %v, want a wire refusal", err)
	}
	if refusal.Data == nil || refusal.Data.Code != wire.ErrPipeAuth {
		t.Fatalf("code = %+v, want %s", refusal.Data, wire.ErrPipeAuth)
	}
}

// TestTwoClientsShareOneEndpoint proves the server multiplexes. The app relies
// on a reconnect working while its previous connection is still open.
func TestTwoClientsShareOneEndpoint(t *testing.T) {
	fixture := newClientFixture(t)
	ctx := context.Background()
	first := fixture.authenticate(t)
	defer first.Close()
	second := fixture.authenticate(t)
	defer second.Close()

	for name, client := range map[string]*Client{"first": first, "second": second} {
		var status ipc.StatusResult
		if err := client.Call(ctx, "system.status", nil, &status); err != nil {
			t.Fatalf("%s status: %v", name, err)
		}
	}
}

/* ───────────── Absence and teardown ───────────── */

func TestClientNoListener(t *testing.T) {
	// An endpoint that is named but has no daemon: the state `doctor` reports
	// before the service is installed, and the state the daemon's single-instance
	// probe treats as free.
	_, err := Dial(context.Background(), testEndpoint(t))
	if !errors.Is(err, ErrNoListener) {
		t.Fatalf("err = %v, want ErrNoListener", err)
	}
}

func TestClientDialIsBounded(t *testing.T) {
	start := time.Now()
	client, err := Dial(context.Background(), testEndpoint(t))
	if err == nil {
		client.Close()
		t.Fatal("dialing an absent endpoint succeeded")
	}
	if elapsed := time.Since(start); elapsed > DialTimeout+time.Second {
		t.Fatalf("dial took %s, want at most %s", elapsed, DialTimeout)
	}
}

func TestClientCallAfterClose(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.authenticate(t)
	if err := client.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := client.Call(context.Background(), "system.status", nil, nil); err == nil {
		t.Fatal("a call after Close succeeded")
	}
	// Close is idempotent: the daemon calls it on both the success and the
	// failure path, and a second close must not panic or block.
	if err := client.Close(); err != nil {
		t.Fatalf("second close: %v", err)
	}
}

func TestClientContextCancellation(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.authenticate(t)
	defer client.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := client.Call(ctx, "system.status", nil, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

// TestClientReportsDaemonShutdown proves a caller blocked on a call is released
// when the daemon goes away, rather than waiting for its own deadline.
func TestClientReportsDaemonShutdown(t *testing.T) {
	fixture := newClientFixture(t)
	client := fixture.authenticate(t)
	defer client.Close()

	fixture.stop()
	select {
	case <-fixture.served:
	case <-time.After(5 * time.Second):
		t.Fatal("the server did not stop")
	}
	if err := client.Call(context.Background(), "system.status", nil, nil); err == nil {
		t.Fatal("a call against a stopped daemon succeeded")
	}
}
