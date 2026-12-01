// Package procattr attributes the daemon's flows to the processes that own
// their sockets.
//
// The daemon sees every flow's client endpoint — the application's own local
// address and port, preserved all the way into the tunnel — and the operating
// system holds the table that maps exactly that back to a process. Reading
// that table is the platform source's job: the IP Helper's owner tables on
// Windows, /proc/net plus the per-process file descriptors on Linux, and
// lsof on macOS (libproc is the designed mechanism there but needs cgo; see
// the deviation in docs/status.md).
//
// The lookup contract is the plan's, and it is what the flow handlers rely
// on:
//
//   - Snapshots are warm. A background refresh rebuilds the socket table
//     every 500 ms, starting with one the moment interception turns on, so a
//     lookup never pays for a table read.
//   - Lookups are bounded at 250 ms. A flow whose process cannot be found by
//     then is reported unresolved — with the mechanism that was tried —
//     rather than stalling the event path. A miss may legitimately become a
//     hit: the connecting socket registers in the kernel's tables a moment
//     after the flow is seen, so the lookup waits across the next snapshot.
//   - Resolved results are cached per 5-tuple for 2 s, so a burst of flows
//     from one application costs one metadata resolution. Unresolved results
//     are deliberately not cached: the point of the finish-time retry is to
//     catch a snapshot that lands after the miss, and a cached miss would
//     defeat it.
//   - The packet path never waits. The backend calls Lookup from a goroutine
//     beside the relay, not from it; this package's own bounds are the only
//     budgets involved.
//
// Attribution is best-effort by nature — a socket owned by another user on a
// non-root daemon, a protected process, a short-lived process already gone —
// and the honest answer to all three is the same: the flow is reported with
// `status: unresolved` and `source` naming the mechanism that was tried.
package procattr

import (
	"context"
	"log/slog"
	"net/netip"
	"sort"
	"sync"
	"time"

	"roar.app/prowl/internal/ipc"
)

// The plan's figures: 500 ms snapshots, 250 ms bounded lookups, results
// cached per 5-tuple for 2 s.
const (
	DefaultRefresh       = 500 * time.Millisecond
	DefaultLookupTimeout = 250 * time.Millisecond
	DefaultCacheTTL      = 2 * time.Second

	// minDemandGap is the least time between two snapshots a lookup's miss
	// asks for. The socket a new flow comes from is in the kernel's table from
	// the moment its first packet left, so a fresh read on a miss finds it even
	// when the connection is over before the next periodic snapshot; the gap
	// bounds what a burst of new flows can cost, since every miss in the gap
	// shares the one read that follows it.
	minDemandGap = 25 * time.Millisecond

	// maxDetails bounds the per-pid metadata cache, and maxLookups the
	// per-5-tuple result cache. Both are evicted by dropping an arbitrary
	// entry when full: the caches are a convenience, and a storm of pids or
	// tuples must not grow the daemon without bound.
	maxDetails = 4_096
	maxLookups = 4_096

	// maxList bounds processes.list.
	maxList = 256
)

// Config is what a resolver needs. Zero values mean the plan's defaults.
type Config struct {
	// Refresh is how often the socket snapshot is rebuilt.
	Refresh time.Duration
	// LookupTimeout bounds one lookup.
	LookupTimeout time.Duration
	// CacheTTL is how long a resolved result stays cached per 5-tuple.
	CacheTTL time.Duration
	// Logger receives the resolver's own failures. Nil means the default.
	Logger *slog.Logger
	// Now is the clock. Nil means time.Now; tests inject their own.
	Now func() time.Time
	// Signer names the publisher of an executable by path, "" when unsigned.
	// It is slow, so it runs in the background once per path; nil records no
	// signer.
	Signer func(path string) string
}

// Source reads the platform's socket table. Sockets must return promptly —
// the resolver bounds it at two refresh intervals — and every row it reports
// is a socket the calling account could see.
type Source interface {
	Sockets(ctx context.Context) ([]SocketRow, error)
}

// SocketRow is one internet socket as the platform's table holds it: the
// protocol, the socket's local endpoint, and the process that owns it. Name
// and User are filled when the platform's table carries them (lsof does);
// the resolver fills the rest through the per-process metadata.
type SocketRow struct {
	Protocol string
	Local    netip.AddrPort
	PID      int
	Name     string
	User     string
}

type socketKey struct {
	protocol string
	address  netip.Addr
	port     uint16
}

type portKey struct {
	protocol string
	port     uint16
}

type lookupKey struct {
	protocol string
	client   netip.AddrPort
}

