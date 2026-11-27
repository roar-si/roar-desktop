//go:build darwin

package routes

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/net/route"
	"golang.org/x/sys/unix"
)

// darwinSystem is the macOS routing table, read through the routing
// information base and written through an AF_ROUTE socket.
type darwinSystem struct{}

// NewSystem builds the platform routing table.
func NewSystem() System { return &darwinSystem{} }

// routeReplyTimeout bounds a write's wait for the kernel's acknowledgement.
// The routing socket is a broadcast channel, so the reply can arrive behind
// unrelated events; the timeout covers that, not a slow kernel.
const routeReplyTimeout = 2 * time.Second

// routeSeq numbers the messages this process sends. The AF_ROUTE socket is
// shared by every process in the system and delivers their broadcasts too, so a
// reply is only ours when type, sequence, and pid all match. A constant sequence
// would let two write rounds in this process adopt each other's replies.
var routeSeq atomic.Int32

// nextSeq reserves a sequence number for one message.
func nextSeq() int { return int(routeSeq.Add(1)) }

// rtfProto tags the scoped companions this daemon installs, so they can be told
// apart from a scoped route the operating system or another product put there.
// Nothing else in this package writes it.
const rtfProto = unix.RTF_PROTO2

// Read reports the current routes and the interfaces' on-link prefixes.
func (*darwinSystem) Read(ctx context.Context) (Table, error) {
	if err := ctx.Err(); err != nil {
		return Table{}, err
	}
	names, err := interfaceNames()
	if err != nil {
		return Table{}, err
	}
	table, err := readRouteTable(names)
	if err != nil {
		return Table{}, err
	}
	interfaces, err := readInterfaces(ctx)
	if err != nil {
		return Table{}, err
	}
	table.OnLink = onLinkFromPrefixes(interfaces)
	return table, nil
}

// Add installs one route. A route that already exists is not an error: the
// planner can legitimately add a prefix the machine has in a form it could not
// see, and a duplicate that carries the same destination and interface is
// harmless.
func (s *darwinSystem) Add(ctx context.Context, entry Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	message, err := s.message(unix.RTM_ADD, entry, false)
	if err != nil {
		return err
	}
	if err := roundtrip(ctx, message); err != nil && !errors.Is(err, unix.EEXIST) {
		return fmt.Errorf("darwin: adding the route %s: %w", entry, err)
	}
	if ipv6, ok := tunnelSplitFamily(entry.Destination); ok {
		if err := s.scopeMachineDefaults(ctx, ipv6, entry.Interface); err != nil {
			return fmt.Errorf("darwin: keeping the machine's own default path beside %s: %w", entry.Destination, err)
		}
	}
	return nil
}

// Delete removes one route. Removing a route that is already gone is not an
// error, so a restore after a crash that already cleared the table succeeds.
func (s *darwinSystem) Delete(ctx context.Context, entry Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	// The scoped default companions go with the splits — before the split's
	// own interface is resolved, because after a crash that interface is gone
	// while the companions, which live on the physical interface, are not.
	if ipv6, ok := tunnelSplitFamily(entry.Destination); ok {
		if err := s.dropScopedDefaults(ctx, ipv6); err != nil {
			return err
		}
	}
	message, err := s.message(unix.RTM_DELETE, entry, false)
	if err != nil {
		// macOS removes an interface's routes with the interface: a route
		// whose interface is gone is already deleted.
		if errors.Is(err, ErrNoInterface) {
			return nil
		}
		return err
	}
	if err := roundtrip(ctx, message); err != nil {
		if errors.Is(err, unix.ESRCH) || errors.Is(err, unix.ENOENT) {
			return nil
		}
		return fmt.Errorf("darwin: deleting the route %s: %w", entry, err)
	}
	return nil
}

