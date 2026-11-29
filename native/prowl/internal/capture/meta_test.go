package capture

import (
	"encoding/binary"
	"strings"
	"testing"
)

func TestPacketMetaCommentCarriesWhatIsKnown(t *testing.T) {
	directions := map[Direction]string{Inbound: "inbound", Outbound: "outbound"}
	for direction, name := range directions {
		meta := PacketMeta{FlowID: "tcp-17", PID: 4242, Protocol: "tcp", Source: SourceTunnel}
		comment := meta.comment(direction)
		if !strings.Contains(comment, `"flowId":"tcp-17"`) || !strings.Contains(comment, `"pid":4242`) ||
			!strings.Contains(comment, `"protocol":"tcp"`) || !strings.Contains(comment, `"direction":"`+name+`"`) {
			t.Fatalf("the comment is %s", comment)
		}
		parsed := parseComment(comment)
		if parsed.FlowID != "tcp-17" || parsed.PID != 4242 || parsed.Protocol != "tcp" {
			t.Fatalf("the comment parsed back as %+v", parsed)
		}
	}

	// A packet the daemon knows nothing about carries no comment at all, and
	// an upstream packet names its source and the daemon socket's own port.
	if empty := (PacketMeta{}).comment(Outbound); empty != "" {
		t.Fatalf("a packet with nothing to say wrote %s", empty)
	}
	upstream := PacketMeta{Source: SourceUpstream, Protocol: "udp", LocalPort: 53111}.comment(Outbound)
	parsed := parseComment(upstream)
	if parsed.Source != SourceUpstream || parsed.Protocol != "udp" || parsed.LocalPort != 53111 {
		t.Fatalf("an upstream comment parsed back as %+v", parsed)
	}
}

func TestParseCommentRefusesWhatItDidNotWrite(t *testing.T) {
	for _, comment := range []string{"", "not json", `{"direction":"sideways"}`, `{"flowId":17}`} {
		if parsed := parseComment(comment); parsed != (PacketMeta{}) {
			t.Fatalf("comment %q parsed as %+v", comment, parsed)
		}
	}
}

func TestLinkIPHeaderOffsetFindsThePacketInEveryFraming(t *testing.T) {
	datagram := []byte{0x45, 0, 0, 20}
	datagram[0] = 0x45
	// Raw: the frame is the packet.
	if offset := linkIPHeaderOffset(datagram); offset != 0 {
		t.Fatalf("a raw frame offset %d", offset)
	}
	// Ethernet, plain and with one VLAN tag.
	ethernet := append([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x08, 0x00}, datagram...)
	if offset := linkIPHeaderOffset(ethernet); offset != 14 {
		t.Fatalf("an Ethernet frame offset %d", offset)
	}
	vlan := append([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x81, 0x00, 0, 1, 0x08, 0x00}, datagram...)
	if offset := linkIPHeaderOffset(vlan); offset != 18 {
		t.Fatalf("a VLAN frame offset %d", offset)
	}
	// BSD loopback: a four-byte address family, then the datagram.
	loopback := append([]byte{2, 0, 0, 0}, datagram...)
	if offset := linkIPHeaderOffset(loopback); offset != 4 {
		t.Fatalf("a loopback frame offset %d", offset)
	}
	// Everything else is not kept.
	if offset := linkIPHeaderOffset([]byte{0, 1, 2, 3}); offset != -1 {
		t.Fatalf("a non-IP frame offset %d", offset)
	}
	arp := make([]byte, 42)
	binary.BigEndian.PutUint16(arp[12:14], 0x0806)
	if offset := linkIPHeaderOffset(arp); offset != -1 {
		t.Fatalf("an ARP frame offset %d", offset)
	}
}

func TestReadEndpointsReadsTheTupleTheDecoderAgreesWith(t *testing.T) {
	packet := []byte{
		0x45, 0, 0, 43, 0, 0, 0, 0, 64, 6, 0, 0,
		192, 0, 2, 10, 203, 0, 113, 7,
		0xd3, 0x36, 0x01, 0xbb, 0, 0, 0, 1, 0, 0, 0, 2, 0x50, 0x02, 0xff, 0xff, 0, 0, 0, 0,
		'x',
	}
	transport, source, destination, ok := ReadEndpoints(packet)
	if !ok || transport != "tcp" {
		t.Fatalf("ReadEndpoints = %q %v", transport, ok)
	}
	if source.String() != "192.0.2.10:54070" || destination.String() != "203.0.113.7:443" {
		t.Fatalf("ReadEndpoints = %s -> %s", source, destination)
	}
	// The decoder's own reading of the same packet agrees.
	decoded := DecodePacket(Outbound, 0, packet)
	if decoded.Source != source.Addr().String() || decoded.SourcePort != int(source.Port()) {
		t.Fatalf("the decoder read %s:%d", decoded.Source, decoded.SourcePort)
	}
	// A non-first fragment has addresses but no ports, and is refused.
	fragment := append([]byte(nil), packet...)
	binary.BigEndian.PutUint16(fragment[6:8], 0x0001)
	if _, _, _, ok := ReadEndpoints(fragment); ok {
		t.Fatal("a fragment was accepted")
	}
	// A TCP packet's flags are named, in the order an analyst reads them.
	syn := append([]byte(nil), packet...)
	syn[33] = 0x12 // SYN|ACK in the TCP header's flag byte
	decoded = DecodePacket(Outbound, 0, syn)
	if len(decoded.Flags) != 2 || decoded.Flags[0] != "SYN" || decoded.Flags[1] != "ACK" {
		t.Fatalf("flags = %v", decoded.Flags)
	}
	if data := DecodePacket(Outbound, 0, packet); len(data.Flags) != 1 || data.Flags[0] != "SYN" {
		t.Fatalf("a SYN read as %v", data.Flags)
	}
}
