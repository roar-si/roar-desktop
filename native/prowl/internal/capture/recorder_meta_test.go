package capture

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"

	"roar.app/prowl/internal/ipc"
)

// tcpPacket builds one small IPv4 TCP packet between two documentation
// addresses, with the given ports and flags, so the recorder's meta join and
// the decoder agree on what was captured.
func tcpPacket(source netip.AddrPort, destination netip.AddrPort, flags byte, payload []byte) []byte {
	packet := make([]byte, 20+20+len(payload))
	packet[0] = 0x45
	packet[2] = byte(len(packet) >> 8)
	packet[3] = byte(len(packet))
	packet[8] = 64
	packet[9] = 6
	copy(packet[12:16], source.Addr().AsSlice())
	copy(packet[16:20], destination.Addr().AsSlice())
	binary.BigEndian.PutUint16(packet[20:22], source.Port())
	binary.BigEndian.PutUint16(packet[22:24], destination.Port())
	packet[32] = 5 << 4 // data offset
	packet[33] = flags
	copy(packet[40:], payload)
	return packet
}

func TestCaptureCommentsJoinPacketsToTheirFlows(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Dir: dir, Application: "roar-prowl test"})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	if _, err := r.Start(context.Background(), tunParams(dir)); err != nil {
		t.Fatalf("Start: %v", err)
	}

	client := netip.AddrPortFrom(netip.MustParseAddr("192.0.2.10"), 54070)
	server := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), 443)
	r.Tap(Outbound, tcpPacket(client, server, 0x02, nil), PacketMeta{FlowID: "tcp-3", PID: 4242, Protocol: "tcp", Source: SourceTunnel})
	r.Tap(Outbound, tcpPacket(client, server, 0x02, nil), PacketMeta{Protocol: "tcp", Source: SourceTunnel})
	r.Tap(Outbound, tcpPacket(client, server, 0x18, []byte("hello")), PacketMeta{Source: SourceUpstream, Protocol: "tcp", LocalPort: 53111})

	result, err := r.Stop(context.Background())
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if len(result.Captures) != 1 {
		t.Fatalf("the capture is %+v", result.Captures)
	}
	packets := readPackets(t, result.Captures[0].Path)
	if len(packets) != 3 {
		t.Fatalf("the file holds %d packets", len(packets))
	}
	// readPackets does not keep the block body; re-read the file's blocks for
	// the first packet's options.
	data, err := os.ReadFile(result.Captures[0].Path)
	if err != nil {
		t.Fatalf("reading the capture: %v", err)
	}
	blocks := decodeBlocks(t, data)
	options := decodeOptions(t, blocks[2].body[20+((int(packets[0].captured)+3)&^3):])
	comment, ok := options[optEPBComment]
	if !ok || len(comment) != 1 {
		t.Fatalf("the first packet's options are %v", options)
	}
	parsed := parseComment(string(comment[0]))
	if parsed.FlowID != "tcp-3" || parsed.PID != 4242 || parsed.Source != SourceTunnel {
		t.Fatalf("the comment parsed back as %+v", parsed)
	}

	// Reading the file back reports the comment's join on the packet, and
	// the raw bytes when the read asks for them.
	read, err := r.Read(context.Background(), ipc.CaptureReadParams{ID: result.Captures[0].ID, Offset: 0, Limit: 10, Raw: true})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if len(read.Packets) != 3 {
		t.Fatalf("the read returned %d packets", len(read.Packets))
	}
	if read.Packets[0].FlowID != "tcp-3" || read.Packets[0].PID != 4242 {
		t.Fatalf("the first read packet is %+v", read.Packets[0])
	}
	if read.Packets[1].FlowID != "" || read.Packets[1].PID != 0 {
		t.Fatalf("an unjoined packet invented a join: %+v", read.Packets[1])
	}
	if read.Packets[2].FlowID != "" || read.Packets[2].PID != 0 {
		t.Fatalf("an upstream packet invented a flow: %+v", read.Packets[2])
	}
	raw, err := base64.StdEncoding.DecodeString(read.Packets[2].Raw)
	if err != nil {
		t.Fatalf("the raw bytes are not base64: %v", err)
	}
	if len(raw) == 0 || raw[0]>>4 != 4 {
		t.Fatalf("the raw bytes are % x", raw)
	}
	if len(read.Packets[2].Flags) == 0 || read.Packets[2].Flags[0] != "PSH" {
		t.Fatalf("the data segment's flags are %v", read.Packets[2].Flags)
	}

	// A query can filter on the comment's flow id.
	query, err := r.Query(context.Background(), ipc.PacketsQueryParams{CaptureID: result.Captures[0].ID, FlowID: "tcp-3", Limit: 10})
	if err != nil {
		t.Fatalf("Query: %v", err)
	}
	if len(query.Packets) != 1 || query.Packets[0].FlowID != "tcp-3" {
		t.Fatalf("the flow-id query returned %+v", query.Packets)
	}
}

