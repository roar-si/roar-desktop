// Package netstack runs the user-space TCP/IP stack that owns the tunnel's
// protocol handling.
//
// The daemon relays whole IP packets between the tunnel (internal/tun) and the
// outside world, but a tunnel carries packets addressed to every destination on
// the internet, not to the daemon. The stack is what turns those packets into
// connections: it accepts a TCP SYN addressed to any host, completes the
// handshake as that host, and hands the established connection to the caller
// together with the original destination it was addressed to. UDP datagrams
// become per-5-tuple sessions the same way. The caller relays the accepted
// flows to real upstream sockets; how it dials, times out and binds them is
// internal/flow's business, not this package's.
//
// Two properties make transparent interception possible, and both are enabled
// here rather than being the caller's concern:
//
//   - Promiscuous mode. A packet to 93.184.216.34 is addressed to neither the
//     daemon nor the tunnel's own address, so the stack would silently discard
//     it without promiscuous mode. The forwarders would never see a SYN.
//
//   - Spoofing. The stack's reply to that SYN comes from 93.184.216.34 — an
//     address the tunnel does not own. Spoofing is what lets an endpoint exist
//     on an address that was never assigned to the interface, and it is why the
//     applications behind the tunnel believe they are talking to the real host.
//
// The tunnel's addresses are this package's to assign, because they are the
// addresses the stack is reachable on: one IPv4 and one IPv6, defaulted to
// space that is never routed on the public internet (the benchmarking range
// 198.18.0.0/15 and a unique-local address carrying Roar's name). Applications
// never send packets to them on purpose; their role is to give the stack an
// identity for its own control traffic and a source address where the platform
// requires one.
//
// The reply direction of the device is also owned here. Every packet the stack
// produces — SYN-ACKs, data, FINs, ICMP errors — leaves through the link
// endpoint this package builds around the Device, which writes it back to the
// tunnel so the operating system hands it to the application that sent the
// original packet.
package netstack

import (
	"errors"
	"fmt"
	"net/netip"
	"sync"
	"sync/atomic"

	"roar.app/prowl/internal/tun"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv6"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/icmp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
)

// DefaultAddress and DefaultAddress6 are the tunnel's addresses when Config
// leaves them unset.
//
// The IPv4 address sits in the RFC 2544 benchmarking range, which is reserved
// and never routed on the public internet, so a real destination cannot collide
// with it. The IPv6 address is a unique-local address whose middle bits spell
// Roar's name (0x726f 0x6172 = "roar"), chosen so a device that carries several
// tunnels — Roar's and a VPN's — is diagnosable at a glance.
var (
	DefaultAddress  = netip.MustParsePrefix("198.18.0.1/30")
	DefaultAddress6 = netip.MustParsePrefix("fd00:726f:6172::1/64")
)

// nicID is the stack's one interface. The stack has exactly one NIC because a
// tunnel is exactly one interface; an id of 1 makes stack traces and gVisor's
// own counters readable.
const nicID tcpip.NICID = 1

// tcpipError converts a gVisor error into an ordinary error.
//
// gVisor's tcpip.Error is not a Go error — it carries isError and a String
// method rather than Error — so it cannot be wrapped with %w directly. What
// survives the boundary is the message; a caller that needs to match a specific
// gVisor error type does so before converting.
func tcpipError(err tcpip.Error) error {
	if err == nil {
		return nil
	}
	return errors.New(err.String())
}

// maxTCPInFlight is the number of TCP connection attempts the stack will hold
// for the caller at once. A dial-before-handshake backend holds each request
// while it dials upstream, so this bounds the SYN backlog the forwarder keeps
// before the flow layer's own bounds apply. A request beyond the limit is
// dropped and the client retransmits, which is what any congested listener
// does.
const maxTCPInFlight = 1024

// ErrConfig is a configuration or device this package will not act on.
var ErrConfig = errors.New("netstack: invalid configuration")

// Config is what the caller asks for. A zero Address means the default, so
// Config{} with no handlers is a stack that refuses every flow — useful only
// where a refused flow is the desired behavior.
type Config struct {
	// Address is the tunnel's IPv4 address and prefix length. Zero means
	// DefaultAddress.
	Address netip.Prefix
	// Address6 is the tunnel's IPv6 address and prefix length. Zero means
	// DefaultAddress6.
	Address6 netip.Prefix
	// TCP receives each intercepted TCP connection attempt. It runs on its own
	// goroutine and may block. Every request must eventually be accepted or
	// rejected, or the forwarder's in-flight slot and the client's
	// retransmissions are leaked. Nil rejects every attempt with a RST.
	TCP TCPHandler
	// UDP receives each new UDP session, one per 5-tuple. It runs on its own
	// goroutine and may block; the session's first datagram is already queued
	// in the session, so a slow consumer loses nothing. Nil discards datagrams
	// with an ICMP port-unreachable reply.
	UDP UDPHandler
}

