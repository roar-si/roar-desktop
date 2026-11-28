// Package netmon watches the machine's network for the changes interception
// has to react to: interfaces arriving and leaving, addresses and routes
// changing, the machine sleeping and waking, and a VPN claiming traffic the
// route set also wants.
//
// The platforms report changes through their own kernel mechanisms — netlink
// on Linux, the IP Helper's change notifications on Windows, the routing
// socket on macOS — and this package turns their bursts of raw events into
// the few decisions the data plane actually needs. A burst is coalesced for
// the debounce window (500 ms by default) because a network switch arrives as
// a dozen kernel events, and the machine must not reinstall its route set a
// dozen times. After the window, one classification reads the routing table
// and decides:
//
//   - The machine lost its default route. Interception cannot keep the
//     daemon's own traffic out of its own tunnel without it, so the monitor
//     fails open: the reactor tears everything down and reports why.
//   - The bypass interface moved (Wi-Fi to Ethernet, a DHCP renewal onto a
//     different adapter), or the tunnel's route set was wiped underneath the
//     daemon by an interface flap. The monitor has the reactor reinstall the
//     route set and rebind the upstream sockets.
//   - A VPN appeared. Full-tunnel and split-tunnel VPNs are both reported;
//     a full-tunnel VPN additionally refuses a start (E_VPN_DETECTED) because
//     its own policy rules would claim the traffic the daemon relays.
//
// Sleep is handled immediately, not debounced: the route set comes down
// before the machine suspends and goes back up when it wakes, whether or not
// the machine's topology changed underneath it.
//
// The monitor never acts on its own view alone. Every decision is made from
// a fresh read of the routing table, the same read the route planner uses,
// so a self-inflicted event — the daemon's own installs also show up in the
// kernel's notifications — classifies as "nothing changed" and costs one
// table read.
//
// A note on the macOS watcher: the plan names SystemConfiguration. Reading
// SystemConfiguration needs cgo, and this module's cross-build policy keeps
// cgo out of packages that must build for every target, so the macOS source
// consumes the kernel's routing socket directly — the same events
// SystemConfiguration would wrap — and detects sleep by the wall-clock jump
// the machine's suspension causes. The behaviour for interface, address and
// route changes is the same; the difference is recorded in docs/status.md.
package netmon

import (
	"context"
	"log/slog"
	"net/netip"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/routes"
)

// DefaultDebounce is how long a burst of raw events is coalesced before one
// classification runs. The plan's figure; it is long enough that a network
// switch arrives as one change and short enough that a reinstalled route set
// is never more than a moment behind the machine.
const DefaultDebounce = 500 * time.Millisecond

// tableReadTimeout bounds one classification's routing-table read. The
// platforms' readers answer in milliseconds; the timeout exists so a wedged
// reader cannot park the monitor's pump.
const tableReadTimeout = 5 * time.Second

// reasonLimit is the longest reason the wire contract carries.
const reasonLimit = 200

// Config is what a monitor needs.
type Config struct {
	// Debounce coalesces a burst of raw events into one classification.
	// Zero means DefaultDebounce.
	Debounce time.Duration
	// Source yields the platform's raw events. Nil uses the platform's own.
	Source Source
	// System reads the machine's routing table for classification. Nil means
	// events are coalesced and reported but never classified — nothing the
	// monitor cannot decide without the table is decided.
	System routes.System
	// Tunnel names the interface the data plane currently runs through, or
	// empty when interception is off. Nil means always off: the monitor
	// watches and classifies but never drives a reinstall.
	Tunnel func() string
	// OwnTunnel reports an interface the daemon itself opened — the live
	// tunnel or one closed moments ago — which is never classified as a VPN.
	// Nil excludes only the live tunnel.
	OwnTunnel func(name string) bool
	// Reactor acts on the classified changes. Required.
	Reactor Reactor
	// Logger receives the monitor's own decisions. Nil means the default.
	Logger *slog.Logger
}

