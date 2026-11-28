package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/wire"
)

/* ───────────── Fixtures ───────────── */

type emitted struct {
	mu     sync.Mutex
	events []ipc.Event
}

func (e *emitted) Emit(event ipc.Event) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, event)
}

func (e *emitted) types() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]string, 0, len(e.events))
	for _, event := range e.events {
		out = append(out, event.Type)
	}
	return out
}

func (e *emitted) lastStatus() *ipc.StatusResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	for i := len(e.events) - 1; i >= 0; i-- {
		if e.events[i].Status != nil {
			return e.events[i].Status
		}
	}
	return nil
}

// fakeBackend records what the engine asked it to do and can fail either step.
type fakeBackend struct {
	mu sync.Mutex

	startErr error
	stopErr  error
	starts   int
	stops    int
	degraded []bool
	status   BackendStatus
}

func (b *fakeBackend) Start(context.Context, ipc.StartParams) (BackendStatus, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.starts++
	if b.startErr != nil {
		return BackendStatus{}, b.startErr
	}
	return b.status, nil
}

func (b *fakeBackend) Stop(context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.stops++
	return b.stopErr
}

func (b *fakeBackend) Snapshot() BackendStatus {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.status
}

func (b *fakeBackend) SetDegraded(degraded bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.degraded = append(b.degraded, degraded)
}

func (b *fakeBackend) counts() (starts, stops int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.starts, b.stops
}

func (b *fakeBackend) degradedTrace() []bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]bool, len(b.degraded))
	copy(out, b.degraded)
	return out
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func testConfig(capabilities ...string) Config {
	return Config{
		Version:      "0.0.0-test",
		Platform:     "windows",
		Arch:         "amd64",
		Host:         "test-host",
		Executable:   "/test/roar-prowl",
		Elevated:     true,
		User:         "SYSTEM",
		Capabilities: capabilities,
		StartedAt:    time.UnixMilli(1_700_000_000_000),
		Logger:       quietLogger(),
	}
}

func newTestEngine(t *testing.T, config Config, components Components) (*Engine, *emitted) {
	t.Helper()
	sink := &emitted{}
	return New(config, components, control.NewLiveness(time.Second, time.Second), sink), sink
}

/* ───────────── Lifecycle ───────────── */

func TestNewEngineIsIdle(t *testing.T) {
	backend := &fakeBackend{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapProxy), Components{Backend: backend})
	if state := engine.State(); state != ipc.StateIdle {
		t.Fatalf("state = %q, want idle", state)
	}
	status := engine.Status()
	if status.State != ipc.StateIdle {
		t.Fatalf("status.state = %q", status.State)
	}
	// Lists are non-nil so the control plane's schema, which defaults them, sees
	// arrays rather than null.
	statusJSON, err := json.Marshal(status)
	if err != nil {
		t.Fatalf("marshal status: %v", err)
	}
	var raw map[string]any
	if err := json.Unmarshal(statusJSON, &raw); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}
	for _, field := range []string{"addresses", "routes", "resolvers", "diagnostics"} {
		if _, ok := raw[field].([]any); !ok {
			t.Errorf("%s is not a JSON array: %v", field, raw[field])
		}
	}
}

func TestStartRequiresTransparentCapability(t *testing.T) {
	backend := &fakeBackend{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapProxy), Components{Backend: backend})
	_, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr == nil {
		t.Fatal("start succeeded without the tun capability")
	}
	if rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrTun {
		t.Fatalf("code = %v, want %s", rpcErr.Data, wire.ErrTun)
	}
	if starts, _ := backend.counts(); starts != 0 {
		t.Fatalf("backend started %d times after a refusal", starts)
	}
	if engine.State() != ipc.StateIdle {
		t.Fatalf("state = %q after a refusal, want idle", engine.State())
	}
}

