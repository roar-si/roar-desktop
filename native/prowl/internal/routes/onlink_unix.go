//go:build darwin || linux

package routes

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"sort"
)

// readInterfaces reports every interface and its unicast prefixes, which the
// Unix routing tables cannot provide on their own: BSD and Linux both keep the
// on-link prefix on the address, not on the route, and neither reports a usable
// per-prefix metric. The metric is taken from the interface index so the plan
// has a stable ordering, and the planner never compares it against the tunnel's
// own metric anyway.
func readInterfaces(ctx context.Context) ([]interfacePrefix, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, fmt.Errorf("reading the network interfaces: %w", err)
	}
	out := make([]interfacePrefix, 0, len(interfaces))
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			// An interface can disappear between the listing and the address
			// query. That is a normal hot-plug race, not a reason to fail the whole
			// read: the next netmon tick will see the new state.
			continue
		}
		info := interfacePrefix{Name: iface.Name, Metric: iface.Index}
		for _, address := range addresses {
			prefix, ok := prefixFromNetAddr(address)
			if ok {
				info.Prefixes = append(info.Prefixes, prefix)
			}
		}
		if len(info.Prefixes) > 0 {
			out = append(out, info)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// prefixFromNetAddr converts a net.Addr from Interface.Addrs to a netip prefix.
// The value is always a *net.IPNet, but the type assertion is checked because
// the interface promises only net.Addr.
func prefixFromNetAddr(address net.Addr) (netip.Prefix, bool) {
	network, ok := address.(*net.IPNet)
	if !ok || network == nil {
		return netip.Prefix{}, false
	}
	addr, ok := netip.AddrFromSlice(network.IP)
	if !ok {
		return netip.Prefix{}, false
	}
	// IPv4 arrives as a 16-byte slice on some paths and as 4 bytes on others;
	// unmap so the prefix compares equal to a plain 192.168.1.0/24.
	addr = addr.Unmap()
	size, bits := network.Mask.Size()
	if bits == 0 || size > addr.BitLen() {
		return netip.Prefix{}, false
	}
	prefix, err := addr.Prefix(size)
	if err != nil {
		return netip.Prefix{}, false
	}
	return prefix, true
}
