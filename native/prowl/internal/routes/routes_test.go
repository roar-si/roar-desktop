package routes

import (
	"context"
	"errors"
	"net/netip"
	"strings"
	"sync"
	"testing"
)

/* ───────────── Fixtures ───────────── */

func mustPrefix(value string) netip.Prefix { return netip.MustParsePrefix(value) }

func mustAddr(value string) netip.Addr { return netip.MustParseAddr(value) }

// defaultTable is an ordinary machine: one IPv4 default through a gateway, one
// IPv6 default through the router, and an on-link LAN.
func defaultTable() Table {
	return Table{
		Defaults: []Entry{
			{Destination: mustPrefix("0.0.0.0/0"), Gateway: mustAddr("192.168.1.1"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("::/0"), Gateway: mustAddr("fe80::1"), Interface: "Ethernet", Metric: 25},
		},
		Existing: []Entry{
			{Destination: mustPrefix("0.0.0.0/0"), Gateway: mustAddr("192.168.1.1"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("192.168.1.0/24"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("192.168.1.100/32"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("127.0.0.0/8"), Interface: "Loopback", Metric: 331},
			{Destination: mustPrefix("127.0.0.1/32"), Interface: "Loopback", Metric: 331},
			{Destination: mustPrefix("169.254.0.0/16"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("224.0.0.0/4"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("::/0"), Gateway: mustAddr("fe80::1"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("fe80::/64"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("::1/128"), Interface: "Loopback", Metric: 0},
		},
		OnLink: []OnLinkPrefix{
			{Prefix: mustPrefix("192.168.1.0/24"), Interface: "Ethernet", Metric: 25},
			{Prefix: mustPrefix("fe80::/64"), Interface: "Ethernet", Metric: 25},
		},
		Tunnel: "RoarTun",
	}
}

// recordingSystem is a routing table that records what was installed and can be
// told to fail a particular route.
type recordingSystem struct {
	mu         sync.Mutex
	table      Table
	installed  []Entry
	deleted    []Entry
	applied    []Change
	reverted   []Change
	failAdd    func(Entry) error
	failDel    func(Entry) error
	failApply  func(Change) error
	failRevert func(Change) error
	readErr    error
}

func (s *recordingSystem) Read(context.Context) (Table, error) {
	if s.readErr != nil {
		return Table{}, s.readErr
	}
	return s.table, nil
}

func (s *recordingSystem) Add(_ context.Context, entry Entry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failAdd != nil {
		if err := s.failAdd(entry); err != nil {
			return err
		}
	}
	s.installed = append(s.installed, entry)
	return nil
}

func (s *recordingSystem) Delete(_ context.Context, entry Entry) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failDel != nil {
		if err := s.failDel(entry); err != nil {
			return err
		}
	}
	s.deleted = append(s.deleted, entry)
	// Reflect the deletion so a restore after a partial failure can be checked
	// against a table that matches reality.
	remaining := s.installed[:0]
	for _, existing := range s.installed {
		if existing.String() != entry.String() {
			remaining = append(remaining, existing)
		}
	}
	s.installed = remaining
	return nil
}

func (s *recordingSystem) Apply(_ context.Context, change Change) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failApply != nil {
		if err := s.failApply(change); err != nil {
			return err
		}
	}
	s.applied = append(s.applied, change)
	return nil
}

func (s *recordingSystem) Revert(_ context.Context, change Change) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failRevert != nil {
		if err := s.failRevert(change); err != nil {
			return err
		}
	}
	s.reverted = append(s.reverted, change)
	return nil
}

func (s *recordingSystem) takenOver() []Change {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Change, len(s.applied))
	copy(out, s.applied)
	return out
}

func (s *recordingSystem) givenBack() []Change {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Change, len(s.reverted))
	copy(out, s.reverted)
	return out
}

func (s *recordingSystem) added() []Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Entry, len(s.installed))
	copy(out, s.installed)
	return out
}

func (s *recordingSystem) removed() []Entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Entry, len(s.deleted))
	copy(out, s.deleted)
	return out
}

func destinations(entries []Entry) []string {
	out := make([]string, 0, len(entries))
	for _, entry := range entries {
		out = append(out, entry.Destination.String())
	}
	return out
}

