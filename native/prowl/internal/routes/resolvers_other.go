//go:build !linux && !darwin && !windows

package routes

import "net/netip"

// SystemResolvers is not implemented on a platform the daemon does not target.
func SystemResolvers(string) ([]netip.Addr, error) { return nil, nil }
