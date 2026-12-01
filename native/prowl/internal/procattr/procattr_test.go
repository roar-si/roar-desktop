package procattr

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/netip"
	"os"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The resolver tests run the real lookup engine over a scripted source and a
// manual clock, on every platform. The platform sources' own tests cover the
// kernel-facing half against the real tables.

// fakeClock is a clock the test can jump forward, and which also flows with
// real time — a lookup's wait must consume machine time both ways, or a
// bounded wait would never end against a frozen clock.
type fakeClock struct {
	mu    sync.Mutex
	base  time.Time
	start time.Time
}

func newFakeClock() *fakeClock {
	base := time.Unix(1_000_000, 0)
	return &fakeClock{base: base, start: time.Now()}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.base.Add(time.Since(c.start))
}

// Advance jumps the clock, on top of whatever real time has passed.
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.base = c.base.Add(d)
}

// fakeSource is a socket table the test scripts between snapshots.
type fakeSource struct {
	mu   sync.Mutex
	rows []SocketRow
	err  error
}

func (f *fakeSource) set(rows []SocketRow) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = rows
}

func (f *fakeSource) failWith(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.err = err
}

func (f *fakeSource) Sockets(context.Context) ([]SocketRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]SocketRow(nil), f.rows...), f.err
}

// resolverFor builds a resolver over the fakes with test-sized bounds and
// starts its refresh loop.
func resolverFor(t *testing.T, source *fakeSource, clock *fakeClock) *Resolver {
	t.Helper()
	resolver := New(Config{
		Refresh:       5 * time.Millisecond,
		LookupTimeout: 40 * time.Millisecond,
		CacheTTL:      time.Second,
		Logger:        discardLogger(),
		Now:           clock.Now,
	})
	// New opened the platform's own source; the tests read a scripted one.
	resolver.source = source
	resolver.details = func(int) (string, string, string) {
		return "test-app", "/bin/test-app", "test-user"
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		resolver.Run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return resolver
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// sourceNameOf is the platform under test's own mechanism label.
func sourceNameOf() string { return sourceName }

// currentPID is the pid every platform test attributes its own sockets to.
func currentPID() int { return os.Getpid() }

func row(protocol string, address, port, pid int) SocketRow {
	return SocketRow{
		Protocol: protocol,
		Local:    netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, byte(address)}), uint16(port)),
		PID:      pid,
	}
}

func TestLookupResolvesTheOwningProcess(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
		return info.Status == ipc.StatusUnresolved
	}, "the empty table to resolve to unresolved")

	source.set([]SocketRow{row(ipc.ProtoTCP, 7, 52_345, 4242)})
	info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
	if info.Status != ipc.StatusResolved || info.PID != 4242 {
		t.Fatalf("the lookup = %+v, want the owning pid", info)
	}
	if info.Source != sourceNameOf() || info.Status != ipc.StatusResolved {
		t.Fatalf("the lookup does not say how it attributed: %+v", info)
	}
	if info.Name != "test-app" || info.User != "test-user" {
		t.Fatalf("the lookup = %+v, want the injected metadata", info)
	}
}

func TestLookupFoldsIPv4MappedAddresses(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	// The table reports the socket as ::ffff:192.0.2.7 and the flow's client
	// endpoint is 192.0.2.7; both spellings are the same socket.
	mapped := SocketRow{
		Protocol: ipc.ProtoTCP,
		Local: netip.AddrPortFrom(
			netip.AddrFrom16([16]byte{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 0, 2, 7}), 52_345),
		PID: 4242,
	}
	source.set([]SocketRow{mapped})

	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
		return info.Status == ipc.StatusResolved && info.PID == 4242
	}, "the mapped address to match the plain one")
}

func TestLookupFallsBackToThePortForAnUnboundUDPTable(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	// An application's unconnected UDP socket sits at 0.0.0.0 in the kernel's
	// table; the flow's client endpoint carries its concrete address.
	source.set([]SocketRow{{
		Protocol: ipc.ProtoUDP,
		Local:    netip.AddrPortFrom(netip.AddrFrom4([4]byte{0, 0, 0, 0}), 53_553),
		PID:      4242,
	}})
	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 53_553)
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoUDP, client)
		return info.Status == ipc.StatusResolved && info.PID == 4242
	}, "the port fallback to attribute the unbound UDP socket")
}

