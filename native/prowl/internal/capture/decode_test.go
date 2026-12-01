package capture

import (
	"encoding/binary"
	"testing"

	"roar.app/prowl/internal/ipc"
)

func ipv4Packet(protocol byte, source, destination [4]byte, payload []byte) []byte {
	total := 20 + len(payload)
	packet := make([]byte, total)
	packet[0] = 0x45
	binary.BigEndian.PutUint16(packet[2:4], uint16(total))
	packet[8] = 64
	packet[9] = protocol
	copy(packet[12:16], source[:])
	copy(packet[16:20], destination[:])
	copy(packet[20:], payload)
	return packet
}

func tcpHeader(source, destination uint16, payload []byte) []byte {
	header := make([]byte, 20+len(payload))
	binary.BigEndian.PutUint16(header[0:2], source)
	binary.BigEndian.PutUint16(header[2:4], destination)
	header[12] = 5 << 4
	copy(header[20:], payload)
	return header
}

func udpHeader(source, destination uint16, payload []byte) []byte {
	header := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint16(header[0:2], source)
	binary.BigEndian.PutUint16(header[2:4], destination)
	binary.BigEndian.PutUint16(header[4:6], uint16(8+len(payload)))
	copy(header[8:], payload)
	return header
}

// dnsQuery builds one DNS message with a question and, when answer is not nil,
// one A answer.
func dnsQuery(answer []byte) []byte {
	message := make([]byte, 12)
	binary.BigEndian.PutUint16(message[0:2], 0x1234)
	// Response with recursion desired and available, NOERROR.
	binary.BigEndian.PutUint16(message[2:4], 0x8180)
	binary.BigEndian.PutUint16(message[4:6], 1)
	if answer != nil {
		binary.BigEndian.PutUint16(message[6:8], 1)
	}
	for _, label := range []string{"example", "com"} {
		message = append(message, byte(len(label)))
		message = append(message, label...)
	}
	message = append(message, 0)          // end of name
	message = append(message, 0, 1, 0, 1) // A, IN
	if answer != nil {
		message = append(message, 0xc0, 12)    // pointer to the question name
		message = append(message, 0, 1, 0, 1)  // A, IN
		message = append(message, 0, 0, 0, 60) // TTL
		message = append(message, 0, 4)        // RDLENGTH
		message = append(message, answer...)
	}
	return message
}

func TestDecodeIPv4TCP(t *testing.T) {
	packet := ipv4Packet(6, [4]byte{192, 0, 2, 10}, [4]byte{203, 0, 113, 7}, tcpHeader(50123, 443, []byte("hello")))
	got := DecodePacket(Outbound, 1_700_000_000_000_000_000, packet)
	if got.Transport != ipc.TransportTCP || got.Protocol != CaptureProtoTCP {
		t.Fatalf("transport/protocol = %q/%q, want tcp/tcp", got.Transport, got.Protocol)
	}
	if got.Source != "192.0.2.10" || got.Destination != "203.0.113.7" {
		t.Fatalf("addresses = %s > %s", got.Source, got.Destination)
	}
	if got.SourcePort != 50123 || got.DestinationPort != 443 {
		t.Fatalf("ports = %d > %d", got.SourcePort, got.DestinationPort)
	}
	if got.Direction != "outbound" {
		t.Fatalf("direction = %q", got.Direction)
	}
}

func TestDecodeDNSOverUDP(t *testing.T) {
	packet := ipv4Packet(17, [4]byte{10, 0, 0, 2}, [4]byte{10, 0, 0, 53}, udpHeader(55000, 53, dnsQuery([]byte{192, 0, 2, 1})))
	got := DecodePacket(Inbound, 0, packet)
	if got.Protocol != CaptureProtoDNS || got.Transport != ipc.TransportUDP {
		t.Fatalf("transport/protocol = %q/%q", got.Transport, got.Protocol)
	}
	if got.DNS == nil {
		t.Fatal("no DNS section")
	}
	if got.DNS.QName != "example.com" || got.DNS.QType != "A" || got.DNS.RCode != "NOERROR" {
		t.Fatalf("dns = %+v", *got.DNS)
	}
	if len(got.DNS.Answers) != 1 || got.DNS.Answers[0] != "A 192.0.2.1" {
		t.Fatalf("answers = %v", got.DNS.Answers)
	}
}