func TestStartRequiresProxyForNonTransparent(t *testing.T) {
	backend := &fakeBackend{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	_, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: false})
	if rpcErr == nil {
		t.Fatal("start succeeded with neither transparent mode nor a proxy")
	}
	if rpcErr.Data.Code != wire.ErrUnavailable {
		t.Fatalf("code = %q, want %s", rpcErr.Data.Code, wire.ErrUnavailable)
	}
}

func TestStartRequiresBackend(t *testing.T) {
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{})
	_, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr == nil || rpcErr.Data.Code != wire.ErrUnavailable {
		t.Fatalf("rpcErr = %v, want %s", rpcErr, wire.ErrUnavailable)
	}
}

func TestStartRunsThenRefusesASecondStart(t *testing.T) {
	backend := &fakeBackend{}
	engine, sink := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	status, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	if status.State != ipc.StateRunning {
		t.Fatalf("state = %q after start, want running", status.State)
	}
	_, rpcErr = engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr == nil || rpcErr.Data.Code != wire.ErrAlreadyRunning {
		t.Fatalf("second start: %v, want %s", rpcErr, wire.ErrAlreadyRunning)
	}
	if starts, _ := backend.counts(); starts != 1 {
		t.Fatalf("backend started %d times, want 1", starts)
	}
	// Each transition publishes a full status so the UI never has to poll.
	types := sink.types()
	if len(types) != 2 || types[0] != ipc.EventState || types[1] != ipc.EventState {
		t.Fatalf("events = %v, want two state events", types)
	}
	if last := sink.lastStatus(); last == nil || last.State != ipc.StateRunning {
		t.Fatalf("last published status = %+v, want a running status", last)
	}
}

func TestStartFailureLeavesNoRunningState(t *testing.T) {
	backend := &fakeBackend{startErr: Refuse(wire.ErrRouteConflict, "the default route changed while Roar was starting")}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	status, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr == nil {
		t.Fatal("start succeeded despite a backend failure")
	}
	// The backend's own code survives the trip, because it is the one that says
	// what to change.
	if rpcErr.Data.Code != wire.ErrRouteConflict {
		t.Fatalf("code = %q, want %s", rpcErr.Data.Code, wire.ErrRouteConflict)
	}
	if status.State != ipc.StateFailed {
		t.Fatalf("state = %q, want failed", status.State)
	}
	if len(status.Diagnostics) == 0 {
		t.Fatal("a failed start left no diagnostic")
	}
	// The backend already restored what it changed, so stopping from failed is
	// only a state change.
	if _, stopErr := engine.Stop(context.Background()); stopErr != nil {
		t.Fatalf("stop after a failed start: %v", stopErr)
	}
	if engine.State() != ipc.StateIdle {
		t.Fatalf("state = %q, want idle", engine.State())
	}
	if _, stops := backend.counts(); stops != 0 {
		t.Fatalf("backend stopped %d times for a start that never took", stops)
	}
}

func TestStartFailureWithAPlainErrorUsesTunCode(t *testing.T) {
	backend := &fakeBackend{startErr: errors.New("wintun: the adapter could not be created")}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	_, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr == nil || rpcErr.Data.Code != wire.ErrTun {
		t.Fatalf("rpcErr = %v, want %s", rpcErr, wire.ErrTun)
	}
	if rpcErr.Message != "wintun: the adapter could not be created" {
		t.Fatalf("message = %q, want the backend's own text", rpcErr.Message)
	}
}

func TestStartAppliesTheBodyLimitWhenDNSIsOn(t *testing.T) {
	var seen ipc.StartParams
	backend := &recordingBackend{onStart: func(params ipc.StartParams) { seen = params }}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true, DNS: true}); rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	if seen.BodyLimit != 2<<20 {
		t.Fatalf("bodyLimit = %d, want %d", seen.BodyLimit, 2<<20)
	}
	if !seen.DNS {
		t.Fatal("the backend did not see DNS interception")
	}
}

