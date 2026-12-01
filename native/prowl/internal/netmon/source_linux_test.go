//go:build linux

package netmon

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// buildNetlinkMessage assembles one netlink message the way the kernel lays
// them out: a 16-byte header, a fixed payload, and padded attributes. The
// tests use it to drive parseNetlinkEvents without a kernel.
func buildNetlinkMessage(messageType uint16, payload, attributes []byte) []byte {
	total := unix.NLMSG_HDRLEN + len(payload) + len(attributes)
	message := make([]byte, total)
	binary.NativeEndian.PutUint32(message[0:4], uint32(total))
	binary.NativeEndian.PutUint16(message[4:6], messageType)
	copy(message[unix.NLMSG_HDRLEN:], payload)
	copy(message[unix.NLMSG_HDRLEN+len(payload):], attributes)
	return message
}

// buildAttribute assembles one padded rtattr.
func buildAttribute(attributeType uint16, data []byte) []byte {
	out := make([]byte, align4(4+len(data)))
	binary.NativeEndian.PutUint16(out[0:2], uint16(4+len(data)))
	binary.NativeEndian.PutUint16(out[2:4], attributeType)
	copy(out[4:], data)
	return out
}

func TestLinuxParseNetlinkEventsReadsAnInterfaceMessage(t *testing.T) {
	payload := make([]byte, unix.SizeofIfInfomsg)
	binary.NativeEndian.PutUint32(payload[4:8], 7) // ifinfomsg.ifindex
	attributes := buildAttribute(unix.IFLA_IFNAME, append([]byte("eth9"), 0))
	events := parseNetlinkEvents(buildNetlinkMessage(unix.RTM_NEWLINK, payload, attributes))
	if len(events) != 1 {
		t.Fatalf("an interface message produced %d events, want 1", len(events))
	}
	event := events[0]
	if event.Kind != KindInterface || event.Interface != "eth9" {
		t.Fatalf("the event is %+v, want an interface event for eth9", event)
	}
	if !contains(event.Reason, "eth9") || !contains(event.Reason, "added") {
		t.Errorf("the reason %q does not say what happened to eth9", event.Reason)
	}

	events = parseNetlinkEvents(buildNetlinkMessage(unix.RTM_DELLINK, payload, nil))
	if len(events) != 1 {
		t.Fatalf("a removal produced %d events, want 1", len(events))
	}
	if !contains(events[0].Reason, "removed") {
		t.Errorf("the removal reason %q does not say the interface went away", events[0].Reason)
	}
}

func TestLinuxParseNetlinkEventsReadsAnAddressMessage(t *testing.T) {
	payload := make([]byte, unix.SizeofIfAddrmsg)
	binary.NativeEndian.PutUint32(payload[4:8], 7) // ifaddrmsg.ifa_index
	events := parseNetlinkEvents(buildNetlinkMessage(unix.RTM_NEWADDR, payload, nil))
	if len(events) != 1 || events[0].Kind != KindAddress {
		t.Fatalf("an address message produced %+v, want one address event", events)
	}
	if !contains(events[0].Reason, "7") {
		t.Errorf("the reason %q does not name the interface", events[0].Reason)
	}
}

func TestLinuxParseNetlinkEventsSkipsTheDaemonsOwnTable(t *testing.T) {
	// The daemon's private table (docs/routing-linux.md) churns on every
	// install; those events carry no decision the monitor has to make.
	// When the table fits in the header's eight-bit field the kernel sends no
	// RTA_TABLE, so the wide attribute is present only in the daemon's case.
	payload := make([]byte, unix.SizeofRtMsg)
	payload[6] = 0x72 // rtmsg.rtm_table, the low eight bits of 0x726f
	attributes := buildAttribute(unix.RTA_TABLE, []byte{0x6f, 0x72, 0, 0})
	events := parseNetlinkEvents(buildNetlinkMessage(unix.RTM_NEWROUTE, payload, attributes))
	if len(events) != 0 {
		t.Fatalf("the daemon's own route churn produced %v, want nothing", events)
	}

	// The main table is named by the header field alone. Reusing the RTA_TABLE
	// attribute here would keep reporting the daemon's table, and routeTable
	// prefers the wide attribute, so the event would be skipped again.
	mainPayload := make([]byte, unix.SizeofRtMsg)
	mainPayload[6] = 0xfe // main
	events = parseNetlinkEvents(buildNetlinkMessage(unix.RTM_DELROUTE, mainPayload, nil))
	if len(events) != 1 || events[0].Kind != KindRoute {
		t.Fatalf("a main-table route event produced %+v, want one route event", events)
	}
}

func TestLinuxParseNetlinkEventsToleratesGarbage(t *testing.T) {
	if events := parseNetlinkEvents([]byte{0x01, 0x02, 0x03}); events != nil {
		t.Fatalf("a truncated buffer produced %v, want nothing", events)
	}
	if events := parseNetlinkEvents(nil); events != nil {
		t.Fatalf("an empty buffer produced %v, want nothing", events)
	}
}

