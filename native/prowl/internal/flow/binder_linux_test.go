//go:build linux

package flow

import (
	"context"
	"net"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"
)

// TestBinderRefusesAnInterfaceThatDoesNotExist proves a wrong bypass interface
// fails the dial. The kernel refuses an unknown device with ENODEV before it
// checks the privilege, so this runs unprivileged.
func TestBinderRefusesAnInterfaceThatDoesNotExist(t *testing.T) {
	dialer := &Dialer{Interface: "roar-no-such-interface", Timeout: 5 * time.Second}
	_, err := dialer.Dial(context.Background(), netip.MustParseAddrPort("127.0.0.1:9"))
	if err == nil {
		t.Fatal("a dial bound to a nonexistent interface succeeded")
	}
	if !strings.Contains(err.Error(), "roar-no-such-interface") {
		t.Fatalf("the refusal %v does not name the interface it could not bind to", err)
	}
}

// TestBinderDialsThroughTheLoopbackInterface runs against the real kernel.
// SO_BINDTODEVICE needs CAP_NET_RAW, so it is guarded by the same environment
// variable as the module's other kernel tests.
func TestBinderDialsThroughTheLoopbackInterface(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "1" {
		t.Skip("SO_BINDTODEVICE needs CAP_NET_RAW; set ROAR_E2E_ALLOW_PRIVILEGED to run this against the kernel")
	}

	loopback, err := net.InterfaceByName("lo")
	if err != nil {
		t.Fatalf("finding lo: %v", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	defer listener.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			accepted <- conn
		}
	}()

	dialer := &Dialer{Interface: loopback.Name, Timeout: 5 * time.Second}
	conn, err := dialer.Dial(context.Background(), netipAddrPort(listener.Addr()))
	if err != nil {
		t.Fatalf("dialling bound to %s: %v", loopback.Name, err)
	}
	defer conn.Close()

	select {
	case upstream := <-accepted:
		upstream.Close()
	case <-time.After(5 * time.Second):
		t.Fatal("the bound dial never reached the listener")
	}
}
