//go:build darwin

// The macOS device packet source: BPF devices, one per direction per
// interface, reading the frames the kernel hands them. Physical interfaces
// deliver Ethernet frames; the loopback interface delivers datagrams behind a
// four-byte address-family header; both are normalised to raw IP packets
// before delivery.
//
// BPF needs root, which the production LaunchDaemon holds. The ioctls are
// spelled out here because the values come from xnu's bpf.h and the module's
// cross-build policy keeps cgo — and with it any C header — out of packages
// that must build for every target.
package capture

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// deviceDescription names the platform's device packet source.
func deviceDescription() string { return "BPF" }

// The BPF ioctls this source uses, exactly as xnu's bsd/net/bpf.h defines
// them: _IOR, _IOW and _IOWR around group 'B'.
const (
	iocIn       = 0x80000000
	iocOut      = 0x40000000
	iocInOut    = iocIn | iocOut
	iocParmMask = 0x1fff

	bpfGroup = 'B'

	biocGBleng    = iocOut | (4&iocParmMask)<<16 | bpfGroup<<8 | 100  // BIOCGBLEN
	biocSBleng    = iocInOut | (4&iocParmMask)<<16 | bpfGroup<<8 | 100 // BIOCSBLEN
	biocGDLT      = iocOut | (4&iocParmMask)<<16 | bpfGroup<<8 | 106   // BIOCGDLT
	biocSetIf     = iocInOut | (32&iocParmMask)<<16 | bpfGroup<<8 | 108 // BIOCSETIF (struct ifreq)
	biocSTimeout  = iocInOut | (8&iocParmMask)<<16 | bpfGroup<<8 | 109  // BIOCSRTIMEOUT (struct timeval)
	biocImmediate = iocInOut | (4&iocParmMask)<<16 | bpfGroup<<8 | 112  // BIOCIMMEDIATE
	biocDirection = iocInOut | (4&iocParmMask)<<16 | bpfGroup<<8 | 116  // BIOCSDIRECTION

	bpfDirectionIn  = 0 // BIOC_DIRECTION_IN
	bpfDirectionOut = 1 // BIOC_DIRECTION_OUT

	dltNull    = 0 // DLT_NULL: the loopback family header
	dltEN10MB  = 1 // DLT_EN10MB: Ethernet
	bpfBufSize = 256 << 10
)

// bpfHdr is xnu's struct bpf_hdr: a timeval of two int32 words, the captured
// and original lengths, and the header's own length.
const (
	bpfCaplenOffset = 8
	bpfHdrlenOffset = 16
)

// openDevice opens every eligible interface in both directions and starts
// their readers. An interface that cannot be opened — the BPF device pool
// exhausted — is reported rather than skipped: a capture that quietly misses
// an interface would lie about what it saw.
func openDevice(ctx context.Context, deliver func(Direction, []byte)) (io.Closer, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, fmt.Errorf("listing the machine's interfaces: %w", err)
	}
	source := &bpfSource{done: make(chan struct{})}
	var wg sync.WaitGroup
	opened := 0
	defer func() {
		if opened == 0 {
			close(source.done)
		}
	}()
	for _, iface := range interfaces {
		if len(source.devices)/2 >= 16 {
			break
		}
		// A point-to-point adapter — a VPN's utun among them — carries
		// neither broadcast nor loopback, and it is exactly the interface
		// whose traffic bypasses the tunnel.
		if iface.Flags&net.FlagUp == 0 || (iface.Flags&net.FlagBroadcast == 0 && iface.Flags&net.FlagLoopback == 0 && iface.Flags&net.FlagPointToPoint == 0) {
			continue
		}
		for _, flag := range map[Direction]int{Inbound: bpfDirectionIn, Outbound: bpfDirectionOut} {
			device, err := openBPFDevice(iface, flag)
			if err != nil {
				for _, open := range source.devices {
					_ = open.Close()
				}
				return nil, err
			}
			source.devices = append(source.devices, device)
			opened++
			wg.Add(1)
			go func(device *bpfDevice) {
				defer wg.Done()
				device.read(source.done, deliver, deliverIP)
			}(device)
		}
	}
	if opened == 0 {
		return nil, errors.New("no interface could be opened for capture; BPF needs root, which the service runs as")
	}
	go func() {
		<-ctx.Done()
		_ = source.Close()
		wg.Wait()
	}()
	return source, nil
}

// bpfSource owns every open BPF device.
type bpfSource struct {
	closeOnce sync.Once
	done      chan struct{}
	devices   []*bpfDevice
}

