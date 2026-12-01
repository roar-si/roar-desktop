package capture

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

// events collects what a recorder emits.
type events struct {
	mu   sync.Mutex
	list []ipc.Event
}

func (e *events) Emit(event ipc.Event) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.list = append(e.list, event)
}

func (e *events) snapshot() []ipc.Event {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]ipc.Event(nil), e.list...)
}

// clock is a settable time source.
type clock struct{ ns atomic.Int64 }

func newClock(at time.Time) *clock {
	c := &clock{}
	c.ns.Store(at.UnixNano())
	return c
}

func (c *clock) Now() time.Time          { return time.Unix(0, c.ns.Load()) }
func (c *clock) Advance(d time.Duration) { c.ns.Add(int64(d)) }

func tunParams(dir string) ipc.CaptureStartParams {
	return ipc.CaptureStartParams{Dir: &dir, Mode: ipc.CaptureModeTun}
}

func liveTunnel() string { return "roar0" }

// readPackets decodes a capture file's packets, expecting the tunnel's name.
func readPackets(t *testing.T, path string) []decodedPacket {
	t.Helper()
	return readPacketsOf(t, path, liveTunnel())
}

// readPacketsOf decodes a capture file's packets and checks the interface it
// names.
func readPacketsOf(t *testing.T, path, iface string) []decodedPacket {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}
	blocks := decodeBlocks(t, data)
	if len(blocks) < 2 || blocks[0].kind != blockSectionHeader || blocks[1].kind != blockInterface {
		t.Fatalf("%s does not begin with a section and an interface", path)
	}
	if name := string(decodeOptions(t, blocks[1].body[8:])[optIfName][0]); name != iface {
		t.Fatalf("%s names interface %q", path, name)
	}
	var packets []decodedPacket
	for _, block := range blocks[2:] {
		if block.kind != blockEnhanced {
			t.Fatalf("%s holds a block of type %#x", path, block.kind)
		}
		packets = append(packets, decodePacket(t, block.body))
	}
	return packets
}

