package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"

	"roar.app/prowl/internal/backend"
	"roar.app/prowl/internal/capture"
	"roar.app/prowl/internal/certs"
	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/engine"
	"roar.app/prowl/internal/httpstack"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netmon"
	"roar.app/prowl/internal/procattr"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/rules"
	"roar.app/prowl/internal/send"
	"roar.app/prowl/internal/tun"
)

// stringSliceFlag collects one repeatable identity into a []string. The
// installer's peer list and the signature policy's allowed signers are both
// repeatable flags, and this keeps them parsing the same way.
type stringSliceFlag struct {
	values *[]string
}

func (f *stringSliceFlag) String() string {
	if f == nil || f.values == nil {
		return ""
	}
	return strings.Join(*f.values, ",")
}

func (f *stringSliceFlag) Set(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return errors.New("an empty identity allows nothing")
	}
	*f.values = append(*f.values, trimmed)
	return nil
}

// runConfig is everything `run` resolved from flags and the host.
type runConfig struct {
	StateDir     string
	Endpoint     string
	TokenPath    string
	CaptureDir   string
	PeerUIDs     []uint32
	PeerGIDs     []uint32
	PeerAccounts []string
	// PeerSignature is the control channel's executable-signature policy: the
	// daemon verifies that the process connecting to it is signed by the same
	// identity. It is empty in a development build, where nothing is signed.
	PeerSignature control.SignaturePolicy
	LogLevel      string
	LogFormat     string
	// JournalPath is where the installed route set is recorded so a crash can be
	// recovered by `doctor --fix`.
	JournalPath string
	// LifelineStdin ties the daemon's life to its standard input: when the
	// pipe closes — the parent exited, cleanly or not — the daemon stops as if
	// told to. The app sets it for the per-account engine it starts itself, so
	// that engine can never outlive the app that owns it. A service manager
	// never sets it: an installed helper's life is the service's.
	LifelineStdin bool
}

// endpoint is the control endpoint this configuration describes.
func (c runConfig) endpoint() control.Endpoint {
	return control.Endpoint{
		Path: c.Endpoint,
		Peers: control.PeerPolicy{
			AllowedUIDs:     append([]uint32(nil), c.PeerUIDs...),
			AllowedGIDs:     append([]uint32(nil), c.PeerGIDs...),
			AllowedAccounts: append([]string(nil), c.PeerAccounts...),
			Signature:       c.PeerSignature,
		},
	}
}

// install builds the install value the socket's ownership is derived from.
func (c runConfig) install() Install {
	return Install{
		StateDir:     c.StateDir,
		CaptureDir:   c.CaptureDir,
		Endpoint:     c.Endpoint,
		TokenPath:    c.TokenPath,
		PeerUIDs:     c.PeerUIDs,
		PeerGroups:   c.PeerGIDs,
		PeerAccounts: c.PeerAccounts,
	}
}

// runFlagSet builds `run`'s flag set. It is separate from runServe so the
// installer's generated command line can be parsed and checked against the
// flags the daemon really has, rather than against a copy of them.
func runFlagSet(config *runConfig, peerUIDs *uint32List, peerGIDs *uint32List, peerAccounts *stringList) *flag.FlagSet {
	set := flag.NewFlagSet(cmdRun, flag.ContinueOnError)
	set.StringVar(&config.StateDir, "state-dir", "", "the state directory holding the token and captures (default: the platform's)")
	set.StringVar(&config.Endpoint, "endpoint", "", "the control endpoint (default: the platform's)")
	set.StringVar(&config.TokenPath, "token-file", "", "the install token (default: <state-dir>/token)")
	set.StringVar(&config.CaptureDir, "capture-dir", "", "where captures are written (default: <state-dir>/captures)")
	set.Var(peerUIDs, "peer-uid", "a Unix uid the endpoint admits (repeatable)")
	set.Var(peerGIDs, "peer-gid", "a Unix gid the endpoint admits (repeatable)")
	set.Var(peerAccounts, "peer-account", "a Windows account the endpoint admits (repeatable)")
	set.BoolVar(&config.PeerSignature.Require, "require-peer-signature", false, "refuse a control connection whose executable is not signed by an allowed identity")
	set.Var(&stringSliceFlag{values: &config.PeerSignature.Thumbprints}, "peer-signer-thumbprint", "an allowed Windows signer certificate thumbprint (repeatable)")
	set.Var(&stringSliceFlag{values: &config.PeerSignature.TeamIDs}, "peer-signer-team-id", "an allowed macOS signing team identifier (repeatable)")
	set.StringVar(&config.LogLevel, "log-level", "info", "debug, info, warn or error")
	set.StringVar(&config.LogFormat, "log-format", "text", "text or json")
	set.BoolVar(&config.LifelineStdin, "lifeline-stdin", false, "stop when standard input closes (the per-account engine the app starts and owns)")
	return set
}

