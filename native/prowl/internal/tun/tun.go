// Package tun owns the operating system's tunnel device and presents it as one
// interface that behaves identically on every supported platform.
//
// The device itself comes from golang.zx2c4.com/wireguard/tun, which already
// encodes the Wintun, utun and /dev/net/tun mechanics correctly. This package
// owns the decisions the rest of the daemon depends on:
//
//   - Whole IP packets only. The caller never sees a virtio_net_hdr (Linux) or
//     an address-family header (macOS); each platform's framing is absorbed
//     here, and a buffer that does not begin an IP packet is refused rather than
//     forwarded as though it were one.
//
//   - One headroom constant, on every platform. Every buffer handed to Read or
//     Write keeps its first Headroom bytes unused. Linux writes its virtio
//     header there and macOS its address-family header; asking for the same
//     bytes everywhere is what lets the netstack keep one set of buffers. The
//     requirement is checked here, before the device is touched, instead of
//     panicking inside another package's slice expression.
//
//   - A blocking Read that Close unblocks. A read loop ends by seeing
//     ErrClosed, whatever error the platform's file descriptor happens to
//     produce, because this package is the only thing that closes the device.
//
//   - Typed refusals and no stand-ins. ErrConfig, ErrPrivilege, ErrUnavailable,
//     ErrMalformed and ErrClosed tell the engine to answer E_INVALID_ARGUMENT,
//     E_NO_PRIVILEGE, E_TUN or E_STOPPED without matching on an error string. A
//     device that could not be created is reported; it is never replaced by a
//     fake one, because a daemon that silently relays nowhere is worse than one
//     that refuses to start.
package tun

import (
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"sync/atomic"

	wgtun "golang.zx2c4.com/wireguard/tun"
)

// Headroom is the number of bytes every buffer passed to Read or Write must
// leave unused at its front.
//
// It is the largest requirement of any platform, not an average: Linux writes a
// ten-byte virtio_net_hdr in front of each packet and refuses a write whose
// offset is smaller, macOS writes a four-byte address-family header, and
// Windows needs none at all. Sixteen is a round number above both, so one
// constant is correct everywhere and a caller cannot write a program that works
// on one platform and panics on another.
//
// The payload of the packet therefore starts at buf[Headroom], and a packet
// buffer must be at least Headroom+1 bytes long.
const Headroom = 16

// MaxPacketSize is the largest IP packet a device can hand over in one call.
// Linux's own read buffer is a virtio header plus this, and Wintun's ring
// admits no larger frame.
const MaxPacketSize = 65535

// DefaultMTU is the MTU a tunnel gets when the caller names none. It leaves
// eighty bytes inside a 1500-byte Ethernet payload for the outer headers a
// full-tunnel path can add, and it matches Wintun's own default so Windows
// behaves the same whether or not an MTU was requested.
const DefaultMTU = 1420

// MinMTU is the smallest MTU accepted. Below 576 (the IPv4 minimum a host must
// accept) an interface cannot carry a legitimate packet that is too large to
// fragment, so a smaller value is a configuration mistake rather than a choice.
const MinMTU = 576

// MaxMTU is the largest MTU accepted. An IP packet cannot exceed MaxPacketSize,
// and an MTU above that would promise a frame the device cannot deliver.
const MaxMTU = MaxPacketSize

// ErrConfig is a configuration this package will not act on: an out-of-range
// MTU, an interface name the platform cannot create, or a buffer that breaks
// the headroom contract. The engine answers E_INVALID_ARGUMENT.
var ErrConfig = errors.New("tun: invalid configuration")

// ErrPrivilege means the platform would create the device but this process may
// not. It is distinct from ErrUnavailable because an operator fixes one by
// granting the capability and the other by installing a driver, and because the
// engine answers E_NO_PRIVILEGE rather than E_TUN.
var ErrPrivilege = errors.New("tun: the process lacks the privilege to create a device")

