//go:build darwin

package procattr

import (
	"context"
	"net"
	"testing"
	"time"
)

// The darwin tests run lsof for real: a listener and a UDP socket this test
// owns must come back attributed to this test's pid, which is what proves
// the -F parsing against the output the platform's own lsof writes. A
// machine without lsof cannot run attribution at all, and says so by
// skipping rather than by pretending.

func TestDarwinSourceAttributesItsOwnSockets(t *testing.T) {
	if _, err := newSource(); err != nil {
		t.Skipf("lsof is unavailable on this machine: %v", err)
	}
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

	source, err := newSource()
	if err != nil {
		t.Fatalf("building the source: %v", err)
	}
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
		case row.Protocol == "tcp" && row.Local.Port() == uint16(local.Port):
			if row.PID != pid {
				t.Fatalf("the listener on %s is attributed to pid %d, want %d", row.Local, row.PID, pid)
			}
			foundTCP = true
		case row.Protocol == "udp" && row.Local.Port() == uint16(localUDP.Port):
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

func TestDarwinParseLsofOutput(t *testing.T) {
	output := "" +
		"p4242\n" +
		"ctest-app\n" +
		"Ltest-user\n" +
		"f12\n" +
		"n127.0.0.1:52345->192.0.2.1:443\n" +
		"f13\n" +
		"n*:8080\n" +
		"p\n" + // a process line with no pid ends the previous one
		"n127.0.0.1:99999\n"
	rows := parseLsof(output, "tcp")
	if len(rows) != 2 {
		t.Fatalf("the output produced %+v, want the two attributed sockets of pid 4242", rows)
	}
	first := rows[0]
	if first.PID != 4242 || first.Name != "test-app" || first.User != "test-user" {
		t.Fatalf("the first row is %+v, want pid 4242, test-app, test-user", first)
	}
	if first.Local.String() != "127.0.0.1:52345" {
		t.Fatalf("the remote half leaked into the local endpoint: %s", first.Local)
	}
	if rows[1].Local.String() != "[::]:8080" {
		t.Fatalf("the wildcard listener parsed as %s, want [::]:8080", rows[1].Local)
	}
}

func TestDarwinProcessDetails(t *testing.T) {
	// processDetails is not implemented on darwin: the name and login come
	// from lsof's rows, and the resolver falls back through them. The
	// platform function must keep saying so rather than inventing metadata.
	name, path, user := processDetails(currentPID())
	if name != "" || path != "" || user != "" {
		t.Fatalf("processDetails answered %q %q %q, want nothing", name, path, user)
	}
}

// The same over IPv6 loopback: a machine with IPv6 connectivity attributes
// every transparent flow through its IPv6 rows, which an IPv4-only runner's
// traffic never reaches.
func TestDarwinSourceAttributesItsOwnIPv6Sockets(t *testing.T) {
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

	source, err := newSource()
	if err != nil {
		t.Skipf("lsof is unavailable on this machine: %v", err)
	}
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