func contains(entries []Entry, destination string) bool {
	for _, entry := range entries {
		if entry.Destination.String() == destination {
			return true
		}
	}
	return false
}

/* ───────────── Planning ───────────── */

func TestPlanCoversBothFamiliesWithSplits(t *testing.T) {
	plan, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	for _, split := range []string{"0.0.0.0/1", "128.0.0.0/1", "::/1", "8000::/1"} {
		if !contains(plan.Add, split) {
			t.Errorf("the plan does not include the %s split: %v", split, destinations(plan.Add))
		}
	}
	// A split is on-link through the tunnel, never through a gateway: a gateway
	// there would make the route unusable.
	for _, entry := range plan.Add {
		if entry.Interface != "RoarTun" {
			t.Errorf("%s is not routed through the tunnel: %s", entry.Destination, entry)
		}
		if !entry.OnLink() {
			t.Errorf("%s has a gateway: %s", entry.Destination, entry)
		}
	}
}

func TestPlanNeverReplacesTheDefaultRoute(t *testing.T) {
	plan, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	for _, entry := range append(plan.Add, plan.Exceptions...) {
		if entry.Destination.Bits() == 0 {
			t.Fatalf("the plan would install or replace a default route: %s", entry)
		}
	}
}

func TestPlanSkipsAFamilyWithNoDefaultRoute(t *testing.T) {
	table := defaultTable()
	table.Defaults = table.Defaults[:1] // IPv4 only
	plan, err := Plan(table, Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	for _, entry := range plan.Add {
		if entry.Destination.Addr().Is6() {
			t.Fatalf("the plan steers IPv6 into a tunnel that cannot carry it: %s", entry)
		}
	}
	for _, entry := range plan.Exceptions {
		if entry.Destination.Addr().Is6() {
			t.Fatalf("the plan added an IPv6 exception on a machine with no IPv6: %s", entry)
		}
	}
}

func TestPlanKeepsReservedPrefixesDirect(t *testing.T) {
	plan, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	// Every exception must be present and must not point at the tunnel.
	for _, destination := range []string{"127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "fe80::/10", "::1/128"} {
		if contains(plan.Add, destination) {
			t.Errorf("%s is routed into the tunnel", destination)
		}
	}
	for _, entry := range plan.Exceptions {
		if entry.Interface == "RoarTun" {
			t.Errorf("the exception %s points at the tunnel", entry)
		}
	}
	// 240.0.0.0/4 covers the limited broadcast address and is not a default
	// route on a working machine, so it is implemented as an exception rather
	// than left to chance.
	if !contains(plan.Exceptions, "240.0.0.0/4") {
		t.Errorf("240.0.0.0/4 is not kept direct: %v", destinations(plan.Exceptions))
	}
}

func TestPlanReusesTheDefaultRoutesPathForExceptions(t *testing.T) {
	plan, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	for _, entry := range plan.Exceptions {
		if entry.Destination.Addr().Is6() {
			continue
		}
		if entry.Interface != "Ethernet" {
			t.Errorf("the exception %s does not use the physical interface: %s", entry.Destination, entry)
		}
		if !entry.Gateway.IsValid() {
			t.Errorf("the exception %s has no gateway, so it would be treated as on-link: %s", entry.Destination, entry)
		}
	}
}

func TestPlanKeepsTheLanDirectWhenLanCaptureIsOff(t *testing.T) {
	plan, err := Plan(defaultTable(), Options{Tunnel: "RoarTun", CaptureLan: false})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if contains(plan.Add, "192.168.1.0/24") {
		t.Fatalf("the LAN is tunneled even though LAN capture is off: %v", destinations(plan.Add))
	}
	// Nothing has to be added: the machine's own on-link LAN route is longer than
	// the /1 splits, so it already wins. Adding a duplicate would only be a route
	// to delete again later.
	if contains(plan.Exceptions, "192.168.1.0/24") {
		t.Fatalf("the plan duplicates the LAN's own route: %v", destinations(plan.Exceptions))
	}
}

func TestPlanTunnelsTheLanWhenLanCaptureIsOn(t *testing.T) {
	plan, err := Plan(defaultTable(), Options{Tunnel: "RoarTun", CaptureLan: true})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	// The machine already routes the LAN, so taking it over is a takeover, not a
	// blind add: the platform has to be able to put the machine's own route back.
	if len(plan.Takeovers) != 1 {
		t.Fatalf("takeovers = %d, want 1 for the LAN: %+v", len(plan.Takeovers), plan.Takeovers)
	}
	change := plan.Takeovers[0]
	if change.After.Destination.String() != "192.168.1.0/24" {
		t.Fatalf("the takeover is for %s, want the LAN", change.After.Destination)
	}
	if change.After.Interface != "RoarTun" {
		t.Fatalf("the LAN's new route is not through the tunnel: %s", change.After)
	}
	// Before is the machine's own route, exactly as it was, so that is what a
	// restore puts back.
	if change.Before.Interface != "Ethernet" || change.Before.Destination.String() != "192.168.1.0/24" {
		t.Fatalf("the takeover does not remember the machine's own route: %s", change.Before)
	}
	if contains(plan.Add, "192.168.1.0/24") {
		t.Fatalf("the LAN is both added and taken over: %v", destinations(plan.Add))
	}
	if contains(plan.Exceptions, "192.168.1.0/24") {
		t.Fatalf("the LAN is both tunneled and direct: %v", destinations(plan.Exceptions))
	}
	// The link-local IPv6 prefix stays direct regardless: it is reserved.
	if contains(plan.Add, "fe80::/64") {
		t.Fatal("the link-local prefix was routed into the tunnel")
	}
}

func TestPlanAddsALanPrefixTheMachineDoesNotRoute(t *testing.T) {
	table := defaultTable()
	// An on-link prefix that has no matching route in the table, which happens
	// when the machine is configured for router advertisements the table has not
	// materialised yet. There is nothing to take over, so it is a plain add.
	table.OnLink = append(table.OnLink, OnLinkPrefix{Prefix: mustPrefix("10.9.0.0/24"), Interface: "Ethernet", Metric: 25})
	plan, err := Plan(table, Options{Tunnel: "RoarTun", CaptureLan: true})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if !contains(plan.Add, "10.9.0.0/24") {
		t.Fatalf("the un-routed LAN prefix was not added: %v", destinations(plan.Add))
	}
	for _, change := range plan.Takeovers {
		if change.After.Destination.String() == "10.9.0.0/24" {
			t.Fatal("a prefix with no existing route was treated as a takeover")
		}
	}
}

func TestPlanDoesNotTunnelTheTunnelsOwnPrefix(t *testing.T) {
	table := defaultTable()
	table.OnLink = append(table.OnLink, OnLinkPrefix{Prefix: mustPrefix("10.64.0.0/24"), Interface: "RoarTun", Metric: 1})
	plan, err := Plan(table, Options{Tunnel: "RoarTun", CaptureLan: true})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	for _, entry := range append(plan.Add, plan.Exceptions...) {
		if entry.Destination.String() == "10.64.0.0/24" {
			t.Fatalf("the plan routes the tunnel's own prefix back into it: %s", entry)
		}
	}
}

func TestPlanSkipsExceptionsAlreadyHandledMoreSpecifically(t *testing.T) {
	table := defaultTable()
	// A machine with an explicit multicast route of its own needs no exception.
	table.Existing = append(table.Existing, Entry{Destination: mustPrefix("224.0.0.0/4"), Interface: "Ethernet", Metric: 25})
	plan, err := Plan(table, Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if contains(plan.Exceptions, "224.0.0.0/4") {
		t.Fatalf("the plan duplicates a route the machine already has: %v", destinations(plan.Exceptions))
	}
}

func TestPlanRequiresADefaultRoute(t *testing.T) {
	table := defaultTable()
	table.Defaults = nil
	if _, err := Plan(table, Options{Tunnel: "RoarTun"}); err == nil {
		t.Fatal("the plan succeeded with no default route to preserve")
	}
}

func TestPlanRequiresATunnel(t *testing.T) {
	if _, err := Plan(defaultTable(), Options{}); err == nil {
		t.Fatal("the plan succeeded without a tunnel interface")
	}
}

func TestPlanIsDeterministic(t *testing.T) {
	first, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	for i := 0; i < 20; i++ {
		next, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
		if err != nil {
			t.Fatalf("plan: %v", err)
		}
		if strings.Join(destinations(first.Add), ",") != strings.Join(destinations(next.Add), ",") {
			t.Fatalf("the plan's route order changes between runs:\n%v\n%v", destinations(first.Add), destinations(next.Add))
		}
	}
}

/* ───────────── Applying and restoring ───────────── */

func TestApplyInstallsExceptionsBeforeSplits(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	plan, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	installed := system.added()
	if len(installed) != len(plan.Add)+len(plan.Exceptions) {
		t.Fatalf("installed %d routes, want %d", len(installed), len(plan.Add)+len(plan.Exceptions))
	}
	// The first writes must be the exceptions: a split installed before its
	// exception would briefly tunnel traffic that must stay direct.
	firstSplit := len(plan.Exceptions)
	for i := 0; i < firstSplit && i < len(installed); i++ {
		if installed[i].Interface == "RoarTun" {
			t.Fatalf("route %d is a tunnel split installed before the exceptions: %s", i, installed[i])
		}
	}
	if len(manager.Installed()) != len(installed) {
		t.Fatalf("the manager forgot what it installed")
	}
}

func TestApplyTakesTheLanOverBeforeTheSplits(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	plan, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", CaptureLan: true})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(system.takenOver()) != len(plan.Takeovers) || len(plan.Takeovers) == 0 {
		t.Fatalf("took over %d prefixes, want %d", len(system.takenOver()), len(plan.Takeovers))
	}
	// A takeover is only ever applied by Apply, never also added, or the prefix
	// would be installed twice by two mechanisms.
	for _, change := range plan.Takeovers {
		if contains(system.added(), change.After.Destination.String()) {
			t.Fatalf("%s was both taken over and added", change.After.Destination)
		}
	}
}

func TestRestoreRemovesEverythingInReverse(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", CaptureLan: true}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	installed := system.added()
	held := system.takenOver()
	if err := manager.Restore(context.Background()); err != nil {
		t.Fatalf("restore: %v", err)
	}
	removed := system.removed()
	if len(removed) != len(installed) {
		t.Fatalf("removed %d routes, want %d", len(removed), len(installed))
	}
	// Reverse order: the splits come off before the exceptions stay behind.
	for i := range installed {
		if removed[i].String() != installed[len(installed)-1-i].String() {
			t.Fatalf("restore order is not the reverse of install order at %d: %s vs %s",
				i, removed[i], installed[len(installed)-1-i])
		}
	}
	// Every taken-over prefix is handed back, exactly.
	givenBack := system.givenBack()
	if len(givenBack) != len(held) || len(held) == 0 {
		t.Fatalf("gave back %d prefixes, want %d", len(givenBack), len(held))
	}
	for i := range held {
		if givenBack[i] != held[len(held)-1-i] {
			t.Fatalf("a prefix was given back with the wrong change at %d", i)
		}
	}
	if len(system.added()) != 0 {
		t.Fatalf("the routing table still holds %d routes after a restore", len(system.added()))
	}
	if len(manager.Installed()) != 0 {
		t.Fatal("the manager still believes routes are installed")
	}
}

func TestRestoreIsIdempotent(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if err := manager.Restore(context.Background()); err != nil {
		t.Fatalf("first restore: %v", err)
	}
	if err := manager.Restore(context.Background()); err != nil {
		t.Fatalf("second restore: %v", err)
	}
	// A second restore must not try to delete anything twice.
	count := len(system.removed())
	if err := manager.Restore(context.Background()); err != nil {
		t.Fatalf("third restore: %v", err)
	}
	if len(system.removed()) != count {
		t.Fatal("a repeated restore issued more deletes")
	}
}

func TestApplyIsRefusedWhileInstalled(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err == nil {
		t.Fatal("a second apply was accepted while the first was installed")
	}
}

func TestApplyRollsBackWhenARouteFails(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	system.failAdd = func(entry Entry) error {
		if entry.Destination.String() == "128.0.0.0/1" {
			return errors.New("the route already exists with a different metric")
		}
		return nil
	}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err == nil {
		t.Fatal("apply succeeded despite a failing route")
	}
	if len(system.added()) != 0 {
		t.Fatalf("a failed apply left %d routes installed: %v", len(system.added()), destinations(system.added()))
	}
	if len(manager.Installed()) != 0 {
		t.Fatal("the manager believes a failed apply is installed")
	}
}

func TestApplyRollsBackWhenAnExceptionFails(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	system.failAdd = func(entry Entry) error {
		// 240.0.0.0/4 has no route on this machine, so the plan creates one.
		if entry.Destination.String() == "240.0.0.0/4" {
			return errors.New("access denied")
		}
		return nil
	}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err == nil {
		t.Fatal("apply succeeded despite a failing exception")
	}
	if len(system.added()) != 0 {
		t.Fatalf("a failed apply left routes installed: %v", destinations(system.added()))
	}
}

func TestApplyReportsWhenTheRollbackAlsoFails(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	system.failAdd = func(entry Entry) error {
		if entry.Destination.String() == "128.0.0.0/1" {
			return errors.New("the route exists")
		}
		return nil
	}
	system.failDel = func(Entry) error { return errors.New("the interface vanished") }
	manager := NewManager(system)
	_, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"})
	if err == nil {
		t.Fatal("apply succeeded despite a failing route")
	}
	// Both failures must be visible: a start that failed and could not undo
	// itself is the case a person must be told about.
	message := err.Error()
	if !strings.Contains(message, "the route exists") || !strings.Contains(message, "the interface vanished") {
		t.Fatalf("the error hides one of the two failures: %s", message)
	}
}

func TestApplyReportsAReadFailure(t *testing.T) {
	system := &recordingSystem{table: defaultTable(), readErr: errors.New("the routing table is unavailable")}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err == nil {
		t.Fatal("apply succeeded without reading the routing table")
	}
	if len(system.added()) != 0 {
		t.Fatal("apply installed routes without reading the table first")
	}
}

func TestApplyRollsBackWhenATakeoverFails(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	system.failApply = func(change Change) error {
		if change.After.Destination.String() == "192.168.1.0/24" {
			return errors.New("the prefix is in use")
		}
		return nil
	}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", CaptureLan: true}); err == nil {
		t.Fatal("apply succeeded despite a failing takeover")
	}
	// The exceptions were installed before the takeover; they must be gone, and
	// nothing may be left held.
	if len(system.added()) != 0 {
		t.Fatalf("a failed apply left routes installed: %v", destinations(system.added()))
	}
	if len(system.takenOver()) != 0 {
		t.Fatalf("a failed apply left a prefix taken over: %+v", system.takenOver())
	}
	if len(manager.Installed()) != 0 {
		t.Fatal("the manager believes a failed apply is installed")
	}
}