// waitFor polls until condition holds or fails the test.
func waitFor(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestStartRefusals(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()

	off := New(Config{Tunnel: func() string { return "" }})
	if _, err := off.Start(ctx, tunParams(dir)); !errors.Is(err, ErrNoTunnel) {
		t.Fatalf("a tunnel capture without a tunnel: %v", err)
	}

	r := New(Config{Tunnel: liveTunnel})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	device := tunParams(dir)
	device.Mode = ipc.CaptureModeDevice
	if _, err := r.Start(ctx, device); !errors.Is(err, ErrDeviceUnavailable) {
		t.Fatalf("a device capture: %v", err)
	}
	if _, err := r.Start(ctx, ipc.CaptureStartParams{Mode: ipc.CaptureModeTun}); !errors.Is(err, ErrNoDirectory) {
		t.Fatalf("no directory: %v", err)
	}
	if _, err := r.Start(ctx, ipc.CaptureStartParams{Dir: &dir, Mode: "wifi"}); err == nil {
		t.Fatal("an unknown mode was accepted")
	}
	if r.Active() {
		t.Fatal("a refused start left a capture running")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("refused starts wrote %d files", len(entries))
	}

	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer r.Stop(ctx)
	if _, err := r.Start(ctx, tunParams(dir)); !errors.Is(err, ErrRunning) {
		t.Fatalf("a second capture: %v", err)
	}
}

func TestCaptureRecordsBothDirectionsAndDescribesItsFile(t *testing.T) {
	dir := t.TempDir()
	sink := &events{}
	r := New(Config{Tunnel: liveTunnel, Emitter: sink, Dir: dir, Application: "roar-prowl test"})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()

	// A packet before the capture is not recorded anywhere.
	r.Tap(Outbound, ipPacket(60, 9), PacketMeta{})

	started, err := r.Start(ctx, tunParams(dir))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if len(started.Captures) != 1 || !started.Captures[0].Active || started.Captures[0].EndedAt != nil {
		t.Fatalf("the started list is %+v", started.Captures)
	}
	info := started.Captures[0]
	if filepath.Dir(info.Path) != dir || filepath.Base(info.Path) != "roar-capture-"+info.ID+".pcapng" {
		t.Fatalf("the file is %s for capture %s", info.Path, info.ID)
	}

	sent := make([][]byte, 0, 40)
	for i := 0; i < 40; i++ {
		packet := ipPacket(40+i*13, byte(i))
		direction := Outbound
		if i%3 == 0 {
			direction = Inbound
		}
		r.Tap(direction, packet, PacketMeta{})
		// The tap copies: scribbling over the caller's buffer afterwards
		// must not reach the file.
		original := append([]byte(nil), packet...)
		for j := range packet {
			packet[j] = 0xff
		}
		sent = append(sent, original)
	}

	stopped, err := r.Stop(ctx)
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if r.Active() {
		t.Fatal("the capture is still active after Stop")
	}
	r.Tap(Outbound, ipPacket(60, 1), PacketMeta{}) // after the stop: recorded nowhere

	if len(stopped.Captures) != 1 {
		t.Fatalf("the stopped list is %+v", stopped.Captures)
	}
	final := stopped.Captures[0]
	stat, err := os.Stat(final.Path)
	if err != nil {
		t.Fatal(err)
	}
	if final.Active || final.EndedAt == nil || final.Packets != 40 || final.Drops != 0 || final.Bytes != stat.Size() || final.Recovered {
		t.Fatalf("the closed capture is %+v (file %d bytes)", final, stat.Size())
	}
	if mode := stat.Mode().Perm(); mode&0o077 != 0 && os.PathSeparator == '/' {
		t.Fatalf("the capture file is readable by others: %v", mode)
	}

	packets := readPackets(t, final.Path)
	if len(packets) != 40 {
		t.Fatalf("the file holds %d packets, want 40", len(packets))
	}
	for i, p := range packets {
		want := Outbound
		if i%3 == 0 {
			want = Inbound
		}
		if !bytes.Equal(p.data, sent[i]) || Direction(p.flags) != want {
			t.Fatalf("packet %d differs or has direction %d, want %s", i, p.flags, want)
		}
		if i > 0 && p.stamp < packets[i-1].stamp {
			t.Fatalf("packet %d is earlier than packet %d", i, i-1)
		}
	}

	got := sink.snapshot()
	if len(got) != 2 || got[0].Type != ipc.EventCapture || got[0].State != "started" || got[1].State != "stopped" ||
		got[0].ID != final.ID || got[1].ID != final.ID || *got[1].Path != final.Path {
		t.Fatalf("the events are %+v", got)
	}

	// A fresh recorder — a daemon restart — lists the same file the same way.
	again, err := New(Config{Dir: dir}).List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(again.Captures) != 1 {
		t.Fatalf("after a restart the list is %+v", again.Captures)
	}
	relisted := again.Captures[0]
	if relisted.ID != final.ID || relisted.Path != final.Path || relisted.Packets != final.Packets ||
		relisted.Bytes != final.Bytes || relisted.StartedAt != final.StartedAt || *relisted.EndedAt != *final.EndedAt || relisted.Recovered {
		t.Fatalf("after a restart %+v, before %+v", relisted, final)
	}
}

func TestListShowsTheOpenFileWhileItIsWritten(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Dir: dir, FlushInterval: 10 * time.Millisecond})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatal(err)
	}
	defer r.Stop(ctx)
	for i := 0; i < 5; i++ {
		r.Tap(Outbound, ipPacket(100, byte(i)), PacketMeta{})
	}
	waitFor(t, "five packets in the open file", func() bool {
		list, _ := r.List(ctx)
		return len(list.Captures) == 1 && list.Captures[0].Packets == 5
	})
	list, _ := r.List(ctx)
	open := list.Captures[0]
	if !open.Active || open.EndedAt != nil {
		t.Fatalf("the open file is listed as %+v", open)
	}
	// The flush interval puts what was written on disk while the file is
	// still open, so the capture in progress can be read.
	waitFor(t, "the open file to be flushed", func() bool {
		stat, err := os.Stat(open.Path)
		return err == nil && stat.Size() == open.Bytes
	})
}

func TestQueueBoundsDropAndCount(t *testing.T) {
	dir := t.TempDir()
	// The byte budget admits one full-size packet at a time; the writer is
	// still blocked behind nothing, so the bound is exercised by a packet
	// larger than the whole budget.
	r := New(Config{Tunnel: liveTunnel, Dir: dir, QueueBytes: 1000})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatal(err)
	}
	r.Tap(Outbound, ipPacket(1001, 1), PacketMeta{}) // over the byte budget: dropped
	r.Tap(Outbound, ipPacket(500, 2), PacketMeta{})  // fits
	r.Tap(Outbound, nil, PacketMeta{})               // not a packet: dropped
	result, err := r.Stop(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got := result.Captures[0]; got.Packets != 1 || got.Drops != 2 {
		t.Fatalf("the capture is %+v, want 1 packet and 2 drops", got)
	}
}

