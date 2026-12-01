//go:build linux

package flow

import (
	"fmt"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// bindToInterface pins a socket to one interface with SO_BINDTODEVICE, the
// Linux way to make a socket use one device for both sending and receiving
// regardless of the routing table. It binds by name, for both families with
// the one option.
//
// The kernel copies the name into an IFNAMSIZ buffer it has zeroed first, so
// the name needs no explicit terminator; an interface that does not exist is
// refused with ENODEV before the privilege check, which is what the
// unprivileged tests exercise.
//
// SO_BINDTODEVICE needs CAP_NET_RAW over the socket's network namespace. The
// daemon holds it; a process without it gets EPERM, which is why the kernel
// test for this binder is guarded by the privilege environment the rest of the
// module's kernel tests use.
func bindToInterface(conn syscall.RawConn, ipv6 bool, name string, index int) error {
	if name == "" {
		return fmt.Errorf("flow: no bypass interface name was given")
	}
	var sockErr error
	control := func(fd uintptr) {
		sockErr = unix.SetsockoptString(int(fd), unix.SOL_SOCKET, unix.SO_BINDTODEVICE, name)
	}
	if err := conn.Control(control); err != nil {
		return fmt.Errorf("flow: binding to %s: %w", name, err)
	}
	if sockErr != nil {
		return os.NewSyscallError("setsockopt(SO_BINDTODEVICE)", sockErr)
	}
	return nil
}
