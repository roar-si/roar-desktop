// Package capture writes live packet captures: every IP packet that crosses
// the tunnel, in both directions, to pcapng files in the daemon's capture
// directory.
//
// The decisions this package owns:
//
//   - The packet path never waits. Tap copies a packet into a bounded queue and
//     returns; a packet that does not fit — the queue holds too many packets or
//     too many bytes — is dropped and counted, and the count is reported with
//     the file it belongs to. A capture that falls behind loses packets it says
//     it lost; it never slows the tunnel.
//
//   - One writer per capture. A single goroutine owns the open file, so blocks
//     are written whole and in arrival order, and rotation — by size, by time,
//     whichever the person set first — happens between blocks. A file's time
//     limit counts from its first packet, so a quiet capture produces no empty
//     files and does not close a file the moment traffic resumes.
//
//   - Files that describe themselves. Every closed file gets a sidecar with its
//     counts and times, so a list after a daemon restart reports the same
//     numbers. A file the daemon never closed (it stopped mid-capture) is read
//     back once, its whole blocks counted, and reported as recovered with an
//     unknown drop count rather than as a clean capture.
//
//   - A capture belongs to interception. A tunnel capture starts only while
//     the tunnel exists, and the engine ends it before it tears interception
//     down, so a file never claims to cover time when nothing was captured.
//
// Device capture (the physical interface and loopback, through WinDivert, pf
// or AF_PACKET) is a separate packet source that is not in this build;
// Start refuses it by name instead of capturing nothing.
package capture

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"roar.app/prowl/internal/ipc"
)

// Defaults for the bounds a zero Config leaves out.
const (
	// DefaultQueuePackets bounds how many packets wait for the writer.
	DefaultQueuePackets = 8192
	// DefaultQueueBytes bounds the bytes those packets hold, so a burst of
	// full-size frames cannot grow the daemon's memory past this.
	DefaultQueueBytes = 32 << 20
	// DefaultFlushInterval is how often buffered blocks reach the file, so a
	// capture in progress is readable up to about this long ago.
	DefaultFlushInterval = time.Second
	// MaxListed is the most captures List reports, newest first; it is the
	// wire contract's own bound.
	MaxListed = 1000
)

// sidecarLimit bounds a sidecar a list will read; the daemon's own are a few
// hundred bytes.
const sidecarLimit = 16 << 10

// ErrRunning, ErrNoTunnel and ErrDeviceUnavailable are the refusals Start
// gives; the engine reports each as E_CAPTURE with its message.
var (
	ErrRunning  = errors.New("a capture is already running; stop it before starting another")
	ErrNoTunnel = errors.New("interception is not running through the tunnel, so there are no tunnel packets to capture; turn on transparent interception first")
	// ErrDeviceUnavailable is what a build without a device packet source —
	// or one whose platform source refused to open, WinDivert's driver
	// absent among them — answers a device capture with. The message names
	// the platform's own cause when there is one; a device capture that
	// cannot open never pretends to capture nothing.
	ErrDeviceUnavailable = errors.New("capturing from the network device is not available in this build; capture through the tunnel instead")
	ErrNoDirectory       = errors.New("no capture directory was given")
)

// DeviceOpener opens the platform's device packet source: WinDivert on
// Windows, BPF on macOS, AF_PACKET on Linux. The source delivers every packet
// it reads to deliver from its own goroutines until the returned closer is
// closed; deliver must not block. A nil Device in Config means this build has
// no device capture, and Start refuses the mode rather than capturing nothing.
type DeviceOpener func(ctx context.Context, deliver func(Direction, []byte)) (io.Closer, error)

// Emitter receives the capture's events: a file started or stopped, and a
// diagnostic when writing fails.
type Emitter interface {
	Emit(event ipc.Event)
}

// Config is what a recorder needs. The zero value is usable with a Tunnel
// lookup; every bound has a default.
type Config struct {
	// Logger receives the recorder's own decisions. Nil means the default.
	Logger *slog.Logger
	// Emitter receives capture events. Nil runs silently.
	Emitter Emitter
	// Tunnel names the tunnel interception runs through, or returns empty
	// while there is none. A tunnel capture needs one.
	Tunnel func() string
	// Dir is the daemon's capture directory, which List reads even before
	// the first capture of this process.
	Dir string
	// Application names the writer in each file's section header.
	Application string
	// QueuePackets and QueueBytes bound the packets waiting for the writer.
	QueuePackets int
	QueueBytes   int64
	// FlushInterval is how often buffered blocks are written to the file.
	FlushInterval time.Duration
	// Now is the clock. Nil is time.Now.
	Now func() time.Time
	// Device opens the platform's device packet source for a device capture.
	// Nil means this build has none, and device capture is refused by name.
	Device DeviceOpener
}

