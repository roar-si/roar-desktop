// Package engine owns the prowl daemon's lifecycle: what state it is in, what
// it started, what it must undo, and what to do when the control plane that
// asked for a privileged interception stops answering.
//
// The engine deliberately owns no networking itself. It drives a Backend, which
// is the component that opens the TUN, installs routes and runs the protocol
// stack, and it reports what that backend says. That split is what makes the
// fail-open guarantee testable: the engine can be given a backend that fails at
// any step and must still return to a clean idle state.
package engine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/wire"
)

// defaultWatchdogInterval is how often the control channel is re-checked. It is
// a quarter of the loss threshold, so a lost channel is always observed as lost
// before it expires and the degraded grace period is never skipped.
const defaultWatchdogInterval = 500 * time.Millisecond

// Emitter pushes events to the control plane.
type Emitter interface {
	Emit(event ipc.Event)
}

// Backend is the component that performs privileged interception. Start either
// completes or leaves the machine exactly as it found it; the engine never
// assumes a partial start can be stopped.
type Backend interface {
	// Start opens the TUN, installs routes and begins relaying. On failure it
	// has already restored everything it changed.
	Start(ctx context.Context, params ipc.StartParams) (BackendStatus, error)
	// Stop reverses Start. It is idempotent so a fail-open teardown can run
	// after a partial start.
	Stop(ctx context.Context) error
	// Snapshot reports the backend's current state without changing it.
	Snapshot() BackendStatus
	// SetDegraded tells the backend the control plane is silent, so it may only
	// keep flows whose certificates it already holds.
	SetDegraded(degraded bool)
}

// BackendStatus is what the backend has in place right now.
type BackendStatus struct {
	Interface       string
	Addresses       []string
	Routes          []ipc.Route
	BypassInterface string
	Resolvers       []string
	Bytes           ipc.ByteCounts
	Drops           ipc.DropCounts
	Flows           int64
	// Proxy is where the explicit proxy listener accepts, when it runs.
	Proxy *ipc.ProxyParams
}

// TrustManager installs the authority into the system store. Absent on a build
// that cannot do it, in which case the capability and the method are not
// offered at all rather than failing at use.
type TrustManager interface {
	Install(ctx context.Context, certificate string) (ipc.TrustResult, error)
	Uninstall(ctx context.Context, certificate string) (ipc.TrustResult, error)
}

// RuleSink accepts a compiled rule snapshot.
// QUICTruster replaces the set of clients whose QUIC the data plane may
// terminate (managed Chrome, the app's own browser).
type QUICTruster interface {
	SetQUICTrust(entries []ipc.TrustedProcess) int
}

// TLSTruster replaces the process trees whose TLS the running stack may
// terminate in the "trusted" decrypt scope.
type TLSTruster interface {
	SetTLSTrust(entries []ipc.TrustedProcess) int
}

type RuleSink interface {
	Update(ctx context.Context, params ipc.RulesUpdateParams) (ipc.RulesUpdateResult, error)
}

// BreakpointSink releases held exchanges.
type BreakpointSink interface {
	Resume(ctx context.Context, params ipc.BreakpointResumeParams) (ipc.BreakpointsResult, error)
	Clear(ctx context.Context) (ipc.BreakpointsResult, error)
}

// CaptureSink starts, stops and lists packet captures.
type CaptureSink interface {
	Start(ctx context.Context, params ipc.CaptureStartParams) (ipc.CapturesResult, error)
	Stop(ctx context.Context) (ipc.CapturesResult, error)
	List(ctx context.Context) (ipc.CapturesResult, error)
}

// CaptureReader reads a capture's packets and raw bytes, and deletes a finished
// file. It is separate from CaptureSink so a build or a test fake that only
// starts and lists captures does not have to pretend to read them.
type CaptureReader interface {
	Read(ctx context.Context, params ipc.CaptureReadParams) (ipc.CaptureReadResult, error)
	Query(ctx context.Context, params ipc.PacketsQueryParams) (ipc.PacketsQueryResult, error)
	Export(ctx context.Context, params ipc.CaptureExportParams) (ipc.CaptureExportResult, error)
	Remove(ctx context.Context, params ipc.CaptureRemoveParams) (ipc.CaptureRemoveResult, error)
}

