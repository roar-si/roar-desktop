package control

import (
	"encoding/json"
	"sync"
	"time"
)

// EventBuffer keeps the tail of what the daemon pushed, so a control plane that
// reconnects can ask for the events after the last sequence number it saw
// instead of losing them. It is bounded in both count and age: a flow storm
// must not let the buffer grow without limit, and an event older than the
// window is no longer useful for correlation.
type EventBuffer struct {
	capacity int
	ttl      time.Duration
	now      func() time.Time

	mu      sync.Mutex
	entries []bufferedEvent
	latest  int64
}

// bufferedEvent is one encoded event and when it was recorded.
type bufferedEvent struct {
	seq     int64
	at      time.Time
	payload json.RawMessage
}

// DefaultEventCapacity is how many events the buffer keeps.
const DefaultEventCapacity = 10_000

// DefaultEventTTL is how long an event stays replayable.
const DefaultEventTTL = 60 * time.Second

// NewEventBuffer builds a buffer with the default bounds.
func NewEventBuffer() *EventBuffer {
	return &EventBuffer{capacity: DefaultEventCapacity, ttl: DefaultEventTTL, now: time.Now}
}

// Append records an event that already carries seq and returns nothing: the
// caller owns the numbering so the payload it marshalled and the buffer agree
// on the sequence without a rewrite.
func (b *EventBuffer) Append(seq int64, payload []byte) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if seq > b.latest {
		b.latest = seq
	}
	b.entries = append(b.entries, bufferedEvent{seq: seq, at: b.now(), payload: append(json.RawMessage(nil), payload...)})
	b.evictLocked()
}

// Since returns every buffered event with a sequence number greater than seq,
// together with the buffer's current bounds. Truncated is true when the
// requested sequence had already fallen out, which tells the control plane the
// gap is real and must be reported as incomplete rather than closed silently.
func (b *EventBuffer) Since(seq int64) (events []json.RawMessage, oldest int64, latest int64, truncated bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.evictLocked()
	latest = b.latest
	if len(b.entries) == 0 {
		// Nothing is replayable, so any sequence the caller has not reached is
		// a gap. A caller that already saw the latest is not behind.
		return nil, 0, latest, seq < latest
	}
	oldest = b.entries[0].seq
	// seq+1 < oldest means the entry immediately after seq is gone: the caller
	// saw up to seq, and the buffer's oldest retained event is later than that.
	if seq+1 < oldest {
		truncated = true
	}
	events = make([]json.RawMessage, 0, len(b.entries))
	for _, entry := range b.entries {
		if entry.seq > seq {
			events = append(events, entry.payload)
		}
	}
	return events, oldest, latest, truncated
}

// Latest is the most recent sequence number, or zero before the first event.
func (b *EventBuffer) Latest() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.latest
}

// Len is how many events are currently replayable.
func (b *EventBuffer) Len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.entries)
}

// evictLocked drops entries past the age window and then past the count limit.
func (b *EventBuffer) evictLocked() {
	cutoff := b.now().Add(-b.ttl)
	drop := 0
	for drop < len(b.entries) && b.entries[drop].at.Before(cutoff) {
		drop++
	}
	if excess := len(b.entries) - drop - b.capacity; excess > 0 {
		drop += excess
	}
	if drop > 0 {
		remaining := len(b.entries) - drop
		copy(b.entries, b.entries[drop:])
		b.entries = b.entries[:remaining]
	}
}
