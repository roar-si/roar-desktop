//go:build windows

package routes

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// iphlpapi exposes the route-table mutators. x/sys carries the structures and
// the readers but not these three, so they are bound directly from the system
// library rather than through a shell command.
var (
	iphlpapi                  = windows.NewLazySystemDLL("iphlpapi.dll")
	procCreateIpForwardEntry2 = iphlpapi.NewProc("CreateIpForwardEntry2")
	procSetIpForwardEntry2    = iphlpapi.NewProc("SetIpForwardEntry2")
	procDeleteIpForwardEntry2 = iphlpapi.NewProc("DeleteIpForwardEntry2")
	// procInitializeIpForwardEntry fills a route row's defaults — above all
	// infinite valid and preferred lifetimes. A row built from zero carries
	// lifetimes of zero: CreateIpForwardEntry2 accepts it, the route appears
	// in the table, and the stack never selects it.
	procInitializeIpForwardEntry = iphlpapi.NewProc("InitializeIpForwardEntry")
)

// IF_TYPE_SOFTWARE_LOOPBACK is the adapter type of the loopback pseudo-
// interface. Windows does not set IP_ADAPTER_LOOPBACK on it (the adapter flag
// word has no such bit), so the type is the only reliable marker.
const ifTypeSoftwareLoopback = 24

// ERROR_OBJECT_ALREADY_EXISTS and ERROR_NOT_FOUND are how the table reports the
// two cases a caller has to treat as ordinary: an add that is already there and
// a delete of something that is not.
const (
	errorObjectAlreadyExists = syscall.Errno(5010)
	errorNotFound            = syscall.Errno(1168)
	errorFileNotFound        = syscall.Errno(2)
)

// WinSystem is the Windows routing table.
type WinSystem struct{}

// NewSystem builds the platform routing table.
func NewSystem() System { return &WinSystem{} }

// Read reports the current routes, adapters and directly connected prefixes.
func (*WinSystem) Read(ctx context.Context) (Table, error) {
	if err := ctx.Err(); err != nil {
		return Table{}, err
	}
	adapters, err := readAdapters()
	if err != nil {
		return Table{}, err
	}
	names := make(map[uint32]string, len(adapters))
	for _, adapter := range adapters {
		names[adapter.IfIndex] = adapter.FriendlyName
	}
	table, err := readRouteTable(names)
	if err != nil {
		return Table{}, err
	}
	table.OnLink = onLinkPrefixes(adapters)
	return table, nil
}

// Add installs one route. An identical route that already exists is not an
// error: the planner can legitimately re-add a prefix the machine already has in
// a form it cannot distinguish.
func (s *WinSystem) Add(ctx context.Context, entry Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	row, err := s.row(entry)
	if err != nil {
		return err
	}
	// Create fails when the route exists; fall back to Set, which overwrites the
	// metric and next hop of an existing route in the same prefix and interface.
	if err := callRoute(procCreateIpForwardEntry2, row); err != nil {
		if !errors.Is(err, errorObjectAlreadyExists) {
			return fmt.Errorf("windows: creating the route %s: %w", entry, err)
		}
		if err := callRoute(procSetIpForwardEntry2, row); err != nil {
			return fmt.Errorf("windows: updating the route %s: %w", entry, err)
		}
	}
	return nil
}

// Delete removes one route. A route that is already gone is not an error, so a
// restore after a crash that already cleared the table succeeds.
func (s *WinSystem) Delete(ctx context.Context, entry Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	row, err := s.row(entry)
	if err != nil {
		// Windows removes an adapter's routes with the adapter: a route whose
		// adapter is gone is already deleted.
		if errors.Is(err, ErrNoInterface) {
			return nil
		}
		return err
	}
	if err := callRoute(procDeleteIpForwardEntry2, row); err != nil {
		if errors.Is(err, errorNotFound) || errors.Is(err, errorFileNotFound) {
			return nil
		}
		return fmt.Errorf("windows: deleting the route %s: %w", entry, err)
	}
	return nil
}

