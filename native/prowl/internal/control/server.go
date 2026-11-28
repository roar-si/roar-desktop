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
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// Handler answers one method. It sees only the parameters that method declares;
// the server has already checked the method is on the closed table and that the
// connection presented the install token.
type Handler func(ctx context.Context, params json.RawMessage) (any, *wire.Error)

// Method is one entry in the closed table.
type Method struct {
	Name string
	// Handle answers the method.
	Handle Handler
	// Timeout bounds the handler. Zero means DefaultTimeout.
	Timeout time.Duration
	// Heartbeat marks a method that counts as the control plane being alive.
	Heartbeat bool
}

// DefaultTimeout bounds a handler that does not set its own.
const DefaultTimeout = 30 * time.Second

// MaxConnections is how many control connections the daemon serves at once. The
// app opens one; the headroom is for a restarted app whose old connection has
// not yet been reaped.
const MaxConnections = 8

// maxInflightPerConn bounds concurrent handlers on one connection so a peer
// cannot make the daemon spawn goroutines without limit.
const maxInflightPerConn = 32

// requestRateLimit is how many requests per second one connection may send. The
// control plane sends a handful plus a heartbeat every two seconds, so this is
// far above legitimate use and low enough to make a runaway loop harmless.
const requestRateLimit = 2_000

// Server is the daemon's authenticated control plane.
type Server struct {
	tokens   *TokenSet
	methods  map[string]Method
	order    []string
	events   *EventBuffer
	liveness atomic.Pointer[Liveness]
	logger   *slog.Logger

	mu    sync.Mutex
	conns map[*serverConn]struct{}
	// pending holds the connections whose peer is still being identified.
	// They are not serving yet, but a shutdown must close them too, or a
	// verification that finishes after it would start serving a connection
	// nothing will ever close.
	pending map[net.Conn]struct{}
	// emitMu makes an event's number and its place in every queue one step:
	// numbers taken out of order would reach peers out of order, and a peer
	// drops a number below the last it saw as a duplicate.
	emitMu sync.Mutex
	seq    atomic.Int64
	// authSeq numbers completed handshakes, so the newest one is known.
	authSeq atomic.Int64

	onAuthenticated    func(peer Peer)
	onConnectionClosed func()
}

// NewServer builds a server over the given token set and method table. Every
// method the daemon answers must be listed here; a request for anything else is
// refused before a handler could run.
func NewServer(tokens *TokenSet, methods []Method, logger *slog.Logger) (*Server, error) {
	if tokens == nil || tokens.Empty() {
		return nil, errors.New("control: refusing to serve without an install token")
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	table := make(map[string]Method, len(methods)+2)
	order := make([]string, 0, len(methods)+2)
	// The protocol's own plumbing is owned here rather than by a caller: every
	// build answers the heartbeat and can replay events, and a caller that
	// forgot either would break the channel's liveness or its reconnect.
	for _, builtin := range []Method{
		{Name: MethodHeartbeat, Heartbeat: true, Handle: func(context.Context, json.RawMessage) (any, *wire.Error) {
			return nil, nil
		}},
		{Name: MethodEventsSince, Handle: nil}, // filled below once the server exists
	} {
		table[builtin.Name] = builtin
		order = append(order, builtin.Name)
	}
	for _, method := range methods {
		if method.Name == "" || method.Handle == nil {
			return nil, errors.New("control: a method in the table is incomplete")
		}
		if _, exists := table[method.Name]; exists {
			return nil, fmt.Errorf("control: %q is registered twice, or it is one the server owns", method.Name)
		}
		table[method.Name] = method
		order = append(order, method.Name)
	}
	if _, ok := table[MethodHello]; !ok {
		return nil, fmt.Errorf("control: the method table does not include %s, so no peer could ever authenticate", MethodHello)
	}
	server := &Server{
		tokens:  tokens,
		methods: table,
		order:   order,
		events:  NewEventBuffer(),
		logger:  logger,
		conns:   make(map[*serverConn]struct{}),
		pending: make(map[net.Conn]struct{}),
	}
	server.liveness.Store(NewLiveness(DefaultHeartbeatLost, DefaultDegradedGrace))
	server.methods[MethodEventsSince] = Method{Name: MethodEventsSince, Handle: server.handleEventsSince}
	return server, nil
}

// handleEventsSince replays buffered events after the sequence the caller saw.
func (s *Server) handleEventsSince(_ context.Context, params json.RawMessage) (any, *wire.Error) {
	var request ipc.EventsSinceParams
	if len(params) > 0 {
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, wire.InvalidParams("events.since takes a single sequence number.")
		}
	}
	if request.Seq < 0 {
		return nil, wire.InvalidParams("The sequence number cannot be negative.")
	}
	events, oldest, latest, truncated := s.events.Since(request.Seq)
	if events == nil {
		events = []json.RawMessage{}
	}
	return ipc.EventsSinceResult{Events: events, Oldest: oldest, Latest: latest, Truncated: truncated}, nil
}

