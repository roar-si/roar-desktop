// Package flow owns the daemon's relay layer: what a flow is, how long it
// lives, how it is tracked, and what happens when there are too many of them.
//
// The protocol stack (internal/netstack) turns the tunnel's packets into
// accepted connections and datagram sessions; this package is what a backend
// uses to turn those into relays through real upstream sockets, and it owns
// five things the plan assigns to the flow layer:
//
//   - Lifecycle. Every flow is registered in a bounded table under its
//     5-tuple, carries an identifier the control plane can address, and is
//     finished exactly once — whether it ended cleanly, failed, or was torn
//     down wholesale by a Close.
//
//   - Correlation. A flow is keyed by its client and server 5-tuple and named
//     by a stable id ("tcp-17"), so the flow events the daemon emits can be
//     joined with status, captures and later process attribution.
//
//   - Bounds. The flow table holds at most MaxFlows live flows. A flow that
//     cannot be registered is refused — never silently queued — and the
//     refusal is counted.
//
//   - Backpressure. The TCP relay is a straight byte pump: a slow reader
//     blocks its writer, the kernel's send buffer fills, and the sender's
//     window closes. Nothing in the relay buffers unboundedly.
//
//   - Bounded queues with drop counters. Datagram relays queue through fixed
//     capacity queues; a full queue drops the datagram and counts the drop
//     rather than blocking, because the alternative is stalling the path that
//     feeds the tunnel.
//
// Upstream sockets are dialed through a Dialer bound to the machine's
// pre-existing default-route interface, so the daemon's own traffic escapes
// the route set it installed and never re-enters the tunnel.
package flow

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"roar.app/prowl/internal/ipc"
)

// Defaults for every Config field a caller leaves at zero.
const (
	// DefaultDialTimeout bounds one upstream dial. The plan's number: an
	// unreachable destination is a real connection failure for the
	// application after this long, never an open-then-die connection.
	DefaultDialTimeout = 10 * time.Second
	// DefaultPeekTimeout is how long the relay waits for the client's first
	// bytes before deciding the flow is server-first and passing it through.
	DefaultPeekTimeout = 5 * time.Second
	// DefaultPeekLimit is the most the relay buffers while identifying the
	// protocol. A protocol that has not said anything identifiable in 64 KiB
	// is relayed blind.
	DefaultPeekLimit = 64 * 1024
	// DefaultIdleTimeout closes a TCP relay after this long with no bytes in
	// either direction. Idle connections must end; a relay that holds a
	// kernel socket pair forever for a client that left is a leak.
	DefaultIdleTimeout = 5 * time.Minute
	// DefaultUDPIdleTimeout closes a datagram relay after this long with no
	// datagram in either direction. It is deliberately shorter than the TCP
	// idle: UDP sessions map one application exchange, not a long-lived
	// connection, and a stale 5-tuple holds an upstream socket.
	DefaultUDPIdleTimeout = 30 * time.Second
	// DefaultMaxFlows is the flow table's capacity. The plan's performance
	// target is 50k concurrent flows; the bound sits above it so the table is
	// never the first thing to break, and a runaway is still bounded.
	DefaultMaxFlows = 65536
	// DefaultQueueCapacity is how many datagrams one bounded queue holds. At
	// a typical DNS-sized datagram this is far more than a responsive peer
	// needs, and small enough that a stalled peer cannot accumulate memory.
	DefaultQueueCapacity = 256
)

// relayBufferSize is the copy buffer of the TCP relay. It bounds how far the
// relay reads ahead of its writer, which is the backpressure contract: no
// matter how fast one side produces, the relay never holds more than this much
// plus what the kernel buffers already hold.
const relayBufferSize = 32 * 1024

// maxDatagramSize is the largest UDP payload. Reads are sized to it so a
// datagram is never truncated by the relay's own buffer; the buffers come from
// a pool because a 64 KiB allocation per datagram would dominate small
// exchanges.
const maxDatagramSize = 65535

// ErrConfig is a configuration this package will not act on.
var ErrConfig = errors.New("flow: invalid configuration")

// ErrTooManyFlows is the flow table's bound. The caller refuses the
// connection — for TCP a reset, for UDP a silent close — and the refusal is
// counted, because a dropped flow under load is a performance boundary the
// status reports, not an error to hide.
var ErrTooManyFlows = errors.New("flow: the flow table is full")

// ErrClosed is reported by Start after Manager.Close. A closed manager is a
// teardown in progress; refusing a new flow is the whole point.
var ErrClosed = errors.New("flow: the flow table is closed")

// ErrIdleTimeout wraps every relay end that was an idle timeout rather than a
// peer's own close. A relay never ends silently: its outcome names the cause.
var ErrIdleTimeout = errors.New("flow: the flow went idle")

