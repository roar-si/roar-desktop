package netstack

import (
	"errors"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/tun"

	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

// stubDevice is a Device the tests fully control: what its reads produce and
// fail with, what its writes do, and what closing means. It exists so the
// endpoint's contracts — headroom, batching, drop counting, close semantics —
// can be proven without a privileged device.
type stubDevice struct {
	mu        sync.Mutex
	mtu       int
	mtuErr    error
	readErr   error
	readOnce  bool
	toRead    chan []byte
	writeFunc func([][]byte) error
	writes    [][]byte
	closed    chan struct{}
	closeErr  error
	closeOnce sync.Once
	closeN    int
	events    chan tun.Event
}

func newStubDevice() *stubDevice {
	return &stubDevice{
		mtu:    1500,
		toRead: make(chan []byte),
		closed: make(chan struct{}),
		events: make(chan tun.Event, 1),
	}
}

func (d *stubDevice) Read(bufs [][]byte, sizes []int) (int, error) {
	d.mu.Lock()
	err := d.readErr
	once := d.readOnce
	if once {
		d.readErr = nil
		d.readOnce = false
	}
	d.mu.Unlock()
	if err != nil {
		return 0, err
	}
	select {
	case packet := <-d.toRead:
		if len(packet) > len(bufs[0])-tun.Headroom {
			return 0, tun.ErrMalformed
		}
		copy(bufs[0][tun.Headroom:], packet)
		sizes[0] = len(packet)
		return 1, nil
	case <-d.closed:
		return 0, tun.ErrClosed
	}
}

func (d *stubDevice) Write(packets [][]byte) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.writeFunc != nil {
		if err := d.writeFunc(packets); err != nil {
			return err
		}
	}
	for _, packet := range packets {
		d.writes = append(d.writes, append([]byte(nil), packet...))
	}
	return nil
}

func (d *stubDevice) Name() string { return "stub" }

func (d *stubDevice) MTU() (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.mtu, d.mtuErr
}

func (d *stubDevice) Events() <-chan tun.Event { return d.events }

func (d *stubDevice) Close() error {
	d.closeOnce.Do(func() {
		close(d.closed)
		d.mu.Lock()
		d.closeN++
		d.mu.Unlock()
	})
	return d.closeErr
}

// written returns the packets the device accepted, each a copy of the whole
// buffer including its headroom.
func (d *stubDevice) written() [][]byte {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([][]byte, len(d.writes))
	copy(out, d.writes)
	return out
}

// deliver makes the read loop consume one packet, which also proves the loop
// is alive: the unbuffered channel send completes only when Read takes it.
func (d *stubDevice) deliver(packet []byte) {
	d.toRead <- packet
}

// deliverAfterClose sends a packet whose send cannot complete; the test uses
// it with a timeout to prove nothing is consumed after close.
func (d *stubDevice) deliverAfterClose() bool {
	select {
	case d.toRead <- []byte{0x40}:
		return true
	case <-time.After(100 * time.Millisecond):
		return false
	}
}

