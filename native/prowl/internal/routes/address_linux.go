package routes

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"syscall"

	"golang.org/x/sys/unix"
)

// AssignTunnelAddresses adds each prefix to the named interface with one
// RTM_NEWADDR per prefix. See address.go.
//
// Linux would route through an unaddressed tunnel — its source selection falls
// back to another interface's address — but addressing it here keeps one model
// on every platform: the client address a flow carries is the tunnel's own.
func AssignTunnelAddresses(name string, prefixes []netip.Prefix) error {
	index, err := interfaceIndex(name)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrNoInterface, err)
	}
	for _, prefix := range prefixes {
		if !prefix.IsValid() {
			return fmt.Errorf("linux: %s is not an interface address", prefix)
		}
		family, raw, err := familyOf(prefix.Addr())
		if err != nil {
			return err
		}
		// struct ifaddrmsg: family, prefix length, flags, scope, index. NODAD
		// makes an IPv6 address usable at once; the link has no other host.
		body := make([]byte, unix.SizeofIfAddrmsg)
		body[0] = family
		body[1] = uint8(prefix.Bits())
		body[2] = unix.IFA_F_NODAD
		body[3] = unix.RT_SCOPE_UNIVERSE
		binary.NativeEndian.PutUint32(body[4:8], uint32(index))
		body = attribute(body, unix.IFA_LOCAL, raw)
		body = attribute(body, unix.IFA_ADDRESS, raw)
		flags := uint16(syscall.NLM_F_REQUEST | syscall.NLM_F_ACK | syscall.NLM_F_CREATE | syscall.NLM_F_EXCL)
		if err := exchange(newMessage(unix.RTM_NEWADDR, flags, body)); err != nil && !errors.Is(err, syscall.EEXIST) {
			return fmt.Errorf("linux: adding %s to %q: %w", prefix, name, err)
		}
	}
	return nil
}
