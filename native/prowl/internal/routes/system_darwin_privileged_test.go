//go:build darwin

package routes

import (
	"context"
	"net/netip"
	"os"
	"testing"
)

// privilegedAllowed mirrors internal/tun's guard: the CI job that grants the
// capability sets ROAR_E2E_ALLOW_PRIVILEGED, and a test that would change the
// machine's routing table refuses to run without it.
func privilegedAllowed() bool { return os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "" }

// darwinRoot reports whether this process may change the routing table. macOS
// requires root for RTM_ADD, RTM_DELETE and RTM_CHANGE, so an unprivileged run
// is skipped rather than failed.
func darwinRoot() bool { return os.Geteuid() == 0 }

// TestDarwinSystemAgainstTheKernel exercises Add, Delete and the takeover pair
// against the real macOS routing table, as root. It is the counterpart to
// TestLinuxSystemAgainstTheKernel: a compile check proves the routing message
// is the right shape, and only a real AF_ROUTE exchange proves the kernel
// accepts it.
func TestDarwinSystemAgainstTheKernel(t *testing.T) {
	if !privilegedAllowed() {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1, as root, to exercise the real routing table")
	}
	if !darwinRoot() {
		t.Skip("changing the macOS routing table needs root")
	}
	ctx := context.Background()
	system := NewSystem()

	table, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading the routing table: %v", err)
	}
	if len(table.Defaults) == 0 {
		t.Skip("this machine has no default route, so there is nothing to steer")
	}
	device := table.Defaults[0].Interface
	if device == "" {
		t.Fatalf("the default route has no interface: %s", table.Defaults[0])
	}

	// A TEST-NET-2 prefix (RFC 5737) through a real interface: nothing routes
	// there, and every change is reverted even if an assertion fails.
	added := Entry{Destination: netip.MustParsePrefix("198.51.100.0/24"), Interface: device, Metric: 0}
	t.Cleanup(func() { _ = system.Delete(context.Background(), added) })

	if err := system.Add(ctx, added); err != nil {
		t.Fatalf("adding a route to the real table: %v", err)
	}
	after, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading the routing table back: %v", err)
	}
	if !containsRoute(after.Existing, added) {
		t.Fatalf("the route is not in the table after Add: %+v", after.Existing)
	}

	// Adding the same route again is idempotent: the kernel answers EEXIST and Add
	// treats it as success.
	if err := system.Add(ctx, added); err != nil {
		t.Fatalf("a second add of the same route must be idempotent: %v", err)
	}

	if err := system.Delete(ctx, added); err != nil {
		t.Fatalf("deleting the route: %v", err)
	}
	remaining, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading after the delete: %v", err)
	}
	if containsRoute(remaining.Existing, added) {
		t.Fatalf("the route is still in the table after Delete: %s", added)
	}
	// Deleting a route that is gone is success, so a recovery can run
	// unconditionally.
	if err := system.Delete(ctx, added); err != nil {
		t.Fatalf("deleting a route that is already gone must succeed: %v", err)
	}
}

// TestDarwinTakeoverAgainstTheKernel exercises Apply and Revert, which on macOS
// change the machine's own route in place (macOS refuses a second unscoped route
// for a prefix) and hand it back exactly.
func TestDarwinTakeoverAgainstTheKernel(t *testing.T) {
	if !privilegedAllowed() {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1, as root, to exercise the real routing table")
	}
	if !darwinRoot() {
		t.Skip("changing the macOS routing table needs root")
	}
	ctx := context.Background()
	system := NewSystem()
	table, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading the routing table: %v", err)
	}
	if len(table.Defaults) == 0 {
		t.Skip("this machine has no default route")
	}
	device := table.Defaults[0].Interface

	destination := netip.MustParsePrefix("198.51.100.128/25")
	// The Before entry is the machine's own route for the prefix. On a fresh
	// machine that prefix has none, so install one and hand it to the takeover as
	// the machine's path — which is the state a real takeover sees after the
	// planner read the table.
	machine := Entry{Destination: destination, Interface: device}
	if err := system.Add(ctx, machine); err != nil {
		t.Fatalf("installing the machine's own route for the takeover: %v", err)
	}
	t.Cleanup(func() { _ = system.Delete(context.Background(), machine) })

	change := Change{
		Before: machine,
		After:  Entry{Destination: destination, Interface: device, Metric: DefaultTunnelMetric},
	}
	t.Cleanup(func() { _ = system.Revert(context.Background(), change) })

	if err := system.Apply(ctx, change); err != nil {
		t.Fatalf("taking the prefix over: %v", err)
	}
	after, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading after the takeover: %v", err)
	}
	if !containsRoute(after.Existing, change.After) {
		t.Fatalf("the takeover is not in the table: %+v", after.Existing)
	}
	if err := system.Revert(ctx, change); err != nil {
		t.Fatalf("reverting the takeover: %v", err)
	}
	// The machine's route is back: the prefix still resolves through the physical
	// interface after the revert.
	reverted, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading after the revert: %v", err)
	}
	if !containsRoute(reverted.Existing, machine) {
		t.Fatalf("the machine's own route was not restored: %+v", reverted.Existing)
	}
}

// containsRoute reports whether the table holds an entry with the same prefix
// and interface, which is what a successful Add leaves behind.
func containsRoute(entries []Entry, want Entry) bool {
	for _, entry := range entries {
		if entry.Destination.Masked() == want.Destination.Masked() && entry.Interface == want.Interface {
			return true
		}
	}
	return false
}
