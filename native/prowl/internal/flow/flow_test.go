package flow

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"testing"
	"time"
)

// tuple builds a Key for the tests. Distinct arguments give distinct tuples,
// and the exact addresses do not matter: nothing here touches a socket.
func tuple(protocol string, client, server int) Key {
	return Key{
		Protocol: protocol,
		Client:   netip.AddrPortFrom(netip.MustParseAddr("192.0.2.10"), uint16(client)),
		Server:   netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), uint16(server)),
	}
}

// trackingCloser records when it was closed, so a test can assert a teardown
// reached the things a flow tracked.
type trackingCloser struct {
	closed chan struct{}
	once   bool
}

func newTrackingCloser() *trackingCloser {
	return &trackingCloser{closed: make(chan struct{})}
}

func (c *trackingCloser) Close() error {
	if c.once {
		return nil
	}
	c.once = true
	close(c.closed)
	return nil
}

func (c *trackingCloser) waitClosed(t *testing.T) {
	t.Helper()
	select {
	case <-c.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the closer was never closed")
	}
}

func TestManagerTracksTheLifecycle(t *testing.T) {
	m, err := NewManager(Config{})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer m.Close()

	if m.Live() != 0 {
		t.Fatalf("a fresh manager reports %d live flows", m.Live())
	}
	first, err := m.Start(tuple("tcp", 1000, 443))
	if err != nil {
		t.Fatalf("starting the first flow: %v", err)
	}
	second, err := m.Start(tuple("tcp", 1001, 443))
	if err != nil {
		t.Fatalf("starting the second flow: %v", err)
	}
	if m.Live() != 2 {
		t.Fatalf("two started flows report %d live", m.Live())
	}
	if first.ID == second.ID {
		t.Fatalf("two flows were named %q twice", first.ID)
	}
	if first.ID == "" || second.ID == "" {
		t.Fatal("a flow was registered without a name")
	}

	m.Finish(first)
	if m.Live() != 1 {
		t.Fatalf("one finished flow leaves %d live, want 1", m.Live())
	}
	if m.Started() != 2 || m.Finished() != 1 {
		t.Fatalf("counters: started %d finished %d, want 2 and 1", m.Started(), m.Finished())
	}

	// Finishing twice is not an error and does not corrupt the table.
	m.Finish(first)
	if m.Finished() != 2 {
		t.Fatalf("a double finish was counted %d times, want 2", m.Finished())
	}
	m.Finish(second)
	if m.Live() != 0 {
		t.Fatalf("every finished flow leaves %d live", m.Live())
	}
}

func TestManagerCorrelatesFlowsByTheirTuple(t *testing.T) {
	m, _ := NewManager(Config{})
	defer m.Close()

	key := tuple("udp", 5353, 53)
	first, err := m.Start(key)
	if err != nil {
		t.Fatalf("starting the first flow: %v", err)
	}
	// The same tuple twice is possible while the first is being finished:
	// the table keeps the newest registration, and finishing the older
	// handle must not remove the newer one.
	second, err := m.Start(key)
	if err != nil {
		t.Fatalf("starting the second flow on one tuple: %v", err)
	}
	if second.ID == first.ID {
		t.Fatalf("two flows on one tuple share the id %q", first.ID)
	}
	m.Finish(first)
	if m.Live() != 1 {
		t.Fatalf("finishing the older flow left %d live, want 1", m.Live())
	}
	if err := second.Context().Err(); err != nil {
		t.Fatalf("the newer flow's context was cancelled by the older's finish: %v", err)
	}
	m.Finish(second)
	if m.Live() != 0 {
		t.Fatalf("finishing both left %d live", m.Live())
	}
}

func TestManagerBoundsTheTable(t *testing.T) {
	m, err := NewManager(Config{MaxFlows: 2})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer m.Close()

	for i := 0; i < 2; i++ {
		if _, err := m.Start(tuple("tcp", 1000+i, 80)); err != nil {
			t.Fatalf("starting flow %d: %v", i, err)
		}
	}
	_, err = m.Start(tuple("tcp", 2000, 80))
	if !errors.Is(err, ErrTooManyFlows) {
		t.Fatalf("the third flow's error = %v, want ErrTooManyFlows", err)
	}
	if m.Refused() != 1 {
		t.Fatalf("the refusal was counted %d times, want 1", m.Refused())
	}
	if m.Live() != 2 {
		t.Fatalf("a refused flow took a table slot: %d live", m.Live())
	}

	// Finishing one flow makes room for another; the bound is on live flows,
	// not on the day's total.
	m.Finish(m.liveHandle(t, 0))
	if _, err := m.Start(tuple("tcp", 3000, 80)); err != nil {
		t.Fatalf("starting after a finish: %v", err)
	}
}