// Apply takes a prefix over.
//
// macOS refuses a second unscoped route for a prefix that is already there, so
// the machine's own route is changed in place and can be handed back exactly as
// it was. That would also take the prefix away from the daemon's own upstream
// socket, which reaches the LAN by binding to the physical interface and then
// resolving a scoped lookup. A bound socket never sees the unscoped table's
// change: its lookup carries the interface as the route scope, and macOS keeps
// scoped entries in their own part of the radix tree (the scope is part of the
// netmask key, and only trailing zeroes are trimmed from a mask).
//
// The takeover therefore has two halves: a scoped copy of the machine's own
// on-link route on its own interface, which is what the daemon's bound sockets
// resolve, and the unscoped change, which is what every other socket follows.
// The copy goes in first and is removed again if the change fails, so the prefix
// is never left pointing at neither path.
func (s *darwinSystem) Apply(ctx context.Context, change Change) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	restore, err := s.keepScoped(ctx, change.Before)
	if err != nil {
		return fmt.Errorf("darwin: keeping the machine's own path for %s: %w", change.After.Destination, err)
	}
	if err := s.change(ctx, change.After, "taking over "+change.After.Destination.String()); err != nil {
		if restore != nil {
			if undoErr := restore(); undoErr != nil {
				return fmt.Errorf("%w (and the scoped companion could not be removed: %w)", err, undoErr)
			}
		}
		return err
	}
	return nil
}