// OnAuthenticated registers a callback for a completed handshake.
func (s *Server) OnAuthenticated(fn func(peer Peer)) { s.onAuthenticated = fn }

// OnConnectionClosed registers a callback for a departing control plane.
func (s *Server) OnConnectionClosed(fn func()) { s.onConnectionClosed = fn }

// Liveness exposes the heartbeat monitor so the engine can act on it.
func (s *Server) Liveness() *Liveness { return s.liveness.Load() }

// SetLiveness replaces the heartbeat monitor. The daemon calls it once, before
// Serve, so that the engine's watchdog and the server's heartbeat bookkeeping
// share one monitor: the engine needs a liveness at construction time, which is
// before the server exists, and two monitors would let the watchdog and the
// heartbeat disagree about whether the control plane is silent. A nil argument
// keeps the monitor NewServer installed.
func (s *Server) SetLiveness(liveness *Liveness) {
	if liveness == nil {
		return
	}
	s.liveness.Store(liveness)
}

// EventBuffer exposes the buffer for replay.
func (s *Server) EventBuffer() *EventBuffer { return s.events }

// Methods lists the closed table.
func (s *Server) Methods() []string {
	out := make([]string, len(s.order))
	copy(out, s.order)
	return out
}

// Serve accepts connections until the listener is closed or ctx is done.
func (s *Server) Serve(ctx context.Context, listener Listener) error {
	slots := make(chan struct{}, MaxConnections)
	var wg sync.WaitGroup
	defer func() {
		s.closeAll()
		wg.Wait()
	}()

	// Closing the listener is the only way to interrupt a blocked Accept, so a
	// shutdown signal closes it rather than waiting for the next peer.
	go func() {
		<-ctx.Done()
		listener.Close()
	}()

	for {
		conn, err := listener.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			// A transient accept failure (an aborted handshake, a peer that
			// vanished between connect and open) must not stop the server.
			s.logger.Warn("control: accepting a connection", "error", err)
			continue
		}
		select {
		case slots <- struct{}{}:
		default:
			s.logger.Warn("control: refusing a connection because too many are open")
			conn.Close()
			continue
		}
		// The peer is identified off the accept loop. On Windows that is an
		// Authenticode verification of the peer's executable, which can take
		// seconds when the chain is built cold, and the named-pipe listener
		// only offers its next instance once Accept is called again: run
		// inline, one slow or hostile peer would hold every other connection —
		// the app's own included — at "pipe busy" for as long as it took.
		s.mu.Lock()
		s.pending[conn] = struct{}{}
		s.mu.Unlock()
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			peer, err := listener.Peer(conn)
			if err != nil {
				s.logger.Warn("control: refusing a peer", "error", err, "pid", peer.PID)
				s.forgetPending(conn)
				conn.Close()
				return
			}
			sc := newServerConn(conn, peer, s)
			if !s.promote(conn, sc) {
				// The server shut down while the peer was being identified;
				// the shutdown claimed the connection and leaves closing it here.
				conn.Close()
				return
			}
			sc.serve()
			s.track(sc, false)
			if s.onConnectionClosed != nil {
				s.onConnectionClosed()
			}
		}()
	}
}

// promote moves a connection from pending to serving, atomically with respect
// to closeAll: it reports false when a shutdown has already claimed the
// connection, so nothing starts serving after the server stopped.
func (s *Server) promote(conn net.Conn, sc *serverConn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.pending[conn]; !ok {
		return false
	}
	delete(s.pending, conn)
	s.conns[sc] = struct{}{}
	return true
}

// forgetPending drops a connection whose peer was refused.
func (s *Server) forgetPending(conn net.Conn) {
	s.mu.Lock()
	delete(s.pending, conn)
	s.mu.Unlock()
}

// Close ends every connection.
func (s *Server) Close() error {
	s.closeAll()
	return nil
}

func (s *Server) track(conn *serverConn, add bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if add {
		s.conns[conn] = struct{}{}
	} else {
		delete(s.conns, conn)
	}
}

