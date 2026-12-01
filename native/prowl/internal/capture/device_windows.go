//go:build windows

// The Windows device packet source: WinDivert's NETWORK layer in sniff mode,
// which copies every packet the machine sends or receives — on every
// interface, loopback included — without diverting or delaying it.
//
// WinDivert.dll is loaded at run time, by name, from the install directory,
// and the driver it installs must be present beside it. The licensing basis
// and the failure modes are decided in docs/third-party.md: the DLL is the
// unmodified vendor binary, and a load or driver failure is an explicit
// refusal, never a silent absence of packets.
package capture

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// deviceDescription names the platform's device packet source.
func deviceDescription() string { return "WinDivert" }

// The WinDivert 2.2 API surface this source uses. Everything else in the DLL
// stays untouched.
var (
	winDivertDLL  = windows.NewLazyDLL("WinDivert.dll")
	procDivertNew = winDivertDLL.NewProc("WinDivertOpen")
	procDivertGet = winDivertDLL.NewProc("WinDivertRecv")
	procDivertEnd = winDivertDLL.NewProc("WinDivertClose")
	// procDivertShutdown stops a handle queueing new packets while its reader
	// drains the ones already queued (WinDivert 2.0 and later).
	procDivertShutdown = winDivertDLL.NewProc("WinDivertShutdown")
)

// winDivertShutdownRecv is WINDIVERT_SHUTDOWN_RECV.
const winDivertShutdownRecv = 0x1

// errorNoData is ERROR_NO_DATA, what WinDivertRecv answers once a shut-down
// handle's queue is empty.
const errorNoData = windows.Errno(232)

// drainTimeout bounds how long a closing capture waits for its reader to
// empty the driver's queue.
const drainTimeout = 2 * time.Second

const (
	// winDivertLayerNetwork is the network layer: whole IP packets, both
	// directions, loopback included.
	winDivertLayerNetwork = 0
	// winDivertFlagSniff copies packets without diverting them: the network
	// path is unaffected, and the capture is a passenger on it.
	winDivertFlagSniff = 0x0001
	// winDivertFlagReadOnly refuses the send side: this source never
	// reinjects, so it cannot alter the machine's traffic even by accident.
	winDivertFlagReadOnly = 0x0004

	// divertAddressSize is WINDIVERT_ADDRESS's size on x64: the timestamp,
	// the flag words, and the layer's union.
	divertAddressSize = 64

	// errorImageHash is what driver signature enforcement answers with, the
	// one failure a person can actually fix (docs/third-party.md §2).
	errorInvalidImageHash = 577
)

// divertPacketLen is the largest packet a NETWORK-layer read returns; an IP
// packet never exceeds it.
const divertPacketLen = 65536

// openDevice opens the capture. The handle is opened once and one goroutine
// reads it; Close ends both.
func openDevice(ctx context.Context, deliver func(Direction, []byte)) (io.Closer, error) {
	if err := winDivertDLL.Load(); err != nil {
		if errors.Is(err, windows.ERROR_MOD_NOT_FOUND) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return nil, fmt.Errorf("WinDivert.dll was not found; the installer places it beside roar-prowl.exe")
		}
		return nil, fmt.Errorf("loading WinDivert.dll: %w", err)
	}
	for _, proc := range []*windows.LazyProc{procDivertNew, procDivertGet, procDivertEnd, procDivertShutdown} {
		if err := proc.Find(); err != nil {
			return nil, fmt.Errorf("the WinDivert.dll beside roar-prowl.exe is not the expected version: %w", err)
		}
	}

	// "true" matches every packet on every interface. Sniff plus read-only
	// is the capture contract: nothing is diverted, nothing is reinjected.
	filter, err := windows.BytePtrFromString("true")
	if err != nil {
		return nil, err
	}
	handle, _, callErr := procDivertNew.Call(
		uintptr(unsafe.Pointer(filter)),
		winDivertLayerNetwork,
		0, // priority: a sniff capture arbitrates nothing
		winDivertFlagSniff|winDivertFlagReadOnly,
	)
	if handle == 0 {
		code := callErr.(windows.Errno)
		switch code {
		case windows.ERROR_ACCESS_DENIED:
			return nil, fmt.Errorf("WinDivert refused the capture: the daemon must run elevated, which the service definition sets")
		case windows.ERROR_FILE_NOT_FOUND:
			return nil, fmt.Errorf("the WinDivert driver (WinDivert.sys) was not found beside WinDivert.dll")
		case errorInvalidImageHash:
			return nil, fmt.Errorf("this machine's driver signature enforcement rejected the WinDivert driver; device capture stays off (docs/third-party.md §2)")
		default:
			return nil, fmt.Errorf("WinDivert refused the capture: %s", callErr)
		}
	}

	source := &winDivertSource{handle: handle, done: make(chan struct{}), drained: make(chan struct{})}
	go source.read(deliver)
	go func() {
		<-ctx.Done()
		_ = source.Close()
	}()
	return source, nil
}

// winDivertSource is one open capture handle.
type winDivertSource struct {
	closeOnce sync.Once
	handle    uintptr
	done      chan struct{}
	// drained is closed when the reader has returned.
	drained chan struct{}
}

// Close ends the capture without losing its tail: the handle stops queueing,
// the reader delivers every packet the driver already holds and stops at the
// empty queue, and only then is the handle closed. Closing first would
// discard whatever the reader had not yet received — every packet of a short
// capture.
func (s *winDivertSource) Close() error {
	s.closeOnce.Do(func() {
		procDivertShutdown.Call(s.handle, winDivertShutdownRecv)
		select {
		case <-s.drained:
		case <-time.After(drainTimeout):
		}
		close(s.done)
		procDivertEnd.Call(s.handle)
	})
	return nil
}

// read delivers every packet until the handle closes. A read error after a
// clean close is the close working; anything else ends the loop either way,
// because a capture whose handle is gone has nothing more to deliver.
func (s *winDivertSource) read(deliver func(Direction, []byte)) {
	defer close(s.drained)
	packet := make([]byte, divertPacketLen)
	address := make([]byte, divertAddressSize)
	for {
		var received uint32
		r1, _, callErr := procDivertGet.Call(
			s.handle,
			uintptr(unsafe.Pointer(&packet[0])),
			uintptr(len(packet)),
			uintptr(unsafe.Pointer(&received)),
			uintptr(unsafe.Pointer(&address[0])),
		)
		if r1 == 0 {
			select {
			case <-s.done:
				return
			default:
			}
			if callErr == errorNoData {
				// A shut-down handle's queue is empty: the capture's tail is
				// delivered.
				return
			}
			if callErr == windows.ERROR_NO_MORE_ITEMS || callErr == windows.ERROR_INSUFFICIENT_BUFFER {
				continue
			}
			return
		}
		if received == 0 || int(received) > len(packet) {
			continue
		}
		deliverIP(deliver, divertDirection(address), packet[:received])
	}
}

// divertDirection reads the address's flags. The bitfield is the second
// word: outbound is bit 17. A forwarded packet — the machine routing for
// someone else — arrives, which is the inbound reading.
func divertDirection(address []byte) Direction {
	flags := binary.LittleEndian.Uint32(address[8:12])
	if flags&(1<<17) != 0 {
		return Outbound
	}
	return Inbound
}
