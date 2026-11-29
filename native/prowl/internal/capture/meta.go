package capture

import (
	"encoding/json"
)

// Source names where a captured packet came from. The tunnel's own packets
// are "tunnel"; the upstream socket tee synthesises "upstream" packets for the
// daemon's own connections, which bypass the tunnel; the device packet source
// reports "device" for packets read off a network interface or loopback.
const (
	SourceTunnel   = "tunnel"
	SourceUpstream = "upstream"
	SourceDevice   = "device"
)

// PacketMeta is what the daemon knew about a packet at the moment it was
// captured. It travels in the packet block's comment, which is what makes a
// capture file self-describing: an analyst reading the pcapng — or the daemon
// reading its own file back — sees the flow the packet belonged to and the
// process behind it without re-deriving the join.
type PacketMeta struct {
	// FlowID is the flow the packet belonged to. Empty when the packet had no
	// flow — a packet the tunnel carried before its flow registered, an
	// upstream packet, or a device packet.
	FlowID string
	// PID is the process the flow was attributed to. Zero while attribution
	// is unresolved.
	PID int
	// Protocol is the packet's own classification: tcp, udp, dns, quic or
	// icmp. Empty when the packet was too short to classify.
	Protocol string
	// Source is where the packet came from: tunnel, upstream or device.
	Source string
	// LocalPort is the daemon socket's own local port on an upstream packet;
	// the control plane joins upstream packets to their flow through it and
	// the flow-finished event's upstream local port.
	LocalPort int
}

// comment renders the meta as the EPB comment option's JSON. Only what is
// known is written: a packet with nothing beyond its direction gets no
// comment at all, because epb_flags already carries the direction.
func (m PacketMeta) comment(direction Direction) string {
	if m.FlowID == "" && m.PID == 0 && m.Protocol == "" && m.Source == "" && m.LocalPort == 0 {
		return ""
	}
	data, err := json.Marshal(commentJSON{
		FlowID:    m.FlowID,
		Protocol:  m.Protocol,
		Direction: direction.String(),
		PID:       m.PID,
		Source:    m.Source,
		LocalPort: m.LocalPort,
	})
	if err != nil {
		return ""
	}
	return string(data)
}

type commentJSON struct {
	FlowID    string `json:"flowId,omitempty"`
	Protocol  string `json:"protocol,omitempty"`
	Direction string `json:"direction"`
	PID       int    `json:"pid,omitempty"`
	Source    string `json:"source,omitempty"`
	LocalPort int    `json:"localPort,omitempty"`
}

// parseComment reads one packet's comment back. A comment this daemon did not
// write — another tool's note on a shared file — decodes to a zero meta, and
// the packet keeps its decoded facts without an invented join.
func parseComment(comment string) PacketMeta {
	if comment == "" {
		return PacketMeta{}
	}
	var parsed commentJSON
	if err := json.Unmarshal([]byte(comment), &parsed); err != nil {
		return PacketMeta{}
	}
	if parsed.Direction != "" && parsed.Direction != Inbound.String() && parsed.Direction != Outbound.String() {
		return PacketMeta{}
	}
	return PacketMeta{
		FlowID:    parsed.FlowID,
		Protocol:  parsed.Protocol,
		PID:       parsed.PID,
		Source:    parsed.Source,
		LocalPort: parsed.LocalPort,
	}
}