func (c Config) withDefaults() Config {
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	if c.QueuePackets <= 0 {
		c.QueuePackets = DefaultQueuePackets
	}
	if c.QueueBytes <= 0 {
		c.QueueBytes = DefaultQueueBytes
	}
	if c.FlushInterval <= 0 {
		c.FlushInterval = DefaultFlushInterval
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.Tunnel == nil {
		c.Tunnel = func() string { return "" }
	}
	return c
}

// Recorder runs at most one capture at a time and lists the capture files. It
// implements the engine's CaptureSink, and its Tap is what the backend's
// tunnel calls for every packet.
type Recorder struct {
	config Config
	logger *slog.Logger

	// opMu serialises Start, Stop and List.
	opMu sync.Mutex
	// live is the running capture, or nil. Tap reads it without a lock.
	live atomic.Pointer[session]

	// dirsMu guards dirs: every directory a capture of this process wrote
	// into, so List finds files outside the default directory too.
	dirsMu sync.Mutex
	dirs   map[string]struct{}
}

// New builds a recorder. Nothing is opened until Start.
func New(config Config) *Recorder {
	config = config.withDefaults()
	r := &Recorder{config: config, logger: config.Logger, dirs: map[string]struct{}{}}
	if config.Dir != "" {
		r.dirs[filepath.Clean(config.Dir)] = struct{}{}
	}
	return r
}

// Tap records one packet in the running capture, if there is one. It never
// blocks and never retains packet: the bytes are copied before it returns.
// It is safe to call from every goroutine that moves packets. The meta rides
// in the packet block's comment, which is what makes the file self-describing.
func (r *Recorder) Tap(direction Direction, packet []byte, meta PacketMeta) {
	s := r.live.Load()
	if s == nil {
		return
	}
	// A device capture records its device source and nothing else: the
	// tunnel tap and the upstream socket tee describe the tunnel's view, and
	// the device already sees the same traffic on the wire — in its file they
	// would be duplicates, mislabelled under its single device interface.
	if s.device != nil {
		return
	}
	s.push(r.config.Now().UnixNano(), direction, packet, meta)
}

// Active reports whether a capture is running.
func (r *Recorder) Active() bool { return r.live.Load() != nil }

// CurrentCapture names the file the running capture is writing, or "" when
// nothing is capturing. Rotation moves it to the next file, so a flow started
// after a rotation names the file its first packets are in.
func (r *Recorder) CurrentCapture() string {
	s := r.live.Load()
	if s == nil {
		return ""
	}
	s.segMu.Lock()
	defer s.segMu.Unlock()
	if s.segment == nil {
		return ""
	}
	return s.segment.id
}

// Observe turns a flow event into the running capture's flows sidecar. It is
// what the daemon's event sink calls for every flow-started, flow-updated and
// flow-finished event, so a capture file records the flows it saw even after
// they have left the flow history. Without a running capture it does nothing.
func (r *Recorder) Observe(event ipc.Event) {
	s := r.live.Load()
	if s == nil {
		return
	}
	switch event.Type {
	case ipc.EventFlowStarted:
		if event.Flow == nil {
			return
		}
		flow := event.Flow
		s.recordFlow(ipc.CaptureFlow{
			Type:       "started",
			ID:         flow.ID,
			Protocol:   flow.Protocol,
			Transport:  flow.Transport,
			Client:     endpointString(flow.Client.Address, flow.Client.Port),
			Server:     endpointString(flow.Server.Address, flow.Server.Port),
			Host:       flow.Host,
			StartedAt:  flow.StartedAt,
			Inspection: flow.Inspection,
		})
	case ipc.EventFlowUpdated:
		if event.Process == nil {
			return
		}
		s.recordFlow(ipc.CaptureFlow{
			Type:    "updated",
			ID:      event.ID,
			PID:     event.Process.PID,
			Process: event.Process.Name,
		})
	case ipc.EventFlowFinished:
		if event.Finish == nil {
			return
		}
		finish := event.Finish
		s.recordFlow(ipc.CaptureFlow{
			Type:      "finished",
			ID:        finish.ID,
			EndedAt:   finish.EndedAt,
			SentBytes: finish.RequestBytes,
			RecvBytes: finish.ResponseBytes,
		})
	}
}

// endpointString renders an event's endpoint as address:port. A port of zero
// — ICMP has none — leaves the address alone.
func endpointString(address string, port int) string {
	if address == "" {
		return ""
	}
	if port == 0 {
		return address
	}
	return address + ":" + strconv.Itoa(port)
}

// Start begins a capture and returns the list with its first file in it.
func (r *Recorder) Start(ctx context.Context, params ipc.CaptureStartParams) (ipc.CapturesResult, error) {
	if err := params.Validate(); err != nil {
		return ipc.CapturesResult{}, err
	}
	r.opMu.Lock()
	defer r.opMu.Unlock()

	if r.live.Load() != nil {
		return ipc.CapturesResult{}, ErrRunning
	}
	iface := ""
	switch params.Mode {
	case ipc.CaptureModeDevice:
		if r.config.Device == nil {
			return ipc.CapturesResult{}, ErrDeviceUnavailable
		}
		iface = "device:" + deviceDescription()
	case ipc.CaptureModeTun:
		tunnel := r.config.Tunnel()
		if tunnel == "" {
			return ipc.CapturesResult{}, ErrNoTunnel
		}
		iface = tunnel
	default:
		return ipc.CapturesResult{}, fmt.Errorf("mode %q must be %q or %q", params.Mode, ipc.CaptureModeTun, ipc.CaptureModeDevice)
	}
	if params.Dir == nil || *params.Dir == "" {
		return ipc.CapturesResult{}, ErrNoDirectory
	}
	dir := filepath.Clean(*params.Dir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ipc.CapturesResult{}, fmt.Errorf("creating the capture directory %s: %w", dir, err)
	}

	id, err := newSessionID(r.config.Now())
	if err != nil {
		return ipc.CapturesResult{}, err
	}
	s := &session{
		recorder:   r,
		id:         id,
		dir:        dir,
		iface:      iface,
		rotateSize: int64(params.RotateMb) << 20,
		rotateAge:  time.Duration(params.RotateMinutes) * time.Minute,
		queue:      make(chan record, r.config.QueuePackets),
		maxQueued:  r.config.QueueBytes,
		done:       make(chan struct{}),
		finished:   make(chan struct{}),
	}
	// The first file is opened here, not in the writer, so a directory the
	// daemon cannot write into is the caller's answer rather than a
	// diagnostic after the fact.
	if err := s.openSegment(); err != nil {
		return ipc.CapturesResult{}, err
	}

	if params.Mode == ipc.CaptureModeDevice {
		// The writer runs before the source opens, so a source that refuses
		// — WinDivert's driver missing, BPF without privilege — can end the
		// capture it opened for, and the capture that opened leaves nothing
		// behind. The source outlives the request that started it: the
		// capture's own Stop closes it, not the RPC's return.
		source, err := r.config.Device(context.WithoutCancel(ctx), func(direction Direction, packet []byte) {
			s.push(r.config.Now().UnixNano(), direction, packet, PacketMeta{Source: SourceDevice})
		})
		if err != nil {
			r.live.Store(s)
			go s.run()
			s.stop()
			<-s.finished
			r.live.CompareAndSwap(s, nil)
			r.discardCapture(dir, id)
			return ipc.CapturesResult{}, fmt.Errorf("%w: %s", ErrDeviceUnavailable, err)
		}
		s.device = source
	}

	r.dirsMu.Lock()
	r.dirs[dir] = struct{}{}
	r.dirsMu.Unlock()

	r.live.Store(s)
	go s.run()
	r.logger.Info("capture: started", "id", id, "dir", dir, "interface", iface,
		"mode", params.Mode, "rotateMb", params.RotateMb, "rotateMinutes", params.RotateMinutes)
	return r.listLocked(), nil
}

// discard ends a capture that opened its first file and then failed, taking
// every file it created with it: a capture the caller never saw must not
// appear in the list.
func (r *Recorder) discardCapture(dir, id string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	prefix := "roar-capture-" + id + "-"
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, prefix) && (strings.HasSuffix(name, ".pcapng") || strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".flows.jsonl")) {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

// Stop ends the running capture, waits for its last file to be closed, and
// returns the list. Without a running capture it only lists. If ctx ends
// before the writer has finished, the writer still finishes on its own and
// the error says so.
func (r *Recorder) Stop(ctx context.Context) (ipc.CapturesResult, error) {
	r.opMu.Lock()
	defer r.opMu.Unlock()

	s := r.live.Swap(nil)
	if s != nil {
		s.stop()
		select {
		case <-s.finished:
		case <-ctx.Done():
			return r.listLocked(), fmt.Errorf("the capture %s is still writing its last packets: %w", s.id, ctx.Err())
		}
		r.logger.Info("capture: stopped", "id", s.id)
	}
	return r.listLocked(), nil
}

// List reports the capture files, newest first.
func (r *Recorder) List(context.Context) (ipc.CapturesResult, error) {
	r.opMu.Lock()
	defer r.opMu.Unlock()
	return r.listLocked(), nil
}

// fileName matches the files this package writes; nothing else in a capture
// directory is listed, read or recovered.
var fileName = regexp.MustCompile(`^roar-capture-([0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}-[0-9]{3,6})\.pcapng$`)

// captureID matches a capture id the control plane may name. It mirrors
// ipc's own check; the daemon still validates every request at the wire edge,
// and this one keeps direct callers from naming a path.
var captureID = regexp.MustCompile(`^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}(-[0-9]{3,6})?$`)

// captureFile finds the file for id in every directory this process has
// written into. It never joins a caller-supplied substring into a path: the id
// must match captureID first.
func (r *Recorder) captureFile(id string) (string, bool) {
	if !captureID.MatchString(id) {
		return "", false
	}
	r.dirsMu.Lock()
	dirs := make([]string, 0, len(r.dirs))
	for dir := range r.dirs {
		dirs = append(dirs, dir)
	}
	r.dirsMu.Unlock()
	for _, dir := range dirs {
		path := capturePath(dir, id)
		if stat, err := os.Stat(path); err == nil && stat.Mode().IsRegular() {
			return path, true
		}
	}
	return "", false
}

// Capture read limits, matching the ipc package's own bounds.
const (
	// maxRawPacket is the most of one packet a read returns as raw bytes.
	maxRawPacket = ipc.MaxCaptureRawBytes
)

// applyComment fills one decoded packet from its block's comment: the flow
// and process the packet was captured with, and which source delivered it.
func applyComment(packet *ipc.CapturePacket, scanned scannedPacket) {
	if scanned.comment == "" {
		return
	}
	meta := parseComment(scanned.comment)
	packet.FlowID = meta.FlowID
	packet.PID = meta.PID
	packet.Origin = meta.Source
	packet.LocalPort = meta.LocalPort
}

// applyRaw adds the packet's first bytes, base64, when the read asked for
// them.
func applyRaw(packet *ipc.CapturePacket, scanned scannedPacket) {
	if len(scanned.data) == 0 {
		return
	}
	data := scanned.data
	if len(data) > maxRawPacket {
		data = data[:maxRawPacket]
	}
	packet.Raw = base64.StdEncoding.EncodeToString(data)
}

// Read returns one window of a capture's decoded packets, newest data first
// only as the file records it. A file still being written is readable up to
// its last whole block; it is never locked against the writer. The result
// carries the file's own flow record, read from its flows sidecar.
func (r *Recorder) Read(ctx context.Context, params ipc.CaptureReadParams) (ipc.CaptureReadResult, error) {
	if err := params.Validate(); err != nil {
		return ipc.CaptureReadResult{}, err
	}
	path, ok := r.captureFile(params.ID)
	if !ok {
		return ipc.CaptureReadResult{}, fmt.Errorf("capture %s was not found", params.ID)
	}
	file, err := os.Open(path)
	if err != nil {
		return ipc.CaptureReadResult{}, err
	}
	defer file.Close()

	result := ipc.CaptureReadResult{
		Packets:    []ipc.CapturePacket{},
		NextOffset: params.Offset,
		Flows:      []ipc.CaptureFlow{},
	}
	if flows := readFlows(flowsPath(filepath.Dir(path), params.ID)); flows != nil {
		result.Flows = flows
	}
	more := false
	err = scanPackets(file, func(packet scannedPacket) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if int(packet.index) < params.Offset {
			return nil
		}
		if len(result.Packets) >= params.Limit {
			more = true
			return errStopScan
		}
		decoded := DecodePacket(packet.direction, packet.at, packet.data)
		decoded.Index = packet.index
		applyComment(&decoded, packet)
		if params.Raw {
			applyRaw(&decoded, packet)
		}
		result.Packets = append(result.Packets, decoded)
		result.NextOffset = int(packet.index) + 1
		return nil
	})
	if err != nil {
		return ipc.CaptureReadResult{}, err
	}
	result.Done = !more
	if len(result.Packets) == 0 {
		result.NextOffset = params.Offset
	}
	return result, nil
}

