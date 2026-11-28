// Package routes installs and restores the route set that steers a device's
// traffic into the tunnel, and refuses to do anything it cannot undo.
//
// The policy lives here and nowhere else: which prefixes go through the tunnel,
// which must stay direct, and how the machine is restored. The operating system
// mechanics are behind System, so the whole decision can be tested without
// touching a real routing table.
//
// Three invariants shape everything below:
//
//   - The machine's own default route is never replaced. The tunnel takes
//     0.0.0.0/1 and 128.0.0.0/1 (and ::/1, 8000::/1), which together cover the
//     whole address space and always beat 0.0.0.0/0 by prefix length, while the
//     original default route stays exactly as it was. Restoring is therefore
//     deleting what was added, never reconstructing what was there.
//
//   - A family with no default route gets no splits. Installing IPv6 splits on
//     a machine that has no IPv6 default route would pull link-local and
//     loopback traffic into a tunnel that cannot carry it, so the family is
//     left entirely alone.
//
//   - Anything whose loss would break the machine below IP is left direct:
//     loopback, link-local, multicast, the limited broadcast address, and the
//     tunnel's own prefixes.
package routes

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"sort"
	"sync"
)

// Entry is one route as the operating system holds it. An invalid or unspecified
// Gateway means the destination is on-link: reachable directly through the
// interface.
type Entry struct {
	Destination netip.Prefix
	Gateway     netip.Addr
	Interface   string
	Metric      int
}

// OnLink reports whether the route reaches its destination without a gateway.
func (e Entry) OnLink() bool {
	return !e.Gateway.IsValid() || e.Gateway.IsUnspecified()
}

// String renders a route the way the diagnostics read it.
func (e Entry) String() string {
	via := "on-link"
	if !e.OnLink() {
		via = e.Gateway.String()
	}
	return fmt.Sprintf("%s via %s dev %s metric %d", e.Destination, via, e.Interface, e.Metric)
}

// Table is the machine's routing state as the planner needs it.
type Table struct {
	// Defaults are the existing default routes, one per family in the usual
	// case.
	Defaults []Entry
	// Existing is every route currently installed. The planner uses it to tell
	// which sensitive prefixes are already handled more specifically than the
	// tunnel's splits.
	Existing []Entry
	// OnLink are the physical interfaces' directly connected prefixes.
	OnLink []OnLinkPrefix
	// Tunnel names the interface the daemon itself created. It is set by the
	// manager from Options.Tunnel rather than by a platform reader, because the
	// routing tables report the interfaces that exist but not which one the
	// daemon owns. The planner uses it to tell the daemon's own leftover routes
	// (which must be ignored) from the machine's.
	Tunnel string
	// Detour is every route in the daemon's own policy-routing table. They are
	// the tunnel's routes, not the machine's, and the planner must not treat a
	// prefix it finds here as the machine's own path.
	Detour []Entry
}

// OnLinkPrefix is one physical interface's directly connected network.
type OnLinkPrefix struct {
	Prefix    netip.Prefix
	Interface string
	Metric    int
}

// System is the platform's routing table. Every method either completes or
// reports why it could not; nothing is best-effort.
type System interface {
	// Read reports the machine's current routing state.
	Read(ctx context.Context) (Table, error)
	// Add installs one route.
	Add(ctx context.Context, entry Entry) error
	// Delete removes one route. Removing a route that is already gone is not an
	// error, because a restore may run after a crash already cleared it.
	Delete(ctx context.Context, entry Entry) error
	// Apply makes a destination route as change.After.
	Apply(ctx context.Context, change Change) error
	// Revert makes the destination route as change.Before again.
	//
	// Apply and Revert are separate operations rather than one symmetric swap
	// because the platforms differ in what "taking over" costs. Windows and
	// Linux can hold the tunnel's route alongside the machine's own and let the
	// metric decide, which is what keeps the daemon's interface-bound upstream
	// socket able to reach the LAN; macOS cannot hold two unscoped routes for one
	// prefix, so it changes the existing route instead. Each side implements the
	// pair that is correct for it rather than being forced into one shape. Before
	// is invalid when the destination had no route of its own to take over.
	Revert(ctx context.Context, change Change) error
}

