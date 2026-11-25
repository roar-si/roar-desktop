//go:build linux

package routes

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"os"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

/* ───────────── Helpers ───────────── */

// testInterface reports an interface that exists on the machine running the
// test. The wire format needs a real index for RTA_OIF, and the loopback
// interface is the one every Linux machine has.
func testInterface(t *testing.T) (string, int) {
	t.Helper()
	interfaces, err := net.Interfaces()
	if err != nil {
		t.Fatalf("listing the network interfaces: %v", err)
	}
	if len(interfaces) == 0 {
		t.Fatal("this machine has no network interfaces")
	}
	return interfaces[0].Name, interfaces[0].Index
}

// parseMessage decodes a built message with the kernel's own parser, which
// proves the header lengths and the attribute alignment are what netlink
// expects rather than only what the test happens to believe.
func parseMessage(t *testing.T, message []byte) (*syscall.NetlinkMessage, []byte) {
	t.Helper()
	messages, err := syscall.ParseNetlinkMessage(message)
	if err != nil {
		t.Fatalf("netlink could not parse the message: %v", err)
	}
	if len(messages) != 1 {
		t.Fatalf("want one message, got %d", len(messages))
	}
	return &messages[0], messages[0].Data
}

// attributesOf walks a message body after the route or rule header and returns
// its attributes by kind, checking the 4-byte alignment as it goes.
func attributesOf(t *testing.T, body []byte, header int) map[uint16][]byte {
	t.Helper()
	if len(body) < header {
		t.Fatalf("the body is %d bytes, shorter than its %d-byte header", len(body), header)
	}
	if len(body)%4 != 0 {
		t.Fatalf("the body is %d bytes, which is not netlink-aligned", len(body))
	}
	out := make(map[uint16][]byte)
	rest := body[header:]
	for len(rest) > 0 {
		if len(rest) < syscall.SizeofRtAttr {
			t.Fatalf("%d trailing bytes are shorter than an attribute header", len(rest))
		}
		length := int(binary.NativeEndian.Uint16(rest[0:2]))
		kind := binary.NativeEndian.Uint16(rest[2:4])
		if length < syscall.SizeofRtAttr || length > len(rest) {
			t.Fatalf("attribute %d claims %d bytes with %d left", kind, length, len(rest))
		}
		out[kind] = append([]byte(nil), rest[syscall.SizeofRtAttr:length]...)
		// Strip the header and the padding before the next one.
		padded := (length + 3) &^ 3
		if padded > len(rest) {
			t.Fatalf("attribute %d pads past the end of the body", kind)
		}
		rest = rest[padded:]
	}
	return out
}

func wantAttribute(t *testing.T, attributes map[uint16][]byte, kind uint16, want []byte) {
	t.Helper()
	got, ok := attributes[kind]
	if !ok {
		t.Fatalf("attribute %d is missing", kind)
	}
	if len(got) != len(want) {
		t.Fatalf("attribute %d is %d bytes (% x), want %d bytes (% x)", kind, len(got), got, len(want), want)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("attribute %d is % x, want % x", kind, got, want)
		}
	}
}

func wantNoAttribute(t *testing.T, attributes map[uint16][]byte, kind uint16) {
	t.Helper()
	if value, ok := attributes[kind]; ok {
		t.Fatalf("attribute %d should be absent, but is % x", kind, value)
	}
}

/* ───────────── Route messages ───────────── */

