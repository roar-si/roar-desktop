//go:build windows

package routes

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

// privilegedAllowed mirrors internal/tun's guard: the CI job that grants the
// capability sets ROAR_E2E_ALLOW_PRIVILEGED, and a test that would change the
// machine's routing table refuses to run without it.
func privilegedAllowed() bool { return os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "" }

// windowsAdmin reports whether this process may change the routing table.
// IpForwardEntry2 mutators need elevation; an unelevated run is skipped rather
// than failed, because the test's value is the real change and a fake one would
// prove nothing.
func windowsAdmin(t *testing.T) bool {
	t.Helper()
	token, err := windows.OpenCurrentProcessToken()
	if err != nil {
		return false
	}
	defer token.Close()
	return token.IsElevated()
}

// TestWindowsSystemAgainstTheKernel exercises Add, Delete and the takeover pair
// against the real Windows routing table, as an administrator. It is the Windows
// counterpart to TestLinuxSystemAgainstTheKernel: a compile check proves the
// structures are the right shape, and only a real IpForwardEntry2 call proves
// the kernel accepts them.
func TestWindowsSystemAgainstTheKernel(t *testing.T) {
	if !privilegedAllowed() {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1, as an administrator, to exercise the real routing table")
	}
	if !windowsAdmin(t) {
		t.Skip("changing the Windows routing table needs an elevated (administrator) process")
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
	// A device that exists, named the way the planner names it. The lowest-metric
	// default's interface is the machine's own path, so a route through it is
	// harmless and revertible.
	device := table.Defaults[0].Interface
	if device == "" {
		t.Fatalf("the default route has no interface: %s", table.Defaults[0])
	}

	// A TEST-NET-2 prefix (RFC 5737) through a real adapter: nothing routes there,
	// and every change is reverted even if an assertion fails.
	destination := netip.MustParsePrefix("198.51.100.0/24")
	added := Entry{Destination: destination, Interface: device, Metric: 5000}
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

	// Adding the same route again is idempotent: Create fails with
	// ERROR_OBJECT_ALREADY_EXISTS and Add falls back to Set.
	if err := system.Add(ctx, added); err != nil {
		t.Fatalf("a second add of the same route must be idempotent: %v", err)
	}

	// Deleting it clears it, and deleting it twice is not an error.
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
	if err := system.Delete(ctx, added); err != nil {
		t.Fatalf("deleting a route that is already gone must succeed: %v", err)
	}
}

// TestWindowsTakeoverAgainstTheKernel exercises Apply and Revert, which on
// Windows keep the machine's own route and add the tunnel's alongside it.
func TestWindowsTakeoverAgainstTheKernel(t *testing.T) {
	if !privilegedAllowed() {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1, as an administrator, to exercise the real routing table")
	}
	if !windowsAdmin(t) {
		t.Skip("changing the Windows routing table needs an elevated (administrator) process")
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
	change := Change{
		Before: Entry{Destination: destination, Interface: device, Metric: 25},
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
	// Revert removes only the daemon's route, because the machine's own route was
	// never changed on Windows.
	reverted, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading after the revert: %v", err)
	}
	if containsRoute(reverted.Existing, change.After) {
		t.Fatalf("the takeover outlived Revert: %s", change.After)
	}
}

// TestWindowsDeleteOfAnUnknownRouteSucceeds pins the fail-open property a
// restore after a crash needs: deleting a route that is not there is success,
// not an error, so a recovery can run unconditionally.
func TestWindowsDeleteOfAnUnknownRouteSucceeds(t *testing.T) {
	if !privilegedAllowed() || !windowsAdmin(t) {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1, as an administrator, to exercise the real routing table")
	}
	system := NewSystem()
	table, err := system.Read(context.Background())
	if err != nil {
		t.Fatalf("reading the routing table: %v", err)
	}
	if len(table.Defaults) == 0 {
		t.Skip("this machine has no default route")
	}
	absent := Entry{
		Destination: netip.MustParsePrefix("203.0.113.0/24"),
		Interface:   table.Defaults[0].Interface,
		Metric:      9999,
	}
	if err := system.Delete(context.Background(), absent); err != nil {
		if errors.Is(err, windows.ERROR_NOT_FOUND) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			t.Fatalf("a delete of an absent route was reported as a failure: %v", err)
		}
		t.Fatalf("deleting an absent route must succeed: %v", err)
	}
}

// containsRoute reports whether the table holds an entry with the same prefix,
// metric and interface, which is what a successful Add leaves behind.
func containsRoute(entries []Entry, want Entry) bool {
	for _, entry := range entries {
		if entry.Destination.Masked() == want.Destination.Masked() && entry.Metric == want.Metric && entry.Interface == want.Interface {
			return true
		}
	}
	return false
}
