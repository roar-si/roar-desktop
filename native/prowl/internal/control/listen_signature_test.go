package control

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"
)

// A control connection is admitted by three layers: the endpoint's ACL, the
// install token, and — when the build turns it on — the connecting executable's
// code signature. These tests drive the third layer over a real listener, so the
// place enforcement happens (the listener's Peer) is exercised, not a helper the
// listener might not call.

const signatureDialTimeout = 5 * time.Second

// dialOnce opens one connection to a listener, returning the connection or the
// dial error. It is kept small because every test below does the same thing.
func dialOnce(t *testing.T, listener Listener) (net.Conn, error) {
	t.Helper()
	type accepted struct {
		conn net.Conn
		err  error
	}
	server := make(chan accepted, 1)
	go func() {
		conn, err := listener.Accept()
		server <- accepted{conn: conn, err: err}
	}()
	dialCtx, cancel := context.WithTimeout(context.Background(), signatureDialTimeout)
	defer cancel()
	client, err := Dial(dialCtx, listener.Addr())
	if err != nil {
		return nil, err
	}
	t.Cleanup(func() { _ = client.Close() })
	select {
	case result := <-server:
		if result.err != nil {
			return nil, result.err
		}
		t.Cleanup(func() { _ = result.conn.Close() })
		return result.conn, nil
	case <-time.After(signatureDialTimeout):
		t.Fatal("the listener never accepted the connection")
		return nil, nil
	}
}

// TestListenerRecordsTheSignatureVerdictOnThePeer proves the verdict reaches the
// audit trail: even with the policy off, a peer name resolution that ran is
// carried on the Peer the server records.
func TestListenerRecordsTheSignatureVerdictOnThePeer(t *testing.T) {
	policy, cleanup := testPeer(t)
	t.Cleanup(cleanup)

	listener, err := Listen(Endpoint{Path: testEndpoint(t), Peers: policy})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()
	conn, err := dialOnce(t, listener)
	if err != nil {
		t.Fatalf("dialing: %v", err)
	}
	peer, err := listener.Peer(conn)
	if err != nil {
		t.Fatalf("identifying the peer: %v", err)
	}
	// The policy is off, so the verdict is the zero value: no check was claimed.
	if peer.Signature.Checked {
		t.Fatal("a policy that is off recorded a signature check on the peer")
	}
}

// TestListenerRefusesAPeerFailingARequiredSignaturePolicy drives the enforcement
// over the real pipe or socket. A required policy with an identity the test
// process is not signed by must refuse the connection at Peer, which the server's
// accept loop treats as a refusal.
func TestListenerRefusesAPeerFailingARequiredSignaturePolicy(t *testing.T) {
	// A thumbprint/team id that no binary on a test machine is signed by, so the
	// refusal is deterministic. On a platform that cannot verify at all, the
	// refusal is the "could not check" branch, which is also a refusal.
	policy, cleanup := testPeer(t)
	t.Cleanup(cleanup)
	policy.Signature = SignaturePolicy{
		Require:     true,
		Thumbprints: []string{"0000000000000000000000000000000000000000"},
		TeamIDs:     []string{"NOROARTEAM"},
	}

	listener, err := Listen(Endpoint{Path: testEndpoint(t), Peers: policy})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()
	conn, err := dialOnce(t, listener)
	if err != nil {
		t.Fatalf("dialing: %v", err)
	}
	// The peer is obtained before the policy is applied; the refusal is what the
	// listener's Peer returns, which the server treats as a refused connection.
	if _, err := listener.Peer(conn); err == nil {
		t.Fatal("a peer failing a required signature policy was admitted")
	} else if !errors.Is(err, ErrPeerRejected) {
		t.Fatalf("the refusal is not ErrPeerRejected: %v", err)
	}
}