func TestLinuxRouteMessageInstallsASplitOnLink(t *testing.T) {
	name, index := testInterface(t)
	entry := Entry{Destination: mustPrefix("0.0.0.0/1"), Interface: name, Metric: DefaultTunnelMetric}
	message, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE|syscall.NLM_F_EXCL, entry, syscall.RT_TABLE_MAIN, false)
	if err != nil {
		t.Fatalf("building the message: %v", err)
	}
	decoded, body := parseMessage(t, message)
	if decoded.Header.Type != syscall.RTM_NEWROUTE {
		t.Fatalf("message type is %#x, want RTM_NEWROUTE", decoded.Header.Type)
	}
	wantFlags := uint16(syscall.NLM_F_CREATE | syscall.NLM_F_EXCL | syscall.NLM_F_REQUEST | syscall.NLM_F_ACK)
	if decoded.Header.Flags != wantFlags {
		t.Fatalf("message flags are %#x, want %#x", decoded.Header.Flags, wantFlags)
	}
	if decoded.Header.Seq == 0 {
		t.Fatal("a request needs a non-zero sequence number")
	}
	if len(body) < syscall.SizeofRtMsg {
		t.Fatalf("body is %d bytes, want at least %d", len(body), syscall.SizeofRtMsg)
	}
	if body[0] != syscall.AF_INET {
		t.Fatalf("family is %d, want IPv4", body[0])
	}
	if body[1] != 1 {
		t.Fatalf("destination length is %d, want 1", body[1])
	}
	if body[4] != 0 {
		t.Fatalf("rtm_table is %d; the table id must travel in RTA_TABLE", body[4])
	}
	if body[5] != routeProtocol {
		t.Fatalf("protocol is %d, want %d", body[5], routeProtocol)
	}
	if body[6] != syscall.RT_SCOPE_LINK {
		t.Fatalf("scope is %d, want RT_SCOPE_LINK for an on-link route", body[6])
	}
	if body[7] != syscall.RTN_UNICAST {
		t.Fatalf("type is %d, want RTN_UNICAST", body[7])
	}
	attributes := attributesOf(t, body, syscall.SizeofRtMsg)
	wantAttribute(t, attributes, syscall.RTA_TABLE, native32(syscall.RT_TABLE_MAIN))
	wantAttribute(t, attributes, syscall.RTA_DST, []byte{0, 0, 0, 0})
	wantAttribute(t, attributes, syscall.RTA_OIF, native32(uint32(index)))
	wantAttribute(t, attributes, syscall.RTA_PRIORITY, native32(DefaultTunnelMetric))
	wantNoAttribute(t, attributes, syscall.RTA_GATEWAY)
}

func TestLinuxRouteMessageInstallsAGatewayedException(t *testing.T) {
	name, index := testInterface(t)
	entry := Entry{Destination: mustPrefix("169.254.0.0/16"), Gateway: mustAddr("192.168.1.1"), Interface: name, Metric: 25}
	message, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE|syscall.NLM_F_EXCL, entry, syscall.RT_TABLE_MAIN, false)
	if err != nil {
		t.Fatalf("building the message: %v", err)
	}
	_, body := parseMessage(t, message)
	if body[6] != syscall.RT_SCOPE_UNIVERSE {
		t.Fatalf("scope is %d, want RT_SCOPE_UNIVERSE for a route through a gateway", body[6])
	}
	attributes := attributesOf(t, body, syscall.SizeofRtMsg)
	wantAttribute(t, attributes, syscall.RTA_GATEWAY, []byte{192, 168, 1, 1})
	wantAttribute(t, attributes, syscall.RTA_OIF, native32(uint32(index)))
	wantAttribute(t, attributes, syscall.RTA_DST, []byte{169, 254, 0, 0})
}

func TestLinuxRouteMessageInstallsAnIPv6Split(t *testing.T) {
	name, _ := testInterface(t)
	entry := Entry{Destination: mustPrefix("8000::/1"), Interface: name, Metric: DefaultTunnelMetric}
	message, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE|syscall.NLM_F_EXCL, entry, syscall.RT_TABLE_MAIN, false)
	if err != nil {
		t.Fatalf("building the message: %v", err)
	}
	_, body := parseMessage(t, message)
	if body[0] != syscall.AF_INET6 {
		t.Fatalf("family is %d, want IPv6", body[0])
	}
	attributes := attributesOf(t, body, syscall.SizeofRtMsg)
	destination := attributes[syscall.RTA_DST]
	if len(destination) != net.IPv6len {
		t.Fatalf("an IPv6 destination is %d bytes, want %d", len(destination), net.IPv6len)
	}
	if destination[0] != 0x80 || destination[15] != 0 {
		t.Fatalf("destination is % x, want 8000::", destination)
	}
}