func (s *Server) closeAll() {
	s.mu.Lock()
	conns := make([]*serverConn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.conns = make(map[*serverConn]struct{})
	// A pending connection is claimed, not closed: its identification is
	// still reading the connection's handle on another goroutine, and closing
	// it underneath would be a use after close. Claimed, it can no longer be
	// promoted, and that goroutine closes it as soon as identification ends —
	// which never waits on the peer, only on the operating system.
	s.pending = make(map[net.Conn]struct{})
	s.mu.Unlock()
	for _, conn := range conns {
		conn.close()
	}
}

// nextSeq allocates the next event sequence number.
func (s *Server) nextSeq() int64 { return s.seq.Add(1) }

// EventMethod is the notification name every pushed event travels under. The
// payload is one ipc.Event; the control plane demultiplexes on its `type`.
const EventMethod = "events.push"

// Emit stamps an event with the next sequence number, records it for replay and
// pushes it to every authenticated connection as a notification. Encoding
// happens once so every peer and the replay buffer see identical bytes.
//
// Events come from many goroutines at once — a relay's finish beside its
// process attribution — so numbering, buffering and queueing happen under one
// lock: every peer and the buffer receive events in exactly the order of their
// numbers. Nothing under the lock blocks; a peer's queue sheds rather than
// waits.
func (s *Server) Emit(event ipc.Event) {
	s.emitMu.Lock()
	defer s.emitMu.Unlock()
	event.Seq = s.nextSeq()
	payload, err := json.Marshal(event)
	if err != nil {
		s.logger.Error("control: encoding an event", "error", err, "type", event.Type)
		return
	}
	s.events.Append(event.Seq, payload)
	notification, err := wire.Encode(wire.NewNotification(EventMethod, json.RawMessage(payload)))
	if err != nil {
		s.logger.Error("control: encoding an event notification", "error", err, "type", event.Type)
		return
	}
	s.broadcast(notification)
}

func (s *Server) broadcast(payload []byte) {
	s.mu.Lock()
	conns := make([]*serverConn, 0, len(s.conns))
	for conn := range s.conns {
		conns = append(conns, conn)
	}
	s.mu.Unlock()
	for _, conn := range conns {
		conn.send(payload)
	}
}

// AuthenticatedConnections is how many peers have completed the handshake.
func (s *Server) AuthenticatedConnections() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for conn := range s.conns {
		if conn.authenticated() {
			count++
		}
	}
	return count
}

// serverConn is one control connection.
type serverConn struct {
	raw   net.Conn
	peer  Peer
	owner *Server

	authed atomic.Bool
	ctx    context.Context
	cancel context.CancelFunc

	out      chan []byte
	closed   atomic.Bool
	closeOne sync.Once
	pending  atomic.Int64

	rateMu    sync.Mutex
	rateStart time.Time
	rateCount int

	// calls are the daemon's own requests waiting for this connection's answer.
	calls pendingCalls
	// authedOrder orders authenticated connections, newest highest, so the
	// daemon's requests go to the running app rather than a stale instance.
	authedOrder atomic.Int64
}

// maxPendingBytes is how much unsent output one connection may queue.
const maxPendingBytes = 32 << 20

func newServerConn(raw net.Conn, peer Peer, owner *Server) *serverConn {
	ctx, cancel := context.WithCancel(context.Background())
	return &serverConn{
		raw:    raw,
		peer:   peer,
		owner:  owner,
		ctx:    ctx,
		cancel: cancel,
		out:    make(chan []byte, 256),
	}
}

func (c *serverConn) authenticated() bool { return c.authed.Load() }

// serve runs the read loop, dispatching each frame on its own goroutine so a
// slow handler cannot stop the heartbeat that keeps the channel alive.
func (c *serverConn) serve() {
	go c.writeLoop()

	sem := make(chan struct{}, maxInflightPerConn)
	var inflight sync.WaitGroup
	for {
		frame, err := wire.ReadFrame(c.raw)
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				c.owner.logger.Debug("control: reading a frame", "error", err)
			}
			break
		}
		select {
		case sem <- struct{}{}:
		case <-c.ctx.Done():
		}
		if c.ctx.Err() != nil {
			break
		}
		if !c.allowRequest() {
			c.replyTo(frame, wire.Errorf(wire.ErrUnavailable, "The connection is sending requests faster than the daemon accepts them."))
			<-sem
			continue
		}
		inflight.Add(1)
		go func(payload []byte) {
			defer inflight.Done()
			defer func() { <-sem }()
			c.dispatch(payload)
		}(frame)
	}
	// Cancel first so in-flight handlers return, then wait for them; waiting
	// before cancelling would deadlock on a handler blocked in a select.
	c.cancel()
	inflight.Wait()
	c.close()
}

// allowRequest enforces a per-connection request rate.
func (c *serverConn) allowRequest() bool {
	c.rateMu.Lock()
	defer c.rateMu.Unlock()
	now := time.Now()
	if now.Sub(c.rateStart) >= time.Second {
		c.rateStart = now
		c.rateCount = 0
	}
	c.rateCount++
	return c.rateCount <= requestRateLimit
}

