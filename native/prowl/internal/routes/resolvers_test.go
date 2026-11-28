package routes

import (
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

func TestPlanSteersResolversIntoTheTunnelWithHostRoutes(t *testing.T) {
	table := defaultTable()
	// A cloud host's platform resolver has a host route of its own, more
	// specific than any split: it must be taken over, not left direct.
	table.Existing = append(table.Existing, Entry{Destination: mustPrefix("168.63.129.16/32"), Gateway: netip.MustParseAddr("192.168.1.1"), Interface: "Ethernet", Metric: 10})
	plan, err := Plan(table, Options{Tunnel: "RoarTun", Resolvers: []netip.Addr{
		netip.MustParseAddr("192.168.1.53"),     // on the LAN, which stays direct otherwise
		netip.MustParseAddr("168.63.129.16"),    // already host-routed
		netip.MustParseAddr("127.0.0.53"),       // a loopback stub: its upstream queries are what count
		netip.MustParseAddr("fe80::1"),          // link-local: reserved
		netip.MustParseAddr("fec0:0:0:ffff::1"), // Windows' site-local placeholder
		netip.MustParseAddr("2001:db8::53"),
		netip.MustParseAddr("192.168.1.53"), // a duplicate
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !contains(plan.Add, "192.168.1.53/32") || !contains(plan.Add, "2001:db8::53/128") {
		t.Fatalf("the resolvers were not host-routed into the tunnel: %v", destinations(plan.Add))
	}
	for _, entry := range plan.Add {
		if entry.Destination.Bits() == entry.Destination.Addr().BitLen() && entry.Interface != "RoarTun" {
			t.Fatalf("a resolver route is not through the tunnel: %s", entry)
		}
	}
	if contains(plan.Add, "127.0.0.53/32") || contains(plan.Add, "fe80::1/128") || contains(plan.Add, "fec0:0:0:ffff::1/128") {
		t.Fatalf("a loopback or link-local resolver was routed: %v", destinations(plan.Add))
	}
	var takeover *Change
	for i := range plan.Takeovers {
		if plan.Takeovers[i].After.Destination.String() == "168.63.129.16/32" {
			takeover = &plan.Takeovers[i]
		}
	}
	if takeover == nil || takeover.Before.Interface != "Ethernet" || takeover.After.Interface != "RoarTun" {
		t.Fatalf("the host-routed resolver was not taken over: %+v", plan.Takeovers)
	}
	// Without resolvers the plan is what it always was.
	plain, err := Plan(defaultTable(), Options{Tunnel: "RoarTun"})
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range plain.Add {
		if entry.Destination.Bits() == entry.Destination.Addr().BitLen() {
			t.Fatalf("a host route appeared without DNS interception: %s", entry)
		}
	}
}

func TestResolvConfServersAreRead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "resolv.conf")
	if err := os.WriteFile(path, []byte("# comment\nnameserver 127.0.0.53\noptions edns0\nnameserver 10.1.0.2\nnameserver bogus\nsearch example.test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	servers := usableResolvers(resolvConfServers(path))
	if len(servers) != 1 || servers[0].String() != "10.1.0.2" {
		t.Fatalf("servers %v", servers)
	}
}

func TestSystemResolversAnswers(t *testing.T) {
	// Whatever the machine has, the answer is usable: no loopback, no
	// link-local, no duplicates.
	servers, err := SystemResolvers("RoarTun")
	if err != nil {
		t.Fatal(err)
	}
	seen := map[netip.Addr]bool{}
	for _, server := range servers {
		if server.IsLoopback() || server.IsLinkLocalUnicast() || seen[server] {
			t.Fatalf("an unusable resolver was returned: %v", servers)
		}
		seen[server] = true
	}
	t.Logf("resolvers: %v", servers)
}

func TestPlanNeverRoutesAResolverThatIsTheGateway(t *testing.T) {
	table := defaultTable()
	var gateway netip.Addr
	for _, entry := range table.Defaults {
		if entry.Gateway.Is4() {
			gateway = entry.Gateway
		}
	}
	if !gateway.IsValid() {
		t.Fatal("the fixture has no IPv4 gateway")
	}
	plan, err := Plan(table, Options{Tunnel: "RoarTun", Resolvers: []netip.Addr{gateway}})
	if err != nil {
		t.Fatal(err)
	}
	host := netip.PrefixFrom(gateway, 32).String()
	if contains(plan.Add, host) {
		t.Fatalf("the default gateway was routed into the tunnel: %v", destinations(plan.Add))
	}
	for _, change := range plan.Takeovers {
		if change.After.Destination.String() == host {
			t.Fatal("the default gateway was taken over")
		}
	}
}
