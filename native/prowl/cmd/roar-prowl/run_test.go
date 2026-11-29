package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// serveFixture is a daemon started the same way the service starts it: the real
// serve function, the real control listener, and a real token file. Nothing here
// stands in for the daemon's own code, so the test proves the wiring rather than
// a mock of it.
type serveFixture struct {
	config  runConfig
	token   string
	cancel  context.CancelFunc
	done    chan error
	serving chan struct{}
}

const (
	// serveReadyTimeout is how long serve may take to open its endpoint. It is a
	// wall-clock bound, not a sleep in the happy path: ready is signalled the
	// moment the listener exists.
	serveReadyTimeout = 10 * time.Second
	// serveStopTimeout bounds the shutdown the test asserts is prompt.
	serveStopTimeout = 10 * time.Second
	// callTimeout bounds one control call.
	callTimeout = 5 * time.Second
)

// startServe builds a configuration the daemon can actually serve from and runs
// it with this build. The caller owns stopping it through close.
func startServe(t *testing.T) *serveFixture {
	t.Helper()
	sink := &eventSink{}
	return startServeWithBuild(t, sink, thisBuild(sink, filepath.Join(t.TempDir(), "routes.json"), ""))
}

// startServeWithBuild runs the daemon over an explicit build, so a test can
// pin the no-backend behaviour without opening real devices on the machine.
func startServeWithBuild(t *testing.T, sink *eventSink, build daemonBuild) *serveFixture {
	t.Helper()
	stateDir := t.TempDir()
	endpoint := testEndpoint(t)

	config := runConfig{
		StateDir:   stateDir,
		Endpoint:   endpoint,
		TokenPath:  control.TokenPath(stateDir),
		CaptureDir: filepath.Join(stateDir, "captures"),
		LogLevel:   "error",
		LogFormat:  "text",
	}
	applyTestPeer(t, &config)
	if err := config.validate(); err != nil {
		t.Fatalf("preparing the daemon's configuration: %v", err)
	}
	token := writeTestToken(t, config.TokenPath)

	logger, err := newLogger(io.Discard, config.LogLevel, config.LogFormat)
	if err != nil {
		t.Fatalf("building the daemon's logger: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	fixture := &serveFixture{
		config:  config,
		token:   token,
		cancel:  cancel,
		done:    make(chan error, 1),
		serving: make(chan struct{}),
	}
	ready := func() { close(fixture.serving) }
	go func() { fixture.done <- serveWithBuild(ctx, config, logger, ready, sink, build) }()

	select {
	case <-fixture.serving:
	case err := <-fixture.done:
		cancel()
		if err == nil {
			t.Fatal("serve returned before opening its endpoint and reported no error")
		}
		t.Fatalf("serve did not start: %v", err)
	case <-time.After(serveReadyTimeout):
		cancel()
		t.Fatal("serve did not open its endpoint in time")
	}
	t.Cleanup(fixture.close)
	return fixture
}

// close stops the daemon and asserts it stopped cleanly and promptly.
func (f *serveFixture) close() {
	f.cancel()
	select {
	case err := <-f.done:
		if err != nil {
			// The test's cleanup cannot fail the test through t.Fatalf from a
			// different goroutine, so a shutdown error is reported by panicking
			// in this goroutine, which is the one testing ran cleanups on.
			panic("serve returned an error during a clean shutdown: " + err.Error())
		}
	case <-time.After(serveStopTimeout):
		panic("serve did not stop after its context was cancelled")
	}
}

// dial opens and authenticates a control connection, the way the app's engine
// client does.
func (f *serveFixture) dial(t *testing.T) *control.Client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	client, err := control.Dial(ctx, f.config.Endpoint)
	if err != nil {
		t.Fatalf("dialling the daemon: %v", err)
	}
	t.Cleanup(func() { client.Close() })
	if _, err := client.Hello(ctx, f.token, "test"); err != nil {
		t.Fatalf("authenticating with the daemon: %v", err)
	}
	return client
}

// call performs one authenticated call and decodes its result.
func call[T any](t *testing.T, client *control.Client, method string, params any) T {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	var out T
	if err := client.Call(ctx, method, params, &out); err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	return out
}