// Query applies a filter to a capture's packets. Offset and Limit apply to the
// matching packets, so a caller can page through a filter without rescanning
// from the start each time; Scanned reports how many packets were decoded.
func (r *Recorder) Query(ctx context.Context, params ipc.PacketsQueryParams) (ipc.PacketsQueryResult, error) {
	if err := params.Validate(); err != nil {
		return ipc.PacketsQueryResult{}, err
	}
	path, ok := r.captureFile(params.CaptureID)
	if !ok {
		return ipc.PacketsQueryResult{}, fmt.Errorf("capture %s was not found", params.CaptureID)
	}
	file, err := os.Open(path)
	if err != nil {
		return ipc.PacketsQueryResult{}, err
	}
	defer file.Close()

	result := ipc.PacketsQueryResult{Packets: []ipc.CapturePacket{}, NextOffset: params.Offset}
	matched := 0
	more := false
	err = scanPackets(file, func(packet scannedPacket) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		result.Scanned++
		decoded := DecodePacket(packet.direction, packet.at, packet.data)
		decoded.Index = packet.index
		applyComment(&decoded, packet)
		if !matchesQuery(decoded, params) {
			return nil
		}
		if matched < params.Offset {
			matched++
			return nil
		}
		if len(result.Packets) >= params.Limit {
			more = true
			return errStopScan
		}
		if params.Raw {
			applyRaw(&decoded, packet)
		}
		result.Packets = append(result.Packets, decoded)
		matched++
		result.NextOffset = int(packet.index) + 1
		return nil
	})
	if err != nil {
		return ipc.PacketsQueryResult{}, err
	}
	result.Done = !more
	if len(result.Packets) == 0 {
		result.NextOffset = params.Offset
	}
	return result, nil
}

