package netstack

import (
	"fmt"
	"net"
	"net/netip"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/waiter"
)

// TCPHandler receives each intercepted TCP connection attempt.
//
// It runs on its own goroutine — one per attempt, spawned by the forwarder —
// and may block for as long as the caller needs. The handler owns the request
// from here on: it must eventually call Accept or Reject, because an abandoned
// request holds the forwarder's in-flight slot and the client retransmits its
// SYN forever.
type TCPHandler func(request *TCPRequest)

// TCPRequest is one connection attempt a client made through the tunnel.
//
// The destination is where the client actually sent the SYN — the original
// destination, extracted from the forwarder's connection identifier and not
// from any header the flow layer might have rewritten. The source is the
// client's own address and port.
type TCPRequest struct {
	// Source is who is connecting.
	Source netip.AddrPort
	// Destination is where they are connecting: the original destination.
	Destination netip.AddrPort

	request *tcp.ForwarderRequest
}

// Accept completes the client's handshake and returns the connection.
//
// The handshake is the client's SYN, this stack's SYN-ACK and the client's
// ACK — and it happens here, not at the moment the SYN arrived. That ordering
// is the point: a caller that must dial the real upstream first (the plan's
// dial-before-handshake rule) accepts only after the dial succeeded, so an
// unreachable destination surfaces to the application as a real connection
// failure instead of as a connection that opens and dies.
//
// On failure the client is reset, so it never believes a connection exists.
func (r *TCPRequest) Accept() (net.Conn, error) {
	var queue waiter.Queue
	endpoint, err := r.request.CreateEndpoint(&queue)
	if err != nil {
		r.request.Complete(true)
		return nil, fmt.Errorf("netstack: completing the handshake: %w", tcpipError(err))
	}
	// Complete releases the forwarder's in-flight slot. It must happen after
	// CreateEndpoint even on success: without it the slot stays held until the
	// process exits, and a later connection that reuses the same 4-tuple is
	// silently swallowed. No reset is sent — the connection is established.
	r.request.Complete(false)
	return gonet.NewTCPConn(&queue, endpoint), nil
}

// Reject refuses the attempt and resets the client. An application that is
// refused at the tunnel sees a connection reset, which is the truth: this
// stack declined it, for whatever reason the caller decided.
func (r *TCPRequest) Reject() {
	r.request.Complete(true)
}

// handleTCPRequest is the forwarder's callback. It adapts the gVisor request
// into the package's own boundary and hands it to the handler.
func (s *Stack) handleTCPRequest(request *tcp.ForwarderRequest) {
	id := request.ID()
	source, sourceOK := addrPort(id.RemoteAddress, id.RemotePort)
	destination, destinationOK := addrPort(id.LocalAddress, id.LocalPort)
	if !sourceOK || !destinationOK {
		// A connection identifier without a usable address pair cannot be
		// relayed anywhere; refusing is the only honest answer.
		request.Complete(true)
		return
	}
	handler := s.config.TCP
	if handler == nil {
		request.Complete(true)
		return
	}
	handler(&TCPRequest{
		Source:      source,
		Destination: destination,
		request:     request,
	})
}

// addrPort converts the stack's address and port into the netip form the rest
// of the daemon uses.
func addrPort(address tcpip.Address, port uint16) (netip.AddrPort, bool) {
	addr, ok := netAddr(address)
	if !ok {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(addr, port), true
}

// netAddr converts the stack's address into a netip.Addr. IPv4 addresses are
// carried as four bytes; an IPv4 address inside an IPv6 frame is normalized to
// its four-byte form so callers compare one shape.
func netAddr(address tcpip.Address) (netip.Addr, bool) {
	switch address.Len() {
	case 4:
		return netip.AddrFrom4(address.As4()), true
	case 16:
		addr := netip.AddrFrom16(address.As16())
		if v4 := addr.Unmap(); v4.Is4() {
			return v4, true
		}
		return addr, true
	default:
		return netip.Addr{}, false
	}
}