// Config bounds and times the relays. A zero field means the default; a
// negative field is refused, because a negative bound is a caller mistake and
// silently flipping it to the default would hide that.
type Config struct {
	// DialTimeout bounds one upstream dial.
	DialTimeout time.Duration
	// PeekTimeout is how long the relay waits for the client's first bytes.
	PeekTimeout time.Duration
	// PeekLimit is the most buffered while identifying the protocol.
	PeekLimit int
	// IdleTimeout closes a TCP relay idle this long.
	IdleTimeout time.Duration
	// UDPIdleTimeout closes a datagram relay idle this long.
	UDPIdleTimeout time.Duration
	// MaxFlows is the flow table's capacity.
	MaxFlows int
	// QueueCapacity is one bounded datagram queue's capacity.
	QueueCapacity int
}

// WithDefaults fills in the defaults a zero Config leaves out. Every consumer
// of a Config reads the result, never the raw value: a zero PeekLimit is "the
// default", not "zero bytes".
func (c Config) WithDefaults() Config {
	if c.DialTimeout == 0 {
		c.DialTimeout = DefaultDialTimeout
	}
	if c.PeekTimeout == 0 {
		c.PeekTimeout = DefaultPeekTimeout
	}
	if c.PeekLimit == 0 {
		c.PeekLimit = DefaultPeekLimit
	}
	if c.IdleTimeout == 0 {
		c.IdleTimeout = DefaultIdleTimeout
	}
	if c.UDPIdleTimeout == 0 {
		c.UDPIdleTimeout = DefaultUDPIdleTimeout
	}
	if c.MaxFlows == 0 {
		c.MaxFlows = DefaultMaxFlows
	}
	if c.QueueCapacity == 0 {
		c.QueueCapacity = DefaultQueueCapacity
	}
	return c
}

// validate refuses a negative bound. Zero means default; negative means the
// caller asked for something impossible.
func (c Config) validate() error {
	for name, d := range map[string]time.Duration{
		"dial timeout":   c.DialTimeout,
		"peek timeout":   c.PeekTimeout,
		"idle timeout":   c.IdleTimeout,
		"datagram idle":  c.UDPIdleTimeout,
		"peek limit":     time.Duration(c.PeekLimit),
		"flow bound":     time.Duration(c.MaxFlows),
		"queue capacity": time.Duration(c.QueueCapacity),
	} {
		if d < 0 {
			return fmt.Errorf("%w: the %s is negative", ErrConfig, name)
		}
	}
	return nil
}

// Key is a flow's 5-tuple: the transport protocol plus who is talking to
// whom. Client is the intercepted application's address; Server is the
// original destination the client addressed, extracted by the protocol stack.
type Key struct {
	Protocol string
	Client   netip.AddrPort
	Server   netip.AddrPort
}

// String renders the tuple the way the diagnostics read it.
func (k Key) String() string {
	return k.Protocol + " " + k.Client.String() + " > " + k.Server.String()
}

// Manager is the flow table: every live flow, its id, and the counters the
// backend's status reports.
//
// A Manager is safe for concurrent use. Start and Finish are called from the
// handler goroutines; Close is called once from the backend's teardown.
type Manager struct {
	config Config

	// mu guards the live table. It is a RWMutex because the capture's tap
	// reads it on the packet path while handlers register and finish flows.
	mu   sync.RWMutex
	live map[Key]*Handle
	seq  atomic.Uint64

	started  atomic.Int64
	finished atomic.Int64
	refused  atomic.Int64
	dropped  atomic.Int64

	ctx    context.Context
	cancel context.CancelFunc
}

// NewManager builds a flow table with the given bounds.
func NewManager(config Config) (*Manager, error) {
	if err := config.validate(); err != nil {
		return nil, err
	}
	config = config.WithDefaults()
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		config: config,
		live:   make(map[Key]*Handle),
		ctx:    ctx,
		cancel: cancel,
	}, nil
}

// Start registers a flow under key and returns its handle. The handle's
// context is cancelled when the flow is finished or the manager is closed,
// which is how a dial in progress and a parked relay are interrupted promptly.
//
// A flow that would exceed MaxFlows is refused with ErrTooManyFlows and the
// refusal is counted; a manager closed by Close refuses with ErrClosed.
func (m *Manager) Start(key Key) (*Handle, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.live == nil {
		return nil, ErrClosed
	}
	if err := m.ctx.Err(); err != nil {
		return nil, ErrClosed
	}
	if len(m.live) >= m.config.MaxFlows {
		m.refused.Add(1)
		return nil, fmt.Errorf("%w (%d live flows)", ErrTooManyFlows, len(m.live))
	}
	id := fmt.Sprintf("%s-%d", key.Protocol, m.seq.Add(1))
	handle := &Handle{
		ID:        id,
		Key:       key,
		manager:   m,
		startedAt: time.Now(),
	}
	handle.ctx, handle.cancel = context.WithCancel(m.ctx)
	m.live[key] = handle
	m.started.Add(1)
	return handle, nil
}

