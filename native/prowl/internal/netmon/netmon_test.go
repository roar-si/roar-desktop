package netmon

import (
	"context"
	"errors"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/routes"
)

func contains(haystack, needle string) bool { return strings.Contains(haystack, needle) }

// The monitor tests run the real pump against three fakes: a source the test
// feeds, a routing table the test scripts, and a reactor that records what it
// was told. Everything the monitor decides — coalescing, classification,
// sleep, the VPN report, the fail-open — is decided here, against those
// fakes, on every platform. The platform sources' own tests cover the thin
// kernel-facing half.

// testDebounce is short so tests do not sleep long, and it is the monitor's
// configured debounce in every test that does not name another value.
const testDebounce = 20 * time.Millisecond

// waitFor waits for condition, which is re-checked until the deadline.
func waitFor(t *testing.T, condition func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// fakeSource is a source the test feeds by hand.
type fakeSource struct {
	mu        sync.Mutex
	sent      []Event
	done      chan struct{}
	closeOnce sync.Once
}

func newFakeSource() *fakeSource {
	return &fakeSource{done: make(chan struct{})}
}

func (f *fakeSource) Events(context.Context) <-chan Event {
	events := make(chan Event, 64)
	go func() {
		defer close(events)
		for {
			f.mu.Lock()
			if len(f.sent) == 0 {
				f.mu.Unlock()
				select {
				case <-f.done:
					return
				case <-time.After(time.Millisecond):
				}
				continue
			}
			event := f.sent[0]
			f.sent = f.sent[1:]
			f.mu.Unlock()
			select {
			case events <- event:
			case <-f.done:
				return
			}
		}
	}()
	return events
}

func (f *fakeSource) Close() error {
	f.closeOnce.Do(func() { close(f.done) })
	return nil
}

// emit queues raw events for the monitor to pick up.
func (f *fakeSource) emit(t *testing.T, events ...Event) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, events...)
}

// fakeSystem is a routing table the test scripts between classifications.
type fakeSystem struct {
	mu    sync.Mutex
	table routes.Table
	err   error
	reads int
}

func (f *fakeSystem) Read(context.Context) (routes.Table, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	if f.err != nil {
		return routes.Table{}, f.err
	}
	return f.table, nil
}

func (f *fakeSystem) set(table routes.Table) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.table = table
}

func (f *fakeSystem) failWith(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.err = err
}

// The monitor never mutates the routing table — it reads, decides, and hands
// the acting to the reactor — so the writer half of System is refused loudly
// if it is ever called.
func (f *fakeSystem) Add(context.Context, routes.Entry) error {
	return errors.New("netmon: the monitor must never install routes itself")
}

func (f *fakeSystem) Delete(context.Context, routes.Entry) error {
	return errors.New("netmon: the monitor must never delete routes itself")
}

func (f *fakeSystem) Apply(context.Context, routes.Change) error {
	return errors.New("netmon: the monitor must never take routes over itself")
}

func (f *fakeSystem) Revert(context.Context, routes.Change) error {
	return errors.New("netmon: the monitor must never revert routes itself")
}

// machineTable is the shape a running machine has: one default through eth0
// and the tunnel's own splits installed through roar0.
func machineTable(tunnel string) routes.Table {
	eth0 := routes.Entry{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Gateway:     netip.MustParseAddr("192.0.2.1"),
		Interface:   "eth0",
		Metric:      100,
	}
	splits := []routes.Entry{
		{Destination: netip.MustParsePrefix("0.0.0.0/1"), Interface: tunnel, Metric: 1},
		{Destination: netip.MustParsePrefix("128.0.0.0/1"), Interface: tunnel, Metric: 1},
	}
	table := routes.Table{Defaults: []routes.Entry{eth0}, Existing: splits}
	table.Existing = append(table.Existing, eth0)
	return table
}

// fakeReactor records what the monitor asked for.
type fakeReactor struct {
	mu        sync.Mutex
	changed   []string
	lost      []string
	suspended int
	resumed   int
	vpns      []Detection
}

func (f *fakeReactor) NetworkChanged(_ context.Context, reason string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.changed = append(f.changed, reason)
}

func (f *fakeReactor) RouteLost(_ context.Context, reason string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lost = append(f.lost, reason)
}