func matchesQuery(packet ipc.CapturePacket, params ipc.PacketsQueryParams) bool {
	if params.Protocol != "" && packet.Protocol != params.Protocol {
		return false
	}
	if params.Transport != "" && packet.Transport != params.Transport {
		return false
	}
	if params.Direction != "" && packet.Direction != params.Direction {
		return false
	}
	if params.FlowID != "" && packet.FlowID != params.FlowID {
		return false
	}
	if params.Address != "" && packet.Source != params.Address && packet.Destination != params.Address {
		return false
	}
	if params.Port != 0 && packet.SourcePort != params.Port && packet.DestinationPort != params.Port {
		return false
	}
	if params.MinLength > 0 && packet.Length < params.MinLength {
		return false
	}
	if params.SinceMs > 0 || params.UntilMs > 0 {
		at := packet.At
		if params.SinceMs > 0 && at < params.SinceMs {
			return false
		}
		if params.UntilMs > 0 && at > params.UntilMs {
			return false
		}
	}
	return true
}

// Export returns one chunk of a capture's raw pcapng bytes. The capture
// directory is the service's, so the control plane reads a file through the
// daemon rather than by path.
func (r *Recorder) Export(ctx context.Context, params ipc.CaptureExportParams) (ipc.CaptureExportResult, error) {
	if err := params.Validate(); err != nil {
		return ipc.CaptureExportResult{}, err
	}
	path, ok := r.captureFile(params.ID)
	if !ok {
		return ipc.CaptureExportResult{}, fmt.Errorf("capture %s was not found", params.ID)
	}
	file, err := os.Open(path)
	if err != nil {
		return ipc.CaptureExportResult{}, err
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil {
		return ipc.CaptureExportResult{}, err
	}
	total := stat.Size()
	if params.Offset >= total {
		return ipc.CaptureExportResult{Data: "", Offset: params.Offset, Total: total, Done: true}, nil
	}
	length := params.Length
	if remaining := total - params.Offset; length > remaining {
		length = remaining
	}
	if err := ctx.Err(); err != nil {
		return ipc.CaptureExportResult{}, err
	}
	buffer := make([]byte, int(length))
	read, readErr := file.ReadAt(buffer, params.Offset)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return ipc.CaptureExportResult{}, readErr
	}
	buffer = buffer[:read]
	return ipc.CaptureExportResult{
		Data:   base64.StdEncoding.EncodeToString(buffer),
		Offset: params.Offset,
		Total:  total,
		Done:   params.Offset+int64(read) >= total,
	}, nil
}

