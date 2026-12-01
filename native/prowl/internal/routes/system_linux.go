//go:build linux

package routes

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// The Linux implementation splits the route set across two tables, for the
// reason documented in docs/routing-linux.md: a policy table takes precedence
// over main, so putting the /1 splits there would shadow the machine's own
// connected routes for unmarked traffic.
//
//   - Add and Delete write to main, where the splits and the reserved-range
//     exceptions belong. The machine's default route is never touched.
//   - Apply and Revert write to a private table selected by one inverted-mark
//     rule per address family. The rule matches traffic that does not carry
//     BypassMark, which is every packet except the daemon's own upstream
//     sockets; a lookup that misses in that table falls through to main, so an
//     empty table fails open.

const (
	// BypassMark is the socket mark the daemon sets on its own upstream
	// sockets. The interception rule is inverted on it, so marked traffic
	// skips the private table entirely. The table and the mark share a
	// number, the way wg-quick pairs its table with its mark, so a diagnostic
	// that shows one identifies the other.
	BypassMark = 0x726f

	// InterceptTable is the private policy table that holds LAN takeovers. It
	// is deliberately in the "local use" range above RT_TABLE_LOCAL so it can
	// never collide with main, local or a VPN's own table.
	InterceptTable = 0x726f

	// interceptPriority sits below the kernel's main rule (32766) and above
	// local (0): every rule the machine already has keeps its precedence, and
	// a prefix the private table does not hold falls through to main.
	interceptPriority = 32764

	// routeProtocol tags every route the daemon installs. Values at or above
	// RTPROT_STATIC are passed through uninterpreted, so this tag survives a
	// round trip and lets a delete match only the daemon's own routes.
	routeProtocol = unix.RTPROT_STATIC

	// netlinkTimeout bounds one request/reply exchange with the kernel.
	netlinkTimeout = 2 * time.Second

	// maxPurge bounds the removals in one takeover. A prefix can legitimately
	// have several routes in the private table after a crash; more than this
	// means the table is not behaving as understood and the purge stops.
	maxPurge = 8

	// rtmCloned is RTM_F_CLONED from the uapi header. Cloned entries are
	// per-route cache copies, not installed routes, and including them would
	// add bogus host routes to the machine's table.
	rtmCloned = 0x100
)

// familyIndex maps an address family to the slot in linuxSystem.installed.
func familyIndex(ipv6 bool) int {
	if ipv6 {
		return 1
	}
	return 0
}

func familyName(ipv6 bool) string {
	if ipv6 {
		return "IPv6"
	}
	return "IPv4"
}

// linuxSystem is the Linux routing table.
type linuxSystem struct {
	mu sync.Mutex
	// installed counts the routes this system currently holds in the private
	// table, per address family. The interception rule is installed with the
	// first route and removed with the last, so captureLan=false never adds a
	// rule and the machine's policy routing stays untouched.
	installed [2]int
}

// NewSystem builds the platform routing table.
func NewSystem() System { return &linuxSystem{} }

/* ───────────── Reading the table ───────────── */

// Read reports the machine's routes, defaults and directly connected prefixes.
func (s *linuxSystem) Read(ctx context.Context) (Table, error) {
	return readTable(ctx)
}