// Monitor turns a platform's raw network events into the few decisions the
// data plane needs, and drives a Reactor with them.
type Monitor struct {
	config   Config
	source   Source
	reactor  Reactor
	tunnel   func() string
	logger   *slog.Logger
	debounce time.Duration

	// mu guards the classification state the control plane reads.
	mu        sync.Mutex
	detection Detection
	detected  bool

	// The pump goroutine owns everything below: whether the machine is
	// suspended and the bypass interface the last classification adopted.
	suspended bool
	bypass    string
}

// New builds a monitor. When no source is given the platform's own is opened;
// a platform whose source cannot be opened produces a monitor that logs and
// watches nothing rather than one that cannot be constructed — the daemon
// starts, and the gap is a diagnostic instead of a crash.
func New(config Config) *Monitor {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	debounce := config.Debounce
	if debounce <= 0 {
		debounce = DefaultDebounce
	}
	tunnel := config.Tunnel
	if tunnel == nil {
		tunnel = func() string { return "" }
	}
	m := &Monitor{
		config:   config,
		reactor:  config.Reactor,
		tunnel:   tunnel,
		logger:   logger,
		debounce: debounce,
	}
	if config.Source != nil {
		m.source = config.Source
	} else if source, err := newSource(); err != nil {
		logger.Warn("netmon: the platform's network change source is unavailable; the daemon will not watch for network changes", "error", err)
	} else {
		m.source = source
	}
	return m
}

// Detection reports the last classification's VPN finding, and whether there
// was one. The engine's start path consults it: a full-tunnel VPN present
// when interception is asked to start is refused as E_VPN_DETECTED rather
// than fought silently.
func (m *Monitor) Detection() (Detection, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.detection, m.detected
}

// Close stops the platform source. It is idempotent.
func (m *Monitor) Close() error {
	if m.source == nil {
		return nil
	}
	return m.source.Close()
}

// Run pumps raw events until ctx is done: sleep and wake act at once,
// everything else coalesces for the debounce window and is then classified
// against a fresh read of the routing table. Run closes the source on exit.
func (m *Monitor) Run(ctx context.Context) {
	defer m.Close()
	if m.source == nil {
		return
	}
	events := m.source.Events(ctx)

	var pending []string
	armed := false
	flush := make(chan struct{}, 1)
	var timer *time.Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case event, ok := <-events:
			if !ok {
				return
			}
			switch event.Kind {
			case KindSleep:
				m.suspended = true
				m.reactor.Suspended(ctx)
			case KindWake:
				// The reactor owns the whole wake reaction — reinstate what
				// sleep removed and re-check the topology — so it is not done
				// twice, once by Resumed and once by a classification of the
				// route table the machine just rebuilt.
				if m.suspended {
					m.suspended = false
					m.reactor.Resumed(ctx)
				}
			default:
				pending = appendReason(pending, event)
				if !armed {
					// The window opens with the first event of a burst and
					// closes once; later events join the reason but do not
					// extend the wait, so a churny network cannot postpone
					// a needed reinstall forever.
					armed = true
					timer = time.AfterFunc(m.debounce, func() { flush <- struct{}{} })
				}
			}
		case <-flush:
			armed = false
			reason := joinReasons(pending)
			pending = nil
			m.classify(ctx, reason)
		}
	}
}