func TestRestoreReportsAReversionFailureAndKeepsTrying(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", CaptureLan: true}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	var reverts int
	system.failRevert = func(Change) error {
		reverts++
		return errors.New("the interface is gone")
	}
	err := manager.Restore(context.Background())
	if err == nil {
		t.Fatal("restore reported success while a prefix could not be given back")
	}
	if reverts == 0 {
		t.Fatal("restore never tried to give the prefix back")
	}
	if !strings.Contains(err.Error(), "the interface is gone") {
		t.Fatalf("the failure is not reported: %v", err)
	}
}

func TestRestoreReportsFailuresAndKeepsTrying(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	total := len(system.added())
	var attempted int
	system.failDel = func(Entry) error {
		attempted++
		if attempted == 1 {
			return errors.New("this one will not go")
		}
		return nil
	}
	err := manager.Restore(context.Background())
	if err == nil {
		t.Fatal("restore reported success while a route could not be removed")
	}
	// Every route must be attempted: stopping at the first failure is what
	// leaves a machine with a blackholed prefix.
	if attempted != total {
		t.Fatalf("restore attempted %d of %d routes", attempted, total)
	}
}

/* ───────────── The daemon's own leftover routes ───────────── */

// staleTunnelTable is a machine after the daemon crashed: its /1 splits and its
// LAN takeover are still installed through the tunnel, and the tunnel's own
// default route (metric 1) outranks the machine's real one.
func staleTunnelTable() Table {
	return Table{
		Defaults: []Entry{
			{Destination: mustPrefix("0.0.0.0/0"), Interface: "RoarTun", Metric: 1},
			{Destination: mustPrefix("0.0.0.0/0"), Gateway: mustAddr("192.168.1.1"), Interface: "Ethernet", Metric: 25},
		},
		Existing: []Entry{
			{Destination: mustPrefix("0.0.0.0/0"), Interface: "RoarTun", Metric: 1},
			{Destination: mustPrefix("0.0.0.0/0"), Gateway: mustAddr("192.168.1.1"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("0.0.0.0/1"), Interface: "RoarTun", Metric: 1},
			{Destination: mustPrefix("128.0.0.0/1"), Interface: "RoarTun", Metric: 1},
			{Destination: mustPrefix("192.168.1.0/24"), Interface: "RoarTun", Metric: 1},
			{Destination: mustPrefix("192.168.1.0/24"), Interface: "Ethernet", Metric: 25},
			{Destination: mustPrefix("127.0.0.0/8"), Interface: "Loopback", Metric: 331},
		},
		OnLink: []OnLinkPrefix{
			{Prefix: mustPrefix("192.168.1.0/24"), Interface: "Ethernet", Metric: 25},
		},
		Tunnel: "RoarTun",
	}
}

func TestMachineRouteIgnoresTheDaemonsOwnRoutes(t *testing.T) {
	table := staleTunnelTable()
	stale := Entry{Destination: mustPrefix("0.0.0.0/0"), Interface: "RoarTun", Metric: 1}
	if table.machineRoute(stale) {
		t.Fatal("a route through the tunnel is being treated as the machine's own")
	}
	if _, ok := existingRoute(mustPrefix("192.168.1.0/24"), table); !ok {
		t.Fatal("the machine's LAN route was not found")
	}
	// The takeover's Before must be the machine's route, not the tunnel's: the
	// platform puts exactly this entry back when the takeover is reverted.
	existing, _ := existingRoute(mustPrefix("192.168.1.0/24"), table)
	if existing.Interface != "Ethernet" {
		t.Fatalf("the LAN route handed back on revert goes to %q, want the machine's own path", existing.Interface)
	}
}

func TestManagerSuppliesTheTunnelName(t *testing.T) {
	// The platform readers report interfaces, never which one the daemon owns,
	// so Read leaves Tunnel empty. Without the manager filling it in, the stale
	// tunnel default at metric 1 wins primaryDefaults and every exception is
	// built through the tunnel — which would send loopback and link-local
	// traffic into the tunnel it was meant to stay out of.
	table := staleTunnelTable()
	table.Tunnel = ""
	system := &recordingSystem{table: table}
	manager := NewManager(system)
	plan, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(plan.Exceptions) == 0 {
		t.Fatal("the plan has no exceptions, so the tunnel-name path was not exercised")
	}
	for _, exception := range plan.Exceptions {
		if exception.Interface != "Ethernet" {
			t.Fatalf("the exception for %s leaves through %q, want the machine's own interface", exception.Destination, exception.Interface)
		}
		if exception.Gateway != mustAddr("192.168.1.1") {
			t.Fatalf("the exception for %s goes through %s, want the machine's gateway", exception.Destination, exception.Gateway)
		}
	}
	// The splits themselves still go through the tunnel.
	for _, entry := range plan.Add {
		if entry.Destination == mustPrefix("0.0.0.0/1") && entry.Interface != "RoarTun" {
			t.Fatalf("the split leaves through %q, want the tunnel", entry.Interface)
		}
	}
}

func TestManagerDoesNotHandBackTheDaemonsOwnRoute(t *testing.T) {
	table := staleTunnelTable()
	table.Tunnel = ""
	system := &recordingSystem{table: table}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", CaptureLan: true}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	changes := system.takenOver()
	if len(changes) != 1 {
		t.Fatalf("want one LAN takeover, got %d", len(changes))
	}
	if changes[0].Before.Interface != "Ethernet" {
		t.Fatalf("the takeover remembers %q as the machine's route; reverting would restore the tunnel", changes[0].Before.Interface)
	}
	if changes[0].After.Interface != "RoarTun" {
		t.Fatalf("the takeover installs through %q, want the tunnel", changes[0].After.Interface)
	}
}