// Options are the choices the person made that affect routing.
type Options struct {
	// Tunnel is the interface the daemon created. Routes are installed through
	// it, and its own on-link prefix is never routed back into it.
	Tunnel string
	// CaptureLan keeps on-link LAN unicast inside the tunnel, so LAN traffic and
	// LAN DNS resolvers are visible. When false, the LAN stays direct.
	CaptureLan bool
	// Resolvers are DNS servers to steer into the tunnel with host routes,
	// for DNS interception (resolvers.go). Empty steers none.
	Resolvers []netip.Addr
	// Metric is the metric the tunnel routes are installed with. Zero means
	// DefaultTunnelMetric.
	Metric int
	// JournalPath is where the installed route set is recorded so a crashed run
	// can be cleaned up by `doctor --fix`. Empty means no journal is kept, which
	// is what a test wants; the daemon always names one.
	JournalPath string
}

// DefaultTunnelMetric is the metric the tunnel's own routes carry. It is low so
// the tunnel wins inside a prefix, and has no effect on the /1 splits, which win
// by prefix length regardless.
const DefaultTunnelMetric = 1

// Change is one destination whose route the daemon is taking over or giving
// back. Before is the route the machine had for that destination, or the zero
// Entry when it had none; After is the route the daemon wants in its place. Both
// carry the same destination.
type Change struct {
	Before Entry
	After  Entry
}

// destination is the prefix the change applies to.
func (c Change) destination() netip.Prefix { return c.After.Destination }

// RouteSet is exactly what Apply will do: the routes to add, in a deterministic
// order, so a partial failure can be reversed precisely.
type RouteSet struct {
	// Add are the routes that steer traffic into the tunnel. They are installed
	// first and removed last.
	Add []Entry
	// Exceptions are the routes that keep sensitive prefixes out of it. They are
	// installed before Add and removed after it.
	Exceptions []Entry
	// Takeovers are destinations the machine already routes and the tunnel must
	// take over. On a platform that cannot hold both routes, the machine's own
	// route is changed rather than duplicated.
	Takeovers []Change
}

