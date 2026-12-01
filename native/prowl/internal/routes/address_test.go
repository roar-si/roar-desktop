package routes

import (
	"errors"
	"net/netip"
	"testing"
)

func TestTunnelHostAddressIsTheStackPeer(t *testing.T) {
	cases := map[string]string{
		"198.18.0.1/30":        "198.18.0.2/30",
		"fd00:726f:6172::1/64": "fd00:726f:6172::2/64",
	}
	for stack, want := range cases {
		if got := TunnelHostAddress(netip.MustParsePrefix(stack)); got.String() != want {
			t.Errorf("TunnelHostAddress(%s) = %s, want %s", stack, got, want)
		}
	}
}

func TestPointToPointPeerIsTheOtherHost(t *testing.T) {
	cases := map[string]string{
		// The host's .2 faces the stack's .1.
		"198.18.0.2/30": "198.18.0.1",
		// The first host of a prefix faces the next one, never the network.
		"198.18.0.1/30":        "198.18.0.2",
		"fd00:726f:6172::2/64": "fd00:726f:6172::1",
	}
	for host, want := range cases {
		if got := PointToPointPeer(netip.MustParsePrefix(host)); got.String() != want {
			t.Errorf("PointToPointPeer(%s) = %s, want %s", host, got, want)
		}
	}
}

func TestAssigningToAVanishedInterfaceIsTyped(t *testing.T) {
	err := AssignTunnelAddresses("roar-vanished-interface", []netip.Prefix{netip.MustParsePrefix("198.18.0.2/30")})
	if !errors.Is(err, ErrNoInterface) {
		t.Fatalf("addressing a vanished interface = %v, want ErrNoInterface", err)
	}
}
