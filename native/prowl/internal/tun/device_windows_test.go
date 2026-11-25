//go:build windows

package tun

import (
	"errors"
	"strings"
	"testing"
)

/* ───────────── Name checks (no privilege needed) ───────────── */

// TestDefaultNameIsWhatTheUserSeesInTheNetworkUI pins the adapter's display
// name, which is the string Get-NetAdapter shows and the one support
// instructions refer to.
func TestDefaultNameIsWhatTheUserSeesInTheNetworkUI(t *testing.T) {
	if got := defaultName(); got != "Roar Prowl" {
		t.Fatalf("defaultName() = %q, want \"Roar Prowl\"", got)
	}
	if err := validateName(defaultName()); err != nil {
		t.Fatalf("the default name was refused: %v", err)
	}
}

// TestValidateNameRefusesWhatWintunCannotHold is why validateName exists: the
// adapter name is a UTF-16 buffer with a fixed size, and an over-long name is
// truncated or rejected inside the driver, where the caller cannot see it.
//
// The empty name is accepted here because it never reaches the driver: Config's
// default replaces it with defaultName before validateName runs.
func TestValidateNameRefusesWhatWintunCannotHold(t *testing.T) {
	cases := map[string]bool{
		"Roar Prowl":                          true,
		"Roar Prowl 2":                        true,
		"A":                                   true,
		"":                                    true,
		strings.Repeat("a", adapterNameMax-2): true,
		strings.Repeat("a", adapterNameMax-1): false,
		strings.Repeat("a", adapterNameMax):   false,
		"has\x00a NUL":                        false,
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

/* ───────────── Driver presence ───────────── */

// TestAMissingWintunIsUnavailableNotAPanic proves the deployment defect a
// person actually hits — wintun.dll not beside roar-prowl.exe — is reported as
// ErrUnavailable with the placement the installer guarantees, and never as an
// opaque load error or, worse, a nil device that looks ready.
//
// The DLL may be present on a developer machine or a packaged install; the test
// then creates and closes a real adapter, because a silent skip would hide a
// working path as easily as a missing one.
func TestAMissingWintunIsUnavailableNotAPanic(t *testing.T) {
	tunnel, err := Open(Config{MTU: DefaultMTU})
	if err == nil {
		t.Cleanup(func() {
			if err := tunnel.Close(); err != nil {
				t.Errorf("closing the adapter: %v", err)
			}
		})
		if tunnel.Name() == "" {
			t.Fatal("a created adapter has no name")
		}
		if mtu, err := tunnel.MTU(); err != nil {
			t.Fatalf("MTU: %v", err)
		} else if mtu != DefaultMTU {
			t.Fatalf("MTU() = %d, want %d", mtu, DefaultMTU)
		}
		if tunnel.LUID() == 0 {
			t.Fatal("LUID() = 0, but a Wintun adapter has one and route installation is keyed by it")
		}
		return
	}
	// It failed. On a machine with no driver that is the expected answer; on a
	// privileged one it is the privilege answer. Both must be typed.
	switch {
	case errors.Is(err, ErrUnavailable):
		// The message must name what to install and where, because the library's
		// own error ("Unable to load library") does not.
		for _, want := range []string{"wintun.dll", "roar-prowl.exe"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("the unavailable error does not mention %q: %v", want, err)
			}
		}
	case errors.Is(err, ErrPrivilege):
		// Running unprivileged is not a defect in this package: the service
		// definition is what makes it LocalSystem.
		t.Logf("wintun.dll is present and this process is unprivileged: %v", err)
	default:
		t.Fatalf("opening an adapter = %v, want ErrUnavailable or ErrPrivilege", err)
	}
}