// TestServeAnswersTheHandshake is the contract the app's engine client depends
// on: the daemon names its protocol, platform and build, and reports the
// capability list the method table was built from.
func TestServeAnswersTheHandshake(t *testing.T) {
	fixture := startServe(t)

	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	client, err := control.Dial(ctx, fixture.config.Endpoint)
	if err != nil {
		t.Fatalf("dialling the daemon: %v", err)
	}
	defer client.Close()

	hello, err := client.Hello(ctx, fixture.token, "test")
	if err != nil {
		t.Fatalf("authenticating: %v", err)
	}
	if hello.Protocol != wire.ProtocolVersion {
		t.Fatalf("protocol = %d, want %d", hello.Protocol, wire.ProtocolVersion)
	}
	if hello.Version != version {
		t.Fatalf("version = %q, want %q", hello.Version, version)
	}
	// This build carries an interception backend, and the handshake names
	// exactly the capabilities it was built with — the list the method table
	// was built from, and the list the UI reports as coverage.
	want := []string{ipc.CapTun, ipc.CapRoutes, ipc.CapNetstack, ipc.CapUDP, ipc.CapProcesses, ipc.CapNetmon, ipc.CapTLS, ipc.CapHTTP1, ipc.CapHTTP2, ipc.CapHTTP3, ipc.CapDNS, ipc.CapProxy, ipc.CapCapture, ipc.CapDevice, ipc.CapSend}
	if !slices.Equal(hello.Capabilities, want) {
		t.Fatalf("capabilities = %v, want %v", hello.Capabilities, want)
	}
	if hello.Platform == "" || hello.Arch == "" {
		t.Fatalf("handshake did not describe this platform: %+v", hello)
	}
	if hello.StartedAt <= 0 {
		t.Fatalf("handshake reported no start time: %+v", hello)
	}
}

// TestServeRefusesAnUnauthenticatedCall pins the ordering the server enforces:
// the handshake is the only method reachable before authentication.
func TestServeRefusesAnUnauthenticatedCall(t *testing.T) {
	fixture := startServe(t)
	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	client, err := control.Dial(ctx, fixture.config.Endpoint)
	if err != nil {
		t.Fatalf("dialling the daemon: %v", err)
	}
	defer client.Close()

	err = client.Call(ctx, "system.status", nil, nil)
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("unauthenticated call error = %v, want a daemon refusal", err)
	}
	if refusal.Code != wire.CodeApplication {
		t.Fatalf("refusal code = %d, want %d (an application refusal)", refusal.Code, wire.CodeApplication)
	}
}

// TestServeRejectsAWrongToken pins that a wrong token is refused before any
// other method works, so the token is authentication rather than decoration.
func TestServeRejectsAWrongToken(t *testing.T) {
	fixture := startServe(t)
	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	client, err := control.Dial(ctx, fixture.config.Endpoint)
	if err != nil {
		t.Fatalf("dialling the daemon: %v", err)
	}
	defer client.Close()

	_, err = client.Hello(ctx, strings.Repeat("A", len(fixture.token)), "test")
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("wrong-token handshake error = %v, want a daemon refusal", err)
	}
	if refusal.Data == nil || refusal.Data.Code != wire.ErrPipeAuth {
		t.Fatalf("refusal = %+v, want %s", refusal, wire.ErrPipeAuth)
	}
	if err := client.Call(ctx, "system.status", nil, nil); err == nil {
		t.Fatal("a connection that failed the handshake could call system.status")
	}
}

// TestServeReportsIdleAndRefusesToStartWithoutABackend pins the engine's
// behaviour when a build has no backend at all: system.start refuses with the
// typed code the control plane turns into a diagnostic, and the daemon stays
// idle rather than half-started.
func TestServeReportsIdleAndRefusesToStartWithoutABackend(t *testing.T) {
	fixture := startServeWithBuild(t, &eventSink{}, daemonBuild{})
	client := fixture.dial(t)

	status := call[ipc.StatusResult](t, client, "system.status", nil)
	if status.State != ipc.StateIdle {
		t.Fatalf("state = %q, want %q", status.State, ipc.StateIdle)
	}
	if status.Interface != nil {
		t.Fatalf("an idle daemon reported an interface: %q", *status.Interface)
	}

	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	var started ipc.StatusResult
	err := client.Call(ctx, "system.start", ipc.StartParams{Transparent: true}, &started)
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("system.start error = %v, want a daemon refusal", err)
	}
	if refusal.Data == nil || refusal.Data.Code != wire.ErrUnavailable {
		t.Fatalf("system.start refusal = %+v, want %s", refusal, wire.ErrUnavailable)
	}

	// A refused start must leave the daemon idle, not half-started.
	after := call[ipc.StatusResult](t, client, "system.status", nil)
	if after.State != ipc.StateIdle {
		t.Fatalf("state after a refused start = %q, want %q", after.State, ipc.StateIdle)
	}
}