// ErrUnavailable means this machine cannot offer a tunnel at all: no
// /dev/net/tun, no utun control device, or no wintun.dll beside the daemon.
var ErrUnavailable = errors.New("tun: this machine has no usable tunnel device")

// ErrMalformed means the device produced something that is not an IP packet.
// It can only happen if the buffer contract was broken, and it is reported
// rather than dropped so the defect is named where it happened.
var ErrMalformed = errors.New("tun: the device did not produce an IP packet")

// ErrClosed means the tunnel was closed, including every read that was waiting
// on it. It is the signal a read loop exits on.
var ErrClosed = errors.New("tun: the tunnel is closed")

// Event is one device notification. It is the TUN library's type so that Events
// hands the device's own channel through: translating it would need a goroutine
// that exists only to forward a value once a link change.
type Event = wgtun.Event

// The events a device reports.
const (
	EventUp        = wgtun.EventUp
	EventDown      = wgtun.EventDown
	EventMTUUpdate = wgtun.EventMTUUpdate
)

// Config is what the caller asks for. A zero field means the default, so
// Config{} is a valid tunnel on every platform.
type Config struct {
	// Name is the interface name. Empty means DefaultName, which is what a
	// person sees in the platform's network UI.
	Name string
	// MTU is the device's MTU. Zero means DefaultMTU.
	MTU int
}

// withDefaults fills in the platform defaults a zero Config leaves out.
func (c Config) withDefaults() Config {
	if c.Name == "" {
		c.Name = defaultName()
	}
	if c.MTU == 0 {
		c.MTU = DefaultMTU
	}
	return c
}

// validate refuses a configuration before the device is created. The name rules
// are the platform's (validateName), because "utun7" is a device on macOS and
// an ordinary name elsewhere.
//
// There is no empty-name rule because withDefaults has already replaced one: a
// zero Config is a valid tunnel on every platform, and a check that a caller
// cannot reach would only be run by a caller who cannot reach it.
func (c Config) validate() error {
	if c.MTU < MinMTU || c.MTU > MaxMTU {
		return fmt.Errorf("%w: MTU %d is outside %d..%d", ErrConfig, c.MTU, MinMTU, MaxMTU)
	}
	return validateName(c.Name)
}

// device is the platform's TUN implementation as this package uses it.
// golang.zx2c4.com/wireguard/tun implements it on every supported platform, and
// tests inject their own instead of requiring a privileged device.
type device interface {
	Read(bufs [][]byte, sizes []int, offset int) (int, error)
	Write(bufs [][]byte, offset int) (int, error)
	Name() (string, error)
	MTU() (int, error)
	Events() <-chan wgtun.Event
	Close() error
}

// creator builds the platform's device. It is a parameter of open so a test can
// exercise every decision in this package without a tunnel or a privilege.
type creator func(Config) (device, error)

// Tunnel is an open TUN device carrying whole IP packets.
type Tunnel struct {
	device device
	name   string

	// closed is set before the device is closed, so a read that the close
	// interrupts is reported as ErrClosed rather than as whatever the platform's
	// file descriptor happens to say.
	closed    atomic.Bool
	closeOnce sync.Once
	closeErr  error
}

// Open creates the tunnel.
//
// On Linux and macOS the caller must hold the privilege the platform requires
// (CAP_NET_ADMIN, or root); on Windows the daemon must run as the service's
// LocalSystem account. A device that is created but cannot report its name or
// MTU is closed again before the error is returned, so a failed Open leaves
// nothing behind.
func Open(config Config) (*Tunnel, error) {
	return open(config, newDevice)
}

