package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

/* ───────────── Test transport ───────────── */

// memListener hands out paired in-memory connections, so the server's dispatch,
// authentication and event paths are exercised on every platform without a
// privileged endpoint or a filesystem.
type memListener struct {
	accepted chan net.Conn
	closed   chan struct{}
	once     sync.Once
	peer     Peer
	// identify, when set, replaces the fixed peer: a test uses it to make
	// identification slow or failing for particular connections.
	identify func(net.Conn) (Peer, error)
}

func newMemListener() *memListener {
	return &memListener{
		accepted: make(chan net.Conn, 8),
		closed:   make(chan struct{}),
		peer:     Peer{PID: 4_242, User: "tester", Executable: "/opt/roar/roar"},
	}
}

// connect returns the client half of a new connection and delivers the server
// half to Accept.
func (l *memListener) connect() net.Conn {
	client, server := net.Pipe()
	select {
	case l.accepted <- server:
	case <-l.closed:
		client.Close()
	}
	return client
}

func (l *memListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.accepted:
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *memListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *memListener) Peer(conn net.Conn) (Peer, error) {
	if l.identify != nil {
		return l.identify(conn)
	}
	return l.peer, nil
}
func (l *memListener) Addr() string { return "mem://control" }

/* ───────────── Test client ───────────── */

// testResponse is a decoded reply, kept separate from wire.Response so the raw
// result stays raw for the test to decode into whatever shape it expects.
type testResponse struct {
	Result json.RawMessage
	Error  *wire.Error
}

// testClient speaks the wire protocol and demultiplexes responses from pushed
// events.
type testClient struct {
	conn   net.Conn
	mu     sync.Mutex
	nextID int
	waits  map[int]chan testResponse
	events chan ipc.Event
	done   chan struct{}
	err    error
}

func newTestClient(t *testing.T, conn net.Conn) *testClient {
	t.Helper()
	client := &testClient{
		conn:   conn,
		waits:  make(map[int]chan testResponse),
		events: make(chan ipc.Event, 64),
		done:   make(chan struct{}),
	}
	go client.readLoop()
	t.Cleanup(func() { conn.Close() })
	return client
}

func (c *testClient) readLoop() {
	defer close(c.done)
	for {
		frame, err := wire.ReadFrame(c.conn)
		if err != nil {
			c.setErr(err)
			return
		}
		var envelope struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
			Error  *wire.Error     `json:"error"`
		}
		if err := json.Unmarshal(frame, &envelope); err != nil {
			c.setErr(err)
			return
		}
		if len(envelope.ID) == 0 {
			// A notification: one of the daemon's events.
			var event ipc.Event
			if err := json.Unmarshal(envelope.Params, &event); err == nil {
				select {
				case c.events <- event:
				default:
				}
			}
			continue
		}
		var id int
		if err := json.Unmarshal(envelope.ID, &id); err != nil {
			continue
		}
		c.mu.Lock()
		waiter := c.waits[id]
		delete(c.waits, id)
		c.mu.Unlock()
		if waiter != nil {
			waiter <- testResponse{Result: envelope.Result, Error: envelope.Error}
		}
	}
}

func (c *testClient) setErr(err error) {
	c.mu.Lock()
	c.err = err
	c.mu.Unlock()
}

func (c *testClient) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

// call sends a request and waits for its response.
func (c *testClient) call(t *testing.T, method string, params any) (json.RawMessage, *wire.Error) {
	t.Helper()
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	wait := make(chan testResponse, 1)
	c.waits[id] = wait
	c.mu.Unlock()

	rawParams, err := json.Marshal(params)
	if err != nil {
		t.Fatalf("marshalling params: %v", err)
	}
	rawID := json.RawMessage(fmt.Sprintf("%d", id))
	request := wire.Request{JSONRPC: "2.0", ID: &rawID, Method: method, Params: rawParams}
	frame, err := wire.Encode(request)
	if err != nil {
		t.Fatalf("encoding the request: %v", err)
	}
	if err := wire.WriteFrame(c.conn, frame); err != nil {
		t.Fatalf("writing the request: %v", err)
	}
	select {
	case response := <-wait:
		return response.Result, response.Error
	case <-time.After(5 * time.Second):
		t.Fatalf("%s timed out", method)
		return nil, nil
	}
}