func TestLinuxRouteMessageDeletesWithAWildcard(t *testing.T) {
	name, index := testInterface(t)
	entry := Entry{Destination: mustPrefix("192.168.1.0/24"), Interface: name, Metric: DefaultTunnelMetric}
	message, err := routeMessage(syscall.RTM_DELROUTE, 0, entry, InterceptTable, true)
	if err != nil {
		t.Fatalf("building the message: %v", err)
	}
	decoded, body := parseMessage(t, message)
	if decoded.Header.Flags&(syscall.NLM_F_REQUEST|syscall.NLM_F_ACK) != syscall.NLM_F_REQUEST|syscall.NLM_F_ACK {
		t.Fatalf("delete flags are %#x; a request needs REQUEST and ACK", decoded.Header.Flags)
	}
	if decoded.Header.Flags&(syscall.NLM_F_CREATE|syscall.NLM_F_EXCL) != 0 {
		t.Fatalf("delete flags are %#x; a delete must not ask to create", decoded.Header.Flags)
	}
	if body[6] != syscall.RT_SCOPE_NOWHERE {
		t.Fatalf("scope is %d, want RT_SCOPE_NOWHERE so the match ignores scope", body[6])
	}
	if body[7] != syscall.RTN_UNSPEC {
		t.Fatalf("type is %d, want RTN_UNSPEC so the match ignores type", body[7])
	}
	if body[5] != routeProtocol {
		t.Fatalf("protocol is %d, want %d so only the daemon's own route matches", body[5], routeProtocol)
	}
	attributes := attributesOf(t, body, syscall.SizeofRtMsg)
	wantAttribute(t, attributes, syscall.RTA_TABLE, native32(InterceptTable))
	wantAttribute(t, attributes, syscall.RTA_DST, []byte{192, 168, 1, 0})
	wantAttribute(t, attributes, syscall.RTA_OIF, native32(uint32(index)))
	wantAttribute(t, attributes, syscall.RTA_PRIORITY, native32(DefaultTunnelMetric))
}

func TestLinuxRouteMessageCarriesThePrivateTable(t *testing.T) {
	name, _ := testInterface(t)
	entry := Entry{Destination: mustPrefix("192.168.1.0/24"), Interface: name, Metric: DefaultTunnelMetric}
	message, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE, entry, InterceptTable, false)
	if err != nil {
		t.Fatalf("building the message: %v", err)
	}
	_, body := parseMessage(t, message)
	if body[4] != 0 {
		t.Fatalf("rtm_table is %d, want 0 because the id is wider than one byte", body[4])
	}
	attributes := attributesOf(t, body, syscall.SizeofRtMsg)
	wantAttribute(t, attributes, syscall.RTA_TABLE, native32(InterceptTable))
	if InterceptTable <= 255 {
		t.Fatalf("the private table id %d no longer exercises RTA_TABLE", InterceptTable)
	}
}

func TestLinuxPurgeMessageClearsEveryRouteForThePrefix(t *testing.T) {
	message, err := purgeMessage(mustPrefix("192.168.1.0/24"))
	if err != nil {
		t.Fatalf("building the message: %v", err)
	}
	decoded, body := parseMessage(t, message)
	if decoded.Header.Type != syscall.RTM_DELROUTE {
		t.Fatalf("message type is %#x, want RTM_DELROUTE", decoded.Header.Type)
	}
	if body[6] != syscall.RT_SCOPE_NOWHERE || body[7] != syscall.RTN_UNSPEC {
		t.Fatalf("scope/type are %d/%d, want NOWHERE/UNSPEC so every route matches", body[6], body[7])
	}
	if body[5] != 0 {
		t.Fatalf("protocol is %d; a purge must match routes left by any earlier build", body[5])
	}
	attributes := attributesOf(t, body, syscall.SizeofRtMsg)
	wantAttribute(t, attributes, syscall.RTA_TABLE, native32(InterceptTable))
	wantAttribute(t, attributes, syscall.RTA_DST, []byte{192, 168, 1, 0})
	// A metric, interface or gateway would narrow the match to one route and
	// leave its siblings behind.
	wantNoAttribute(t, attributes, syscall.RTA_PRIORITY)
	wantNoAttribute(t, attributes, syscall.RTA_OIF)
	wantNoAttribute(t, attributes, syscall.RTA_GATEWAY)
}