// Remove deletes one capture file and its sidecar. A capture that is still
// being written is refused rather than truncated under its writer.
func (r *Recorder) Remove(ctx context.Context, params ipc.CaptureRemoveParams) (ipc.CaptureRemoveResult, error) {
	if err := params.Validate(); err != nil {
		return ipc.CaptureRemoveResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return ipc.CaptureRemoveResult{}, err
	}
	r.opMu.Lock()
	defer r.opMu.Unlock()
	if live := r.live.Load(); live != nil && strings.HasPrefix(params.ID, live.id) {
		return ipc.CaptureRemoveResult{}, fmt.Errorf("capture %s is still being written; stop the capture before removing it", params.ID)
	}
	path, ok := r.captureFile(params.ID)
	if !ok {
		return ipc.CaptureRemoveResult{Removed: false}, nil
	}
	if err := os.Remove(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return ipc.CaptureRemoveResult{Removed: false}, nil
		}
		return ipc.CaptureRemoveResult{}, err
	}
	if err := os.Remove(sidecarPath(filepath.Dir(path), params.ID)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		r.logger.Warn("capture: removing a capture's sidecar", "id", params.ID, "error", err)
	}
	if err := os.Remove(flowsPath(filepath.Dir(path), params.ID)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		r.logger.Warn("capture: removing a capture's flows sidecar", "id", params.ID, "error", err)
	}
	return ipc.CaptureRemoveResult{Removed: true}, nil
}

func capturePath(dir, id string) string {
	return filepath.Join(dir, "roar-capture-"+id+".pcapng")
}

func sidecarPath(dir, id string) string {
	return filepath.Join(dir, "roar-capture-"+id+".json")
}

// flowsPath is where one segment's flow records live, beside its pcapng.
func flowsPath(dir, id string) string {
	return filepath.Join(dir, "roar-capture-"+id+".flows.jsonl")
}

// flowsLimit bounds a flows sidecar a read will parse; 50,000 lines of the
// daemon's own records are well under it.
const flowsLimit = 32 << 20

// readFlows reads one segment's flows sidecar and merges its lines into one
// record per flow, in first-seen order: a started line creates the flow, an
// updated line fills its process, a finished line fills its end and counts.
// A sidecar that is not this package's is reported as absent, not as empty.
func readFlows(path string) []ipc.CaptureFlow {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > flowsLimit {
		return nil
	}
	order := []*ipc.CaptureFlow{}
	byID := map[string]*ipc.CaptureFlow{}
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64<<10), 64<<10)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var record ipc.CaptureFlow
		if err := json.Unmarshal(line, &record); err != nil || record.ID == "" {
			continue
		}
		switch record.Type {
		case "started":
			if _, seen := byID[record.ID]; seen {
				continue
			}
			record.Type = ""
			fresh := record
			order = append(order, &fresh)
			byID[record.ID] = &fresh
		case "updated":
			if flow, seen := byID[record.ID]; seen {
				flow.PID = record.PID
				flow.Process = record.Process
			}
		case "finished":
			if flow, seen := byID[record.ID]; seen {
				flow.EndedAt = record.EndedAt
				flow.SentBytes = record.SentBytes
				flow.RecvBytes = record.RecvBytes
			}
		}
	}
	out := make([]ipc.CaptureFlow, 0, len(order))
	for _, flow := range order {
		out = append(out, *flow)
	}
	return out
}

// listLocked builds the list under opMu: the running capture's open file from
// its live counters, every other file from its sidecar, and a file without
// one by reading it back.
func (r *Recorder) listLocked() ipc.CapturesResult {
	live := map[string]ipc.CaptureInfo{}
	if s := r.live.Load(); s != nil {
		if info, ok := s.current(); ok {
			live[info.ID] = info
		}
	}

	r.dirsMu.Lock()
	dirs := make([]string, 0, len(r.dirs))
	for dir := range r.dirs {
		dirs = append(dirs, dir)
	}
	r.dirsMu.Unlock()
	sort.Strings(dirs)

	seen := map[string]struct{}{}
	captures := make([]ipc.CaptureInfo, 0)
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				r.logger.Warn("capture: listing a capture directory", "dir", dir, "error", err)
			}
			continue
		}
		for _, entry := range entries {
			if !entry.Type().IsRegular() {
				continue
			}
			match := fileName.FindStringSubmatch(entry.Name())
			if match == nil {
				continue
			}
			id := match[1]
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			if info, ok := live[id]; ok {
				captures = append(captures, info)
				continue
			}
			info, ok := r.describe(dir, id)
			if ok {
				captures = append(captures, info)
			}
		}
	}
	// A running capture's file is listed even if a directory read failed.
	for id, info := range live {
		if _, ok := seen[id]; !ok {
			captures = append(captures, info)
		}
	}

	sort.Slice(captures, func(i, j int) bool {
		if captures[i].StartedAt != captures[j].StartedAt {
			return captures[i].StartedAt > captures[j].StartedAt
		}
		return captures[i].ID > captures[j].ID
	})
	if len(captures) > MaxListed {
		captures = captures[:MaxListed]
	}
	return ipc.CapturesResult{Captures: captures}
}

