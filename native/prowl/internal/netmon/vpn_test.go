package netmon

import (
	"errors"
	"net/netip"
	"strings"
	"testing"

	"roar.app/prowl/internal/routes"
)

// entry builds a route entry for a table.
func entry(prefix, iface string, metric int) routes.Entry {
	e := routes.Entry{Destination: mustDetectPrefix(prefix), Interface: iface, Metric: metric}
	if !strings.HasPrefix(prefix, "0.0.0.0/0") && !strings.HasPrefix(prefix, "::/0") {
		e.Gateway = netip.MustParseAddr("192.0.2.1")
	}
	return e
}

func mustDetectPrefix(prefix string) netip.Prefix {
	return netip.MustParsePrefix(prefix)
}

// tableWith assembles a table from entries, split between defaults (exact /0s)
// and everything else.
func tableWith(tunnel string, entries ...routes.Entry) routes.Table {
	table := routes.Table{Tunnel: tunnel}
	for _, e := range entries {
		if e.Destination.Bits() == 0 {
			table.Defaults = append(table.Defaults, e)
		}
		table.Existing = append(table.Existing, e)
	}
	return table
}

func TestDetectVPNFindsAFullTunnel(t *testing.T) {
	// The classic signature: a utun adapter carrying the same /1 splits the
	// daemon installs.
	table := tableWith("", entry("10.0.0.0/8", "eth0", 100))
	table.Existing = append(table.Existing,
		entry("0.0.0.0/1", "utun5", 1),
		entry("128.0.0.0/1", "utun5", 1),
	)
	detection, detected := DetectVPN(table, "roar0")
	if !detected {
		t.Fatal("a utun carrying the /1 splits was not detected")
	}
	if detection.Kind != VPNFullTunnel {
		t.Fatalf("the detection kind is %s, want %s", detection.Kind, VPNFullTunnel)
	}
	if detection.Interface != "utun5" {
		t.Fatalf("the detection names %s, want utun5", detection.Interface)
	}
	if len(detection.Routes) != 2 {
		t.Fatalf("the detection claims %v, want the two splits", detection.Routes)
	}
}

func TestDetectVPNFindsADefaultRouteThroughATunnelAdapter(t *testing.T) {
	table := tableWith("", entry("0.0.0.0/0", "utun5", 10))
	detection, detected := DetectVPN(table, "roar0")
	if !detected || detection.Kind != VPNFullTunnel {
		t.Fatalf("a default route through utun5 detected %s (%v)", detection.Kind, detected)
	}
}

func TestDetectVPNFindsASplitTunnel(t *testing.T) {
	table := tableWith("", entry("0.0.0.0/0", "eth0", 100))
	table.Existing = append(table.Existing, entry("10.0.0.0/8", "tun0", 50))
	detection, detected := DetectVPN(table, "roar0")
	if !detected {
		t.Fatal("tun0 claiming 10.0.0.0/8 was not detected")
	}
	if detection.Kind != VPNSplitTunnel {
		t.Fatalf("the detection kind is %s, want %s", detection.Kind, VPNSplitTunnel)
	}
	if detection.Interface != "tun0" {
		t.Fatalf("the detection names %s, want tun0", detection.Interface)
	}
}

func TestDetectVPNIgnoresTheMachineOwnPath(t *testing.T) {
	// A machine's ordinary default route through a physical adapter is not a
	// VPN, whatever the metric.
	table := tableWith("", entry("0.0.0.0/0", "eth0", 100))
	if _, detected := DetectVPN(table, "roar0"); detected {
		t.Fatal("the machine's own default route was detected as a VPN")
	}
}

