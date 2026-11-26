//go:build darwin

package netmon

import (
	"context"
	"encoding/binary"
	"sync"
	"testing"
	"time"
)

// The darwin tests pin what can be pinned without suspending a machine or
// changing its routes: the clock watchdog's jump detection, the routing
// socket's message decoding against hand-built kernel messages, and the
// socket's own open/close.

func TestDarwinWatchForSleepWakeDetectsAJump(t *testing.T) {
	done := make(chan struct{})
	ticks := make(chan time.Time)
	delivered := make(chan Event, 8)
	// The watcher reads the clock from its own goroutine while the test moves it
	// forward, so the clock is guarded. The race detector is on in every job that
	// runs this test, and an unsynchronised shared time.Time fails there.
	var clockMu sync.Mutex
	current := time.Unix(1_000_000, 0)
	advance := func(by time.Duration) {
		clockMu.Lock()
		defer clockMu.Unlock()
		current = current.Add(by)
	}
	now := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return current
	}

	go watchForSleepWake(done, ticks, func(event Event) { delivered <- event }, now)

	// Two ordinary ticks report nothing.
	advance(time.Second)
	ticks <- time.Now()
	advance(time.Second)
	ticks <- time.Now()
	select {
	case event := <-delivered:
		t.Fatalf("two ordinary ticks delivered %v", event)
	case <-time.After(50 * time.Millisecond):
	}

	// A suspension between ticks shows up as a wall-clock jump.
	advance(30 * time.Second)
	ticks <- time.Now()
	select {
	case event := <-delivered:
		if event.Kind != KindWake {
			t.Fatalf("the jump delivered a %s event, want %s", event.Kind, KindWake)
		}
		if event.Reason == "" {
			t.Fatal("the wake carries no reason")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the jump was not delivered")
	}

	close(done)
}

func TestDarwinParseRouteEvents(t *testing.T) {
	// rt_msghdr is 92 bytes; a route addition whose addrs field names none is
	// still a route event.
	route := make([]byte, 92)
	binary.LittleEndian.PutUint16(route[0:2], 92) // rtm_msglen
	route[2] = 5                                  // rtm_version
	route[3] = 0x01                               // rtm_type: RTM_ADD
	if events := parseRouteEvents(route); len(events) != 1 || events[0].Kind != KindRoute {
		t.Fatalf("a route addition produced %+v, want one route event", events)
	}

	// ifa_msghdr rides behind rt_msghdr for address messages.
	addr := make([]byte, 92+16)
	binary.LittleEndian.PutUint16(addr[0:2], uint16(len(addr)))
	addr[2] = 5
	addr[3] = 0x0C // rtm_type: RTM_NEWADDR
	if events := parseRouteEvents(addr); len(events) != 1 || events[0].Kind != KindAddress {
		t.Fatalf("an address message produced %+v, want one address event", events)
	}

	if events := parseRouteEvents([]byte{1, 2, 3}); events != nil {
		t.Fatalf("a truncated buffer produced %v, want nothing", events)
	}
}

func TestDarwinSourceOpensAndCloses(t *testing.T) {
	source, err := newSource()
	if err != nil {
		t.Fatalf("opening the routing socket: %v", err)
	}
	if source.Events(context.Background()) == nil {
		t.Fatal("the source carries no event channel")
	}
	if err := source.Close(); err != nil {
		t.Fatalf("closing the source: %v", err)
	}
	if err := source.Close(); err != nil {
		t.Fatalf("closing the source twice: %v", err)
	}
}
