//go:build windows

package flow

import (
	"fmt"
	"math/bits"
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

// The socket options that pin a socket to one interface, from ws2ipdef.h.
// Both are 31; the levels differ.
const (
	ipUnicastIf   = 31 // IPPROTO_IP
	ipv6UnicastIf = 31 // IPPROTO_IPV6
	ipprotoIP     = windows.IPPROTO_IP
	ipprotoIPV6   = windows.IPPROTO_IPV6
)

// bindToInterface pins a socket to one interface with IP_UNICAST_IF (IPv4) or
// IPV6_UNICAST_IF (IPv6), the Windows way to choose the outgoing interface for
// unicast traffic without touching the routing table.
//
// IP_UNICAST_IF takes the interface index in network byte order — the value
// the option reads is compared as if it had arrived over the wire — and
// IPV6_UNICAST_IF takes it in host byte order. Getting the byte order wrong on
// the IPv4 side does not fail at setsockopt time; it binds to interface
// 16777216, which is why the conversion goes through an explicit byte swap
// rather than being left to chance.
func bindToInterface(conn syscall.RawConn, ipv6 bool, name string, index int) error {
	if index <= 0 {
		return fmt.Errorf("flow: the bypass interface %q has no usable index", name)
	}
	var sockErr error
	control := func(fd uintptr) {
		if ipv6 {
			sockErr = windows.SetsockoptInt(windows.Handle(fd), ipprotoIPV6, ipv6UnicastIf, index)
			return
		}
		sockErr = windows.SetsockoptInt(windows.Handle(fd), ipprotoIP, ipUnicastIf, int(bits.ReverseBytes32(uint32(index))))
	}
	if err := conn.Control(control); err != nil {
		return fmt.Errorf("flow: binding to %s: %w", name, err)
	}
	if sockErr != nil {
		return os.NewSyscallError("setsockopt", sockErr)
	}
	return nil
}