func TestDetectVPNExcludesTheDaemonsTunnel(t *testing.T) {
	// The daemon's own splits are through the tunnel; they must never be
	// read as a full-tunnel VPN, and its private-table routes never either.
	table := machineTable("roar0")
	table.Tunnel = "roar0"
	if _, detected := DetectVPN(table, "roar0"); detected {
		t.Fatal("the daemon's own routes were detected as a VPN")
	}
	table.Existing = append(table.Existing, entry("0.0.0.0/1", "roar0", 1))
	table.Detour = []routes.Entry{entry("0.0.0.0/1", "roar0", 1)}
	if _, detected := DetectVPN(table, "roar0"); detected {
		t.Fatal("the daemon's private-table routes were detected as a VPN")
	}
}

func TestDetectVPNIgnoresReservedPrefixes(t *testing.T) {
	// A virtual adapter plumbing link-local and multicast addresses is not
	// claiming traffic.
	table := tableWith("", entry("0.0.0.0/0", "eth0", 100))
	table.Existing = append(table.Existing,
		entry("169.254.0.0/16", "utun5", 1),
		entry("fe80::/10", "utun5", 1),
		entry("224.0.0.0/4", "utun5", 1),
	)
	if _, detected := DetectVPN(table, "roar0"); detected {
		t.Fatal("reserved prefixes through a virtual adapter were detected as a VPN")
	}
}

func TestDetectVPNRecognisesTheCommonAdapters(t *testing.T) {
	names := map[string]string{
		"utun3":          "macOS",
		"tun0":           "Linux OpenVPN",
		"tap9":           "TAP",
		"wg0":            "WireGuard",
		"ppp0":           "L2TP",
		"ipsec0":         "IKEv2",
		"wintun0":        "Windows WireGuard",
		"Tailscale":      "Tailscale",
		"ZeroTier-1":     "ZeroTier",
		"OpenVPN Wintun": "OpenVPN",
	}
	for name := range names {
		table := tableWith("", entry("0.0.0.0/0", name, 10))
		if _, detected := DetectVPN(table, "roar0"); !detected {
			t.Errorf("the %s adapter %q was not detected as a VPN", names[name], name)
		}
	}
}

func TestDetectVPNIgnoresPhysicalNames(t *testing.T) {
	for _, name := range []string{"Ethernet", "Wi-Fi", "eth0", "en0", "wlan0", "enp3s0", "Loopback Pseudo-Interface"} {
		table := tableWith("", entry("0.0.0.0/0", name, 10))
		if _, detected := DetectVPN(table, "roar0"); detected {
			t.Errorf("the physical adapter %q was detected as a VPN", name)
		}
	}
}

func TestDetectVPNIsDeterministic(t *testing.T) {
	table := tableWith("", entry("0.0.0.0/0", "eth0", 100))
	table.Existing = append(table.Existing,
		entry("10.0.0.0/8", "tun0", 50),
		entry("10.0.0.0/8", "tun1", 60),
	)
	first, _ := DetectVPN(table, "roar0")
	for i := 0; i < 20; i++ {
		again, ok := DetectVPN(table, "roar0")
		if !ok || again.Interface != first.Interface {
			t.Fatalf("detection %d named %v, want %s", i, again, first.Interface)
		}
	}
}

func TestDetectVPNFullTunnelOutranksSplit(t *testing.T) {
	table := tableWith("", entry("0.0.0.0/0", "eth0", 100))
	table.Existing = append(table.Existing,
		entry("10.0.0.0/8", "tun0", 50),
		entry("0.0.0.0/1", "utun5", 1),
		entry("128.0.0.0/1", "utun5", 1),
	)
	detection, detected := DetectVPN(table, "roar0")
	if !detected || detection.Kind != VPNFullTunnel || detection.Interface != "utun5" {
		t.Fatalf("the detection named %s as %s, want utun5 as %s", detection.Interface, detection.Kind, VPNFullTunnel)
	}
}