func readTable(ctx context.Context) (Table, error) {
	if err := ctx.Err(); err != nil {
		return Table{}, err
	}
	interfaces, err := readInterfaces(ctx)
	if err != nil {
		return Table{}, err
	}
	names, err := interfaceNames()
	if err != nil {
		return Table{}, err
	}
	rib, err := syscall.NetlinkRIB(syscall.RTM_GETROUTE, syscall.AF_UNSPEC)
	if err != nil {
		return Table{}, fmt.Errorf("linux: reading the routing table: %w", err)
	}
	messages, err := syscall.ParseNetlinkMessage(rib)
	if err != nil {
		return Table{}, fmt.Errorf("linux: decoding the routing table: %w", err)
	}
	table := Table{OnLink: onLinkFromPrefixes(interfaces)}
	for index := range messages {
		message := &messages[index]
		if message.Header.Type != syscall.RTM_NEWROUTE {
			continue
		}
		entry, tableID, ok := entryFromRouteMessage(message, names)
		if !ok {
			continue
		}
		switch tableID {
		case syscall.RT_TABLE_MAIN, syscall.RT_TABLE_LOCAL:
			// The local table covers loopback and the machine's own addresses.
			// The planner's "already handled directly" test needs to see them,
			// and no route there is ever installed by the daemon.
			table.Existing = append(table.Existing, entry)
			if tableID == syscall.RT_TABLE_MAIN && entry.Destination.Bits() == 0 {
				table.Defaults = append(table.Defaults, entry)
			}
		case InterceptTable:
			table.Detour = append(table.Detour, entry)
		}
	}
	return table, nil
}

// entryFromRouteMessage decodes one dumped route. It reports the table it
// belongs to so the caller can partition the single dump.
func entryFromRouteMessage(message *syscall.NetlinkMessage, names map[int]string) (Entry, int, bool) {
	data := message.Data
	if len(data) < syscall.SizeofRtMsg {
		return Entry{}, 0, false
	}
	family := data[0]
	dstLen := int(data[1])
	tableID := int(data[4])
	routeType := data[7]
	if binary.NativeEndian.Uint32(data[8:12])&rtmCloned != 0 {
		return Entry{}, 0, false
	}
	switch routeType {
	case syscall.RTN_UNICAST, syscall.RTN_LOCAL, syscall.RTN_BROADCAST, syscall.RTN_ANYCAST, syscall.RTN_MULTICAST:
	default:
		return Entry{}, 0, false
	}
	attributes, err := syscall.ParseNetlinkRouteAttr(message)
	if err != nil {
		return Entry{}, 0, false
	}
	var destination netip.Addr
	var gateway netip.Addr
	index := 0
	metric := 0
	for _, attribute := range attributes {
		switch attribute.Attr.Type {
		case syscall.RTA_DST:
			address, ok := addressOf(family, attribute.Value)
			if !ok {
				return Entry{}, 0, false
			}
			destination = address
		case syscall.RTA_GATEWAY:
			address, ok := addressOf(family, attribute.Value)
			if !ok {
				return Entry{}, 0, false
			}
			gateway = address
		case syscall.RTA_OIF:
			if len(attribute.Value) < 4 {
				return Entry{}, 0, false
			}
			index = int(binary.NativeEndian.Uint32(attribute.Value[0:4]))
		case syscall.RTA_PRIORITY:
			if len(attribute.Value) < 4 {
				return Entry{}, 0, false
			}
			metric = int(binary.NativeEndian.Uint32(attribute.Value[0:4]))
		case syscall.RTA_TABLE:
			if len(attribute.Value) < 4 {
				return Entry{}, 0, false
			}
			tableID = int(binary.NativeEndian.Uint32(attribute.Value[0:4]))
		case unix.RTA_VIA:
			// A route through an address other than the destination family's
			// own (MPLS, IPv4 through IPv6) is not representable as an Entry.
			return Entry{}, 0, false
		case syscall.RTA_MULTIPATH, syscall.RTA_IIF:
			// Multipath routes have several next hops and input routes are
			// not part of the forward path; neither is representable here.
			return Entry{}, 0, false
		}
	}
	if !destination.IsValid() {
		// No RTA_DST is how the kernel reports the default route.
		if dstLen != 0 {
			return Entry{}, 0, false
		}
		switch family {
		case syscall.AF_INET:
			destination = netip.IPv4Unspecified()
		case syscall.AF_INET6:
			destination = netip.IPv6Unspecified()
		default:
			return Entry{}, 0, false
		}
	}
	prefix, err := destination.Prefix(dstLen)
	if err != nil {
		return Entry{}, 0, false
	}
	entry := Entry{
		Destination: prefix,
		Gateway:     gateway,
		Interface:   names[index],
		Metric:      metric,
	}
	return entry, tableID, true
}