// withDefaults fills in the addresses a zero Config leaves out.
func (c Config) withDefaults() Config {
	if !c.Address.IsValid() {
		c.Address = DefaultAddress
	}
	if !c.Address6.IsValid() {
		c.Address6 = DefaultAddress6
	}
	return c
}

// validate refuses a configuration before the stack is built.
func (c Config) validate() error {
	if err := validateAddress(c.Address, 4); err != nil {
		return err
	}
	return validateAddress(c.Address6, 6)
}

// validateAddress refuses an address of the wrong family or the unspecified
// address. The tunnel needs one usable address per family. An interface address
// normally has bits set below its prefix — 198.18.0.1/30 is a host in the
// 198.18.0.0/30 network — so host bits are not a defect and are not checked.
func validateAddress(prefix netip.Prefix, family int) error {
	if !prefix.IsValid() {
		return fmt.Errorf("%w: the address prefix is not valid", ErrConfig)
	}
	addr := prefix.Addr()
	if family == 4 && !addr.Is4() {
		return fmt.Errorf("%w: %s is not an IPv4 address", ErrConfig, addr)
	}
	if family == 6 && !addr.Is6() {
		return fmt.Errorf("%w: %s is not an IPv6 address", ErrConfig, addr)
	}
	if addr.IsUnspecified() {
		return fmt.Errorf("%w: the tunnel address may not be the unspecified address", ErrConfig)
	}
	return nil
}

// Stats is what has happened to the tunnel's traffic so far. The counters are
// the netstack's own view — packets the link endpoint injected upward and
// packets the stack wrote downward — which the Backend reports alongside the
// device's own counts.
type Stats struct {
	// BytesIn and PacketsIn count packets read from the device and delivered
	// into the stack.
	BytesIn   int64
	PacketsIn int64
	// BytesOut and PacketsOut count packets the stack wrote to the device.
	BytesOut   int64
	PacketsOut int64
	// Dropped counts packets the device would not take, including the rest of
	// a batch after a failed write.
	Dropped int64
	// Malformed counts device reads that produced something other than an IP
	// packet. The tunnel itself refuses those, so a nonzero count means the
	// Device implementation broke its contract.
	Malformed int64
	// ReadErrors counts failed device reads other than a clean close.
	ReadErrors int64
}

// Stack is a running protocol stack over one tunnel device.
//
// Open starts the packet path immediately; flows are handed to the handlers in
// Config as they arrive. Close stops it all: no further packets are read, the
// stack's endpoints are closed, and the device is closed last so a read blocked
// inside it returns.
type Stack struct {
	config Config
	device Device

	stack *stack.Stack
	ep    *deviceEndpoint

	tcpForwarder *tcp.Forwarder
	udpForwarder *udp.Forwarder

	counters counters

	closeOnce sync.Once
	closeErr  error
}