// notify sends a notification with no id.
func (c *testClient) notify(t *testing.T, method string, params any) {
	t.Helper()
	rawParams, err := json.Marshal(params)
	if err != nil {
		t.Fatalf("marshalling params: %v", err)
	}
	frame, err := wire.Encode(wire.Request{JSONRPC: "2.0", Method: method, Params: rawParams})
	if err != nil {
		t.Fatalf("encoding the notification: %v", err)
	}
	if err := wire.WriteFrame(c.conn, frame); err != nil {
		t.Fatalf("writing the notification: %v", err)
	}
}

// awaitEvent waits for the next pushed event.
func (c *testClient) awaitEvent(t *testing.T) ipc.Event {
	t.Helper()
	select {
	case event := <-c.events:
		return event
	case <-time.After(5 * time.Second):
		t.Fatal("no event arrived")
		return ipc.Event{}
	}
}

/* ───────────── Harness ───────────── */

const testToken = "a-test-token-that-is-long-enough-to-pass"

// harness is a running server plus everything a test needs to talk to it.
type harness struct {
	server   *Server
	listener *memListener
	token    *TokenSet
	stop     context.CancelFunc
	served   chan struct{}
}

func newHarness(t *testing.T, build func(h *harness) []Method) *harness {
	t.Helper()
	token := NewTokenSet([]byte(testToken))
	listener := newMemListener()
	h := &harness{listener: listener, token: token}
	methods := build(h)
	server, err := NewServer(token, methods, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	h.server = server
	ctx, cancel := context.WithCancel(context.Background())
	h.stop = cancel
	h.served = make(chan struct{})
	go func() {
		defer close(h.served)
		if err := server.Serve(ctx, listener); err != nil {
			t.Errorf("Serve: %v", err)
		}
	}()
	t.Cleanup(func() {
		cancel()
		listener.Close()
		<-h.served
	})
	return h
}

// hello builds the handshake handler every harness needs.
func helloHandler(tokens *TokenSet, protocol int) Handler {
	return func(ctx context.Context, params json.RawMessage) (any, *wire.Error) {
		var request ipc.HelloParams
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("The handshake parameters are not valid.")
		}
		if !tokens.Verify(request.Token) {
			return nil, wire.Errorf(wire.ErrPipeAuth, "The install token does not match.")
		}
		if request.Protocol != protocol {
			return nil, wire.Errorf(wire.ErrProtocol, "The app speaks protocol %d and this daemon speaks %d.", request.Protocol, protocol)
		}
		SetAuthenticated(ctx)
		return ipc.HelloResult{Protocol: protocol, Version: "test", Platform: "test", Arch: "test", Host: "host", StartedAt: 1}, nil
	}
}

// connect opens a connection and completes the handshake.
func (h *harness) connect(t *testing.T) *testClient {
	t.Helper()
	client := newTestClient(t, h.listener.connect())
	if _, rpcErr := client.call(t, MethodHello, ipc.HelloParams{Protocol: wire.ProtocolVersion, ClientVersion: "1.0", Token: testToken}); rpcErr != nil {
		t.Fatalf("hello: %v", rpcErr)
	}
	return client
}

/* ───────────── Tests ───────────── */

func TestHelloRequiredBeforeAnyOtherMethod(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				return ipc.StatusResult{State: ipc.StateIdle}, nil
			}},
		}
	})
	client := newTestClient(t, h.listener.connect())

	_, rpcErr := client.call(t, "system.status", struct{}{})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrPipeAuth {
		t.Fatalf("status before hello = %v, want E_PIPE_AUTH", rpcErr)
	}
}

func TestHelloRejectsWrongToken(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				return ipc.StatusResult{State: ipc.StateIdle}, nil
			}},
		}
	})
	client := newTestClient(t, h.listener.connect())

	_, rpcErr := client.call(t, MethodHello, ipc.HelloParams{Protocol: wire.ProtocolVersion, ClientVersion: "1.0", Token: "not-the-token"})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrPipeAuth {
		t.Fatalf("bad token = %v, want E_PIPE_AUTH", rpcErr)
	}
	// A failed handshake must not leave the connection authenticated.
	_, rpcErr = client.call(t, "system.status", struct{}{})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrPipeAuth {
		t.Fatalf("status after a failed hello = %v, want E_PIPE_AUTH", rpcErr)
	}
}