func TestLinuxRouteMessageRefusesAGatewayOfAnotherFamily(t *testing.T) {
	name, _ := testInterface(t)
	entry := Entry{Destination: mustPrefix("0.0.0.0/1"), Gateway: mustAddr("fe80::1"), Interface: name}
	if _, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE, entry, syscall.RT_TABLE_MAIN, false); err == nil {
		t.Fatal("an IPv4 route with an IPv6 gateway must be refused")
	}
}

func TestLinuxRouteMessageRefusesAnUnknownInterfaceOnAdd(t *testing.T) {
	entry := Entry{Destination: mustPrefix("0.0.0.0/1"), Interface: "roar-no-such-interface", Metric: DefaultTunnelMetric}
	if _, err := routeMessage(syscall.RTM_NEWROUTE, syscall.NLM_F_CREATE, entry, syscall.RT_TABLE_MAIN, false); err == nil {
		t.Fatal("an add that names an interface the machine does not have must be refused")
	}
	// A delete may proceed: the prefix, metric and protocol still identify the
	// route, and the device may be the thing that disappeared.
	if _, err := routeMessage(syscall.RTM_DELROUTE, 0, entry, syscall.RT_TABLE_MAIN, true); err != nil {
		t.Fatalf("a delete may omit an interface that is gone: %v", err)
	}
}

/* ───────────── Rule messages ───────────── */

func TestLinuxRuleMessageInvertsTheDaemonsMark(t *testing.T) {
	message := ruleMessage(syscall.RTM_NEWRULE, false)
	decoded, body := parseMessage(t, message)
	if decoded.Header.Type != syscall.RTM_NEWRULE {
		t.Fatalf("message type is %#x, want RTM_NEWRULE", decoded.Header.Type)
	}
	wantFlags := uint16(syscall.NLM_F_CREATE | syscall.NLM_F_EXCL | syscall.NLM_F_REQUEST | syscall.NLM_F_ACK)
	if decoded.Header.Flags != wantFlags {
		t.Fatalf("message flags are %#x, want %#x", decoded.Header.Flags, wantFlags)
	}
	if body[0] != syscall.AF_INET {
		t.Fatalf("family is %d, want IPv4", body[0])
	}
	if body[7] != unix.FR_ACT_TO_TBL {
		t.Fatalf("action is %d, want FR_ACT_TO_TBL", body[7])
	}
	if flags := binary.NativeEndian.Uint32(body[8:12]); flags != unix.FIB_RULE_INVERT {
		t.Fatalf("rule flags are %#x, want FIB_RULE_INVERT", flags)
	}
	attributes := attributesOf(t, body, sizeofFibRuleHdr)
	wantAttribute(t, attributes, unix.FRA_PRIORITY, native32(interceptPriority))
	wantAttribute(t, attributes, unix.FRA_TABLE, native32(InterceptTable))
	wantAttribute(t, attributes, unix.FRA_FWMARK, native32(BypassMark))
	wantAttribute(t, attributes, unix.FRA_FWMASK, native32(0xffffffff))
}