func TestStartRefusesWhenTheNetworkWatcherVetoes(t *testing.T) {
	backend := &fakeBackend{}
	watcher := &fakeWatcher{refusal: wire.Errorf(wire.ErrVpnDetected,
		"A full-tunnel VPN is active on utun5 and would claim the traffic interception relays.")}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend, Netmon: watcher})
	_, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrVpnDetected {
		t.Fatalf("rpcErr = %v, want %s", rpcErr, wire.ErrVpnDetected)
	}
	// The engine never touched the backend, and a refused start is not a
	// failed one: the machine is untouched, so the state is idle.
	if starts, _ := backend.counts(); starts != 0 {
		t.Fatalf("the backend was started %d times despite the veto", starts)
	}
	if engine.State() != ipc.StateIdle {
		t.Fatalf("a vetoed start left the engine %q, want idle", engine.State())
	}
	// The diagnostic says why, so the UI can show the refusal's reason.
	for _, diagnostic := range engine.Status().Diagnostics {
		if strings.Contains(diagnostic, "full-tunnel VPN") {
			return
		}
	}
	t.Fatal("the veto left no diagnostic")
}

func TestStartAsksTheNetworkWatcherOnlyWhenItExists(t *testing.T) {
	backend := &fakeBackend{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true}); rpcErr != nil {
		t.Fatalf("start without a watcher: %v", rpcErr)
	}
}

func TestStopIsIdempotent(t *testing.T) {
	backend := &fakeBackend{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true}); rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	for i := 0; i < 3; i++ {
		status, rpcErr := engine.Stop(context.Background())
		if rpcErr != nil {
			t.Fatalf("stop %d: %v", i, rpcErr)
		}
		if status.State != ipc.StateIdle {
			t.Fatalf("stop %d: state = %q, want idle", i, status.State)
		}
	}
	if _, stops := backend.counts(); stops != 1 {
		t.Fatalf("backend stopped %d times, want 1", stops)
	}
}

func TestStopFailureIsSurfaced(t *testing.T) {
	backend := &fakeBackend{stopErr: errors.New("the interface is still open")}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: backend})
	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true}); rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	status, rpcErr := engine.Stop(context.Background())
	if rpcErr == nil {
		t.Fatal("stop reported success while the machine was still changed")
	}
	if rpcErr.Data.Code != wire.ErrTun {
		t.Fatalf("code = %q, want %s", rpcErr.Data.Code, wire.ErrTun)
	}
	if status.State != ipc.StateFailed {
		t.Fatalf("state = %q, want failed", status.State)
	}
	if len(status.Diagnostics) == 0 {
		t.Fatal("a failed teardown left no diagnostic")
	}
}

/* ───────────── Fail-open watchdog ───────────── */

func TestWatchdogDegradesThenFailsOpen(t *testing.T) {
	backend := &fakeBackend{}
	// A tenth of a second lost, a tenth of a second of grace: the test waits
	// real time but not long enough to slow the suite. The watchdog is checked
	// more often than either threshold so both phases are observed.
	liveness := control.NewLiveness(100*time.Millisecond, 100*time.Millisecond)
	sink := &emitted{}
	config := testConfig(ipc.CapTun)
	config.WatchdogInterval = 10 * time.Millisecond
	engine := New(config, Components{Backend: backend}, liveness, sink)

	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true}); rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	liveness.Touch()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		engine.Run(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()

	// Silent past the loss threshold: degraded, still intercepting.
	waitFor(t, 2*time.Second, func() bool { return engine.State() == ipc.StateDegraded })
	if trace := backend.degradedTrace(); len(trace) == 0 || !trace[0] {
		t.Fatalf("backend degraded trace = %v, want it told to degrade", trace)
	}
	if status := engine.Status(); len(status.Diagnostics) == 0 {
		t.Fatal("degraded state carries no diagnostic")
	}

	// Past the grace window: the daemon must restore the machine itself.
	waitFor(t, 2*time.Second, func() bool { return engine.State() == ipc.StateIdle })
	if _, stops := backend.counts(); stops != 1 {
		t.Fatalf("backend stopped %d times, want 1", stops)
	}
	status := engine.Status()
	found := false
	for _, diagnostic := range status.Diagnostics {
		if containment(diagnostic, "turned off") || containment(diagnostic, "stopped responding") {
			found = true
		}
	}
	if !found {
		t.Fatalf("fail-open left no explanation: %v", status.Diagnostics)
	}
}

