package netmon

import (
	"errors"
	"fmt"
	"net/netip"
	"sort"
	"strings"

	"roar.app/prowl/internal/routes"
)

// A VPN shows up in the routing table before it shows up anywhere else: its
// virtual adapter claims prefixes. Detection is therefore a routing-table
// question, and its answer drives two different behaviours:
//
//   - A split-tunnel VPN claims some prefixes (a corporate 10.0.0.0/8, say).
//     The tunnel's route set coexists with it — the longer prefixes win over
//     the daemon's /1 splits — so a split tunnel is reported and left alone.
//   - A full-tunnel VPN claims the whole address space with a default route
//     or the same /1 splits the daemon installs. Its own policy rules would
//     decide where the daemon's relayed traffic goes, which is a conflict the
//     daemon refuses rather than silently overrides: the engine's start path
//     reports E_VPN_DETECTED.
//
// Recognising a VPN's interface is a name heuristic, because the routing
// table carries no interface types. The name list is deliberately
// conservative — the virtual adapters real VPN clients create — and the
// daemon's own tunnel is always excluded first, so "looks like a VPN" is
// only ever evaluated for interfaces that are not ours.

const (
	// VPNFullTunnel is a VPN that claims the whole address space for a
	// family. Interception refuses to run alongside one.
	VPNFullTunnel = "full-tunnel"
	// VPNSplitTunnel is a VPN that claims specific prefixes. Interception
	// coexists with one and says so.
	VPNSplitTunnel = "split-tunnel"
)

// ErrVPN reports a VPN whose presence the daemon must not ignore. A *VPNError
// carries what was detected.
var ErrVPN = errors.New("netmon: a VPN is active on this machine")

// VPNError is the typed form of a detection, for callers that refuse work
// because of it.
type VPNError struct {
	Detection Detection
}

func (e *VPNError) Error() string {
	return fmt.Sprintf("netmon: a %s VPN is active on %s", e.Detection.Kind, e.Detection.Interface)
}

func (e *VPNError) Unwrap() error { return ErrVPN }

// Detection describes one VPN the machine runs.
type Detection struct {
	// Interface is the VPN's virtual adapter.
	Interface string
	// Kind is VPNFullTunnel or VPNSplitTunnel.
	Kind string
	// Routes are the prefixes the VPN claims, most specific last and capped,
	// so a report can say what the conflict is about.
	Routes []string
}

func (d Detection) String() string {
	return fmt.Sprintf("%s VPN on %s claiming %s", d.Kind, d.Interface, strings.Join(d.Routes, ", "))
}

// vpnPrefixHints match interface names by prefix: the virtual adapters VPN
// clients create, on every platform this daemon ships for.
var vpnPrefixHints = []string{
	"utun",  // macOS
	"tun",   // Linux, and OpenVPN on Windows
	"tap",   // TAP adapters (OpenVPN, OpenConnect)
	"wg",    // WireGuard
	"ppp",   // dial-up and L2TP sessions
	"ipsec", // macOS IKEv2
}

// vpnNameHints match interface names by substring: product-named adapters the
// prefix list cannot catch. Kept short and unambiguous on purpose; a name
// that matches nothing is reported as no VPN rather than guessed at.
var vpnNameHints = []string{
	"wintun", "tailscale", "zerotier", "openvpn", "nordlynx",
	"protonvpn", "mullvad", "surfshark", "expressvpn", "ovpn",
}

