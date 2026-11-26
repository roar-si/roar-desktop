package main

import (
	"context"
	"log/slog"

	"roar.app/prowl/internal/backend"
	"roar.app/prowl/internal/engine"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netmon"
	"roar.app/prowl/internal/wire"
)

// netmonReactor connects the network monitor to the running daemon. The
// monitor decides; the reactor does: it drives the backend's route reinstall
// and upstream rebind, tears the interception down when the machine can no
// longer carry it, and tells the control plane what happened and why.
//
// It is also the engine's NetworkWatcher: a full-tunnel VPN the monitor has
// already classified is a start the daemon refuses as E_VPN_DETECTED before
// any privileged step is taken.
type netmonReactor struct {
	// backend is the running data plane. Nil in the test builds that carry no
	// backend, where every reaction is a no-op.
	backend *backend.Backend
	// sink is the control plane's event destination.
	sink *eventSink
	// engine returns the daemon's engine for fail-open teardowns. The engine
	// is constructed after the monitor, so it arrives through a closure.
	engine func() *engine.Engine
	// detection is the monitor's last VPN classification.
	detection func() (netmon.Detection, bool)
	logger    *slog.Logger
}

// NetworkChanged re-establishes the route set and the upstream binding. A
// reinstall that cannot complete is the one state that blackholes a machine,
// so its failure is a fail-open, not a diagnostic.
func (r *netmonReactor) NetworkChanged(ctx context.Context, reason string) {
	if r.backend == nil {
		return
	}
	if err := r.backend.Reinstall(ctx); err != nil {
		r.failOpen(ctx, reason, err)
		return
	}
	r.emit(ipc.Event{Type: ipc.EventNetworkChanged, Reason: reason})
	r.emitRoutesChanged()
}

// RouteLost fails open: without a machine default route the daemon's own
// traffic re-enters its own tunnel, and no route set can survive that.
func (r *netmonReactor) RouteLost(ctx context.Context, reason string) {
	r.failOpen(ctx, reason, nil)
}

// Suspended takes the route set down for sleep.
func (r *netmonReactor) Suspended(ctx context.Context) {
	if r.backend == nil {
		return
	}
	if err := r.backend.Suspend(ctx); err != nil {
		r.logger.Warn("netmon: removing the routes for sleep failed", "error", err)
	}
	r.emit(ipc.Event{
		Type:    ipc.EventDiagnostic,
		Level:   ipc.LevelInfo,
		Message: "The machine is going to sleep, so the tunnel's routes are down until it wakes.",
	})
}

// Resumed reinstates what sleep removed against the topology the machine woke
// onto. A wake the machine cannot serve is a fail-open.
func (r *netmonReactor) Resumed(ctx context.Context) {
	if r.backend == nil {
		return
	}
	if err := r.backend.Resume(ctx); err != nil {
		r.failOpen(ctx, "the machine woke from sleep", err)
		return
	}
	r.emit(ipc.Event{
		Type:    ipc.EventDiagnostic,
		Level:   ipc.LevelInfo,
		Message: "The machine woke from sleep and interception is back in place.",
	})
}

// VPNDetected reports a VPN the machine now runs. A split tunnel coexists
// with interception and says so; the wording carries the typed code so the
// UI can name the boundary the way an RPC refusal would.
func (r *netmonReactor) VPNDetected(_ context.Context, detection netmon.Detection) {
	message := "A " + detection.Kind + " VPN is active on " + detection.Interface +
		", claiming " + joinPrefixes(detection.Routes) + "."
	if detection.Kind == netmon.VPNFullTunnel {
		message += " Interception reports " + wire.ErrVpnDetected + " and will not start while it runs."
	} else {
		message += " Interception coexists with it: the VPN's own routes keep their traffic."
	}
	r.emit(ipc.Event{Type: ipc.EventDiagnostic, Level: ipc.LevelWarning, Message: message})
}

// CheckStart refuses a start while a full-tunnel VPN holds the machine's path.
// A split tunnel is not a refusal: its routes are more specific than the
// daemon's splits, so the two coexist by construction.
func (r *netmonReactor) CheckStart(context.Context) *wire.Error {
	if r.detection == nil {
		return nil
	}
	detection, detected := r.detection()
	if !detected || detection.Kind != netmon.VPNFullTunnel {
		return nil
	}
	return wire.Errorf(wire.ErrVpnDetected,
		"A full-tunnel VPN is active on %s and would claim the traffic interception relays. Turn the VPN off, or switch it to split-tunnel mode.",
		detection.Interface)
}

// failOpen tears interception down and says why. The engine is the right
// teardown — it restores the machine and records the fail-open — and the
// backend alone is the fallback for builds that carry no engine.
func (r *netmonReactor) failOpen(ctx context.Context, reason string, err error) {
	message := reason
	if err != nil {
		message += ": " + err.Error()
	}
	r.logger.Warn("netmon: failing open", "reason", message)
	r.emit(ipc.Event{
		Type:    ipc.EventDiagnostic,
		Level:   ipc.LevelWarning,
		Message: message + " Interception is being turned off to restore the network.",
	})
	if r.engine != nil {
		if eng := r.engine(); eng != nil {
			if _, wireErr := eng.Stop(ctx); wireErr != nil {
				r.logger.Error("netmon: the fail-open teardown failed", "error", wireErr.Message)
			}
			return
		}
	}
	if r.backend != nil {
		if stopErr := r.backend.Stop(ctx); stopErr != nil {
			r.logger.Error("netmon: the fail-open teardown failed", "error", stopErr)
		}
	}
}

// emitRoutesChanged publishes a routes-changed event with the engine's fresh
// status, which is how the control plane's route view stays current.
func (r *netmonReactor) emitRoutesChanged() {
	if r.engine == nil {
		return
	}
	eng := r.engine()
	if eng == nil {
		return
	}
	status := eng.Status()
	r.emit(ipc.Event{Type: ipc.EventRoutesChanged, Status: &status})
}

func (r *netmonReactor) emit(event ipc.Event) {
	if r.sink != nil {
		r.sink.Emit(event)
	}
}

// joinPrefixes words a detection's claimed prefixes.
func joinPrefixes(prefixes []string) string {
	if len(prefixes) == 0 {
		return "no routes"
	}
	out := prefixes[0]
	for _, prefix := range prefixes[1:] {
		out += " and " + prefix
	}
	return out
}