// interfaceNames maps interface indexes to names. Routes name their interface
// by index, and the planner compares by name.
func interfaceNames() (map[int]string, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, fmt.Errorf("linux: listing the network interfaces: %w", err)
	}
	names := make(map[int]string, len(interfaces))
	for _, iface := range interfaces {
		names[iface.Index] = iface.Name
	}
	return names, nil
}

/* ───────────── Main-table routes ───────────── */

// Add installs one route in main.
func (s *linuxSystem) Add(ctx context.Context, entry Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.install(ctx, entry, syscall.RT_TABLE_MAIN)
}

// Delete removes one route from main. A route that is already gone is not an
// error, because a restore can run after a crash cleared it.
func (s *linuxSystem) Delete(ctx context.Context, entry Entry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.remove(entry, syscall.RT_TABLE_MAIN)
}

/* ───────────── Intercept-table takeovers ───────────── */

// Apply takes a prefix over in the private table. The machine's own route in
// main is never touched, which is what keeps the daemon's interface-bound
// upstream socket able to reach the LAN while captured clients go to the
// tunnel.
func (s *linuxSystem) Apply(ctx context.Context, change Change) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	entry := change.After
	if !entry.Destination.IsValid() {
		return fmt.Errorf("linux: the takeover has no destination")
	}
	ipv6 := entry.Destination.Addr().Is6()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.hold(ipv6); err != nil {
		return err
	}
	if err := s.purge(ctx, entry.Destination); err != nil {
		return s.abandon(ipv6, err)
	}
	if err := s.install(ctx, entry, InterceptTable); err != nil {
		return s.abandon(ipv6, err)
	}
	return nil
}

// Revert gives a prefix back by removing the daemon's route from the private
// table and releasing the rule when the last route of that family leaves.
func (s *linuxSystem) Revert(ctx context.Context, change Change) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	entry := change.After
	if !entry.Destination.IsValid() {
		return fmt.Errorf("linux: the takeover has no destination")
	}
	ipv6 := entry.Destination.Addr().Is6()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.remove(entry, InterceptTable); err != nil {
		return err
	}
	return s.release(ipv6)
}

// abandon releases the hold taken for a takeover that could not be installed.
// The release failure is joined rather than dropped, because a rule that could
// not be withdrawn is visible state the caller has to know about.
func (s *linuxSystem) abandon(ipv6 bool, cause error) error {
	if err := s.release(ipv6); err != nil {
		return fmt.Errorf("%w (and the interception rule could not be withdrawn: %w)", cause, err)
	}
	return cause
}

// hold accounts for one route in the private table, installing the
// interception rule when it is the first of its family.
func (s *linuxSystem) hold(ipv6 bool) error {
	slot := familyIndex(ipv6)
	if s.installed[slot] == 0 {
		if err := exchange(ruleMessage(syscall.RTM_NEWRULE, ipv6)); err != nil && !errors.Is(err, syscall.EEXIST) {
			return fmt.Errorf("linux: adding the interception rule for %s traffic: %w", familyName(ipv6), err)
		}
	}
	s.installed[slot]++
	return nil
}

// release accounts for one route leaving the private table, removing the rule
// with the last of its family.
func (s *linuxSystem) release(ipv6 bool) error {
	slot := familyIndex(ipv6)
	if s.installed[slot] == 0 {
		return nil
	}
	s.installed[slot]--
	if s.installed[slot] > 0 {
		return nil
	}
	if err := exchange(ruleMessage(syscall.RTM_DELRULE, ipv6)); err != nil {
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return fmt.Errorf("linux: removing the interception rule for %s traffic: %w", familyName(ipv6), err)
	}
	return nil
}