// openStub is Open against a stub, with the usual failure reporting.
func openStub(t *testing.T, config Config, device *stubDevice) *Stack {
	t.Helper()
	s, err := Open(config, device)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// ipv4Packet builds a whole, valid IPv4 packet carrying payload, for tests
// that feed the read loop by hand.
func ipv4Packet(payload []byte) []byte {
	packet := make(header.IPv4, header.IPv4MinimumSize+len(payload))
	header.IPv4(packet).Encode(&header.IPv4Fields{
		TotalLength: uint16(len(packet)),
		TTL:         64,
		Protocol:    uint8(header.UDPProtocolNumber),
		SrcAddr:     tcpip.AddrFrom4([4]byte{192, 0, 2, 10}),
		DstAddr:     tcpip.AddrFrom4([4]byte{203, 0, 113, 7}),
	})
	copy(packet[header.IPv4MinimumSize:], payload)
	return packet
}

/* ───────────── The reply direction ───────────── */

// TestWritePacketsHandsStackPacketsToTheDeviceWithHeadroom proves the reply
// direction end to end at the boundary: what the stack writes lands in the
// device's buffers, laid out at the tunnel's headroom, contents intact.
func TestWritePacketsHandsStackPacketsToTheDeviceWithHeadroom(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)

	payload := []byte("the packet's payload")
	packet := ipv4Packet(payload)
	pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(packet)})
	defer pkt.DecRef()
	var list stack.PacketBufferList
	list.PushBack(pkt)

	written, err := s.ep.WritePackets(list)
	if err != nil {
		t.Fatalf("WritePackets: %v", err)
	}
	if written != 1 {
		t.Fatalf("WritePackets wrote %d packets, want 1", written)
	}

	got := device.written()
	if len(got) != 1 {
		t.Fatalf("the device received %d packets, want 1", len(got))
	}
	if len(got[0]) != tun.Headroom+len(packet) {
		t.Fatalf("the written buffer is %d bytes, want %d of headroom plus the %d-byte packet", len(got[0]), tun.Headroom, len(packet))
	}
	for _, b := range got[0][:tun.Headroom] {
		if b != 0 {
			t.Fatal("the headroom of a written packet is not left unused")
		}
	}
	if string(got[0][tun.Headroom:]) != string(packet) {
		t.Fatal("the packet was altered on its way to the device")
	}

	stats := s.Stats()
	if stats.PacketsOut != 1 || stats.BytesOut != int64(len(packet)) {
		t.Fatalf("the outbound counters say %+v, want one packet of %d bytes", stats, len(packet))
	}
}

// TestWritePacketsCountsTheWholeBatchAsDroppedWhenTheDeviceRefuses is the
// failure half of the reply direction: a device that refuses a write must
// produce a counted drop and an error, never a fabricated success.
func TestWritePacketsCountsTheWholeBatchAsDroppedWhenTheDeviceRefuses(t *testing.T) {
	device := newStubDevice()
	refused := errors.New("the ring is full")
	device.writeFunc = func([][]byte) error { return refused }
	s := openStub(t, Config{}, device)

	pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(ipv4Packet(nil))})
	defer pkt.DecRef()
	var list stack.PacketBufferList
	list.PushBack(pkt)

	if _, err := s.ep.WritePackets(list); err == nil {
		t.Fatal("a refused write was reported as success")
	}
	stats := s.Stats()
	if stats.Dropped != 1 {
		t.Fatalf("the drop counter = %d, want 1", stats.Dropped)
	}
	if stats.PacketsOut != 0 || stats.BytesOut != 0 {
		t.Fatalf("dropped packets were also counted as written: %+v", stats)
	}
}

// TestWritePacketsWritesABatchInOneCall proves batching survives the
// endpoint: several packets in one list reach the device as one write, which
// is what keeps a ring-buffer tunnel efficient.
func TestWritePacketsWritesABatchInOneCall(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)

	var list stack.PacketBufferList
	pkts := make([]*stack.PacketBuffer, 3)
	for i := range pkts {
		pkts[i] = stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(ipv4Packet([]byte{byte(i)}))})
		defer pkts[i].DecRef()
		list.PushBack(pkts[i])
	}

	written, err := s.ep.WritePackets(list)
	if err != nil {
		t.Fatalf("WritePackets: %v", err)
	}
	if written != 3 {
		t.Fatalf("WritePackets wrote %d packets, want 3", written)
	}
	if got := len(device.written()); got != 3 {
		t.Fatalf("the device saw %d packets, want 3", got)
	}
}

// TestWritePacketsOnAClosedStackRefuses proves the endpoint cannot be written
// to after the stack is gone.
func TestWritePacketsOnAClosedStackRefuses(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(ipv4Packet(nil))})
	defer pkt.DecRef()
	var list stack.PacketBufferList
	list.PushBack(pkt)

	if _, err := s.ep.WritePackets(list); err == nil {
		t.Fatal("a write to a closed stack's endpoint succeeded")
	}
}

