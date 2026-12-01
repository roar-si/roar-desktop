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
	procSetIpInterfaceEntry             = iphlpapi.NewProc("SetIpInterfaceEntry")
)

// TunnelInterfaceMetric is the tunnel interface's metric. Windows decides
// between two routes of the same prefix by route metric plus interface
// metric, and a takeover keeps the machine's own route beside the tunnel's
// (a LAN prefix, a resolver's host route); with Windows' automatic metric for
// the tunnel the machine's route kept winning. A fixed metric of 1 makes the
// tunnel's route the one Windows applies. The tunnel is removed at stop, so
// there is nothing to restore.
const TunnelInterfaceMetric = 1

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
	families := map[uint16]bool{}
	for _, prefix := range prefixes {
		if prefix.Addr().Is4() {
			families[windows.AF_INET] = true
		} else {
			families[windows.AF_INET6] = true
		}
	}
	for family := range families {
		if err := setInterfaceMetric(adapter, family, TunnelInterfaceMetric); err != nil {
			return fmt.Errorf("windows: setting the metric of %q: %w", name, err)
		}
	}
	return nil
}

// setInterfaceMetric turns off the automatic metric for one family of an
// interface and sets a fixed one.
func setInterfaceMetric(adapter adapterInfo, family uint16, metric uint32) error {
	row := windows.MibIpInterfaceRow{Family: family, InterfaceLuid: adapter.Luid, InterfaceIndex: adapter.IfIndex}
	if err := windows.GetIpInterfaceEntry(&row); err != nil {
		return err
	}
	row.UseAutomaticMetric = 0
	row.Metric = metric
	if family == windows.AF_INET {
		// SetIpInterfaceEntry refuses an IPv4 row whose site prefix length is
		// set; the field only has meaning for IPv6.
		row.SitePrefixLength = 0
	}
	status, _, _ := procSetIpInterfaceEntry.Call(uintptr(unsafe.Pointer(&row)))
	if status != 0 {
		return syscall.Errno(status)
	}
	return nil
}
