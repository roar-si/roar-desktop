package backend

import (
	"roar.app/prowl/internal/capture"
	"roar.app/prowl/internal/netstack"
	"roar.app/prowl/internal/tun"
)

// PacketTap receives a copy of every packet that crosses the tunnel. The
// capture recorder is the production implementation. Tap must not block and
// must not retain the slice: the tunnel reuses its buffers.
type PacketTap interface {
	Tap(direction capture.Direction, packet []byte)
}

// tappedDevice is the tunnel as the protocol stack sees it when a tap is
// configured: every packet the host sends into the tunnel and every packet the
// stack writes back passes through the tap first. The stack's own contract is
// unchanged — this is the same Device, observed.
type tappedDevice struct {
	netstack.Device
	tap PacketTap
}

// tapDevice wraps device with tap, or returns it unchanged without one.
func tapDevice(device netstack.Device, tap PacketTap) netstack.Device {
	if tap == nil {
		return device
	}
	return &tappedDevice{Device: device, tap: tap}
}

// Read reads from the tunnel and taps each packet the host sent.
func (d *tappedDevice) Read(bufs [][]byte, sizes []int) (int, error) {
	count, err := d.Device.Read(bufs, sizes)
	for i := 0; i < count && i < len(bufs) && i < len(sizes); i++ {
		end := tun.Headroom + sizes[i]
		if sizes[i] <= 0 || end > len(bufs[i]) {
			continue
		}
		d.tap.Tap(capture.Outbound, bufs[i][tun.Headroom:end])
	}
	return count, err
}

// Write taps each packet the stack is about to hand the host, then writes the
// batch.
//
// The tap comes first because a device may rewrite a batch in place as it
// writes it — Linux's offload path coalesces segments into the first buffer —
// so after the write the buffers no longer hold the packets the stack
// produced. A packet the device then refuses is still in the capture, and the
// tunnel's drop counter says the batch was refused.
func (d *tappedDevice) Write(packets [][]byte) error {
	for _, packet := range packets {
		if len(packet) > tun.Headroom {
			d.tap.Tap(capture.Inbound, packet[tun.Headroom:])
		}
	}
	return d.Device.Write(packets)
}