func (f *fakeReactor) Suspended(context.Context) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.suspended++
}

func (f *fakeReactor) Resumed(context.Context) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.resumed++
}

func (f *fakeReactor) VPNDetected(_ context.Context, detection Detection) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.vpns = append(f.vpns, detection)
}

func (f *fakeReactor) changes() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.changed...)
}

func (f *fakeReactor) losses() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.lost...)
}

func (f *fakeReactor) vpnReports() []Detection {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Detection(nil), f.vpns...)
}

// monitorFor wires a monitor over the fakes, with tunnel reporting running
// whenever wantRunning says so, and starts its pump.
func monitorFor(t *testing.T, source Source, system *fakeSystem, reactor *fakeReactor, wantRunning bool) (*Monitor, context.CancelFunc) {
	t.Helper()
	tunnel := func() string {
		if wantRunning {
			return "roar0"
		}
		return ""
	}
	monitor := New(Config{
		Debounce: testDebounce,
		Source:   source,
		System:   system,
		Tunnel:   tunnel,
		Reactor:  reactor,
	})
	ctx, cancel := context.WithCancel(context.Background())
	go monitor.Run(ctx)
	t.Cleanup(cancel)
	return monitor, cancel
}

// settleClassification drives one classification to completion and lets the
// pump go idle: an event is emitted, the table read is awaited, and the
// debounce window is given time to close.
func settleClassification(t *testing.T, source *fakeSource, system *fakeSystem, event Event) {
	t.Helper()
	before := system.readCount()
	source.emit(t, event)
	waitFor(t, func() bool { return system.readCount() > before }, "the classification to run")
	time.Sleep(2 * testDebounce)
}

func TestMonitorCoalescesABurstIntoOneReinstall(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, true)

	// Establish the baseline: the first classification adopts the machine's
	// path without acting on it.
	settleClassification(t, source, system, Event{Kind: KindRoute, Reason: "a route was added"})

	// A network switch arrives as several kernel events within the window,
	// and the fresh table routes the default through eth1.
	moved := machineTable("roar0")
	moved.Defaults = []routes.Entry{{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Gateway:     netip.MustParseAddr("192.0.2.1"),
		Interface:   "eth1",
		Metric:      100,
	}}
	system.set(moved)
	source.emit(t,
		Event{Kind: KindInterface, Interface: "eth1", Reason: "interface eth1 added"},
		Event{Kind: KindAddress, Interface: "eth1", Reason: "interface eth1 gained an address"},
		Event{Kind: KindRoute, Reason: "a route was added"},
		Event{Kind: KindRoute, Reason: "a route was removed"},
	)

	waitFor(t, func() bool { return len(reactor.changes()) == 1 }, "the coalesced reinstall")
	changes := reactor.changes()
	if len(changes) != 1 {
		t.Fatalf("a burst of four events produced %d reinstalls, want 1", len(changes))
	}
	for _, phrase := range []string{"eth1", "moved to eth1"} {
		if !contains(changes[0], phrase) {
			t.Errorf("the reinstall reason %q does not mention %q", changes[0], phrase)
		}
	}

	// A second, identical burst — the self-inflicted events of the reinstall
	// itself — classifies as nothing.
	settleClassification(t, source, system, Event{Kind: KindRoute, Reason: "a route was added"})
	if got := len(reactor.changes()); got != 1 {
		t.Fatalf("an unchanged machine produced %d reinstalls in total, want 1", got)
	}
}

func TestMonitorIgnoresChangesWhenInterceptionIsOff(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, false)

	source.emit(t,
		Event{Kind: KindRoute, Reason: "a route was removed"},
		Event{Kind: KindInterface, Interface: "eth0", Reason: "interface eth0 removed"},
	)
	time.Sleep(5 * testDebounce)
	if len(reactor.changes()) != 0 || len(reactor.losses()) != 0 {
		t.Fatalf("an idle monitor acted on a change: %v, %v", reactor.changes(), reactor.losses())
	}
	if reads := system.readCount(); reads == 0 {
		t.Fatal("the monitor never classified, so it could not have updated its VPN view")
	}
}