// Revert puts the machine's own route back, in place, and drops the scoped
// companion that kept the daemon's own upstream socket on the physical path.
func (s *darwinSystem) Revert(ctx context.Context, change Change) error {
	if !change.Before.Destination.IsValid() {
		// Nothing was taken over; the prefix was a plain add, which Restore
		// removes through Delete instead.
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := s.change(ctx, change.Before, "restoring "+change.Before.Destination.String()); err != nil {
		return err
	}
	return s.dropScoped(ctx, change.Before)
}

// keepScoped installs the scoped companion of an on-link machine route and
// returns a function that removes it again, or nil when no companion was
// installed.
//
// Only an on-link route through a named physical interface needs one. A route
// through a gateway is reached the same way whether it is scoped or not, because
// the gateway is itself a neighbour on the physical link, and a route that is
// already scoped or has no interface has no machine path to preserve.
func (s *darwinSystem) keepScoped(ctx context.Context, before Entry) (func() error, error) {
	if !before.Destination.IsValid() || !before.OnLink() || before.Interface == "" {
		return nil, nil
	}
	companion := before
	message, err := s.message(unix.RTM_ADD, companion, true)
	if err != nil {
		return nil, err
	}
	message.Flags |= rtfProto
	if err := roundtrip(ctx, message); err != nil {
		if !errors.Is(err, unix.EEXIST) {
			return nil, err
		}
		// The interface can already hold a scoped route for this prefix. Reusing
		// it is correct — it resolves the same physical interface, which is all a
		// bound lookup needs. A companion this daemon left behind is still ours
		// and is removed on the way back; one another product installed is not.
		index, _, indexErr := interfaceByName(before.Interface)
		if indexErr != nil {
			return nil, nil
		}
		ours, ownErr := s.ownsScoped(before.Destination.Masked(), index)
		if ownErr != nil || !ours {
			return nil, nil
		}
		return func() error { return s.deleteScoped(ctx, companion) }, nil
	}
	return func() error { return s.deleteScoped(ctx, companion) }, nil
}

// dropScoped removes the scoped companion of a prefix, if this daemon installed
// one. A companion that another product installed is left alone.
func (s *darwinSystem) dropScoped(ctx context.Context, before Entry) error {
	if !before.Destination.IsValid() || before.Interface == "" {
		return nil
	}
	index, _, err := interfaceByName(before.Interface)
	if err != nil {
		// The interface is gone, which is why the route is being restored.
		return nil
	}
	ours, err := s.ownsScoped(before.Destination.Masked(), index)
	if err != nil {
		return err
	}
	if !ours {
		return nil
	}
	return s.deleteScoped(ctx, before)
}

// ownsScoped reports whether the scoped entry for a prefix on an interface
// carries this daemon's tag.
func (s *darwinSystem) ownsScoped(prefix netip.Prefix, index int) (bool, error) {
	rib, err := route.FetchRIB(syscall.AF_UNSPEC, route.RIBTypeRoute, 0)
	if err != nil {
		return false, fmt.Errorf("darwin: reading the routing table: %w", err)
	}
	messages, err := route.ParseRIB(route.RIBTypeRoute, rib)
	if err != nil {
		return false, fmt.Errorf("darwin: parsing the routing table: %w", err)
	}
	for _, raw := range messages {
		message, ok := raw.(*route.RouteMessage)
		if !ok {
			continue
		}
		if message.Flags&rtfProto == 0 || message.Flags&unix.RTF_IFSCOPE == 0 || message.Index != index {
			continue
		}
		destination, ok := darwinDestination(message)
		if !ok || destination != prefix {
			continue
		}
		return true, nil
	}
	return false, nil
}

// deleteScoped removes the scoped entry for a prefix on its interface.
func (s *darwinSystem) deleteScoped(ctx context.Context, entry Entry) error {
	message, err := s.message(unix.RTM_DELETE, entry, true)
	if err != nil {
		return err
	}
	if err := roundtrip(ctx, message); err != nil {
		if errors.Is(err, unix.ESRCH) || errors.Is(err, unix.ENOENT) {
			return nil
		}
		return fmt.Errorf("darwin: removing the scoped companion of %s: %w", entry.Destination, err)
	}
	return nil
}

// tunnelSplitFamily reports whether a destination is one of the tunnel's /1
// splits, and its family.
func tunnelSplitFamily(prefix netip.Prefix) (ipv6 bool, ok bool) {
	for family, splits := range TunnelSplits {
		for _, split := range splits {
			if split == prefix {
				return family, true
			}
		}
	}
	return false, false
}

// scopeMachineDefaults installs a scoped companion of each machine default
// route of one family, tagged as this daemon's.
//
// The daemon's upstream sockets are bound to the physical interface with
// IP_BOUND_IF, which makes the kernel resolve them within that interface's
// scope. Where the machine has only an unscoped default — a single-interface
// Mac, a virtual machine — a scoped lookup that finds no scoped route falls
// back to the unscoped table, where the tunnel's /1 splits now beat the
// default, and the kernel refuses the connection because that route is not on
// the bound interface: every upstream dial fails with "network is
// unreachable". A scoped default on the physical interface is what the bound
// lookup resolves instead. A scoped default the machine already has is reused
// and left alone.
func (s *darwinSystem) scopeMachineDefaults(ctx context.Context, ipv6 bool, tunnel string) error {
	names, err := interfaceNames()
	if err != nil {
		return err
	}
	table, err := readRouteTable(names)
	if err != nil {
		return err
	}
	table.Tunnel = tunnel
	for _, machine := range table.Defaults {
		if machine.Destination.Addr().Is6() != ipv6 || machine.Interface == "" || !table.MachineRoute(machine) {
			continue
		}
		message, err := s.message(unix.RTM_ADD, machine, true)
		if err != nil {
			return err
		}
		message.Flags |= rtfProto
		if err := roundtrip(ctx, message); err != nil && !errors.Is(err, unix.EEXIST) {
			return fmt.Errorf("adding the scoped companion of %s on %s: %w", machine.Destination, machine.Interface, err)
		}
	}
	return nil
}

// dropScopedDefaults removes the scoped default companions of one family that
// carry this daemon's tag. A scoped default the operating system or another
// product installed carries no tag and is left alone.
func (s *darwinSystem) dropScopedDefaults(ctx context.Context, ipv6 bool) error {
	names, err := interfaceNames()
	if err != nil {
		return err
	}
	rib, err := route.FetchRIB(syscall.AF_UNSPEC, route.RIBTypeRoute, 0)
	if err != nil {
		return fmt.Errorf("darwin: reading the routing table: %w", err)
	}
	messages, err := route.ParseRIB(route.RIBTypeRoute, rib)
	if err != nil {
		return fmt.Errorf("darwin: parsing the routing table: %w", err)
	}
	for _, raw := range messages {
		message, ok := raw.(*route.RouteMessage)
		if !ok || message.Flags&rtfProto == 0 || message.Flags&unix.RTF_IFSCOPE == 0 {
			continue
		}
		destination, ok := darwinDestination(message)
		if !ok || destination.Bits() != 0 || destination.Addr().Is6() != ipv6 {
			continue
		}
		companion := Entry{Destination: destination, Interface: names[message.Index]}
		if companion.Interface == "" {
			continue
		}
		if len(message.Addrs) > unix.RTAX_GATEWAY && message.Addrs[unix.RTAX_GATEWAY] != nil {
			if gateway, ok := darwinGateway(message.Addrs[unix.RTAX_GATEWAY]); ok {
				companion.Gateway = gateway
			}
		}
		if err := s.deleteScoped(ctx, companion); err != nil {
			return err
		}
	}
	return nil
}

// change rewrites the route for a destination in place.
func (s *darwinSystem) change(ctx context.Context, entry Entry, what string) error {
	message, err := s.message(unix.RTM_CHANGE, entry, false)
	if err != nil {
		return err
	}
	if err := roundtrip(ctx, message); err != nil {
		return fmt.Errorf("darwin: %s: %w", what, err)
	}
	return nil
}

// message builds a routing message for an entry. The destination and netmask are
// always present; the gateway is an address for a route through a gateway and a
// link address (the interface) for a route the machine reaches directly.
//
// A scoped message names the interface as the route's scope. The kernel reads
// rtm_index as a scope only when RTF_IFSCOPE is set, and only accepts a scope on
// an AF_INET or AF_INET6 destination, so the scope is applied last and replaces
// the plain interface index.
func (s *darwinSystem) message(action int, entry Entry, scoped bool) (*route.RouteMessage, error) {
	if !entry.Destination.IsValid() {
		return nil, errors.New("darwin: the route has no destination")
	}
	address := entry.Destination.Addr().Unmap()
	prefix := netip.PrefixFrom(address, entry.Destination.Bits())
	if !prefix.IsValid() {
		return nil, fmt.Errorf("darwin: %s is not a valid route destination", entry.Destination)
	}
	message := &route.RouteMessage{
		Version: unix.RTM_VERSION,
		Type:    action,
		Flags:   unix.RTF_UP | unix.RTF_STATIC,
		ID:      uintptr(os.Getpid()),
		Seq:     nextSeq(),
		Addrs:   make([]route.Addr, unix.RTAX_NETMASK+1),
	}
	destination, err := routeAddress(address)
	if err != nil {
		return nil, err
	}
	message.Addrs[unix.RTAX_DST] = destination
	if prefix.Bits() < address.BitLen() {
		mask, err := routeNetmask(prefix)
		if err != nil {
			return nil, err
		}
		message.Addrs[unix.RTAX_NETMASK] = mask
	} else {
		// A host route: an all-ones mask is implicit in RTF_HOST.
		message.Flags |= unix.RTF_HOST
	}
	index, name, err := interfaceByName(entry.Interface)
	if err != nil {
		return nil, err
	}
	message.Index = index
	if entry.OnLink() {
		message.Addrs[unix.RTAX_GATEWAY] = &route.LinkAddr{Index: index, Name: name}
	} else {
		gateway, err := routeAddress(entry.Gateway.Unmap())
		if err != nil {
			return nil, err
		}
		message.Flags |= unix.RTF_GATEWAY
		message.Addrs[unix.RTAX_GATEWAY] = gateway
	}
	if scoped {
		message.Flags |= unix.RTF_IFSCOPE
		message.Index = index
	}
	return message, nil
}

// roundtrip writes a routing message and waits for its own reply. The AF_ROUTE
// socket is a broadcast channel, so unrelated interface and route events can
// arrive between the write and the reply; the reply is identified by type,
// sequence, and pid.
func roundtrip(ctx context.Context, message *route.RouteMessage) error {
	fd, err := unix.Socket(unix.AF_ROUTE, unix.SOCK_RAW, unix.AF_UNSPEC)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	timeout := unix.Timeval{Sec: int64(routeReplyTimeout / time.Second)}
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &timeout); err != nil {
		return err
	}
	// The kernel drops replies from a full socket queue under concurrent route
	// programming, which one write would otherwise see as a timeout.
	if err := unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, 1<<20); err != nil {
		return err
	}
	encoded, err := message.Marshal()
	if err != nil {
		return err
	}
	if _, err := unix.Write(fd, encoded); err != nil {
		return err
	}
	deadline := time.Now().Add(routeReplyTimeout)
	buffer := make([]byte, 4096)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if time.Now().After(deadline) {
			return errors.New("the kernel did not acknowledge the route change")
		}
		n, err := unix.Read(fd, buffer)
		if err != nil {
			if errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EWOULDBLOCK) {
				continue
			}
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			return err
		}
		replies, err := route.ParseRIB(route.RIBTypeRoute, buffer[:n])
		if err != nil {
			continue
		}
		for _, reply := range replies {
			answer, ok := reply.(*route.RouteMessage)
			if !ok {
				continue
			}
			if answer.Type != message.Type || answer.Seq != message.Seq || answer.ID != message.ID {
				continue
			}
			if answer.Err != nil {
				return answer.Err
			}
			return nil
		}
	}
}