// BodyReader serves the bodies of finished flows, which wait in the daemon
// until the control plane reads them in chunks.
type BodyReader interface {
	Read(flowID, part string, offset, length int) ([]byte, int, error)
}

// Sender executes network_send inside the daemon: it plans a send under the
// person's rules and send policy, mints the one-time token an approved plan
// needs, and executes only plans it holds.
type Sender interface {
	Upload(params ipc.SendUploadParams) (ipc.SendUploadResult, *wire.Error)
	Plan(ctx context.Context, params ipc.SendPlanParams) (ipc.SendPlanResult, *wire.Error)
	Authorize(params ipc.SendAuthorizeParams) (ipc.SendAuthorizeResult, *wire.Error)
	Execute(ctx context.Context, params ipc.SendExecuteParams) (ipc.SendExecuteResult, *wire.Error)
}

// RuleResetter forgets the installed rules between interception runs, so a
// control plane whose rule history restarted is not refused as stale.
type RuleResetter interface {
	Reset()
}

// ProcessLister lists the processes the daemon can attribute traffic to.
type ProcessLister interface {
	List(ctx context.Context) (ipc.ProcessesResult, error)
}

// NetworkWatcher refuses a start the machine's current network state cannot
// serve. The network monitor implements it: a full-tunnel VPN present at
// start is a conflict the daemon reports as E_VPN_DETECTED rather than one it
// silently overrides. Absent, starts are never refused for network reasons.
type NetworkWatcher interface {
	CheckStart(ctx context.Context) *wire.Error
}

// Components are the subsystems a given build actually has. A nil component is
// not a stub: its methods are absent from the table and its capability is
// absent from the handshake, so the UI reports a boundary rather than a broken
// feature.
type Components struct {
	Backend Backend
	// QUICTrust receives the client processes whose QUIC may be terminated.
	QUICTrust QUICTruster
	// TLSTrust receives the process trees whose TLS may be terminated in the
	// "trusted" decrypt scope.
	TLSTrust    TLSTruster
	Trust       TrustManager
	Rules       RuleSink
	Breakpoints BreakpointSink
	Captures    CaptureSink
	Processes   ProcessLister
	Netmon      NetworkWatcher
	Bodies      BodyReader
	// Sender executes sends; nil means this build leaves them to the control
	// plane and does not offer the send methods.
	Sender Sender
}

// Config is what the engine needs to describe itself.
type Config struct {
	Version      string
	Platform     string
	Arch         string
	Host         string
	Executable   string
	Elevated     bool
	User         string
	Capabilities []string
	StartedAt    time.Time
	Logger       *slog.Logger
	// CaptureDir is the directory the installer created for capture files.
	CaptureDir string
	// JournalPath is where the backend records the routes it installs, so
	// `doctor --fix` can remove them after a crash. Empty disables the check,
	// which is what a test that constructs an engine directly gets.
	JournalPath string
	// WatchdogInterval is how often the control channel is re-checked. Zero
	// means 500 ms, which is fine-grained enough that a ten-second loss
	// threshold is always observed as lost before it expires.
	WatchdogInterval time.Duration
}

// Engine is the daemon's state.
type Engine struct {
	config     Config
	components Components
	logger     *slog.Logger

	// opMu serialises Start and Stop so two instructions cannot interleave a
	// teardown with a setup.
	opMu sync.Mutex

	mu        sync.RWMutex
	state     string
	params    ipc.StartParams
	startedAt time.Time
	diag      *diagnostics

	liveness *control.Liveness
	emitter  Emitter
}

// New builds an engine in the idle state.
func New(config Config, components Components, liveness *control.Liveness, emitter Emitter) *Engine {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Engine{
		config:     config,
		components: components,
		logger:     logger,
		state:      ipc.StateIdle,
		diag:       newDiagnostics(64),
		liveness:   liveness,
		emitter:    emitter,
	}
}