// TestServeDoctorDescribesTheBackend is how the daemon reports what it can do:
// the backend this build carries is reported as present, alongside the state
// check. The privilege check is the machine's business and is not asserted
// here.
func TestServeDoctorDescribesTheBackend(t *testing.T) {
	fixture := startServe(t)
	client := fixture.dial(t)

	report := call[ipc.DoctorResult](t, client, "system.doctor", nil)
	backend := checkByID(report.Checks, "backend")
	if backend == nil {
		t.Fatalf("doctor has no backend check: %+v", report.Checks)
	}
	if backend.Status != ipc.CheckOK {
		t.Fatalf("backend check = %+v, want %s: this build carries one", backend, ipc.CheckOK)
	}
	if checkByID(report.Checks, "state") == nil {
		t.Fatalf("doctor did not report the daemon's state: %+v", report.Checks)
	}
}

// TestServeStartFailureIsTypedAndLeavesIdleState drives the real build's start
// through a machine that cannot grant the privilege: the refusal is typed —
// the daemon names what to fix — and the engine ends in a state a later start
// or stop can act on, not half-started.
func TestServeStartFailureIsTypedAndLeavesIdleState(t *testing.T) {
	if isElevated() {
		t.Skip("this machine can really open a tunnel, so there is no refusal to observe here")
	}
	fixture := startServe(t)
	client := fixture.dial(t)

	ctx, cancel := context.WithTimeout(context.Background(), callTimeout)
	defer cancel()
	var started ipc.StatusResult
	err := client.Call(ctx, "system.start", ipc.StartParams{Transparent: true}, &started)
	var refusal *wire.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("system.start error = %v, want a daemon refusal", err)
	}
	switch refusal.Data.Code {
	case wire.ErrTun, wire.ErrNoPrivilege:
		// The tunnel cannot be opened on this machine: no device, or no
		// privilege to create one. Both are named refusals.
	default:
		t.Fatalf("system.start refusal = %+v, want %s or %s",
			refusal, wire.ErrTun, wire.ErrNoPrivilege)
	}

	if after := call[ipc.StatusResult](t, client, "system.status", nil); after.State != ipc.StateFailed {
		t.Fatalf("state after a failed start = %q, want %q", after.State, ipc.StateFailed)
	}

	// A stop after the failed start returns the daemon to idle: the failure
	// is an answer, not a wedge. The call helper fails the test if the stop
	// itself is refused.
	call[ipc.StatusResult](t, client, "system.stop", nil)
	if final := call[ipc.StatusResult](t, client, "system.status", nil); final.State != ipc.StateIdle {
		t.Fatalf("state after the stop = %q, want %q", final.State, ipc.StateIdle)
	}
}

