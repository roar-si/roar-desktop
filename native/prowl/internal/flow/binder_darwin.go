//go:build darwin

package flow

import (
	"fmt"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// bindToInterface pins a socket to one interface with IP_BOUND_IF (IPv4) or
// IPV6_BOUND_IF (IPv6), the macOS way to choose the outgoing interface for
// unicast traffic without touching the routing table. Both take the interface
// index in host byte order.
//
// Binding by index needs no privilege on macOS, which is why the binder is
// exercised against the real kernel unprivileged in this package's tests.
func bindToInterface(conn syscall.RawConn, ipv6 bool, name string, index int) error {
	if index <= 0 {
		return fmt.Errorf("flow: the bypass interface %q has no usable index", name)
	}
	var sockErr error
	control := func(fd uintptr) {
		if ipv6 {
			sockErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF, index)
			return
		}
		sockErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF, index)
	}
	if err := conn.Control(control); err != nil {
		return fmt.Errorf("flow: binding to %s: %w", name, err)
	}
	if sockErr != nil {
		return os.NewSyscallError("setsockopt", sockErr)
	}
	return nil
}
