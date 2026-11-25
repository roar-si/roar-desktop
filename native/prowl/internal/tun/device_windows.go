//go:build windows

package tun

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/sys/windows"
	wgtun "golang.zx2c4.com/wireguard/tun"
)

// defaultName is the Wintun adapter's cosmetic name, which is what a person
// sees in the Windows network UI and in `Get-NetAdapter`.
func defaultName() string { return "Roar Prowl" }

// adapterNameMax is Wintun's own limit on the adapter name, in UTF-16 code
// units including the terminating NUL.
const adapterNameMax = 128

// validateName refuses a name Wintun cannot hold.
func validateName(name string) error {
	if len(name) >= adapterNameMax-1 {
		return fmt.Errorf("%w: adapter name %q is longer than %d characters", ErrConfig, name, adapterNameMax-1)
	}
	if strings.ContainsRune(name, 0) {
		return fmt.Errorf("%w: adapter name contains a NUL", ErrConfig)
	}
	return nil
}

// newDevice creates the tunnel.
//
// Wintun creates the adapter as an always-connected, administratively up
// interface, so unlike Linux and macOS there is nothing to bring up here. What
// there is to do is prove the driver can be loaded at all: a missing or
// misplaced wintun.dll is the common deployment defect, and it must be reported
// as ErrUnavailable with the placement the installer guarantees, not as an
// opaque load error from a library a person cannot see.
func newDevice(config Config) (device, error) {
	present, err := wintunPresent()
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	if !present {
		return nil, missingWintunError()
	}
	dev, err := wgtun.CreateTUN(config.Name, config.MTU)
	if err != nil {
		return nil, classifyCreateError(config.Name, err)
	}
	actual, err := dev.Name()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("tun: reading the name of the created adapter: %w", err)
	}
	if actual == "" {
		_ = dev.Close()
		return nil, fmt.Errorf("%w: the platform created an adapter with no name", ErrMalformed)
	}
	return dev, nil
}

// wintunPresent probes for wintun.dll with the same search the library uses
// (LOAD_LIBRARY_SEARCH_APPLICATION_DIR|LOAD_LIBRARY_SEARCH_SYSTEM32), so this
// answers the question the library will ask rather than a different one.
//
// The probe exists because the library's own answer is not attributable: its
// loader wraps a failure as a plain "Unable to load library" message, and a
// missing DLL arrives as ERROR_MOD_NOT_FOUND from a syscall the loader does not
// expose. Loading is idempotent, so the library's later load costs nothing, and
// the handle is deliberately left open for the process's lifetime.
func wintunPresent() (bool, error) {
	const (
		loadLibrarySearchApplicationDir = 0x00000200
		loadLibrarySearchSystem32       = 0x00000800
	)
	module, err := windows.LoadLibraryEx("wintun.dll", 0, loadLibrarySearchApplicationDir|loadLibrarySearchSystem32)
	if err == nil {
		return module != 0, nil
	}
	// Not found is an answer, not a failure of the probe. Anything else — a
	// corrupt image, a dependency that would not load — is reported as what it
	// is, because "not installed" would send an operator to the wrong fix.
	if errors.Is(err, windows.ERROR_MOD_NOT_FOUND) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
		return false, nil
	}
	return false, fmt.Errorf("loading wintun.dll: %w", err)
}

// missingWintunError names the deployment defect and the fix.
func missingWintunError() error {
	return fmt.Errorf("%w: wintun.dll was not found; the installer places the signed Wintun runtime beside roar-prowl.exe", ErrUnavailable)
}

// classifyCreateError turns the library's error into the one the engine maps to
// a status code, and adds the remediation an administrator needs.
func classifyCreateError(name string, err error) error {
	switch {
	// A DLL that loaded but could not satisfy the adapter call is the same
	// deployment defect as a missing one: the runtime beside the daemon is the
	// wrong one, and the adapter cannot be created until it is replaced.
	case errors.Is(err, windows.ERROR_MOD_NOT_FOUND), errors.Is(err, windows.ERROR_PROC_NOT_FOUND):
		return fmt.Errorf("%w: creating %q: %w; the wintun.dll beside roar-prowl.exe is not the signed Wintun runtime", ErrUnavailable, name, err)
	case errors.Is(err, windows.ERROR_ACCESS_DENIED):
		return fmt.Errorf("%w: creating %q: %w; the daemon must run as LocalSystem, which the service definition sets", ErrPrivilege, name, err)
	case errors.Is(err, windows.ERROR_ALREADY_EXISTS):
		// Wintun reuses an adapter with the same name, so this is the driver's
		// own refusal rather than the ordinary shared-adapter case.
		return fmt.Errorf("%w: creating %q: %w; an adapter with that name already exists", ErrConfig, name, err)
	case errors.Is(err, windows.ERROR_DRIVER_BLOCKED), errors.Is(err, windows.ERROR_NOT_SUPPORTED):
		return fmt.Errorf("%w: creating %q: %w; this machine's driver signature enforcement rejected the Wintun driver", ErrUnavailable, name, err)
	}
	return fmt.Errorf("tun: creating %q: %w", name, err)
}