/* ───────────── Reading the table ───────────── */

// interfaceNames maps an interface index to its name, so a route can carry the
// same interface identifier the planner uses everywhere else.
func interfaceNames() (map[int]string, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, fmt.Errorf("darwin: reading the network interfaces: %w", err)
	}
	names := make(map[int]string, len(interfaces))
	for _, iface := range interfaces {
		names[iface.Index] = iface.Name
	}
	return names, nil
}

func interfaceByName(name string) (int, string, error) {
	if name == "" {
		return 0, "", errors.New("darwin: the route has no interface")
	}
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return 0, "", fmt.Errorf("darwin: no network interface is named %q: %w: %w", name, ErrNoInterface, err)
	}
	return iface.Index, iface.Name, nil
}

func readRouteTable(names map[int]string) (Table, error) {
	rib, err := route.FetchRIB(syscall.AF_UNSPEC, route.RIBTypeRoute, 0)
	if err != nil {
		return Table{}, fmt.Errorf("darwin: reading the routing table: %w", err)
	}
	messages, err := route.ParseRIB(route.RIBTypeRoute, rib)
	if err != nil {
		return Table{}, fmt.Errorf("darwin: parsing the routing table: %w", err)
	}
	table := Table{}
	for _, raw := range messages {
		message, ok := raw.(*route.RouteMessage)
		if !ok {
			continue
		}
		entry, ok := entryFromDarwinMessage(message, names)
		if !ok {
			continue
		}
		table.Existing = append(table.Existing, entry)
		if entry.Destination.Bits() == 0 {
			table.Defaults = append(table.Defaults, entry)
		}
	}
	return table, nil
}

