package routes

import (
	"bufio"
	"bytes"
	"net/netip"
	"os"
	"strings"
)

// DNS resolvers.
//
// With DNS interception on, the machine's configured resolvers each get a
// host route through the tunnel. The /1 splits alone do not reach them: a
// resolver on the LAN is covered by its on-link route, and cloud hosts route
// their platform resolver with a host route of its own (Azure's 168.63.129.16,
// for instance), and both are more specific than a /1. A host route through the
// tunnel is as specific as anything can be, so it wins and the queries reach
// the DNS subsystem; the daemon's own forwarding socket is bound to the
// physical interface and still reaches the resolver directly.
//
// A loopback resolver (systemd-resolved's 127.0.0.53, a local cache) is not
// routed: its own upstream queries are what reach the tunnel. Link-local
// resolvers stay direct with the rest of the reserved ranges.

// siteLocal is the deprecated IPv6 site-local range; Windows lists its
// well-known fec0:0:0:ffff::1-3 placeholders as resolvers on every adapter
// without IPv6 DNS, and nothing answers there.
var siteLocal = netip.MustParsePrefix("fec0::/10")

// usableResolvers keeps the resolvers a host route can steer, without
// duplicates, in the order they were configured.
func usableResolvers(addresses []netip.Addr) []netip.Addr {
	var out []netip.Addr
	seen := map[netip.Addr]bool{}
	for _, address := range addresses {
		address = address.Unmap().WithZone("")
		if !address.IsValid() || address.IsLoopback() || address.IsUnspecified() || address.IsMulticast() ||
			address.IsLinkLocalUnicast() || siteLocal.Contains(address) || isReserved(netip.PrefixFrom(address, address.BitLen())) || seen[address] {
			continue
		}
		seen[address] = true
		out = append(out, address)
	}
	return out
}

// resolvConfServers reads the nameserver lines of a resolv.conf file.
func resolvConfServers(path string) []netip.Addr {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []netip.Addr
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) >= 2 && fields[0] == "nameserver" {
			if address, err := netip.ParseAddr(fields[1]); err == nil {
				out = append(out, address)
			}
		}
	}
	return out
}