func TestLinuxRuleMessageIsPerFamily(t *testing.T) {
	message := ruleMessage(syscall.RTM_NEWRULE, true)
	_, body := parseMessage(t, message)
	if body[0] != syscall.AF_INET6 {
		t.Fatalf("family is %d, want IPv6; rules are per family", body[0])
	}
	attributes := attributesOf(t, body, sizeofFibRuleHdr)
	// The rule must match the one that was installed, or the delete leaves an
	// interception rule behind for the rest of the machine's uptime.
	wantAttribute(t, attributes, unix.FRA_PRIORITY, native32(interceptPriority))
	wantAttribute(t, attributes, unix.FRA_TABLE, native32(InterceptTable))
	wantAttribute(t, attributes, unix.FRA_FWMARK, native32(BypassMark))
	wantAttribute(t, attributes, unix.FRA_FWMASK, native32(0xffffffff))
}

func TestLinuxRuleMessageDeleteAsksForNoCreation(t *testing.T) {
	message := ruleMessage(syscall.RTM_DELRULE, false)
	decoded, body := parseMessage(t, message)
	if decoded.Header.Type != syscall.RTM_DELRULE {
		t.Fatalf("message type is %#x, want RTM_DELRULE", decoded.Header.Type)
	}
	if decoded.Header.Flags&(syscall.NLM_F_CREATE|syscall.NLM_F_EXCL) != 0 {
		t.Fatalf("delete flags are %#x; a delete must not ask to create", decoded.Header.Flags)
	}
	if decoded.Header.Flags&(syscall.NLM_F_REQUEST|syscall.NLM_F_ACK) != syscall.NLM_F_REQUEST|syscall.NLM_F_ACK {
		t.Fatalf("delete flags are %#x; a request needs REQUEST and ACK", decoded.Header.Flags)
	}
	if body[0] != syscall.AF_INET || body[7] != unix.FR_ACT_TO_TBL {
		t.Fatalf("family/action are %d/%d, want IPv4/FR_ACT_TO_TBL", body[0], body[7])
	}
	if flags := binary.NativeEndian.Uint32(body[8:12]); flags != unix.FIB_RULE_INVERT {
		t.Fatalf("rule flags are %#x, want FIB_RULE_INVERT so the delete matches the installed rule", flags)
	}
	attributes := attributesOf(t, body, sizeofFibRuleHdr)
	wantAttribute(t, attributes, unix.FRA_PRIORITY, native32(interceptPriority))
	wantAttribute(t, attributes, unix.FRA_TABLE, native32(InterceptTable))
	wantAttribute(t, attributes, unix.FRA_FWMARK, native32(BypassMark))
}

/* ───────────── Encoding primitives ───────────── */

func TestLinuxAttributePadsToTheKernelAlignment(t *testing.T) {
	buffer := attribute(nil, syscall.RTA_DST, []byte{1, 2, 3})
	if len(buffer) != 8 {
		t.Fatalf("a 3-byte attribute with its header is %d bytes, want 8 including padding", len(buffer))
	}
	if length := binary.NativeEndian.Uint16(buffer[0:2]); length != 7 {
		t.Fatalf("attribute length is %d, want 7 (the unpadded length)", length)
	}
	next := attribute(buffer, syscall.RTA_OIF, native32(7))
	if len(next) != 16 {
		t.Fatalf("the second attribute ends at %d, want 16", len(next))
	}
	if length := binary.NativeEndian.Uint16(next[8:10]); length != 8 {
		t.Fatalf("the second attribute's length is %d, want 8", length)
	}
	if kind := binary.NativeEndian.Uint16(next[10:12]); kind != syscall.RTA_OIF {
		t.Fatalf("the second attribute starts at %d with kind %d, want RTA_OIF", 8, kind)
	}
	if value := binary.NativeEndian.Uint32(next[12:16]); value != 7 {
		t.Fatalf("the second attribute's value is %d, want 7", value)
	}
}

