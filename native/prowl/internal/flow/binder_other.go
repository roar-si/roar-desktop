//go:build !windows && !darwin && !linux

package flow

import (
	"errors"
	"syscall"
)

// bindToInterface has no implementation on a platform the daemon does not
// target. The module only builds for Windows, macOS and Linux, so reaching
// this is a build-configuration mistake, and the error says so rather than
// silently dialing unbound.
func bindToInterface(conn syscall.RawConn, ipv6 bool, name string, index int) error {
	return errors.New("flow: interface binding is not implemented on this platform")
}