type cacheEntry struct {
	info ipc.ProcessInfo
	at   time.Time
}

type detailEntry struct {
	name string
	path string
	user string
	at   time.Time
}

// Resolver attributes flows to processes over warm socket-table snapshots.
// It implements the engine's ProcessLister, and the backend's
// ProcessAttributor, and is constructed once per daemon.
type Resolver struct {
	config  Config
	signers *Signers
	source  Source
	logger  *slog.Logger
	now     func() time.Time
	// sourceName is the mechanism this platform reads, as the wire contract
	// spells it: the daemon never attributes without saying how.
	sourceName string

	// details resolves one pid's metadata. It is the platform's
	// processDetails, and tests replace it.
	details func(pid int) (name, path, user string)

	mu      sync.Mutex
	table   map[socketKey]SocketRow
	byPort  map[portKey]SocketRow
	tableAt time.Time
	// wake is closed by the next snapshot; a waiting lookup creates it.
	wake chan struct{}
	// demand asks the refresh loop for a snapshot now, on a lookup's miss.
	// It holds one request: concurrent misses coalesce into one read.
	demand       chan struct{}
	failures     int
	detailsCache map[int]detailEntry
	lookupCache  map[lookupKey]cacheEntry

	// feed is the platform's socket event feed (eventFeed); tests replace it.
	feed func(ctx context.Context, record func(SocketRow)) error
	// feedSource names the feed's attributions on the wire.
	feedSource string
	// events holds the feed's recent reports by local endpoint.
	events     map[socketKey]eventRow
	eventsSeen int
}

// New builds a resolver over the platform's socket table. A platform whose
// table cannot be read produces a resolver that reports every lookup as
// unresolved with the failure logged once — attribution is a convenience the
// daemon degrades gracefully without, never a reason to refuse capture.
func New(config Config) *Resolver {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	r := &Resolver{
		config:       config,
		logger:       logger,
		now:          now,
		details:      processDetails,
		detailsCache: map[int]detailEntry{},
		lookupCache:  map[lookupKey]cacheEntry{},
		sourceName:   sourceName,
		demand:       make(chan struct{}, 1),
		feed:         eventFeed,
		feedSource:   eventFeedSource,
	}
	if config.Signer != nil {
		r.signers = NewSigners(config.Signer)
	}
	if config.Refresh <= 0 {
		r.config.Refresh = DefaultRefresh
	}
	if config.LookupTimeout <= 0 {
		r.config.LookupTimeout = DefaultLookupTimeout
	}
	if config.CacheTTL <= 0 {
		r.config.CacheTTL = DefaultCacheTTL
	}
	source, err := newSource()
	if err != nil {
		logger.Warn("procattr: the platform's socket table is unavailable; flows will be captured without process attribution", "error", err)
	} else {
		r.source = source
	}
	return r
}

// Run keeps the snapshots warm until ctx is done. The first snapshot is
// built immediately — that is the pre-warming the lookup contract promises —
// and the rest follow the refresh interval.
func (r *Resolver) Run(ctx context.Context) {
	go r.runEventFeed(ctx)
	if r.source == nil {
		<-ctx.Done()
		return
	}
	r.refresh(ctx)
	last := time.Now()
	ticker := time.NewTicker(r.config.Refresh)
	defer ticker.Stop()
	// held is armed when a miss asked for a snapshot inside the demand gap:
	// the read happens once the gap has passed, for every miss that asked.
	var held <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-r.demand:
			if wait := minDemandGap - time.Since(last); wait > 0 {
				if held == nil {
					held = time.After(wait)
				}
				continue
			}
		case <-held:
		}
		held = nil
		r.refresh(ctx)
		last = time.Now()
	}
}

// refresh rebuilds the snapshot and wakes every lookup waiting for it. A
// failed read keeps the previous table: stale data attributes correctly more
// often than no data, and the failure is logged once before it quiets down.
func (r *Resolver) refresh(ctx context.Context) {
	readCtx, cancel := context.WithTimeout(ctx, 2*r.config.Refresh)
	defer cancel()
	rows, err := r.source.Sockets(readCtx)
	now := r.now()

	r.mu.Lock()
	defer r.mu.Unlock()
	if err != nil {
		r.failures++
		if r.failures == 1 {
			r.logger.Warn("procattr: the socket table could not be read; flows will be captured without process attribution", "error", err)
		} else {
			r.logger.Debug("procattr: the socket table could not be read", "error", err, "failures", r.failures)
		}
		return
	}
	r.failures = 0
	r.table, r.byPort = buildTable(rows)
	r.tableAt = now
	if r.wake != nil {
		close(r.wake)
		r.wake = nil
	}
}

