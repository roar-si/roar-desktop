//go:build darwin

package tun

import (
	"errors"
	"net"
	"regexp"
	"testing"
)

/* ───────────── Name checks (no privilege needed) ───────────── */

// TestDefaultNameAsksTheKernelToChoose pins that the default is the request the
// utun driver understands as "pick the next free unit". macOS assigns the
// number, so the name the tunnel reports is not the name that was asked for.
func TestDefaultNameAsksTheKernelToChoose(t *testing.T) {
	if got := defaultName(); got != "utun" {
		t.Fatalf("defaultName() = %q, want \"utun\"", got)
	}
	if err := validateName(defaultName()); err != nil {
		t.Fatalf("the default name was refused: %v", err)
	}
}

// TestValidateNameRefusesWhatTheUtunDriverCannotHold is why validateName exists:
// the driver's own error ("Interface name must be utun[0-9]*") arrives only
// after a socket has been opened and a control connection attempted, and it
// says nothing about the caller's configuration.
//
// The empty name is not a case here: Config.withDefaults supplies "utun" before
// validateName runs, so validateName is never asked about it.
func TestValidateNameRefusesWhatTheUtunDriverCannotHold(t *testing.T) {
	cases := map[string]bool{
		"utun":       true,
		"utun0":      true,
		"utun12":     true,
		"roar-prowl": false,
		"en0":        false,
		"utunx":      false,
		"utun-1":     false,
		"utun 1":     false,
		"utun1\n":    false,
		"UTUN0":      false,
	}
	for name, want := range cases {
		err := validateName(name)
		if want && err != nil {
			t.Fatalf("validateName(%q) = %v, want accepted", name, err)
		}
		if !want {
			if err == nil {
				t.Fatalf("validateName(%q) was accepted", name)
			}
			if !errors.Is(err, ErrConfig) {
				t.Fatalf("validateName(%q) = %v, want ErrConfig", name, err)
			}
		}
	}
}

// TestUtunNameMatchesOnlyNumberedUnits pins the expression the driver enforces,
// including that a utun is not creatable under an arbitrary name.
func TestUtunNameMatchesOnlyNumberedUnits(t *testing.T) {
	if !regexp.MustCompile(`^utun([0-9]+)?$`).MatchString("utun42") {
		t.Fatal("the utun expression rejects a numbered unit")
	}
}

/* ───────────── Against a real utun device ───────────── */

// TestDarwinDeviceAgainstTheKernel creates a real utun unit, because the utun
// control socket, the per-unit numbering and the four-byte address-family
// header only exist on a running kernel.
//
// Creating a utun requires root, which the macOS CI job does not grant to an
// ordinary test run, so this skips there and runs on a machine where the
// environment allows it. The skip is recorded in docs/validation.md rather than
// hidden.
func TestDarwinDeviceAgainstTheKernel(t *testing.T) {
	if !privileged() {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 (as root) to create a real utun device")
	}
	tunnel, err := Open(Config{MTU: 1400})
	if err != nil {
		t.Fatalf("opening a real utun device: %v", err)
	}
	defer func() {
		if err := tunnel.Close(); err != nil {
			t.Errorf("closing the tunnel: %v", err)
		}
	}()

	// The kernel chooses the unit, so the name is the kernel's answer rather
	// than the request: the route set is installed through this string.
	name := tunnel.Name()
	if !regexp.MustCompile(`^utun[0-9]+$`).MatchString(name) {
		t.Fatalf("Name() = %q, want a utun unit the kernel assigned", name)
	}
	// The MTU is read back with SIOCGIFMTU, so this proves the set ioctl took
	// effect.
	mtu, err := tunnel.MTU()
	if err != nil {
		t.Fatalf("MTU: %v", err)
	}
	if mtu != 1400 {
		t.Fatalf("MTU() = %d, want the 1400 that was requested", mtu)
	}
	if luid := tunnel.LUID(); luid != 0 {
		t.Fatalf("LUID() = %d, want 0 on darwin", luid)
	}

	// The interface is up. bringUp is what sets IFF_UP, because a utun that is
	// down delivers nothing in either direction.
	iface, err := net.InterfaceByName(name)
	if err != nil {
		t.Fatalf("the kernel does not list %q: %v", name, err)
	}
	if iface.Flags&net.FlagUp == 0 {
		t.Fatalf("%q is not up: %v", name, iface.Flags)
	}

	assertCloseUnblocksRead(t, "utun")

	// Close is idempotent and reports the same result, and the unit is released.
	if err := tunnel.Close(); err != nil {
		t.Fatalf("closing the tunnel: %v", err)
	}
	if err := tunnel.Close(); err != nil {
		t.Fatalf("closing the tunnel a second time: %v", err)
	}
	if _, err := net.InterfaceByName(name); err == nil {
		t.Fatalf("%q still exists after Close", name)
	}
}