// entryFromDarwinMessage converts one routing message to an Entry.
//
// A cloning route is kept: macOS marks the machine's own connected subnet routes
// RTF_CLONING, and those are exactly the LAN prefixes a takeover has to find.
// What is skipped is a route that is not a usable path — down, rejecting, or
// blackholing — and any scoped route, because a scoped entry belongs to one
// interface's own lookups rather than to the machine's shared table that the
// planner works on.
func entryFromDarwinMessage(message *route.RouteMessage, names map[int]string) (Entry, bool) {
	if message.Flags&unix.RTF_UP == 0 {
		return Entry{}, false
	}
	if message.Flags&(unix.RTF_REJECT|unix.RTF_BLACKHOLE|unix.RTF_IFSCOPE) != 0 {
		return Entry{}, false
	}
	destination, ok := darwinDestination(message)
	if !ok {
		return Entry{}, false
	}
	entry := Entry{Destination: destination, Interface: names[message.Index]}
	if len(message.Addrs) > unix.RTAX_GATEWAY && message.Addrs[unix.RTAX_GATEWAY] != nil {
		if gateway, ok := darwinGateway(message.Addrs[unix.RTAX_GATEWAY]); ok {
			entry.Gateway = gateway
		}
	}
	return entry, true
}

// darwinDestination builds the prefix from the message's destination and
// netmask. BSD reports the netmask as a full mask, not a prefix length, so the
// length is counted from its set bits. A host route carries no mask because
// RTF_HOST says it is one address; a route with no mask at all is a default
// route, which is what an empty mask means in BSD's wire format. A mask that is
// present but not contiguous is not a prefix, and the route is skipped rather
// than guessed at.
func darwinDestination(message *route.RouteMessage) (netip.Prefix, bool) {
	address, ok := darwinAddress(message.Addrs[unix.RTAX_DST])
	if !ok {
		return netip.Prefix{}, false
	}
	bits := 0
	if message.Flags&unix.RTF_HOST != 0 {
		bits = address.BitLen()
	} else if len(message.Addrs) > unix.RTAX_NETMASK && message.Addrs[unix.RTAX_NETMASK] != nil {
		mask, ok := darwinMask(message.Addrs[unix.RTAX_NETMASK])
		if !ok {
			return netip.Prefix{}, false
		}
		bits = mask
	}
	if bits > address.BitLen() {
		return netip.Prefix{}, false
	}
	prefix, err := address.Prefix(bits)
	if err != nil {
		return netip.Prefix{}, false
	}
	return prefix.Masked(), true
}