// describe reports one closed file: from its sidecar when it has a valid one,
// otherwise by recovering it. A file that is not one this package wrote is
// left out.
func (r *Recorder) describe(dir, id string) (ipc.CaptureInfo, bool) {
	path := capturePath(dir, id)
	if info, ok := readSidecar(dir, id); ok {
		info.Path = path
		return info, true
	}
	info, err := recoverFile(path, id)
	if err != nil {
		r.logger.Warn("capture: a capture file could not be read back", "path", path, "error", err)
		return ipc.CaptureInfo{}, false
	}
	// The scan is done once: the sidecar makes the next list cheap and keeps
	// the recovered mark.
	if err := writeSidecar(dir, info); err != nil {
		r.logger.Warn("capture: recording a recovered capture", "path", path, "error", err)
	}
	return info, true
}

// sidecar is what a closed file's companion records. Path is not stored: the
// file's location is wherever the list found it.
type sidecar struct {
	ID        string `json:"id"`
	StartedAt int64  `json:"startedAt"`
	EndedAt   int64  `json:"endedAt"`
	Bytes     int64  `json:"bytes"`
	Packets   int64  `json:"packets"`
	Drops     int64  `json:"drops"`
	Recovered bool   `json:"recovered,omitempty"`
}

func readSidecar(dir, id string) (ipc.CaptureInfo, bool) {
	file, err := os.Open(sidecarPath(dir, id))
	if err != nil {
		return ipc.CaptureInfo{}, false
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > sidecarLimit {
		return ipc.CaptureInfo{}, false
	}
	var record sidecar
	if err := json.NewDecoder(file).Decode(&record); err != nil {
		return ipc.CaptureInfo{}, false
	}
	if record.ID != id || record.StartedAt <= 0 || record.EndedAt < record.StartedAt ||
		record.Bytes < 0 || record.Packets < 0 || record.Drops < 0 {
		return ipc.CaptureInfo{}, false
	}
	ended := record.EndedAt
	return ipc.CaptureInfo{
		ID:        record.ID,
		StartedAt: record.StartedAt,
		EndedAt:   &ended,
		Bytes:     record.Bytes,
		Packets:   record.Packets,
		Drops:     record.Drops,
		Recovered: record.Recovered,
	}, true
}

// writeSidecar records a closed file's description. It is written to a
// temporary name and renamed, so a list never reads half a sidecar.
func writeSidecar(dir string, info ipc.CaptureInfo) error {
	ended := info.StartedAt
	if info.EndedAt != nil {
		ended = *info.EndedAt
	}
	data, err := json.Marshal(sidecar{
		ID:        info.ID,
		StartedAt: info.StartedAt,
		EndedAt:   ended,
		Bytes:     info.Bytes,
		Packets:   info.Packets,
		Drops:     info.Drops,
		Recovered: info.Recovered,
	})
	if err != nil {
		return err
	}
	final := sidecarPath(dir, info.ID)
	temporary := final + ".tmp"
	if err := os.WriteFile(temporary, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(temporary, final); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	return nil
}

// recoverFile reads back a file the daemon did not close. Its start is its
// first packet, or the time in its name when it holds none; its end is its
// last packet, or the file's modification time.
func recoverFile(path, id string) (ipc.CaptureInfo, error) {
	file, err := os.Open(path)
	if err != nil {
		return ipc.CaptureInfo{}, err
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil {
		return ipc.CaptureInfo{}, err
	}
	scan, err := scanPcapng(file)
	if err != nil {
		return ipc.CaptureInfo{}, err
	}
	started := stat.ModTime().UnixMilli()
	if named, err := time.Parse("20060102T150405Z", id[:16]); err == nil {
		started = named.UnixMilli()
	}
	ended := stat.ModTime().UnixMilli()
	if scan.packets > 0 {
		started = scan.first / int64(time.Millisecond)
		ended = scan.last / int64(time.Millisecond)
	}
	if ended < started {
		ended = started
	}
	return ipc.CaptureInfo{
		ID:        id,
		Path:      path,
		StartedAt: started,
		EndedAt:   &ended,
		Bytes:     stat.Size(),
		Packets:   scan.packets,
		Recovered: true,
	}, nil
}

// newSessionID names a capture by its start time and six random hex digits,
// so names sort by time and two captures in one second do not collide.
func newSessionID(now time.Time) (string, error) {
	var random [3]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", fmt.Errorf("capture: naming the capture: %w", err)
	}
	return now.UTC().Format("20060102T150405Z") + "-" + hex.EncodeToString(random[:]), nil
}

/* ───────────── One running capture ───────────── */

// record is one queued item: a packet (its time in nanoseconds, its
// direction, its meta and a copy of its bytes) or a flow record for the
// capture's flows sidecar.
type record struct {
	at        int64
	direction Direction
	meta      PacketMeta
	data      []byte
	flow      *ipc.CaptureFlow
}

// maxFlowLines bounds one file's flows sidecar. A capture of a very busy
// machine stops recording flows rather than growing the file without bound;
// the packets themselves are the evidence and remain complete.
const maxFlowLines = 50_000

// session is one capture from Start to Stop. Its files are segments: the
// first opens at Start, rotation closes one and opens the next.
type session struct {
	recorder *Recorder
	id       string
	dir      string
	iface    string
	// device is the platform packet source a device capture reads from. It
	// is closed by stop, before the queue is drained, so no packet is
	// delivered after the capture refused them.
	device io.Closer

	rotateSize int64
	rotateAge  time.Duration

	// mu guards closed against push: a push that holds the read lock cannot
	// race the stop that sets it, so no packet is queued after the capture
	// ended. The send inside never blocks, so the lock costs nothing on the
	// packet path.
	mu     sync.RWMutex
	closed bool

	queue     chan record
	queued    atomic.Int64
	maxQueued int64
	// drops counts packets and flow records refused since the current file
	// was opened; the file takes them when it closes.
	drops atomic.Int64

	done     chan struct{}
	stopOnce sync.Once
	finished chan struct{}

	// segMu guards segment, which only the writer replaces; list reads it.
	segMu   sync.Mutex
	segment *segment
	// sequence numbers the files of this capture.
	sequence int
	// failed is set once writing failed; later packets are dropped.
	failed bool
}

// segment is one open file and its flows sidecar.
type segment struct {
	id      string
	path    string
	file    *os.File
	writer  *pcapngWriter
	started int64 // ms
	// firstPacket is when the file took its first packet; the time limit
	// counts from it. Zero while the file is empty.
	firstPacket time.Time
	packets     atomic.Int64
	bytes       atomic.Int64

	// flows is the segment's flows.jsonl, owned by the writer goroutine like
	// the pcapng itself. Nil when it could not be opened, which is a logged
	// warning and a capture without a flow record — never a failed capture.
	flowsFile *os.File
	flows     *bufio.Writer
	flowLines int
}

// push queues one packet or counts it as dropped.
func (s *session) push(at int64, direction Direction, packet []byte, meta PacketMeta) {
	size := int64(len(packet))
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return
	}
	if size == 0 || size > maxPacket {
		s.drops.Add(1)
		return
	}
	if s.queued.Add(size) > s.maxQueued {
		s.queued.Add(-size)
		s.drops.Add(1)
		return
	}
	data := make([]byte, len(packet))
	copy(data, packet)
	select {
	case s.queue <- record{at: at, direction: direction, meta: meta, data: data}:
	default:
		s.queued.Add(-size)
		s.drops.Add(1)
	}
}

// recordFlow queues one flow record for the flows sidecar. It shares the
// packet queue — the writer goroutine owns every file this capture writes —
// and a record that does not fit is counted as dropped like a packet.
func (s *session) recordFlow(flow ipc.CaptureFlow) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return
	}
	select {
	case s.queue <- record{flow: &flow}:
	default:
		s.drops.Add(1)
	}
}