// Reserved are prefixes that must never be routed into the tunnel, because
// sending them there would break something below IP: loopback, link-local
// discovery, multicast, and the reserved class E range that contains the limited
// broadcast address.
var Reserved = []netip.Prefix{
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

// TunnelSplits are the prefixes the tunnel carries, keyed by address family. Two
// halves per family cover the whole address space while each stays more specific
// than the default route, which is what leaves the machine's default route
// untouched.
var TunnelSplits = map[bool][]netip.Prefix{
	false: {netip.MustParsePrefix("0.0.0.0/1"), netip.MustParsePrefix("128.0.0.0/1")},
	true:  {netip.MustParsePrefix("::/1"), netip.MustParsePrefix("8000::/1")},
}

// Plan computes the route set for the given machine state.
func Plan(table Table, options Options) (RouteSet, error) {
	if options.Tunnel == "" {
		return RouteSet{}, errors.New("routes: no tunnel interface was given")
	}
	metric := options.Metric
	if metric <= 0 {
		metric = DefaultTunnelMetric
	}
	defaults := primaryDefaults(table)
	if len(defaults) == 0 {
		return RouteSet{}, errors.New("routes: the machine has no default route, so there is nothing to steer into the tunnel")
	}
	hasFamily := map[bool]bool{}
	for _, entry := range defaults {
		hasFamily[entry.Destination.Addr().Is6()] = true
	}

	plan := RouteSet{}
	// The splits, on-link because the tunnel is a point-to-point link with a
	// single peer.
	for ipv6, splits := range TunnelSplits {
		if !hasFamily[ipv6] {
			continue
		}
		for _, split := range splits {
			plan.Add = append(plan.Add, Entry{Destination: split, Interface: options.Tunnel, Metric: metric})
		}
	}

	// Exceptions keep sensitive prefixes on the physical path. A prefix needs no
	// exception when the machine already routes it at least as specifically as
	// the tunnel's /1 splits and through another interface.
	for _, reserved := range Reserved {
		if coveredDirectly(reserved, table) {
			continue
		}
		if !hasFamily[reserved.Addr().Is6()] {
			continue
		}
		plan.Exceptions = append(plan.Exceptions, viaDefault(reserved, defaults))
	}

	// On-link LAN prefixes are more specific than the /1 splits, so the splits
	// never reach them on their own. Capturing the LAN therefore means taking the
	// prefix over; leaving it direct means doing nothing, because the machine's
	// own on-link route already beats the splits.
	for _, onLink := range table.OnLink {
		prefix := onLink.Prefix.Masked()
		if !prefix.IsValid() || prefix.Addr().IsLoopback() || isReserved(prefix) {
			continue
		}
		if onLink.Interface == options.Tunnel || onLink.Interface == "" {
			continue
		}
		if !options.CaptureLan {
			continue
		}
		after := Entry{Destination: prefix, Interface: options.Tunnel, Metric: metric}
		if existing, ok := existingRoute(prefix, table); ok {
			// The machine already has a route for this prefix. Hand the existing
			// one to the platform so it can take the prefix over the way that
			// works there, and can put exactly that route back afterwards.
			plan.Takeovers = append(plan.Takeovers, Change{Before: existing, After: after})
			continue
		}
		plan.Add = append(plan.Add, after)
	}

	// DNS resolvers get host routes through the tunnel, so DNS interception
	// sees queries the splits cannot reach; an existing host route of the
	// machine's is taken over and put back exactly afterwards.
	for _, resolver := range usableResolvers(options.Resolvers) {
		if !hasFamily[resolver.Is6()] {
			continue
		}
		if isGateway(resolver, table) {
			// The resolver is the machine's own router (a home router or a
			// VM host often is): routing it into the tunnel would take the
			// default route's next hop with it. It stays direct, and its
			// queries are a reported boundary.
			continue
		}
		host := netip.PrefixFrom(resolver, resolver.BitLen())
		after := Entry{Destination: host, Interface: options.Tunnel, Metric: metric}
		if existing, ok := existingRoute(host, table); ok {
			plan.Takeovers = append(plan.Takeovers, Change{Before: existing, After: after})
			continue
		}
		plan.Add = append(plan.Add, after)
	}

	plan.Add = dedupe(plan.Add)
	plan.Exceptions = dedupe(plan.Exceptions)
	sortEntries(plan.Add)
	sortEntries(plan.Exceptions)
	sortChanges(plan.Takeovers)
	return plan, nil
}

// MachineRoute reports whether a route is the machine's own, rather than one
// the daemon installed earlier. The planner uses it to pick the machine's
// defaults and exceptions; internal/netmon uses it for the same reason when
// it classifies the machine after a network change, which is why it is
// exported: one rule, two consumers.
func (t Table) MachineRoute(entry Entry) bool {
	if t.Tunnel != "" && entry.Interface == t.Tunnel {
		return false
	}
	for _, detour := range t.Detour {
		if detour.Destination == entry.Destination && detour.Interface == entry.Interface && detour.Gateway == entry.Gateway {
			return false
		}
	}
	return true
}

// existingRoute finds the route the machine would use for a prefix today, so a
// takeover can restore it exactly. A route through the tunnel itself does not
// count: that is the daemon's own route from an earlier run, not the machine's.
func existingRoute(prefix netip.Prefix, table Table) (Entry, bool) {
	var best Entry
	found := false
	for _, existing := range table.Existing {
		if !existing.Destination.IsValid() || existing.Destination.Masked() != prefix.Masked() {
			continue
		}
		if !table.MachineRoute(existing) {
			continue
		}
		if !found || existing.Metric < best.Metric {
			best = existing
			found = true
		}
	}
	return best, found
}

func sortChanges(changes []Change) {
	sort.SliceStable(changes, func(i, j int) bool {
		a, b := changes[i].After.Destination, changes[j].After.Destination
		if a.Addr().Is6() != b.Addr().Is6() {
			return !a.Addr().Is6()
		}
		if a.Bits() != b.Bits() {
			return a.Bits() < b.Bits()
		}
		return a.Addr().Compare(b.Addr()) < 0
	})
}

// primaryDefaults picks the route the machine would use for each family today:
// the lowest-metric default that does not go through the tunnel itself.
func primaryDefaults(table Table) []Entry {
	best := make(map[bool]Entry, 2)
	for _, entry := range table.Defaults {
		if !entry.Destination.IsValid() || entry.Destination.Bits() != 0 {
			continue
		}
		if !table.MachineRoute(entry) {
			continue
		}
		ipv6 := entry.Destination.Addr().Is6()
		current, exists := best[ipv6]
		if !exists || entry.Metric < current.Metric {
			best[ipv6] = entry
		}
	}
	out := make([]Entry, 0, len(best))
	for _, entry := range best {
		out = append(out, entry)
	}
	sortEntries(out)
	return out
}

// coveredDirectly reports whether an existing route already handles prefix
// through another interface, at least as specifically as the tunnel splits do.
// Splits are /1, so only a route of /1 or longer counts; a default route is not
// enough, because the splits beat it.
func coveredDirectly(prefix netip.Prefix, table Table) bool {
	prefix = prefix.Masked()
	for _, existing := range table.Existing {
		if !existing.Destination.IsValid() || existing.Destination.Bits() < 1 {
			continue
		}
		if !table.MachineRoute(existing) {
			continue
		}
		if existing.Destination.Bits() <= prefix.Bits() && existing.Destination.Contains(prefix.Addr()) {
			return true
		}
	}
	return false
}

// viaDefault builds a direct route for a prefix through the machine's existing
// default route: the same gateway and interface, so the prefix keeps going where
// it went before the tunnel existed.
func viaDefault(prefix netip.Prefix, defaults []Entry) Entry {
	for _, entry := range defaults {
		if entry.Destination.Addr().Is6() == prefix.Addr().Is6() {
			return Entry{
				Destination: prefix.Masked(),
				Gateway:     entry.Gateway,
				Interface:   entry.Interface,
				Metric:      entry.Metric,
			}
		}
	}
	return Entry{Destination: prefix.Masked()}
}

func isReserved(prefix netip.Prefix) bool {
	for _, reserved := range Reserved {
		if reserved.Bits() <= prefix.Bits() && reserved.Contains(prefix.Addr()) {
			return true
		}
	}
	return false
}

// isLanPrefix reports whether an adapter's unicast prefix is a real directly
// connected subnet worth capturing: not a host route, not loopback, and not one
// of the reserved ranges the planner keeps off the tunnel regardless. Every
// platform's on-link reader funnels through this, so the three of them cannot
// disagree about what counts as a LAN.
func isLanPrefix(prefix netip.Prefix) bool {
	if !prefix.IsValid() {
		return false
	}
	// A host route is an address, not a subnet.
	if prefix.Bits() >= prefix.Addr().BitLen() {
		return false
	}
	address := prefix.Addr()
	if address.IsLoopback() || address.IsLinkLocalUnicast() || address.IsLinkLocalMulticast() || address.IsMulticast() || address.IsUnspecified() {
		return false
	}
	// The reserved set is the planner's own definition of what must stay direct;
	// reusing it keeps the two layers from disagreeing about a prefix.
	return !isReserved(prefix)
}

// onLinkFromPrefixes assembles the planner's on-link list from interface names
// and their unicast prefixes. It is shared by the Unix readers, which both start
// from the interface table rather than from the routing table.
func onLinkFromPrefixes(interfaces []interfacePrefix) []OnLinkPrefix {
	var out []OnLinkPrefix
	seen := make(map[string]struct{})
	for _, iface := range interfaces {
		for _, prefix := range iface.Prefixes {
			if !isLanPrefix(prefix) {
				continue
			}
			key := prefix.String() + "|" + iface.Name
			if _, duplicate := seen[key]; duplicate {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, OnLinkPrefix{Prefix: prefix.Masked(), Interface: iface.Name, Metric: iface.Metric})
		}
	}
	return out
}

// interfacePrefix is one interface's unicast prefixes, as the Unix readers see
// them before the planner's filtering.
type interfacePrefix struct {
	Name     string
	Metric   int
	Prefixes []netip.Prefix
}

func dedupe(entries []Entry) []Entry {
	seen := make(map[string]struct{}, len(entries))
	out := entries[:0]
	for _, entry := range entries {
		key := entry.String()
		if _, duplicate := seen[key]; duplicate {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, entry)
	}
	return out
}

func sortEntries(entries []Entry) {
	sort.SliceStable(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if a.Destination.Addr().Is6() != b.Destination.Addr().Is6() {
			return !a.Destination.Addr().Is6()
		}
		if a.Destination.Bits() != b.Destination.Bits() {
			return a.Destination.Bits() < b.Destination.Bits()
		}
		return a.Destination.Addr().Compare(b.Destination.Addr()) < 0
	})
}