// Lookup answers with the live flow under key, or nil. The capture's tap uses
// it to join a packet to the flow it belongs to; the read is shared with the
// table's other readers and never blocks the packet path for long.
func (m *Manager) Lookup(key Key) *Handle {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.live == nil {
		return nil
	}
	return m.live[key]
}

// Finish ends a flow: it leaves the table, its context is cancelled, and
// everything it tracks is closed. Finish is idempotent; finishing an unknown
// handle — one that Close already ended — is not an error.
func (m *Manager) Finish(handle *Handle) {
	if handle == nil {
		return
	}
	m.mu.Lock()
	if m.live[handle.Key] == handle {
		delete(m.live, handle.Key)
	}
	m.mu.Unlock()
	m.finished.Add(1)
	handle.close()
}

// Close ends every live flow and refuses new ones. It is the fail-open
// teardown's inner step: every tracked connection is closed, every dial in
// progress is cancelled, and a Start that arrives later is refused.
func (m *Manager) Close() {
	m.mu.Lock()
	live := m.live
	m.live = nil
	m.mu.Unlock()
	m.cancel()
	for _, handle := range live {
		handle.close()
	}
}

// Live is how many flows are open right now.
func (m *Manager) Live() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return int64(len(m.live))
}

// Started is how many flows have been registered, refused ones included.
func (m *Manager) Started() int64 { return m.started.Load() }

// Finished is how many registered flows have ended.
func (m *Manager) Finished() int64 { return m.finished.Load() }

// Refused is how many flows the table's bound rejected.
func (m *Manager) Refused() int64 { return m.refused.Load() }

// Dropped is how many datagrams the bounded queues discarded under load.
func (m *Manager) Dropped() int64 { return m.dropped.Load() }

// Config is the bounds this manager runs with.
func (m *Manager) Config() Config { return m.config }

// Context is cancelled when the manager closes. Relays run under a handle's
// context, which derives from this one, so a teardown reaches a parked relay
// even before it touches the relay's sockets.
func (m *Manager) Context() context.Context { return m.ctx }

// Handle is one live flow. The handler goroutine owns it from Start until it
// calls Finish; Track registers everything that must die with the flow, so a
// teardown never waits on an idle timeout to reclaim a socket.
type Handle struct {
	ID  string
	Key Key

	manager   *Manager
	startedAt time.Time
	ctx       context.Context
	cancel    context.CancelFunc

	// process is the attribution that has landed for this flow, stored when
	// the resolver answers so a capture's tap can name the process behind a
	// packet without a second lookup.
	process atomic.Pointer[ipc.ProcessInfo]
	// announced records that the flow published its flow-started event. A
	// connection the protocol stack serves is reported as its exchanges, so
	// its connection-level handle is never announced — and a capture's
	// packet comment names only flows the control plane really saw, never a
	// handle that exists to bound the relay.
	announced atomic.Bool

	mu      sync.Mutex
	closers []io.Closer
	closed  bool
}

// SetProcess records the attribution that landed for this flow. The latest
// answer wins: a retry that resolves replaces an unresolved first answer.
func (h *Handle) SetProcess(info ipc.ProcessInfo) { h.process.Store(&info) }

// Process is the flow's attribution, or the zero value while it is
// unresolved.
func (h *Handle) Process() ipc.ProcessInfo {
	if info := h.process.Load(); info != nil {
		return *info
	}
	return ipc.ProcessInfo{}
}

// SetAnnounced records that the flow's start event was published.
func (h *Handle) SetAnnounced() { h.announced.Store(true) }

// Announced reports whether the flow's start event was published, which is
// what makes the flow one a capture's packet comment may name.
func (h *Handle) Announced() bool { return h.announced.Load() }

// Context is cancelled when the flow ends — by Finish, by Manager.Close, or by
// the manager's own context. A dial that runs under it cannot outlive the flow.
func (h *Handle) Context() context.Context { return h.ctx }

// StartedAt is when the flow was registered.
func (h *Handle) StartedAt() time.Time { return h.startedAt }

// Track registers c to be closed when the flow ends. Tracking a connection is
// what makes Stop prompt: without it, a relay parked on a read would hold its
// sockets until the idle timeout. Tracking something after the flow ended
// closes it immediately, because there is no later.
func (h *Handle) Track(c io.Closer) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		_ = c.Close()
		return
	}
	h.closers = append(h.closers, c)
	h.mu.Unlock()
}

// close cancels the flow and closes everything it tracks. It is idempotent.
func (h *Handle) close() {
	h.cancel()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	for _, c := range h.closers {
		_ = c.Close()
	}
	h.closers = nil
}