func TestWatchdogRecoversWhenTheControlPlaneReturns(t *testing.T) {
	backend := &fakeBackend{}
	liveness := control.NewLiveness(100*time.Millisecond, 10*time.Second)
	config := testConfig(ipc.CapTun)
	config.WatchdogInterval = 10 * time.Millisecond
	engine := New(config, Components{Backend: backend}, liveness, &emitted{})

	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true}); rpcErr != nil {
		t.Fatalf("start: %v", rpcErr)
	}
	liveness.Touch()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		engine.Run(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()

	waitFor(t, 2*time.Second, func() bool { return engine.State() == ipc.StateDegraded })

	// A heartbeat that arrives inside the grace window restores full service
	// without touching the backend's interception.
	liveness.Touch()
	waitFor(t, 2*time.Second, func() bool { return engine.State() == ipc.StateRunning })

	trace := backend.degradedTrace()
	sawTrue, sawFalse := false, false
	for _, value := range trace {
		if value {
			sawTrue = true
		} else if sawTrue {
			sawFalse = true
		}
	}
	if !sawTrue || !sawFalse {
		t.Fatalf("degraded trace = %v, want a degrade then a recover", trace)
	}
	if _, stops := backend.counts(); stops != 0 {
		t.Fatalf("the backend was stopped %d times during a recovery", stops)
	}
}

func TestWatchdogDoesNotNullifyAnIdleEngine(t *testing.T) {
	backend := &fakeBackend{}
	liveness := control.NewLiveness(50*time.Millisecond, 50*time.Millisecond)
	engine := New(testConfig(ipc.CapTun), Components{Backend: backend}, liveness, &emitted{})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		engine.Run(ctx)
	}()
	// A daemon that has never been asked to intercept stays idle even though the
	// control plane is silent, because it has nothing to fail open from.
	time.Sleep(300 * time.Millisecond)
	cancel()
	<-done

	if engine.State() != ipc.StateIdle {
		t.Fatalf("state = %q, want idle", engine.State())
	}
	if _, stops := backend.counts(); stops != 0 {
		t.Fatalf("an idle daemon stopped its backend %d times", stops)
	}
	if trace := backend.degradedTrace(); len(trace) != 0 {
		t.Fatalf("an idle daemon degraded %d times", len(trace))
	}
}

func TestWatchdogStopsWhenItsContextEnds(t *testing.T) {
	engine := New(testConfig(), Components{}, control.NewLiveness(time.Second, time.Second), &emitted{})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		engine.Run(ctx)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after its context ended")
	}
}

/* ───────────── Doctor ───────────── */

func TestDoctorReportsWhatIsMissing(t *testing.T) {
	config := testConfig()
	config.Elevated = false
	engine := New(config, Components{}, control.NewLiveness(time.Second, time.Second), &emitted{})
	result, rpcErr := engine.Doctor(context.Background())
	if rpcErr != nil {
		t.Fatalf("doctor: %v", rpcErr)
	}
	if result.OK {
		t.Fatal("doctor reported OK with no backend and no privilege")
	}
	byID := make(map[string]ipc.DoctorCheck, len(result.Checks))
	for _, check := range result.Checks {
		byID[check.ID] = check
	}
	for _, id := range []string{"backend", "privilege", "state"} {
		if _, ok := byID[id]; !ok {
			t.Errorf("doctor skipped the %s check", id)
		}
	}
	if byID["backend"].Status != ipc.CheckFailed {
		t.Errorf("backend = %q, want failed", byID["backend"].Status)
	}
	if byID["privilege"].Status != ipc.CheckFailed {
		t.Errorf("privilege = %q, want failed", byID["privilege"].Status)
	}
	// Every failing check tells the person what to do about it.
	for _, check := range result.Checks {
		if check.Status == ipc.CheckFailed && check.Fix == "" {
			t.Errorf("check %q fails with no fix", check.ID)
		}
	}
}