// Manager installs a plan and remembers exactly what it added.
type Manager struct {
	system System

	mu          sync.Mutex
	added       []Entry
	held        []Change
	plan        RouteSet
	journalPath string
}

// NewManager builds a manager over a platform routing table.
func NewManager(system System) *Manager {
	return &Manager{system: system}
}

// Apply computes and installs the route set. If any route fails to install, the
// ones already installed are removed before the error is returned, so a failed
// Apply leaves no half-installed routing state behind.
func (m *Manager) Apply(ctx context.Context, options Options) (RouteSet, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.added) > 0 || len(m.held) > 0 {
		return m.plan, errors.New("routes: interception is already installed")
	}
	table, err := m.system.Read(ctx)
	if err != nil {
		return RouteSet{}, fmt.Errorf("routes: reading the routing table: %w", err)
	}
	// The tunnel name is the manager's to supply: the platform table reports the
	// interfaces that exist but not which one the daemon created, and the planner
	// needs that to tell the daemon's own leftover routes from the machine's. A
	// route through the tunnel left behind by a crashed run must never be taken
	// as the machine's path, and must never be handed back as a takeover's Before.
	table.Tunnel = options.Tunnel
	plan, err := Plan(table, options)
	if err != nil {
		return RouteSet{}, err
	}

	// Exceptions go on before the splits: an exception is a more specific route,
	// so installing it first means traffic that must stay direct never takes the
	// tunnel, not even for the instant between the two writes.
	installed := make([]Entry, 0, len(plan.Add)+len(plan.Exceptions))
	for _, entry := range plan.Exceptions {
		if err := m.system.Add(ctx, entry); err != nil {
			return RouteSet{}, m.abort(ctx, installed, nil, "installing the exception %s: %w", entry, err)
		}
		installed = append(installed, entry)
	}
	// Takeovers come next, before the splits: like an exception, a takeover is
	// for a prefix more specific than the splits, and doing it before the splits
	// means the LAN is either on its old path or the tunnel's, never stranded.
	held := make([]Change, 0, len(plan.Takeovers))
	for _, change := range plan.Takeovers {
		if err := m.system.Apply(ctx, change); err != nil {
			return RouteSet{}, m.abort(ctx, installed, held, "taking over %s: %w", change.After, err)
		}
		held = append(held, change)
	}
	for _, entry := range plan.Add {
		if err := m.system.Add(ctx, entry); err != nil {
			return RouteSet{}, m.abort(ctx, installed, held, "installing %s: %w", entry, err)
		}
		installed = append(installed, entry)
	}
	// Record what was installed before reporting success. A start that cannot
	// leave a recoverable record is rolled back like any other failed start: the
	// alternative is routes that outlive a crash with nothing on disk naming
	// them, which is the state `doctor --fix` exists to avoid.
	if options.JournalPath != "" {
		journal := Journal{Version: journalVersion, Tunnel: options.Tunnel, Added: installed, Held: held}
		if err := WriteJournal(options.JournalPath, journal); err != nil {
			failures := m.rollback(ctx, installed, held)
			if len(failures) > 0 {
				return RouteSet{}, fmt.Errorf("routes: recording the route set: %w (and the rollback also failed: %w)", err, errors.Join(failures...))
			}
			return RouteSet{}, fmt.Errorf("routes: recording the route set: %w", err)
		}
		m.journalPath = options.JournalPath
	}
	m.added = installed
	m.held = held
	m.plan = plan
	return plan, nil
}

