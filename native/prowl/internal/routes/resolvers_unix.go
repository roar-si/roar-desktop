//go:build linux || darwin

package routes

import "net/netip"

// SystemResolvers lists the machine's configured DNS servers. On Linux a
// systemd-resolved stub (127.0.0.53) hides the real upstream servers in
// /etc/resolv.conf, so the file resolved writes for them is read as well; on
// macOS /etc/resolv.conf is kept current by the system with the primary
// service's resolvers.
func SystemResolvers(string) ([]netip.Addr, error) {
	servers := resolvConfServers("/etc/resolv.conf")
	servers = append(servers, resolvConfServers("/run/systemd/resolve/resolv.conf")...)
	return usableResolvers(servers), nil
}