// Paragraph states the engine is in.
func (e *Engine) State() string {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.state
}

// setState records a new state and tells the control plane.
func (e *Engine) setState(state string) {
	e.mu.Lock()
	e.state = state
	e.mu.Unlock()
	e.publishStatus()
}

// publishStatus emits a state event carrying the full status, which is how the
// UI keeps a single source of truth for what the daemon is doing.
func (e *Engine) publishStatus() {
	if e.emitter == nil {
		return
	}
	status := e.Status()
	e.emitter.Emit(ipc.Event{Type: ipc.EventState, Status: &status})
}

// Status describes the engine right now.
func (e *Engine) Status() ipc.StatusResult {
	e.mu.RLock()
	state := e.state
	e.mu.RUnlock()

	status := ipc.StatusResult{
		State:       state,
		Addresses:   []string{},
		Routes:      []ipc.Route{},
		Resolvers:   []string{},
		Diagnostics: e.diag.list(),
	}
	if e.components.Backend != nil {
		backend := e.components.Backend.Snapshot()
		if backend.Interface != "" {
			name := backend.Interface
			status.Interface = &name
		}
		if backend.Addresses != nil {
			status.Addresses = backend.Addresses
		}
		if backend.Routes != nil {
			status.Routes = backend.Routes
		}
		if backend.BypassInterface != "" {
			name := backend.BypassInterface
			status.BypassInterface = &name
		}
		if backend.Resolvers != nil {
			status.Resolvers = backend.Resolvers
		}
		status.Bytes = backend.Bytes
		status.Drops = backend.Drops
		status.Flows = backend.Flows
		status.Proxy = backend.Proxy
	}
	if e.liveness != nil {
		if last, ok := e.liveness.Last(); ok {
			millis := last.UnixMilli()
			status.Heartbeat.LastAt = &millis
		}
		phase := e.liveness.Phase()
		status.Heartbeat.Lost = phase == control.PhaseLost || phase == control.PhaseExpired
	}
	return status
}

// Start turns interception on. Every failure path restores what it changed,
// so the engine ends either running or idle with a diagnostic — never in a
// half-started state.
func (e *Engine) Start(ctx context.Context, params ipc.StartParams) (ipc.StatusResult, *wire.Error) {
	e.opMu.Lock()
	defer e.opMu.Unlock()

	switch e.State() {
	case ipc.StateRunning, ipc.StateDegraded, ipc.StateStarting:
		return e.Status(), wire.Errorf(wire.ErrAlreadyRunning, "Interception is already on.")
	case ipc.StateStopping:
		return e.Status(), wire.Errorf(wire.ErrUnavailable, "Interception is still stopping. Try again in a moment.")
	}
	if e.components.Backend == nil {
		return e.Status(), wire.Errorf(wire.ErrUnavailable, "This build has no interception backend.")
	}
	if !params.Transparent && !e.hasProxy() {
		return e.Status(), wire.Errorf(wire.ErrUnavailable, "This build can only intercept through the tunnel, and transparent mode was not requested.")
	}
	if params.Transparent && !e.hasCapability(ipc.CapTun) {
		return e.Status(), wire.Errorf(wire.ErrTun, "This build cannot open a tunnel on this platform.")
	}
	if params.DNS && params.BodyLimit == 0 {
		params.BodyLimit = 2 << 20
	}

	// The network watcher is the machine's own veto: a full-tunnel VPN the
	// monitor has already seen is a conflict reported as E_VPN_DETECTED
	// before any privileged step is taken. The engine stays idle — a refused
	// start is not a failed one — and the diagnostic says why.
	if e.components.Netmon != nil {
		if refusal := e.components.Netmon.CheckStart(ctx); refusal != nil {
			e.diag.set("start", refusal.Message)
			e.logger.Warn("engine: refusing to start interception", "reason", refusal.Message)
			return e.Status(), refusal
		}
	}

	e.diag.clear()
	e.setState(ipc.StateStarting)

	status, err := e.components.Backend.Start(ctx, params)
	if err != nil {
		e.diag.set("start", err.Error())
		e.setState(ipc.StateFailed)
		e.logger.Error("engine: starting interception", "error", err)
		return e.Status(), wireErrorFor(err)
	}
	_ = status

	e.mu.Lock()
	e.params = params
	e.startedAt = time.Now()
	e.mu.Unlock()
	if params.Capture {
		e.startCapture(ctx, params)
	}
	e.setState(ipc.StateRunning)
	e.logger.Info("engine: interception started", "transparent", params.Transparent, "capture", params.Capture, "quic", params.QUIC, "dns", params.DNS)
	return e.Status(), nil
}