// Apply takes a prefix over. Windows keeps the machine's own route and the
// tunnel's side by side and applies the one with the lower metric, so the
// machine's route stays in the table — which is what lets the daemon's
// interface-bound upstream socket keep reaching the LAN — and the takeover is
// purely an add.
func (s *WinSystem) Apply(ctx context.Context, change Change) error {
	return s.Add(ctx, change.After)
}

// Revert gives a prefix back by removing only the daemon's route. The machine's
// own route was never changed, so nothing else needs doing.
func (s *WinSystem) Revert(ctx context.Context, change Change) error {
	return s.Delete(ctx, change.After)
}

// row builds the Windows route row for an entry. Only the keys and the next hop
// are set; the rest are filled by InitializeIpForwardEntry through Create's
// treatment of a zeroed row, and the metric is set explicitly because the plan
// depends on it.
func (s *WinSystem) row(entry Entry) (*windows.MibIpForwardRow2, error) {
	if !entry.Destination.IsValid() {
		return nil, fmt.Errorf("windows: the route has no destination")
	}
	adapter, err := adapterByFriendlyName(entry.Interface)
	if err != nil {
		return nil, err
	}
	row := &windows.MibIpForwardRow2{}
	// InitializeIpForwardEntry returns nothing; it sets the defaults the
	// fields below then narrow.
	_, _, _ = procInitializeIpForwardEntry.Call(uintptr(unsafe.Pointer(row)))
	row.InterfaceLuid = adapter.Luid
	row.InterfaceIndex = adapter.IfIndex
	row.Metric = uint32(entry.Metric)
	if err := writePrefix(&row.DestinationPrefix, entry.Destination); err != nil {
		return nil, err
	}
	if !entry.OnLink() {
		if err := writeSockaddr(&row.NextHop, entry.Gateway); err != nil {
			return nil, err
		}
	}
	return row, nil
}

// callRoute invokes one of the iphlpapi route entry points with a row.
func callRoute(proc *windows.LazyProc, row *windows.MibIpForwardRow2) error {
	status, _, err := proc.Call(uintptr(unsafe.Pointer(row)))
	// The caller has to consult the returned status; a failure also surfaces as
	// a nonzero syscall errno, but the status is the authoritative value.
	if status != 0 {
		if err != nil && !errors.Is(err, syscall.Errno(0)) {
			return err
		}
		return syscall.Errno(status)
	}
	return nil
}

/* ───────────── Reading the table ───────────── */

type adapterInfo struct {
	IfIndex      uint32
	IfType       uint32
	Luid         uint64
	FriendlyName string
	Metric       uint32
	Up           bool
	Loopback     bool
	Addresses    []netip.Prefix
	Prefixes     []netip.Prefix
	// Operational is the adapter's operational status being up; Resolvers
	// are its configured DNS servers.
	Operational bool
	Resolvers   []netip.Addr
}

func readAdapters() ([]adapterInfo, error) {
	var size uint32 = 16 << 10
	for {
		buffer := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buffer[0]))
		err := windows.GetAdaptersAddresses(
			uint32(windows.AF_UNSPEC),
			windows.GAA_FLAG_INCLUDE_PREFIX|windows.GAA_FLAG_SKIP_ANYCAST|windows.GAA_FLAG_SKIP_MULTICAST,
			0,
			first,
			&size,
		)
		if err != nil {
			if errors.Is(err, syscall.ERROR_BUFFER_OVERFLOW) && size <= 1<<20 {
				continue
			}
			return nil, fmt.Errorf("windows: reading the network adapters: %w", err)
		}
		return adaptersFrom(first), nil
	}
}