func TestCaptureRecordsItsFlowsBesideItsPackets(t *testing.T) {
	dir := t.TempDir()
	sink := &events{}
	r := New(Config{Tunnel: liveTunnel, Dir: dir, Emitter: sink, Application: "roar-prowl test"})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	started, err := r.Start(context.Background(), tunParams(dir))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	id := started.Captures[0].ID

	r.Observe(ipc.Event{Type: ipc.EventFlowStarted, Flow: &ipc.FlowStart{
		ID: "tcp-9", Protocol: "tcp", Transport: "tcp",
		Client: ipc.Endpoint{Address: "192.0.2.10", Port: 54070},
		Server: ipc.Endpoint{Address: "203.0.113.7", Port: 443},
		StartedAt: 1700000000000, Inspection: ipc.InspectionPassthrough,
	}})
	r.Observe(ipc.Event{Type: ipc.EventFlowUpdated, ID: "tcp-9", Process: &ipc.ProcessInfo{PID: 4242, Name: "curl.exe"}})
	r.Tap(Outbound, tcpPacket(
		netip.AddrPortFrom(netip.MustParseAddr("192.0.2.10"), 54070),
		netip.AddrPortFrom(netip.MustParseAddr("203.0.113.7"), 443), 0x02, nil), PacketMeta{FlowID: "tcp-9", Source: SourceTunnel, Protocol: "tcp"})
	r.Observe(ipc.Event{Type: ipc.EventFlowFinished, Finish: &ipc.FlowFinish{ID: "tcp-9", EndedAt: 1700000001000, RequestBytes: 28, ResponseBytes: 518}})

	result, err := r.Stop(context.Background())
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if len(result.Captures) != 1 {
		t.Fatalf("the capture is %+v", result.Captures)
	}

	// The flows sidecar sits beside the file and one read merges its lines.
	read, err := r.Read(context.Background(), ipc.CaptureReadParams{ID: id, Offset: 0, Limit: 10})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if len(read.Flows) != 1 {
		t.Fatalf("the read reported %d flows", len(read.Flows))
	}
	flow := read.Flows[0]
	if flow.ID != "tcp-9" || flow.Protocol != "tcp" || flow.PID != 4242 || flow.Process != "curl.exe" ||
		flow.StartedAt != 1700000000000 || flow.EndedAt != 1700000001000 || flow.SentBytes != 28 || flow.RecvBytes != 518 {
		t.Fatalf("the merged flow is %+v", flow)
	}
	if flow.Type != "" {
		t.Fatalf("a merged flow kept its line type %q", flow.Type)
	}

	// Removing the capture takes the flow record with it.
	if removal, err := r.Remove(context.Background(), ipc.CaptureRemoveParams{ID: id}); err != nil || !removal.Removed {
		t.Fatalf("Remove = %+v, %v", removal, err)
	}
	if _, err := os.Stat(flowsPath(dir, id)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the flows sidecar survived the remove: %v", err)
	}
}

func TestADeviceCaptureDeliversAndCleansUpAfterARefusal(t *testing.T) {
	dir := t.TempDir()
	// A source that refuses: the capture that opened for it leaves nothing.
	r := New(Config{
		Tunnel:      liveTunnel,
		Dir:         dir,
		Application: "roar-prowl test",
		Device: func(context.Context, func(Direction, []byte)) (io.Closer, error) {
			return nil, errors.New("the driver is not installed")
		},
	})
	device := tunParams(dir)
	device.Mode = ipc.CaptureModeDevice
	if _, err := r.Start(context.Background(), device); err == nil || !errors.Is(err, ErrDeviceUnavailable) || !strings.Contains(err.Error(), "the driver is not installed") {
		t.Fatalf("a refusing source: %v", err)
	}
	if r.Active() {
		t.Fatal("a refused device capture is running")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("a refused device capture left %d files", len(entries))
	}

	// A source that opens delivers until it is closed by Stop.
	closed := false
	open := &deviceCloser{onClose: func() { closed = true }}
	var deliver func(Direction, []byte)
	r2 := New(Config{
		Tunnel:      liveTunnel,
		Dir:         dir,
		Application: "roar-prowl test",
		Device: func(_ context.Context, sink func(Direction, []byte)) (io.Closer, error) {
			deliver = sink
			return open, nil
		},
	})
	params := tunParams(dir)
	params.Mode = ipc.CaptureModeDevice
	started, err := r2.Start(context.Background(), params)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	// Ethernet-framed and raw, inbound and outbound: the platform source
	// normalises its frames through deliverIP, the way each platform file
	// does, and the recorder keeps what arrives.
	datagram := []byte{0x45, 0, 0, 20}
	frame := append([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x08, 0x00}, datagram...)
	deliverIP(deliver, Inbound, frame)
	deliverIP(deliver, Outbound, datagram)
	result, err := r2.Stop(context.Background())
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if !closed {
		t.Fatal("Stop did not close the device source")
	}
	packets := readPacketsOf(t, result.Captures[0].Path, "device:"+deviceDescription())
	if len(packets) != 2 {
		t.Fatalf("the file holds %d packets", len(packets))
	}
	if packets[0].data[0]>>4 != 4 {
		t.Fatalf("an Ethernet frame was stored with its header: % x", packets[0].data)
	}
	read, err := r2.Read(context.Background(), ipc.CaptureReadParams{ID: started.Captures[0].ID, Offset: 0, Limit: 10})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if len(read.Packets) != 2 || read.Packets[0].Direction != "inbound" || read.Packets[1].Direction != "outbound" {
		t.Fatalf("the device capture read back as %+v", read.Packets)
	}
	if read.Flows == nil || len(read.Flows) != 0 {
		t.Fatalf("a device capture's flows are %+v", read.Flows)
	}
}