// TestServeRefusesASecondDaemon proves the single-instance guarantee through the
// function the service actually runs: two daemons cannot both serve one
// endpoint, so the second reports that rather than sharing it.
func TestServeRefusesASecondDaemon(t *testing.T) {
	fixture := startServe(t)

	logger, err := newLogger(io.Discard, "error", "text")
	if err != nil {
		t.Fatalf("building a logger: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), serveReadyTimeout)
	defer cancel()
	err = serve(ctx, fixture.config, logger, nil)
	if err == nil {
		t.Fatal("a second daemon served an endpoint a live daemon already serves")
	}
	if !strings.Contains(err.Error(), "already serving") {
		t.Fatalf("second daemon error = %v, want an already-serving refusal", err)
	}
}

// TestServeStopsPromptlyWhenCancelled pins the shutdown the service manager
// relies on: the first stop request ends Serve, and the teardown restores the
// machine before the process exits.
func TestServeStopsPromptlyWhenCancelled(t *testing.T) {
	stateDir := t.TempDir()
	config := runConfig{
		StateDir:   stateDir,
		Endpoint:   testEndpoint(t),
		TokenPath:  control.TokenPath(stateDir),
		CaptureDir: filepath.Join(stateDir, "captures"),
		LogLevel:   "error",
		LogFormat:  "text",
	}
	applyTestPeer(t, &config)
	if err := config.validate(); err != nil {
		t.Fatalf("preparing the daemon's configuration: %v", err)
	}
	writeTestToken(t, config.TokenPath)

	logger, err := newLogger(io.Discard, "error", "text")
	if err != nil {
		t.Fatalf("building a logger: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var once sync.Once
	serving := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, config, logger, func() { once.Do(func() { close(serving) }) })
	}()

	select {
	case <-serving:
	case <-time.After(serveReadyTimeout):
		cancel()
		t.Fatal("serve did not open its endpoint in time")
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve returned %v after a clean stop, want nil", err)
		}
	case <-time.After(serveStopTimeout):
		t.Fatal("serve did not stop after its context was cancelled")
	}
	// The endpoint is released, so a restart in place succeeds. This is the
	// service manager's restart path.
	if live, probeErr := endpointIsLive(context.Background(), config.Endpoint); probeErr != nil {
		t.Fatalf("probing the endpoint after shutdown: %v", probeErr)
	} else if live {
		t.Fatal("the endpoint still answers after the daemon stopped")
	}
}

// Both the CLI's JSON report and the daemon's RPC result are checked with
// checkByID, which takes the check slice, so the two paths cannot drift in how
// they are asserted on.

// TestServeStopsWhenTheLifelineCloses drives the per-account engine's tie to
// the app: the daemon serves, its parent's pipe closes, and the daemon stops
// through its ordinary path and releases the endpoint. A crashed app closes
// the pipe the same way, so the engine never outlives the app that owns it.
func TestServeStopsWhenTheLifelineCloses(t *testing.T) {
	stateDir := t.TempDir()
	config := runConfig{
		StateDir:      stateDir,
		Endpoint:      testEndpoint(t),
		TokenPath:     control.TokenPath(stateDir),
		CaptureDir:    filepath.Join(stateDir, "captures"),
		LogLevel:      "error",
		LogFormat:     "text",
		LifelineStdin: true,
	}
	applyTestPeer(t, &config)
	if err := config.validate(); err != nil {
		t.Fatalf("preparing the daemon's configuration: %v", err)
	}
	writeTestToken(t, config.TokenPath)
	logger, err := newLogger(io.Discard, "error", "text")
	if err != nil {
		t.Fatalf("building a logger: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader, writer := io.Pipe()
	go watchLifeline(reader, cancel, logger)

	var once sync.Once
	serving := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- serve(ctx, config, logger, func() { once.Do(func() { close(serving) }) })
	}()
	select {
	case <-serving:
	case <-time.After(serveReadyTimeout):
		t.Fatal("serve did not open its endpoint in time")
	}
	// Bytes on the lifeline mean nothing; only its end does.
	if _, err := writer.Write([]byte("still here\n")); err != nil {
		t.Fatalf("writing to the lifeline: %v", err)
	}
	select {
	case err := <-done:
		t.Fatalf("serve stopped while the lifeline was open: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("closing the lifeline: %v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve returned %v after its lifeline closed, want nil", err)
		}
	case <-time.After(serveStopTimeout):
		t.Fatal("serve did not stop after its lifeline closed")
	}
	if live, probeErr := endpointIsLive(context.Background(), config.Endpoint); probeErr != nil || live {
		t.Fatalf("the endpoint is still live (%v, %v) after the lifeline stop", live, probeErr)
	}
}

// TestWatchLifelineStopsOnAReadError treats a broken pipe like a closed one.
func TestWatchLifelineStopsOnAReadError(t *testing.T) {
	reader, writer := io.Pipe()
	stopped := make(chan struct{})
	go watchLifeline(reader, func() { close(stopped) }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	_ = writer.CloseWithError(errors.New("the parent's handle is gone"))
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("a failed lifeline did not stop the daemon")
	}
}

// TestRunFlagsAcceptTheLifeline pins the flag the app passes.
func TestRunFlagsAcceptTheLifeline(t *testing.T) {
	var config runConfig
	var uids, gids uint32List
	var accounts stringList
	set := runFlagSet(&config, &uids, &gids, &accounts)
	if err := set.Parse([]string{"--lifeline-stdin"}); err != nil {
		t.Fatalf("parsing --lifeline-stdin: %v", err)
	}
	if !config.LifelineStdin {
		t.Fatal("--lifeline-stdin did not set the lifeline")
	}
}

// TestEventSinkStampsFlowsWithTheRunningCapture checks that a flow started
// during a capture carries the capture's file, on a copy of the emitter's
// record, and that nothing is stamped while nothing captures.
func TestEventSinkStampsFlowsWithTheRunningCapture(t *testing.T) {
	sink := &eventSink{}
	var seen []ipc.Event
	observe := func(event ipc.Event) { seen = append(seen, event) }
	sink.observe.Store(&observe)
	current := ""
	capture := func() string { return current }
	sink.capture.Store(&capture)

	idle := &ipc.FlowStart{ID: "tcp-1"}
	sink.Emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: idle})
	current = "c-42"
	original := &ipc.FlowStart{ID: "tcp-2"}
	sink.Emit(ipc.Event{Type: ipc.EventFlowStarted, Flow: original})
	sink.Emit(ipc.Event{Type: ipc.EventFlowFinished, Finish: &ipc.FlowFinish{ID: "tcp-2"}})

	if len(seen) != 3 {
		t.Fatalf("observed %d events, want 3", len(seen))
	}
	if seen[0].Flow.CaptureID != "" {
		t.Fatalf("a flow started with no capture names %q", seen[0].Flow.CaptureID)
	}
	if seen[1].Flow.CaptureID != "c-42" {
		t.Fatalf("a flow started during capture names %q, want c-42", seen[1].Flow.CaptureID)
	}
	if original.CaptureID != "" {
		t.Fatal("the emitter's own record was written to")
	}
}