// Close ends the capture: every device's handle is closed, every reader's
// read times out, and the readers exit on their own.
func (s *bpfSource) Close() error {
	s.closeOnce.Do(func() {
		for _, device := range s.devices {
			_ = device.Close()
		}
		close(s.done)
	})
	return nil
}

// bpfDevice is one BPF file bound to one interface in one direction.
type bpfDevice struct {
	file      *os.File
	dlt       int
	direction Direction
}

// openBPFDevice finds a free BPF device, binds it to the interface in one
// direction, and leaves it in immediate mode with a bounded read timeout.
func openBPFDevice(iface net.Interface, direction int) (*bpfDevice, error) {
	var file *os.File
	var lastErr error
	for i := 0; i < 256; i++ {
		path := fmt.Sprintf("/dev/bpf%d", i)
		opened, err := os.OpenFile(path, os.O_RDWR, 0)
		if err == nil {
			file = opened
			break
		}
		if !errors.Is(err, syscall.EBUSY) {
			lastErr = err
		}
	}
	if file == nil {
		if lastErr != nil && errors.Is(lastErr, os.ErrPermission) {
			return nil, fmt.Errorf("opening a BPF device for %s: %w; BPF needs root, which the service runs as", iface.Name, lastErr)
		}
		return nil, fmt.Errorf("no BPF device was available for %s: %w", iface.Name, lastErr)
	}
	fd := int(file.Fd())

	buffer := uint32(bpfBufSize)
	if err := ioctlPtr(fd, biocSBleng, unsafe.Pointer(&buffer)); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("sizing the BPF buffer for %s: %w", iface.Name, err)
	}
	immediate := uint32(1)
	if err := ioctlPtr(fd, biocImmediate, unsafe.Pointer(&immediate)); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("setting %s's BPF device to immediate mode: %w", iface.Name, err)
	}
	var name [32]byte
	copy(name[:], iface.Name)
	if err := ioctlPtr(fd, biocSetIf, unsafe.Pointer(&name)); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("binding the BPF device to %s: %w", iface.Name, err)
	}
	wanted := uint32(direction)
	if err := ioctlPtr(fd, biocDirection, unsafe.Pointer(&wanted)); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("setting %s's BPF device direction: %w", iface.Name, err)
	}
	var dlt uint32
	if err := ioctlPtr(fd, biocGDLT, unsafe.Pointer(&dlt)); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("reading %s's BPF link type: %w", iface.Name, err)
	}
	timeout := unix.Timeval{Sec: 1}
	if err := ioctlPtr(fd, biocSTimeout, unsafe.Pointer(&timeout)); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("setting %s's BPF read timeout: %w", iface.Name, err)
	}
	captured := Inbound
	if direction == bpfDirectionOut {
		captured = Outbound
	}
	return &bpfDevice{file: file, dlt: int(dlt), direction: captured}, nil
}

// Close closes the device's handle.
func (d *bpfDevice) Close() error { return d.file.Close() }

// read delivers every frame the device hands over until it closes. A BPF
// read returns a buffer of framed packets, each behind its own header, which
// this walks with the alignment rule the format defines.
func (d *bpfDevice) read(done <-chan struct{}, deliver func(Direction, []byte), normalise func(func(Direction, []byte), Direction, []byte)) {
	buffer := make([]byte, bpfBufSize)
	for {
		received, err := d.file.Read(buffer)
		if err != nil {
			select {
			case <-done:
				return
			default:
			}
			if errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EINTR) {
				continue
			}
			return
		}
		for offset := 0; offset+18 <= received; {
			caplen := int(binary.LittleEndian.Uint32(buffer[offset+bpfCaplenOffset : offset+bpfCaplenOffset+4]))
			hdrlen := int(binary.LittleEndian.Uint16(buffer[offset+bpfHdrlenOffset : offset+bpfHdrlenOffset+2]))
			if caplen < 0 || offset+hdrlen+caplen > received || hdrlen <= 0 {
				break
			}
			frame := buffer[offset+hdrlen : offset+hdrlen+caplen]
			// The loopback device's frames are the datagram behind the
			// family header, which the normaliser knows; a physical
			// interface's are Ethernet. Both are handled there.
			normalise(deliver, d.direction, frame)
			offset += (hdrlen + caplen + 3) &^ 3
		}
	}
}

// ioctlPtr is the syscall behind every BPF request.
func ioctlPtr(fd int, request uintptr, argument unsafe.Pointer) error {
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), request, uintptr(argument)); errno != 0 {
		return errno
	}
	return nil
}