func TestLinuxAddressRoundTrip(t *testing.T) {
	for _, value := range []string{"0.0.0.0", "192.168.1.1", "::", "fe80::1", "2001:db8::ff"} {
		address := mustAddr(value)
		family, encoded, err := familyOf(address)
		if err != nil {
			t.Fatalf("%s: %v", value, err)
		}
		decoded, ok := addressOf(family, encoded)
		if !ok {
			t.Fatalf("%s: the encoded value was not accepted back", value)
		}
		if decoded != address {
			t.Fatalf("%s round-tripped to %s", address, decoded)
		}
	}
	// An IPv4-mapped address is normalised so it compares equal to a plain v4
	// address, which is how callers and the kernel both spell it.
	family, encoded, err := familyOf(mustAddr("::ffff:192.168.1.1"))
	if err != nil {
		t.Fatalf("an IPv4-mapped address: %v", err)
	}
	if family != syscall.AF_INET || len(encoded) != net.IPv4len {
		t.Fatalf("an IPv4-mapped address encoded as family %d with %d bytes", family, len(encoded))
	}
}

func TestLinuxNetlinkErrorDecodesTheKernelCode(t *testing.T) {
	if err := netlinkError(native32(0)); err != nil {
		t.Fatalf("a zero code is an acknowledgement, got %v", err)
	}
	if err := netlinkError(errnoPayload(syscall.EEXIST)); !errors.Is(err, syscall.EEXIST) {
		t.Fatalf("the code for an existing route decoded to %v, want EEXIST", err)
	}
	if err := netlinkError(errnoPayload(syscall.ESRCH)); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("the code for a missing route decoded to %v, want ESRCH", err)
	}
	if err := netlinkError([]byte{1, 2}); err == nil {
		t.Fatal("a truncated error reply must be reported")
	}
}

// errnoPayload builds the NLMSG_ERROR payload the kernel sends for a failed
// request: the negated errno as a signed 32-bit value. The negations go
// through variables because Go refuses the constant conversion uint32(-17).
func errnoPayload(errno syscall.Errno) []byte {
	code := -int32(errno)
	return native32(uint32(code))
}

/* ───────────── Reading the table ───────────── */

func TestLinuxEntryFromRouteMessageDecodesTheKernelReply(t *testing.T) {
	names := map[int]string{7: "eth0"}
	body := make([]byte, syscall.SizeofRtMsg)
	body[0] = syscall.AF_INET
	body[1] = 24
	body[4] = syscall.RT_TABLE_MAIN
	body[7] = syscall.RTN_UNICAST
	body = attribute(body, syscall.RTA_DST, []byte{192, 168, 1, 0})
	body = attribute(body, syscall.RTA_GATEWAY, []byte{192, 168, 1, 1})
	body = attribute(body, syscall.RTA_OIF, native32(7))
	body = attribute(body, syscall.RTA_PRIORITY, native32(25))
	message := &syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: syscall.RTM_NEWROUTE}, Data: body}

	entry, tableID, ok := entryFromRouteMessage(message, names)
	if !ok {
		t.Fatal("an ordinary IPv4 route was not decoded")
	}
	if tableID != syscall.RT_TABLE_MAIN {
		t.Fatalf("table is %d, want main", tableID)
	}
	if entry.Destination != mustPrefix("192.168.1.0/24") {
		t.Fatalf("destination is %s", entry.Destination)
	}
	if entry.Gateway != mustAddr("192.168.1.1") {
		t.Fatalf("gateway is %s", entry.Gateway)
	}
	if entry.Interface != "eth0" {
		t.Fatalf("interface is %q, want eth0", entry.Interface)
	}
	if entry.Metric != 25 {
		t.Fatalf("metric is %d, want 25", entry.Metric)
	}
}

func TestLinuxEntryFromRouteMessageReadsTheWideTableID(t *testing.T) {
	body := make([]byte, syscall.SizeofRtMsg)
	body[0] = syscall.AF_INET
	body[1] = 24
	body[4] = syscall.RT_TABLE_COMPAT
	body[7] = syscall.RTN_UNICAST
	body = attribute(body, syscall.RTA_DST, []byte{192, 168, 1, 0})
	body = attribute(body, syscall.RTA_TABLE, native32(InterceptTable))
	message := &syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: syscall.RTM_NEWROUTE}, Data: body}
	_, tableID, ok := entryFromRouteMessage(message, nil)
	if !ok {
		t.Fatal("the route was not decoded")
	}
	if tableID != InterceptTable {
		t.Fatalf("table is %d, want %d from RTA_TABLE", tableID, InterceptTable)
	}
}

