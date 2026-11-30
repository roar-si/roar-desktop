package procattr

import (
	"context"
	"errors"
	"net/netip"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The event feed is the second source behind the socket-table snapshots. A
// snapshot misses a socket whose process opened and closed it between two
// reads; the platform's event feed (ETW on Windows) reports each connect and
// datagram as it happens, with its pid, so such a flow is still attributed.
// What the feed reports is kept for eventTTL, keyed by the socket's local
// endpoint exactly as the snapshot table is, and a lookup consults it after
// the snapshot and before giving up.

// eventTTL is how long a feed report stands for its endpoint. Long enough to
// cover the bounded lookup and its retry, short enough that a port the
// operating system has since handed to another process is not misattributed.
const eventTTL = 30 * time.Second

// maxEvents bounds the reports held; the oldest are dropped first.
const maxEvents = 65_536

// errNoEventFeed is the answer of a platform without an event feed.
var errNoEventFeed = errors.New("procattr: this platform has no socket event feed")

// eventRow is one feed report.
type eventRow struct {
	row SocketRow
	at  time.Time
}

// recordEvent stores one report and wakes every lookup waiting on a snapshot:
// the socket it waits for may be this one.
func (r *Resolver) recordEvent(row SocketRow) {
	if row.PID <= 0 || !row.Local.IsValid() || row.Local.Port() == 0 {
		return
	}
	key := socketKey{protocol: row.Protocol, address: normaliseAddr(row.Local.Addr()), port: row.Local.Port()}
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.events == nil {
		r.events = map[socketKey]eventRow{}
	}
	if held, ok := r.events[key]; ok && held.row.PID == row.PID && now.Sub(held.at) < time.Second {
		return
	}
	if len(r.events) >= maxEvents {
		r.pruneEventsLocked(now)
	}
	r.events[key] = eventRow{row: row, at: now}
	r.eventsSeen++
	if r.wake != nil {
		close(r.wake)
		r.wake = nil
	}
}

// pruneEventsLocked drops expired reports, and if none expired, an arbitrary
// tenth, so the store stays bounded under a flood.
func (r *Resolver) pruneEventsLocked(now time.Time) {
	for key, held := range r.events {
		if now.Sub(held.at) > eventTTL {
			delete(r.events, key)
		}
	}
	if len(r.events) < maxEvents {
		return
	}
	drop := maxEvents / 10
	for key := range r.events {
		if drop == 0 {
			break
		}
		delete(r.events, key)
		drop--
	}
}

// eventLookup finds a fresh feed report for the endpoint.
func (r *Resolver) eventLookup(protocol string, client netip.AddrPort) (SocketRow, bool) {
	key := socketKey{protocol: protocol, address: normaliseAddr(client.Addr()), port: client.Port()}
	r.mu.Lock()
	defer r.mu.Unlock()
	held, ok := r.events[key]
	if !ok || r.now().Sub(held.at) > eventTTL {
		return SocketRow{}, false
	}
	return held.row, true
}

// AwaitFeed waits up to wait for the event feed to report the socket at
// client, and attributes it from that report. An event feed delivers in
// batches — ETW's real-time session flushes about once a second — so a socket
// whose process exited before any snapshot, and before the bounded lookup
// gave up, is still named once its report lands. It answers false at once
// when no feed is delivering on this machine.
func (r *Resolver) AwaitFeed(ctx context.Context, protocol string, client netip.AddrPort, wait time.Duration) (ipc.ProcessInfo, bool) {
	if !client.IsValid() || client.Port() == 0 {
		return ipc.ProcessInfo{}, false
	}
	r.mu.Lock()
	delivering := r.eventsSeen > 0
	r.mu.Unlock()
	if !delivering {
		return ipc.ProcessInfo{}, false
	}
	key := lookupKey{protocol: protocol, client: normaliseAddrPort(client)}
	deadline := r.now().Add(wait)
	for {
		wake := r.armWake()
		if row, ok := r.eventLookup(protocol, client); ok {
			return r.resolveAs(key, row, r.feedSource), true
		}
		remaining := deadline.Sub(r.now())
		if remaining <= 0 || !waitForSnapshot(ctx, wake, remaining) {
			return ipc.ProcessInfo{}, false
		}
	}
}

// runEventFeed keeps the platform's feed running until ctx ends. A feed that
// cannot start — no privilege, or no such facility — leaves the snapshots as
// the only source and says so once.
func (r *Resolver) runEventFeed(ctx context.Context) {
	feed := r.feed
	if feed == nil {
		return
	}
	if err := feed(ctx, r.recordEvent); err != nil && !errors.Is(err, errNoEventFeed) && ctx.Err() == nil {
		r.logger.Warn("procattr: the socket event feed is unavailable; short-lived sockets are attributed from snapshots only", "error", err)
	}
}
