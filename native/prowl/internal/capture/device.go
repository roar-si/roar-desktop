// Device capture: the platform packet source behind captureMode "device". It
// reads the packets that bypass the tunnel — a physical interface's own
// traffic, a VPN adapter's, and loopback — so a capture still works without
// interception and still sees what interception cannot.
//
// The sources are the platforms' own: WinDivert on Windows (loaded at run
// time, its driver's absence an explicit refusal per docs/third-party.md), BPF
// on macOS, and an AF_PACKET socket on Linux. Every source delivers whole
// frames; each one normalises them to raw IP packets before delivery, because
// the capture file records LINKTYPE_RAW. A frame that carries no IP packet —
// ARP, for one — is skipped: the capture exists for network visibility, not
// for link-layer archaeology.
package capture

import (
	"context"
	"io"
)

// OpenDevice opens the platform's device packet source. The source delivers
// every packet it reads to deliver — from its own goroutines, until the
// returned closer is closed — and deliver must not block. An opener that
// cannot run, for want of privilege or of its driver, returns the error the
// engine reports with the capture refusal.
func OpenDevice(ctx context.Context, deliver func(Direction, []byte)) (io.Closer, error) {
	return openDevice(ctx, deliver)
}

// deliverIP normalises one raw link-layer frame to a raw IP packet and hands
// it to deliver, or silently drops a frame that carries none.
func deliverIP(deliver func(Direction, []byte), direction Direction, frame []byte) {
	offset := linkIPHeaderOffset(frame)
	if offset < 0 {
		return
	}
	deliver(direction, frame[offset:])
}

// linkIPHeaderOffset finds where an IP packet starts in a captured frame. It
// understands the raw form (the frame is the packet), Ethernet (with VLAN
// tags), and the four-byte address-family header BSD loopback devices put in
// front of every datagram. A frame that begins with none of them is not one
// this capture keeps.
func linkIPHeaderOffset(frame []byte) int {
	if len(frame) == 0 {
		return -1
	}
	if version := frame[0] >> 4; version == 4 || version == 6 {
		return 0
	}
	// Ethernet: destination and source MAC, then the type. A VLAN tag
	// (0x8100, or 0x88A8 for the backbone tag) pushes the payload back.
	if len(frame) >= 14 {
		etherType := uint16(frame[12])<<8 | uint16(frame[13])
		offset := 14
		for etherType == 0x8100 || etherType == 0x88A8 {
			if len(frame) < offset+4 {
				return -1
			}
			etherType = uint16(frame[offset+2])<<8 | uint16(frame[offset+3])
			offset += 4
		}
		if etherType == 0x0800 || etherType == 0x86DD {
			if version := frame[offset] >> 4; version == 4 || version == 6 {
				return offset
			}
			return -1
		}
	}
	// BSD loopback: a four-byte, native-endian address family, then the
	// datagram. AF_INET is 2 and AF_INET6 is 30; either byte order leaves
	// the other three bytes of the family word zero.
	if len(frame) >= 8 {
		family := frame[0:4]
		little := family[3] == 0 && (family[0] == 2 || family[0] == 30)
		big := family[0] == 0 && (family[3] == 2 || family[3] == 30)
		if little || big {
			if version := frame[4] >> 4; version == 4 || version == 6 {
				return 4
			}
		}
	}
	return -1
}