// runServe parses run's flags and serves until the process is told to stop.
func runServe(args []string, stdout, stderr io.Writer) int {
	var config runConfig
	var peerUIDs, peerGIDs uint32List
	var peerAccounts stringList
	set := runFlagSet(&config, &peerUIDs, &peerGIDs, &peerAccounts)
	if err := parseFlags(set, args, stderr); err != nil {
		if errors.Is(err, errHelp) {
			return exitOK
		}
		return exitUsage
	}
	config.PeerUIDs = peerUIDs
	config.PeerGIDs = peerGIDs
	config.PeerAccounts = peerAccounts
	if config.StateDir == "" {
		config.StateDir = defaultStateDir()
	}
	if config.Endpoint == "" {
		config.Endpoint = control.DefaultEndpoint()
	}
	if config.TokenPath == "" {
		config.TokenPath = control.TokenPath(config.StateDir)
	}
	if config.CaptureDir == "" {
		config.CaptureDir = filepath.Join(config.StateDir, "captures")
	}
	if config.JournalPath == "" {
		config.JournalPath = filepath.Join(config.StateDir, journalName)
	}
	if err := config.validate(); err != nil {
		fmt.Fprintf(stderr, "roar-prowl run: %v\n", err)
		return exitUsage
	}
	logger, err := newLogger(stderr, config.LogLevel, config.LogFormat)
	if err != nil {
		fmt.Fprintf(stderr, "roar-prowl run: %v\n", err)
		return exitUsage
	}

	// A service manager owns the lifecycle when there is one: it delivers the
	// stop request and expects the process to report its state back. A daemon
	// tied to its parent's pipe was started by the app, not by a service
	// manager, so it is never handed to one.
	if !config.LifelineStdin {
		if handled, code := runAsService(config, logger); handled {
			return code
		}
	}
	return serveInForeground(config, logger)
}

// validate refuses a configuration the daemon cannot serve from.
func (c runConfig) validate() error {
	if c.Endpoint == "" {
		return errors.New("the control endpoint is empty")
	}
	if runtime.GOOS != "windows" && !filepath.IsAbs(c.Endpoint) {
		return fmt.Errorf("the control endpoint %q is not an absolute path", c.Endpoint)
	}
	if len(c.PeerUIDs) == 0 && len(c.PeerGIDs) == 0 && len(c.PeerAccounts) == 0 {
		return errors.New("no account is allowed to use the control channel: pass --peer-uid, --peer-gid or --peer-account (install writes these into the service)")
	}
	// A required signature policy with no allowed identity would admit nothing,
	// which is a configuration mistake rather than a secure default: refuse it so
	// an operator sees the missing flag instead of a daemon nothing can reach.
	if c.PeerSignature.Require && len(c.PeerSignature.Thumbprints) == 0 && len(c.PeerSignature.TeamIDs) == 0 {
		return errors.New("--require-peer-signature needs at least one allowed identity: pass --peer-signer-thumbprint (Windows) or --peer-signer-team-id (macOS)")
	}
	if err := os.MkdirAll(c.StateDir, 0o750); err != nil {
		return fmt.Errorf("creating %s: %w", c.StateDir, err)
	}
	return nil
}

// serveInForeground runs the daemon on the console and stops on SIGINT/SIGTERM.
func serveInForeground(config runConfig, logger *slog.Logger) int {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := notifySignals(cancel, logger)
	defer stop()
	if config.LifelineStdin {
		go watchLifeline(os.Stdin, cancel, logger)
	}

	if err := serve(ctx, config, logger, nil); err != nil {
		logger.Error("prowl: stopped", "error", err)
		return exitFailure
	}
	return exitOK
}

// watchLifeline reads the lifeline until it ends and then stops the daemon.
// Nothing is expected on it: end of file is the parent closing it or exiting,
// and a read error is a pipe the parent can no longer hold, which means the
// same thing. Either way the daemon's own stop path runs — interception torn
// down, routes restored — exactly as for a signal.
func watchLifeline(lifeline io.Reader, cancel context.CancelFunc, logger *slog.Logger) {
	_, err := io.Copy(io.Discard, lifeline)
	if err != nil {
		logger.Info("prowl: stopping, the parent's lifeline failed", "error", err)
	} else {
		logger.Info("prowl: stopping, the parent closed its lifeline")
	}
	cancel()
}