// Lookup attributes the socket owned by client — a flow's client endpoint,
// which is the application's own socket — as ipc.ProcessInfo. It is bounded
// by the configured lookup timeout: within it the resolver checks the warm
// snapshot, then the cache, then waits across the next snapshot for the
// connection to register, and returns unresolved if none of that lands.
func (r *Resolver) Lookup(ctx context.Context, protocol string, client netip.AddrPort) ipc.ProcessInfo {
	unresolved := ipc.ProcessInfo{Source: r.sourceName, Status: ipc.StatusUnresolved}
	if !client.IsValid() || client.Port() == 0 || (protocol != ipc.ProtoTCP && protocol != ipc.ProtoUDP) {
		return unresolved
	}
	key := lookupKey{protocol: protocol, client: normaliseAddrPort(client)}
	if info, ok := r.cachedLookup(key); ok {
		return info
	}
	deadline := r.now().Add(r.config.LookupTimeout)
	for {
		// The wake channel is armed before the table is checked: a snapshot
		// that lands after the check — including the one this miss is about
		// to ask for — then always closes the channel this lookup waits on.
		// Armed after the check, a snapshot taken in between would wake
		// nobody, and the lookup would sleep out its whole budget.
		wake := r.armWake()
		if row, ok := r.tableLookup(protocol, client); ok {
			return r.resolve(key, row)
		}
		// The socket may already be gone from the table: the event feed
		// saw it open, with its owner.
		if row, ok := r.eventLookup(protocol, client); ok {
			return r.resolveAs(key, row, r.feedSource)
		}
		// A miss asks for a fresh snapshot rather than waiting out the
		// interval: a short connection can open and close between two
		// periodic reads, and its socket is in the table right now.
		select {
		case r.demand <- struct{}{}:
		default:
		}
		remaining := deadline.Sub(r.now())
		if remaining <= 0 || !waitForSnapshot(ctx, wake, remaining) {
			return unresolved
		}
		if info, ok := r.cachedLookup(key); ok {
			return info
		}
	}
}

// tableLookup finds a row by exact endpoint, falling back to the port alone
// the way the product's own resolver does: an application's unconnected UDP
// socket is held at 0.0.0.0 in the kernel's table, and the daemon sees its
// concrete address. The exact match always wins.
func (r *Resolver) tableLookup(protocol string, client netip.AddrPort) (SocketRow, bool) {
	address := normaliseAddr(client.Addr())
	r.mu.Lock()
	defer r.mu.Unlock()
	if row, ok := r.table[socketKey{protocol: protocol, address: address, port: client.Port()}]; ok {
		return row, true
	}
	if row, ok := r.byPort[portKey{protocol: protocol, port: client.Port()}]; ok {
		return row, true
	}
	return SocketRow{}, false
}

// resolve turns a row into a ProcessInfo, resolving and caching the pid's
// metadata, and caches the result per 5-tuple.
func (r *Resolver) resolve(key lookupKey, row SocketRow) ipc.ProcessInfo {
	return r.resolveAs(key, row, r.sourceName)
}

// resolveAs is resolve with the attribution labelled by the source that
// found the row.
func (r *Resolver) resolveAs(key lookupKey, row SocketRow, source string) ipc.ProcessInfo {
	name, path, user := r.metadata(row.PID, row)
	info := ipc.ProcessInfo{
		PID:    row.PID,
		Name:   name,
		Path:   path,
		User:   user,
		Signer: r.signers.Signer(path),
		Source: source,
		Status: ipc.StatusResolved,
	}
	r.mu.Lock()
	if len(r.lookupCache) >= maxLookups {
		for held := range r.lookupCache {
			delete(r.lookupCache, held)
			break
		}
	}
	r.lookupCache[key] = cacheEntry{info: info, at: r.now()}
	r.mu.Unlock()
	return info
}

// metadata resolves one pid's name, path and user, through the cache and the
// row's own fields first. A pid whose metadata cannot be read — a protected
// process, or one that exited — is still attributed by pid, with the name
// the platform's own resolver spells "unknown".
func (r *Resolver) metadata(pid int, row SocketRow) (name, path, user string) {
	if pid <= 0 {
		return "unknown", "", ""
	}
	now := r.now()
	r.mu.Lock()
	if entry, ok := r.detailsCache[pid]; ok && now.Sub(entry.at) <= r.config.CacheTTL {
		r.mu.Unlock()
		return entry.name, entry.path, entry.user
	}
	r.mu.Unlock()

	name, path, user = r.details(pid)
	if name == "" {
		name = row.Name
	}
	if user == "" {
		user = row.User
	}
	if name == "" {
		name = "unknown"
	}
	r.mu.Lock()
	if len(r.detailsCache) >= maxDetails {
		for held := range r.detailsCache {
			delete(r.detailsCache, held)
			break
		}
	}
	r.detailsCache[pid] = detailEntry{name: name, path: path, user: user, at: now}
	r.mu.Unlock()
	return name, path, user
}

