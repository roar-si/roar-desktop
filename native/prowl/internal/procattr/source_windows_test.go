//go:build windows

package procattr

import (
	"context"
	"net"
	"testing"
	"time"
	"unsafe"

	"roar.app/prowl/internal/ipc"
)

// The Windows tests read the IP Helper's owner tables for real: a listener
// and a connected socket this test owns must come back attributed to this
// test's pid, which is what proves the byte order of the tables' ports and
// addresses without trusting the header comments.

func TestWindowsSourceAttributesItsOwnSockets(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	defer listener.Close()
	local := listener.Addr().(*net.TCPAddr)

	conn, err := net.DialTimeout("tcp", listener.Addr().String(), 5*time.Second)
	if err != nil {
		t.Fatalf("connecting: %v", err)
	}
	defer conn.Close()
	// The connection's local endpoint is what the table attributes; its
	// remote endpoint is the listener's.
	localConnection := conn.LocalAddr().(*net.TCPAddr)

	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("binding a UDP socket: %v", err)
	}
	defer udp.Close()
	localUDP := udp.LocalAddr().(*net.UDPAddr)

	source := &windowsSource{}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rows, err := source.Sockets(ctx)
	if err != nil {
		t.Fatalf("reading the socket tables: %v", err)
	}

	pid := currentPID()
	foundTCPListener, foundTCPConnection, foundUDP := false, false, false
	for _, row := range rows {
		switch {
		case row.Protocol == ipc.ProtoTCP && row.Local.Port() == uint16(local.Port):
			if row.PID != pid {
				t.Fatalf("the listener on %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundTCPListener = true
		case row.Protocol == ipc.ProtoTCP && row.Local.Port() == uint16(localConnection.Port):
			if row.PID != pid {
				t.Fatalf("the connection from %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundTCPConnection = true
		case row.Protocol == ipc.ProtoUDP && row.Local.Port() == uint16(localUDP.Port):
			if row.PID != pid {
				t.Fatalf("the UDP socket at %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundUDP = true
		}
	}
	if !foundTCPListener {
		t.Fatalf("the TCP listener on port %d was not in the table (%d rows)", local.Port, len(rows))
	}
	if !foundTCPConnection {
		t.Fatalf("the TCP connection from port %d was not in the table", localConnection.Port)
	}
	if !foundUDP {
		t.Fatalf("the UDP socket on port %d was not in the table", localUDP.Port)
	}
}

func TestWindowsProcessDetailsReadsItself(t *testing.T) {
	pid := currentPID()
	name, path, user := processDetails(pid)
	if name == "" {
		t.Fatal("the test process's own image name could not be read")
	}
	if path == "" {
		t.Fatal("the test process's own image path could not be read")
	}
	if user == "" {
		t.Fatal("the test process's own account could not be read")
	}
	// A pid that cannot exist is not attribution: nothing, and no error.
	if name, path, user = processDetails(4_000_000); name != "" || path != "" || user != "" {
		t.Fatalf("a pid that cannot exist resolved to %q %q %q", name, path, user)
	}
}

// The IPv6 rows carry a scope id after each address (MIB_TCP6ROW_OWNER_PID,
// MIB_UDP6ROW_OWNER_PID); a row read without them puts the scope id where the
// port belongs and every later field one dword off. Sockets on [::1] must come
// back attributed exactly as the IPv4 ones do — the case a machine with IPv6
// connectivity hits for every transparent flow, which an IPv4-only runner
// never exercises.
func TestWindowsSourceAttributesItsOwnIPv6Sockets(t *testing.T) {
	listener, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("this machine has no IPv6 loopback: %v", err)
	}
	defer listener.Close()
	local := listener.Addr().(*net.TCPAddr)
	conn, err := net.DialTimeout("tcp6", listener.Addr().String(), 5*time.Second)
	if err != nil {
		t.Fatalf("connecting over IPv6: %v", err)
	}
	defer conn.Close()
	localConnection := conn.LocalAddr().(*net.TCPAddr)
	udp, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err != nil {
		t.Fatalf("binding an IPv6 UDP socket: %v", err)
	}
	defer udp.Close()
	localUDP := udp.LocalAddr().(*net.UDPAddr)

	rows, err := (&windowsSource{}).Sockets(context.Background())
	if err != nil {
		t.Fatalf("reading the socket tables: %v", err)
	}
	pid := currentPID()
	want := map[string]bool{}
	for _, row := range rows {
		if !row.Local.Addr().Is6() || row.Local.Addr().String() != "::1" {
			continue
		}
		switch {
		case row.Protocol == ipc.ProtoTCP && row.Local.Port() == uint16(local.Port):
			want["listener"] = row.PID == pid
		case row.Protocol == ipc.ProtoTCP && row.Local.Port() == uint16(localConnection.Port):
			want["connection"] = row.PID == pid
		case row.Protocol == ipc.ProtoUDP && row.Local.Port() == uint16(localUDP.Port):
			want["udp"] = row.PID == pid
		}
	}
	for _, name := range []string{"listener", "connection", "udp"} {
		attributed, found := want[name]
		if !found {
			t.Fatalf("the IPv6 %s was not in the table at [::1] (%d rows)", name, len(rows))
		}
		if !attributed {
			t.Fatalf("the IPv6 %s is attributed to another pid", name)
		}
	}
}

// The row layouts are the headers' exactly: a size that differs reads every
// row after the first at the wrong offset.
func TestWindowsRowLayoutsMatchTheHeaders(t *testing.T) {
	sizes := map[string][2]uintptr{
		"MIB_TCPROW_OWNER_PID":  {unsafe.Sizeof(tcpRow4{}), 24},
		"MIB_TCP6ROW_OWNER_PID": {unsafe.Sizeof(tcpRow6{}), 56},
		"MIB_UDPROW_OWNER_PID":  {unsafe.Sizeof(udpRow4{}), 12},
		"MIB_UDP6ROW_OWNER_PID": {unsafe.Sizeof(udpRow6{}), 28},
	}
	for name, size := range sizes {
		if size[0] != size[1] {
			t.Errorf("%s is %d bytes here, %d in the Windows headers", name, size[0], size[1])
		}
	}
}
