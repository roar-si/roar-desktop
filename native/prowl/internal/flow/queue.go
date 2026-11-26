package flow

import (
	"sync"
	"sync/atomic"
)

// Queue is one bounded datagram queue. Push never blocks: a datagram that does
// not fit is dropped and counted, because the alternative to dropping under
// load is blocking the goroutine that feeds the tunnel's read path, and a
// stalled tunnel is worse than a lost datagram. UDP loses datagrams at every
// buffer on the path anyway — the kernel's, the peer's — so a queue that drops
// under overload behaves like every other buffer on the path, with the
// difference that this one counts what it dropped.
//
// A Queue is safe for concurrent use. One producer pushes until it closes the
// queue; one consumer pops until Pop reports it closed and drained.
type Queue struct {
	mu      sync.RWMutex
	ch      chan []byte
	closed  bool
	dropped *atomic.Int64
}

// newQueue builds a queue whose drops count into the manager's counter.
func (m *Manager) newQueue() *Queue {
	return &Queue{
		ch:      make(chan []byte, m.config.QueueCapacity),
		dropped: &m.dropped,
	}
}

// Push queues one datagram and reports whether it was queued. A datagram that
// does not fit, or that arrives after the queue was closed, is dropped and
// counted — a producer that races its own close loses the datagram, which is
// what closing a queue means.
//
// The send happens under the read lock so a concurrent Close cannot close the
// channel underneath a send; a send on a closed channel would panic. The
// critical section never blocks — the select has a default — so the lock costs
// nothing on the path where it matters.
func (q *Queue) Push(datagram []byte) bool {
	q.mu.RLock()
	defer q.mu.RUnlock()
	if q.closed {
		q.dropped.Add(1)
		return false
	}
	select {
	case q.ch <- datagram:
		return true
	default:
		q.dropped.Add(1)
		return false
	}
}

// Pop waits for the next datagram. ok is false once the queue is closed and
// drained; everything pushed before the close is still delivered.
func (q *Queue) Pop() ([]byte, bool) {
	datagram, ok := <-q.ch
	return datagram, ok
}

// Close closes the queue. A consumer blocked in Pop finishes draining what was
// pushed and then observes the close. It is idempotent.
func (q *Queue) Close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.closed {
		q.closed = true
		close(q.ch)
	}
}

// Len is how many datagrams are queued right now.
func (q *Queue) Len() int { return len(q.ch) }