func TestDecodeDNSOverTCP(t *testing.T) {
	message := dnsQuery(nil)
	prefixed := make([]byte, 2+len(message))
	binary.BigEndian.PutUint16(prefixed[0:2], uint16(len(message)))
	copy(prefixed[2:], message)
	packet := ipv4Packet(6, [4]byte{10, 0, 0, 2}, [4]byte{10, 0, 0, 53}, tcpHeader(52000, 53, prefixed))
	got := DecodePacket(Outbound, 0, packet)
	if got.Protocol != CaptureProtoDNS || got.DNS == nil || got.DNS.QName != "example.com" {
		t.Fatalf("dns over tcp = %+v", got)
	}
	if len(got.DNS.Answers) != 0 {
		t.Fatalf("answers = %v, want none", got.DNS.Answers)
	}
}

func TestDecodeQUICLongHeader(t *testing.T) {
	quic := []byte{0xc0, 0, 0, 0, 1, 8, 1, 2, 3, 4, 5, 6, 7, 8, 4, 9, 10, 11, 12, 0, 0, 0, 0}
	packet := ipv4Packet(17, [4]byte{192, 0, 2, 20}, [4]byte{203, 0, 113, 9}, udpHeader(50000, 443, quic))
	got := DecodePacket(Outbound, 0, packet)
	if got.Protocol != CaptureProtoQUIC || got.Transport != ipc.TransportUDP {
		t.Fatalf("transport/protocol = %q/%q", got.Transport, got.Protocol)
	}
	if got.QUIC == nil || got.QUIC.Version != "1" || got.QUIC.DCID != "0102030405060708" || got.QUIC.SCID != "090a0b0c" {
		t.Fatalf("quic = %+v", got.QUIC)
	}
}

func TestDecodeQUICVersionNegotiation(t *testing.T) {
	quic := []byte{0x80, 0, 0, 0, 0, 4, 1, 2, 3, 4, 0}
	packet := ipv4Packet(17, [4]byte{192, 0, 2, 20}, [4]byte{203, 0, 113, 9}, udpHeader(50000, 443, quic))
	got := DecodePacket(Outbound, 0, packet)
	if got.QUIC == nil || got.QUIC.Version != "0" {
		t.Fatalf("quic = %+v", got.QUIC)
	}
}

func TestDecodeUDPStaysUDP(t *testing.T) {
	// A short header (fixed bit set, long-header bit clear) cannot be described
	// without knowing the destination CID length, so it must not be claimed.
	quic := []byte{0x40, 1, 2, 3, 4, 5, 6, 7, 8}
	packet := ipv4Packet(17, [4]byte{192, 0, 2, 20}, [4]byte{203, 0, 113, 9}, udpHeader(50000, 443, quic))
	got := DecodePacket(Outbound, 0, packet)
	if got.Protocol != CaptureProtoUDP || got.QUIC != nil {
		t.Fatalf("protocol/quic = %q/%+v", got.Protocol, got.QUIC)
	}
}

func TestDecodeIPv6UDP(t *testing.T) {
	payload := udpHeader(53000, 443, []byte{0})
	packet := make([]byte, 40+len(payload))
	packet[0] = 0x60
	binary.BigEndian.PutUint16(packet[4:6], uint16(len(payload)))
	packet[6] = 17
	packet[7] = 64
	copy(packet[8:24], []byte{0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1})
	copy(packet[24:40], []byte{0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2})
	copy(packet[40:], payload)
	got := DecodePacket(Outbound, 0, packet)
	if got.Transport != ipc.TransportUDP || got.SourcePort != 53000 || got.DestinationPort != 443 {
		t.Fatalf("ipv6 udp = %+v", got)
	}
	if got.Source != "2001:db8::1" || got.Destination != "2001:db8::2" {
		t.Fatalf("addresses = %s > %s", got.Source, got.Destination)
	}
}

func TestDecodeFragmentedAndTruncated(t *testing.T) {
	// A non-first IPv4 fragment has no transport header to read.
	packet := ipv4Packet(6, [4]byte{192, 0, 2, 1}, [4]byte{203, 0, 113, 1}, tcpHeader(1, 2, nil))
	binary.BigEndian.PutUint16(packet[6:8], 0x0001)
	if got := DecodePacket(Outbound, 0, packet); got.Transport != "" || got.Source == "" {
		t.Fatalf("fragment = %+v", got)
	}
	// Something that is not even an IP header keeps its length and direction.
	if got := DecodePacket(Inbound, 0, []byte{0x01, 0x02}); got.Length != 2 || got.Direction != "inbound" || got.Transport != "" {
		t.Fatalf("non-IP = %+v", got)
	}
}