func darwinAddress(add route.Addr) (netip.Addr, bool) {
	switch address := add.(type) {
	case *route.Inet4Addr:
		return netip.AddrFrom4(address.IP), true
	case *route.Inet6Addr:
		out := netip.AddrFrom16(address.IP)
		if out.Is4In6() {
			return out.Unmap(), true
		}
		return out, true
	default:
		return netip.Addr{}, false
	}
}

func darwinGateway(add route.Addr) (netip.Addr, bool) {
	switch gateway := add.(type) {
	case *route.LinkAddr:
		// A link address gateway means the destination is on-link through that
		// interface, which the Entry expresses by leaving Gateway invalid.
		return netip.Addr{}, false
	case *route.Inet4Addr:
		return netip.AddrFrom4(gateway.IP), true
	case *route.Inet6Addr:
		out := netip.AddrFrom16(gateway.IP)
		if out.Is4In6() {
			return out.Unmap(), true
		}
		return out, true
	default:
		return netip.Addr{}, false
	}
}

// darwinMask counts the prefix length from a BSD netmask. A mask with a hole in
// it is not a prefix at all, and is reported as unusable rather than widened.
func darwinMask(add route.Addr) (int, bool) {
	var bytes []byte
	switch mask := add.(type) {
	case *route.Inet4Addr:
		bytes = mask.IP[:]
	case *route.Inet6Addr:
		bytes = mask.IP[:]
	case *route.DefaultAddr:
		bytes = mask.Raw
	default:
		return 0, false
	}
	if len(bytes) == 0 {
		return 0, false
	}
	count := 0
	seenZero := false
	for _, octet := range bytes {
		for bit := 7; bit >= 0; bit-- {
			if octet&(1<<uint(bit)) != 0 {
				if seenZero {
					return 0, false
				}
				count++
				continue
			}
			seenZero = true
		}
	}
	return count, true
}

/* ───────────── Address conversion ───────────── */

// routeAddress converts an address to the routing message's address form.
func routeAddress(address netip.Addr) (route.Addr, error) {
	switch {
	case address.Is4():
		return &route.Inet4Addr{IP: address.As4()}, nil
	case address.Is6():
		return &route.Inet6Addr{IP: address.As16()}, nil
	default:
		return nil, fmt.Errorf("darwin: %s is not an address", address)
	}
}

// routeNetmask converts a prefix to the routing message's netmask form. BSD
// takes a full mask, not a prefix length.
func routeNetmask(prefix netip.Prefix) (route.Addr, error) {
	prefix = prefix.Masked()
	if !prefix.IsValid() {
		return nil, fmt.Errorf("darwin: %s is not a valid prefix", prefix)
	}
	bits := prefix.Bits()
	length := prefix.Addr().BitLen() / 8
	raw := make([]byte, length)
	for i := 0; i < length; i++ {
		switch {
		case bits >= (i+1)*8:
			raw[i] = 0xff
		case bits <= i*8:
			raw[i] = 0
		default:
			raw[i] = byte(0xff << uint(8-(bits-i*8)))
		}
	}
	if prefix.Addr().Is4() {
		var mask [4]byte
		copy(mask[:], raw)
		return &route.Inet4Addr{IP: mask}, nil
	}
	var mask [16]byte
	copy(mask[:], raw)
	return &route.Inet6Addr{IP: mask}, nil
}
