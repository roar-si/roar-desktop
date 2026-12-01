//go:build linux

package procattr

import (
	"context"
	"net"
	"os"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The Linux tests read the real /proc tables: a listener and a connected
// socket this test owns must come back attributed to this test's pid, which
// is what proves the kernel's hex address decoding and the inode join
// without trusting the parser's comments.

func TestLinuxParseHexEndpoint(t *testing.T) {
	// 127.0.0.1:8080 as the kernel spells it: the address per-dword
	// little-endian, the port plain hex.
	address, port, ok := parseHexEndpoint("0100007F:1F90")
	if !ok || port != 8080 || address.String() != "127.0.0.1" {
		t.Fatalf("parseHexEndpoint(127.0.0.1:8080) = %s:%d (%v)", address, port, ok)
	}
	// ::1, whose last dword is 01000000.
	address, port, ok = parseHexEndpoint("00000000000000000000000001000000:0019")
	if !ok || port != 25 || address.String() != "::1" {
		t.Fatalf("parseHexEndpoint(::1:25) = %s:%d (%v)", address, port, ok)
	}
	// 127.0.0.1 spelled through its IPv4-mapped form, which folds to IPv4.
	address, _, ok = parseHexEndpoint("0000000000000000FFFF00000100007F:1F90")
	if !ok || !address.Is4() || address.String() != "127.0.0.1" {
		t.Fatalf("parseHexEndpoint(::ffff:127.0.0.1) = %s (%v)", address, ok)
	}
	if _, _, ok = parseHexEndpoint("nonsense"); ok {
		t.Fatal("a malformed endpoint parsed")
	}
}

func TestLinuxSourceAttributesItsOwnSockets(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listening: %v", err)
	}
	defer listener.Close()
	local := listener.Addr().(*net.TCPAddr)

	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("binding a UDP socket: %v", err)
	}
	defer udp.Close()
	localUDP := udp.LocalAddr().(*net.UDPAddr)

	source := &linuxSource{}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rows, err := source.Sockets(ctx)
	if err != nil {
		t.Fatalf("reading the socket tables: %v", err)
	}

	pid := currentPID()
	foundTCP, foundUDP := false, false
	for _, row := range rows {
		switch {
		case row.Protocol == ipc.ProtoTCP && row.Local.Port() == uint16(local.Port):
			if row.PID != pid {
				t.Fatalf("the listener on %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundTCP = true
		case row.Protocol == ipc.ProtoUDP && row.Local.Port() == uint16(localUDP.Port):
			if row.PID != pid {
				t.Fatalf("the UDP socket at %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundUDP = true
		}
	}
	if !foundTCP {
		t.Fatalf("the TCP listener on port %d was not attributed (%d rows)", local.Port, len(rows))
	}
	if !foundUDP {
		t.Fatalf("the UDP socket on port %d was not attributed", localUDP.Port)
	}
}

func TestLinuxProcessDetailsReadsItself(t *testing.T) {
	pid := currentPID()
	name, path, user := processDetails(pid)
	if name == "" {
		t.Fatal("the test process's own comm could not be read")
	}
	if path == "" {
		t.Fatal("the test process's own executable could not be read")
	}
	if user == "" {
		// A uid with no passwd entry is possible on a bare runner; the test
		// process's own uid always has one where the runner has users.
		if _, err := os.Stat("/etc/passwd"); err == nil {
			t.Fatal("the test process's own account could not be read")
		}
	}
}

// The same over IPv6 loopback: a machine with IPv6 connectivity attributes
// every transparent flow through its IPv6 rows, which an IPv4-only runner's
// traffic never reaches.
func TestLinuxSourceAttributesItsOwnIPv6Sockets(t *testing.T) {
	listener, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("this machine has no IPv6 loopback: %v", err)
	}
	defer listener.Close()
	local := listener.Addr().(*net.TCPAddr)
	udp, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
	if err != nil {
		t.Fatalf("binding an IPv6 UDP socket: %v", err)
	}
	defer udp.Close()
	localUDP := udp.LocalAddr().(*net.UDPAddr)

	source := &linuxSource{}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rows, err := source.Sockets(ctx)
	if err != nil {
		t.Fatalf("reading the socket tables: %v", err)
	}
	pid := currentPID()
	foundTCP, foundUDP := false, false
	for _, row := range rows {
		if !row.Local.Addr().Is6() {
			continue
		}
		switch {
		case row.Protocol == "tcp" && row.Local.Port() == uint16(local.Port):
			if row.PID != pid {
				t.Fatalf("the IPv6 listener on %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundTCP = true
		case row.Protocol == "udp" && row.Local.Port() == uint16(localUDP.Port):
			if row.PID != pid {
				t.Fatalf("the IPv6 UDP socket at %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundUDP = true
		}
	}
	if !foundTCP {
		t.Fatalf("the IPv6 TCP listener on port %d was not attributed (%d rows)", local.Port, len(rows))
	}
	if !foundUDP {
		t.Fatalf("the IPv6 UDP socket on port %d was not attributed", localUDP.Port)
	}
}