func TestDoctorIsHealthyWhenEverythingIsPresent(t *testing.T) {
	engine := New(testConfig(ipc.CapTun), Components{
		Backend:   &fakeBackend{},
		Trust:     &fakeTrust{},
		Processes: &fakeProcesses{},
	}, control.NewLiveness(time.Second, time.Second), &emitted{})
	result, rpcErr := engine.Doctor(context.Background())
	if rpcErr != nil {
		t.Fatalf("doctor: %v", rpcErr)
	}
	if !result.OK {
		for _, check := range result.Checks {
			t.Logf("%s = %s: %s", check.ID, check.Status, check.Message)
		}
		t.Fatal("doctor reported a problem with every component present")
	}
}

// TestDoctorReportsAStaleJournalAndRepairClearsIt is the crash-recovery path at
// the engine: an idle daemon that finds a journal on disk reports it, and Repair
// removes the routes the crashed run left and clears the record.
func TestDoctorReportsAStaleJournalAndRepairClearsIt(t *testing.T) {
	journalPath := filepath.Join(t.TempDir(), "routes.json")
	// The journal names a route through a real interface, so the recovery's Delete
	// reaches the platform. On an unprivileged machine the delete fails and the
	// report says so; either way the engine reports the stale journal first.
	added := routes.Entry{Destination: netip.MustParsePrefix("198.51.100.0/24"), Interface: firstInterface(t)}
	if err := routes.WriteJournal(journalPath, routes.Journal{Added: []routes.Entry{added}}); err != nil {
		t.Fatalf("writing the journal: %v", err)
	}
	config := testConfig(ipc.CapTun)
	config.JournalPath = journalPath
	engine := New(config, Components{Backend: &fakeBackend{}}, control.NewLiveness(time.Second, time.Second), &emitted{})

	result, _ := engine.Doctor(context.Background())
	if status := checkStatus(result.Checks, "routes"); status != ipc.CheckWarning {
		t.Fatalf("doctor did not warn about a stale journal: %q (%+v)", status, result.Checks)
	}

	check := engine.Repair(context.Background())
	if check.Status == ipc.CheckFailed && len(check.Fix) == 0 {
		t.Fatalf("a failed repair carried no fix: %+v", check)
	}
	if check.Status == ipc.CheckOK {
		if _, found, _ := routes.LoadJournal(journalPath); found {
			t.Fatal("a successful repair left the journal behind")
		}
	}
}

// TestRepairSkipsWhileInterceptionRuns proves the guard at the engine: a running
// daemon's journal is live, and a repair must not touch it.
func TestRepairSkipsWhileInterceptionRuns(t *testing.T) {
	journalPath := filepath.Join(t.TempDir(), "routes.json")
	if err := routes.WriteJournal(journalPath, routes.Journal{Added: []routes.Entry{{Destination: netip.MustParsePrefix("198.51.100.0/24"), Interface: firstInterface(t)}}}); err != nil {
		t.Fatal(err)
	}
	config := testConfig(ipc.CapTun)
	config.JournalPath = journalPath
	engine := New(config, Components{Backend: &fakeBackend{}}, control.NewLiveness(time.Second, time.Second), &emitted{})
	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true}); rpcErr != nil {
		t.Fatalf("starting: %v", rpcErr)
	}
	check := engine.Repair(context.Background())
	if check.Status != ipc.CheckWarning || !strings.Contains(check.Message, "running") {
		t.Fatalf("a repair of a running daemon did not skip: %+v", check)
	}
	if _, found, _ := routes.LoadJournal(journalPath); !found {
		t.Fatal("a repair of a running daemon removed its live journal")
	}
}