func open(config Config, create creator) (*Tunnel, error) {
	config = config.withDefaults()
	if err := config.validate(); err != nil {
		return nil, err
	}
	dev, err := create(config)
	if err != nil {
		return nil, err
	}
	if dev == nil {
		return nil, fmt.Errorf("%w: the platform returned no device", ErrUnavailable)
	}
	// The name comes from the device, not from the request: macOS assigns the
	// utun unit itself, so Config{Name: "utun"} can produce "utun7" and the
	// route set has to use the name that exists.
	name, err := dev.Name()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("tun: reading the device name: %w", err)
	}
	if name == "" {
		_ = dev.Close()
		return nil, fmt.Errorf("%w: the platform created a device with no name", ErrMalformed)
	}
	mtu, err := dev.MTU()
	if err != nil {
		_ = dev.Close()
		return nil, fmt.Errorf("tun: reading the device MTU: %w", err)
	}
	if mtu < MinMTU || mtu > MaxMTU {
		_ = dev.Close()
		return nil, fmt.Errorf("%w: the device reports MTU %d", ErrMalformed, mtu)
	}
	return &Tunnel{device: dev, name: name}, nil
}

// Name is the interface's name as the operating system assigned it.
func (t *Tunnel) Name() string { return t.name }

// MTU is the device's current MTU. It is read from the device rather than
// remembered, because EventMTUUpdate may have changed it since Open.
func (t *Tunnel) MTU() (int, error) {
	if t.closed.Load() {
		return 0, ErrClosed
	}
	mtu, err := t.device.MTU()
	if err != nil {
		if t.closed.Load() {
			return 0, ErrClosed
		}
		return 0, fmt.Errorf("tun: reading the MTU of %s: %w", t.name, err)
	}
	return mtu, nil
}

// LUID is the Windows interface instance ID, and zero on platforms that have
// none. Route installation on Windows is keyed by LUID rather than by name,
// because a Wintun adapter's cosmetic name is not its network alias.
func (t *Tunnel) LUID() uint64 {
	if withLUID, ok := t.device.(interface{ LUID() uint64 }); ok {
		return withLUID.LUID()
	}
	return 0
}

// Events reports the device's link changes. The channel is closed when the
// tunnel is closed.
func (t *Tunnel) Events() <-chan Event { return t.device.Events() }

// Read reads as many packets as the device has ready into bufs, one per
// element, leaving the first Headroom bytes of each unused. It writes each
// packet's length into the matching element of sizes and returns how many
// packets it filled. len(sizes) must be at least len(bufs).
//
// It blocks until a packet arrives. Close is what makes it return, and the
// error is then ErrClosed. A buffer must be at least Headroom+1 bytes long, and
// should be Headroom+MaxPacketSize so a full-size frame fits.
func (t *Tunnel) Read(bufs [][]byte, sizes []int) (int, error) {
	if err := checkReadBuffers(bufs, sizes); err != nil {
		return 0, err
	}
	if t.closed.Load() {
		return 0, ErrClosed
	}
	count, err := t.device.Read(bufs, sizes, Headroom)
	if err != nil {
		if t.closed.Load() || errors.Is(err, os.ErrClosed) || errors.Is(err, net.ErrClosed) {
			return 0, ErrClosed
		}
		return 0, fmt.Errorf("tun: reading from %s: %w", t.name, err)
	}
	if count < 0 || count > len(bufs) {
		return 0, fmt.Errorf("%w: %s reported %d packets into %d buffers", ErrMalformed, t.name, count, len(bufs))
	}
	for index := 0; index < count; index++ {
		if err := checkReadPacket(bufs[index], sizes[index]); err != nil {
			return 0, err
		}
	}
	return count, nil
}

// Write writes packets to the device. Each element is a complete IP packet
// whose first Headroom bytes are unused, exactly as Read produced it.
//
// A write is best-effort at the ring level: a full ring drops the packets it
// cannot take, which is what a link layer does, and no platform reports a
// trustworthy per-packet success count. The error therefore says the batch
// could not be handed to the device at all; it does not mean every packet was
// delivered, and a zero error does not guarantee it either.
func (t *Tunnel) Write(packets [][]byte) error {
	if len(packets) == 0 {
		return fmt.Errorf("%w: no packets to write", ErrConfig)
	}
	for index, packet := range packets {
		if err := checkWritePacket(packet); err != nil {
			return fmt.Errorf("%w (packet %d)", err, index)
		}
	}
	if t.closed.Load() {
		return ErrClosed
	}
	if _, err := t.device.Write(packets, Headroom); err != nil {
		if t.closed.Load() || errors.Is(err, os.ErrClosed) || errors.Is(err, net.ErrClosed) {
			return ErrClosed
		}
		return fmt.Errorf("tun: writing to %s: %w", t.name, err)
	}
	return nil
}

