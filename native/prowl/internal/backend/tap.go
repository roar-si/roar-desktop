package backend

import (
	"roar.app/prowl/internal/capture"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/tun"
)

// PacketTap receives a copy of every packet that crosses the tunnel, and of
// every packet the daemon's own upstream sockets carry and the device source
// reads. The capture recorder is the production implementation. Tap must not
// block and must not retain the slice: the tunnel reuses its buffers, and the
// tee that produces upstream packets reuses its headers.
type PacketTap interface {
	Tap(direction capture.Direction, packet []byte, meta capture.PacketMeta)
}

// tappedDevice is the tunnel as the protocol stack sees it when a tap is
// configured: every packet the host sends into the tunnel and every packet the
// stack writes back passes through the tap first. The stack's own contract is
// unchanged — this is the same Device, observed.
//
// Each packet is also joined, in the tap's own words, to the flow it belongs
// to: a light read of the packet's own headers gives the 5-tuple, the flow
// table answers with the flow's id, and the flow carries whatever process it
// has been attributed to. The join is what the packet block's comment
// records, so the capture file is self-describing.
type tappedDevice struct {
	netstack.Device
	tap   PacketTap
	flows *flow.Manager
}

// tapDevice wraps device with tap, or returns it unchanged without one. The
// flow table is optional: a packet read before its flow registered, or in a
// build without attribution, is captured without a comment's join rather than
// guessed into one.
func tapDevice(device netstack.Device, tap PacketTap, flows *flow.Manager) netstack.Device {
	if tap == nil {
		return device
	}
	return &tappedDevice{Device: device, tap: tap, flows: flows}
}

// Read reads from the tunnel and taps each packet the host sent.
func (d *tappedDevice) Read(bufs [][]byte, sizes []int) (int, error) {
	count, err := d.Device.Read(bufs, sizes)
	for i := 0; i < count && i < len(bufs) && i < len(sizes); i++ {
		end := tun.Headroom + sizes[i]
		if sizes[i] <= 0 || end > len(bufs[i]) {
			continue
		}
		d.tap.Tap(capture.Outbound, bufs[i][tun.Headroom:end], d.meta(capture.Outbound, bufs[i][tun.Headroom:end]))
	}
	return count, err
}

// Write taps each packet the stack is about to hand the host, then writes the
// batch.
//
// The tap comes first because a device may rewrite a batch in place as it
// writes it — Linux's offload path coalesces segments into the first buffer —
// so after the write the buffers no longer hold the packets the stack
// produced. A packet the device then refuses is still in the capture, and the
// tunnel's drop counter says the batch was refused.
func (d *tappedDevice) Write(packets [][]byte) error {
	for _, packet := range packets {
		if len(packet) > tun.Headroom {
			ip := packet[tun.Headroom:]
			d.tap.Tap(capture.Inbound, ip, d.meta(capture.Inbound, ip))
		}
	}
	return d.Device.Write(packets)
}

// meta builds the comment a tunnel packet carries: the flow behind the
// packet's own 5-tuple, that flow's process, and the packet's protocol. A
// packet whose tuple the table does not know — an ICMP echo, a datagram whose
// session already ended — is recorded without a join, never with a wrong one.
func (d *tappedDevice) meta(direction capture.Direction, packet []byte) capture.PacketMeta {
	meta := capture.PacketMeta{Source: capture.SourceTunnel, Protocol: capture.ClassifyProtocol(packet)}
	if d.flows == nil {
		return meta
	}
	key, ok := flowKeyOf(direction, packet)
	if !ok {
		return meta
	}
	handle := d.flows.Lookup(key)
	if handle == nil {
		return meta
	}
	if handle.Announced() {
		meta.FlowID = handle.ID
	}
	meta.PID = handle.Process().PID
	return meta
}

// flowKeyOf reads a packet's transport header into the flow table's key. The
// client is the host's own endpoint — the source of an outbound packet, the
// destination of an inbound one — and the server is the other end.
func flowKeyOf(direction capture.Direction, packet []byte) (flow.Key, bool) {
	protocol, source, destination, ok := capture.ReadEndpoints(packet)
	if !ok || (protocol != ipc.TransportTCP && protocol != ipc.TransportUDP) {
		return flow.Key{}, false
	}
	client, server := source, destination
	if direction == capture.Inbound {
		client, server = destination, source
	}
	protocolName := ipc.ProtoTCP
	if protocol == ipc.TransportUDP {
		protocolName = ipc.ProtoUDP
	}
	return flow.Key{Protocol: protocolName, Client: client, Server: server}, true
}