// serve runs the control channel and the engine until ctx is cancelled, with
// the build this binary can do. The event sink exists before the build, so the
// backend's flow events and the engine's state events share one destination.
func serve(ctx context.Context, config runConfig, logger *slog.Logger, ready func()) error {
	sink := &eventSink{}
	return serveWithBuild(ctx, config, logger, ready, sink, thisBuild(sink, config.JournalPath, config.CaptureDir))
}

// serveWithBuild runs the daemon over an explicit build. The seam exists so
// the tests can drive the same code the service runs with a build whose
// backend is absent, rather than opening real privileged devices on a test
// machine.
func serveWithBuild(ctx context.Context, config runConfig, logger *slog.Logger, ready func(), sink *eventSink, build daemonBuild) error {
	token, err := control.LoadToken(config.TokenPath)
	if err != nil {
		return fmt.Errorf("%w\nThe daemon is installed but its token cannot be read, so it refuses to accept connections rather than accept everyone. Re-run `roar-prowl install` to rewrite it.", err)
	}
	tokens := control.NewTokenSet(token)

	// One daemon per endpoint. The probe below is the early, friendly refusal: it
	// catches an already-running daemon before the engine is constructed. It is not
	// what makes a second daemon impossible — control.Listen holds the endpoint's
	// exclusive claim (a file lock on Unix, the first pipe instance on Windows) and
	// refuses with ErrInstanceHeld, which is what closes the race between this
	// probe and the bind.
	if live, probeErr := endpointIsLive(ctx, config.Endpoint); probeErr != nil {
		return probeErr
	} else if live {
		return fmt.Errorf("another %s is already serving %s", serviceName, config.Endpoint)
	}

	available := build
	// The capture recorder reads the flow events out of the shared sink, so
	// its flows sidecar records what the capture saw. A build without a
	// recorder leaves the sink's observer unset, and Emit costs a load.
	if recorder, ok := available.components.Captures.(interface{ Observe(ipc.Event) }); ok {
		observe := recorder.Observe
		sink.observe.Store(&observe)
	}
	if recorder, ok := available.components.Captures.(interface{ CurrentCapture() string }); ok {
		current := recorder.CurrentCapture
		sink.capture.Store(&current)
	}
	liveness := control.NewLiveness(control.DefaultHeartbeatLost, control.DefaultDegradedGrace)
	hostname, _ := os.Hostname()
	executable, _ := os.Executable()
	engineConfig := engine.Config{
		Version:      version,
		Platform:     ipc.ThisPlatform(),
		Arch:         runtime.GOARCH,
		Host:         hostname,
		Executable:   executable,
		Elevated:     isElevated(),
		User:         currentAccount(),
		Capabilities: available.capabilities,
		StartedAt:    startTime,
		Logger:       logger,
		CaptureDir:   config.CaptureDir,
		JournalPath:  config.JournalPath,
	}

	// The network monitor watches the machine for the changes interception
	// must follow. It exists in every build — a build without a backend still
	// classifies and reports, and its reactions are no-ops — and its reactor
	// reaches the engine only through a closure, because the engine does not
	// exist until just below and the engine's component list needs the
	// reactor's start-time veto first.
	var eng *engine.Engine
	reactor := &netmonReactor{backend: available.backend, sink: sink, logger: logger}
	reactor.engine = func() *engine.Engine { return eng }
	monitor := netmon.New(netmon.Config{
		System: routes.NewSystem(),
		Tunnel: func() string {
			if available.backend != nil {
				return available.backend.TunnelName()
			}
			return ""
		},
		OwnTunnel: func(name string) bool {
			return available.backend != nil && available.backend.OwnTunnel(name)
		},
		Reactor: reactor,
		Logger:  logger,
	})
	reactor.detection = monitor.Detection
	available.components.Netmon = reactor
	eng = engine.New(engineConfig, available.components, liveness, sink)
	server, err := control.NewServer(tokens, eng.Methods(tokens), logger)
	if err != nil {
		return err
	}
	// The engine watches the channel; the server records heartbeats. They must
	// see one monitor or the watchdog would never notice a silent app.
	server.SetLiveness(liveness)
	if lost := sink.attach(server); lost != 0 {
		logger.Error("prowl: events were emitted before the control channel existed", "dropped", lost)
	}

	listener, err := control.Listen(config.endpoint())
	if err != nil {
		if errors.Is(err, control.ErrInstanceHeld) {
			return fmt.Errorf("another %s is already serving %s", serviceName, config.Endpoint)
		}
		return err
	}
	defer listener.Close()
	if err := claimSocket(config); err != nil {
		return err
	}
	logger.Info("prowl: control channel open",
		"endpoint", listener.Addr(), "version", version,
		"elevated", engineConfig.Elevated, "capabilities", len(available.capabilities))

	runCtx, stopEngine := context.WithCancel(ctx)
	defer stopEngine()
	go eng.Run(runCtx)
	go monitor.Run(runCtx)

	if ready != nil {
		ready()
	}
	serveErr := server.Serve(ctx, listener)

	// Restore the machine before exiting. The context that stopped Serve is
	// already cancelled, so the teardown gets one of its own: a shutdown is
	// exactly when a half-removed route set must not be left behind.
	stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownBudget)
	defer cancel()
	if _, stopErr := eng.Stop(stopCtx); stopErr != nil {
		logger.Error("prowl: restoring the network during shutdown", "error", stopErr.Message)
		if serveErr == nil {
			return fmt.Errorf("restoring the network during shutdown: %s", stopErr.Message)
		}
	}
	logger.Info("prowl: stopped")
	return serveErr
}