func TestLinuxEntryFromRouteMessageReadsTheDefaultRoute(t *testing.T) {
	body := make([]byte, syscall.SizeofRtMsg)
	body[0] = syscall.AF_INET6
	body[7] = syscall.RTN_UNICAST
	body = attribute(body, syscall.RTA_GATEWAY, mustAddr("fe80::1").AsSlice())
	body = attribute(body, syscall.RTA_OIF, native32(7))
	message := &syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: syscall.RTM_NEWROUTE}, Data: body}
	entry, _, ok := entryFromRouteMessage(message, map[int]string{7: "eth0"})
	if !ok {
		t.Fatal("a default route with no RTA_DST was not decoded")
	}
	if entry.Destination.Bits() != 0 || !entry.Destination.Addr().Is6() {
		t.Fatalf("destination is %s, want the IPv6 default route", entry.Destination)
	}
	if entry.Gateway != mustAddr("fe80::1") {
		t.Fatalf("gateway is %s", entry.Gateway)
	}
}

func TestLinuxEntryFromRouteMessageSkipsWhatItCannotRepresent(t *testing.T) {
	build := func(mutate func([]byte) []byte) *syscall.NetlinkMessage {
		body := make([]byte, syscall.SizeofRtMsg)
		body[0] = syscall.AF_INET
		body[1] = 8
		body[4] = syscall.RT_TABLE_MAIN
		body[7] = syscall.RTN_UNICAST
		body = attribute(body, syscall.RTA_DST, []byte{10, 0, 0, 0})
		return &syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: syscall.RTM_NEWROUTE}, Data: mutate(body)}
	}
	cases := map[string]*syscall.NetlinkMessage{
		"multipath": build(func(body []byte) []byte {
			return attribute(body, syscall.RTA_MULTIPATH, []byte{0, 0, 0, 0})
		}),
		"cross-family gateway": build(func(body []byte) []byte {
			return attribute(body, unix.RTA_VIA, []byte{0, 0, 0, 0})
		}),
		"input route": build(func(body []byte) []byte {
			return attribute(body, syscall.RTA_IIF, native32(1))
		}),
		"blackhole": build(func(body []byte) []byte {
			body[7] = syscall.RTN_BLACKHOLE
			return body
		}),
		"cloned": build(func(body []byte) []byte {
			binary.NativeEndian.PutUint32(body[8:12], rtmCloned)
			return body
		}),
		"truncated": {Header: syscall.NlMsghdr{Type: syscall.RTM_NEWROUTE}, Data: []byte{1, 2, 3}},
	}
	for name, message := range cases {
		if _, _, ok := entryFromRouteMessage(message, nil); ok {
			t.Fatalf("%s: the route was decoded, but it cannot be represented as an Entry", name)
		}
	}
}

/* ───────────── Against a real kernel ───────────── */