/* ───────────── The read direction ───────────── */

// TestReadLoopRefusesNonIPPacketsFromTheDevice proves the stack never sees a
// packet that is not IP: a Device that breaks its contract has its packet
// counted and skipped, and the loop keeps reading.
func TestReadLoopRefusesNonIPPacketsFromTheDevice(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)

	device.deliver([]byte{0x30, 0x00}) // version nibble 3: not an IP packet
	if !waitFor(t, func() bool { return s.Stats().Malformed == 1 }) {
		t.Fatalf("the malformed counter = %d, want 1", s.Stats().Malformed)
	}

	// The loop is still alive: the next packet is consumed normally.
	device.deliver(ipv4Packet(nil))
	if !waitFor(t, func() bool { return s.Stats().PacketsIn == 1 }) {
		t.Fatalf("the inbound counter = %d, want 1 after the malformed packet", s.Stats().PacketsIn)
	}
	if s.Stats().Malformed != 1 {
		t.Fatalf("the malformed counter moved to %d, want 1", s.Stats().Malformed)
	}
}

// TestReadLoopCountsReadErrorsAndSurvivesThem proves a device that fails
// without closing does not take the loop down and does not spin it.
func TestReadLoopCountsReadErrorsAndSurvivesThem(t *testing.T) {
	device := newStubDevice()
	device.readErr = errors.New("transient")
	device.readOnce = true
	s := openStub(t, Config{}, device)

	if !waitFor(t, func() bool { return s.Stats().ReadErrors == 1 }) {
		t.Fatalf("the read-error counter = %d, want 1", s.Stats().ReadErrors)
	}

	device.deliver(ipv4Packet(nil))
	if !waitFor(t, func() bool { return s.Stats().PacketsIn == 1 }) {
		t.Fatalf("the inbound counter = %d, want 1 after the error", s.Stats().PacketsIn)
	}
}

// TestCloseUnblocksAWaitingReadAndStopsTheLoop is the shutdown contract: the
// read loop ends when the stack closes, even though it is blocked inside the
// device, and no packet is delivered after the close.
func TestCloseUnblocksAWaitingReadAndStopsTheLoop(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)

	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	select {
	case <-s.ep.done:
	default:
		t.Fatal("Close returned while the read loop was still running")
	}
	if device.deliverAfterClose() {
		t.Fatal("a packet was consumed after the stack was closed")
	}
}

/* ───────────── The link endpoint's self-description ───────────── */

// TestTheEndpointDescribesARawIPLink pins the properties the stack relies on:
// no link header to reserve space for, no hardware address, no neighbor
// discovery, no checksum offload — a TUN is a raw point-to-point IP link.
func TestTheEndpointDescribesARawIPLink(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)

	if got := s.ep.MaxHeaderLength(); got != 0 {
		t.Fatalf("MaxHeaderLength = %d, want 0", got)
	}
	if got := s.ep.LinkAddress(); got != "" {
		t.Fatalf("LinkAddress = %q, want none", got)
	}
	if got := s.ep.ARPHardwareType(); got != header.ARPHardwareNone {
		t.Fatalf("ARPHardwareType = %d, want ARPHardwareNone", got)
	}
	if got := s.ep.Capabilities(); got != 0 {
		t.Fatalf("Capabilities = %d, want none", got)
	}
	if got := s.ep.MTU(); got != 1500 {
		t.Fatalf("MTU = %d, want the device's 1500", got)
	}
	if !s.ep.ParseHeader(stack.NewPacketBuffer(stack.PacketBufferOptions{})) {
		t.Fatal("ParseHeader refused a headerless packet")
	}
}

// waitFor polls condition until it holds or the deadline passes. Packet paths
// are asynchronous; every assertion about a counter uses this.
func waitFor(t *testing.T, condition func() bool) bool {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return true
		}
		time.Sleep(2 * time.Millisecond)
	}
	return condition()
}
