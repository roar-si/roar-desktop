package engine

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// order records the sequence of calls across the fakes, so a test can assert
// the capture closes before the tunnel does.
type order struct {
	mu    sync.Mutex
	calls []string
}

func (o *order) add(call string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, call)
}

func (o *order) list() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]string(nil), o.calls...)
}

type orderedBackend struct {
	fakeBackend
	order *order
}

func (b *orderedBackend) Start(ctx context.Context, params ipc.StartParams) (BackendStatus, error) {
	b.order.add("backend.start")
	return b.fakeBackend.Start(ctx, params)
}

func (b *orderedBackend) Stop(ctx context.Context) error {
	b.order.add("backend.stop")
	return b.fakeBackend.Stop(ctx)
}

// fakeCaptures records the capture instructions the engine gave.
type fakeCaptures struct {
	order    *order
	mu       sync.Mutex
	starts   []ipc.CaptureStartParams
	stops    int
	startErr error
	stopErr  error
}

func (c *fakeCaptures) Start(_ context.Context, params ipc.CaptureStartParams) (ipc.CapturesResult, error) {
	c.order.add("capture.start")
	c.mu.Lock()
	defer c.mu.Unlock()
	c.starts = append(c.starts, params)
	if c.startErr != nil {
		return ipc.CapturesResult{}, c.startErr
	}
	return ipc.CapturesResult{Captures: []ipc.CaptureInfo{{ID: "c1", Active: true}}}, nil
}

func (c *fakeCaptures) Stop(context.Context) (ipc.CapturesResult, error) {
	c.order.add("capture.stop")
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stops++
	return ipc.CapturesResult{}, c.stopErr
}

func (c *fakeCaptures) List(context.Context) (ipc.CapturesResult, error) {
	return ipc.CapturesResult{}, nil
}

func captureEngine(t *testing.T, captureDir string) (*Engine, *orderedBackend, *fakeCaptures, *order) {
	t.Helper()
	calls := &order{}
	backend := &orderedBackend{order: calls}
	captures := &fakeCaptures{order: calls}
	config := testConfig(ipc.CapTun, ipc.CapCapture)
	config.CaptureDir = captureDir
	engine, _ := newTestEngine(t, config, Components{Backend: backend, Captures: captures})
	return engine, backend, captures, calls
}

func diagnosticAbout(status ipc.StatusResult, word string) string {
	for _, diagnostic := range status.Diagnostics {
		if strings.Contains(strings.ToLower(diagnostic), word) {
			return diagnostic
		}
	}
	return ""
}

func TestAStartWithCaptureCapturesTheTunnelIntoTheDaemonsDirectory(t *testing.T) {
	dir := t.TempDir()
	engine, _, captures, calls := captureEngine(t, dir)
	ctx := context.Background()

	status, refusal := engine.Start(ctx, ipc.StartParams{Transparent: true, Capture: true, CaptureLan: true})
	if refusal != nil {
		t.Fatalf("Start: %v", refusal)
	}
	if status.State != ipc.StateRunning || diagnosticAbout(status, "capture") != "" {
		t.Fatalf("the status is %+v", status)
	}
	if len(captures.starts) != 1 {
		t.Fatalf("the capture was started %d times", len(captures.starts))
	}
	started := captures.starts[0]
	if started.Mode != ipc.CaptureModeTun || !started.Lan || started.Dir == nil || *started.Dir != dir {
		t.Fatalf("the capture was started with %+v", started)
	}

	if _, refusal := engine.Stop(ctx); refusal != nil {
		t.Fatalf("Stop: %v", refusal)
	}
	want := []string{"backend.start", "capture.start", "capture.stop", "backend.stop"}
	if got := calls.list(); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("the calls were %v, want %v", got, want)
	}
}

func TestAStartWithoutCaptureStartsNoneButAStopStillEndsOne(t *testing.T) {
	engine, _, captures, calls := captureEngine(t, t.TempDir())
	ctx := context.Background()
	if _, refusal := engine.Start(ctx, ipc.StartParams{Transparent: true}); refusal != nil {
		t.Fatal(refusal)
	}
	if len(captures.starts) != 0 {
		t.Fatalf("a start without capture started %d captures", len(captures.starts))
	}
	// A capture started later through capture.start depends on the same
	// tunnel, so the stop ends it before the tunnel goes.
	if _, refusal := engine.Stop(ctx); refusal != nil {
		t.Fatal(refusal)
	}
	if got := strings.Join(calls.list(), ","); got != "backend.start,capture.stop,backend.stop" {
		t.Fatalf("the calls were %s", got)
	}
}

