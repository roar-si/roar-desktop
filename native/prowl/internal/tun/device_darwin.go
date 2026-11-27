//go:build darwin

package tun

import (
	"errors"
	"fmt"
	"regexp"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
	wgtun "golang.zx2c4.com/wireguard/tun"
)

// defaultName asks the kernel for the next free utun unit. macOS assigns the
// number, so this is a request rather than a name: the tunnel's Name reports
// what was actually assigned.
func defaultName() string { return "utun" }

// utunName matches the only names the utun driver accepts: "utun" to let the
// kernel choose, or an explicit "utunN".
var utunName = regexp.MustCompile(`^utun([0-9]+)?$`)

// validateName refuses a name the utun driver would refuse, before the driver
// is opened. Darwin cannot create arbitrarily named interfaces at all.
func validateName(name string) error {
	if !utunName.MatchString(name) {
		return fmt.Errorf("%w: %q is not a utun name; darwin accepts \"utun\" or \"utunN\"", ErrConfig, name)
	}
	return nil
}

// newDevice creates the tunnel and brings it up.
//
// A utun is created administratively up, but the library neither configures it
// nor assigns it an address, and macOS drops traffic for an unconfigured utun.
// The address is assigned by the backend once the device exists
// (routes.AssignTunnelAddresses: the host's half of the point-to-point link
// whose other half the protocol stack holds), not here; what this function
// guarantees is that the interface exists, is up, and carries the MTU the
// caller asked for.
func newDevice(config Config) (device, error) {
	dev, err := wgtun.CreateTUN(config.Name, config.MTU)
	if err != nil {
		return nil, classifyCreateError(config.Name, err)
	}
	// A failure from here on must not leave a half-configured interface
	// behind. Closing the device destroys the utun unit the kernel allocated.
	actual, err := dev.Name()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("tun: reading the name of the created interface: %w", err)
	}
	if err := bringUp(actual); err != nil {
		_ = dev.Close()
		return nil, err
	}
	return dev, nil
}

// classifyCreateError turns the library's error into the one the engine maps to
// a status code, and adds the remediation an operator needs. Anything
// unrecognised is reported unchanged rather than labelled.
func classifyCreateError(name string, err error) error {
	switch {
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		return fmt.Errorf("%w: creating %q: %w; the daemon must run as root in its LaunchDaemon", ErrPrivilege, name, err)
	case errors.Is(err, syscall.ENODEV), errors.Is(err, syscall.EAFNOSUPPORT):
		return fmt.Errorf("%w: creating %q: %w; this kernel has no utun control device", ErrUnavailable, name, err)
	case errors.Is(err, syscall.EBUSY):
		return fmt.Errorf("%w: creating %q: %w; the named utun unit is already in use", ErrConfig, name, err)
	}
	return fmt.Errorf("tun: creating %q: %w", name, err)
}

// ifreqFlags is the layout every BSD uses for SIOCGIFFLAGS and SIOCSIFFLAGS:
// sixteen bytes of name, then the flag word, then padding to the union's size.
// It is spelled out here because x/sys exposes only the MTU ifreq for darwin.
type ifreqFlags struct {
	Name  [unix.IFNAMSIZ]byte
	Flags uint16
	_     [unix.IFNAMSIZ - 2]byte
}

// ioctlFlags issues one ifreq ioctl against the interface named in ifr. It uses
// the standard syscall package because x/sys/unix exposes only the MTU ifreq for
// darwin, and SIOCSIFFLAGS needs the flag-word layout above.
func ioctlFlags(fd int, request uint, ifr *ifreqFlags) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), uintptr(request), uintptr(unsafe.Pointer(ifr)))
	if errno != 0 {
		return errno
	}
	return nil
}

// bringUp sets IFF_UP, which macOS requires before it delivers a packet on the
// interface. An interface that is already up is left alone, so a restart in
// place does not clear flags someone else set.
func bringUp(name string) error {
	if len(name) >= unix.IFNAMSIZ {
		return fmt.Errorf("%w: %q is longer than %d bytes", ErrConfig, name, unix.IFNAMSIZ-1)
	}
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
	if err != nil {
		return fmt.Errorf("tun: opening a socket to bring the interface up: %w", err)
	}
	unix.CloseOnExec(fd)
	defer unix.Close(fd)

	var ifr ifreqFlags
	copy(ifr.Name[:], name)
	if err := ioctlFlags(fd, unix.SIOCGIFFLAGS, &ifr); err != nil {
		return fmt.Errorf("tun: reading the link flags of %q: %w", name, err)
	}
	if ifr.Flags&unix.IFF_UP != 0 {
		return nil
	}
	ifr.Flags |= unix.IFF_UP
	if err := ioctlFlags(fd, unix.SIOCSIFFLAGS, &ifr); err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			return fmt.Errorf("%w: bringing %q up: %w", ErrPrivilege, name, err)
		}
		return fmt.Errorf("tun: bringing %q up: %w", name, err)
	}
	return nil
}