// stop refuses further packets and asks the writer to finish. The device
// source goes first: a packet it delivers after this point is refused by the
// closed flag, and its own goroutines unblock and exit on their own.
func (s *session) stop() {
	s.stopOnce.Do(func() {
		// The device closes first, delivering what it still held — a source
		// drains its queue as it closes — and only then is the capture
		// closed to new packets. Nothing arrives after that: the device is
		// gone.
		if s.device != nil {
			_ = s.device.Close()
		}
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
		close(s.done)
	})
}

// current describes the open file from its live counters.
func (s *session) current() (ipc.CaptureInfo, bool) {
	s.segMu.Lock()
	seg := s.segment
	s.segMu.Unlock()
	if seg == nil {
		return ipc.CaptureInfo{}, false
	}
	return ipc.CaptureInfo{
		ID:        seg.id,
		Path:      seg.path,
		StartedAt: seg.started,
		Bytes:     seg.bytes.Load(),
		Packets:   seg.packets.Load(),
		Drops:     s.drops.Load(),
		Active:    true,
	}, true
}

// run is the writer: it owns the open file until the capture ends.
func (s *session) run() {
	defer close(s.finished)
	ticker := time.NewTicker(s.recorder.config.FlushInterval)
	defer ticker.Stop()
	for {
		select {
		case rec := <-s.queue:
			s.write(rec)
		case <-ticker.C:
			s.flush()
			s.rotateIfAged()
		case <-s.done:
			// stop set closed before closing done, so nothing more can be
			// queued: whatever is in the queue now is the rest of the capture.
			for drained := false; !drained; {
				select {
				case rec := <-s.queue:
					s.write(rec)
				default:
					drained = true
				}
			}
			s.closeSegment()
			return
		}
		// A capture that can no longer write has already closed its file,
		// refused further packets and left the recorder; nothing will stop
		// it, so the writer ends here.
		if s.failed {
			return
		}
	}
}

// write appends one queued item: a flow record to the flows sidecar, or a
// packet to the pcapng, rotating first when the file has reached a limit.
func (s *session) write(rec record) {
	if rec.flow != nil {
		s.appendFlow(rec.flow)
		return
	}
	s.queued.Add(-int64(len(rec.data)))
	if s.failed {
		s.drops.Add(1)
		return
	}
	seg := s.segment
	if seg != nil && seg.packets.Load() > 0 {
		full := s.rotateSize > 0 && seg.writer.Written()+packetBlockSize(len(rec.data), len(rec.meta.comment(rec.direction))) > s.rotateSize
		if full || s.aged(seg) {
			s.rotate()
			seg = s.segment
		}
	}
	if seg == nil {
		s.drops.Add(1)
		return
	}
	if err := seg.writer.writePacket(rec.at, rec.direction, rec.data, rec.meta.comment(rec.direction)); err != nil {
		s.fail(fmt.Errorf("writing to %s: %w", seg.path, err))
		s.drops.Add(1)
		return
	}
	if seg.packets.Add(1) == 1 {
		seg.firstPacket = s.recorder.config.Now()
	}
	seg.bytes.Store(seg.writer.Written())
}

// appendFlow writes one flow record line. The writer goroutine is the only
// caller, so the sidecar needs no lock of its own.
func (s *session) appendFlow(flow *ipc.CaptureFlow) {
	seg := s.segment
	if seg == nil || seg.flows == nil || s.failed {
		return
	}
	if seg.flowLines >= maxFlowLines {
		return
	}
	line, err := json.Marshal(flow)
	if err != nil {
		return
	}
	if _, err := seg.flows.Write(line); err != nil {
		s.recorder.logger.Warn("capture: writing a flow record", "path", seg.path, "error", err)
		return
	}
	seg.flows.WriteByte('\n')
	seg.flowLines++
}

