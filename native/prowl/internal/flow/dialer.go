package flow

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"syscall"
	"time"
)

// Dialer dials the daemon's upstream sockets.
//
// Every upstream socket is bound to the machine's pre-existing default-route
// interface before it connects. That is what keeps the daemon from
// intercepting itself: the route set steers everything into the tunnel, and a
// socket that followed the routing table would carry its own traffic back into
// the stack that is relaying it. Binding also keeps a full-tunnel VPN carrying
// the upstream traffic — the tunnel's routes claim the routing table, but a
// bound socket does not consult it.
//
// The interface comes from the routing table read at start: Interface is its
// name (what the routes report) and Index its index (what Windows and macOS
// socket options take). Linux binds by name. An unbound Dialer — zero
// Interface, zero Index — dials by the routing table like any other socket,
// which is what tests use against loopback and what a backend must never use
// in production.
type Dialer struct {
	// Interface is the bypass interface's name. Empty means no binding.
	Interface string
	// Index is the bypass interface's index. Zero means no binding on
	// platforms that bind by index.
	Index int
	// Timeout bounds one dial. Zero means DefaultDialTimeout.
	Timeout time.Duration
}

// dialTimeout is the timeout this dialer applies.
func (d *Dialer) dialTimeout() time.Duration {
	if d.Timeout > 0 {
		return d.Timeout
	}
	return DefaultDialTimeout
}

// Dial opens one upstream TCP connection to destination.
//
// The timeout applies to the whole dial — DNS-less, since the caller dials an
// address the tunnel already resolved by delivering a packet to it — and a
// dial that outlives it fails with a deadline error. Failing is the point:
// dial-before-handshake turns an unreachable destination into a reset for the
// client, and the reset must arrive while the application still considers the
// connection attempt young.
func (d *Dialer) Dial(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	return d.dial(ctx, "tcp", destination)
}

// DialDatagram opens one upstream UDP socket connected to destination. The
// connected form means every Write sends to the original destination and every
// Read receives from it, which is the shape the datagram relay wants.
func (d *Dialer) DialDatagram(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	return d.dial(ctx, "udp", destination)
}

// dial is the one dial both transports go through.
func (d *Dialer) dial(ctx context.Context, network string, destination netip.AddrPort) (net.Conn, error) {
	if !destination.IsValid() || destination.Port() == 0 {
		return nil, fmt.Errorf("%w: the destination %q is not a usable address", ErrConfig, destination.String())
	}
	if ctx == nil {
		ctx = context.Background()
	}
	timeout := d.dialTimeout()
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	dialer := &net.Dialer{}
	if d.bound() {
		// The socket family matches the destination's: Go dials an IPv4
		// literal on an AF_INET socket, so the option picked here is the one
		// the socket will carry.
		ipv6 := destination.Addr().Is6() && !destination.Addr().Is4In6()
		dialer.Control = func(network, address string, conn syscall.RawConn) error {
			return bindToInterface(conn, ipv6, d.Interface, d.Index)
		}
	}

	conn, err := dialer.DialContext(ctx, network, destination.String())
	if err != nil {
		if d.bound() {
			return nil, fmt.Errorf("flow: dialling %s via %s: %w", destination, d.Interface, err)
		}
		return nil, fmt.Errorf("flow: dialling %s: %w", destination, err)
	}
	return conn, nil
}

// bound reports whether this dialer pins its sockets to an interface.
func (d *Dialer) bound() bool { return d.Interface != "" || d.Index > 0 }

// ResolveInterface is the index of the named interface, as the platform
// numbers them. The backend resolves the bypass interface once at start, so a
// dial carries no name lookup on its path.
func ResolveInterface(name string) (int, error) {
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return 0, fmt.Errorf("flow: finding the bypass interface %q: %w", name, err)
	}
	return iface.Index, nil
}
