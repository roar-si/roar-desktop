package backend

import (
	"context"
	"errors"
	"io"
	"net/netip"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

func errorsIsEOF(err error) bool { return errors.Is(err, io.EOF) }

// The attribution tests run real flows with an attributor standing in for the
// resolver, asserting what the control plane sees: the flow-updated event a
// resolution publishes, the one retry a miss gets, and the resolver's
// lifetime ending with the backend's.

// fakeAttributor answers lookups from a script and counts its calls.
type fakeAttributor struct {
	mu      sync.Mutex
	respons []ipc.ProcessInfo
	calls   int
	ran     chan struct{}
	stopped chan struct{}
}

func newFakeAttributor(responses ...ipc.ProcessInfo) *fakeAttributor {
	return &fakeAttributor{
		respons: responses,
		ran:     make(chan struct{}),
		stopped: make(chan struct{}),
	}
}

func (a *fakeAttributor) Run(ctx context.Context) {
	close(a.ran)
	<-ctx.Done()
	close(a.stopped)
}

func (a *fakeAttributor) Lookup(context.Context, string, netip.AddrPort) ipc.ProcessInfo {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.calls++
	if len(a.respons) == 0 {
		return ipc.ProcessInfo{Source: ipc.ProcessUnattributed, Status: ipc.StatusUnresolved}
	}
	next := a.respons[0]
	a.respons = a.respons[1:]
	return next
}

func (a *fakeAttributor) callCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.calls
}

// waitForUpdate blocks until a flow-updated event for id arrives.
func (r *recordingEmitter) waitForUpdate(t *testing.T, id string) ipc.ProcessInfo {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		for _, event := range r.events {
			if event.Type == ipc.EventFlowUpdated && event.ID == id && event.Process != nil {
				process := *event.Process
				r.mu.Unlock()
				return process
			}
		}
		r.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no flow-updated event arrived for %s", id)
	return ipc.ProcessInfo{}
}

func TestAResolvedFlowCarriesItsProcess(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	attributor := newFakeAttributor(ipc.ProcessInfo{
		PID:    4242,
		Name:   "test-app",
		Path:   "/bin/test-app",
		User:   "test-user",
		Source: ipc.ProcessProcfs,
		Status: ipc.StatusResolved,
	})
	_, bridge := dataPlaneBackend(t, Config{Emitter: events, Processes: attributor})

	// Wait for the resolver's warm-up loop before the flow, so a stopped
	// backend is the only thing that can stop it.
	<-attributor.ran

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	if _, err := io.ReadFull(conn, make([]byte, 4)); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}

	process := events.waitForUpdate(t, "tcp-1")
	if process.PID != 4242 || process.Name != "test-app" || process.User != "test-user" {
		t.Fatalf("the update = %+v, want the attributed process", process)
	}
	if process.Status != ipc.StatusResolved || process.Source != ipc.ProcessProcfs {
		t.Fatalf("the update does not say how it attributed: %+v", process)
	}

	// The flow itself is untouched by attribution: it relays and finishes
	// cleanly.
	if err := conn.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatalf("half-closing: %v", err)
	}
	if _, err := conn.Read(make([]byte, 1)); !errorsIsEOF(err) {
		t.Fatalf("reading after the half-close = %v, want io.EOF", err)
	}
	finish := events.waitForFinish(t, "tcp-1")
	if finish.Error != nil {
		t.Fatalf("a clean relay reported the error %q", *finish.Error)
	}
}

func TestAMissIsRetriedOnceBeforeItGivesUp(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	// The first lookup misses; the retry, on the later snapshot, resolves.
	attributor := newFakeAttributor(
		ipc.ProcessInfo{Source: ipc.ProcessProcfs, Status: ipc.StatusUnresolved},
		ipc.ProcessInfo{PID: 17, Name: "late-app", Source: ipc.ProcessProcfs, Status: ipc.StatusResolved},
	)
	_, bridge := dataPlaneBackend(t, Config{Emitter: events, Processes: attributor})
	<-attributor.ran

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatalf("writing: %v", err)
	}

	// The retry takes the retry delay; the flow stays open while it runs.
	process := events.waitForUpdate(t, "tcp-1")
	if process.Status != ipc.StatusResolved || process.PID != 17 {
		t.Fatalf("the retried lookup = %+v, want the resolution", process)
	}
	if calls := attributor.callCount(); calls != 2 {
		t.Fatalf("the attributor was called %d times, want exactly the miss and its retry", calls)
	}
	_ = conn.Close()
}

func TestAFinalMissIsReportedAsUnresolved(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	// Both lookups miss: the flow still says so, with the mechanism tried.
	attributor := newFakeAttributor(
		ipc.ProcessInfo{Source: ipc.ProcessProcfs, Status: ipc.StatusUnresolved},
		ipc.ProcessInfo{Source: ipc.ProcessProcfs, Status: ipc.StatusUnresolved},
	)
	_, bridge := dataPlaneBackend(t, Config{Emitter: events, Processes: attributor})
	<-attributor.ran

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	if _, err := conn.Write([]byte("ping")); err != nil {
		t.Fatalf("writing: %v", err)
	}

	process := events.waitForUpdate(t, "tcp-1")
	if process.Status != ipc.StatusUnresolved {
		t.Fatalf("the update = %+v, want the honest miss", process)
	}
	if process.Source != ipc.ProcessProcfs {
		t.Fatalf("the miss does not name the mechanism that was tried: %+v", process)
	}
	_ = conn.Close()
}

func TestAttributionStopsWithTheBackend(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	attributor := newFakeAttributor(ipc.ProcessInfo{
		PID: 4242, Name: "test-app", Source: ipc.ProcessProcfs, Status: ipc.StatusResolved,
	})
	backend, bridge := dataPlaneBackend(t, Config{Emitter: events, Processes: attributor})
	<-attributor.ran

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	_ = conn.Close()

	// Stopping the backend stops the attribution: the snapshots are warm for
	// exactly as long as interception runs.
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("stopping: %v", err)
	}
	select {
	case <-attributor.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the resolver's refresh loop outlived the backend's stop")
	}
}

func TestAFlowThatEndsBeforeItsRetryIsStillReported(t *testing.T) {
	// The first lookup misses and the flow is over before the retry is due —
	// a short request, closed at once. Its process must still be reported,
	// resolved or unresolved; a flow whose attribution silently never arrives
	// is exactly what the retry exists to prevent.
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	attributor := newFakeAttributor(
		ipc.ProcessInfo{Source: ipc.ProcessProcfs, Status: ipc.StatusUnresolved},
		ipc.ProcessInfo{PID: 4242, Name: "test-app", Source: ipc.ProcessProcfs, Status: ipc.StatusResolved},
	)
	_, bridge := dataPlaneBackend(t, Config{Emitter: events, Processes: attributor})
	<-attributor.ran

	conn := dialTCP(t, bridge, intercepted(upstream.addr))
	_ = conn.Close()
	events.waitForFinish(t, "tcp-1")

	process := events.waitForUpdate(t, "tcp-1")
	if process.Status != ipc.StatusResolved || process.PID != 4242 {
		t.Fatalf("the update after the flow ended = %+v, want the retry's answer", process)
	}
	if attributor.callCount() != 2 {
		t.Fatalf("the attributor was asked %d times, want the lookup and its one retry", attributor.callCount())
	}
}
