package netstack

import (
	"errors"
	"net/netip"
	"testing"

	"roar.app/prowl/internal/tun"
)

/* ───────────── Configuration ───────────── */

// TestConfigDefaultsAreTheReservedTunnelAddresses proves the zero config names
// addresses nothing on the public internet uses, so an intercepted flow can
// never collide with the tunnel's own identity.
func TestConfigDefaultsAreTheReservedTunnelAddresses(t *testing.T) {
	config := Config{}.withDefaults()
	if config.Address != DefaultAddress {
		t.Fatalf("the default IPv4 address = %s, want %s", config.Address, DefaultAddress)
	}
	if config.Address6 != DefaultAddress6 {
		t.Fatalf("the default IPv6 address = %s, want %s", config.Address6, DefaultAddress6)
	}
	if err := config.validate(); err != nil {
		t.Fatalf("the default configuration was refused: %v", err)
	}
}

// TestConfigRefusesImpossibleAddresses is the validation contract: a tunnel
// address of the wrong family or the unspecified address cannot be assigned
// and is refused before anything is built.
func TestConfigRefusesImpossibleAddresses(t *testing.T) {
	cases := map[string]Config{
		"an IPv6 address in the IPv4 field": {
			Address: netip.MustParsePrefix("2001:db8::1/64"),
		},
		"an IPv4 address in the IPv6 field": {
			Address6: netip.MustParsePrefix("198.18.0.1/30"),
		},
		"the unspecified IPv4 address": {
			Address: netip.MustParsePrefix("0.0.0.0/0"),
		},
		"the unspecified IPv6 address": {
			Address6: netip.MustParsePrefix("::/0"),
		},
	}
	for name, config := range cases {
		t.Run(name, func(t *testing.T) {
			err := config.withDefaults().validate()
			if err == nil {
				t.Fatalf("%s was accepted", name)
			}
			if !errors.Is(err, ErrConfig) {
				t.Fatalf("%s: error = %v, want ErrConfig", name, err)
			}
		})
	}
}

// TestOpenReadsTheMTUFromTheDevice proves the stack sizes itself to the device
// it is given, not to a default of its own.
func TestOpenReadsTheMTUFromTheDevice(t *testing.T) {
	device := newStubDevice()
	device.mtu = 1400
	s := openStub(t, Config{}, device)
	if got := s.MTU(); got != 1400 {
		t.Fatalf("MTU = %d, want the device's 1400", got)
	}
}

// TestOpenRefusesADeviceItCannotSize proves the MTU contract is checked before
// the stack exists, and that a failed Open leaves the device for its owner.
func TestOpenRefusesADeviceItCannotSize(t *testing.T) {
	t.Run("an MTU below the IPv4 minimum", func(t *testing.T) {
		device := newStubDevice()
		device.mtu = tun.MinMTU - 1
		s, err := Open(Config{}, device)
		if err == nil {
			s.Close()
			t.Fatal("Open accepted an impossible MTU")
		}
		if !errors.Is(err, ErrConfig) {
			t.Fatalf("error = %v, want ErrConfig", err)
		}
		if device.closeN != 0 {
			t.Fatalf("Open closed the device it failed to adopt (%d times)", device.closeN)
		}
	})
	t.Run("an MTU above what a packet can hold", func(t *testing.T) {
		device := newStubDevice()
		device.mtu = tun.MaxMTU + 1
		s, err := Open(Config{}, device)
		if err == nil {
			s.Close()
			t.Fatal("Open accepted an impossible MTU")
		}
		if !errors.Is(err, ErrConfig) {
			t.Fatalf("error = %v, want ErrConfig", err)
		}
		if device.closeN != 0 {
			t.Fatalf("Open closed the device it failed to adopt (%d times)", device.closeN)
		}
	})
	t.Run("an unreadable MTU", func(t *testing.T) {
		device := newStubDevice()
		device.mtuErr = errors.New("broken")
		s, err := Open(Config{}, device)
		if err == nil {
			s.Close()
			t.Fatal("Open accepted a device whose MTU cannot be read")
		}
		if device.closeN != 0 {
			t.Fatalf("Open closed the device it failed to adopt (%d times)", device.closeN)
		}
	})
}