// endpointIsLive reports whether something is answering on the endpoint. It
// distinguishes "nothing is listening" — the state a fresh start expects — from
// a failure to ask, which a caller must not mistake for an empty endpoint.
func endpointIsLive(ctx context.Context, endpoint string) (bool, error) {
	client, err := control.Dial(ctx, endpoint)
	if err != nil {
		if errors.Is(err, control.ErrNoListener) {
			return false, nil
		}
		return false, fmt.Errorf("checking whether %s is already served: %w", endpoint, err)
	}
	client.Close()
	return true, nil
}

// claimSocket hands a Unix control socket to root and the install group, which
// is what lets the app connect without being root. A foreground run by the
// invoking account owns its own socket already and has no privilege to change
// it, so there is nothing to do and nothing to report.
func claimSocket(config runConfig) error {
	if !isElevated() {
		return nil
	}
	return chownSocket(config.Endpoint, config.install())
}

// daemonBuild is what this binary can actually do: the interception backend
// and the capability list the handshake reports, derived from the same
// decision so the handshake never promises something the method table cannot
// answer.
type daemonBuild struct {
	components   engine.Components
	capabilities []string
	// backend is the concrete data plane, for the network monitor's reactor.
	// Nil in the test builds that carry no backend.
	backend *backend.Backend
}

