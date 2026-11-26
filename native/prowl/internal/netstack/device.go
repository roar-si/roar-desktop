package netstack

import (
	"errors"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"roar.app/prowl/internal/tun"

	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

// Device is the tunnel as the netstack consumes it: whole IP packets in and
// out, with the buffer contract internal/tun defines.
//
// *tun.Tunnel satisfies this interface. It is an interface rather than a
// concrete type because the stack's decisions — how packets enter and leave the
// protocol machinery, what counts as a drop, what a close means — are all
// testable against a packet bridge with no privileged device at all.
type Device interface {
	// Read fills bufs with packets starting at tun.Headroom and reports each
	// packet's length in sizes. It blocks until at least one packet is ready
	// and returns tun.ErrClosed once the device is closed.
	Read(bufs [][]byte, sizes []int) (int, error)
	// Write hands packets to the device. Each packet starts at
	// tun.Headroom in its buffer.
	Write(packets [][]byte) error
	// Name is the interface's name, for diagnostics.
	Name() string
	// MTU is the largest packet the device can carry.
	MTU() (int, error)
	// Events reports the device's link changes. The netstack does not act on
	// them; re-homing routes and sockets on a network change is
	// internal/netmon's business.
	Events() <-chan tun.Event
	// Close closes the device and unblocks a waiting Read.
	Close() error
}

// readBatch is how many packets one device read can return. The tunnel reads in
// batches to amortize the per-call cost of a ring buffer; eight is enough to
// drain a burst without holding megabytes of buffers idle.
const readBatch = 8

// readErrorBackoff is how long the read loop waits after a device read failed
// without being a close, so a misbehaving device cannot spin the loop.
const readErrorBackoff = time.Millisecond

// deviceEndpoint is the stack's view of the tunnel: a raw-IP link endpoint with
// no link-layer header, one direction reading the device into the stack and the
// other writing the stack's packets back to the device.
//
// It is a raw endpoint in gVisor's sense: ARPHardwareType none, an empty link
// address, and a maximum header length of zero. That is not a shortcut — a TUN
// device genuinely has no link header, and declaring one would make the stack
// reserve bytes that then had to be filled with something.
type deviceEndpoint struct {
	device   Device
	counters *counters

	// mtu is written once at Open and re-read through an atomic so SetMTU can
	// honor the interface without a lock on the packet path.
	mtu atomic.Uint32

	mu sync.RWMutex
	// dispatcher is the stack's packet sink. Attach installs it when the NIC
	// is created and RemoveNIC clears it; a nil dispatcher means the stack is
	// gone and nothing more may be delivered.
	dispatcher stack.NetworkDispatcher
	// started is whether the read loop is running. Attach alone does not start
	// it — Open starts it once every address and forwarder is in place, so a
	// packet can never reach a half-built stack.
	started bool
	// done is closed when the read loop exits.
	done chan struct{}
}

// newDeviceEndpoint builds the endpoint. The MTU is read from the device by the
// caller (Open), which has already validated it.
func newDeviceEndpoint(device Device, mtu int, counters *counters) *deviceEndpoint {
	ep := &deviceEndpoint{
		device:   device,
		counters: counters,
		done:     make(chan struct{}),
	}
	ep.mtu.Store(uint32(mtu))
	return ep
}

// start launches the read loop. It is idempotent and does nothing if the stack
// has not attached its dispatcher yet.
func (e *deviceEndpoint) start() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.started || e.dispatcher == nil {
		return
	}
	e.started = true
	go e.readLoop()
}

// readLoop moves packets from the device into the stack until the stack is gone
// or the device closes.
func (e *deviceEndpoint) readLoop() {
	defer close(e.done)

	bufs := make([][]byte, readBatch)
	sizes := make([]int, readBatch)
	for i := range bufs {
		// The buffer must hold any packet the device can produce; a smaller
		// buffer is the caller's error, and the device would refuse the read.
		bufs[i] = make([]byte, tun.Headroom+tun.MaxPacketSize)
	}

	for {
		e.mu.RLock()
		dispatcher := e.dispatcher
		e.mu.RUnlock()
		if dispatcher == nil {
			return
		}

		count, err := e.device.Read(bufs, sizes)
		if err != nil {
			if e.isClosed(err) {
				return
			}
			e.counters.readErrors.Add(1)
			// A persistent read error must not spin the CPU. The device's
			// contract is to block, so an immediate error is a misbehaving
			// device; backing off keeps the loop alive for a close to land.
			select {
			case <-e.done:
				return
			case <-time.After(readErrorBackoff):
			}
			continue
		}

		for i := 0; i < count; i++ {
			packet := bufs[i][tun.Headroom : tun.Headroom+sizes[i]]
			protocol, ok := networkProtocol(packet)
			if !ok {
				// The tunnel refuses non-IP reads, so reaching here means the
				// Device implementation delivered out of contract. Skip the
				// packet and count it; the stack must never see it.
				e.counters.malformed.Add(1)
				continue
			}
			// The payload is copied by NewPacketBuffer, so the read buffer is
			// free for the next read while the stack still holds this packet.
			pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{
				Payload: buffer.MakeWithData(packet),
			})
			dispatcher.DeliverNetworkPacket(protocol, pkt)
			pkt.DecRef()
			e.counters.bytesIn.Add(int64(sizes[i]))
			e.counters.packetsIn.Add(1)
		}
	}
}

// isClosed reports whether a read error means the loop should end: either this
// package closed the stack, or the device itself closed.
func (e *deviceEndpoint) isClosed(err error) bool {
	if e.isDetached() {
		return true
	}
	if errors.Is(err, tun.ErrClosed) || errors.Is(err, os.ErrClosed) || errors.Is(err, net.ErrClosed) {
		return true
	}
	return false
}