func TestLookupDoesNotBorrowASpecificSocketAcrossAddresses(t *testing.T) {
	// Two sockets can share a port across addresses, and a flow whose own row
	// has already left the table must never be attributed to the other
	// socket's owner: the port fallback exists for the unbound row a kernel
	// records at 0.0.0.0, not for a neighbour's concrete socket. The burst
	// case on a Linux runner once resolved a flow to a neighbouring pid
	// exactly this way.
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	source.set([]SocketRow{row(ipc.ProtoTCP, 9, 52_345, 4242)})
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP, netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345))
		return info.Status == ipc.StatusUnresolved
	}, "another address's socket to be left alone")
}

func TestLookupIsBoundedAndReportsUnresolved(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	before := clock.Now()
	info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
	after := clock.Now()
	if info.Status != ipc.StatusUnresolved {
		t.Fatalf("an empty table resolved to %+v", info)
	}
	// The clock does not run by itself: the whole bounded wait across two
	// snapshots must show up as elapsed fake time, not wall time.
	if elapsed := after.Sub(before); elapsed < 40*time.Millisecond {
		t.Fatalf("the lookup gave up after %s of machine time, want the full bound", elapsed)
	}
}

func TestLookupWaitsForALaterSnapshot(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	// The socket registers in the kernel's table a moment after the flow is
	// seen; the lookup waits across the next snapshot instead of answering
	// from the stale one.
	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	results := make(chan ipc.ProcessInfo, 1)
	go func() { results <- resolver.Lookup(context.Background(), ipc.ProtoTCP, client) }()
	source.set([]SocketRow{row(ipc.ProtoTCP, 7, 52_345, 4242)})
	select {
	case info := <-results:
		if info.Status != ipc.StatusResolved || info.PID != 4242 {
			t.Fatalf("the late snapshot resolved to %+v", info)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the lookup never resolved after the snapshot landed")
	}
}

func TestLookupCachesResolvedResultsPerTuple(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	source.set([]SocketRow{row(ipc.ProtoTCP, 7, 52_345, 4242)})
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
		return info.Status == ipc.StatusResolved
	}, "the first resolution")

	// The socket disappears — its process exits — and the cache still
	// answers within its TTL.
	source.set(nil)
	// The table empties at the next refresh tick; wait for that, using a
	// tuple with no cache entry, so the expiry assertion below tests the
	// cache and not a stale table.
	other := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_999)
	waitFor(t, func() bool {
		return resolver.Lookup(context.Background(), ipc.ProtoTCP, other).Status == ipc.StatusUnresolved
	}, "the table to empty")
	if info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client); info.Status != ipc.StatusResolved {
		t.Fatalf("the cached result = %+v, want the resolution", info)
	}
	// Past the TTL the same lookup is honest about the miss.
	clock.Advance(2 * time.Second)
	if info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client); info.Status != ipc.StatusUnresolved {
		t.Fatalf("the expired cache answered %+v, want unresolved", info)
	}
}

func TestLookupDoesNotCacheAMiss(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	// A miss must not be cached: the finish-time retry exists to catch the
	// snapshot that lands after the miss, and a cached miss would defeat it.
	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
		return info.Status == ipc.StatusUnresolved
	}, "the first miss")
	source.set([]SocketRow{row(ipc.ProtoTCP, 7, 52_345, 4242)})
	if info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client); info.PID != 4242 {
		t.Fatalf("the retry after the miss = %+v, want the resolution", info)
	}
}

