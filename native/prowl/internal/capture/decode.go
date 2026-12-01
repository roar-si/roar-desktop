package capture

import (
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/netip"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The packet-level classification a capture read reports. A protocol here is a
// classification of one datagram, not the application protocol a flow ended up
// speaking: a packet is "tcp", "udp", "dns" (UDP or TCP port 53), "quic" (a
// QUIC long header) or "icmp". Flow correlation in the control plane joins
// these to the flows' own records by 5-tuple and time.
const (
	CaptureProtoTCP  = "tcp"
	CaptureProtoUDP  = "udp"
	CaptureProtoDNS  = "dns"
	CaptureProtoQUIC = "quic"
	CaptureProtoICMP = "icmp"
)

// maxDNSAnswers bounds what one packet's DNS section reports, so a hostile or
// broken answer cannot make a capture read unbounded.
const maxDNSAnswers = 16

// maxDNSName bounds a decoded name; DNS names are at most 255 octets.
const maxDNSName = 255

// ReadEndpoints reads a packet's transport addresses without the full decode:
// the transport ("tcp" or "udp"), the source and destination endpoints. The
// capture's tap uses it to name the flow a tunnel packet belongs to, so it
// walks the same headers the decoder walks and refuses what the decoder
// refuses — a non-first fragment has no ports to read.
func ReadEndpoints(packet []byte) (transport string, source, destination netip.AddrPort, ok bool) {
	if len(packet) < 1 {
		return "", netip.AddrPort{}, netip.AddrPort{}, false
	}
	switch packet[0] >> 4 {
	case 4:
		return endpoints4(packet)
	case 6:
		return endpoints6(packet)
	}
	return "", netip.AddrPort{}, netip.AddrPort{}, false
}

// endpoints4 reads an IPv4 packet's transport endpoints.
func endpoints4(packet []byte) (string, netip.AddrPort, netip.AddrPort, bool) {
	if len(packet) < 20 || packet[0]>>4 != 4 {
		return "", netip.AddrPort{}, netip.AddrPort{}, false
	}
	headerLength := int(packet[0]&0x0f) * 4
	if headerLength < 20 || headerLength > len(packet) {
		return "", netip.AddrPort{}, netip.AddrPort{}, false
	}
	if fragment := binary.BigEndian.Uint16(packet[6:8]); fragment&0x1fff != 0 {
		return "", netip.AddrPort{}, netip.AddrPort{}, false
	}
	source := netip.AddrPortFrom(netip.AddrFrom4([4]byte(packet[12:16])), 0)
	destination := netip.AddrPortFrom(netip.AddrFrom4([4]byte(packet[16:20])), 0)
	return transportEndpoints(packet[9], packet[headerLength:], source, destination)
}

// endpoints6 reads an IPv6 packet's transport endpoints, walking the same
// extension headers the decoder walks.
func endpoints6(packet []byte) (string, netip.AddrPort, netip.AddrPort, bool) {
	if len(packet) < 40 || packet[0]>>4 != 6 {
		return "", netip.AddrPort{}, netip.AddrPort{}, false
	}
	payloadLength := int(binary.BigEndian.Uint16(packet[4:6]))
	end := 40 + payloadLength
	if end > len(packet) {
		end = len(packet)
	}
	source := netip.AddrPortFrom(netip.AddrFrom16([16]byte(packet[8:24])), 0)
	destination := netip.AddrPortFrom(netip.AddrFrom16([16]byte(packet[24:40])), 0)
	next := packet[6]
	position := 40
	for headers := 0; headers < 8; headers++ {
		if next == 6 || next == 17 {
			break
		}
		switch next {
		case 0, 43, 60, 135:
			if position+2 > end {
				return "", netip.AddrPort{}, netip.AddrPort{}, false
			}
			length := (int(packet[position+1]) + 1) * 8
			next = packet[position]
			position += length
		case 51:
			if position+2 > end {
				return "", netip.AddrPort{}, netip.AddrPort{}, false
			}
			length := (int(packet[position+1]) + 2) * 4
			next = packet[position]
			position += length
		case 44:
			if position+8 > end {
				return "", netip.AddrPort{}, netip.AddrPort{}, false
			}
			offset := binary.BigEndian.Uint16(packet[position+2 : position+4]) >> 3
			if offset != 0 {
				return "", netip.AddrPort{}, netip.AddrPort{}, false
			}
			next = packet[position]
			position += 8
		default:
			return "", netip.AddrPort{}, netip.AddrPort{}, false
		}
		if position > end {
			return "", netip.AddrPort{}, netip.AddrPort{}, false
		}
	}
	if position >= end || (next != 6 && next != 17) {
		return "", netip.AddrPort{}, netip.AddrPort{}, false
	}
	return transportEndpoints(next, packet[position:end], source, destination)
}

// transportEndpoints reads the ports from a TCP or UDP header.
func transportEndpoints(protocol byte, payload []byte, source, destination netip.AddrPort) (string, netip.AddrPort, netip.AddrPort, bool) {
	switch protocol {
	case 6:
		if len(payload) < 4 {
			return "", netip.AddrPort{}, netip.AddrPort{}, false
		}
		source = netip.AddrPortFrom(source.Addr(), binary.BigEndian.Uint16(payload[0:2]))
		destination = netip.AddrPortFrom(destination.Addr(), binary.BigEndian.Uint16(payload[2:4]))
		return "tcp", source, destination, true
	case 17:
		if len(payload) < 4 {
			return "", netip.AddrPort{}, netip.AddrPort{}, false
		}
		source = netip.AddrPortFrom(source.Addr(), binary.BigEndian.Uint16(payload[0:2]))
		destination = netip.AddrPortFrom(destination.Addr(), binary.BigEndian.Uint16(payload[2:4]))
		return "udp", source, destination, true
	}
	return "", netip.AddrPort{}, netip.AddrPort{}, false
}

// ClassifyProtocol is the packet's own classification, the way a read reports
// it: tcp, udp, dns, quic or icmp. The tap records it in the packet's comment
// so the file names its own protocols.
func ClassifyProtocol(packet []byte) string {
	return DecodePacket(Outbound, 0, packet).Protocol
}

// DecodePacket reads one whole IP packet into the shape a capture read returns.
// It understands IPv4 and IPv6, walks IPv6 extension headers, and reads the
// TCP/UDP header, a DNS question and answer summary, and a QUIC long header.
// Anything it cannot identify is reported as the packet it is: the length and
// direction are always known, and a header it cannot parse leaves the
// transport empty rather than guessing.
//
// at is the packet's time in nanoseconds as the file records it; the wire
// reports milliseconds, because a nanosecond epoch value exceeds the exact
// integer range of a JSON number in the control plane.
func DecodePacket(direction Direction, at int64, packet []byte) ipc.CapturePacket {
	out := ipc.CapturePacket{
		At:        at / int64(time.Millisecond),
		Direction: direction.String(),
		Length:    len(packet),
	}
	if len(packet) < 1 {
		return out
	}
	switch packet[0] >> 4 {
	case 4:
		decodeIPv4(&out, packet)
	case 6:
		decodeIPv6(&out, packet)
	}
	return out
}

// decodeIPv4 fills out from an IPv4 packet.
func decodeIPv4(out *ipc.CapturePacket, packet []byte) {
	if len(packet) < 20 || packet[0]>>4 != 4 {
		return
	}
	headerLength := int(packet[0]&0x0f) * 4
	if headerLength < 20 || headerLength > len(packet) {
		return
	}
	totalLength := int(binary.BigEndian.Uint16(packet[2:4]))
	if totalLength < headerLength || totalLength > len(packet) {
		totalLength = len(packet)
	}
	source := netip.AddrFrom4([4]byte(packet[12:16]))
	destination := netip.AddrFrom4([4]byte(packet[16:20]))
	out.Source = source.String()
	out.Destination = destination.String()
	// A non-first fragment has no transport header; the addresses are still
	// useful, but there is no port to read.
	fragment := binary.BigEndian.Uint16(packet[6:8])
	if fragment&0x1fff != 0 {
		return
	}
	protocol := packet[9]
	payload := packet[headerLength:totalLength]
	decodeTransport(out, protocol, payload)
}

// decodeIPv6 fills out from an IPv6 packet, walking extension headers to the
// transport header.
func decodeIPv6(out *ipc.CapturePacket, packet []byte) {
	if len(packet) < 40 || packet[0]>>4 != 6 {
		return
	}
	payloadLength := int(binary.BigEndian.Uint16(packet[4:6]))
	end := 40 + payloadLength
	if end > len(packet) {
		end = len(packet)
	}
	source := netip.AddrFrom16([16]byte(packet[8:24]))
	destination := netip.AddrFrom16([16]byte(packet[24:40]))
	out.Source = source.String()
	out.Destination = destination.String()
	next := packet[6]
	position := 40
	for headers := 0; headers < 8; headers++ {
		if next == 6 || next == 17 || next == 58 {
			break
		}
		switch next {
		case 0, 43, 60, 135: // hop-by-hop, routing, destination options, mobility
			if position+2 > end {
				return
			}
			length := (int(packet[position+1]) + 1) * 8
			next = packet[position]
			position += length
		case 51: // authentication header
			if position+2 > end {
				return
			}
			length := (int(packet[position+1]) + 2) * 4
			next = packet[position]
			position += length
		case 44: // fragment header
			if position+8 > end {
				return
			}
			offset := binary.BigEndian.Uint16(packet[position+2:position+4]) >> 3
			if offset != 0 {
				return
			}
			next = packet[position]
			position += 8
		default:
			return
		}
		if position > end {
			return
		}
	}
	if next != 6 && next != 17 && next != 58 {
		return
	}
	decodeTransport(out, next, packet[position:end])
}

// decodeTransport reads a TCP, UDP or ICMP header and the protocol-specific
// metadata the capture reports.
func decodeTransport(out *ipc.CapturePacket, protocol byte, payload []byte) {
	switch protocol {
	case 6:
		if len(payload) < 20 {
			return
		}
		dataOffset := int(payload[12]>>4) * 4
		if dataOffset < 20 || dataOffset > len(payload) {
			return
		}
		out.Transport = ipc.TransportTCP
		out.Protocol = CaptureProtoTCP
		out.SourcePort = int(binary.BigEndian.Uint16(payload[0:2]))
		out.DestinationPort = int(binary.BigEndian.Uint16(payload[2:4]))
		out.Flags = tcpFlags(payload[13])
		// DNS over TCP is length-prefixed; parse it when port 53 is involved.
		if out.SourcePort == 53 || out.DestinationPort == 53 {
			if dns := decodeDNS(payload[dataOffset:], true); dns != nil {
				out.Protocol = CaptureProtoDNS
				out.DNS = dns
			}
		}
	case 17:
		if len(payload) < 8 {
			return
		}
		out.Transport = ipc.TransportUDP
		out.Protocol = CaptureProtoUDP
		out.SourcePort = int(binary.BigEndian.Uint16(payload[0:2]))
		out.DestinationPort = int(binary.BigEndian.Uint16(payload[2:4]))
		length := int(binary.BigEndian.Uint16(payload[4:6]))
		if length < 8 || length > len(payload) {
			length = len(payload)
		}
		body := payload[8:length]
		if out.SourcePort == 53 || out.DestinationPort == 53 {
			if dns := decodeDNS(body, false); dns != nil {
				out.Protocol = CaptureProtoDNS
				out.DNS = dns
			}
			return
		}
		if quic := decodeQUIC(body); quic != nil {
			out.Protocol = CaptureProtoQUIC
			out.QUIC = quic
		}
	case 1, 58:
		out.Transport = ipc.TransportICMP
		out.Protocol = CaptureProtoICMP
	}
}

// decodeQUIC reads a QUIC long header. A short header carries no connection
// IDs without knowing the destination CID length, so it is not guessed:
// ordinary UDP stays UDP rather than claiming to be QUIC it cannot describe.
func decodeQUIC(payload []byte) *ipc.CaptureQUIC {
	if len(payload) < 7 {
		return nil
	}
	first := payload[0]
	// Long header: header form bit 0x80 set. The fixed bit 0x40 is set on
	// every long-header packet except a Version Negotiation packet, which is
	// identified by version zero.
	if first&0x80 == 0 {
		return nil
	}
	version := binary.BigEndian.Uint32(payload[1:5])
	if first&0x40 == 0 && version != 0 {
		return nil
	}
	position := 5
	dcidLength := int(payload[position])
	position++
	if dcidLength > 20 || position+dcidLength > len(payload) {
		return nil
	}
	dcid := hex.EncodeToString(payload[position : position+dcidLength])
	position += dcidLength
	if position >= len(payload) {
		return nil
	}
	scidLength := int(payload[position])
	position++
	if scidLength > 20 || position+scidLength > len(payload) {
		return nil
	}
	scid := hex.EncodeToString(payload[position : position+scidLength])
	return &ipc.CaptureQUIC{Version: quicVersion(version), DCID: dcid, SCID: scid}
}

func quicVersion(version uint32) string {
	switch version {
	case 0:
		return "0"
	case 1:
		return "1"
	case 0x6b3343cf:
		return "2"
	default:
		return fmt.Sprintf("%08x", version)
	}
}

// decodeDNS reads a DNS message: the first question and up to maxDNSAnswers
// answers. A name compression pointer is followed with a loop guard, and a
// message that cannot be read is left out rather than reported with wrong
// fields.
func decodeDNS(payload []byte, tcp bool) *ipc.CaptureDNS {
	if tcp {
		if len(payload) < 2 {
			return nil
		}
		length := int(binary.BigEndian.Uint16(payload[0:2]))
		if length < 12 || length+2 > len(payload) {
			length = len(payload) - 2
		}
		payload = payload[2 : 2+length]
	}
	if len(payload) < 12 {
		return nil
	}
	flags := binary.BigEndian.Uint16(payload[2:4])
	questions := int(binary.BigEndian.Uint16(payload[4:6]))
	answers := int(binary.BigEndian.Uint16(payload[6:8]))
	out := &ipc.CaptureDNS{RCode: dnsRCode(flags & 0x000f), Answers: []string{}}
	if questions < 1 {
		return out
	}
	name, position, ok := readDNSName(payload, 12)
	if !ok {
		return out
	}
	if position+4 > len(payload) {
		return out
	}
	out.QName = name
	out.QType = dnsTypeName(binary.BigEndian.Uint16(payload[position : position+2]))
	position += 4
	for index := 0; index < answers && len(out.Answers) < maxDNSAnswers; index++ {
		_, afterName, ok := readDNSName(payload, position)
		if !ok || afterName+10 > len(payload) {
			break
		}
		recordType := binary.BigEndian.Uint16(payload[afterName : afterName+2])
		dataLength := int(binary.BigEndian.Uint16(payload[afterName+8 : afterName+10]))
		start := afterName + 10
		if dataLength < 0 || start+dataLength > len(payload) {
			break
		}
		data := payload[start : start+dataLength]
		position = start + dataLength
		switch recordType {
		case 1:
			if len(data) == 4 {
				out.Answers = append(out.Answers, "A "+netip.AddrFrom4([4]byte(data)).String())
			}
		case 28:
			if len(data) == 16 {
				out.Answers = append(out.Answers, "AAAA "+netip.AddrFrom16([16]byte(data)).String())
			}
		case 5:
			if target, _, ok := readDNSName(payload, start); ok {
				out.Answers = append(out.Answers, "CNAME "+target)
			}
		case 65:
			out.Answers = append(out.Answers, "HTTPS")
		default:
			out.Answers = append(out.Answers, fmt.Sprintf("TYPE%d", recordType))
		}
	}
	return out
}

// readDNSName decodes a name at offset, following compression pointers with a
// bound. It returns the name and the offset immediately after it in the
// original position, which is what the answer walk needs.
func readDNSName(message []byte, offset int) (string, int, bool) {
	if offset < 0 || offset >= len(message) {
		return "", 0, false
	}
	var (
		labels  []byte
		next    = offset
		walked  = offset
		jumped  bool
		visited int
	)
	for {
		if walked >= len(message) || visited > 128 {
			return "", 0, false
		}
		visited++
		length := int(message[walked])
		switch {
		case length == 0:
			if !jumped {
				next = walked + 1
			}
			if len(labels) == 0 {
				return ".", next, true
			}
			return string(labels), next, true
		case length&0xc0 == 0xc0:
			if walked+2 > len(message) {
				return "", 0, false
			}
			pointer := int(binary.BigEndian.Uint16(message[walked:walked+2]) & 0x3fff)
			if pointer >= len(message) || pointer >= walked {
				return "", 0, false
			}
			if !jumped {
				next = walked + 2
				jumped = true
			}
			walked = pointer
		case length&0xc0 != 0:
			// An extended label type is not a name this decoder reports.
			return "", 0, false
		default:
			if walked+1+length > len(message) || len(labels)+length+1 > maxDNSName {
				return "", 0, false
			}
			if len(labels) > 0 {
				labels = append(labels, '.')
			}
			labels = append(labels, message[walked+1:walked+1+length]...)
			walked += 1 + length
		}
	}
}

// tcpFlags names the flags a TCP header's flag byte carries, in the order an
// analyst reads them. A byte with no flag set names none.
func tcpFlags(flags byte) []string {
	var out []string
	for _, flag := range []struct {
		bit  byte
		name string
	}{
		{0x01, "FIN"},
		{0x02, "SYN"},
		{0x04, "RST"},
		{0x08, "PSH"},
		{0x10, "ACK"},
		{0x20, "URG"},
		{0x40, "ECE"},
		{0x80, "CWR"},
	} {
		if flags&flag.bit != 0 {
			out = append(out, flag.name)
		}
	}
	return out
}

func dnsTypeName(recordType uint16) string {
	switch recordType {
	case 1:
		return "A"
	case 2:
		return "NS"
	case 5:
		return "CNAME"
	case 6:
		return "SOA"
	case 12:
		return "PTR"
	case 15:
		return "MX"
	case 16:
		return "TXT"
	case 28:
		return "AAAA"
	case 33:
		return "SRV"
	case 65:
		return "HTTPS"
	default:
		return fmt.Sprintf("TYPE%d", recordType)
	}
}

func dnsRCode(code uint16) string {
	switch code {
	case 0:
		return "NOERROR"
	case 1:
		return "FORMERR"
	case 2:
		return "SERVFAIL"
	case 3:
		return "NXDOMAIN"
	case 4:
		return "NOTIMP"
	case 5:
		return "REFUSED"
	default:
		return fmt.Sprintf("RCODE%d", code)
	}
}