// WritePacket writes one IP packet given without headroom, copying it into a
// buffer that has some. It is the form a diagnostic or a test uses; the netstack
// uses Write, which needs no copy.
//
// Read has no matching form because the packet has to land in a buffer the
// caller owns anyway; give Read the headroom and it needs no copy either.
func (t *Tunnel) WritePacket(packet []byte) error {
	buf := make([]byte, Headroom+len(packet))
	copy(buf[Headroom:], packet)
	return t.Write([][]byte{buf})
}

// Close closes the device and unblocks every read waiting on it. It is
// idempotent: the device is closed once, and every call reports the same error.
func (t *Tunnel) Close() error {
	t.closeOnce.Do(func() {
		// Set closed first: a read that is already inside the device must
		// observe this and report ErrClosed, not the platform's own error.
		t.closed.Store(true)
		t.closeErr = t.device.Close()
	})
	return t.closeErr
}

// checkReadBuffers refuses a read the device cannot fill before it is called.
func checkReadBuffers(bufs [][]byte, sizes []int) error {
	if len(bufs) == 0 {
		return fmt.Errorf("%w: no buffers to read into", ErrConfig)
	}
	if len(sizes) < len(bufs) {
		return fmt.Errorf("%w: %d sizes for %d buffers", ErrConfig, len(sizes), len(bufs))
	}
	for index, buf := range bufs {
		if len(buf) <= Headroom {
			return fmt.Errorf("%w: read buffer %d is %d bytes; it needs more than the %d bytes of headroom", ErrConfig, index, len(buf), Headroom)
		}
	}
	return nil
}

// checkReadPacket validates one packet the device reported. A device that
// produced something other than an IP packet is malformed; this package's
// caller did nothing wrong.
func checkReadPacket(buf []byte, size int) error {
	if size <= 0 || size > len(buf)-Headroom {
		return fmt.Errorf("%w: a packet of %d bytes does not fit a buffer with %d bytes of payload room", ErrMalformed, size, len(buf)-Headroom)
	}
	if err := checkVersion(buf[Headroom:]); err != nil {
		return fmt.Errorf("%w (%w)", ErrMalformed, err)
	}
	return nil
}

// checkWritePacket validates one packet the caller handed over. Here a buffer
// whose headroom was not left unused is the caller's contract violation rather
// than a malformed device result, so both failures are ErrConfig.
func checkWritePacket(buf []byte) error {
	if len(buf) <= Headroom {
		return fmt.Errorf("%w: a write buffer is %d bytes; it needs more than the %d bytes of headroom", ErrConfig, len(buf), Headroom)
	}
	if err := checkVersion(buf[Headroom:]); err != nil {
		return fmt.Errorf("%w (%w)", ErrConfig, err)
	}
	return nil
}

// versionError is the one diagnosis both directions produce.
type versionError struct{ version byte }

func (e versionError) Error() string {
	return fmt.Sprintf("the packet at offset %d has IP version nibble %d, so the buffer's first %d bytes were not left unused", Headroom, e.version, Headroom)
}

// checkVersion refuses anything whose first byte is not an IP version. A
// tunnel carries IP or nothing, so a frame that is not IP names a broken buffer
// contract here rather than in the protocol stack.
func checkVersion(payload []byte) error {
	switch version := payload[0] >> 4; version {
	case 4, 6:
		return nil
	default:
		return versionError{version: version}
	}
}
