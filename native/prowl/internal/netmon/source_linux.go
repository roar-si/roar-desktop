//go:build linux

package netmon

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// netlinkGroups is everything interception cares about: interfaces appearing
// and leaving, addresses on them, and routes in the main tables in both
// families. The daemon's own policy table is excluded at parse time below —
// its churn is the daemon's own doing and classifies as nothing anyway.
const netlinkGroups = unix.RTMGRP_LINK |
	unix.RTMGRP_IPV4_IFADDR | unix.RTMGRP_IPV6_IFADDR |
	unix.RTMGRP_IPV4_ROUTE | unix.RTMGRP_IPV6_ROUTE

// netlinkReadTimeout bounds one recvfrom so the read loop wakes often enough
// to notice a close. Closing a socket another goroutine is blocked on is not
// something Linux promises to handle, so the timeout is the exit mechanism.
const netlinkReadTimeout = 250 * time.Millisecond

// detourTable is the daemon's private policy-routing table
// (docs/routing-linux.md). Route events for it are the daemon's own installs.
const detourTable = 0x726f

// linuxSource watches the kernel's netlink route channel. Every interface,
// address and route change the kernel makes arrives here as a message the
// read loop turns into an event.
type linuxSource struct {
	fd      int
	events  chan Event
	done    chan struct{}
	closed  sync.Once
	dropped atomic.Int64
}

// newSource opens the netlink socket and starts the read loop.
func newSource() (Source, error) {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_ROUTE)
	if err != nil {
		return nil, fmt.Errorf("netmon: opening the netlink socket: %w", err)
	}
	address := &unix.SockaddrNetlink{Family: unix.AF_NETLINK, Groups: netlinkGroups}
	if err := unix.Bind(fd, address); err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("netmon: binding the netlink socket: %w", err)
	}
	timeout := unix.NsecToTimeval(netlinkReadTimeout.Nanoseconds())
	if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &timeout); err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("netmon: setting the netlink read timeout: %w", err)
	}
	s := &linuxSource{
		fd:     fd,
		events: make(chan Event, 64),
		done:   make(chan struct{}),
	}
	go s.read()
	return s, nil
}

// Events streams the kernel's change events.
func (s *linuxSource) Events(context.Context) <-chan Event { return s.events }

// Close stops the read loop and closes the socket. It is idempotent.
func (s *linuxSource) Close() error {
	s.closed.Do(func() {
		close(s.done)
		unix.Close(s.fd)
	})
	return nil
}

// read turns netlink messages into events until the source is closed.
func (s *linuxSource) read() {
	defer close(s.events)
	buffer := make([]byte, 64<<10)
	for {
		select {
		case <-s.done:
			return
		default:
		}
		size, _, err := unix.Recvfrom(s.fd, buffer, 0)
		if err != nil {
			if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EINTR) {
				continue
			}
			// The socket is gone or the kernel refused the read. Either way
			// the watcher is done; Close is the caller's signal.
			return
		}
		for _, event := range parseNetlinkEvents(buffer[:size]) {
			s.deliver(event)
		}
	}
}

// deliver hands an event to the monitor, or counts the drop when nobody is
// keeping up. The monitor coalesces, so a dropped event costs at most one
// classification that arrives with the next event instead.
func (s *linuxSource) deliver(event Event) {
	select {
	case <-s.done:
		return
	default:
	}
	select {
	case s.events <- event:
	default:
		s.dropped.Add(1)
	}
}

