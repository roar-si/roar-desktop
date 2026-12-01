package routes

import (
	"errors"
	"net/netip"
)

// ErrNoInterface reports that a route names an interface the machine no longer
// has. Removing an interface removes its routes with it on every platform, so a
// Delete that finds the interface gone has nothing left to do: that is the
// state a crashed daemon's tunnel leaves, and the one doctor --fix cleans up.
var ErrNoInterface = errors.New("routes: the interface does not exist")

// AssignTunnelAddresses (address_windows.go, address_linux.go,
// address_darwin.go) gives the host side of the tunnel the addresses the
// operating system needs before it will route through it.
//
// Windows and macOS select a route only through an interface they can take a
// source address from: an unaddressed Wintun adapter or utun is skipped, and
// the /1 splits then steer nothing — traffic keeps leaving through the
// machine's default route. Each prefix is the host's half of a point-to-point
// link whose other half the daemon's protocol stack holds, so the kernel
// answers only for the host's own address, and everything else it routes into
// the tunnel stays the stack's to terminate.
//
// The addresses live on the interface and disappear with it, so there is
// nothing to journal: a crashed daemon's tunnel takes them away. An address
// the interface already has is not an error.

// TunnelHostAddress is the host's half of the point-to-point link whose other
// half, stack, the protocol stack holds: the next address in the same prefix.
// For the stack's 198.18.0.1/30 the host is 198.18.0.2/30.
func TunnelHostAddress(stack netip.Prefix) netip.Prefix {
	return netip.PrefixFrom(stack.Addr().Next(), stack.Bits())
}

// PointToPointPeer is the address at the other end of a point-to-point prefix
// from host: the previous host address when there is one, else the next. For
// the host's 198.18.0.2/30 it is 198.18.0.1, the protocol stack's address.
func PointToPointPeer(host netip.Prefix) netip.Addr {
	address := host.Addr().Unmap()
	network := host.Masked().Addr()
	if previous := address.Prev(); previous.IsValid() && host.Masked().Contains(previous) && previous != network {
		return previous
	}
	return address.Next()
}
