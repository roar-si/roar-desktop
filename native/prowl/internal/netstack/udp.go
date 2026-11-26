package netstack

import (
	"net/netip"

	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"
)

// UDPHandler receives each new UDP session.
//
// UDP has no handshake to gate on, so a session begins with the datagram that
// created it: the stack has already queued that datagram in the session's
// connection before the handler runs. The handler runs on its own goroutine and
// may block; the packet path that created the session never waits for it.
type UDPHandler func(session *UDPSession)

// UDPSession is one UDP exchange through the tunnel, identified by its 5-tuple.
//
// The stack creates exactly one session per 5-tuple: the first datagram on a
// tuple creates it and every later datagram on the same tuple is delivered into
// the session by the stack's own demuxer, without another handler call. A relay
// therefore keys its upstream socket on the session and reads and writes
// datagrams until the tuple goes idle.
//
// Conn is the connected form of the session. Reading returns one datagram at a
// time, from the client the session belongs to; writing sends one datagram to
// that client, with the original destination as its source address — the same
// spoofing a TCP reply uses.
type UDPSession struct {
	// Source is who sent the first datagram.
	Source netip.AddrPort
	// Destination is where they sent it: the original destination.
	Destination netip.AddrPort
	// Conn is the session's connected datagram connection.
	Conn *gonet.UDPConn
}

// handleUDPDatagram is the UDP forwarder's callback. It runs on the packet path
// — the read loop's goroutine — so it creates the session immediately and hands
// it to the handler on a fresh goroutine rather than ever blocking the loop.
//
// Returning false would make the stack answer the datagram with an ICMP
// port-unreachable; that is exactly right for a stack with no handler, and
// never right after a session was created, so the only path that returns false
// is the one where no session could be built.
func (s *Stack) handleUDPDatagram(request *udp.ForwarderRequest) bool {
	id := request.ID()
	source, sourceOK := addrPort(id.RemoteAddress, id.RemotePort)
	destination, destinationOK := addrPort(id.LocalAddress, id.LocalPort)
	handler := s.config.UDP
	if !sourceOK || !destinationOK || handler == nil {
		return false
	}

	var queue waiter.Queue
	endpoint, err := request.CreateEndpoint(&queue)
	if err != nil {
		// The tuple could not be registered — for example the port manager
		// refused the bind. An ICMP port-unreachable is the honest reply.
		return false
	}
	go handler(&UDPSession{
		Source:      source,
		Destination: destination,
		Conn:        gonet.NewUDPConn(&queue, endpoint),
	})
	return true
}