// Open builds the stack over device and starts relaying.
//
// The device must be open and will be closed by Stack.Close — from the moment
// Open succeeds, the stack owns it. On failure the device is left open for the
// caller to close or reuse, because a failure here is a construction failure,
// not a torn-down relay.
//
// The read loop starts only after the addresses, promiscuous mode, spoofing and
// forwarders are all in place, so a packet can never arrive at a half-built
// stack.
func Open(config Config, device Device) (*Stack, error) {
	config = config.withDefaults()
	if err := config.validate(); err != nil {
		return nil, err
	}
	mtu, err := device.MTU()
	if err != nil {
		return nil, fmt.Errorf("netstack: reading the device MTU: %w", err)
	}
	if mtu < tun.MinMTU || mtu > tun.MaxMTU {
		return nil, fmt.Errorf("%w: the device reports MTU %d, outside %d..%d", ErrConfig, mtu, tun.MinMTU, tun.MaxMTU)
	}

	s := &Stack{config: config, device: device}
	s.stack = stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, ipv6.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol, icmp.NewProtocol4, icmp.NewProtocol6},
	})

	s.ep = newDeviceEndpoint(device, mtu, &s.counters)
	if err := s.stack.CreateNIC(nicID, s.ep); err != nil {
		s.stack.Close()
		return nil, fmt.Errorf("netstack: creating the interface: %w", tcpipError(err))
	}

	// Promiscuous mode first: without it the stack discards every packet whose
	// destination is not the tunnel's own address, which is nearly all of them.
	// Spoofing second: without it the handshake to an unassigned source address
	// is refused. Both fail only with an unknown-NIC error, which cannot happen
	// for the NIC just created, but a failure is fatal either way.
	if err := s.stack.SetPromiscuousMode(nicID, true); err != nil {
		s.stack.RemoveNIC(nicID)
		s.stack.Close()
		return nil, fmt.Errorf("netstack: enabling promiscuous mode: %w", tcpipError(err))
	}
	if err := s.stack.SetSpoofing(nicID, true); err != nil {
		s.stack.RemoveNIC(nicID)
		s.stack.Close()
		return nil, fmt.Errorf("netstack: enabling spoofing: %w", tcpipError(err))
	}

	// SACK is disabled in gVisor by default; every mainstream client offers it
	// and loss recovery without it is measurably worse on a tunnel.
	sack := tcpip.TCPSACKEnabled(true)
	if err := s.stack.SetTransportProtocolOption(tcp.ProtocolNumber, &sack); err != nil {
		s.stack.RemoveNIC(nicID)
		s.stack.Close()
		return nil, fmt.Errorf("netstack: enabling TCP SACK: %w", tcpipError(err))
	}

	if err := s.addAddress(config.Address, ipv4.ProtocolNumber); err != nil {
		s.stack.RemoveNIC(nicID)
		s.stack.Close()
		return nil, err
	}
	if err := s.addAddress(config.Address6, ipv6.ProtocolNumber); err != nil {
		s.stack.RemoveNIC(nicID)
		s.stack.Close()
		return nil, err
	}

	// The stack routes its own replies through the tunnel: every destination
	// is, from its point of view, the tunnel's peer. Without a default route
	// per family the handshake's route lookup fails and no connection is ever
	// completed, no matter what the forwarders do. This route describes only
	// the stack's own outgoing packets — the machine's routing table is
	// internal/routes' business.
	s.stack.AddRoute(tcpip.Route{Destination: header.IPv4EmptySubnet, NIC: nicID})
	s.stack.AddRoute(tcpip.Route{Destination: header.IPv6EmptySubnet, NIC: nicID})

	s.tcpForwarder = tcp.NewForwarder(s.stack, 0, maxTCPInFlight, s.handleTCPRequest)
	s.stack.SetTransportProtocolHandler(tcp.ProtocolNumber, s.tcpForwarder.HandlePacket)
	s.udpForwarder = udp.NewForwarder(s.stack, s.handleUDPDatagram)
	s.stack.SetTransportProtocolHandler(udp.ProtocolNumber, s.udpForwarder.HandlePacket)

	// Everything above is configuration; only now may packets flow. The read
	// loop stops when the stack removes the NIC, which Close does.
	s.ep.start()
	return s, nil
}

// addAddress assigns one tunnel address to the interface.
func (s *Stack) addAddress(prefix netip.Prefix, protocol tcpip.NetworkProtocolNumber) error {
	address := tcpip.ProtocolAddress{
		Protocol: protocol,
		AddressWithPrefix: tcpip.AddressWithPrefix{
			Address:   tcpip.AddrFromSlice(prefix.Addr().AsSlice()),
			PrefixLen: prefix.Bits(),
		},
	}
	if err := s.stack.AddProtocolAddress(nicID, address, stack.AddressProperties{}); err != nil {
		return fmt.Errorf("netstack: assigning %s: %w", prefix, tcpipError(err))
	}
	return nil
}

// Addresses is what the tunnel is reachable on, including each address's prefix
// length, in the form the backend reports and the route manager consumes.
func (s *Stack) Addresses() []string {
	return []string{s.config.Address.String(), s.config.Address6.String()}
}

// MTU is the device's MTU as the stack sized its packets to it.
func (s *Stack) MTU() uint32 { return s.ep.mtu.Load() }

// Stats snapshots the counters.
func (s *Stack) Stats() Stats {
	return s.counters.snapshot()
}

// Close stops the stack, closes the device, and reports the device's close
// error. It is idempotent.
//
// The order is the reverse of Open: no new packets are read once the NIC is
// removed, the stack's endpoints are closed so accepted flows end, and the
// device is closed last so a read blocked inside it returns ErrClosed.
func (s *Stack) Close() error {
	s.closeOnce.Do(func() {
		// Removing the NIC detaches the link endpoint, which stops the read
		// loop; a packet in flight is simply not delivered.
		s.stack.RemoveNIC(nicID)
		// Closing the stack closes every endpoint, which ends the accepted
		// flows and wakes the handlers' connections.
		s.stack.Close()
		s.closeErr = s.device.Close()
		// The read loop may still be inside the last Read; do not return until
		// it has, so a caller that reuses buffers after Close is safe.
		<-s.ep.done
	})
	return s.closeErr
}

// counters is the live form of Stats.
type counters struct {
	bytesIn    atomic.Int64
	packetsIn  atomic.Int64
	bytesOut   atomic.Int64
	packetsOut atomic.Int64
	dropped    atomic.Int64
	malformed  atomic.Int64
	readErrors atomic.Int64
}

func (c *counters) snapshot() Stats {
	return Stats{
		BytesIn:    c.bytesIn.Load(),
		PacketsIn:  c.packetsIn.Load(),
		BytesOut:   c.bytesOut.Load(),
		PacketsOut: c.packetsOut.Load(),
		Dropped:    c.dropped.Load(),
		Malformed:  c.malformed.Load(),
		ReadErrors: c.readErrors.Load(),
	}
}