func TestLinuxSystemAgainstTheKernel(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") == "" {
		t.Skip("set ROAR_E2E_ALLOW_PRIVILEGED=1 to exercise the real routing table")
	}
	ctx := context.Background()
	system := NewSystem()
	name, _ := testInterface(t)

	table, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading the routing table: %v", err)
	}
	if len(table.Defaults) == 0 {
		t.Skip("this machine has no default route, so there is nothing for the planner to steer")
	}

	// A TEST-NET-2 prefix (RFC 5737) through a device that exists: nothing real
	// routes there, and the takeover is reverted even if an assertion fails.
	takeover := Change{After: Entry{
		Destination: mustPrefix("198.51.100.0/24"),
		Interface:   name,
		Metric:      DefaultTunnelMetric,
	}}
	if err := system.Apply(ctx, takeover); err != nil {
		t.Fatalf("taking the prefix over: %v", err)
	}
	reverted := false
	defer func() {
		if !reverted {
			_ = system.Revert(ctx, takeover)
		}
	}()

	after, err := system.Read(ctx)
	if err != nil {
		t.Fatalf("reading the routing table back: %v", err)
	}
	found := false
	for _, entry := range after.Detour {
		if entry.Destination.Masked() == takeover.After.Destination {
			found = true
		}
	}
	if !found {
		t.Fatalf("the takeover is not in the private table: %v", after.Detour)
	}
	if !linuxRuleExists(t, syscall.AF_INET) {
		t.Fatal("the IPv4 interception rule was not installed with the first takeover")
	}
	// The machine's own path is untouched.
	for _, entry := range after.Existing {
		if entry.Destination.Masked() == takeover.After.Destination && entry.Interface != name {
			t.Fatalf("the machine's own route for the prefix changed: %s", entry)
		}
	}

	// Installing the same route again is idempotent, and deleting it twice is
	// not an error.
	added := takeover.After
	if err := system.Add(ctx, added); err != nil {
		t.Fatalf("adding a route to main: %v", err)
	}
	if err := system.Add(ctx, added); err != nil {
		t.Fatalf("a second add of the same route must be idempotent: %v", err)
	}
	if err := system.Delete(ctx, added); err != nil {
		t.Fatalf("deleting the route: %v", err)
	}
	if err := system.Delete(ctx, added); err != nil {
		t.Fatalf("deleting a route that is already gone must succeed: %v", err)
	}

	if err := system.Revert(ctx, takeover); err != nil {
		t.Fatalf("reverting the takeover: %v", err)
	}
	reverted = true
	if linuxRuleExists(t, syscall.AF_INET) {
		t.Fatal("the interception rule outlived its last takeover")
	}
}

// linuxRuleExists reports whether the machine has the daemon's interception
// rule for a family, read from the kernel rather than from the daemon's own
// bookkeeping.
func linuxRuleExists(t *testing.T, family int) bool {
	t.Helper()
	rib, err := syscall.NetlinkRIB(syscall.RTM_GETRULE, family)
	if err != nil {
		t.Fatalf("reading the routing rules: %v", err)
	}
	messages, err := syscall.ParseNetlinkMessage(rib)
	if err != nil {
		t.Fatalf("decoding the routing rules: %v", err)
	}
	for index := range messages {
		message := &messages[index]
		if message.Header.Type != syscall.RTM_NEWRULE {
			continue
		}
		if len(message.Data) < sizeofFibRuleHdr {
			continue
		}
		if uint8(family) != message.Data[0] {
			continue
		}
		tableID := uint32(message.Data[4])
		for _, attribute := range ruleAttributes(t, message.Data) {
			if attribute.kind == uint16(unix.FRA_TABLE) && len(attribute.value) >= 4 {
				tableID = binary.NativeEndian.Uint32(attribute.value)
			}
		}
		if tableID == uint32(InterceptTable) {
			return true
		}
	}
	return false
}

type ruleAttribute struct {
	kind  uint16
	value []byte
}

func ruleAttributes(t *testing.T, body []byte) []ruleAttribute {
	t.Helper()
	rest := body[sizeofFibRuleHdr:]
	var out []ruleAttribute
	for len(rest) >= syscall.SizeofRtAttr {
		length := int(binary.NativeEndian.Uint16(rest[0:2]))
		if length < syscall.SizeofRtAttr || length > len(rest) {
			t.Fatalf("a rule attribute claims %d bytes with %d left", length, len(rest))
		}
		out = append(out, ruleAttribute{
			kind:  binary.NativeEndian.Uint16(rest[2:4]),
			value: append([]byte(nil), rest[syscall.SizeofRtAttr:length]...),
		})
		padded := (length + 3) &^ 3
		if padded > len(rest) {
			break
		}
		rest = rest[padded:]
	}
	return out
}