func TestMonitorFailsOpenWhenTheDefaultRouteIsLost(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, true)

	// The machine's default is gone — the cable came out. The tunnel's own
	// splits remain, which is exactly why failing open matters.
	lost := machineTable("roar0")
	lost.Defaults = nil
	system.set(lost)

	source.emit(t, Event{Kind: KindRoute, Reason: "a route was removed"})
	waitFor(t, func() bool { return len(reactor.losses()) == 1 }, "the fail-open")
	if len(reactor.changes()) != 0 {
		t.Fatalf("a route loss produced a reinstall instead of a fail-open: %v", reactor.changes())
	}
	if !contains(reactor.losses()[0], "default route") {
		t.Errorf("the fail-open reason %q does not say what was lost", reactor.losses()[0])
	}
}

func TestMonitorReinstallsWhenTheTunnelsRoutesAreWiped(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, true)

	// An interface flap can delete the daemon's /1 splits underneath it while
	// the machine's own default is untouched.
	wiped := machineTable("roar0")
	wiped.Existing = wiped.Existing[1:] // the default route entry, not the splits
	wiped.Existing = []routes.Entry{{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Gateway:     netip.MustParseAddr("192.0.2.1"),
		Interface:   "eth0",
		Metric:      100,
	}}
	system.set(wiped)

	source.emit(t, Event{Kind: KindInterface, Interface: "roar0", Reason: "interface roar0 removed"})
	waitFor(t, func() bool { return len(reactor.changes()) == 1 }, "the reinstall")
	if !contains(reactor.changes()[0], "0.0.0.0/1") {
		t.Errorf("the reinstall reason %q does not name the missing split", reactor.changes()[0])
	}
}

func TestMonitorAdoptsTheFirstBypassWithoutReinstalling(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, true)

	// The first events after a start see the machine the backend just built
	// the route set against; acting on them would reinstall for nothing.
	source.emit(t, Event{Kind: KindRoute, Reason: "a route was added"})
	time.Sleep(5 * testDebounce)
	if len(reactor.changes()) != 0 {
		t.Fatalf("the first classification reinstalled: %v", reactor.changes())
	}

	// A real change after that still works: the bypass has a baseline now.
	moved := machineTable("roar0")
	moved.Defaults = []routes.Entry{{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Gateway:     netip.MustParseAddr("192.0.2.1"),
		Interface:   "eth1",
		Metric:      100,
	}}
	system.set(moved)
	source.emit(t, Event{Kind: KindRoute, Reason: "a route was added"})
	waitFor(t, func() bool { return len(reactor.changes()) == 1 }, "the reinstall after the baseline")
}

func TestMonitorSuspendsAndResumesTheRouteSet(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, true)

	// Sleep tears the routes down immediately, and the churn that teardown
	// causes in the kernel must not be read as a change worth reinstalling.
	source.emit(t, SleepEvent())
	waitFor(t, func() bool { return reactor.suspendCount() == 1 }, "the suspend")

	// While suspended the machine's events — including the route set's own
	// teardown — are its own business. Even a table with the splits gone
	// produces no reinstall.
	suspended := routes.Table{Defaults: []routes.Entry{{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Gateway:     netip.MustParseAddr("192.0.2.1"),
		Interface:   "eth0",
		Metric:      100,
	}}}
	system.set(suspended)
	source.emit(t,
		Event{Kind: KindRoute, Reason: "a route was removed"},
		Event{Kind: KindRoute, Reason: "a route was removed"},
	)
	time.Sleep(5 * testDebounce)
	if len(reactor.changes()) != 0 {
		t.Fatalf("a suspended monitor reinstalled: %v", reactor.changes())
	}

	// Waking hands the whole reaction to the reactor once: reinstate what
	// sleep removed and re-check the topology.
	source.emit(t, WakeEvent())
	waitFor(t, func() bool { return reactor.resumeCount() == 1 }, "the resume")
	time.Sleep(5 * testDebounce)
	if len(reactor.changes()) != 0 {
		t.Fatalf("the wake produced a separate reinstall: %v", reactor.changes())
	}

	// And the first real change after the wake classifies against the fresh
	// table like any other.
	source.emit(t, Event{Kind: KindRoute, Reason: "a route was added"})
	waitFor(t, func() bool { return len(reactor.changes()) == 1 }, "the reinstall after the wake")
	if !contains(reactor.changes()[0], "0.0.0.0/1") {
		t.Errorf("the post-wake reinstall reason %q does not name the missing split", reactor.changes()[0])
	}
}

