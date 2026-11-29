package backend

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"os"
	"testing"
	"time"

	"roar.app/prowl/internal/capture"
	"roar.app/prowl/internal/flow"
	"roar.app/prowl/internal/ipc"
)

// packetComment is what one packet block's opt_comment option records, as the
// tests read it back from the file.
type packetComment struct {
	FlowID    string `json:"flowId"`
	Protocol  string `json:"protocol"`
	Direction string `json:"direction"`
	PID       int    `json:"pid"`
	Source    string `json:"source"`
	LocalPort int    `json:"localPort"`
}

// capturedFile walks a pcapng file's Enhanced Packet Blocks, handing each
// packet's bytes, direction and comment to its caller.
func capturedFile(t *testing.T, path string, visit func(direction capture.Direction, packet []byte, comment packetComment)) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the capture: %v", err)
	}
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
			comment := packetComment{}
			for options := body[20+padded:]; len(options) >= 4; {
				code := binary.LittleEndian.Uint16(options)
				length := int(binary.LittleEndian.Uint16(options[2:]))
				if code == 0 || 4+length > len(options) {
					break
				}
				if code == 1 {
					if err := json.Unmarshal(options[4:4+length], &comment); err != nil {
						t.Fatalf("a packet comment is not the daemon's JSON: %v", err)
					}
				}
				options = options[4+((length+3)&^3):]
			}
			visit(capture.Direction(epbFlagsOf(body[20+padded:])&3), body[20:20+captured], comment)
		}
		offset += total
	}
}

// epbFlagsOf reads the direction word out of a block's options.
func epbFlagsOf(options []byte) uint32 {
	for len(options) >= 4 {
		code := binary.LittleEndian.Uint16(options)
		length := int(binary.LittleEndian.Uint16(options[2:]))
		if code == 0 || 4+length > len(options) {
			return 0
		}
		if code == 2 && length == 4 {
			return binary.LittleEndian.Uint32(options[4:])
		}
		options = options[4+((length+3)&^3):]
	}
	return 0
}

// validIPv4HeaderChecksum recomputes an IPv4 header's checksum.
func validIPv4HeaderChecksum(packet []byte) bool {
	if len(packet) < 20 || packet[0]>>4 != 4 {
		return false
	}
	stored := binary.BigEndian.Uint16(packet[10:12])
	buffer := append([]byte(nil), packet[:20]...)
	buffer[10], buffer[11] = 0, 0
	return stored == checksumOf(buffer)
}

func TestTheUpstreamTeeCapturesTheDaemonSideOfTheRelay(t *testing.T) {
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

	params := dir
	if _, err := recorder.Start(context.Background(), ipc.CaptureStartParams{Dir: &params, Mode: ipc.CaptureModeTun}); err != nil {
		t.Fatalf("starting the capture: %v", err)
	}

	const message = "written to the origin"
	server := intercepted(upstream.addr)
	conn := dialTCP(t, bridge, server)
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
	if _, err := conn.Read(make([]byte, 1)); err == nil {
		t.Fatal("reading after the half-close returned data")
	}
	finish := events.waitForFinish(t, "tcp-1")
	if finish.UpstreamLocalPort == nil {
		t.Fatal("the finish event names no upstream local port")
	}

	result, err := recorder.Stop(context.Background())
	if err != nil {
		t.Fatalf("stopping the capture: %v", err)
	}
	if len(result.Captures) == 0 {
		t.Fatal("the capture produced no file")
	}

	// The file now holds both legs: the tunnel's packets and the upstream
	// leg the tee synthesised, which the tunnel never sees. The upstream
	// packets name themselves and carry the daemon socket's own port — the
	// port the finish event published for exactly this join.
	seenTunnelPayload, seenUpstreamPayload := false, false
	upstreamPort := 0
	for _, packet := range readCapturedPackets(t, result.Captures[0].Path) {
		segment, ok := parseTCP(packet.data)
		if !ok {
			continue
		}
		if !validIPv4HeaderChecksum(packet.data) {
			t.Fatalf("a captured packet's header checksum is wrong: % x", packet.data[:20])
		}
		if bytesEqual(segment.payload, []byte(message)) {
			switch {
			case packet.direction == capture.Outbound && segment.destination == server && !segment.source.Addr().IsLoopback():
				seenTunnelPayload = true
			case packet.direction == capture.Outbound && segment.source.Addr().IsLoopback() && segment.destination == server:
				seenUpstreamPayload = true
			}
		}
	}
	// Walk the file once more for the comments, which the captured packets'
	// helper does not carry.
	capturedFile(t, result.Captures[0].Path, func(_ capture.Direction, packet []byte, comment packetComment) {
		segment, ok := parseTCP(packet)
		if !ok || !bytesEqual(segment.payload, []byte(message)) {
			return
		}
		if comment.Source == capture.SourceUpstream {
			if comment.LocalPort == 0 {
				t.Fatal("an upstream packet's comment carries no local port")
			}
			if comment.Protocol != "tcp" || comment.FlowID != "" {
				t.Fatalf("an upstream packet's comment is %+v", comment)
			}
			upstreamPort = comment.LocalPort
		}
		if comment.FlowID != "" && comment.FlowID != "tcp-1" {
			t.Fatalf("a tunnel packet named flow %q", comment.FlowID)
		}
	})
	if !seenTunnelPayload {
		t.Fatal("the tunnel's own copy of the payload is missing")
	}
	if !seenUpstreamPayload {
		t.Fatal("the upstream leg is missing")
	}
	if upstreamPort != *finish.UpstreamLocalPort {
		t.Fatalf("the upstream comments name port %d, the finish event %d", upstreamPort, *finish.UpstreamLocalPort)
	}
}