// cachedLookup answers from the per-5-tuple cache, and drops expired entries.
// Only resolved results ever enter the cache.
func (r *Resolver) cachedLookup(key lookupKey) (ipc.ProcessInfo, bool) {
	now := r.now()
	r.mu.Lock()
	defer r.mu.Unlock()
	entry, ok := r.lookupCache[key]
	if !ok {
		return ipc.ProcessInfo{}, false
	}
	if now.Sub(entry.at) > r.config.CacheTTL {
		delete(r.lookupCache, key)
		return ipc.ProcessInfo{}, false
	}
	return entry.info, true
}

// waitForSnapshot waits for the next snapshot or the remaining budget,
// whichever lands first. False means the wait is over for good: the context
// is done or the lookup's time is spent.
func waitForSnapshot(ctx context.Context, wake <-chan struct{}, remaining time.Duration) bool {
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	case <-wake:
		return true
	}
}

// armWake returns the channel the next snapshot closes, creating it if no
// lookup is waiting yet; every lookup waiting at the same time shares it.
func (r *Resolver) armWake() <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.wake == nil {
		r.wake = make(chan struct{})
	}
	return r.wake
}

// List reports the processes the current snapshot attributes sockets to, for
// the engine's processes.list method. It is bounded, sorted by pid, and
// honest about the mechanism: every entry carries the platform's source.
func (r *Resolver) List(ctx context.Context) (ipc.ProcessesResult, error) {
	_ = ctx
	r.mu.Lock()
	rows := make([]SocketRow, 0, len(r.table))
	for _, row := range r.table {
		rows = append(rows, row)
	}
	r.mu.Unlock()

	seen := make(map[int]struct{}, len(rows))
	entries := make([]ipc.ProcessEntry, 0, len(rows))
	for _, row := range rows {
		if _, duplicate := seen[row.PID]; duplicate {
			continue
		}
		if len(seen) >= maxList {
			break
		}
		seen[row.PID] = struct{}{}
		name, path, user := r.metadata(row.PID, row)
		entries = append(entries, ipc.ProcessEntry{
			PID:    row.PID,
			Name:   name,
			Path:   path,
			User:   user,
			Source: r.sourceName,
		})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].PID < entries[j].PID })
	return ipc.ProcessesResult{Processes: entries}, nil
}

// buildTable indexes the rows by exact endpoint and, for the port fallback,
// by port — but only a row the kernel recorded at an unspecified address:
// that unbound UDP socket is the case the fallback exists for, and a row at
// another specific address is a different socket, whose owner must never be
// lent to a flow that lost its own row.
func buildTable(rows []SocketRow) (map[socketKey]SocketRow, map[portKey]SocketRow) {
	table := make(map[socketKey]SocketRow, len(rows))
	byPort := make(map[portKey]SocketRow, len(rows))
	for _, row := range rows {
		if row.PID <= 0 || !row.Local.IsValid() || row.Local.Port() == 0 {
			continue
		}
		if row.Protocol != ipc.ProtoTCP && row.Protocol != ipc.ProtoUDP {
			continue
		}
		key := socketKey{protocol: row.Protocol, address: normaliseAddr(row.Local.Addr()), port: row.Local.Port()}
		if _, held := table[key]; !held {
			table[key] = row
		}
		if !row.Local.Addr().IsUnspecified() {
			continue
		}
		port := portKey{protocol: row.Protocol, port: row.Local.Port()}
		if _, held := byPort[port]; !held {
			byPort[port] = row
		}
	}
	return table, byPort
}

// normaliseAddr folds an IPv4-mapped IPv6 address onto its IPv4 spelling, so
// a table that reports ::ffff:127.0.0.1 matches a client that reports
// 127.0.0.1, and the other way round.
func normaliseAddr(address netip.Addr) netip.Addr {
	if address.Is4In6() {
		return address.Unmap()
	}
	return address
}

func normaliseAddrPort(client netip.AddrPort) netip.AddrPort {
	return netip.AddrPortFrom(normaliseAddr(client.Addr()), client.Port())
}
