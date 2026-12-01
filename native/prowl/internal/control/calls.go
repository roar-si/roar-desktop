package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"sync"

	"roar.app/prowl/internal/wire"
)

// Requests the daemon sends to the control plane.
//
// JSON-RPC 2.0 is symmetric: either peer may send a request on the channel and
// the other answers it. The daemon uses that for exactly one thing — asking the
// control plane for a leaf certificate (`ca.leaf`), because the authority's
// private key never leaves the control plane — and the control plane answers
// only the methods it lists (PROWL_CLIENT_METHODS). The daemon's request ids are
// strings ("d1", "d2", ...) so they can never collide with the control plane's
// numeric ids on the same connection.

// MethodLeaf is the request the daemon sends for a certificate.
const MethodLeaf = "ca.leaf"

// ErrNoControlPlane reports that no authenticated control plane is connected to
// answer a request. The caller treats it like a control plane that cannot
// help: a TLS flow without a leaf is relayed blind, never blocked.
var ErrNoControlPlane = errors.New("control: no authenticated control plane is connected")

// ErrCallAbandoned reports that the connection carrying a request closed before
// its answer arrived.
var ErrCallAbandoned = errors.New("control: the control plane's connection closed before it answered")

// pendingCalls is one connection's requests in flight.
type pendingCalls struct {
	mu      sync.Mutex
	next    uint64
	waiting map[string]chan callResult
	closed  bool
}

func (p *pendingCalls) register() (string, chan callResult, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return "", nil, false
	}
	if p.waiting == nil {
		p.waiting = make(map[string]chan callResult)
	}
	p.next++
	id := "d" + strconv.FormatUint(p.next, 10)
	reply := make(chan callResult, 1)
	p.waiting[id] = reply
	return id, reply, true
}

func (p *pendingCalls) forget(id string) {
	p.mu.Lock()
	delete(p.waiting, id)
	p.mu.Unlock()
}

// deliver routes an answer to its waiter. An answer to an id nobody waits for
// — one whose caller gave up — is dropped.
func (p *pendingCalls) deliver(id string, result callResult) {
	p.mu.Lock()
	reply, ok := p.waiting[id]
	delete(p.waiting, id)
	p.mu.Unlock()
	if ok {
		reply <- result
	}
}

// abandon wakes every waiter when the connection closes.
func (p *pendingCalls) abandon() {
	p.mu.Lock()
	p.closed = true
	waiting := p.waiting
	p.waiting = nil
	p.mu.Unlock()
	for _, reply := range waiting {
		select {
		case reply <- callResult{err: &wire.Error{Code: wire.CodeInternal, Message: ErrCallAbandoned.Error()}}:
		default:
		}
	}
}

// Call sends a request to the control plane and decodes its answer into out.
// It goes to the most recently authenticated connection, which is the running
// app: an older connection is a previous app instance whose process has not yet
// been reaped. A refusal comes back as *wire.Error.
func (s *Server) Call(ctx context.Context, method string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	conn := s.callTarget()
	if conn == nil {
		return ErrNoControlPlane
	}
	return conn.call(ctx, method, params, out)
}

// HasControlPlane reports whether an authenticated control plane is connected.
func (s *Server) HasControlPlane() bool { return s.callTarget() != nil }

// callTarget is the newest authenticated, open connection.
func (s *Server) callTarget() *serverConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	var newest *serverConn
	for conn := range s.conns {
		if !conn.authed.Load() || conn.closed.Load() {
			continue
		}
		if newest == nil || conn.authedOrder.Load() > newest.authedOrder.Load() {
			newest = conn
		}
	}
	return newest
}

func (c *serverConn) call(ctx context.Context, method string, params any, out any) error {
	id, reply, ok := c.calls.register()
	if !ok {
		return ErrCallAbandoned
	}
	defer c.calls.forget(id)
	var raw json.RawMessage
	if params != nil {
		encoded, err := json.Marshal(params)
		if err != nil {
			return fmt.Errorf("control: encoding %s parameters: %w", method, err)
		}
		raw = encoded
	}
	idRaw := json.RawMessage(strconv.Quote(id))
	payload, err := wire.Encode(wire.Request{JSONRPC: "2.0", ID: &idRaw, Method: method, Params: raw})
	if err != nil {
		return err
	}
	if !c.sendNow(payload) {
		return fmt.Errorf("control: %s could not be queued: the connection is not reading", method)
	}
	select {
	case result := <-reply:
		if result.err != nil {
			return result.err
		}
		if out == nil {
			return nil
		}
		if err := json.Unmarshal(result.result, out); err != nil {
			return fmt.Errorf("control: decoding the %s answer: %w", method, err)
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-c.ctx.Done():
		return ErrCallAbandoned
	}
}

// sendNow queues a payload and reports whether it was queued. Unlike an event,
// a request has no replay buffer behind it, so a dropped one must be known.
func (c *serverConn) sendNow(payload []byte) bool {
	if c.closed.Load() {
		return false
	}
	if c.pending.Load()+int64(len(payload)) > maxPendingBytes {
		return false
	}
	c.pending.Add(int64(len(payload)))
	select {
	case c.out <- payload:
		return true
	default:
		c.pending.Add(-int64(len(payload)))
		return false
	}
}

// routeAnswer handles a frame that answers one of the daemon's own requests. It
// reports false for a frame that is not an answer, which the caller dispatches
// as a request. Only an authenticated connection is ever sent a request, so an
// answer on any other connection is refused by being ignored.
func (c *serverConn) routeAnswer(frame []byte) bool {
	var envelope struct {
		JSONRPC string           `json:"jsonrpc"`
		ID      *json.RawMessage `json:"id"`
		Method  *string          `json:"method"`
		Result  json.RawMessage  `json:"result"`
		Error   *wire.Error      `json:"error"`
	}
	if err := json.Unmarshal(frame, &envelope); err != nil {
		return false
	}
	if envelope.Method != nil || envelope.ID == nil {
		return false
	}
	var id string
	if err := json.Unmarshal(*envelope.ID, &id); err != nil {
		// A numeric id was never ours; there is nothing to route it to.
		return true
	}
	if !c.authed.Load() {
		return true
	}
	c.calls.deliver(id, callResult{result: envelope.Result, err: envelope.Error})
	return true
}
