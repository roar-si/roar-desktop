//go:build linux

package tun

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
	wgtun "golang.zx2c4.com/wireguard/tun"
)

// cloneDevicePath is the kernel's TUN multiplexer. Opening it and issuing
// TUNSETIFF creates or attaches to the named interface.
const cloneDevicePath = "/dev/net/tun"

// defaultName is what the interface is called in `ip link` and in the machine's
// network UI. It is short, unmistakably ours, and inside the kernel's
// IFNAMSIZ-1 limit.
func defaultName() string { return "roar-prowl" }

// validateName refuses a name the kernel's TUNSETIFF would refuse, so the
// caller gets ErrConfig instead of an errno.
func validateName(name string) error {
	if len(name) >= unix.IFNAMSIZ {
		return fmt.Errorf("%w: interface name %q is longer than %d bytes", ErrConfig, name, unix.IFNAMSIZ-1)
	}
	if strings.ContainsAny(name, " \t\n") {
		// The kernel's own rules are looser, but such a name cannot be written
		// into a route, a unit file or a capture path without quoting, and
		// quoting it in four places is four chances to get it wrong.
		return fmt.Errorf("%w: interface name %q contains whitespace", ErrConfig, name)
	}
	return nil
}

// newDevice creates the tunnel and brings it up.
//
// TUNSETIFF (inside the library) creates the interface but leaves it
// administratively down, and the kernel drops a packet in either direction
// while a link is down, so bring-up is part of creating the device rather than
// something a caller may forget.
//
// Nothing else is configured here. The backend gives the interface the host's
// half of the point-to-point link whose other half the protocol stack holds
// (routes.AssignTunnelAddresses) — one address, so the kernel answers only for
// that address and every other destination it routes into the tunnel stays
// the stack's to terminate — and steers traffic into it with the /1 splits.
func newDevice(config Config) (device, error) {
	name := config.Name
	// The library reports a missing multiplexer as a plain message rather than
	// an errno, so the check that produces the precise cause is done here.
	if _, err := os.Stat(cloneDevicePath); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: %s does not exist, so this kernel was built without CONFIG_TUN", ErrUnavailable, cloneDevicePath)
		}
		return nil, fmt.Errorf("%w: reading %s: %w", ErrUnavailable, cloneDevicePath, err)
	}
	dev, err := wgtun.CreateTUN(name, config.MTU)
	if err != nil {
		return nil, classifyCreateError(name, err)
	}
	// A failure from here on must not leave a half-configured interface
	// behind. Closing the device destroys the interface the kernel created for
	// this process.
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
// a status code, and adds the remediation an operator needs. It never guesses:
// the errno is matched exactly, and anything unrecognised is reported unchanged
// rather than labelled.
func classifyCreateError(name string, err error) error {
	switch {
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		return fmt.Errorf("%w: creating %q: %w; the daemon needs CAP_NET_ADMIN, which the systemd unit grants", ErrPrivilege, name, err)
	case errors.Is(err, syscall.EBUSY):
		// TUNSETIFF answers EBUSY when the name is already held by a persistent
		// interface or by another process.
		return fmt.Errorf("%w: creating %q: %w; the interface name is already in use", ErrConfig, name, err)
	case errors.Is(err, syscall.ENODEV):
		return fmt.Errorf("%w: creating %q: %w; the kernel has no TUN driver loaded", ErrUnavailable, name, err)
	}
	return fmt.Errorf("tun: creating %q: %w", name, err)
}

// datagramSocket is the socket every link ioctl in this file uses. SIOCGIFFLAGS
// and SIOCSIFFLAGS work on any socket; a datagram one needs no privilege of its
// own to open.
func datagramSocket(purpose string) (int, error) {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return -1, fmt.Errorf("tun: opening a socket to %s: %w", purpose, err)
	}
	return fd, nil
}

// linkFlags reads one interface's flags with SIOCGIFFLAGS.
func linkFlags(fd int, name string) (uint16, error) {
	ifreq, err := unix.NewIfreq(name)
	if err != nil {
		return 0, fmt.Errorf("%w: %q: %w", ErrConfig, name, err)
	}
	if err := unix.IoctlIfreq(fd, unix.SIOCGIFFLAGS, ifreq); err != nil {
		return 0, fmt.Errorf("tun: reading the link flags of %q: %w", name, err)
	}
	return ifreq.Uint16(), nil
}

// bringUp makes the interface administratively up, which the kernel requires
// before it accepts or delivers a packet on it. An interface that is already up
// is left alone, so a restart in place is not an error and does not clear flags
// someone else set.
func bringUp(name string) error {
	fd, err := datagramSocket("bring the interface up")
	if err != nil {
		return err
	}
	defer unix.Close(fd)

	flags, err := linkFlags(fd, name)
	if err != nil {
		return err
	}
	if flags&unix.IFF_UP != 0 {
		return nil
	}
	ifreq, err := unix.NewIfreq(name)
	if err != nil {
		return fmt.Errorf("%w: %q: %w", ErrConfig, name, err)
	}
	// The whole flag word is written back, so any other flag the interface
	// carries survives.
	ifreq.SetUint16(flags | unix.IFF_UP)
	if err := unix.IoctlIfreq(fd, unix.SIOCSIFFLAGS, ifreq); err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			return fmt.Errorf("%w: bringing %q up: %w", ErrPrivilege, name, err)
		}
		return fmt.Errorf("tun: bringing %q up: %w", name, err)
	}
	return nil
}
