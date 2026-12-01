package httpstack

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
)

// Breakpoints hold exchanges a rule paused until the control plane decides
// what they carry from here. The daemon holds the connection; the control plane
// shows the person (or the agent) what is waiting, masked, and answers with a
// patch through `breakpoints.resume`.
//
// A hold is bounded three ways, so a forgotten pause can never hold a
// connection forever: the control plane's own expiry (it answers `expired`),
// the daemon's slightly longer backstop, and the exchange's client going away.
// Whenever a hold ends without the control plane's decision, a
// breakpoint-released event tells it to take the pause off the screen.

// DefaultBreakpointTimeout backs up the control plane's two-minute expiry.
const DefaultBreakpointTimeout = 130 * time.Second

// maxHeld matches the control plane's own bound on paused flows.
const maxHeld = 100

// ErrBreakpointExpired ends an exchange whose hold expired or was released
// without a decision.
var ErrBreakpointExpired = errors.New("The breakpoint expired or was released before it was resumed.")

// BreakpointRefusal is a hold that could not be made; the exchange is answered
// 503 with its message.
type BreakpointRefusal struct{ Message string }

func (e *BreakpointRefusal) Error() string { return e.Message }

type held struct {
	id     string
	flowID string
	stage  string
	since  time.Time
	reply  chan ipc.BreakpointResumeParams
}

// Breakpoints is the registry. It is safe for concurrent use.
type Breakpoints struct {
	mu      sync.Mutex
	held    map[string]*held
	next    uint64
	emitter Emitter
	timeout time.Duration
	now     func() time.Time
	// available reports whether a control plane is connected to answer. A
	// pause nobody can answer is refused rather than held to its timeout.
	available func() bool
}

// NewBreakpoints builds a registry. available may be nil, meaning always.
func NewBreakpoints(emitter Emitter, available func() bool, timeout time.Duration) *Breakpoints {
	if timeout <= 0 {
		timeout = DefaultBreakpointTimeout
	}
	return &Breakpoints{held: map[string]*held{}, emitter: emitter, timeout: timeout, now: time.Now, available: available}
}

// Hold pauses an exchange and waits for the control plane's decision. The
// returned decision is one of: a patch to continue with, a mock, a drop. An
// expired hold returns ErrBreakpointExpired; a refused one *BreakpointRefusal.
func (b *Breakpoints) Hold(ctx context.Context, stage string, detail ipc.BreakpointDetail) (ipc.BreakpointResumeParams, error) {
	if b.available != nil && !b.available() {
		return ipc.BreakpointResumeParams{}, &BreakpointRefusal{Message: "Roar is not connected to the network daemon, so this exchange could not pause at its breakpoint."}
	}
	b.mu.Lock()
	if len(b.held) >= maxHeld {
		b.mu.Unlock()
		return ipc.BreakpointResumeParams{}, &BreakpointRefusal{Message: fmt.Sprintf("Too many flows are waiting at breakpoints (%d). Resume or drop one before another can pause.", maxHeld)}
	}
	b.next++
	entry := &held{
		id:     "bp" + strconv.FormatUint(b.next, 10),
		flowID: detail.FlowID,
		stage:  stage,
		since:  b.now(),
		reply:  make(chan ipc.BreakpointResumeParams, 1),
	}
	b.held[entry.id] = entry
	b.mu.Unlock()

	detail.ExpiresAt = entry.since.Add(b.timeout).UnixMilli()
	if detail.Headers == nil {
		detail.Headers = []ipc.Header{}
	}
	if b.emitter != nil {
		b.emitter.Emit(ipc.Event{Type: ipc.EventBreakpoint, ID: entry.id, Stage: stage, Breakpoint: &detail})
	}

	timer := time.NewTimer(b.timeout)
	defer timer.Stop()
	select {
	case decision := <-entry.reply:
		switch {
		case decision.Expired:
			return decision, ErrBreakpointExpired
		case decision.Reject != nil:
			return decision, &BreakpointRefusal{Message: *decision.Reject}
		}
		return decision, nil
	case <-timer.C:
		b.release(entry.id)
		return ipc.BreakpointResumeParams{}, ErrBreakpointExpired
	case <-ctx.Done():
		b.release(entry.id)
		return ipc.BreakpointResumeParams{}, ctx.Err()
	}
}

// release ends a hold without a decision and tells the control plane.
func (b *Breakpoints) release(id string) {
	b.mu.Lock()
	_, ok := b.held[id]
	delete(b.held, id)
	b.mu.Unlock()
	if ok && b.emitter != nil {
		b.emitter.Emit(ipc.Event{Type: ipc.EventBreakpointReleased, ID: id})
	}
}

// Resume delivers the control plane's decision to a held exchange.
func (b *Breakpoints) Resume(_ context.Context, params ipc.BreakpointResumeParams) (ipc.BreakpointsResult, error) {
	b.mu.Lock()
	entry, ok := b.held[params.ID]
	if ok && entry.stage != params.Stage {
		b.mu.Unlock()
		return b.List(), fmt.Errorf("breakpoint %s is held at the %s stage, not the %s stage", params.ID, entry.stage, params.Stage)
	}
	delete(b.held, params.ID)
	b.mu.Unlock()
	if !ok {
		return b.List(), fmt.Errorf("breakpoint %s is no longer waiting; it may have expired or been resumed already", params.ID)
	}
	entry.reply <- params
	return b.List(), nil
}

// Clear releases every held exchange as expired, as when interception stops.
func (b *Breakpoints) Clear(context.Context) (ipc.BreakpointsResult, error) {
	b.mu.Lock()
	entries := make([]*held, 0, len(b.held))
	for id, entry := range b.held {
		entries = append(entries, entry)
		delete(b.held, id)
	}
	b.mu.Unlock()
	for _, entry := range entries {
		entry.reply <- ipc.BreakpointResumeParams{ID: entry.id, Stage: entry.stage, Expired: true}
		if b.emitter != nil {
			b.emitter.Emit(ipc.Event{Type: ipc.EventBreakpointReleased, ID: entry.id})
		}
	}
	return b.List(), nil
}

// List reports what is held, oldest first.
func (b *Breakpoints) List() ipc.BreakpointsResult {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]ipc.BreakpointInfo, 0, len(b.held))
	for _, entry := range b.held {
		out = append(out, ipc.BreakpointInfo{ID: entry.id, Stage: entry.stage, Since: entry.since.UnixMilli()})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Since < out[j].Since || (out[i].Since == out[j].Since && out[i].ID < out[j].ID)
	})
	return ipc.BreakpointsResult{Breakpoints: out}
}

// Count is how many exchanges are held.
func (b *Breakpoints) Count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.held)
}
