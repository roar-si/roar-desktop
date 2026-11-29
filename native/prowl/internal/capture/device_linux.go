//go:build linux

// The Linux device packet source: one AF_PACKET socket in SOCK_RAW mode,
// bound to every interface at once, reading whole frames as the drivers
// deliver them. The socket needs CAP_NET_RAW, which the production service
// holds and a test run holds as root.
package capture

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// deviceDescription names the platform's device packet source.
func deviceDescription() string { return "AF_PACKET" }

// packetTimeout is how long one read waits before the loop looks at its
// context again. A socket closed under a blocked read would be enough on a
// quiet day, but a timeout makes the loop's exit explicit and bounded.
const packetTimeout = time.Second

// openDevice opens the capture socket and starts its reader.
func openDevice(ctx context.Context, deliver func(Direction, []byte)) (io.Closer, error) {
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW, int(htons(unix.ETH_P_ALL)))
	if err != nil {
		if errors.Is(err, unix.EPERM) {
			return nil, fmt.Errorf("device capture needs CAP_NET_RAW, which this process does not hold; run the service as the privileged install it ships as")
		}
		return nil, fmt.Errorf("opening the packet socket: %w", err)
	}
	// Ifindex zero is the kernel's word for every interface, so a VPN
	// adapter arriving or leaving never changes what this capture sees.
	address := &unix.SockaddrLinklayer{Protocol: htons(unix.ETH_P_ALL), Ifindex: 0}
	if err := unix.Bind(fd, address); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("binding the packet socket to every interface: %w", err)
	}
	// The read timeout is the loop's pulse: it makes Close's effect on a
	// parked read explicit instead of relying on the fd's lifetime.
	timeout := unix.NsecToTimeval(int64(packetTimeout))
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &timeout); err != nil {
		_ = unix.Close(fd)
		return nil, fmt.Errorf("setting the packet socket's read timeout: %w", err)
	}

	source := &packetSource{fd: fd, done: make(chan struct{})}
	go source.read(deliver)
	go func() {
		<-ctx.Done()
		_ = source.Close()
	}()
	return source, nil
}

// packetSource is one open packet socket.
type packetSource struct {
	closeOnce sync.Once
	fd        int
	done      chan struct{}
}

// Close ends the capture.
func (s *packetSource) Close() error {
	s.closeOnce.Do(func() {
		_ = unix.Close(s.fd)
		close(s.done)
	})
	return nil
}

// read delivers every frame until the socket closes. A timeout is the loop
// checking its context; any other read error ends it, because a socket that
// cannot be read has nothing more to deliver.
func (s *packetSource) read(deliver func(Direction, []byte)) {
	frame := make([]byte, 65536)
	for {
		received, from, err := unix.Recvfrom(s.fd, frame, 0)
		if err != nil {
			if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EINTR) {
				select {
				case <-s.done:
					return
				default:
					continue
				}
			}
			if errors.Is(err, syscall.EBADF) {
				return
			}
			select {
			case <-s.done:
				return
			default:
			}
			return
		}
		if received == 0 {
			continue
		}
		deliverIP(deliver, packetDirection(from), frame[:received])
	}
}

// packetDirection reads sockaddr_ll's packet type: an outgoing packet is the
// machine's own send, anything else — addressed to the host, broadcast,
// multicast, or another host's on a promiscuous wire — arrived.
func packetDirection(from unix.Sockaddr) Direction {
	link, ok := from.(*unix.SockaddrLinklayer)
	if !ok {
		return Inbound
	}
	if link.Pkttype == unix.PACKET_OUTGOING {
		return Outbound
	}
	return Inbound
}

// htons converts a protocol number to network byte order without assuming
// the machine's own byte order.
func htons(value uint16) uint16 {
	var big [2]byte
	binary.BigEndian.PutUint16(big[:], value)
	return binary.LittleEndian.Uint16(big[:])
}
