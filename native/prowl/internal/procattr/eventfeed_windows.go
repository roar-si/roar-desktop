//go:build windows

package procattr

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"runtime"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"

	"roar.app/prowl/internal/ipc"
)

// The Windows event feed is a real-time ETW session on the
// Microsoft-Windows-Kernel-Network provider. Each TCP connect and accept and
// each UDP send and receive is reported with the owning pid and the socket's
// endpoints, so a process that opens a connection and exits before the next
// owner-table snapshot is still attributed. The session needs the privilege
// the installed helper runs with (SYSTEM); an unprivileged engine is refused
// by StartTrace and falls back to the snapshots alone.

const eventFeedSource = ipc.ProcessETW

// sessionName is the feed's ETW session. One daemon owns it; a session left
// behind by a crashed run is stopped and taken over.
const sessionName = "RoarProwlNetwork"

// kernelNetwork is Microsoft-Windows-Kernel-Network.
var kernelNetwork = windows.GUID{Data1: 0x7DD42A49, Data2: 0x5329, Data3: 0x4832, Data4: [8]byte{0x8D, 0xFD, 0x43, 0xD9, 0x79, 0x15, 0x3A, 0x88}}

const (
	keywordIPv4 = 0x10
	keywordIPv6 = 0x20

	wnodeFlagTracedGUID    = 0x00020000
	eventTraceRealTimeMode = 0x00000100
	controlStop            = 1
	enableProvider         = 1
	levelInformation       = 4

	processTraceModeRealTime    = 0x00000100
	processTraceModeEventRecord = 0x10000000

	enableTraceParametersVersion2 = 2
	eventFilterTypeEventID        = 0x80000200

	invalidTraceHandle = ^uint64(0)
)

// The events the feed asks for: connect and accept for TCP, send and receive
// for UDP (which has no connect), each for IPv4 and IPv6. Per-packet TCP
// send/receive events are filtered out in the kernel.
var feedEventIDs = []uint16{12, 15, 28, 31, 42, 43, 58, 59}

var (
	advapi32               = windows.NewLazySystemDLL("advapi32.dll")
	procStartTraceW        = advapi32.NewProc("StartTraceW")
	procControlTraceW      = advapi32.NewProc("ControlTraceW")
	procEnableTraceEx2     = advapi32.NewProc("EnableTraceEx2")
	procOpenTraceW         = advapi32.NewProc("OpenTraceW")
	procProcessTrace       = advapi32.NewProc("ProcessTrace")
	procCloseTrace         = advapi32.NewProc("CloseTrace")
	eventCallbackOnce      sync.Once
	eventCallbackPointer   uintptr
	activeFeed             sync.Mutex
	activeRecord           func(SocketRow)
	errFeedAlreadyRunning  = errors.New("procattr: a socket event feed is already running in this process")
	errTraceHandleRejected = errors.New("procattr: OpenTrace returned an invalid handle")
)

// wnodeHeader mirrors WNODE_HEADER.
type wnodeHeader struct {
	BufferSize        uint32
	ProviderID        uint32
	HistoricalContext uint64
	TimeStamp         int64
	GUID              windows.GUID
	ClientContext     uint32
	Flags             uint32
}

// eventTraceProperties mirrors EVENT_TRACE_PROPERTIES.
type eventTraceProperties struct {
	Wnode               wnodeHeader
	BufferSize          uint32
	MinimumBuffers      uint32
	MaximumBuffers      uint32
	MaximumFileSize     uint32
	LogFileMode         uint32
	FlushTimer          uint32
	EnableFlags         uint32
	AgeLimit            int32
	NumberOfBuffers     uint32
	FreeBuffers         uint32
	EventsLost          uint32
	BuffersWritten      uint32
	LogBuffersLost      uint32
	RealTimeBuffersLost uint32
	LoggerThreadID      windows.Handle
	LogFileNameOffset   uint32
	LoggerNameOffset    uint32
}

// propertiesBuffer is EVENT_TRACE_PROPERTIES followed by room for the
// session name, as StartTrace and ControlTrace require.
type propertiesBuffer struct {
	Properties eventTraceProperties
	Name       [1024]uint16
}

func newPropertiesBuffer() *propertiesBuffer {
	buffer := &propertiesBuffer{}
	buffer.Properties.Wnode.BufferSize = uint32(unsafe.Sizeof(*buffer))
	buffer.Properties.Wnode.Flags = wnodeFlagTracedGUID
	buffer.Properties.Wnode.ClientContext = 1 // QueryPerformanceCounter timestamps
	buffer.Properties.LogFileMode = eventTraceRealTimeMode
	buffer.Properties.FlushTimer = 1
	buffer.Properties.LoggerNameOffset = uint32(unsafe.Offsetof(buffer.Name))
	return buffer
}

// eventFilterDescriptor mirrors EVENT_FILTER_DESCRIPTOR.
type eventFilterDescriptor struct {
	Ptr  uint64
	Size uint32
	Type uint32
}