// Restore removes everything Apply added, in reverse order. It is idempotent: a
// restore that follows a crash that already cleared the routes succeeds.
func (m *Manager) Restore(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.added) == 0 && len(m.held) == 0 {
		return nil
	}
	failures := m.rollback(ctx, m.added, m.held)
	m.added = nil
	m.held = nil
	m.plan = RouteSet{}
	if len(failures) > 0 {
		return fmt.Errorf("routes: restoring the routing table: %w", errors.Join(failures...))
	}
	// A clean restore means there is nothing left to recover, so the journal
	// goes. Keeping it would make `doctor --fix` act on routes that are already
	// gone; removing it after the routes are gone is the correct order, because a
	// crash between the two is harmless (the recovery tolerates missing routes).
	if m.journalPath != "" {
		path := m.journalPath
		m.journalPath = ""
		return RemoveJournal(path)
	}
	return nil
}

// Installed reports what Apply added and has not yet removed.
func (m *Manager) Installed() []Entry {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Entry, len(m.added))
	copy(out, m.added)
	return out
}

// Plan reports the last applied plan.
func (m *Manager) Plan() RouteSet {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := RouteSet{
		Add:        make([]Entry, len(m.plan.Add)),
		Exceptions: make([]Entry, len(m.plan.Exceptions)),
		Takeovers:  make([]Change, len(m.plan.Takeovers)),
	}
	copy(out.Add, m.plan.Add)
	copy(out.Exceptions, m.plan.Exceptions)
	copy(out.Takeovers, m.plan.Takeovers)
	return out
}