// isDetached reports whether the stack has removed this endpoint.
func (e *deviceEndpoint) isDetached() bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.dispatcher == nil
}

// networkProtocol identifies a whole IP packet by its version nibble, which is
// the first thing on the wire for both families. A packet too short to hold an
// IP header of its family is not an IP packet.
func networkProtocol(packet []byte) (tcpip.NetworkProtocolNumber, bool) {
	if len(packet) < 1 {
		return 0, false
	}
	switch packet[0] >> 4 {
	case 4:
		if len(packet) < header.IPv4MinimumSize {
			return 0, false
		}
		return header.IPv4ProtocolNumber, true
	case 6:
		if len(packet) < header.IPv6MinimumSize {
			return 0, false
		}
		return header.IPv6ProtocolNumber, true
	default:
		return 0, false
	}
}

/* ───────────── The stack.LinkEndpoint contract ───────────── */

// MTU implements stack.LinkEndpoint.MTU.
func (e *deviceEndpoint) MTU() uint32 { return e.mtu.Load() }

// SetMTU implements stack.NetworkLinkEndpoint.SetMTU. The stack updates an
// endpoint's MTU when the caller reports one through the stack; the tunnel's
// MTU is set when it opens and does not change, so a write here is stored and
// nothing else.
func (e *deviceEndpoint) SetMTU(mtu uint32) { e.mtu.Store(mtu) }

// MaxHeaderLength implements stack.LinkEndpoint.MaxHeaderLength. A TUN carries
// raw IP, so the stack reserves nothing for a link header.
func (*deviceEndpoint) MaxHeaderLength() uint16 { return 0 }

// LinkAddress implements stack.LinkEndpoint.LinkAddress. A point-to-point
// tunnel has no hardware address.
func (*deviceEndpoint) LinkAddress() tcpip.LinkAddress { return "" }

// SetLinkAddress implements stack.NetworkLinkEndpoint.SetLinkAddress.
func (*deviceEndpoint) SetLinkAddress(tcpip.LinkAddress) {}

// Capabilities implements stack.LinkEndpoint.Capabilities. No offloads: the
// stack computes and verifies every checksum itself, which is slower and
// exactly right — the packets this endpoint writes are handed to an operating
// system that will validate them again.
func (*deviceEndpoint) Capabilities() stack.LinkEndpointCapabilities { return 0 }

// ARPHardwareType implements stack.LinkEndpoint.ARPHardwareType. None means the
// stack skips neighbor discovery and writes packets for any destination
// straight to the device, which is what a point-to-point tunnel is.
func (*deviceEndpoint) ARPHardwareType() header.ARPHardwareType { return header.ARPHardwareNone }

// AddHeader implements stack.LinkEndpoint.AddHeader. There is no link header to
// add.
func (*deviceEndpoint) AddHeader(*stack.PacketBuffer) {}

// ParseHeader implements stack.LinkEndpoint.ParseHeader. There is no link
// header to parse.
func (*deviceEndpoint) ParseHeader(*stack.PacketBuffer) bool { return true }

// Attach implements stack.LinkEndpoint.Attach. It records the dispatcher and
// nothing else: the read loop starts when Open calls start, after the stack is
// fully configured, and stops when RemoveNIC passes nil.
func (e *deviceEndpoint) Attach(dispatcher stack.NetworkDispatcher) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.dispatcher = dispatcher
}

// IsAttached implements stack.LinkEndpoint.IsAttached.
func (e *deviceEndpoint) IsAttached() bool { return !e.isDetached() }

// Wait implements stack.LinkEndpoint.Wait. It returns immediately, like every
// queue-free endpoint; Stack.Close waits on the read loop itself.
func (*deviceEndpoint) Wait() {}

// Close implements stack.LinkEndpoint.Close. The stack calls it when the NIC is
// removed. The device belongs to the Stack, which closes it once, in order,
// after the stack itself is closed.
func (*deviceEndpoint) Close() {}

// SetOnCloseAction implements stack.LinkEndpoint.SetOnCloseAction. There is no
// resource this endpoint frees asynchronously.
func (*deviceEndpoint) SetOnCloseAction(func()) {}

// WritePackets implements stack.LinkEndpoint.WritePackets: the reply direction.
// Every packet the stack produces arrives here and is written to the tunnel.
//
// Each packet is copied into a buffer with the tunnel's headroom, and the whole
// batch is handed to the device in one write. A failed write drops the whole
// batch and is counted — a tunnel is a best-effort link, and the stack's
// retransmissions are the recovery.
func (e *deviceEndpoint) WritePackets(pkts stack.PacketBufferList) (int, tcpip.Error) {
	e.mu.RLock()
	detached := e.dispatcher == nil
	e.mu.RUnlock()
	if detached {
		return 0, &tcpip.ErrClosedForSend{}
	}

	batch := make([][]byte, 0, pkts.Len())
	var bytes int64
	for _, pkt := range pkts.AsSlice() {
		view := pkt.ToView()
		packet := make([]byte, tun.Headroom+view.Size())
		copy(packet[tun.Headroom:], view.AsSlice())
		batch = append(batch, packet)
		bytes += int64(view.Size())
	}
	if len(batch) == 0 {
		return 0, nil
	}

	if err := e.device.Write(batch); err != nil {
		// Every packet in the batch was refused. Count them as dropped, not as
		// written; a fabricated success count would hide a broken device.
		e.counters.dropped.Add(int64(len(batch)))
		if e.isDetached() {
			return 0, &tcpip.ErrClosedForSend{}
		}
		return 0, &tcpip.ErrAborted{}
	}

	e.counters.bytesOut.Add(bytes)
	e.counters.packetsOut.Add(int64(len(batch)))
	return len(batch), nil
}