// writeLoop drains the output queue. It is the only writer, so a frame is never
// interleaved with another.
func (c *serverConn) writeLoop() {
	for {
		select {
		case <-c.ctx.Done():
			return
		case payload, ok := <-c.out:
			if !ok {
				return
			}
			c.pending.Add(-int64(len(payload)))
			if err := wire.WriteFrame(c.raw, payload); err != nil {
				c.close()
				return
			}
		}
	}
}

// send queues a payload without blocking the caller. A connection that has
// stopped reading is closed rather than allowed to consume memory.
func (c *serverConn) send(payload []byte) {
	if c.closed.Load() {
		return
	}
	if c.pending.Load()+int64(len(payload)) > maxPendingBytes {
		c.owner.logger.Warn("control: closing a connection that stopped reading", "pid", c.peer.PID)
		c.close()
		return
	}
	c.pending.Add(int64(len(payload)))
	select {
	case c.out <- payload:
	default:
		// The queue is full; drop this event for this peer. The buffer still
		// holds it, so a reconnect can replay it.
		c.pending.Add(-int64(len(payload)))
	}
}

// close ends the connection once.
func (c *serverConn) close() {
	c.closeOne.Do(func() {
		c.closed.Store(true)
		c.cancel()
		c.raw.Close()
		c.calls.abandon()
	})
}

// dispatch answers one frame.
func (c *serverConn) dispatch(frame []byte) {
	if c.routeAnswer(frame) {
		return
	}
	request, rpcErr := wire.DecodeRequest(frame)
	if rpcErr != nil {
		c.reply(wire.NewError(request.ID, rpcErr))
		return
	}
	notification := request.ID == nil
	method, ok := c.owner.methods[request.Method]
	if !ok {
		if !notification {
			c.reply(wire.NewError(request.ID, wire.UnknownMethod(request.Method)))
		}
		return
	}
	// Only the handshake is allowed before authentication. Every other method,
	// including status, is refused so an unauthenticated peer learns nothing
	// about what the daemon is doing.
	if request.Method != MethodHello && !c.authed.Load() {
		if !notification {
			c.reply(wire.NewError(request.ID, wire.Errorf(wire.ErrPipeAuth, "The connection has not completed the handshake.")))
		}
		return
	}
	result, handlerErr := c.run(method, request.Params)
	if handlerErr != nil {
		if !notification {
			c.reply(wire.NewError(request.ID, handlerErr))
		}
		return
	}
	if notification {
		return
	}
	c.reply(wire.NewResult(request.ID, result))
}

// MethodHello is the handshake's method name, referenced before a table exists.
const MethodHello = "system.hello"

// MethodHeartbeat is the keepalive the control plane sends every two seconds.
const MethodHeartbeat = "system.heartbeat"

// MethodEventsSince replays buffered events after a sequence number.
const MethodEventsSince = "events.since"

// replyTo answers a frame's id with an error without decoding it twice.
func (c *serverConn) replyTo(frame []byte, rpcErr *wire.Error) {
	request, decodeErr := wire.DecodeRequest(frame)
	if decodeErr != nil || request.ID == nil {
		return
	}
	c.reply(wire.NewError(request.ID, rpcErr))
}

// handlerOutcome is what a handler returned, carried over a channel so a
// timed-out handler cannot write into memory the dispatcher has moved on from.
type handlerOutcome struct {
	value any
	err   *wire.Error
}

// run invokes a handler with its timeout.
func (c *serverConn) run(method Method, params json.RawMessage) (any, *wire.Error) {
	timeout := method.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	ctx, cancel := context.WithTimeout(withConn(c.ctx, c), timeout)
	defer cancel()

	outcome := make(chan handlerOutcome, 1)
	go func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				c.owner.logger.Error("control: a handler panicked", "method", method.Name, "panic", recovered)
				outcome <- handlerOutcome{err: wire.Errorf(wire.ErrUnavailable, "The daemon could not complete that request.")}
			}
		}()
		value, handlerErr := method.Handle(ctx, params)
		outcome <- handlerOutcome{value: value, err: handlerErr}
	}()

	select {
	case result := <-outcome:
		if method.Heartbeat {
			if liveness := c.owner.Liveness(); liveness != nil {
				liveness.Touch()
			}
		}
		return result.value, result.err
	case <-ctx.Done():
		// If both became ready, prefer a real result: the handler may have just
		// finished as the deadline fired.
		select {
		case result := <-outcome:
			return result.value, result.err
		default:
		}
		return nil, wire.Errorf(wire.ErrUnavailable, "The request took longer than %s.", timeout)
	}
}

// reply encodes and queues one response.
func (c *serverConn) reply(response wire.Response) {
	payload, err := wire.Encode(response)
	if err != nil {
		c.owner.logger.Error("control: encoding a response", "error", err)
		return
	}
	c.send(payload)
}