// TestTheTeeSynthesisesSegmentsAndDatagrams drives a tee-wrapped dialer
// against real loopback sockets and checks the synthesised packets' shape:
// MTU-sized TCP segments with advancing sequence numbers, datagrams with
// correct ports, and the upstream meta on every one.
func TestTheTeeSynthesisesSegmentsAndDatagrams(t *testing.T) {
	tap := &collectingTap{}
	dialer := withTap(&flow.Dialer{Timeout: 5 * time.Second}, tap)

	tcpListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	t.Cleanup(func() { _ = tcpListener.Close() })
	go func() {
		conn, err := tcpListener.Accept()
		if err != nil {
			return
		}
		_, _ = io.Copy(conn, conn)
		_ = conn.Close()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	destination := netip.MustParseAddr("127.0.0.1")
	tcpPort := uint16(tcpListener.Addr().(*net.TCPAddr).Port)
	conn, err := dialer.Dial(ctx, netip.AddrPortFrom(destination, tcpPort))
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	payload := make([]byte, 4000)
	for i := range payload {
		payload[i] = byte(i % 251)
	}
	if _, err := conn.Write(payload); err != nil {
		t.Fatalf("writing: %v", err)
	}
	got := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, got); err != nil {
		t.Fatalf("reading the echo: %v", err)
	}

	segments := 0
	var lastSeq uint32
	for i, packet := range tap.packets {
		if packet.meta.Source != capture.SourceUpstream {
			t.Fatalf("packet %d came without the upstream meta: %+v", i, packet.meta)
		}
		if packet.meta.LocalPort == 0 {
			t.Fatalf("packet %d carries no local port", i)
		}
		if packet.meta.Protocol != "tcp" {
			t.Fatalf("packet %d names protocol %q", i, packet.meta.Protocol)
		}
		segment, ok := parseTCP(packet.packet)
		if !ok {
			continue
		}
		if packet.direction != capture.Outbound {
			continue
		}
		if !validIPv4HeaderChecksum(packet.packet) {
			t.Fatalf("a segment's header checksum is wrong")
		}
		if segments > 0 && segment.sequence < lastSeq {
			t.Fatal("a segment's sequence number went backwards")
		}
		lastSeq = segment.sequence
		segments++
	}
	if segments < 3 {
		t.Fatalf("a %d-byte write produced %d segments", len(payload), segments)
	}

	// A datagram is one synthesised packet each way, no sequence at all.
	udpListener, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	t.Cleanup(func() { _ = udpListener.Close() })
	go func() {
		buffer := make([]byte, 2048)
		for {
			received, from, err := udpListener.ReadFromUDP(buffer)
			if err != nil {
				return
			}
			if _, err := udpListener.WriteToUDP(buffer[:received], from); err != nil {
				return
			}
		}
	}()
	datagramConn, err := dialer.DialDatagram(ctx, netip.AddrPortFrom(destination, uint16(udpListener.LocalAddr().(*net.UDPAddr).Port)))
	if err != nil {
		t.Fatalf("DialDatagram: %v", err)
	}
	t.Cleanup(func() { _ = datagramConn.Close() })
	before := len(tap.packets)
	if _, err := datagramConn.Write([]byte("ping")); err != nil {
		t.Fatalf("writing the datagram: %v", err)
	}
	_ = datagramConn.SetReadDeadline(time.Now().Add(5 * time.Second))
	reply := make([]byte, 16)
	if _, err := io.ReadFull(datagramConn, reply[:4]); err != nil {
		t.Fatalf("reading the datagram echo: %v", err)
	}
	if len(tap.packets)-before < 2 {
		t.Fatalf("a datagram exchange produced %d packets", len(tap.packets)-before)
	}
	for _, packet := range tap.packets[before:] {
		if packet.meta.Protocol != "udp" || packet.meta.LocalPort == 0 {
			t.Fatalf("a datagram's meta is %+v", packet.meta)
		}
		if len(packet.packet) < 28 || packet.packet[9] != 17 {
			t.Fatalf("a synthesised datagram is % x", packet.packet)
		}
	}
}

func bytesEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// collectingTap collects what a tee tapped, with the meta that rode along.
type collectingTap struct {
	packets []collectedPacket
}

type collectedPacket struct {
	direction capture.Direction
	packet    []byte
	meta      capture.PacketMeta
}

func (t *collectingTap) Tap(direction capture.Direction, packet []byte, meta capture.PacketMeta) {
	t.packets = append(t.packets, collectedPacket{direction: direction, packet: append([]byte(nil), packet...), meta: meta})
}
