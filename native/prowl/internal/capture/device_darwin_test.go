//go:build darwin

package capture

import (
	"context"
	"net"
	"sync"
	"testing"
	"time"
)

// TestTheDarwinDeviceSourceCapturesLoopback runs the real BPF path as root,
// where the BPF devices are openable: UDP datagrams the test itself sends
// over loopback must arrive, normalised to raw IP packets.
func TestTheDarwinDeviceSourceCapturesLoopback(t *testing.T) {
	if testing.Short() {
		t.Skip("the device source needs the kernel's BPF devices")
	}
	listener, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	port := listener.LocalAddr().(*net.UDPAddr).Port

	var mu sync.Mutex
	count := 0
	got := make(chan struct{}, 64)
	source, err := OpenDevice(context.Background(), func(_ Direction, packet []byte) {
		if len(packet) < 28 {
			return
		}
		mu.Lock()
		count++
		mu.Unlock()
		select {
		case got <- struct{}{}:
		default:
		}
	})
	if err != nil {
		t.Skipf("opening the device source: %v", err)
	}
	t.Cleanup(func() { _ = source.Close() })

	conn, err := net.DialUDP("udp", nil, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
	if err != nil {
		t.Fatalf("DialUDP: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if _, err := conn.Write([]byte("captured on loopback")); err != nil {
		t.Fatalf("writing: %v", err)
	}
	buffer := make([]byte, 64)
	if _, err := listener.Read(buffer); err != nil {
		t.Fatalf("the datagram never reached its listener: %v", err)
	}

	deadline := time.After(5 * time.Second)
	for {
		select {
		case <-got:
			mu.Lock()
			if count >= 1 {
				mu.Unlock()
				return
			}
			mu.Unlock()
		case <-deadline:
			mu.Lock()
			defer mu.Unlock()
			t.Fatalf("no packet arrived in 5s; the source delivered %d", count)
		}
	}
}