// startCapture begins the live capture a start asked for. Interception is
// already running and stays running whatever happens here: a capture that
// cannot start is a diagnostic the person sees, never a reason to leave the
// network uninspected or to undo a start that succeeded.
func (e *Engine) startCapture(ctx context.Context, params ipc.StartParams) {
	if !params.Transparent {
		e.diag.set("capture", "Live capture records the tunnel's packets, and this start runs the proxy only, so nothing is being captured.")
		return
	}
	if e.components.Captures == nil {
		e.diag.set("capture", "This build cannot write packet captures, so nothing is being captured.")
		return
	}
	dir, refusal := e.captureDir(params.CaptureDir)
	if refusal != nil {
		e.diag.set("capture", "Live capture did not start: "+refusal.Message)
		return
	}
	if _, err := e.components.Captures.Start(ctx, ipc.CaptureStartParams{Dir: dir, Lan: params.CaptureLan, Mode: ipc.CaptureModeTun}); err != nil {
		e.diag.set("capture", "Live capture did not start: "+err.Error())
		e.logger.Warn("engine: starting the live capture", "error", err)
	}
}

// Stop turns interception off and restores the machine. It is idempotent so a
// user action and a fail-open teardown can race without harm.
func (e *Engine) Stop(ctx context.Context) (ipc.StatusResult, *wire.Error) {
	e.opMu.Lock()
	defer e.opMu.Unlock()
	return e.stopLocked(ctx, "")
}

// stopLocked performs the teardown; reason is recorded when the stop was not
// the user's own decision.
func (e *Engine) stopLocked(ctx context.Context, reason string) (ipc.StatusResult, *wire.Error) {
	switch e.State() {
	case ipc.StateIdle:
		return e.Status(), nil
	case ipc.StateFailed:
		// A failed start already restored everything; drop to idle.
		e.setState(ipc.StateIdle)
		return e.Status(), nil
	}
	e.setState(ipc.StateStopping)
	// A tunnel capture ends before the tunnel does, so its last file closes
	// with everything the tunnel carried and claims no time after it. A
	// capture that cannot finish cleanly never holds up restoring the
	// network.
	if e.components.Captures != nil {
		if _, err := e.components.Captures.Stop(ctx); err != nil {
			e.diag.set("capture", "The live capture did not close cleanly: "+err.Error())
			e.logger.Warn("engine: ending the live capture", "error", err)
		}
	}
	if e.components.Backend != nil {
		if err := e.components.Backend.Stop(ctx); err != nil {
			// A teardown failure is the one case worth surfacing loudly: the
			// machine may still have routes pointing at a closed tunnel.
			e.diag.set("stop", err.Error())
			e.setState(ipc.StateFailed)
			e.logger.Error("engine: stopping interception", "error", err)
			return e.Status(), wire.Errorf(wire.ErrTun, "Interception could not be undone cleanly: %s", err)
		}
	}
	e.mu.Lock()
	e.params = ipc.StartParams{}
	e.startedAt = time.Time{}
	e.mu.Unlock()
	// The next run's control plane sends its rules again; the snapshot and
	// its version belong to the run that installed them.
	if resetter, ok := e.components.Rules.(RuleResetter); ok {
		resetter.Reset()
	}
	if reason != "" {
		e.diag.set("fail-open", reason)
	}
	e.setState(ipc.StateIdle)
	e.logger.Info("engine: interception stopped", "reason", reason)
	return e.Status(), nil
}

