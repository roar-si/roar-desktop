package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// DialError distinguishes "nothing is listening" from "something is listening
// and refused us". A caller deciding whether an endpoint is stale needs that
// difference: a refused dial means a live peer owns the path, and removing the
// path would steal it.
var ErrNoListener = errors.New("control: nothing is listening on the endpoint")

// DialTimeout bounds how long Dial waits for a peer. A local endpoint either
// accepts immediately or is not there; the extra time is only for a busy
// service manager.
const DialTimeout = 3 * time.Second

// Client is a control-plane peer. It is deliberately small: the daemon's own
// CLI needs the handshake, status and doctor, and the end-to-end test needs the
// same path a real app takes. Events are not delivered through it — the buffer
// and events.since exist for a control plane that reconnects, and a one-shot CLI
// has nothing to do with a stream.
type Client struct {
	conn net.Conn

	writeMu sync.Mutex
	mu      sync.Mutex
	nextID  int64
	pending map[int64]chan callResult
	closed  bool
	err     error
	done    chan struct{}

	// readErr is set once the reader stops, so a later call reports why rather
	// than blocking until its own deadline.
	readErr error

	// handler answers the requests the daemon sends this client, such as
	// ca.leaf. Nil refuses every one with an unknown-method error.
	handler RequestHandler
}

// RequestHandler answers one request the daemon sent. It runs on its own
// goroutine, so a slow answer never stalls the read loop.
type RequestHandler func(method string, params json.RawMessage) (any, *wire.Error)

// HandleRequests installs the handler for the daemon's requests. Call it before
// the handshake: the daemon may ask as soon as the connection is authenticated.
func (c *Client) HandleRequests(handler RequestHandler) {
	c.mu.Lock()
	c.handler = handler
	c.mu.Unlock()
}

// answer runs the handler for one daemon request and writes its reply.
func (c *Client) answer(id *json.RawMessage, method string, params json.RawMessage) {
	c.mu.Lock()
	handler := c.handler
	c.mu.Unlock()
	var response wire.Response
	if handler == nil {
		response = wire.NewError(id, wire.UnknownMethod(method))
	} else {
		result, rpcErr := handler(method, params)
		if rpcErr != nil {
			response = wire.NewError(id, rpcErr)
		} else {
			response = wire.NewResult(id, result)
		}
	}
	payload, err := wire.Encode(response)
	if err != nil {
		return
	}
	c.writeMu.Lock()
	err = wire.WriteFrame(c.conn, payload)
	c.writeMu.Unlock()
	if err != nil {
		c.fail(err)
	}
}

type callResult struct {
	result json.RawMessage
	err    *wire.Error
}

// Dial opens the endpoint without authenticating. The caller must send
// system.hello before any other method, which is what the server enforces.
func Dial(ctx context.Context, endpoint string) (*Client, error) {
	if endpoint == "" {
		return nil, ErrNoEndpoint
	}
	dialCtx, cancel := context.WithTimeout(ctx, DialTimeout)
	defer cancel()
	conn, err := dialEndpoint(dialCtx, endpoint)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || isConnectionRefused(err) {
			return nil, fmt.Errorf("%w: %s", ErrNoListener, endpoint)
		}
		return nil, fmt.Errorf("control: connecting to %s: %w", endpoint, err)
	}
	return NewClient(conn), nil
}

// NewClient speaks the protocol over an already open connection. Dial is the
// production entry point; tests use this over an in-memory pipe.
func NewClient(conn net.Conn) *Client {
	client := &Client{
		conn:    conn,
		pending: make(map[int64]chan callResult),
		done:    make(chan struct{}),
	}
	go client.readLoop()
	return client
}

// Hello performs the handshake and returns what the daemon says it is.
func (c *Client) Hello(ctx context.Context, token, clientVersion string) (ipc.HelloResult, error) {
	var result ipc.HelloResult
	err := c.Call(ctx, MethodHello, ipc.HelloParams{
		Protocol:      wire.ProtocolVersion,
		ClientVersion: clientVersion,
		Token:         token,
	}, &result)
	return result, err
}