// classify reads the machine's routing table and decides what, if anything,
// the reactor must do. It runs on the pump goroutine, so its state needs no
// lock of its own.
func (m *Monitor) classify(ctx context.Context, reason string) {
	if m.config.System == nil || m.reactor == nil {
		return
	}
	readCtx, cancel := context.WithTimeout(ctx, tableReadTimeout)
	defer cancel()
	table, err := m.config.System.Read(readCtx)
	if err != nil {
		// An unreadable table is an unknown machine. Doing nothing is the
		// only honest move: a guess could tear down a working setup, and the
		// next event reads the table again.
		m.logger.Debug("netmon: the routing table could not be read", "error", err)
		return
	}
	tunnel := m.tunnelName()
	table.Tunnel = tunnel

	detection, detected := DetectVPNExcluding(table, tunnel, m.config.OwnTunnel)
	m.mu.Lock()
	previous, hadPrevious := m.detection, m.detected
	m.detection, m.detected = detection, detected
	m.mu.Unlock()
	if detected && (!hadPrevious || previous.Interface != detection.Interface) {
		m.reactor.VPNDetected(ctx, detection)
	}

	if tunnel == "" || m.suspended {
		return
	}
	bypass, ok := BypassInterface(table, tunnel)
	if !ok {
		m.reactor.RouteLost(ctx, clampReason(joinReason(reason, "the machine's default route disappeared")))
		return
	}
	// The first classification after a start adopts the machine's path
	// without acting on it: the backend just built the route set against it.
	changed := m.bypass != "" && bypass != m.bypass
	missing := missingSplits(table, tunnel)
	m.bypass = bypass
	if !changed && len(missing) == 0 {
		return
	}
	why := joinReason(reason, describeReinstall(bypass, missing))
	m.reactor.NetworkChanged(ctx, why)
}

// tunnelName is the running tunnel's interface, or empty.
func (m *Monitor) tunnelName() string {
	if m.tunnel == nil {
		return ""
	}
	return m.tunnel()
}

// missingSplits names the tunnel's route splits a family still needs but the
// table no longer holds. An interface flap can delete the daemon's /1s
// underneath it; without this check the daemon would relay nothing until the
// next real change.
func missingSplits(table routes.Table, tunnel string) []string {
	var missing []string
	for _, family := range []bool{false, true} {
		if !hasMachineDefault(table, tunnel, family) {
			continue
		}
		for _, split := range routes.TunnelSplits[family] {
			if !routePresent(table, tunnel, split) {
				missing = append(missing, split.String())
			}
		}
	}
	return missing
}

// hasMachineDefault reports whether the machine still has a default route of
// the given family that is not the daemon's own.
func hasMachineDefault(table routes.Table, tunnel string, ipv6 bool) bool {
	for _, entry := range table.Defaults {
		if !entry.Destination.IsValid() || entry.Destination.Bits() != 0 {
			continue
		}
		if entry.Destination.Addr().Is6() != ipv6 {
			continue
		}
		if tunnel != "" && entry.Interface == tunnel {
			continue
		}
		return true
	}
	return false
}

// routePresent reports whether the table holds exactly the tunnel's route for
// a split.
func routePresent(table routes.Table, tunnel string, split netip.Prefix) bool {
	for _, entry := range table.Existing {
		if entry.Interface == tunnel && entry.Destination == split {
			return true
		}
	}
	return false
}

// appendReason records an event's words, keeping distinct phrases so a
// coalesced burst still names what happened.
func appendReason(reasons []string, event Event) []string {
	if event.Reason == "" {
		event.Reason = event.Kind.String() + " changed"
	}
	for _, reason := range reasons {
		if reason == event.Reason {
			return reasons
		}
	}
	return append(reasons, event.Reason)
}

// joinReasons renders a burst's reasons as one bounded sentence.
func joinReasons(reasons []string) string {
	if len(reasons) == 0 {
		return ""
	}
	return clampReason(strings.Join(reasons, "; "))
}

func joinReason(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	default:
		return a + "; " + b
	}
}

// describeReinstall names what a reinstall is for.
func describeReinstall(bypass string, missing []string) string {
	parts := make([]string, 0, 2)
	if bypass != "" {
		parts = append(parts, "the machine's path to the internet moved to "+bypass)
	}
	if len(missing) > 0 {
		parts = append(parts, "the tunnel's routes for "+strings.Join(missing, ", ")+" are gone")
	}
	return strings.Join(parts, " and ")
}

// clampReason keeps a reason inside the wire contract's bound.
func clampReason(reason string) string {
	if len(reason) <= reasonLimit {
		return reason
	}
	return reason[:reasonLimit-1] + "…"
}
