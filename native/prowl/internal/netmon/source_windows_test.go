//go:build windows

package netmon

import (
	"context"
	"testing"
)

// powerEvent is the whole power-broadcast mapping, and it is the only part of
// the power window a test can pin without suspending the machine.
func TestWindowsPowerEventMapping(t *testing.T) {
	cases := []struct {
		msg    uintptr
		wParam uintptr
		kind   Kind
		ok     bool
	}{
		{wmPowerBroadcast, pbtApmSuspend, KindSleep, true},
		{wmPowerBroadcast, pbtApmResumeAutomatic, KindWake, true},
		{wmPowerBroadcast, pbtApmResumeSuspend, KindWake, true},
		{wmPowerBroadcast, 99, KindInterface, false}, // an unknown broadcast
		{0x0219, pbtApmSuspend, KindInterface, false},
	}
	for _, c := range cases {
		kind, ok := powerEvent(c.msg, c.wParam)
		if ok != c.ok || (ok && kind != c.kind) {
			t.Errorf("powerEvent(0x%x, %d) = (%s, %v), want (%s, %v)", c.msg, c.wParam, kind, ok, c.kind, c.ok)
		}
	}
}

// The notifications are registered for real: registering needs no privilege,
// and the test proves the handles the system hands back survive a clean
// cancel. No event is asserted — making the system change an interface or a
// route needs the privilege this suite does not have, and the monitor's
// decisions over whatever arrives are covered by the platform-independent
// tests.
func TestWindowsSourceRegistersAndCancels(t *testing.T) {
	source, err := newSource()
	if err != nil {
		t.Fatalf("registering the change notifications: %v", err)
	}
	if source.Events(context.Background()) == nil {
		t.Fatal("the source carries no event channel")
	}
	if err := source.Close(); err != nil {
		t.Fatalf("closing the source: %v", err)
	}
	if err := source.Close(); err != nil {
		t.Fatalf("closing the source twice: %v", err)
	}
}

func TestWindowsSourceRegistersTwice(t *testing.T) {
	first, err := newSource()
	if err != nil {
		t.Fatalf("the first registration: %v", err)
	}
	defer first.Close()
	second, err := newSource()
	if err != nil {
		t.Fatalf("a second registration must not disturb the first: %v", err)
	}
	defer second.Close()
}