// Run drives the control-channel watchdog until ctx is done. It is the reason a
// privileged interception cannot outlive the app that asked for it.
func (e *Engine) Run(ctx context.Context) {
	if e.liveness == nil {
		return
	}
	interval := e.config.WatchdogInterval
	if interval <= 0 {
		interval = defaultWatchdogInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	degraded := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			phase := e.liveness.Phase()
			switch phase {
			case control.PhaseLost:
				if !degraded && e.needsControlPlane() {
					degraded = true
					e.diag.set("control", "The app stopped responding. Existing encrypted connections continue; new ones pass through until it returns.")
					if e.components.Backend != nil {
						e.components.Backend.SetDegraded(true)
					}
					if e.State() == ipc.StateRunning {
						e.setState(ipc.StateDegraded)
					}
				}
			case control.PhaseExpired:
				if e.needsControlPlane() {
					e.logger.Warn("engine: failing open because the control channel expired")
					_, _ = e.stopLocked(ctx, "The app stopped responding, so interception was turned off to restore the network.")
				}
				// A never-contacted control plane leaves an idle daemon idle.
				degraded = false
			case control.PhaseLive, control.PhaseNever:
				if degraded {
					degraded = false
					e.diag.clearKey("control")
					if e.components.Backend != nil {
						e.components.Backend.SetDegraded(false)
					}
					if e.State() == ipc.StateDegraded {
						e.setState(ipc.StateRunning)
					}
				}
			}
		}
	}
}

// needsControlPlane reports whether the current mode depends on the control
// plane being reachable. Proxy mode does not terminate TLS, so it can outlive it.
func (e *Engine) needsControlPlane() bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.state == ipc.StateRunning || e.state == ipc.StateDegraded
}

// Doctor reports what the daemon can and cannot do, with a fix for each gap.
func (e *Engine) Doctor(ctx context.Context) (ipc.DoctorResult, *wire.Error) {
	_ = ctx
	checks := make([]ipc.DoctorCheck, 0, 8)
	add := func(id, status, message, fix string) {
		checks = append(checks, ipc.DoctorCheck{ID: id, Status: status, Message: message, Fix: fix})
	}
	if e.components.Backend == nil {
		add("backend", ipc.CheckFailed, "This build has no interception backend.", "Install the release build of prowl.")
	} else {
		add("backend", ipc.CheckOK, "The interception backend is present.", "")
	}
	if !e.config.Elevated {
		add("privilege", ipc.CheckFailed, "The daemon is running without the privileges interception needs.", "Start the RoarProwl service, which the installer creates.")
	} else {
		add("privilege", ipc.CheckOK, "The daemon runs with the privileges interception needs.", "")
	}
	if e.components.Trust == nil {
		add("trust", ipc.CheckWarning, "This build cannot add the authority to the system trust store.", "Update Roar; managed browsers still trust Roar's leaves through their own pin.")
	} else {
		add("trust", ipc.CheckOK, "The daemon can install the authority into the system trust store.", "")
	}
	if e.components.Processes == nil {
		add("processes", ipc.CheckWarning, "This build cannot attribute flows to processes.", "Update Roar.")
	} else {
		add("processes", ipc.CheckOK, "Flows are attributed to processes.", "")
	}
	if e.components.Netmon == nil {
		add("netmon", ipc.CheckWarning, "This build cannot watch for network changes.", "Update Roar.")
	} else {
		add("netmon", ipc.CheckOK, "The daemon watches for network changes and keeps interception aligned with them.", "")
	}
	add("state", ipc.CheckOK, fmt.Sprintf("The daemon is %s.", e.State()), "")
	// A journal that outlived the run that wrote it is the one piece of state a
	// crash leaves behind. Report it so the app's doctor view names the fix
	// before anyone runs it.
	if e.config.JournalPath != "" {
		_, found, err := routes.LoadJournal(e.config.JournalPath)
		switch {
		case err != nil:
			add("routes", ipc.CheckWarning, fmt.Sprintf("The route journal cannot be read: %v.", err), "Run `roar-prowl doctor --fix` to clear it.")
		case found && e.State() == ipc.StateIdle:
			add("routes", ipc.CheckWarning, "A previous run left its routes behind after a crash.", "Run `roar-prowl doctor --fix` (or doctor with fix from the app) to remove them.")
		default:
			add("routes", ipc.CheckOK, "The routing table holds no leftover state from a crashed run.", "")
		}
	}
	ok := true
	for _, check := range checks {
		if check.Status == ipc.CheckFailed {
			ok = false
		}
	}
	return ipc.DoctorResult{OK: ok, Checks: checks}, nil
}