// vpnLike reports whether an interface name looks like a VPN's adapter.
func vpnLike(name string) bool {
	lower := strings.ToLower(name)
	for _, hint := range vpnPrefixHints {
		if strings.HasPrefix(lower, hint) {
			return true
		}
	}
	for _, hint := range vpnNameHints {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}

// DetectVPN inspects the machine's routing table for a VPN's signature and
// reports the most severe one it finds. tunnel is the daemon's own interface;
// routes through it, and the daemon's private-table routes, are never
// considered. The result is deterministic: ties are broken by interface name.
func DetectVPN(table routes.Table, tunnel string) (Detection, bool) {
	return DetectVPNExcluding(table, tunnel, nil)
}

// DetectVPNExcluding is DetectVPN with one more exclusion: own reports
// interfaces the daemon itself opened. A tunnel that was just closed can still
// carry its routes for a moment while the operating system withdraws them —
// macOS does — and the daemon must never read its own departing tunnel as a
// full-tunnel VPN and refuse its next start because of it.
func DetectVPNExcluding(table routes.Table, tunnel string, own func(string) bool) (Detection, bool) {
	claimed := map[string][]netip.Prefix{}
	collect := func(entries []routes.Entry) {
		for _, entry := range entries {
			if !entry.Destination.IsValid() || !table.MachineRoute(entry) {
				continue
			}
			if entry.Interface == "" || entry.Interface == tunnel {
				continue
			}
			if own != nil && own(entry.Interface) {
				continue
			}
			// Link-local, loopback and multicast prefixes through a virtual
			// adapter are plumbing, not a claim on the machine's traffic.
			if isReservedPrefix(entry.Destination) {
				continue
			}
			claimed[entry.Interface] = append(claimed[entry.Interface], entry.Destination)
		}
	}
	collect(table.Defaults)
	collect(table.Existing)

	names := make([]string, 0, len(claimed))
	for name := range claimed {
		if vpnLike(name) {
			names = append(names, name)
		}
	}
	sort.Strings(names)

	var full, split *Detection
	for _, name := range names {
		prefixes := claimed[name]
		kind := VPNSplitTunnel
		for _, prefix := range prefixes {
			if coversFamily(prefix) {
				kind = VPNFullTunnel
				break
			}
		}
		detection := Detection{
			Interface: name,
			Kind:      kind,
			Routes:    summarise(prefixes),
		}
		if kind == VPNFullTunnel {
			if full == nil {
				full = &detection
			}
			continue
		}
		if split == nil {
			split = &detection
		}
	}
	if full != nil {
		return *full, true
	}
	if split != nil {
		return *split, true
	}
	return Detection{}, false
}

// coversFamily reports whether a prefix claims an entire address family, as a
// default route and as the /1 splits both do.
func coversFamily(prefix netip.Prefix) bool {
	return prefix.Bits() <= 1
}

// summarise renders a VPN's claimed prefixes for a report, capped so a
// route-bombing client cannot make the diagnostic unbounded.
func summarise(prefixes []netip.Prefix) []string {
	seen := make(map[string]struct{}, len(prefixes))
	out := make([]string, 0, len(prefixes))
	for _, prefix := range prefixes {
		spelled := prefix.String()
		if _, duplicate := seen[spelled]; duplicate {
			continue
		}
		seen[spelled] = struct{}{}
		if len(out) == 8 {
			out = append(out, "…")
			return out
		}
		out = append(out, spelled)
	}
	if out == nil {
		out = []string{}
	}
	return out
}

// isReservedPrefix reports whether a prefix is one the route planner keeps
// direct no matter what: loopback, link-local, multicast and the reserved
// tail. The definition is the planner's own, shared so the two layers cannot
// disagree about what counts as a claim on traffic.
func isReservedPrefix(prefix netip.Prefix) bool {
	for _, reserved := range routes.Reserved {
		if reserved.Bits() <= prefix.Bits() && reserved.Contains(prefix.Addr()) {
			return true
		}
	}
	return false
}

// BypassInterface is the machine's own path to the internet: the
// lowest-metric machine default route's interface, IPv4 preferred over IPv6,
// never the tunnel's own. It is the one rule both the backend's start and the
// monitor's re-classification must agree on, so it lives here and nowhere
// else. A machine with no default route has no bypass, and interception
// cannot keep its own traffic out of its own tunnel.
func BypassInterface(table routes.Table, tunnelName string) (string, bool) {
	type best struct {
		name   string
		metric int
	}
	found := map[bool]best{}
	for _, entry := range table.Defaults {
		if !entry.Destination.IsValid() || entry.Destination.Bits() != 0 {
			continue
		}
		if tunnelName != "" && entry.Interface == tunnelName {
			continue
		}
		if entry.Interface == "" {
			continue
		}
		family := entry.Destination.Addr().Is6()
		current, ok := found[family]
		if !ok || entry.Metric < current.metric {
			found[family] = best{name: entry.Interface, metric: entry.Metric}
		}
	}
	if bypass, ok := found[false]; ok {
		return bypass.name, true
	}
	if bypass, ok := found[true]; ok {
		return bypass.name, true
	}
	return "", false
}
