package flow

import (
	"testing"
)

func TestQueueDeliversInOrderUnderCapacity(t *testing.T) {
	m, err := NewManager(Config{QueueCapacity: 4})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer m.Close()
	q := m.newQueue()

	for _, datagram := range [][]byte{[]byte("one"), []byte("two"), []byte("three")} {
		if !q.Push(datagram) {
			t.Fatalf("%q was refused by a queue with room", datagram)
		}
	}
	if q.Len() != 3 {
		t.Fatalf("the queue holds %d datagrams, want 3", q.Len())
	}
	for _, want := range []string{"one", "two", "three"} {
		got, ok := q.Pop()
		if !ok {
			t.Fatalf("the queue lost %q", want)
		}
		if string(got) != want {
			t.Fatalf("the queue delivered %q out of order, want %q", got, want)
		}
	}
	if m.Dropped() != 0 {
		t.Fatalf("a queue under capacity counted %d drops", m.Dropped())
	}
}

func TestQueueDropsWhenFullAndCounts(t *testing.T) {
	m, _ := NewManager(Config{QueueCapacity: 2})
	defer m.Close()
	q := m.newQueue()

	for i := 0; i < 2; i++ {
		if !q.Push([]byte("fitting")) {
			t.Fatal("a fitting datagram was refused")
		}
	}
	for i := 0; i < 5; i++ {
		if q.Push([]byte("overflow")) {
			t.Fatal("an overflow datagram was queued")
		}
	}
	if m.Dropped() != 5 {
		t.Fatalf("the overflow counted %d drops, want 5", m.Dropped())
	}
	if q.Len() != 2 {
		t.Fatalf("the queue holds %d datagrams, want its bound of 2", q.Len())
	}

	// The drop counter is the manager's: every queue's losses land in the one
	// place the status reports.
	other := m.newQueue()
	other.Push([]byte("x"))
	other.Push([]byte("y"))
	other.Push([]byte("z"))
	if m.Dropped() != 6 {
		t.Fatalf("the manager counted %d drops across queues, want 6", m.Dropped())
	}
}

func TestQueueCloseDrainsThenReportsClosed(t *testing.T) {
	m, _ := NewManager(Config{QueueCapacity: 8})
	defer m.Close()
	q := m.newQueue()

	q.Push([]byte("first"))
	q.Push([]byte("second"))
	q.Close()
	q.Close() // idempotent

	for _, want := range []string{"first", "second"} {
		got, ok := q.Pop()
		if !ok {
			t.Fatalf("a closed queue lost %q", want)
		}
		if string(got) != want {
			t.Fatalf("the drained datagram = %q, want %q", got, want)
		}
	}
	if _, ok := q.Pop(); ok {
		t.Fatal("a closed and drained queue still delivered a datagram")
	}

	// A push after the close is a counted drop, not a panic and not a queued
	// datagram nobody will ever see.
	if q.Push([]byte("late")) {
		t.Fatal("a closed queue accepted a datagram")
	}
	if m.Dropped() != 1 {
		t.Fatalf("a push to a closed queue counted %d drops, want 1", m.Dropped())
	}
}