// CleanRules withdraws the interception rule for both families. It is what a
// recovery runs after removing the routes the rule selected: with an empty
// private table the rule is inert, and a leftover rule is exactly the cosmetic
// state `doctor --fix` exists to clear.
//
// It is safe to call unconditionally. The delete message carries the daemon's
// own mark, mask, table and priority, so it can only ever remove the rule this
// build installs; an absent rule is success.
func (s *linuxSystem) CleanRules(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var failures []error
	for _, ipv6 := range []bool{false, true} {
		if err := exchange(ruleMessage(syscall.RTM_DELRULE, ipv6)); err != nil {
			if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ESRCH) {
				continue
			}
			failures = append(failures, fmt.Errorf("linux: removing the interception rule for %s traffic: %w", familyName(ipv6), err))
		}
	}
	// A recovery process never held the routes, so its counters were already
	// zero; clearing them keeps the invariant true if this is called on a live
	// instance.
	s.installed = [2]int{}
	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	return nil
}

/* ───────────── Installing and removing ───────────── */

// install adds one route, treating an identical existing route as success and
// anything else at the same prefix and metric as a conflict. It never replaces
// a route in place: NLM_F_REPLACE only replaces at the same priority, and a
// blind replace could clobber a VPN's own /1 route.
func (s *linuxSystem) install(ctx context.Context, entry Entry, tableID int) error {
	request, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE|syscall.NLM_F_EXCL, entry, tableID, false)
	if err != nil {
		return err
	}
	if err := exchange(request); err != nil {
		if !errors.Is(err, syscall.EEXIST) {
			return fmt.Errorf("linux: installing %s: %w", entry, err)
		}
		existing, found, err := s.lookup(ctx, entry, tableID)
		if err != nil {
			return err
		}
		if !found {
			return fmt.Errorf("linux: the kernel reports an existing route for %s that the table does not show", entry)
		}
		if existing.Interface == entry.Interface && existing.Gateway == entry.Gateway {
			return nil
		}
		return fmt.Errorf("linux: %s is already routed through %q, so %s conflicts with it", entry.Destination, existing.Interface, entry)
	}
	return nil
}

// lookup finds the route the kernel already holds for an entry's prefix and
// metric, so install can tell an idempotent re-add from a conflict.
func (s *linuxSystem) lookup(ctx context.Context, entry Entry, tableID int) (Entry, bool, error) {
	table, err := readTable(ctx)
	if err != nil {
		return Entry{}, false, fmt.Errorf("linux: checking the existing route for %s: %w", entry, err)
	}
	entries := table.Existing
	if tableID == InterceptTable {
		entries = table.Detour
	}
	for _, existing := range entries {
		if existing.Destination.Masked() != entry.Destination.Masked() || existing.Metric != entry.Metric {
			continue
		}
		return existing, true, nil
	}
	return Entry{}, false, nil
}

// remove deletes one route. A route that is already gone is success.
func (s *linuxSystem) remove(entry Entry, tableID int) error {
	request, err := routeMessage(syscall.RTM_DELROUTE, 0, entry, tableID, true)
	if err != nil {
		return err
	}
	if err := exchange(request); err != nil {
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return nil
		}
		return fmt.Errorf("linux: removing %s: %w", entry, err)
	}
	return nil
}

// purge clears every route for a prefix from the private table, whatever its
// metric. The table belongs to the daemon, so anything found there for the
// prefix is a leftover from an earlier run, and leaving it would compete with
// the route about to be installed.
func (s *linuxSystem) purge(ctx context.Context, prefix netip.Prefix) error {
	for attempt := 0; attempt < maxPurge; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		request, err := purgeMessage(prefix)
		if err != nil {
			return err
		}
		err = exchange(request)
		if errors.Is(err, syscall.ESRCH) || errors.Is(err, syscall.ENOENT) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("linux: clearing the tunnel route for %s: %w", prefix, err)
		}
	}
	return fmt.Errorf("linux: the private table still holds a route for %s after %d removals", prefix, maxPurge)
}

