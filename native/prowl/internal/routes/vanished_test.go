//go:build windows || darwin

package routes

import (
	"context"
	"net/netip"
	"testing"
)

// TestDeletingARouteThroughAVanishedInterfaceSucceeds pins the System contract
// for the state a crashed tunnel leaves: the interface is gone, its routes went
// with it, and the journal still names them. Windows and macOS resolve the
// interface before they build the delete, so the vanished name is recognised
// before any change is attempted — which is also why this needs no privilege.
func TestDeletingARouteThroughAVanishedInterfaceSucceeds(t *testing.T) {
	entry := Entry{
		Destination: netip.MustParsePrefix("203.0.113.0/24"),
		Interface:   "roar-vanished-interface",
	}
	if err := NewSystem().Delete(context.Background(), entry); err != nil {
		t.Fatalf("deleting a route through a vanished interface = %v, want nil", err)
	}
}