func TestHelloRejectsProtocolMismatch(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	client := newTestClient(t, h.listener.connect())

	_, rpcErr := client.call(t, MethodHello, ipc.HelloParams{Protocol: wire.ProtocolVersion + 1, ClientVersion: "1.0", Token: testToken})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrProtocol {
		t.Fatalf("protocol mismatch = %v, want E_PROTOCOL", rpcErr)
	}
}

func TestAuthenticatedCallSucceeds(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				return ipc.StatusResult{State: ipc.StateIdle, Bytes: ipc.ByteCounts{}, Drops: ipc.DropCounts{}}, nil
			}},
		}
	})
	client := h.connect(t)
	result, rpcErr := client.call(t, "system.status", struct{}{})
	if rpcErr != nil {
		t.Fatalf("status: %v", rpcErr)
	}
	var status ipc.StatusResult
	if err := json.Unmarshal(result, &status); err != nil {
		t.Fatalf("decoding status: %v", err)
	}
	if status.State != ipc.StateIdle {
		t.Fatalf("state = %q", status.State)
	}
}

func TestUnknownMethodIsRefusedWithMethodNotFound(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	client := h.connect(t)
	_, rpcErr := client.call(t, "system.launchShell", struct{}{})
	if rpcErr == nil || rpcErr.Code != wire.CodeMethodNotFound {
		t.Fatalf("unknown method = %v, want the JSON-RPC method-not-found code", rpcErr)
	}
	if rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrInvalidArgument {
		t.Fatalf("unknown method data = %+v", rpcErr.Data)
	}
}

func TestNotificationGetsNoResponse(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				return ipc.StatusResult{State: ipc.StateIdle}, nil
			}},
		}
	})
	client := h.connect(t)
	client.notify(t, MethodHeartbeat, struct{}{})
	// The next request must be answered, which it would not be if the
	// notification had produced a response the client mistook for it.
	if _, rpcErr := client.call(t, "system.status", struct{}{}); rpcErr != nil {
		t.Fatalf("status after a notification: %v", rpcErr)
	}
}

func TestHandlerPanicBecomesUnavailable(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.doctor", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				panic("boom")
			}},
		}
	})
	client := h.connect(t)
	_, rpcErr := client.call(t, "system.doctor", struct{}{})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrUnavailable {
		t.Fatalf("panic = %v, want E_UNAVAILABLE", rpcErr)
	}
	// The connection must survive a handler's panic.
	_, rpcErr = client.call(t, "system.doctor", struct{}{})
	if rpcErr == nil {
		t.Fatal("the second call should also have failed")
	}
}

func TestHandlerTimeoutIsReported(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			// The handler ignores its deadline, which is the case the timeout
			// exists for: a component that hangs must not hold the channel open.
			{Name: "system.stop", Timeout: 50 * time.Millisecond, Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				time.Sleep(500 * time.Millisecond)
				return "late", nil
			}},
		}
	})
	client := h.connect(t)
	_, rpcErr := client.call(t, "system.stop", struct{}{})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrUnavailable {
		t.Fatalf("timeout = %v, want E_UNAVAILABLE", rpcErr)
	}
}

func TestEventsArePushedAndReplayable(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.start", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				h.server.Emit(ipc.Event{Type: ipc.EventDiagnostic, Level: ipc.LevelInfo, Message: "started"})
				h.server.Emit(ipc.Event{Type: ipc.EventDiagnostic, Level: ipc.LevelWarning, Message: "second"})
				return ipc.StatusResult{State: ipc.StateRunning}, nil
			}},
		}
	})
	client := h.connect(t)
	if _, rpcErr := client.call(t, "system.start", struct{}{}); rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	first := client.awaitEvent(t)
	second := client.awaitEvent(t)
	if first.Seq != 1 || first.Message != "started" {
		t.Fatalf("first event = %+v", first)
	}
	if second.Seq != 2 || second.Message != "second" {
		t.Fatalf("second event = %+v", second)
	}

	result, rpcErr := client.call(t, "events.since", ipc.EventsSinceParams{Seq: 1})
	if rpcErr != nil {
		t.Fatalf("events.since: %v", rpcErr)
	}
	var replay ipc.EventsSinceResult
	if err := json.Unmarshal(result, &replay); err != nil {
		t.Fatalf("decoding replay: %v", err)
	}
	if len(replay.Events) != 1 {
		t.Fatalf("replay has %d events, want 1", len(replay.Events))
	}
	if replay.Latest != 2 || replay.Oldest != 1 || replay.Truncated {
		t.Fatalf("replay bounds = %+v", replay)
	}
}