/* ───────────── Message construction ───────────── */

// routeMessage builds one RTM_NEWROUTE or RTM_DELROUTE for an entry.
//
// wildcard relaxes the two fields the kernel may fill in itself, the route type
// and the scope, so a delete matches a route whatever the kernel resolved for
// it. The protocol tag is kept in both shapes, so a delete can only ever match
// a route the daemon installed.
func routeMessage(kind uint16, flags uint16, entry Entry, tableID int, wildcard bool) ([]byte, error) {
	prefix := entry.Destination
	if !prefix.IsValid() {
		return nil, fmt.Errorf("linux: the route has no destination")
	}
	family, addressBytes, err := familyOf(prefix.Addr())
	if err != nil {
		return nil, err
	}
	body := make([]byte, syscall.SizeofRtMsg)
	body[0] = family
	body[1] = uint8(prefix.Bits())
	// The id travels in RTA_TABLE because rtm_table is one byte wide.
	body[5] = routeProtocol
	if wildcard {
		body[6] = syscall.RT_SCOPE_NOWHERE
		body[7] = syscall.RTN_UNSPEC
	} else {
		body[6] = syscall.RT_SCOPE_UNIVERSE
		if entry.OnLink() {
			body[6] = syscall.RT_SCOPE_LINK
		}
		body[7] = syscall.RTN_UNICAST
	}
	body = attribute(body, syscall.RTA_TABLE, native32(uint32(tableID)))
	if prefix.Bits() > 0 {
		body = attribute(body, syscall.RTA_DST, addressBytes)
	}
	if index, err := interfaceIndex(entry.Interface); err == nil {
		body = attribute(body, syscall.RTA_OIF, native32(uint32(index)))
	} else if !wildcard {
		// An add has to name a device the kernel can use. A delete may leave the
		// attribute out when the device is already gone: the prefix, metric and
		// protocol still identify the route.
		return nil, err
	}
	if !entry.OnLink() {
		gateway, gatewayBytes, err := familyOf(entry.Gateway)
		if err != nil {
			return nil, fmt.Errorf("linux: %s has a gateway in the wrong family: %w", entry, err)
		}
		if gateway != family {
			return nil, fmt.Errorf("linux: %s has a gateway in the wrong family", entry)
		}
		body = attribute(body, syscall.RTA_GATEWAY, gatewayBytes)
	}
	if entry.Metric > 0 {
		body = attribute(body, syscall.RTA_PRIORITY, native32(uint32(entry.Metric)))
	}
	// Every request asks for an acknowledgement; without it the kernel performs
	// the change silently and the exchange would wait out its timeout.
	flags |= uint16(syscall.NLM_F_REQUEST | syscall.NLM_F_ACK)
	return newMessage(kind, flags, body), nil
}

// purgeMessage builds a delete that matches every route for a prefix in the
// private table: no metric, interface or gateway, no type, no scope and no
// protocol. That is the only shape that clears a leftover the daemon did not
// record in this process.
func purgeMessage(prefix netip.Prefix) ([]byte, error) {
	if !prefix.IsValid() {
		return nil, fmt.Errorf("linux: the route has no destination")
	}
	family, addressBytes, err := familyOf(prefix.Addr())
	if err != nil {
		return nil, err
	}
	body := make([]byte, syscall.SizeofRtMsg)
	body[0] = family
	body[1] = uint8(prefix.Bits())
	body[6] = syscall.RT_SCOPE_NOWHERE
	body[7] = syscall.RTN_UNSPEC
	body = attribute(body, syscall.RTA_TABLE, native32(InterceptTable))
	if prefix.Bits() > 0 {
		body = attribute(body, syscall.RTA_DST, addressBytes)
	}
	return newMessage(syscall.RTM_DELROUTE, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK, body), nil
}

