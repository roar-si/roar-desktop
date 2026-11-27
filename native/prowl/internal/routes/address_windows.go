package routes

import (
	"errors"
	"fmt"
	"net/netip"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procInitializeUnicastIpAddressEntry = iphlpapi.NewProc("InitializeUnicastIpAddressEntry")
	procCreateUnicastIpAddressEntry     = iphlpapi.NewProc("CreateUnicastIpAddressEntry")
)

const (
	// ipDadStatePreferred is IpDadStatePreferred. The tunnel is a
	// point-to-point link with no other host to collide with, so the address
	// is usable at once rather than after duplicate-address detection.
	ipDadStatePreferred = 4
)

// AssignTunnelAddresses adds each prefix to the named adapter. See address.go.
func AssignTunnelAddresses(name string, prefixes []netip.Prefix) error {
	adapter, err := adapterByFriendlyName(name)
	if err != nil {
		return err
	}
	for _, prefix := range prefixes {
		if !prefix.IsValid() {
			return fmt.Errorf("windows: %s is not an interface address", prefix)
		}
		var row windows.MibUnicastIpAddressRow
		// InitializeUnicastIpAddressEntry returns nothing; it fills the row's
		// defaults (infinite lifetimes, manual origins) under the fields set
		// below.
		_, _, _ = procInitializeUnicastIpAddressEntry.Call(uintptr(unsafe.Pointer(&row)))
		row.InterfaceLuid = adapter.Luid
		row.InterfaceIndex = adapter.IfIndex
		if err := writeSockaddr((*windows.RawSockaddrInet)(unsafe.Pointer(&row.Address)), prefix.Addr().Unmap()); err != nil {
			return err
		}
		row.OnLinkPrefixLength = uint8(prefix.Bits())
		row.DadState = ipDadStatePreferred
		status, _, _ := procCreateUnicastIpAddressEntry.Call(uintptr(unsafe.Pointer(&row)))
		if status != 0 && !errors.Is(syscall.Errno(status), errorObjectAlreadyExists) {
			return fmt.Errorf("windows: adding %s to %q: %w", prefix, name, syscall.Errno(status))
		}
	}
	return nil
}