// aged reports whether a file has held packets for the time limit. An empty
// file never ages: rotating it would only produce empty files.
func (s *session) aged(seg *segment) bool {
	return s.rotateAge > 0 && !seg.firstPacket.IsZero() && s.recorder.config.Now().Sub(seg.firstPacket) >= s.rotateAge
}

// rotateIfAged rotates a file that has held packets for the time limit, so a
// capture that goes quiet still closes its file on time.
func (s *session) rotateIfAged() {
	seg := s.segment
	if s.failed || seg == nil {
		return
	}
	if s.aged(seg) {
		s.rotate()
	}
}

func (s *session) rotate() {
	s.closeSegment()
	if s.failed {
		return
	}
	if err := s.openSegment(); err != nil {
		s.fail(err)
	}
}

func (s *session) flush() {
	seg := s.segment
	if s.failed || seg == nil {
		return
	}
	if err := seg.writer.Flush(); err != nil {
		s.fail(fmt.Errorf("writing to %s: %w", seg.path, err))
	}
}

// openSegment opens the capture's next file and writes its headers, then the
// flows sidecar the segment's flow records go to.
func (s *session) openSegment() error {
	s.sequence++
	id := fmt.Sprintf("%s-%03d", s.id, s.sequence)
	path := capturePath(s.dir, id)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("creating the capture file %s: %w", path, err)
	}
	writer, err := newPcapngWriter(file, s.recorder.config.Application, runtime.GOOS+"/"+runtime.GOARCH, s.iface)
	if err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return fmt.Errorf("writing the capture file %s: %w", path, err)
	}
	seg := &segment{id: id, path: path, file: file, writer: writer, started: s.recorder.config.Now().UnixMilli()}
	seg.bytes.Store(writer.Written())
	flowsPath := flowsPath(s.dir, id)
	if flowsFile, err := os.OpenFile(flowsPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600); err == nil {
		seg.flowsFile = flowsFile
		seg.flows = bufio.NewWriterSize(flowsFile, 64<<10)
	} else {
		s.recorder.logger.Warn("capture: opening a capture's flows sidecar", "path", flowsPath, "error", err)
	}
	s.segMu.Lock()
	s.segment = seg
	s.segMu.Unlock()
	s.emit(ipc.Event{Type: ipc.EventCapture, ID: id, State: "started", Path: &path})
	return nil
}

// closeSegment flushes, syncs and closes the open file, writes its sidecar and
// reports it stopped. It is a no-op without an open file.
func (s *session) closeSegment() {
	s.segMu.Lock()
	seg := s.segment
	s.segment = nil
	s.segMu.Unlock()
	if seg == nil {
		return
	}
	var failures []error
	if err := seg.writer.Flush(); err != nil {
		failures = append(failures, err)
	}
	if err := seg.file.Sync(); err != nil {
		failures = append(failures, err)
	}
	if err := seg.file.Close(); err != nil {
		failures = append(failures, err)
	}
	if seg.flows != nil {
		if err := seg.flows.Flush(); err != nil {
			failures = append(failures, err)
		}
		if err := seg.flowsFile.Close(); err != nil {
			failures = append(failures, err)
		}
	}
	ended := s.recorder.config.Now().UnixMilli()
	if ended < seg.started {
		ended = seg.started
	}
	info := ipc.CaptureInfo{
		ID:        seg.id,
		Path:      seg.path,
		StartedAt: seg.started,
		EndedAt:   &ended,
		Bytes:     seg.writer.Written(),
		Packets:   seg.packets.Load(),
		Drops:     s.drops.Swap(0),
	}
	if len(failures) > 0 {
		// The file's tail did not reach the disk; the list recovers what did
		// rather than trusting counts the file cannot back.
		s.fail(fmt.Errorf("closing %s: %w", seg.path, errors.Join(failures...)))
	} else if err := writeSidecar(s.dir, info); err != nil {
		s.recorder.logger.Warn("capture: recording a closed capture", "path", seg.path, "error", err)
	}
	path := seg.path
	s.emit(ipc.Event{Type: ipc.EventCapture, ID: seg.id, State: "stopped", Path: &path})
}

// fail records that the capture can no longer write. The open file is closed
// for what it holds, the person is told, and the capture stops taking
// packets; the engine's next stop or status finds it ended.
func (s *session) fail(err error) {
	if s.failed {
		return
	}
	s.failed = true
	s.recorder.logger.Error("capture: writing failed; the capture is ending", "id", s.id, "error", err)
	s.emit(ipc.Event{
		Type:    ipc.EventDiagnostic,
		Level:   ipc.LevelError,
		Kind:    ipc.DiagnosticCapture,
		Message: "The packet capture stopped because its file could not be written: " + err.Error(),
	})
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.recorder.live.CompareAndSwap(s, nil)
	if seg := s.segment; seg != nil {
		s.segMu.Lock()
		s.segment = nil
		s.segMu.Unlock()
		_ = seg.file.Close()
		if seg.flows != nil {
			_ = seg.flows.Flush()
			_ = seg.flowsFile.Close()
		}
		path := seg.path
		s.emit(ipc.Event{Type: ipc.EventCapture, ID: seg.id, State: "stopped", Path: &path})
	}
}

func (s *session) emit(event ipc.Event) {
	if emitter := s.recorder.config.Emitter; emitter != nil {
		emitter.Emit(event)
	}
}
