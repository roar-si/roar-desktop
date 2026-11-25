//go:build windows

package routes

import "testing"

// TestWindowsSystemReadsThisMachine checks the platform reader against the real
// routing table. Reading needs no privilege, so this runs everywhere; it asserts
// only facts that must be true of any working machine, so it is not coupled to
// this host's exact network.
func TestWindowsSystemReadsThisMachine(t *testing.T) {
	system := NewSystem()
	table, err := system.Read(t.Context())
	if err != nil {
		t.Fatalf("reading the routing table: %v", err)
	}
	if len(table.Existing) == 0 {
		t.Fatal("the routing table is empty")
	}
	if len(table.Defaults) == 0 {
		t.Fatal("no default route was found")
	}
	// Every default must be a real prefix of length zero with a usable interface
	// name, because the planner copies its interface onto the exceptions.
	for _, entry := range table.Defaults {
		if entry.Destination.Bits() != 0 {
			t.Errorf("a default route has a non-zero prefix length: %s", entry)
		}
		if entry.Interface == "" {
			t.Errorf("a default route has no interface name: %s", entry)
		}
	}
	// At least one route must be through a named adapter, which proves the
	// index-to-name mapping worked rather than silently producing empty names.
	named := 0
	for _, entry := range table.Existing {
		if entry.Interface != "" {
			named++
		}
	}
	if named == 0 {
		t.Fatal("no route could be mapped to an adapter name")
	}
	// On-link prefixes must be real subnets, not host routes or loopback.
	for _, prefix := range table.OnLink {
		if !prefix.Prefix.IsValid() {
			t.Errorf("an on-link prefix is invalid: %+v", prefix)
		}
		if prefix.Prefix.Addr().IsLoopback() {
			t.Errorf("loopback was reported as an on-link LAN prefix: %s", prefix.Prefix)
		}
		if prefix.Interface == "" {
			t.Errorf("an on-link prefix has no interface: %s", prefix.Prefix)
		}
	}
}