// Call sends one request and decodes its result into out. A daemon refusal is
// returned as *wire.Error so a caller can act on the typed code rather than
// parse the message.
//
// A context that is already done stops the call before it is sent. Sending it
// anyway would execute a request the caller has abandoned, and because the
// daemon answers a local call in microseconds the reply could win the race
// against ctx.Done and report a success nobody asked for.
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("control: %s was not sent: %w", method, err)
	}
	if err := c.beginCall(); err != nil {
		return err
	}
	id := c.allocateID()
	reply := make(chan callResult, 1)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return c.closeError()
	}
	c.pending[id] = reply
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}()

	var raw json.RawMessage
	if params != nil {
		encoded, err := json.Marshal(params)
		if err != nil {
			return fmt.Errorf("control: encoding %s parameters: %w", method, err)
		}
		raw = encoded
	}
	idRaw := json.RawMessage(fmt.Sprintf("%d", id))
	payload, err := wire.Encode(wire.Request{
		JSONRPC: "2.0",
		ID:      &idRaw,
		Method:  method,
		Params:  raw,
	})
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	err = wire.WriteFrame(c.conn, payload)
	c.writeMu.Unlock()
	if err != nil {
		c.fail(err)
		return fmt.Errorf("control: sending %s: %w", method, err)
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
			return fmt.Errorf("control: decoding the %s result: %w", method, err)
		}
		return nil
	case <-ctx.Done():
		return fmt.Errorf("control: waiting for %s: %w", method, ctx.Err())
	case <-c.done:
		// The reader stopped; a reply may still have landed in the channel.
		select {
		case result := <-reply:
			if result.err != nil {
				return result.err
			}
			if out == nil {
				return nil
			}
			return json.Unmarshal(result.result, out)
		default:
			return c.closeError()
		}
	}
}

// beginCall reports the reason a call cannot be made.
func (c *Client) beginCall() error {
	select {
	case <-c.done:
		return c.closeError()
	default:
		return nil
	}
}

// allocateID returns the next request id.
func (c *Client) allocateID() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextID++
	return c.nextID
}

// readLoop routes responses to their callers and discards notifications. The
// server may push events at any time, including between a request and its
// reply, so the stream cannot be read request-by-request.
func (c *Client) readLoop() {
	for {
		frame, err := wire.ReadFrame(c.conn)
		if err != nil {
			c.fail(err)
			return
		}
		var envelope struct {
			ID     *json.RawMessage `json:"id"`
			Method string           `json:"method"`
			Params json.RawMessage  `json:"params"`
			Result json.RawMessage  `json:"result"`
			Error  *wire.Error      `json:"error"`
		}
		if err := json.Unmarshal(frame, &envelope); err != nil {
			// A frame the client cannot parse is a protocol violation; the
			// stream's framing is still intact, so keep reading rather than
			// tearing down a live channel over one bad message.
			continue
		}
		if envelope.ID == nil {
			continue
		}
		if envelope.Method != "" {
			// A request from the daemon, such as ca.leaf.
			go c.answer(envelope.ID, envelope.Method, envelope.Params)
			continue
		}
		var id int64
		if err := json.Unmarshal(*envelope.ID, &id); err != nil {
			continue
		}
		c.mu.Lock()
		reply, ok := c.pending[id]
		delete(c.pending, id)
		c.mu.Unlock()
		if !ok {
			continue
		}
		reply <- callResult{result: envelope.Result, err: envelope.Error}
	}
}

// fail records the first fatal error and wakes every waiter.
func (c *Client) fail(err error) {
	c.mu.Lock()
	if c.readErr == nil {
		c.readErr = err
	}
	alreadyClosed := c.closed
	c.closed = true
	waiters := make([]chan callResult, 0, len(c.pending))
	for id, reply := range c.pending {
		waiters = append(waiters, reply)
		delete(c.pending, id)
	}
	c.mu.Unlock()
	if alreadyClosed {
		return
	}
	close(c.done)
	for _, reply := range waiters {
		select {
		case reply <- callResult{err: &wire.Error{Code: wire.CodeInternal, Message: c.message()}}:
		default:
		}
	}
	_ = c.conn.Close()
}

// closeError describes why the connection ended.
func (c *Client) closeError() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.readErr == nil {
		return errors.New("control: the connection to the daemon is closed")
	}
	if errors.Is(c.readErr, io.EOF) || errors.Is(c.readErr, net.ErrClosed) {
		return errors.New("control: the daemon closed the connection")
	}
	return fmt.Errorf("control: the connection to the daemon ended: %w", c.readErr)
}

func (c *Client) message() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.readErr == nil {
		return "The connection to the daemon is closed."
	}
	return "The connection to the daemon ended: " + c.readErr.Error()
}

// Close ends the connection.
func (c *Client) Close() error {
	c.fail(net.ErrClosed)
	return nil
}