func TestMonitorReportsAVPNWhenOneAppears(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitor, _ := monitorFor(t, source, system, reactor, false)

	source.emit(t, Event{Kind: KindRoute, Reason: "a route was added"})
	waitFor(t, func() bool { return len(reactor.vpnReports()) == 0 && system.readCount() > 0 }, "the first classification")
	if _, detected := monitor.Detection(); detected {
		t.Fatal("the monitor detected a VPN in a table that has none")
	}

	// A full-tunnel VPN takes the machine's path: its virtual adapter now
	// holds the default.
	vpnTable := machineTable("roar0")
	vpnTable.Defaults = append(vpnTable.Defaults, routes.Entry{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Interface:   "utun5",
		Metric:      10,
	})
	vpnTable.Existing = append(vpnTable.Existing, vpnTable.Defaults[1])
	system.set(vpnTable)
	source.emit(t, Event{Kind: KindRoute, Reason: "a route was added"})
	waitFor(t, func() bool { return len(reactor.vpnReports()) == 1 }, "the VPN report")
	report := reactor.vpnReports()[0]
	if report.Interface != "utun5" || report.Kind != VPNFullTunnel {
		t.Fatalf("the report named %s as %s, want utun5 as %s", report.Interface, report.Kind, VPNFullTunnel)
	}
	if _, detected := monitor.Detection(); !detected {
		t.Fatal("Detection lost the VPN the reactor was told about")
	}

	// The same VPN still there classifies again but reports once.
	source.emit(t, Event{Kind: KindRoute, Reason: "a route was added"})
	time.Sleep(5 * testDebounce)
	if got := len(reactor.vpnReports()); got != 1 {
		t.Fatalf("the same VPN was reported %d times, want 1", got)
	}
}

func TestMonitorToleratesAnUnreadableTable(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitorFor(t, source, system, reactor, true)

	// Establish the baseline, then make the table unreadable.
	settleClassification(t, source, system, Event{Kind: KindRoute, Reason: "a route was added"})
	system.failWith(errUnreadable)

	settleClassification(t, source, system, Event{Kind: KindRoute, Reason: "a route was added"})
	if len(reactor.changes()) != 0 || len(reactor.losses()) != 0 {
		t.Fatalf("an unreadable table drove the reactor: %v, %v", reactor.changes(), reactor.losses())
	}

	// And recovers on the next read: the bypass has moved, so the monitor
	// acts on the first classification it can finally make.
	system.failWith(nil)
	moved := machineTable("roar0")
	moved.Defaults = []routes.Entry{{
		Destination: netip.MustParsePrefix("0.0.0.0/0"),
		Gateway:     netip.MustParseAddr("192.0.2.1"),
		Interface:   "eth1",
		Metric:      100,
	}}
	system.set(moved)
	settleClassification(t, source, system, Event{Kind: KindRoute, Reason: "a route was added"})
	if len(reactor.changes()) != 1 {
		t.Fatalf("the recovery produced %d reinstalls, want 1", len(reactor.changes()))
	}
}

func TestMonitorStopsWhenItsContextIsCancelled(t *testing.T) {
	source := newFakeSource()
	system := &fakeSystem{table: machineTable("roar0")}
	reactor := &fakeReactor{}
	monitor := New(Config{
		Debounce: testDebounce,
		Source:   source,
		System:   system,
		Reactor:  reactor,
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		monitor.Run(ctx)
		close(done)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return when the context was cancelled")
	}
}

// SleepEvent is the canonical sleep event the tests send.
func SleepEvent() Event {
	return Event{Kind: KindSleep, Reason: "the machine is going to sleep"}
}

// WakeEvent is the canonical wake event the tests send.
func WakeEvent() Event {
	return Event{Kind: KindWake, Reason: "the machine woke from sleep"}
}

// errUnreadable is a table read failure the tests inject.
var errUnreadable = errors.New("netmon: the routing table is unreadable")

func (f *fakeSystem) readCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.reads
}

func (f *fakeReactor) suspendCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.suspended
}

func (f *fakeReactor) resumeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.resumed
}