/* ───────────── What Open puts in place ───────────── */

// TestOpenAssignsTheConfiguredAddresses proves the stack reports the addresses
// it was given — the form the backend publishes and the UI shows.
func TestOpenAssignsTheConfiguredAddresses(t *testing.T) {
	s := openStub(t, Config{}, newStubDevice())

	addresses := s.Addresses()
	if len(addresses) != 2 {
		t.Fatalf("Addresses() = %v, want one per family", addresses)
	}
	if addresses[0] != DefaultAddress.String() {
		t.Fatalf("the IPv4 address = %s, want %s", addresses[0], DefaultAddress)
	}
	if addresses[1] != DefaultAddress6.String() {
		t.Fatalf("the IPv6 address = %s, want %s", addresses[1], DefaultAddress6)
	}
}

// TestOpenHonorsCustomAddresses proves the addresses are a choice, not a
// constant: a caller that names its own gets exactly those.
func TestOpenHonorsCustomAddresses(t *testing.T) {
	config := Config{
		Address:  netip.MustParsePrefix("198.51.100.1/24"),
		Address6: netip.MustParsePrefix("2001:db8:f00d::1/64"),
	}
	s := openStub(t, config, newStubDevice())

	addresses := s.Addresses()
	if addresses[0] != "198.51.100.1/24" {
		t.Fatalf("the IPv4 address = %s, want the configured one", addresses[0])
	}
	if addresses[1] != "2001:db8:f00d::1/64" {
		t.Fatalf("the IPv6 address = %s, want the configured one", addresses[1])
	}
}

// TestOpenPutsTheInterfaceInPromiscuousMode proves the flag took effect on the
// NIC, because without it the stack discards the packets transparent
// interception exists to see.
func TestOpenPutsTheInterfaceInPromiscuousMode(t *testing.T) {
	s := openStub(t, Config{}, newStubDevice())

	info, ok := s.stack.NICInfo()[nicID]
	if !ok {
		t.Fatalf("no NIC with id %d", nicID)
	}
	if !info.Flags.Promiscuous {
		t.Fatal("the interface is not in promiscuous mode")
	}
	if !info.Flags.Up {
		t.Fatal("the interface is not up")
	}
	if got := len(info.ProtocolAddresses); got != 2 {
		t.Fatalf("the interface carries %d addresses, want one per family", got)
	}
}

// TestStatsStartAtZero proves a fresh stack has done nothing and says so.
func TestStatsStartAtZero(t *testing.T) {
	s := openStub(t, Config{}, newStubDevice())
	if stats := s.Stats(); stats != (Stats{}) {
		t.Fatalf("a fresh stack's stats = %+v, want zeros", stats)
	}
}

/* ───────────── Close ───────────── */

// TestCloseClosesTheDeviceOnceAndIsIdempotent is what a fail-open teardown
// relies on: Close may be called from the engine's Stop and from the watchdog,
// and both calls must report the same result with one close underneath.
func TestCloseClosesTheDeviceOnceAndIsIdempotent(t *testing.T) {
	device := newStubDevice()
	s := openStub(t, Config{}, device)

	if err := s.Close(); err != nil {
		t.Fatalf("the first Close: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("the second Close: %v", err)
	}
	if got := device.closeN; got != 1 {
		t.Fatalf("the device was closed %d times, want 1", got)
	}
}

// TestCloseReportsTheDeviceCloseError proves the teardown error is not
// swallowed: a device that could not be closed is the one failure Stop must
// surface.
func TestCloseReportsTheDeviceCloseError(t *testing.T) {
	device := newStubDevice()
	broken := errors.New("the ring would not release")
	device.closeErr = broken
	s := openStub(t, Config{}, device)

	if err := s.Close(); !errors.Is(err, broken) {
		t.Fatalf("Close = %v, want the device's error", err)
	}
}