type deviceCloser struct {
	onClose func()
	once    sync.Once
}

func (d *deviceCloser) Close() error {
	d.once.Do(d.onClose)
	return nil
}

func TestCaptureFlowLinesStopAtTheirBound(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Dir: dir, Application: "roar-prowl test"})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	started, err := r.Start(context.Background(), tunParams(dir))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	for i := 0; i < maxFlowLines+10; i++ {
		r.Observe(ipc.Event{Type: ipc.EventFlowStarted, Flow: &ipc.FlowStart{
			ID: fmt.Sprintf("tcp-%d", i), Protocol: "tcp", Transport: "tcp", StartedAt: int64(i),
		}})
	}
	if _, err := r.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	stat, err := os.Stat(flowsPath(dir, started.Captures[0].ID))
	if err != nil {
		t.Fatalf("the flows sidecar is missing: %v", err)
	}
	if stat.Size() == 0 {
		t.Fatal("the flows sidecar is empty")
	}
}

// A device capture records the device source and nothing else. While
// interception runs, the tunnel tap and the upstream socket tee keep calling
// Tap; their packets belong to a tunnel capture's view, and in a device capture
// they would be duplicates of what the device already saw, mislabelled under
// the file's single device interface.
func TestADeviceCaptureKeepsOnlyTheDevicesPackets(t *testing.T) {
	dir := t.TempDir()
	var deliver func(Direction, []byte)
	r := New(Config{
		Tunnel:      liveTunnel,
		Dir:         dir,
		Application: "roar-prowl test",
		Device: func(_ context.Context, sink func(Direction, []byte)) (io.Closer, error) {
			deliver = sink
			return &deviceCloser{onClose: func() {}}, nil
		},
	})
	params := tunParams(dir)
	params.Mode = ipc.CaptureModeDevice
	started, err := r.Start(context.Background(), params)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	datagram := []byte{0x45, 0, 0, 20}
	r.Tap(Outbound, datagram, PacketMeta{FlowID: "tcp-1"})
	r.Tap(Outbound, datagram, PacketMeta{Source: SourceUpstream, FlowID: "tcp-1"})
	deliverIP(deliver, Inbound, datagram)
	r.Tap(Inbound, datagram, PacketMeta{FlowID: "tcp-1"})
	if _, err := r.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	read, err := r.Read(context.Background(), ipc.CaptureReadParams{ID: started.Captures[0].ID, Offset: 0, Limit: 10})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if len(read.Packets) != 1 || read.Packets[0].Origin != SourceDevice || read.Packets[0].Direction != "inbound" {
		t.Fatalf("the device capture holds %+v, want only the one device packet", read.Packets)
	}
}

// TestADeviceCaptureKeepsWhatItsSourceDrainsOnClose pins the stop order: a
// source empties its queue as it closes (WinDivert after its receive
// shutdown), and the capture must still take those packets — a short capture
// is otherwise all tail and records nothing.
func TestADeviceCaptureKeepsWhatItsSourceDrainsOnClose(t *testing.T) {
	dir := t.TempDir()
	var deliver func(Direction, []byte)
	datagram := []byte{0x45, 0, 0, 20}
	source := &deviceCloser{onClose: func() {
		deliverIP(deliver, Inbound, datagram)
		deliverIP(deliver, Outbound, datagram)
	}}
	r := New(Config{
		Tunnel:      liveTunnel,
		Dir:         dir,
		Application: "roar-prowl test",
		Device: func(_ context.Context, sink func(Direction, []byte)) (io.Closer, error) {
			deliver = sink
			return source, nil
		},
	})
	params := tunParams(dir)
	params.Mode = ipc.CaptureModeDevice
	if _, err := r.Start(context.Background(), params); err != nil {
		t.Fatalf("Start: %v", err)
	}
	result, err := r.Stop(context.Background())
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if packets := readPacketsOf(t, result.Captures[0].Path, "device:"+deviceDescription()); len(packets) != 2 {
		t.Fatalf("the file holds %d of the 2 packets the source drained on close", len(packets))
	}
	// After the device is gone, nothing more is taken.
	deliverIP(deliver, Inbound, datagram)
}