func TestLookupRefusesImpossibleEndpoints(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	source.set([]SocketRow{row(ipc.ProtoTCP, 7, 52_345, 4242)})
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP,
			netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345))
		return info.Status == ipc.StatusResolved
	}, "the table to warm")

	for _, protocol := range []string{"", "quic", "icmp"} {
		if info := resolver.Lookup(context.Background(), protocol,
			netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)); info.Status != ipc.StatusUnresolved {
			t.Fatalf("protocol %q resolved to %+v", protocol, info)
		}
	}
	if info := resolver.Lookup(context.Background(), ipc.ProtoTCP,
		netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 0)); info.Status != ipc.StatusUnresolved {
		t.Fatalf("port zero resolved to %+v", info)
	}
}

func TestResolverKeepsTheLastGoodTableWhenAReadFails(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 52_345)
	source.set([]SocketRow{row(ipc.ProtoTCP, 7, 52_345, 4242)})
	waitFor(t, func() bool {
		info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client)
		return info.Status == ipc.StatusResolved
	}, "the first resolution")

	// The read fails — the source is broken — and the previous snapshot
	// still answers, which is more useful than no answer.
	source.failWith(errors.New("the table is gone"))
	if info := resolver.Lookup(context.Background(), ipc.ProtoTCP, client); info.PID != 4242 {
		t.Fatalf("after a failed read the lookup = %+v, want the last good snapshot", info)
	}
}

func TestListReportsTheProcessesWithSockets(t *testing.T) {
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := resolverFor(t, source, clock)

	source.set([]SocketRow{
		row(ipc.ProtoTCP, 7, 52_345, 4242),
		row(ipc.ProtoTCP, 8, 52_346, 4242), // the same process, another socket
		row(ipc.ProtoUDP, 9, 53_553, 17),
	})
	waitFor(t, func() bool {
		result, err := resolver.List(context.Background())
		return err == nil && len(result.Processes) == 2
	}, "the list to see both processes")

	result, err := resolver.List(context.Background())
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if result.Processes[0].PID > result.Processes[1].PID {
		t.Fatalf("the list is not sorted by pid: %+v", result.Processes)
	}
	for _, entry := range result.Processes {
		if entry.Name != "test-app" || entry.Source != sourceNameOf() {
			t.Fatalf("the entry %+v does not carry its metadata and mechanism", entry)
		}
	}
}

func TestRunStopsWhenItsContextIsCancelled(t *testing.T) {
	clock := newFakeClock()
	resolver := New(Config{
		Refresh:       5 * time.Millisecond,
		LookupTimeout: 40 * time.Millisecond,
		Logger:        discardLogger(),
		Now:           clock.Now,
	})
	resolver.details = func(int) (string, string, string) { return "n", "", "" }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		resolver.Run(ctx)
		close(done)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return when the context was cancelled")
	}
}

// waitFor re-checks condition until the deadline.
func waitFor(t *testing.T, condition func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestAMissAsksForAFreshSnapshotInsteadOfWaitingForTheNextTick(t *testing.T) {
	// The periodic snapshot is far away; the socket registered just after the
	// last one. A short-lived connection would be over by the next tick, so the
	// miss must read the table again at once — and the snapshot it asked for
	// must wake the waiting lookup.
	source := &fakeSource{}
	clock := newFakeClock()
	resolver := New(Config{Refresh: time.Hour, LookupTimeout: 2 * time.Second, CacheTTL: time.Second, Logger: discardLogger(), Now: clock.Now})
	resolver.source = source
	resolver.details = func(int) (string, string, string) { return "test-app", "/bin/test-app", "test-user" }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		resolver.Run(ctx)
		close(done)
	}()
	defer func() {
		cancel()
		<-done
	}()
	// Let the first, pre-warming snapshot land on an empty table.
	time.Sleep(50 * time.Millisecond)

	source.set([]SocketRow{row(ipc.ProtoUDP, 7, 53_001, 4242)})
	client := netip.AddrPortFrom(netip.AddrFrom4([4]byte{192, 0, 2, 7}), 53_001)
	started := time.Now()
	info := resolver.Lookup(context.Background(), ipc.ProtoUDP, client)
	if info.Status != ipc.StatusResolved || info.PID != 4242 {
		t.Fatalf("the lookup resolved to %+v", info)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("the lookup took %s; it waited for its budget instead of the snapshot it asked for", elapsed)
	}
}