func adaptersFrom(first *windows.IpAdapterAddresses) []adapterInfo {
	flagUp := uint32(0x1)
	flagLoopback := uint32(0x2)
	var out []adapterInfo
	for adapter := first; adapter != nil; adapter = adapter.Next {
		info := adapterInfo{
			IfIndex:      adapter.IfIndex,
			IfType:       adapter.IfType,
			Luid:         adapter.Luid,
			FriendlyName: windows.UTF16PtrToString(adapter.FriendlyName),
			Up:           adapter.Flags&flagUp != 0,
			Loopback:     adapter.Flags&flagLoopback != 0 || adapter.IfType == ifTypeSoftwareLoopback,
			Metric:       adapter.Ipv4Metric,
		}
		if adapter.Ipv4Metric == 0 && adapter.Ipv6Metric != 0 {
			info.Metric = adapter.Ipv6Metric
		}
		for unicast := adapter.FirstUnicastAddress; unicast != nil; unicast = unicast.Next {
			address, ok := sockaddrToPrefix(&unicast.Address, unicast.OnLinkPrefixLength)
			if ok {
				info.Addresses = append(info.Addresses, address)
			}
		}
		for prefix := adapter.FirstPrefix; prefix != nil; prefix = prefix.Next {
			if address, ok := writeablePrefix(prefix); ok {
				info.Prefixes = append(info.Prefixes, address)
			}
		}
		info.Operational = adapter.OperStatus == windows.IfOperStatusUp
		for server := adapter.FirstDnsServerAddress; server != nil; server = server.Next {
			if address, ok := socketAddressToAddr(&server.Address); ok {
				info.Resolvers = append(info.Resolvers, address)
			}
		}
		out = append(out, info)
	}
	return out
}

func onLinkPrefixes(adapters []adapterInfo) []OnLinkPrefix {
	var out []OnLinkPrefix
	seen := make(map[string]struct{})
	for _, adapter := range adapters {
		// The loopback pseudo-interface is not a LAN. It is identified by its
		// adapter type, because Windows does not set the loopback flag on it.
		if !adapter.Up || adapter.Loopback {
			continue
		}
		for _, prefix := range adapter.Addresses {
			if !isLanPrefix(prefix) {
				continue
			}
			key := prefix.String() + "|" + adapter.FriendlyName
			if _, duplicate := seen[key]; duplicate {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, OnLinkPrefix{Prefix: prefix.Masked(), Interface: adapter.FriendlyName, Metric: int(adapter.Metric)})
		}
	}
	return out
}

// adapterByFriendlyName finds an adapter by the name the planner carries.
func adapterByFriendlyName(name string) (adapterInfo, error) {
	adapters, err := readAdapters()
	if err != nil {
		return adapterInfo{}, err
	}
	for _, adapter := range adapters {
		if adapter.FriendlyName == name {
			return adapter, nil
		}
	}
	return adapterInfo{}, fmt.Errorf("windows: no network adapter is named %q: %w", name, ErrNoInterface)
}

func readRouteTable(names map[uint32]string) (Table, error) {
	var table *windows.MibIpForwardTable2
	if err := windows.GetIpForwardTable2(uint16(windows.AF_UNSPEC), &table); err != nil {
		return Table{}, fmt.Errorf("windows: reading the routing table: %w", err)
	}
	if table == nil {
		return Table{}, errors.New("windows: the routing table is unavailable")
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))

	out := Table{}
	for _, row := range table.Rows() {
		entry, ok := entryFromRow(row, names)
		if !ok {
			continue
		}
		out.Existing = append(out.Existing, entry)
		if entry.Destination.Bits() == 0 {
			out.Defaults = append(out.Defaults, entry)
		}
	}
	return out, nil
}

func entryFromRow(row windows.MibIpForwardRow2, names map[uint32]string) (Entry, bool) {
	destination, ok := prefixFromSockaddr(&row.DestinationPrefix)
	if !ok {
		return Entry{}, false
	}
	entry := Entry{
		Destination: destination,
		Metric:      int(row.Metric),
		Interface:   names[row.InterfaceIndex],
	}
	if nextHop, ok := sockaddrToAddr(&row.NextHop); ok {
		entry.Gateway = nextHop
	}
	return entry, true
}

/* ───────────── Address conversion ───────────── */