// Repair removes the route state a crashed run left behind. It is the daemon's
// half of `doctor --fix`: the app can ask for it over the control channel, and
// the CLI can ask for the same repair in a process started for the purpose.
//
// It refuses while interception is running. The journal is live then, and the
// routes it names are the ones the data plane depends on; removing them would be
// a teardown behind the app's back, not a repair.
func (e *Engine) Repair(ctx context.Context) ipc.DoctorCheck {
	if e.config.JournalPath == "" {
		return ipc.DoctorCheck{ID: "routes", Status: ipc.CheckOK, Message: "This build keeps no route journal."}
	}
	switch e.State() {
	case ipc.StateRunning, ipc.StateDegraded, ipc.StateStarting:
		return ipc.DoctorCheck{
			ID:      "routes",
			Status:  ipc.CheckWarning,
			Message: "Interception is running, so its routes are live and were not touched.",
			Fix:     "Stop interception, then run the repair again.",
		}
	}
	report, err := routes.CleanJournal(ctx, routes.NewSystem(), e.config.JournalPath)
	if err != nil {
		return ipc.DoctorCheck{
			ID:      "routes",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The routes a crashed run left behind could not all be removed: %v.", err),
			Fix:     "Run `roar-prowl doctor --fix` as an administrator; the journal is kept so a later run can finish.",
		}
	}
	if !report.Found {
		return ipc.DoctorCheck{ID: "routes", Status: ipc.CheckOK, Message: "The routing table holds no leftover state from a crashed run."}
	}
	return ipc.DoctorCheck{
		ID:      "routes",
		Status:  ipc.CheckOK,
		Message: fmt.Sprintf("Removed %d route(s) and restored %d takeover(s) a crashed run left behind.", report.RemovedRoutes, report.RevertedTakeovers),
	}
}

// hasProxy reports whether proxy mode is available in this build.
func (e *Engine) hasProxy() bool { return e.hasCapability(ipc.CapProxy) }

// hasCapability reports whether the build claims a capability.
func (e *Engine) hasCapability(name string) bool {
	for _, capability := range e.config.Capabilities {
		if capability == name {
			return true
		}
	}
	return false
}

// Health is the engine's own view of whether it can keep running.
type Health struct {
	State    string
	Degraded bool
}

// CheckHealth is used by the CLI's doctor command and by tests.
func (e *Engine) CheckHealth() Health {
	state := e.State()
	return Health{State: state, Degraded: state == ipc.StateDegraded}
}

// wireErrorFor maps a backend failure to the daemon's typed refusal, keeping the
// message the backend produced because it is the one that says what to change.
func wireErrorFor(err error) *wire.Error {
	var refusal *Refusal
	if errors.As(err, &refusal) {
		return wire.Errorf(refusal.Code, "%s", refusal.Message)
	}
	return wire.Errorf(wire.ErrTun, "%s", err.Error())
}

// Refusal is a backend failure that already carries a typed code.
type Refusal struct {
	Code    string
	Message string
}

func (r *Refusal) Error() string { return r.Message }

// Refuse builds a typed backend refusal.
func Refuse(code, format string, args ...any) error {
	return &Refusal{Code: code, Message: fmt.Sprintf(format, args...)}
}