func TestACaptureThatCannotStartLeavesInterceptionRunningAndSaysWhy(t *testing.T) {
	engine, backend, captures, _ := captureEngine(t, t.TempDir())
	captures.startErr = errors.New("the disk is full")
	status, refusal := engine.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true})
	if refusal != nil {
		t.Fatalf("a capture failure refused the start: %v", refusal)
	}
	if status.State != ipc.StateRunning {
		t.Fatalf("the state is %s", status.State)
	}
	if diagnostic := diagnosticAbout(status, "capture"); !strings.Contains(diagnostic, "the disk is full") {
		t.Fatalf("the diagnostics are %v", status.Diagnostics)
	}
	if starts, stops := backend.counts(); starts != 1 || stops != 0 {
		t.Fatalf("the backend saw %d starts and %d stops", starts, stops)
	}
}

func TestCaptureNeedsTheTunnelAndACapableBuild(t *testing.T) {
	// Proxy-only interception has no tunnel packets to capture.
	calls := &order{}
	captures := &fakeCaptures{order: calls}
	config := testConfig(ipc.CapProxy, ipc.CapCapture)
	config.CaptureDir = t.TempDir()
	engine, _ := newTestEngine(t, config, Components{Backend: &orderedBackend{order: calls}, Captures: captures})
	status, refusal := engine.Start(context.Background(), ipc.StartParams{Capture: true, Proxy: &ipc.ProxyParams{Host: "127.0.0.1", Port: 0}})
	if refusal != nil {
		t.Fatal(refusal)
	}
	if len(captures.starts) != 0 || diagnosticAbout(status, "capture") == "" {
		t.Fatalf("proxy mode: %d capture starts, diagnostics %v", len(captures.starts), status.Diagnostics)
	}

	// A build with no recorder says so rather than pretending to capture.
	bare, _ := newTestEngine(t, testConfig(ipc.CapTun), Components{Backend: &fakeBackend{}})
	status, refusal = bare.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true})
	if refusal != nil {
		t.Fatal(refusal)
	}
	if diagnosticAbout(status, "cannot write packet captures") == "" {
		t.Fatalf("a build without captures: %v", status.Diagnostics)
	}
}

func TestAStartsCaptureDirectoryMustBeTheDaemonsOwn(t *testing.T) {
	dir := t.TempDir()
	engine, _, captures, _ := captureEngine(t, dir)
	outside := t.TempDir()
	status, refusal := engine.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true, CaptureDir: &outside})
	if refusal != nil {
		t.Fatal(refusal)
	}
	if len(captures.starts) != 0 || diagnosticAbout(status, "capture directory") == "" {
		t.Fatalf("an outside directory: %d starts, diagnostics %v", len(captures.starts), status.Diagnostics)
	}
	engine.Stop(context.Background())

	inside := filepath.Join(dir, "session")
	if err := os.MkdirAll(inside, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, refusal := engine.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true, CaptureDir: &inside}); refusal != nil {
		t.Fatal(refusal)
	}
	if len(captures.starts) != 1 || *captures.starts[0].Dir != inside {
		t.Fatalf("an inside directory: %+v", captures.starts)
	}
}

func TestACaptureThatCannotCloseNeverHoldsUpTheTeardown(t *testing.T) {
	engine, backend, captures, _ := captureEngine(t, t.TempDir())
	if _, refusal := engine.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true}); refusal != nil {
		t.Fatal(refusal)
	}
	captures.stopErr = errors.New("still writing")
	status, refusal := engine.Stop(context.Background())
	if refusal != nil {
		t.Fatalf("Stop: %v", refusal)
	}
	if status.State != ipc.StateIdle {
		t.Fatalf("the state is %s", status.State)
	}
	if _, stops := backend.counts(); stops != 1 {
		t.Fatalf("the backend was stopped %d times", stops)
	}
	if diagnosticAbout(status, "still writing") == "" {
		t.Fatalf("the diagnostics are %v", status.Diagnostics)
	}
}

func TestCaptureStartMethodUsesTheSameDirectoryRule(t *testing.T) {
	dir := t.TempDir()
	engine, _, captures, _ := captureEngine(t, dir)
	handle := func(params any) (any, *wire.Error) {
		raw, _ := json.Marshal(params)
		return engine.handleCaptureStart(context.Background(), raw)
	}
	outside := t.TempDir()
	if _, refusal := handle(ipc.CaptureStartParams{Dir: &outside, Mode: ipc.CaptureModeTun}); refusal == nil || refusal.Data == nil || refusal.Data.Code != wire.ErrInvalidArgument {
		t.Fatalf("an outside directory: %v", refusal)
	}
	if _, refusal := handle(ipc.CaptureStartParams{Mode: ipc.CaptureModeTun}); refusal != nil {
		t.Fatalf("the default directory: %v", refusal)
	}
	if len(captures.starts) != 1 || *captures.starts[0].Dir != dir {
		t.Fatalf("the starts were %+v", captures.starts)
	}
	captures.startErr = errors.New("a capture is already running")
	if _, refusal := handle(ipc.CaptureStartParams{Mode: ipc.CaptureModeTun}); refusal == nil || refusal.Data == nil || refusal.Data.Code != wire.ErrCapture {
		t.Fatalf("a refused capture: %v", refusal)
	}
}