// TestRepairWithNoJournalIsClean is the ordinary case: nothing to recover.
func TestRepairWithNoJournalIsClean(t *testing.T) {
	config := testConfig(ipc.CapTun)
	config.JournalPath = filepath.Join(t.TempDir(), "routes.json")
	engine := New(config, Components{Backend: &fakeBackend{}}, control.NewLiveness(time.Second, time.Second), &emitted{})
	check := engine.Repair(context.Background())
	if check.Status != ipc.CheckOK {
		t.Fatalf("a repair with nothing to do reported %q: %+v", check.Status, check)
	}
}

// checkStatus finds one check's status, or "" when it is absent.
func checkStatus(checks []ipc.DoctorCheck, id string) string {
	for _, check := range checks {
		if check.ID == id {
			return check.Status
		}
	}
	return ""
}

// firstInterface names an interface the machine has, so a recovery's Delete
// reaches the platform's real code path.
func firstInterface(t *testing.T) string {
	t.Helper()
	interfaces, err := net.Interfaces()
	if err != nil || len(interfaces) == 0 {
		t.Skip("this machine has no network interfaces")
	}
	return interfaces[0].Name
}

/* ───────────── Helpers ───────────── */

type recordingBackend struct {
	onStart func(ipc.StartParams)
}

func (b *recordingBackend) Start(_ context.Context, params ipc.StartParams) (BackendStatus, error) {
	if b.onStart != nil {
		b.onStart(params)
	}
	return BackendStatus{}, nil
}

func (b *recordingBackend) Stop(context.Context) error { return nil }
func (b *recordingBackend) Snapshot() BackendStatus    { return BackendStatus{} }
func (b *recordingBackend) SetDegraded(bool)           {}

type fakeTrust struct{}

// fakeWatcher is a NetworkWatcher with a canned refusal.
type fakeWatcher struct {
	refusal *wire.Error
}

func (w *fakeWatcher) CheckStart(context.Context) *wire.Error { return w.refusal }

func (fakeTrust) Install(context.Context, string) (ipc.TrustResult, error) {
	return ipc.TrustResult{Installed: true, Store: "test", Fingerprint: "00"}, nil
}

func (fakeTrust) Uninstall(context.Context, string) (ipc.TrustResult, error) {
	return ipc.TrustResult{Installed: false, Store: "test", Fingerprint: "00"}, nil
}

type fakeProcesses struct{}

func (fakeProcesses) List(context.Context) (ipc.ProcessesResult, error) {
	return ipc.ProcessesResult{Processes: []ipc.ProcessEntry{}}, nil
}

func waitFor(t *testing.T, timeout time.Duration, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("condition was not met within %s", timeout)
}

func containment(haystack, needle string) bool {
	return len(needle) == 0 || indexOf(haystack, needle) >= 0
}

func indexOf(haystack, needle string) int {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return i
		}
	}
	return -1
}

type fakeTruster struct{ got []ipc.TrustedProcess }

func (f *fakeTruster) SetQUICTrust(entries []ipc.TrustedProcess) int {
	f.got = entries
	return len(entries)
}

func TestQUICTrustIsOfferedAndValidated(t *testing.T) {
	truster := &fakeTruster{}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: &fakeBackend{}, QUICTrust: truster})
	var handler control.Handler
	for _, method := range engine.Methods(nil) {
		if method.Name == "quic.trust" {
			handler = method.Handle
		}
	}
	if handler == nil {
		t.Fatal("quic.trust is not offered")
	}
	result, werr := handler(context.Background(), json.RawMessage(`{"processes":[{"pid":4242,"path":"/opt/google/chrome/chrome"}]}`))
	if werr != nil || result.(ipc.QUICTrustResult).Processes != 1 || truster.got[0].PID != 4242 {
		t.Fatalf("result %+v err %v got %+v", result, werr, truster.got)
	}
	if _, werr := handler(context.Background(), json.RawMessage(`{"processes":[{"pid":0,"path":"x"}]}`)); werr == nil {
		t.Fatal("a non-positive pid was accepted")
	}
	none, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: &fakeBackend{}})
	for _, method := range none.Methods(nil) {
		if method.Name == "quic.trust" {
			t.Fatal("quic.trust offered without a data plane that uses it")
		}
	}
}