func TestQueueDropsWhenTheWriterFallsBehind(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Dir: dir, QueuePackets: 4})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatal(err)
	}
	// A four-packet queue against a burst far faster than a file write: some
	// pushes must find it full. Which ones is a race; that every packet is
	// either in the file or counted as dropped is not.
	const pushed = 20000
	for i := 0; i < pushed; i++ {
		r.Tap(Outbound, ipPacket(40, byte(i)), PacketMeta{})
	}
	result, err := r.Stop(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := result.Captures[0]
	if got.Packets+got.Drops != pushed {
		t.Fatalf("%d written + %d dropped, want every one of %d packets accounted for", got.Packets, got.Drops, pushed)
	}
	if got.Packets != int64(len(readPackets(t, got.Path))) {
		t.Fatalf("the list counts %d packets, the file holds %d", got.Packets, len(readPackets(t, got.Path)))
	}
}

func TestRotationBySize(t *testing.T) {
	dir := t.TempDir()
	sink := &events{}
	r := New(Config{Tunnel: liveTunnel, Dir: dir, Emitter: sink})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	params := tunParams(dir)
	params.RotateMb = 1
	if _, err := r.Start(ctx, params); err != nil {
		t.Fatal(err)
	}
	const packets, size = 40, 60000 // 2.4 MB: three files of at most 1 MiB
	for i := 0; i < packets; i++ {
		r.Tap(Outbound, ipPacket(size, byte(i)), PacketMeta{})
		// Keep within the queue's byte budget; the test is about rotation.
		waitFor(t, "the writer", func() bool { return r.live.Load().queued.Load() == 0 })
	}
	result, err := r.Stop(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Captures) != 3 {
		t.Fatalf("%d files, want 3: %+v", len(result.Captures), result.Captures)
	}
	var total int64
	for _, info := range result.Captures {
		if info.Bytes > 1<<20 {
			t.Fatalf("%s is %d bytes, over the 1 MiB limit", info.ID, info.Bytes)
		}
		if int64(len(readPackets(t, info.Path))) != info.Packets {
			t.Fatalf("%s lists %d packets", info.ID, info.Packets)
		}
		total += info.Packets
	}
	if total != packets {
		t.Fatalf("the files hold %d packets, want %d", total, packets)
	}
	// Newest first, and named in sequence under one capture.
	if result.Captures[0].ID[:len(result.Captures[0].ID)-3]+"003" != result.Captures[0].ID ||
		result.Captures[2].ID[len(result.Captures[2].ID)-3:] != "001" {
		t.Fatalf("the files are not listed newest first: %s, %s", result.Captures[0].ID, result.Captures[2].ID)
	}
	var states []string
	for _, event := range sink.snapshot() {
		states = append(states, event.State)
	}
	want := []string{"started", "stopped", "started", "stopped", "started", "stopped"}
	if len(states) != len(want) {
		t.Fatalf("the events are %v", states)
	}
	for i := range want {
		if states[i] != want[i] {
			t.Fatalf("the events are %v, want %v", states, want)
		}
	}
}

func TestRotationByTime(t *testing.T) {
	dir := t.TempDir()
	now := newClock(time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC))
	r := New(Config{Tunnel: liveTunnel, Dir: dir, Now: now.Now, FlushInterval: 5 * time.Millisecond})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	params := tunParams(dir)
	params.RotateMinutes = 1
	if _, err := r.Start(ctx, params); err != nil {
		t.Fatal(err)
	}
	files := func() []ipc.CaptureInfo {
		list, _ := r.List(ctx)
		return list.Captures
	}
	// ticks waits out several flush ticks, each of which checks the limit.
	ticks := func() { time.Sleep(60 * time.Millisecond) }

	// An empty file never ages, however long it stays open.
	now.Advance(5 * time.Minute)
	ticks()
	if got := files(); len(got) != 1 {
		t.Fatalf("an empty capture rotated: %+v", got)
	}
	// The limit counts from the first packet: traffic resuming after a quiet
	// spell goes into the open file, which is not closed at once.
	r.Tap(Outbound, ipPacket(80, 1), PacketMeta{})
	waitFor(t, "the first packet", func() bool {
		got := files()
		return len(got) == 1 && got[0].Packets == 1
	})
	now.Advance(59 * time.Second)
	ticks()
	if got := files(); len(got) != 1 {
		t.Fatalf("the file rotated before a minute of packets: %+v", got)
	}
	// Past the limit, a flush tick rotates even with no new packet.
	now.Advance(2 * time.Second)
	waitFor(t, "the rotation", func() bool { return len(files()) == 2 })
	r.Tap(Outbound, ipPacket(80, 2), PacketMeta{})
	result, err := r.Stop(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Captures) != 2 || result.Captures[0].Packets != 1 || result.Captures[1].Packets != 1 {
		t.Fatalf("the files are %+v", result.Captures)
	}
	if result.Captures[0].StartedAt <= result.Captures[1].StartedAt {
		t.Fatalf("the second file does not start after the first: %+v", result.Captures)
	}
}