// ruleMessage builds the interception rule for one address family:
//
//	table 0x726f, priority 32764, not fwmark 0x726f
//
// The inverted mark is what keeps the daemon's own upstream sockets out of the
// private table; a prefix the table does not hold falls through to main.
func ruleMessage(kind uint16, ipv6 bool) []byte {
	family := uint8(syscall.AF_INET)
	if ipv6 {
		family = syscall.AF_INET6
	}
	body := make([]byte, sizeofFibRuleHdr)
	body[0] = family
	// dst_len, src_len and tos stay zero: the rule matches every destination.
	// table stays zero because the id travels in FRA_TABLE.
	body[7] = unix.FR_ACT_TO_TBL
	binary.NativeEndian.PutUint32(body[8:12], unix.FIB_RULE_INVERT)
	body = attribute(body, unix.FRA_PRIORITY, native32(interceptPriority))
	body = attribute(body, unix.FRA_TABLE, native32(InterceptTable))
	body = attribute(body, unix.FRA_FWMARK, native32(BypassMark))
	body = attribute(body, unix.FRA_FWMASK, native32(0xffffffff))
	flags := uint16(syscall.NLM_F_REQUEST | syscall.NLM_F_ACK)
	if kind == syscall.RTM_NEWRULE {
		flags |= syscall.NLM_F_CREATE | syscall.NLM_F_EXCL
	}
	return newMessage(kind, flags, body)
}

// sizeofFibRuleHdr is sizeof(struct fib_rule_hdr): family, dst_len, src_len,
// tos, table, res1, res2, action and the flags word. The uapi header and the
// x/sys constants agree on it.
const sizeofFibRuleHdr = 12

// newMessage wraps a body in a netlink header with a fresh sequence number.
func newMessage(kind uint16, flags uint16, body []byte) []byte {
	sequence := nextSequence()
	message := make([]byte, syscall.NLMSG_HDRLEN, syscall.NLMSG_HDRLEN+len(body))
	binary.NativeEndian.PutUint32(message[0:4], uint32(syscall.NLMSG_HDRLEN+len(body)))
	binary.NativeEndian.PutUint16(message[4:6], kind)
	binary.NativeEndian.PutUint16(message[6:8], flags)
	binary.NativeEndian.PutUint32(message[8:12], sequence)
	// message[12:16] is the port id; the kernel fills it from the bound socket,
	// so it is sent as zero.
	return append(message, body...)
}

// attribute appends one route attribute, padding the payload to the 4-byte
// alignment the kernel requires.
func attribute(buffer []byte, kind uint16, value []byte) []byte {
	length := syscall.SizeofRtAttr + len(value)
	padded := (length + 3) &^ 3
	start := len(buffer)
	buffer = append(buffer, make([]byte, padded)...)
	binary.NativeEndian.PutUint16(buffer[start:start+2], uint16(length))
	binary.NativeEndian.PutUint16(buffer[start+2:start+4], kind)
	copy(buffer[start+syscall.SizeofRtAttr:], value)
	return buffer
}

// native32 encodes one native-endian 32-bit value.
func native32(value uint32) []byte {
	out := make([]byte, 4)
	binary.NativeEndian.PutUint32(out, value)
	return out
}

// familyOf maps an address to its netlink family and the bytes the kernel
// expects for it. IPv4-mapped addresses are unmapped first so an address from
// a Go caller behaves the same as one read back from the kernel.
func familyOf(address netip.Addr) (uint8, []byte, error) {
	address = address.Unmap()
	switch {
	case address.Is4():
		raw := address.As4()
		return syscall.AF_INET, raw[:], nil
	case address.Is6():
		raw := address.As16()
		return syscall.AF_INET6, raw[:], nil
	default:
		return 0, nil, fmt.Errorf("linux: %s is not an address", address)
	}
}

