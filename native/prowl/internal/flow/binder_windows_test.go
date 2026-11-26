//go:build windows

package flow

import (
	"context"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"
)

// loopbackInterface is the machine's loopback interface, which every Windows
// machine has and which unprivileged processes may bind to.
func loopbackInterface(t *testing.T) *net.Interface {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatalf("listing the interfaces: %v", err)
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			return &iface
		}
	}
	t.Skip("this machine has no loopback interface")
	return nil
}

// TestBinderDialsThroughTheLoopbackInterface proves the socket option is
// actually applied and actually works: a dial bound to the loopback interface
// reaches a loopback listener, byte for byte.
func TestBinderDialsThroughTheLoopbackInterface(t *testing.T) {
	loopback := loopbackInterface(t)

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
// fails the dial rather than being silently ignored: an upstream socket that
// fell back to the routing table would re-enter the tunnel.
func TestBinderRefusesAnInterfaceThatDoesNotExist(t *testing.T) {
	dialer := &Dialer{Interface: "roar-no-such-interface", Index: 0x7ffffff0, Timeout: 5 * time.Second}
	if _, err := dialer.Dial(context.Background(), netip.MustParseAddrPort("127.0.0.1:9")); err == nil {
		t.Fatal("a dial bound to a nonexistent interface succeeded")
	}
}
