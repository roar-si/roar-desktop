package httpstack

import (
	"container/list"
	"errors"
	"sync"
	"time"
)

// The body store holds finished flows' captured bodies until the control plane
// collects them. Bodies never travel inside an event: a 16 MiB body would not
// fit a frame, and the event replay buffer is no place for megabytes. The
// flow-finished event describes each body, and the control plane reads it in
// 256 KiB chunks (`flows.body`) while it ingests the flow.
//
// The store is bounded by bytes and by age. A body the control plane never
// collected — it was gone, or busy longer than the age bound — is evicted and
// the read reports it as unavailable, which the history records as a cut body
// rather than a silently empty one.

const (
	// DefaultBodyStoreBytes bounds everything the store holds at once.
	DefaultBodyStoreBytes = 256 << 20
	// DefaultBodyStoreAge is how long an uncollected body is kept.
	DefaultBodyStoreAge = 10 * time.Minute
	// BodyChunkBytes is the largest slice one read returns.
	BodyChunkBytes = 256 << 10
)

// Body parts.
const (
	PartRequest  = "request"
	PartResponse = "response"
)

// ErrBodyUnavailable reports a body the store no longer holds.
var ErrBodyUnavailable = errors.New("httpstack: the body is no longer held; it was collected or evicted")

type storedBody struct {
	key   string
	data  []byte
	at    time.Time
	reads int
}

// BodyStore is the bounded holding area. It is safe for concurrent use.
type BodyStore struct {
	mu       sync.Mutex
	maxBytes int
	maxAge   time.Duration
	now      func() time.Time
	order    *list.List
	entries  map[string]*list.Element
	bytes    int
	evicted  int64
}

// NewBodyStore builds a store. Zero bounds take the defaults.
func NewBodyStore(maxBytes int, maxAge time.Duration, now func() time.Time) *BodyStore {
	if maxBytes <= 0 {
		maxBytes = DefaultBodyStoreBytes
	}
	if maxAge <= 0 {
		maxAge = DefaultBodyStoreAge
	}
	if now == nil {
		now = time.Now
	}
	return &BodyStore{maxBytes: maxBytes, maxAge: maxAge, now: now, order: list.New(), entries: map[string]*list.Element{}}
}

func bodyKey(flowID, part string) string { return flowID + "/" + part }

// Put holds a body. An empty body is not stored: its description says so.
func (s *BodyStore) Put(flowID, part string, data []byte) {
	if len(data) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := bodyKey(flowID, part)
	if element, ok := s.entries[key]; ok {
		s.removeLocked(element)
	}
	if len(data) > s.maxBytes {
		s.evicted++
		return
	}
	s.entries[key] = s.order.PushBack(&storedBody{key: key, data: data, at: s.now()})
	s.bytes += len(data)
	s.evictLocked()
}

// Read returns up to length bytes of a body from offset, and the body's total
// stored length. Reading the last chunk releases the body.
func (s *BodyStore) Read(flowID, part string, offset, length int) ([]byte, int, error) {
	if length <= 0 || length > BodyChunkBytes {
		length = BodyChunkBytes
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.evictLocked()
	element, ok := s.entries[bodyKey(flowID, part)]
	if !ok {
		return nil, 0, ErrBodyUnavailable
	}
	body := element.Value.(*storedBody)
	total := len(body.data)
	if offset < 0 || offset > total {
		return nil, total, errors.New("httpstack: the body offset is outside the body")
	}
	end := offset + length
	if end > total {
		end = total
	}
	chunk := append([]byte(nil), body.data[offset:end]...)
	if end == total {
		s.removeLocked(element)
	}
	return chunk, total, nil
}

// Release drops a flow's bodies, collected or not.
func (s *BodyStore) Release(flowID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, part := range []string{PartRequest, PartResponse} {
		if element, ok := s.entries[bodyKey(flowID, part)]; ok {
			s.removeLocked(element)
		}
	}
}

// Clear drops every body.
func (s *BodyStore) Clear() {
	s.mu.Lock()
	s.order.Init()
	s.entries = map[string]*list.Element{}
	s.bytes = 0
	s.mu.Unlock()
}

// Stats is the store's held bytes and how many bodies were evicted uncollected.
func (s *BodyStore) Stats() (bytes int, evicted int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bytes, s.evicted
}

func (s *BodyStore) removeLocked(element *list.Element) {
	body := element.Value.(*storedBody)
	s.order.Remove(element)
	delete(s.entries, body.key)
	s.bytes -= len(body.data)
}

func (s *BodyStore) evictLocked() {
	cutoff := s.now().Add(-s.maxAge)
	for front := s.order.Front(); front != nil; front = s.order.Front() {
		body := front.Value.(*storedBody)
		if s.bytes <= s.maxBytes && !body.at.Before(cutoff) {
			return
		}
		s.removeLocked(front)
		s.evicted++
	}
}