func TestServerRefusesToStartWithoutToken(t *testing.T) {
	if _, err := NewServer(NewTokenSet(nil), []Method{{Name: MethodHello, Handle: func(context.Context, json.RawMessage) (any, *wire.Error) { return nil, nil }}}, nil); err == nil {
		t.Fatal("a server with no token must not start")
	}
}

func TestServerRequiresHelloInTheTable(t *testing.T) {
	_, err := NewServer(NewTokenSet([]byte("x")), []Method{{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) { return nil, nil }}}, nil)
	if err == nil {
		t.Fatal("a table without system.hello must be rejected")
	}
}

func TestServerRejectsDuplicateMethods(t *testing.T) {
	handle := func(context.Context, json.RawMessage) (any, *wire.Error) { return nil, nil }
	_, err := NewServer(NewTokenSet([]byte("x")), []Method{{Name: MethodHello, Handle: handle}, {Name: MethodHello, Handle: handle}}, nil)
	if err == nil {
		t.Fatal("a duplicated method must be rejected")
	}
}

func TestAuthenticatedConnectionsCount(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	before := h.server.AuthenticatedConnections()
	h.connect(t)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if h.server.AuthenticatedConnections() == before+1 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("authenticated connections = %d, want %d", h.server.AuthenticatedConnections(), before+1)
}

func TestPeerIsVisibleToHandlers(t *testing.T) {
	var seen Peer
	var hasPeer bool
	h := newHarness(t, func(h *harness) []Method {
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "processes.list", Handle: func(ctx context.Context, _ json.RawMessage) (any, *wire.Error) {
				seen, hasPeer = PeerFrom(ctx)
				return ipc.ProcessesResult{}, nil
			}},
		}
	})
	client := h.connect(t)
	if _, rpcErr := client.call(t, "processes.list", struct{}{}); rpcErr != nil {
		t.Fatalf("processes.list: %v", rpcErr)
	}
	if !hasPeer || seen.PID != h.listener.peer.PID {
		t.Fatalf("peer = %+v, hasPeer = %v", seen, hasPeer)
	}
}

func TestTokenVerificationIsExact(t *testing.T) {
	tokens := NewTokenSet([]byte("correct-horse-battery-staple"))
	cases := map[string]bool{
		"correct-horse-battery-staple":  true,
		"correct-horse-battery-stapl":   false,
		"correct-horse-battery-staplee": false,
		"Correct-Horse-Battery-Staple":  false,
		"":                              false,
	}
	for presented, want := range cases {
		if got := tokens.Verify(presented); got != want {
			t.Errorf("Verify(%q) = %v, want %v", presented, got, want)
		}
	}
}

func TestEmptyTokenSetRejectsEverything(t *testing.T) {
	if !NewTokenSet(nil).Empty() {
		t.Fatal("a nil token must be empty")
	}
	if NewTokenSet(nil).Verify("anything") {
		t.Fatal("an empty token set must reject every token")
	}
}

/* ───────────── Event buffer and liveness ───────────── */

func TestEventBufferTruncationIsReported(t *testing.T) {
	buffer := &EventBuffer{capacity: 3, ttl: time.Hour, now: time.Now}
	for i := 1; i <= 5; i++ {
		buffer.Append(int64(i), []byte(fmt.Sprintf(`{"seq":%d}`, i)))
	}
	events, oldest, latest, truncated := buffer.Since(0)
	if latest != 5 || oldest != 3 {
		t.Fatalf("bounds = oldest %d latest %d", oldest, latest)
	}
	if !truncated {
		t.Fatal("a replay from before the buffer must be reported as truncated")
	}
	if len(events) != 3 {
		t.Fatalf("events = %d, want 3", len(events))
	}
	// A replay from the oldest retained sequence is not truncated.
	_, _, _, truncated = buffer.Since(2)
	if truncated {
		t.Fatal("a replay from the oldest retained sequence must not be truncated")
	}
}

