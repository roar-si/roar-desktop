//go:build darwin

package netmon

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// The macOS source watches the kernel's routing socket. SystemConfiguration —
// the plan's named mechanism — is a daemon-side wrapper over these same
// kernel messages, and reading it needs cgo, which this module's cross-build
// policy keeps out of packages that must build for every target. The routing
// socket carries the interface, address and route events unchanged; the one
// thing it does not carry is the power transition, which the wall-clock
// watchdog below detects instead: the machine's suspension pauses its
// monotonic clock but not the wall clock, so a silent gap in the tick is a
// machine that slept and woke.

// darwinReadTimeout bounds one read so the loop wakes often enough to notice
// a close. Closing a socket another goroutine is blocked on is not something
// the BSD sockets promise to handle, so the timeout is the exit mechanism.
const darwinReadTimeout = 250 * time.Millisecond

// darwinSource watches the kernel's routing socket and the wall clock.
type darwinSource struct {
	fd      int
	events  chan Event
	done    chan struct{}
	closed  sync.Once
	dropped atomic.Int64
}

// newSource opens the routing socket and starts the read loop and the
// wall-clock watchdog.
func newSource() (Source, error) {
	fd, err := unix.Socket(unix.AF_ROUTE, unix.SOCK_RAW, 0)
	if err != nil {
		return nil, fmt.Errorf("netmon: opening the routing socket: %w", err)
	}
	timeout := unix.NsecToTimeval(darwinReadTimeout.Nanoseconds())
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &timeout); err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("netmon: setting the routing socket read timeout: %w", err)
	}
	s := &darwinSource{
		fd:     fd,
		events: make(chan Event, 64),
		done:   make(chan struct{}),
	}
	go s.read()
	go s.watchClock()
	return s, nil
}

// Events streams the kernel's change events.
func (s *darwinSource) Events(context.Context) <-chan Event { return s.events }

// Close stops the read loop, the watchdog and the socket. It is idempotent.
func (s *darwinSource) Close() error {
	s.closed.Do(func() {
		close(s.done)
		unix.Close(s.fd)
	})
	return nil
}

// read turns routing-socket messages into events until the source is closed.
func (s *darwinSource) read() {
	defer close(s.events)
	buffer := make([]byte, 2048)
	for {
		select {
		case <-s.done:
			return
		default:
		}
		size, err := unix.Read(s.fd, buffer)
		if err != nil {
			if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EINTR) {
				continue
			}
			return
		}
		for _, event := range parseRouteEvents(buffer[:size]) {
			s.deliver(event)
		}
	}
}

// watchClock ticks the wall clock and feeds the watchdog.
func (s *darwinSource) watchClock() {
	ticker := time.NewTicker(clockTickInterval)
	defer ticker.Stop()
	watchForSleepWake(s.done, ticker.C, s.deliver, time.Now)
}

// deliver hands an event to the monitor, or counts the drop when nobody is
// keeping up.
func (s *darwinSource) deliver(event Event) {
	select {
	case <-s.done:
		return
	default:
	}
	select {
	case s.events <- event:
	default:
		s.dropped.Add(1)
	}
}

// The watchdog's shape: a tick this often, a jump this large means sleep.
const (
	clockTickInterval = time.Second
	clockJumpMinimum  = 10 * time.Second
)

// watchForSleepWake ticks the wall clock and reports a wake when a tick
// arrives long after the last one — the signature of a machine that was
// suspended between the two. The comparison is on wall seconds, not on
// time.Time differences: Go's Sub consults the monotonic clock, which does
// not advance while the machine sleeps and would hide the very gap this
// looks for. A wall-clock step of the same size (a manual clock set) reports
// the same wake; the reaction — re-checking the machine's topology — is
// harmless there, which is why the shortcut is taken. now is a seam for
// tests.
func watchForSleepWake(done <-chan struct{}, ticks <-chan time.Time, deliver func(Event), now func() time.Time) {
	last := now()
	for {
		select {
		case <-done:
			return
		case <-ticks:
			current := now()
			if gap := current.Unix() - last.Unix(); gap >= int64((clockJumpMinimum+clockTickInterval)/time.Second) {
				deliver(Event{
					Kind:   KindWake,
					Reason: fmt.Sprintf("the machine's clock jumped %ds, which is what sleeping does", gap),
				})
			}
			last = current
		}
	}
}

// routeMessageHeaderSize is the fixed prefix every routing-socket message
// starts with: rtm_msglen (uint16), rtm_version (uint8), rtm_type (uint8).
const routeMessageHeaderSize = 4

// parseRouteEvents decodes one routing-socket buffer into the events it
// carries. It is pure so tests can feed it hand-built messages.
//
// It walks the header itself instead of calling syscall.ParseRoutingMessage,
// which reaches the message through unsafe.Pointer casts. That cast is what the
// race detector's checkptr instrumentation rejects — "converted pointer
// straddles multiple allocations" — and this parse runs on every read of the
// live routing socket, so the crash was reachable in the daemon, not only in
// the test that happened to trigger it first.
func parseRouteEvents(buffer []byte) []Event {
	var events []Event
	for offset := 0; offset+routeMessageHeaderSize <= len(buffer); {
		length := int(binary.NativeEndian.Uint16(buffer[offset : offset+2]))
		// A length shorter than the header cannot advance the walk, and one
		// past the buffer is a truncated message. Either way the rest is not
		// trustworthy, so the whole buffer is dropped rather than half-read.
		if length < routeMessageHeaderSize || offset+length > len(buffer) {
			return nil
		}
		if event, ok := eventForRouteMessage(buffer[offset+3]); ok {
			events = append(events, event)
		}
		offset += length
	}
	return events
}

// eventForRouteMessage classifies one routing-socket message by its rtm_type.
// Interface and address changes get their own kinds because the monitor reacts
// to them differently; everything else is a routing-table change.
func eventForRouteMessage(messageType byte) (Event, bool) {
	switch messageType {
	case syscall.RTM_IFINFO, syscall.RTM_IFINFO2:
		return Event{Kind: KindInterface, Reason: "an interface changed"}, true
	case syscall.RTM_NEWADDR, syscall.RTM_DELADDR:
		return Event{Kind: KindAddress, Reason: "an interface address changed"}, true
	case syscall.RTM_ADD, syscall.RTM_DELETE, syscall.RTM_CHANGE, syscall.RTM_GET,
		syscall.RTM_LOSING, syscall.RTM_REDIRECT, syscall.RTM_MISS, syscall.RTM_LOCK,
		syscall.RTM_RESOLVE, syscall.RTM_GET2:
		return Event{Kind: KindRoute, Reason: "the routing table changed"}, true
	default:
		return Event{}, false
	}
}
