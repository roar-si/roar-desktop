//go:build darwin

package flow

import (
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"
)

// TestBinderDialsThroughTheLoopbackInterface proves IP_BOUND_IF is applied and
// works: a dial bound to lo0 reaches a loopback listener. Binding by index
// needs no privilege on macOS, so this runs everywhere the package is tested.
func TestBinderDialsThroughTheLoopbackInterface(t *testing.T) {
	loopback, err := net.InterfaceByName("lo0")
	if err != nil {
		t.Skipf("this machine has no lo0: %v", err)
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

	dialer := &Dialer{Interface: loopback.Name, Index: loopback.Index, Timeout: 5 * time.Second}
	conn, err := dialer.Dial(context.Background(), netipAddrPort(listener.Addr()))
	if err != nil {
		t.Fatalf("dialling bound to %s: %v", loopback.Name, err)
	}
	defer conn.Close()

	if _, err := conn.Write([]byte("bound")); err != nil {
		t.Fatalf("writing on the bound connection: %v", err)
	}
	select {
	case upstream := <-accepted:
		buf := make([]byte, 5)
		if _, err := io.ReadFull(upstream, buf); err != nil {
			t.Fatalf("reading at the listener: %v", err)
		}
		if string(buf) != "bound" {
			t.Fatalf("the bound connection carried %q", buf)
		}
		upstream.Close()
	case <-time.After(5 * time.Second):
		t.Fatal("the bound dial never reached the listener")
	}
}

// TestBinderRefusesAnInterfaceThatDoesNotExist proves a wrong bypass interface
// fails the dial rather than being silently ignored.
func TestBinderRefusesAnInterfaceThatDoesNotExist(t *testing.T) {
	dialer := &Dialer{Interface: "roar-no-such-interface", Index: 0x7ffffff0, Timeout: 5 * time.Second}
	if _, err := dialer.Dial(context.Background(), netip.MustParseAddrPort("127.0.0.1:9")); err == nil {
		t.Fatal("a dial bound to a nonexistent interface succeeded")
	}
}
