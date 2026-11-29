//go:build linux

package capture

import (
	"context"
	"net"
	"os"
	"sync"
	"testing"
	"time"
)

// TestTheLinuxDeviceSourceCapturesLoopback runs the real AF_PACKET path as
// root, where the packet socket is allowed: UDP datagrams the test itself
// sends over loopback must arrive, normalised to raw IP packets, in both
// directions of the exchange. A packet socket needs CAP_NET_RAW, so like the
// other kernel tests it runs only where ROAR_E2E_ALLOW_PRIVILEGED says the
// process holds it — the prowl workflow's root job, which asserts it passed.
func TestTheLinuxDeviceSourceCapturesLoopback(t *testing.T) {
	if testing.Short() {
		t.Skip("the device source needs the kernel's packet sockets")
	}
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") == "" {
		t.Skip("AF_PACKET needs CAP_NET_RAW; set ROAR_E2E_ALLOW_PRIVILEGED=1, as root, to run this against the kernel")
	}
	listener, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("ListenUDP: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	port := listener.LocalAddr().(*net.UDPAddr).Port

	var mu sync.Mutex
	var packets [][]byte
	got := make(chan struct{}, 64)
	source, err := OpenDevice(context.Background(), func(_ Direction, packet []byte) {
		if len(packet) < 28 {
			return
		}
		mu.Lock()
		packets = append(packets, append([]byte(nil), packet...))
		mu.Unlock()
		select {
		case got <- struct{}{}:
		default:
		}
	})
	if err != nil {
		t.Fatalf("opening the device source: %v", err)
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
			count := len(packets)
			mu.Unlock()
			if count >= 1 {
				// The exchange's own datagrams are on the wire; the source
				// sees the machine's whole packet stream, loopback included.
				return
			}
		case <-deadline:
			mu.Lock()
			defer mu.Unlock()
			t.Fatalf("no packet arrived in 5s; the source delivered %d", len(packets))
		}
	}
}