// addressOf decodes an attribute value into an address of the given family.
func addressOf(family uint8, raw []byte) (netip.Addr, bool) {
	switch family {
	case syscall.AF_INET:
		if len(raw) != net.IPv4len {
			return netip.Addr{}, false
		}
		return netip.AddrFrom4([net.IPv4len]byte(raw)), true
	case syscall.AF_INET6:
		if len(raw) != net.IPv6len {
			return netip.Addr{}, false
		}
		return netip.AddrFrom16([net.IPv6len]byte(raw)), true
	default:
		return netip.Addr{}, false
	}
}

// interfaceIndex resolves an interface name for RTA_OIF. A name that does not
// resolve leaves the attribute out: the delete still matches on the prefix,
// metric and protocol, and an add fails loudly at the kernel rather than
// silently using the wrong device.
func interfaceIndex(name string) (int, error) {
	if name == "" {
		return 0, errors.New("linux: the route names no interface")
	}
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return 0, fmt.Errorf("linux: no network interface is named %q: %w", name, err)
	}
	return iface.Index, nil
}

/* ───────────── Netlink exchange ───────────── */

// sequence numbers every request, so a reply can be matched to it even when
// another process is talking to the same socket group.
var sequence atomic.Uint32

func nextSequence() uint32 {
	// The kernel treats zero as "no sequence"; start at one and wrap past it.
	for {
		value := sequence.Add(1)
		if value != 0 {
			return value
		}
	}
}

// exchange sends one netlink request and waits for its acknowledgement. It
// opens a socket per call: route mutations are rare, and a per-call socket
// means no state can leak between operations.
func exchange(request []byte) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_ROUTE)
	if err != nil {
		return fmt.Errorf("linux: opening a netlink socket: %w", err)
	}
	defer syscall.Close(fd)
	address := &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}
	if err := syscall.Bind(fd, address); err != nil {
		return fmt.Errorf("linux: binding the netlink socket: %w", err)
	}
	timeout := unix.NsecToTimeval(netlinkTimeout.Nanoseconds())
	if err := unix.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &timeout); err != nil {
		return fmt.Errorf("linux: setting the netlink timeout: %w", err)
	}
	if len(request) < syscall.NLMSG_HDRLEN {
		return errors.New("linux: the netlink request is truncated")
	}
	if err := syscall.Sendto(fd, request, 0, address); err != nil {
		return fmt.Errorf("linux: sending a netlink request: %w", err)
	}
	sequence := binary.NativeEndian.Uint32(request[8:12])
	buffer := make([]byte, 32<<10)
	for {
		size, _, err := syscall.Recvfrom(fd, buffer, 0)
		if err != nil {
			if errors.Is(err, syscall.EINTR) {
				continue
			}
			if errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EWOULDBLOCK) {
				return fmt.Errorf("linux: the kernel did not answer a netlink request within %s", netlinkTimeout)
			}
			return fmt.Errorf("linux: reading a netlink reply: %w", err)
		}
		if size < syscall.NLMSG_HDRLEN {
			continue
		}
		messages, err := syscall.ParseNetlinkMessage(buffer[:size])
		if err != nil {
			return fmt.Errorf("linux: decoding a netlink reply: %w", err)
		}
		for index := range messages {
			message := &messages[index]
			if message.Header.Seq != sequence {
				continue
			}
			switch message.Header.Type {
			case syscall.NLMSG_ERROR:
				return netlinkError(message.Data)
			case syscall.NLMSG_DONE:
				return nil
			}
		}
	}
}

// netlinkError decodes an NLMSG_ERROR payload: a zero code is the
// acknowledgement, a negative code is the kernel's errno.
func netlinkError(data []byte) error {
	if len(data) < 4 {
		return errors.New("linux: a netlink error reply carries no code")
	}
	code := int32(binary.NativeEndian.Uint32(data[0:4]))
	if code == 0 {
		return nil
	}
	return syscall.Errno(-code)
}