func TestEventBufferDropsExpiredEntries(t *testing.T) {
	now := time.Now()
	buffer := &EventBuffer{capacity: 100, ttl: time.Minute, now: func() time.Time { return now }}
	buffer.Append(1, []byte(`{"seq":1}`))
	now = now.Add(2 * time.Minute)
	buffer.Append(2, []byte(`{"seq":2}`))
	events, oldest, _, truncated := buffer.Since(0)
	if len(events) != 1 || oldest != 2 {
		t.Fatalf("after expiry events = %d oldest = %d", len(events), oldest)
	}
	if !truncated {
		t.Fatal("expired entries must make the replay truncated")
	}
}

func TestLivenessPhases(t *testing.T) {
	now := time.Now()
	liveness := &Liveness{lostAfter: 10 * time.Second, grace: 10 * time.Second, now: func() time.Time { return now }}
	if liveness.Phase() != PhaseNever {
		t.Fatalf("an untouched channel = %v, want PhaseNever", liveness.Phase())
	}
	liveness.Touch()
	if liveness.Phase() != PhaseLive {
		t.Fatalf("a fresh touch = %v, want PhaseLive", liveness.Phase())
	}
	now = now.Add(10 * time.Second)
	if liveness.Phase() != PhaseLost {
		t.Fatalf("after the loss threshold = %v, want PhaseLost", liveness.Phase())
	}
	now = now.Add(10 * time.Second)
	if liveness.Phase() != PhaseExpired {
		t.Fatalf("after the grace window = %v, want PhaseExpired", liveness.Phase())
	}
	liveness.Touch()
	if liveness.Phase() != PhaseLive {
		t.Fatalf("a touch after expiry = %v, want PhaseLive", liveness.Phase())
	}
}

func TestServeStopsWhenTheListenerCloses(t *testing.T) {
	h := newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	h.listener.Close()
	select {
	case <-h.served:
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return after the listener closed")
	}
}

func TestASlowPeerDoesNotHoldOtherConnections(t *testing.T) {
	// The first connection's peer takes as long as the test wants to
	// identify — the shape of a cold Authenticode verification. A second
	// connection must be served meanwhile: on a named pipe, an accept loop
	// that waited would leave every other client at "pipe busy".
	release := make(chan struct{})
	var slowConn atomic.Pointer[net.Conn]
	h := newHarness(t, func(h *harness) []Method {
		h.listener.identify = func(conn net.Conn) (Peer, error) {
			if first := slowConn.Load(); first != nil && *first == conn {
				<-release
				return Peer{}, ErrPeerRejected
			}
			return h.listener.peer, nil
		}
		return []Method{
			{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)},
			{Name: "system.status", Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
				return ipc.StatusResult{State: ipc.StateIdle}, nil
			}},
		}
	})
	defer close(release)

	// Deliver the slow connection's server half first, marked before Accept
	// can see it.
	slowClient, slowServer := net.Pipe()
	defer slowClient.Close()
	slowConn.Store(&slowServer)
	h.listener.accepted <- slowServer

	client := h.connect(t)
	if _, rpcErr := client.call(t, "system.status", struct{}{}); rpcErr != nil {
		t.Fatalf("status on the second connection while the first is identified: %v", rpcErr)
	}
}

func TestShutdownClosesAConnectionStillBeingIdentified(t *testing.T) {
	// A connection whose peer is still being identified when the server stops
	// must not keep Serve from returning, and must not start serving after.
	entered := make(chan struct{})
	release := make(chan struct{})
	h := newHarness(t, func(h *harness) []Method {
		h.listener.identify = func(net.Conn) (Peer, error) {
			close(entered)
			<-release
			return h.listener.peer, nil
		}
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	client := h.listener.connect()
	defer client.Close()
	<-entered

	h.stop()
	h.listener.Close()
	close(release)
	select {
	case <-h.served:
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return with a connection still being identified")
	}
	// The connection was closed by the shutdown, never served: a read on the
	// client's half ends.
	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := client.Read(make([]byte, 1)); err == nil {
		t.Fatal("the connection identified after shutdown is still open")
	}
}

func TestAHandshakeCountsAsContact(t *testing.T) {
	// A reconnecting app must not inherit the previous connection's silence:
	// the handshake itself is the control plane speaking.
	h := newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	if _, ok := h.server.Liveness().Last(); ok {
		t.Fatal("the liveness reports contact before any peer spoke")
	}
	h.connect(t)
	if _, ok := h.server.Liveness().Last(); !ok {
		t.Fatal("a completed handshake did not count as contact")
	}
}

var _ = errors.Is
