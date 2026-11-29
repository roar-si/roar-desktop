package engine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// TestAFailOpenTeardownEndsTheCaptureBeforeTheTunnel pins the ordering the
// plan gives a capture on every teardown path: the watchdog's fail-open must
// stop the capture first, so its last file closes with everything the tunnel
// carried, and only then restore the machine.
func TestAFailOpenTeardownEndsTheCaptureBeforeTheTunnel(t *testing.T) {
	calls := &order{}
	backend := &orderedBackend{order: calls}
	captures := &fakeCaptures{order: calls}
	liveness := control.NewLiveness(100*time.Millisecond, 100*time.Millisecond)
	config := testConfig(ipc.CapTun, ipc.CapCapture)
	config.WatchdogInterval = 10 * time.Millisecond
	engine := New(config, Components{Backend: backend, Captures: captures}, liveness, &emitted{})

	if _, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true}); rpcErr != nil {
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

	waitFor(t, 2*time.Second, func() bool { return engine.State() == ipc.StateIdle })
	got := strings.Join(captures.order.list(), ",")
	if !strings.Contains(got, "capture.stop,backend.stop") {
		t.Fatalf("the fail-open teardown ordered %q", got)
	}
	if captures.stops != 1 {
		t.Fatalf("the fail-open stopped the capture %d times", captures.stops)
	}
}

// TestTheVetoedVPNStartStartsNoCapture pins the capture side of VPN
// coexistence: a start the network watcher vetoes never reaches the capture,
// and the engine stays idle with the veto's diagnostic.
func TestTheVetoedVPNStartStartsNoCapture(t *testing.T) {
	backend := &fakeBackend{}
	watcher := &fakeWatcher{refusal: wire.Errorf(wire.ErrVpnDetected,
		"A full-tunnel VPN is active on utun5 and would claim the traffic interception relays.")}
	captures := &fakeCaptures{order: &order{}}
	engine, _ := newTestEngine(t, testConfig(ipc.CapTun, ipc.CapCapture), Components{Backend: backend, Captures: captures, Netmon: watcher})

	_, rpcErr := engine.Start(context.Background(), ipc.StartParams{Transparent: true, Capture: true})
	if rpcErr == nil || rpcErr.Data == nil || rpcErr.Data.Code != wire.ErrVpnDetected {
		t.Fatalf("rpcErr = %v, want %s", rpcErr, wire.ErrVpnDetected)
	}
	if len(captures.starts) != 0 {
		t.Fatalf("a vetoed start started %d captures", len(captures.starts))
	}
	if engine.State() != ipc.StateIdle {
		t.Fatalf("a vetoed start left the engine %q", engine.State())
	}
}

// TestTheCaptureStartMethodTakesTheDeviceMode pins the control-plane entry
// point for device capture: the method passes the mode through to the sink
// unchanged, so the recorder — not the engine — decides what a device
// capture can do on this platform.
func TestTheCaptureStartMethodTakesTheDeviceMode(t *testing.T) {
	engine, _, captures, _ := captureEngine(t, t.TempDir())
	raw := func(params ipc.CaptureStartParams) []byte {
		encoded, err := json.Marshal(params)
		if err != nil {
			t.Fatalf("marshalling: %v", err)
		}
		return encoded
	}
	if _, refusal := engine.handleCaptureStart(context.Background(), raw(ipc.CaptureStartParams{Mode: ipc.CaptureModeDevice})); refusal != nil {
		t.Fatalf("a device capture was refused by the engine: %v", refusal)
	}
	if len(captures.starts) != 1 || captures.starts[0].Mode != ipc.CaptureModeDevice {
		t.Fatalf("the starts were %+v", captures.starts)
	}
}
