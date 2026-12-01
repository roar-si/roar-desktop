package backend

import (
	"context"
	"errors"
	"net/netip"
	"testing"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/tun"
)

// The monitor drives these methods: Reinstall after a classified change,
// Suspend before sleep, Resume on wake. The tests run them over the same
// fakes the lifecycle tests use, asserting what the machine would see.

// monitorBackend starts a backend wired for the monitor tests: a fake device,
// recorded routes, and a resolver that answers any interface so a reinstall
// can rebuild its dialer for a name no machine has.
func monitorBackend(t *testing.T) (*Backend, *fakeRoutes) {
	t.Helper()
	device := newFakeDevice("roar-test0")
	fake := newFakeRoutes()
	b := New(Config{
		OpenTunnel:       func(tun.Config) (netstack.Device, error) { return device, nil },
		Routes:           fake,
		Dialer:           refusingDialer{},
		ResolveInterface: func(string) (int, error) { return 7, nil },
		Logger:           quietLogger(),
		Flow:             shortFlow(),
	})
	if _, err := b.Start(context.Background(), ipc.StartParams{Transparent: true}); err != nil {
		t.Fatalf("starting the backend: %v", err)
	}
	t.Cleanup(func() { _ = b.Stop(context.Background()) })
	return b, fake
}

// movedTable is the machine after its default route changed interfaces.
func movedTable() routes.Table {
	return routes.Table{
		Defaults: []routes.Entry{{
			Destination: netip.MustParsePrefix("0.0.0.0/0"),
			Gateway:     netip.MustParseAddr("192.0.2.1"),
			Interface:   "eth1",
			Metric:      100,
		}},
	}
}

func TestReinstallMovesTheUpstreamBinding(t *testing.T) {
	b, fake := monitorBackend(t)
	if got := b.Bypass(); got != "eth0" {
		t.Fatalf("the backend bypasses through %q, want eth0", got)
	}

	// The machine moved onto another network. The reinstall reads the fresh
	// table, hands the old route set back, installs the new one, and binds
	// future upstream sockets to the new bypass.
	fake.setTable(movedTable())
	if err := b.Reinstall(context.Background()); err != nil {
		t.Fatalf("reinstalling: %v", err)
	}
	if got := b.Bypass(); got != "eth1" {
		t.Fatalf("after the reinstall the backend bypasses through %q, want eth1", got)
	}
	if got := b.Snapshot().BypassInterface; got != "eth1" {
		t.Fatalf("the status reports the bypass %q, want eth1", got)
	}

	added, deleted := fake.snapshot()
	if len(deleted) == 0 {
		t.Fatal("the reinstall removed no routes")
	}
	if len(added) == 0 {
		t.Fatal("the reinstall installed no routes")
	}
	// The new split routes ride the tunnel, named the same as before: only
	// the machine's path moved, not the tunnel's.
	for _, entry := range added {
		if entry.Destination.Bits() == 1 && entry.Interface != "roar-test0" {
			t.Fatalf("the reinstall installed the split %s through %q, not the tunnel", entry.Destination, entry.Interface)
		}
	}
}

func TestReinstallWithoutADefaultRouteReportsNoBypass(t *testing.T) {
	b, fake := monitorBackend(t)

	lost := movedTable()
	lost.Defaults = nil
	fake.setTable(lost)
	if err := b.Reinstall(context.Background()); !errors.Is(err, ErrNoBypass) {
		t.Fatalf("a reinstall on a machine without a default route = %v, want ErrNoBypass", err)
	}
	// Nothing was touched: the old route set is still in place for the
	// fail-open teardown to restore.
	if got := b.Bypass(); got != "eth0" {
		t.Fatalf("a refused reinstall changed the bypass to %q, want eth0", got)
	}
	if _, deleted := fake.snapshot(); len(deleted) != 0 {
		t.Fatalf("a refused reinstall deleted %d routes", len(deleted))
	}
}

func TestReinstallIsANoOpWhileInterceptionIsOff(t *testing.T) {
	b := New(Config{Routes: &fakeRoutes{}, Logger: quietLogger()})
	if err := b.Reinstall(context.Background()); err != nil {
		t.Fatalf("a reinstall while off = %v, want nil", err)
	}
	if err := b.Suspend(context.Background()); err != nil {
		t.Fatalf("a suspend while off = %v, want nil", err)
	}
	if err := b.Resume(context.Background()); err != nil {
		t.Fatalf("a resume while off = %v, want nil", err)
	}
}

func TestSuspendTakesTheRoutesDownAndResumeReinstallsThem(t *testing.T) {
	b, fake := monitorBackend(t)

	if err := b.Suspend(context.Background()); err != nil {
		t.Fatalf("suspending: %v", err)
	}
	// The tunnel and the stack stay up — only the route set is down.
	if got := b.TunnelName(); got != "roar-test0" {
		t.Fatalf("a suspended backend reports the tunnel %q, want roar-test0", got)
	}
	_, deleted := fake.snapshot()
	if len(deleted) == 0 {
		t.Fatal("the suspend removed no routes")
	}

	if err := b.Resume(context.Background()); err != nil {
		t.Fatalf("resuming: %v", err)
	}
	added, _ := fake.snapshot()
	if len(added) == 0 {
		t.Fatal("the resume installed no routes")
	}
	if got := len(b.Snapshot().Routes); got != 2 {
		t.Fatalf("a resumed backend reports %d routes, want the two splits", got)
	}
}

func TestResumeWithoutADefaultRouteReportsNoBypass(t *testing.T) {
	b, fake := monitorBackend(t)

	if err := b.Suspend(context.Background()); err != nil {
		t.Fatalf("suspending: %v", err)
	}
	lost := movedTable()
	lost.Defaults = nil
	fake.setTable(lost)
	if err := b.Resume(context.Background()); !errors.Is(err, ErrNoBypass) {
		t.Fatalf("a resume on a machine without a default route = %v, want ErrNoBypass", err)
	}
}
