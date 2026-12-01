package backend

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net/netip"
	"os"
	"testing"

	"roar.app/prowl/internal/capture"
	"roar.app/prowl/internal/ipc"
)

// capturedPacket is one packet read back from a capture file.
type capturedPacket struct {
	direction capture.Direction
	data      []byte
}

// readCapturedPackets reads the Enhanced Packet Blocks of a little-endian
// pcapng file: the packet bytes and the direction flags.
func readCapturedPackets(t *testing.T, path string) []capturedPacket {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the capture: %v", err)
	}
	var packets []capturedPacket
	for offset := 0; offset+12 <= len(data); {
		kind := binary.LittleEndian.Uint32(data[offset:])
		total := int(binary.LittleEndian.Uint32(data[offset+4:]))
		if total < 12 || offset+total > len(data) {
			t.Fatalf("a block at %d claims %d bytes", offset, total)
		}
		if kind == 6 {
			body := data[offset+8 : offset+total-4]
			captured := int(binary.LittleEndian.Uint32(body[12:]))
			padded := (captured + 3) &^ 3
			options := body[20+padded:]
			var flags uint32
			for len(options) >= 4 {
				code := binary.LittleEndian.Uint16(options)
				length := int(binary.LittleEndian.Uint16(options[2:]))
				if code == 0 {
					break
				}
				if code == 2 && length == 4 {
					flags = binary.LittleEndian.Uint32(options[4:])
				}
				options = options[4+((length+3)&^3):]
			}
			packets = append(packets, capturedPacket{direction: capture.Direction(flags & 3), data: body[20 : 20+captured]})
		}
		offset += total
	}
	return packets
}

// tcpSegment is the part of an IPv4 TCP packet the test checks.
type tcpSegment struct {
	source, destination netip.AddrPort
	sequence            uint32
	syn, ack            bool
	payload             []byte
}

func parseTCP(packet []byte) (tcpSegment, bool) {
	if len(packet) < 20 || packet[0]>>4 != 4 || packet[9] != 6 {
		return tcpSegment{}, false
	}
	ihl := int(packet[0]&0x0f) * 4
	total := int(binary.BigEndian.Uint16(packet[2:]))
	if total == 0 || total > len(packet) || len(packet) < ihl+20 {
		return tcpSegment{}, false
	}
	tcp := packet[ihl:total]
	offset := int(tcp[12]>>4) * 4
	if offset < 20 || offset > len(tcp) {
		return tcpSegment{}, false
	}
	source := netip.AddrPortFrom(netip.AddrFrom4([4]byte(packet[12:16])), binary.BigEndian.Uint16(tcp[0:]))
	destination := netip.AddrPortFrom(netip.AddrFrom4([4]byte(packet[16:20])), binary.BigEndian.Uint16(tcp[2:]))
	return tcpSegment{
		source:      source,
		destination: destination,
		sequence:    binary.BigEndian.Uint32(tcp[4:8]),
		syn:         tcp[13]&0x02 != 0,
		ack:         tcp[13]&0x10 != 0,
		payload:     tcp[offset:],
	}, true
}

func TestTheTapCapturesTheTunnelsPacketsInBothDirections(t *testing.T) {
	upstream := newUpstreamListener(t, nil)
	events := &recordingEmitter{}
	dir := t.TempDir()

	var backend *Backend
	recorder := capture.New(capture.Config{
		Dir:    dir,
		Logger: quietLogger(),
		Tunnel: func() string { return backend.TunnelName() },
	})
	backend, bridge := dataPlaneBackend(t, Config{Emitter: events, Packets: recorder})

	dirParam := dir
	if _, err := recorder.Start(context.Background(), ipc.CaptureStartParams{Dir: &dirParam, Mode: ipc.CaptureModeTun}); err != nil {
		t.Fatalf("starting the capture: %v", err)
	}

	server := intercepted(upstream.addr)
	conn := dialTCP(t, bridge, server)
	const message = "captured on the way through"
	if _, err := conn.Write([]byte(message)); err != nil {
		t.Fatalf("writing: %v", err)
	}
	echo := make([]byte, len(message))
	if _, err := io.ReadFull(conn, echo); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}
	if err := conn.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatalf("half-closing: %v", err)
	}
	if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("reading after the half-close = %v, want io.EOF", err)
	}
	events.waitForFinish(t, "tcp-1")

	result, err := recorder.Stop(context.Background())
	if err != nil {
		t.Fatalf("stopping the capture: %v", err)
	}
	if len(result.Captures) != 1 || result.Captures[0].Drops != 0 {
		t.Fatalf("the capture is %+v", result.Captures)
	}
	packets := readCapturedPackets(t, result.Captures[0].Path)
	if int64(len(packets)) != result.Captures[0].Packets {
		t.Fatalf("the list counts %d packets, the file holds %d", result.Captures[0].Packets, len(packets))
	}

	var syn, synAck, sent, received bool
	for _, packet := range packets {
		segment, ok := parseTCP(packet.data)
		if !ok {
			continue
		}
		switch {
		case packet.direction == capture.Outbound && segment.destination == server:
			// What the host sent into the tunnel, addressed to the original
			// destination.
			if segment.syn && !segment.ack {
				syn = true
			}
			if bytes.Equal(segment.payload, []byte(message)) {
				sent = true
			}
		case packet.direction == capture.Inbound && segment.source == server:
			// What the stack answered in the destination's name.
			if segment.syn && segment.ack {
				synAck = true
			}
			if bytes.Equal(segment.payload, []byte(message)) {
				received = true
			}
		}
	}
	if !syn || !synAck || !sent || !received {
		t.Fatalf("in %d captured packets: SYN %v, SYN-ACK %v, request %v, echo %v", len(packets), syn, synAck, sent, received)
	}
}

func TestWithoutATapTheTunnelIsHandedOverUnwrapped(t *testing.T) {
	bridge := newClientBridge(t)
	if got := tapDevice(bridge, nil, nil); got != bridge {
		t.Fatalf("a nil tap wrapped the device: %T", got)
	}
}