// thisBuild is the single place that decides the daemon's reach. Adding a
// subsystem means adding it here and in the capability list together.
//
// The backend wires the tunnel, the route manager, the protocol stack and the
// flow layer together; its construction is cheap and side-effect free — the
// privileged work happens in Start, which the engine drives on system.start.
// Its flow events go out through the same sink the engine's state events use.
// The process-attribution resolver rides with the backend: its snapshots are
// warm exactly while interception is on. The network monitor is constructed
// where the engine is, because it needs the engine for its fail-open
// teardown; the capabilities here say this build watches and attributes.
//
// The capture recorder taps the backend's tunnel and answers the engine's
// capture methods; a tunnel capture can exist only while the backend has a
// tunnel, which is what its Tunnel lookup reports.
func thisBuild(sink *eventSink, journalPath, captureDir string) daemonBuild {
	processes := procattr.New(procattr.Config{Signer: control.SignerName})
	// The protocol stack's shared state outlives an interception run: the
	// engine's method table reaches the rules, the breakpoints and the bodies
	// between runs, and a leaf cached in one run still serves the next.
	ruleEngine := rules.New()
	bodies := httpstack.NewBodyStore(0, 0, nil)
	leaves := certs.New(certs.IssuerFunc(sink.leaf), certs.Config{})
	breakpoints := httpstack.NewBreakpoints(sink, sink.hasControlPlane, 0)
	var backendInstance *backend.Backend
	recorder := capture.New(capture.Config{
		Emitter:     sink,
		Dir:         captureDir,
		Application: "roar-prowl " + version,
		Tunnel:      func() string { return backendInstance.TunnelName() },
		Device:      capture.OpenDevice,
	})
	backendInstance = backend.New(backend.Config{
		Tunnel:      tun.Config{},
		Emitter:     sink,
		Processes:   processes,
		Packets:     recorder,
		JournalPath: journalPath,
		HTTP: backend.HTTPConfig{
			Rules:       ruleEngine,
			Certs:       leaves,
			Breakpoints: breakpoints,
			Bodies:      bodies,
		},
	})
	// network_send executes here, under the same rules and through the same
	// upstream path as intercepted traffic: the data plane's bypass-bound
	// dialer while interception runs, a direct one while it is off.
	sender := send.New(send.Config{
		Rules:    ruleEngine,
		Bodies:   bodies,
		Dial:     backendInstance.SendDial,
		OwnPorts: backendInstance.OwnPorts,
	})
	return daemonBuild{
		components: engine.Components{
			Backend:     backendInstance,
			QUICTrust:   backendInstance,
			TLSTrust:    backendInstance,
			Processes:   processes,
			Rules:       ruleEngine,
			Breakpoints: breakpoints,
			Bodies:      bodies,
			Captures:    recorder,
			Sender:      sender,
		},
		capabilities: []string{
			ipc.CapTun,
			ipc.CapRoutes,
			ipc.CapNetstack,
			ipc.CapUDP,
			ipc.CapProcesses,
			ipc.CapNetmon,
			ipc.CapTLS,
			ipc.CapHTTP1,
			ipc.CapHTTP2,
			ipc.CapHTTP3,
			ipc.CapDNS,
			ipc.CapProxy,
			ipc.CapCapture,
			ipc.CapDevice,
			ipc.CapSend,
		},
		backend: backendInstance,
	}
}

// eventSink forwards engine events to the control server once it exists. The
// engine must be constructed before the server (the server's method table is
// the engine's) and the server must exist before anything can be published, so
// the emitter is an indirection rather than a constructor argument. A build
// whose capture recorder wants the flow events for its own sidecar observes
// them here, so every flow event — the backend's relays and the protocol
// stack's exchanges alike — reaches the running capture exactly once.
type eventSink struct {
	server atomic.Pointer[control.Server]
	// early counts events published before the server existed. Nothing should
	// emit during construction, so a non-zero count is a defect the daemon
	// reports rather than a loss it hides.
	early atomic.Int64
	// observe is the capture recorder's Observe, set by serveWithBuild once
	// the build exists. Nil until then, and nil in builds without a recorder.
	observe atomic.Pointer[func(ipc.Event)]
	// capture names the capture file being written, set alongside observe.
	capture atomic.Pointer[func() string]
}

// Emit publishes an event, or counts it if the channel is not open yet. A
// flow that starts while a capture runs is stamped with that capture's file,
// on a copy, so the emitter's own record is never written to here.
func (s *eventSink) Emit(event ipc.Event) {
	if event.Type == ipc.EventFlowStarted && event.Flow != nil {
		if current := s.capture.Load(); current != nil {
			if id := (*current)(); id != "" {
				stamped := *event.Flow
				stamped.CaptureID = id
				event.Flow = &stamped
			}
		}
	}
	if observe := s.observe.Load(); observe != nil {
		(*observe)(event)
	}
	if server := s.server.Load(); server != nil {
		server.Emit(event)
		return
	}
	s.early.Add(1)
}

// leaf asks the control plane for a certificate over the authenticated
// channel. The authority's private key never leaves the control plane; with no
// control plane connected there is no leaf, and the flow is relayed blind.
func (s *eventSink) leaf(ctx context.Context, request ipc.LeafRequest) (ipc.LeafResult, error) {
	server := s.server.Load()
	if server == nil {
		return ipc.LeafResult{}, control.ErrNoControlPlane
	}
	var result ipc.LeafResult
	if err := server.Call(ctx, control.MethodLeaf, request, &result); err != nil {
		return ipc.LeafResult{}, err
	}
	return result, nil
}

// hasControlPlane reports whether an authenticated control plane is connected
// to answer a breakpoint.
func (s *eventSink) hasControlPlane() bool {
	server := s.server.Load()
	return server != nil && server.HasControlPlane()
}

// attach makes the server the event destination and reports how many events
// arrived before it could.
func (s *eventSink) attach(server *control.Server) int64 {
	s.server.Store(server)
	return s.early.Load()
}

// eventSink is the engine's emitter.
var _ engine.Emitter = (*eventSink)(nil)