// liveHandle returns one of the manager's live handles by table position, so
// the bound test can free a slot without holding every handle itself.
func (m *Manager) liveHandle(t *testing.T, index int) *Handle {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	i := 0
	for _, handle := range m.live {
		if i == index {
			return handle
		}
		i++
	}
	t.Fatalf("the manager holds fewer than %d live flows", index+1)
	return nil
}

func TestManagerCloseEndsEveryFlow(t *testing.T) {
	m, _ := NewManager(Config{})
	handles := make([]*Handle, 3)
	closers := make([]*trackingCloser, 3)
	for i := range handles {
		handle, err := m.Start(tuple("tcp", 1000+i, 443))
		if err != nil {
			t.Fatalf("starting flow %d: %v", i, err)
		}
		closer := newTrackingCloser()
		handle.Track(closer)
		handles[i] = handle
		closers[i] = closer
	}

	m.Close()

	for i, closer := range closers {
		closer.waitClosed(t)
		if err := handles[i].Context().Err(); err == nil {
			t.Fatalf("flow %d's context survived the close", i)
		}
	}
	if m.Live() != 0 {
		t.Fatalf("a closed manager reports %d live flows", m.Live())
	}
	if _, err := m.Start(tuple("tcp", 9999, 443)); !errors.Is(err, ErrClosed) {
		t.Fatalf("starting after a close = %v, want ErrClosed", err)
	}

	// Closing twice, and finishing after a close, are both no-ops.
	m.Close()
	m.Finish(handles[0])
}

func TestHandleTrackAfterTheFlowEndedClosesImmediately(t *testing.T) {
	m, _ := NewManager(Config{})
	defer m.Close()
	handle, err := m.Start(tuple("tcp", 1000, 443))
	if err != nil {
		t.Fatalf("starting: %v", err)
	}
	m.Finish(handle)

	closer := newTrackingCloser()
	handle.Track(closer)
	closer.waitClosed(t)
}

func TestHandleContextFollowsTheManager(t *testing.T) {
	m, _ := NewManager(Config{})
	handle, err := m.Start(tuple("tcp", 1000, 443))
	if err != nil {
		t.Fatalf("starting: %v", err)
	}
	if handle.Context().Err() != nil {
		t.Fatal("a live flow's context is already cancelled")
	}
	m.Finish(handle)
	if handle.Context().Err() == nil {
		t.Fatal("a finished flow's context is still live")
	}
}

func TestConfigFillsDefaultsAndRefusesNegatives(t *testing.T) {
	filled := Config{}.withDefaults()
	if filled.DialTimeout != DefaultDialTimeout ||
		filled.PeekTimeout != DefaultPeekTimeout ||
		filled.PeekLimit != DefaultPeekLimit ||
		filled.IdleTimeout != DefaultIdleTimeout ||
		filled.UDPIdleTimeout != DefaultUDPIdleTimeout ||
		filled.MaxFlows != DefaultMaxFlows ||
		filled.QueueCapacity != DefaultQueueCapacity {
		t.Fatalf("a zero config did not take the defaults: %+v", filled)
	}

	explicit := Config{DialTimeout: time.Second, MaxFlows: 7}.withDefaults()
	if explicit.DialTimeout != time.Second || explicit.MaxFlows != 7 {
		t.Fatalf("an explicit setting was overwritten: %+v", explicit)
	}
	if explicit.PeekTimeout != DefaultPeekTimeout {
		t.Fatalf("the unset peek timeout = %s, want the default", explicit.PeekTimeout)
	}

	if _, err := NewManager(Config{MaxFlows: -1}); !errors.Is(err, ErrConfig) {
		t.Fatalf("a negative flow bound = %v, want ErrConfig", err)
	}
	if _, err := NewManager(Config{IdleTimeout: -time.Second}); !errors.Is(err, ErrConfig) {
		t.Fatalf("a negative idle timeout = %v, want ErrConfig", err)
	}
	if _, err := NewManager(Config{QueueCapacity: -5}); !errors.Is(err, ErrConfig) {
		t.Fatalf("a negative queue capacity = %v, want ErrConfig", err)
	}
}

func TestKeyRendersTheTuple(t *testing.T) {
	key := tuple("tcp", 49152, 443)
	want := fmt.Sprintf("tcp %s > %s", key.Client, key.Server)
	if key.String() != want {
		t.Fatalf("key = %q, want %q", key.String(), want)
	}
}

func TestManagerContextDrivesHandleContexts(t *testing.T) {
	// A handle's context derives from the manager's, so closing the manager
	// cancels a dial that runs under the handle even if the handle itself was
	// never finished.
	m, _ := NewManager(Config{})
	handle, err := m.Start(tuple("tcp", 1000, 443))
	if err != nil {
		t.Fatalf("starting: %v", err)
	}
	ctx, cancel := context.WithCancel(handle.Context())
	defer cancel()
	m.Close()
	if ctx.Err() == nil {
		t.Fatal("a context under a handle survived the manager's close")
	}
}