func sockaddrToAddr(sockaddr *windows.RawSockaddrInet) (netip.Addr, bool) {
	switch sockaddr.Family {
	case windows.AF_INET:
		raw := (*windows.RawSockaddrInet4)(unsafe.Pointer(sockaddr))
		return netip.AddrFrom4(raw.Addr), true
	case windows.AF_INET6:
		raw := (*windows.RawSockaddrInet6)(unsafe.Pointer(sockaddr))
		address := netip.AddrFrom16(raw.Addr)
		// Windows reports an IPv4-mapped address for some v6 entries; normalise
		// it so a comparison against a v4 prefix behaves as expected.
		if address.Is4In6() {
			return address.Unmap(), true
		}
		return address, true
	default:
		return netip.Addr{}, false
	}
}

func sockaddrToPrefix(sockaddr *windows.SocketAddress, bits uint8) (netip.Prefix, bool) {
	address, ok := socketAddressToAddr(sockaddr)
	if !ok {
		return netip.Prefix{}, false
	}
	prefix, err := address.Prefix(int(bits))
	if err != nil {
		return netip.Prefix{}, false
	}
	return prefix, true
}

// socketAddressToAddr converts the adapter API's socket address wrapper. It
// carries its own family and length, so the shift from sockaddr to address is
// done by the package rather than by a union read.
func socketAddressToAddr(sockaddr *windows.SocketAddress) (netip.Addr, bool) {
	if sockaddr == nil || sockaddr.Sockaddr == nil {
		return netip.Addr{}, false
	}
	ip := sockaddr.IP()
	if len(ip) == 0 {
		return netip.Addr{}, false
	}
	address, ok := netip.AddrFromSlice(ip)
	if !ok {
		return netip.Addr{}, false
	}
	if address.Is4In6() {
		return address.Unmap(), true
	}
	return address, true
}

func prefixFromSockaddr(prefix *windows.IpAddressPrefix) (netip.Prefix, bool) {
	address, ok := sockaddrToAddr(&prefix.Prefix)
	if !ok {
		return netip.Prefix{}, false
	}
	out, err := address.Prefix(int(prefix.PrefixLength))
	if err != nil {
		return netip.Prefix{}, false
	}
	return out, true
}

func writeablePrefix(prefix *windows.IpAdapterPrefix) (netip.Prefix, bool) {
	address, ok := socketAddressToAddr(&prefix.Address)
	if !ok {
		return netip.Prefix{}, false
	}
	out, err := address.Prefix(int(prefix.PrefixLength))
	if err != nil {
		return netip.Prefix{}, false
	}
	return out, true
}

func writePrefix(destination *windows.IpAddressPrefix, prefix netip.Prefix) error {
	address := prefix.Addr()
	switch {
	case address.Is4():
		destination.Prefix.Family = windows.AF_INET
		raw := (*windows.RawSockaddrInet4)(unsafe.Pointer(&destination.Prefix))
		raw.Addr = address.As4()
	case address.Is6():
		destination.Prefix.Family = windows.AF_INET6
		raw := (*windows.RawSockaddrInet6)(unsafe.Pointer(&destination.Prefix))
		raw.Addr = address.As16()
	default:
		return fmt.Errorf("windows: %s is not an address", address)
	}
	destination.PrefixLength = uint8(prefix.Bits())
	return nil
}

func writeSockaddr(sockaddr *windows.RawSockaddrInet, address netip.Addr) error {
	switch {
	case address.Is4():
		sockaddr.Family = windows.AF_INET
		raw := (*windows.RawSockaddrInet4)(unsafe.Pointer(sockaddr))
		raw.Addr = address.As4()
	case address.Is6():
		sockaddr.Family = windows.AF_INET6
		raw := (*windows.RawSockaddrInet6)(unsafe.Pointer(sockaddr))
		raw.Addr = address.As16()
	default:
		return fmt.Errorf("windows: %s is not an address", address)
	}
	return nil
}

// SystemResolvers lists the DNS servers configured on the machine's
// operational adapters, other than the tunnel's own.
func SystemResolvers(tunnel string) ([]netip.Addr, error) {
	adapters, err := readAdapters()
	if err != nil {
		return nil, err
	}
	var out []netip.Addr
	for _, adapter := range adapters {
		if !adapter.Operational || adapter.Loopback || adapter.FriendlyName == tunnel {
			continue
		}
		out = append(out, adapter.Resolvers...)
	}
	return usableResolvers(out), nil
}