func TestRecoveryOfAFileTheDaemonDidNotClose(t *testing.T) {
	dir := t.TempDir()
	id := "20261129T101500Z-abcdef-001"
	path := capturePath(dir, id)
	data := writeCapture(t, []int64{
		time.Date(2026, 11, 29, 10, 15, 1, 0, time.UTC).UnixNano(),
		time.Date(2026, 11, 29, 10, 15, 2, 0, time.UTC).UnixNano(),
		time.Date(2026, 11, 29, 10, 15, 3, 0, time.UTC).UnixNano(),
	})
	// The daemon stopped with the last block half-written.
	if err := os.WriteFile(path, data[:len(data)-9], 0o600); err != nil {
		t.Fatal(err)
	}
	// Files that are not this package's are never listed or touched.
	for _, other := range []string{"notes.pcapng", "roar-capture-x.pcapng", "roar-capture-" + id + ".pcap"} {
		if err := os.WriteFile(filepath.Join(dir, other), []byte("not ours"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	r := New(Config{Dir: dir})
	list, err := r.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Captures) != 1 {
		t.Fatalf("the list is %+v", list.Captures)
	}
	got := list.Captures[0]
	wantStart := time.Date(2026, 11, 29, 10, 15, 1, 0, time.UTC).UnixMilli()
	wantEnd := time.Date(2026, 11, 29, 10, 15, 2, 0, time.UTC).UnixMilli()
	if got.ID != id || !got.Recovered || got.Active || got.Packets != 2 || got.Drops != 0 ||
		got.StartedAt != wantStart || got.EndedAt == nil || *got.EndedAt != wantEnd || got.Bytes != int64(len(data)-9) {
		t.Fatalf("the recovered capture is %+v", got)
	}
	// The scan is recorded, so the next list reads the sidecar and keeps the
	// recovered mark.
	if _, err := os.Stat(sidecarPath(dir, id)); err != nil {
		t.Fatalf("no sidecar after recovery: %v", err)
	}
	again, _ := New(Config{Dir: dir}).List(context.Background())
	if len(again.Captures) != 1 || again.Captures[0] != sameEnd(got, again.Captures[0]) || !again.Captures[0].Recovered {
		t.Fatalf("the second list is %+v, the first %+v", again.Captures, got)
	}
}

// sameEnd returns a with b's EndedAt pointer when both point at the same
// time, so two infos compare by value.
func sameEnd(a, b ipc.CaptureInfo) ipc.CaptureInfo {
	if a.EndedAt != nil && b.EndedAt != nil && *a.EndedAt == *b.EndedAt {
		a.EndedAt = b.EndedAt
	}
	return a
}

func TestAnInvalidSidecarIsIgnoredAndTheFileRecovered(t *testing.T) {
	dir := t.TempDir()
	id := "20261129T101500Z-012345-001"
	if err := os.WriteFile(capturePath(dir, id), writeCapture(t, []int64{5_000_000_000}), 0o600); err != nil {
		t.Fatal(err)
	}
	// A sidecar for another capture, with negative counts, is not believed.
	if err := os.WriteFile(sidecarPath(dir, id), []byte(`{"id":"other","startedAt":1,"endedAt":0,"packets":-1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	list, _ := New(Config{Dir: dir}).List(context.Background())
	if len(list.Captures) != 1 || !list.Captures[0].Recovered || list.Captures[0].Packets != 1 {
		t.Fatalf("the list is %+v", list.Captures)
	}
}

func TestAWriteFailureEndsTheCaptureAndSaysSo(t *testing.T) {
	dir := t.TempDir()
	sink := &events{}
	r := New(Config{Tunnel: liveTunnel, Dir: dir, Emitter: sink, FlushInterval: 5 * time.Millisecond})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatal(err)
	}
	s := r.live.Load()
	s.segMu.Lock()
	file := s.segment.file
	s.segMu.Unlock()
	// The file goes away underneath the writer, as a full or removed disk
	// would take it: the next flush fails.
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	r.Tap(Outbound, ipPacket(100, 1), PacketMeta{})
	waitFor(t, "the capture to end", func() bool { return !r.Active() })
	select {
	case <-s.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the writer did not exit after the failure")
	}
	var diagnosed, stopped bool
	for _, event := range sink.snapshot() {
		if event.Type == ipc.EventDiagnostic && event.Kind == ipc.DiagnosticCapture && event.Level == ipc.LevelError {
			diagnosed = true
		}
		if event.Type == ipc.EventCapture && event.State == "stopped" {
			stopped = true
		}
	}
	if !diagnosed || !stopped {
		t.Fatalf("the events are %+v", sink.snapshot())
	}
	// A stop after the failure is an ordinary list.
	if _, err := r.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	// A new capture can start.
	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatalf("a capture after a failed one: %v", err)
	}
	r.Stop(ctx)
}

func TestConcurrentTapsAndStopAccountForEveryPacket(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Dir: dir})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	if _, err := r.Start(ctx, tunParams(dir)); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var tapped atomic.Int64
	stop := make(chan struct{})
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				if r.Active() {
					r.Tap(Direction(1+g%2), ipPacket(64, byte(i)), PacketMeta{})
					tapped.Add(1)
				}
			}
		}(g)
	}
	time.Sleep(50 * time.Millisecond)
	result, err := r.Stop(ctx)
	close(stop)
	wg.Wait()
	if err != nil {
		t.Fatal(err)
	}
	got := result.Captures[0]
	if got.Packets == 0 || int64(len(readPackets(t, got.Path))) != got.Packets {
		t.Fatalf("the capture is %+v", got)
	}
	// Taps that raced the stop are recorded nowhere, never half-written.
	if got.Packets+got.Drops > tapped.Load() {
		t.Fatalf("%d + %d accounted for, more than the %d taps", got.Packets, got.Drops, tapped.Load())
	}
}

func TestStopWithAnExpiredContextLetsTheWriterFinish(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Dir: dir})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	if _, err := r.Start(context.Background(), tunParams(dir)); err != nil {
		t.Fatal(err)
	}
	s := r.live.Load()
	r.Tap(Outbound, ipPacket(64, 1), PacketMeta{})
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	// Whether the writer beat the cancelled context is a race; both answers
	// must leave the capture ended and its file closed.
	_, _ = r.Stop(expired)
	if r.Active() {
		t.Fatal("the capture is still active")
	}
	select {
	case <-s.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the writer did not finish")
	}
	list, _ := r.List(context.Background())
	if len(list.Captures) != 1 || list.Captures[0].Active || list.Captures[0].Packets != 1 {
		t.Fatalf("the list is %+v", list.Captures)
	}
}

// The sidecar is little-endian-agnostic JSON; this guards the one binary
// assumption List makes about a file it recovers.
func TestRecoveredFilesMustBeginWithASection(t *testing.T) {
	dir := t.TempDir()
	id := "20261129T101500Z-fedcba-001"
	bogus := make([]byte, 64)
	binary.LittleEndian.PutUint32(bogus, blockEnhanced)
	if err := os.WriteFile(capturePath(dir, id), bogus, 0o600); err != nil {
		t.Fatal(err)
	}
	list, _ := New(Config{Dir: dir}).List(context.Background())
	if len(list.Captures) != 0 {
		t.Fatalf("a file that is not a capture was listed: %+v", list.Captures)
	}
}

// TestCurrentCaptureNamesTheRunningFile pins what a flow is stamped with: the
// id of the file being written while it runs, and nothing before or after.
func TestCurrentCaptureNamesTheRunningFile(t *testing.T) {
	dir := t.TempDir()
	r := New(Config{Tunnel: liveTunnel, Emitter: &events{}, Dir: dir, Application: "roar-prowl test"})
	t.Cleanup(func() { _, _ = r.Stop(context.Background()) })
	ctx := context.Background()
	if id := r.CurrentCapture(); id != "" {
		t.Fatalf("an idle recorder names capture %q", id)
	}
	started, err := r.Start(ctx, tunParams(dir))
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if got, want := r.CurrentCapture(), started.Captures[0].ID; got != want {
		t.Fatalf("the running capture is %q, want the started file %q", got, want)
	}
	if _, err := r.Stop(ctx); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if id := r.CurrentCapture(); id != "" {
		t.Fatalf("a stopped recorder still names capture %q", id)
	}
}