func TestLinuxSourceOpensAndCloses(t *testing.T) {
	source, err := newSource()
	if err != nil {
		t.Fatalf("opening the netlink source: %v", err)
	}
	events := source.Events(context.Background())
	if events == nil {
		t.Fatal("the source carries no event channel")
	}
	if err := source.Close(); err != nil {
		t.Fatalf("closing the source: %v", err)
	}
	// A second close is a no-op, and the channel drains.
	if err := source.Close(); err != nil {
		t.Fatalf("closing the source twice: %v", err)
	}
	if _, ok := <-events; ok {
		t.Fatal("the source's channel did not drain on close")
	}
}

/* ───────────── The kernel ───────────── */

// TestLinuxSourceAgainstTheKernel drives the real listener: create a dummy
// interface, watch the event arrive, remove it, watch it go. It needs
// CAP_NET_ADMIN, which is why it is guarded; the unprivileged job skips it
// and the kernel job runs it as root.
func TestLinuxSourceAgainstTheKernel(t *testing.T) {
	if os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") == "" {
		t.Skip("TestLinuxSourceAgainstTheKernel creates a dummy interface; set ROAR_E2E_ALLOW_PRIVILEGED to run it")
	}
	source, err := newSource()
	if err != nil {
		t.Fatalf("opening the netlink source: %v", err)
	}
	defer source.Close()
	events := source.Events(context.Background())

	name := fmt.Sprintf("roar-netmon-%d", os.Getpid())
	if err := netlinkCreateDummy(name); err != nil {
		t.Fatalf("creating the dummy interface %s: %v", name, err)
	}
	waitForLinuxEvent(t, events, func(event Event) bool {
		return event.Kind == KindInterface && event.Interface == name
	}, "the interface's arrival")

	if err := netlinkDeleteInterface(name); err != nil {
		t.Fatalf("removing the dummy interface %s: %v", name, err)
	}
	waitForLinuxEvent(t, events, func(event Event) bool {
		return event.Kind == KindInterface && event.Interface == name
	}, "the interface's removal")
}

// waitForLinuxEvent drains the source until a matching event arrives.
func waitForLinuxEvent(t *testing.T, events <-chan Event, match func(Event) bool, what string) {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case event, ok := <-events:
			if !ok {
				t.Fatalf("the source closed while waiting for %s", what)
			}
			if match(event) {
				return
			}
		case <-deadline:
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// netlinkExchange sends one netlink request and waits for its acknowledgement.
func netlinkExchange(request []byte) error {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	address := &unix.SockaddrNetlink{Family: unix.AF_NETLINK}
	if err := unix.Bind(fd, address); err != nil {
		return err
	}
	if err := unix.Sendto(fd, request, 0, address); err != nil {
		return err
	}
	sequence := binary.NativeEndian.Uint32(request[8:12])
	buffer := make([]byte, 32<<10)
	for {
		size, _, err := unix.Recvfrom(fd, buffer, 0)
		if err != nil {
			return err
		}
		messages, err := syscall.ParseNetlinkMessage(buffer[:size])
		if err != nil {
			return err
		}
		for _, message := range messages {
			if message.Header.Seq != sequence || message.Header.Type != unix.NLMSG_ERROR {
				continue
			}
			if len(message.Data) < 4 {
				return fmt.Errorf("the kernel's answer carries no error code")
			}
			if code := int32(binary.NativeEndian.Uint32(message.Data[0:4])); code != 0 {
				return unix.Errno(-code)
			}
			return nil
		}
	}
}

// withHeader wraps a payload and its attributes in a netlink header with the
// request flags an acknowledged mutation needs.
func withHeader(messageType uint16, flags uint16, payload, attributes []byte) []byte {
	message := buildNetlinkMessage(messageType, payload, attributes)
	binary.NativeEndian.PutUint16(message[6:8], flags)
	binary.NativeEndian.PutUint32(message[8:12], 1) // sequence
	return message
}

// netlinkCreateDummy creates one dummy interface by name.
func netlinkCreateDummy(name string) error {
	payload := make([]byte, unix.SizeofIfInfomsg)
	attributes := buildAttribute(unix.IFLA_IFNAME, append([]byte(name), 0))
	// IFLA_LINKINFO (18) nests IFLA_INFO_KIND (2) = "dummy".
	linkInfo := buildAttribute(unix.IFLA_INFO_KIND, []byte("dummy"))
	attributes = append(attributes, buildAttribute(unix.IFLA_LINKINFO, linkInfo)...)
	flags := uint16(unix.NLM_F_REQUEST | unix.NLM_F_ACK | unix.NLM_F_CREATE | unix.NLM_F_EXCL)
	return netlinkExchange(withHeader(unix.RTM_NEWLINK, flags, payload, attributes))
}

// netlinkDeleteInterface removes an interface by name.
func netlinkDeleteInterface(name string) error {
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return err
	}
	payload := make([]byte, unix.SizeofIfInfomsg)
	binary.NativeEndian.PutUint32(payload[4:8], uint32(iface.Index))
	flags := uint16(unix.NLM_F_REQUEST | unix.NLM_F_ACK)
	return netlinkExchange(withHeader(unix.RTM_DELLINK, flags, payload, nil))
}
