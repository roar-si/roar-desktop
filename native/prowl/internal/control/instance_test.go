package control

import (
	"errors"
	"testing"
)

// TestListenRefusesASecondDaemon is the single-instance guarantee. A second
// daemon on the same endpoint must be refused, because two of them would each
// believe they own interception while the app can only reach one.
func TestListenRefusesASecondDaemon(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	endpoint := Endpoint{Path: testEndpoint(t), Peers: policy}

	first, err := Listen(endpoint)
	if err != nil {
		t.Fatalf("first listen: %v", err)
	}
	defer first.Close()

	second, err := Listen(endpoint)
	if err == nil {
		second.Close()
		t.Fatal("a second daemon opened the same endpoint")
	}
	if !errors.Is(err, ErrInstanceHeld) {
		t.Fatalf("err = %v, want ErrInstanceHeld", err)
	}
}