// parseNetlinkEvents decodes one kernel buffer into the events it carries.
// It is the only Linux-specific message logic, and it is pure so tests can
// feed it hand-built messages without a kernel.
func parseNetlinkEvents(buffer []byte) []Event {
	// The message types and their parser live in the standard library's
	// syscall package, which is where the routes package reads them from too.
	messages, err := syscall.ParseNetlinkMessage(buffer)
	if err != nil {
		// A truncated or malformed buffer is dropped whole: delivering half
		// a change would be worse than delivering none.
		return nil
	}
	var events []Event
	for index := range messages {
		message := &messages[index]
		switch message.Header.Type {
		case unix.RTM_NEWLINK, unix.RTM_DELLINK:
			name, index := linkFields(message.Data)
			verb := "added"
			if message.Header.Type == unix.RTM_DELLINK {
				verb = "removed"
			}
			who := name
			if who == "" {
				who = fmt.Sprintf("%d", index)
			}
			events = append(events, Event{
				Kind:      KindInterface,
				Interface: name,
				Reason:    fmt.Sprintf("interface %s %s", who, verb),
			})
		case unix.RTM_NEWADDR, unix.RTM_DELADDR:
			index := addrInterface(message.Data)
			verb := "gained an address"
			if message.Header.Type == unix.RTM_DELADDR {
				verb = "lost an address"
			}
			events = append(events, Event{
				Kind:      KindAddress,
				Interface: interfaceName(index),
				Reason:    fmt.Sprintf("interface %d %s", index, verb),
			})
		case unix.RTM_NEWROUTE, unix.RTM_DELROUTE:
			if routeTable(message.Data) == detourTable {
				continue
			}
			verb := "added"
			if message.Header.Type == unix.RTM_DELROUTE {
				verb = "removed"
			}
			events = append(events, Event{
				Kind:   KindRoute,
				Reason: fmt.Sprintf("a route was %s", verb),
			})
		}
	}
	return events
}

// linkFields decodes an RTM_NEWLINK/DELLINK payload: the fixed ifinfomsg
// header, then the attributes, of which IFLA_IFNAME carries the name.
func linkFields(data []byte) (name string, index int) {
	if len(data) < unix.SizeofIfInfomsg {
		return "", 0
	}
	index = int(binary.NativeEndian.Uint32(data[4:8]))
	for _, attribute := range netlinkAttributes(data[unix.SizeofIfInfomsg:]) {
		if attribute.typ == unix.IFLA_IFNAME {
			return nullTerminated(attribute.data), index
		}
	}
	return "", index
}

// addrInterface decodes an RTM_NEWADDR/DELADDR payload's interface index.
func addrInterface(data []byte) int {
	if len(data) < unix.SizeofIfAddrmsg {
		return 0
	}
	return int(binary.NativeEndian.Uint32(data[4:8]))
}

// routeTable decodes an RTM_NEWROUTE/DELROUTE payload's routing-table id,
// preferring the wide RTA_TABLE attribute when the header's eight-bit field
// says the table does not fit in it.
func routeTable(data []byte) uint32 {
	if len(data) < unix.SizeofRtMsg {
		return 0
	}
	table := uint32(data[6])
	for _, attribute := range netlinkAttributes(data[unix.SizeofRtMsg:]) {
		if attribute.typ == unix.RTA_TABLE && len(attribute.data) >= 4 {
			return binary.NativeEndian.Uint32(attribute.data)
		}
	}
	return table
}

// interfaceName resolves an interface index to its name, best effort: the
// name is a nicety in the reason, never a decision.
func interfaceName(index int) string {
	if index == 0 {
		return ""
	}
	if iface, err := net.InterfaceByIndex(index); err == nil {
		return iface.Name
	}
	return ""
}

func nullTerminated(b []byte) string {
	for i, c := range b {
		if c == 0 {
			return string(b[:i])
		}
	}
	return string(b)
}

// rawAttribute is one netlink attribute as it sits in the payload.
type rawAttribute struct {
	typ  uint16
	data []byte
}

// netlinkAttributes walks a payload of rtattr records. The walk stops at the
// first malformed record rather than guessing where it ends.
func netlinkAttributes(payload []byte) []rawAttribute {
	var out []rawAttribute
	for len(payload) >= 4 {
		length := int(binary.NativeEndian.Uint16(payload[0:2]))
		typ := binary.NativeEndian.Uint16(payload[2:4])
		if length < 4 || length > len(payload) {
			break
		}
		out = append(out, rawAttribute{typ: typ, data: payload[4:length]})
		payload = payload[align4(length):]
	}
	return out
}

// align4 is netlink's attribute alignment.
func align4(n int) int {
	return (n + 3) &^ 3
}