// enableTraceParameters mirrors ENABLE_TRACE_PARAMETERS (version 2).
type enableTraceParameters struct {
	Version          uint32
	EnableProperty   uint32
	ControlFlags     uint32
	SourceID         windows.GUID
	EnableFilterDesc *eventFilterDescriptor
	FilterDescCount  uint32
}

// eventTraceHeader mirrors EVENT_TRACE_HEADER.
type eventTraceHeader struct {
	Size           uint16
	FieldTypeFlags uint16
	Version        uint32
	ThreadID       uint32
	ProcessID      uint32
	TimeStamp      int64
	GUID           windows.GUID
	ProcessorTime  uint64
}

// eventTrace mirrors EVENT_TRACE.
type eventTrace struct {
	Header           eventTraceHeader
	InstanceID       uint32
	ParentInstanceID uint32
	ParentGUID       windows.GUID
	MofData          uintptr
	MofLength        uint32
	ClientContext    uint32
}

// traceLogfileHeader mirrors TRACE_LOGFILE_HEADER.
type traceLogfileHeader struct {
	BufferSize         uint32
	Version            uint32
	ProviderVersion    uint32
	NumberOfProcessors uint32
	EndTime            int64
	TimerResolution    uint32
	MaximumFileSize    uint32
	LogFileMode        uint32
	BuffersWritten     uint32
	LogInstanceGUID    windows.GUID
	LoggerName         uintptr
	LogFileName        uintptr
	TimeZone           windows.Timezoneinformation
	BootTime           int64
	PerfFreq           int64
	StartTime          int64
	ReservedFlags      uint32
	BuffersLost        uint32
}

// eventTraceLogfile mirrors EVENT_TRACE_LOGFILEW.
type eventTraceLogfile struct {
	LogFileName         *uint16
	LoggerName          *uint16
	CurrentTime         int64
	BuffersRead         uint32
	ProcessTraceMode    uint32
	CurrentEvent        eventTrace
	LogfileHeader       traceLogfileHeader
	BufferCallback      uintptr
	BufferSize          uint32
	Filled              uint32
	EventsLost          uint32
	EventRecordCallback uintptr
	IsKernelTrace       uint32
	Context             uintptr
}

// eventDescriptor mirrors EVENT_DESCRIPTOR.
type eventDescriptor struct {
	ID      uint16
	Version uint8
	Channel uint8
	Level   uint8
	Opcode  uint8
	Task    uint16
	Keyword uint64
}

// eventHeader mirrors EVENT_HEADER.
type eventHeader struct {
	Size            uint16
	HeaderType      uint16
	Flags           uint16
	EventProperty   uint16
	ThreadID        uint32
	ProcessID       uint32
	TimeStamp       int64
	ProviderID      windows.GUID
	EventDescriptor eventDescriptor
	ProcessorTime   uint64
	ActivityID      windows.GUID
}

// eventRecord mirrors EVENT_RECORD.
type eventRecord struct {
	EventHeader       eventHeader
	BufferContext     uint32
	ExtendedDataCount uint16
	UserDataLength    uint16
	ExtendedData      uintptr
	UserData          unsafe.Pointer
	UserContext       uintptr
}

// eventFeed runs the session until ctx ends. It returns the reason the
// session could not start, or nil after a clean stop.
func eventFeed(ctx context.Context, record func(SocketRow)) error {
	activeFeed.Lock()
	if activeRecord != nil {
		activeFeed.Unlock()
		return errFeedAlreadyRunning
	}
	activeRecord = record
	activeFeed.Unlock()
	defer func() {
		activeFeed.Lock()
		activeRecord = nil
		activeFeed.Unlock()
	}()

	name, err := windows.UTF16PtrFromString(sessionName)
	if err != nil {
		return err
	}
	session, err := startSession(name)
	if err != nil {
		return err
	}
	stop := func() {
		buffer := newPropertiesBuffer()
		procControlTraceW.Call(uintptr(session), 0, uintptr(unsafe.Pointer(buffer)), controlStop)
	}
	if err := enableFeedProvider(session); err != nil {
		stop()
		return err
	}

	eventCallbackOnce.Do(func() { eventCallbackPointer = windows.NewCallback(onEventRecord) })
	logfile := eventTraceLogfile{
		LoggerName:          name,
		ProcessTraceMode:    processTraceModeRealTime | processTraceModeEventRecord,
		EventRecordCallback: eventCallbackPointer,
	}
	handle, _, callErr := procOpenTraceW.Call(uintptr(unsafe.Pointer(&logfile)))
	if uint64(handle) == invalidTraceHandle {
		stop()
		return fmt.Errorf("%w: %v", errTraceHandleRejected, callErr)
	}

	done := make(chan error, 1)
	go func() {
		// ProcessTrace delivers every callback on the thread that called it
		// and blocks until the session stops.
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		trace := uint64(handle)
		status, _, _ := procProcessTrace.Call(uintptr(unsafe.Pointer(&trace)), 1, 0, 0)
		if status != 0 && windows.Errno(status) != windows.ERROR_CANCELLED {
			done <- fmt.Errorf("procattr: ProcessTrace: %w", windows.Errno(status))
			return
		}
		done <- nil
	}()

	select {
	case <-ctx.Done():
		stop()
		procCloseTrace.Call(handle)
		<-done
		return nil
	case err := <-done:
		procCloseTrace.Call(handle)
		stop()
		return err
	}
}