// abort rolls back and joins the rollback's failures with the original, because a
// start that failed *and* could not undo itself is the one case worth shouting
// about.
func (m *Manager) abort(ctx context.Context, installed []Entry, held []Change, format string, args ...any) error {
	cause := fmt.Errorf(format, args...)
	failures := m.rollback(ctx, installed, held)
	if len(failures) == 0 {
		return fmt.Errorf("routes: %w", cause)
	}
	return fmt.Errorf("routes: %w (and the rollback also failed: %w)", cause, errors.Join(failures...))
}

// rollback undoes everything in reverse order, and returns the failures rather
// than stopping at the first one: a restore must try every route, because
// leaving one behind is what blackholes a machine. Routes are deleted newest
// first; takeovers are reverted after the routes, so a prefix is never left
// pointing at neither the tunnel nor its original path.
func (m *Manager) rollback(ctx context.Context, installed []Entry, held []Change) []error {
	var failures []error
	for i := len(installed) - 1; i >= 0; i-- {
		if err := m.system.Delete(ctx, installed[i]); err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", installed[i], err))
		}
	}
	for i := len(held) - 1; i >= 0; i-- {
		if err := m.system.Revert(ctx, held[i]); err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", held[i].After, err))
		}
	}
	return failures
}

// isGateway reports an address that is the next hop of one of the machine's
// own routes.
func isGateway(address netip.Addr, table Table) bool {
	for _, group := range [][]Entry{table.Defaults, table.Existing} {
		for _, entry := range group {
			if entry.Gateway.IsValid() && entry.Gateway.Unmap() == address && table.MachineRoute(entry) {
				return true
			}
		}
	}
	return false
}