func TestVPNErrorMessage(t *testing.T) {
	err := &VPNError{Detection: Detection{Interface: "utun5", Kind: VPNFullTunnel, Routes: []string{"0.0.0.0/1", "128.0.0.0/1"}}}
	if !errors.Is(err, ErrVPN) {
		t.Fatal("a VPNError does not unwrap to ErrVPN")
	}
	if !strings.Contains(err.Error(), "utun5") || !strings.Contains(err.Error(), VPNFullTunnel) {
		t.Fatalf("the error %q does not say what was detected", err.Error())
	}
}

func TestVPNDetectionStringIsBounded(t *testing.T) {
	var prefixes []netip.Prefix
	for i := 0; i < 40; i++ {
		prefixes = append(prefixes, netip.PrefixFrom(netip.AddrFrom4([4]byte{10, 0, 0, byte(i)}), 32))
	}
	detection := Detection{Interface: "utun5", Kind: VPNSplitTunnel, Routes: summarise(prefixes)}
	if got := len(detection.Routes); got > 9 {
		t.Fatalf("the summary carries %d routes, want the cap", got)
	}
	if !strings.Contains(detection.String(), "utun5") {
		t.Fatalf("the detection %q does not name the interface", detection.String())
	}
}

func TestBypassInterfacePrefersIPv4AndTheLowestMetric(t *testing.T) {
	table := routes.Table{
		Defaults: []routes.Entry{
			entry("0.0.0.0/0", "eth1", 50),
			entry("0.0.0.0/0", "eth0", 100),
			entry("::/0", "eth0", 20),
		},
	}
	bypass, ok := BypassInterface(table, "")
	if !ok || bypass != "eth1" {
		t.Fatalf("the bypass is %q (%v), want eth1", bypass, ok)
	}
	// The tunnel's own default never is the bypass, and an IPv6-only machine
	// still has one.
	bypass, ok = BypassInterface(table, "eth1")
	if !ok || bypass != "eth0" {
		t.Fatalf("with eth1 as the tunnel the bypass is %q (%v), want eth0", bypass, ok)
	}
	v6Only := routes.Table{Defaults: []routes.Entry{entry("::/0", "eth0", 20)}}
	if bypass, ok = BypassInterface(v6Only, ""); !ok || bypass != "eth0" {
		t.Fatalf("the IPv6-only machine's bypass is %q (%v), want eth0", bypass, ok)
	}
	if _, ok = BypassInterface(routes.Table{}, ""); ok {
		t.Fatal("a table with no defaults produced a bypass")
	}
}

func TestDetectVPNNeverMistakesTheDaemonsOwnDepartingTunnel(t *testing.T) {
	// The daemon's tunnel just closed: interception is off (no live tunnel
	// name), but the operating system still lists the /1 splits through it.
	// That is the daemon's own tunnel, not a full-tunnel VPN, and it must not
	// veto the next start.
	table := tableWith("", entry("0.0.0.0/0", "en0", 100))
	table.Existing = append(table.Existing,
		entry("0.0.0.0/1", "utun4", 1),
		entry("128.0.0.0/1", "utun4", 1),
	)
	if _, detected := DetectVPNExcluding(table, "", func(name string) bool { return name == "utun4" }); detected {
		t.Fatal("the daemon's own departing tunnel was classified as a VPN")
	}
	// Without the exclusion the same table is the classic signature — which
	// is why the exclusion has to be bounded to tunnels the daemon opened.
	if detection, detected := DetectVPN(table, ""); !detected || detection.Kind != VPNFullTunnel {
		t.Fatalf("a foreign utun carrying the splits must still be detected, got %+v %v", detection, detected)
	}
	// A real VPN beside the departing tunnel is still found.
	table.Existing = append(table.Existing, entry("0.0.0.0/1", "utun7", 1))
	if detection, detected := DetectVPNExcluding(table, "", func(name string) bool { return name == "utun4" }); !detected || detection.Interface != "utun7" {
		t.Fatalf("a VPN beside the departing tunnel was missed: %+v %v", detection, detected)
	}
}