// startSession starts the real-time session, taking over one a crashed run
// left behind.
func startSession(name *uint16) (uint64, error) {
	for attempt := 0; attempt < 2; attempt++ {
		buffer := newPropertiesBuffer()
		var session uint64
		status, _, _ := procStartTraceW.Call(uintptr(unsafe.Pointer(&session)), uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(buffer)))
		switch windows.Errno(status) {
		case 0:
			return session, nil
		case windows.ERROR_ALREADY_EXISTS:
			stale := newPropertiesBuffer()
			procControlTraceW.Call(0, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(stale)), controlStop)
			continue
		case windows.ERROR_ACCESS_DENIED:
			return 0, fmt.Errorf("procattr: starting the ETW session needs administrator rights: %w", windows.Errno(status))
		default:
			return 0, fmt.Errorf("procattr: StartTrace: %w", windows.Errno(status))
		}
	}
	return 0, errors.New("procattr: an earlier ETW session could not be taken over")
}

// enableFeedProvider turns the kernel network provider on for the session,
// filtered in the kernel to the events the feed reads.
func enableFeedProvider(session uint64) error {
	filter := make([]byte, 4+2*len(feedEventIDs))
	filter[0] = 1 // FilterIn: deliver only these ids
	binary.LittleEndian.PutUint16(filter[2:], uint16(len(feedEventIDs)))
	for index, id := range feedEventIDs {
		binary.LittleEndian.PutUint16(filter[4+2*index:], id)
	}
	descriptor := eventFilterDescriptor{Ptr: uint64(uintptr(unsafe.Pointer(&filter[0]))), Size: uint32(len(filter)), Type: eventFilterTypeEventID}
	parameters := enableTraceParameters{Version: enableTraceParametersVersion2, EnableFilterDesc: &descriptor, FilterDescCount: 1}
	status, _, _ := procEnableTraceEx2.Call(
		uintptr(session),
		uintptr(unsafe.Pointer(&kernelNetwork)),
		enableProvider,
		levelInformation,
		uintptr(keywordIPv4|keywordIPv6),
		0,
		0,
		uintptr(unsafe.Pointer(&parameters)),
	)
	runtime.KeepAlive(filter)
	if status != 0 {
		return fmt.Errorf("procattr: enabling Microsoft-Windows-Kernel-Network: %w", windows.Errno(status))
	}
	return nil
}

// onEventRecord is the ETW callback. It must not block: it parses the
// payload and hands one row to the resolver, which only takes a short lock.
func onEventRecord(record *eventRecord) uintptr {
	if record == nil || record.UserData == nil || record.EventHeader.ProviderID != kernelNetwork {
		return 0
	}
	payload := unsafe.Slice((*byte)(record.UserData), int(record.UserDataLength))
	row, ok := parseKernelNetworkEvent(record.EventHeader.EventDescriptor.ID, payload)
	if !ok {
		return 0
	}
	activeFeed.Lock()
	sink := activeRecord
	activeFeed.Unlock()
	if sink != nil {
		sink(row)
	}
	return 0
}

// parseKernelNetworkEvent reads the owning pid and the local endpoint from a
// Microsoft-Windows-Kernel-Network event. The templates are
// PID, size, daddr, saddr, dport, sport — addresses and ports in network
// byte order, saddr:sport being this machine's end of the socket.
func parseKernelNetworkEvent(id uint16, payload []byte) (SocketRow, bool) {
	var protocol string
	var family int
	switch id {
	case 12, 15:
		protocol, family = ipc.ProtoTCP, 4
	case 28, 31:
		protocol, family = ipc.ProtoTCP, 6
	case 42, 43:
		protocol, family = ipc.ProtoUDP, 4
	case 58, 59:
		protocol, family = ipc.ProtoUDP, 6
	default:
		return SocketRow{}, false
	}
	size := 4
	if family == 6 {
		size = 16
	}
	if len(payload) < 8+2*size+4 {
		return SocketRow{}, false
	}
	pid := int(binary.LittleEndian.Uint32(payload[0:4]))
	saddrAt := 8 + size
	sportAt := 8 + 2*size + 2
	var address netip.Addr
	if family == 4 {
		address = netip.AddrFrom4([4]byte(payload[saddrAt : saddrAt+4]))
	} else {
		address = netip.AddrFrom16([16]byte(payload[saddrAt : saddrAt+16]))
	}
	port := binary.BigEndian.Uint16(payload[sportAt : sportAt+2])
	if pid <= 0 || port == 0 {
		return SocketRow{}, false
	}
	return SocketRow{Protocol: protocol, Local: netip.AddrPortFrom(address, port), PID: pid}, true
}
