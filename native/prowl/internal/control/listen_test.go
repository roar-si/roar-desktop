package control

import (
	"sync"
	"testing"
)

// TestListenerCloseIsIdempotent pins the Listener contract: Server.Serve closes
// the listener to unblock Accept when its context ends, and the daemon's own
// teardown closes it again, so a second Close must repeat the first result
// rather than report the already-closed endpoint as a failure.
func TestListenerCloseIsIdempotent(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)

	listener, err := Listen(Endpoint{Path: testEndpoint(t), Peers: policy})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	first := listener.Close()
	if first != nil {
		t.Fatalf("first Close = %v, want nil", first)
	}
	second := listener.Close()
	if second != first {
		t.Fatalf("second Close = %v, want the first result %v", second, first)
	}
}

// TestListenerCloseIsSafeFromSeveralGoroutines is the shape the race detector
// caught: the server's context watcher and the daemon's teardown both close the
// listener, and the two calls can overlap. Every caller must receive the same
// result and the run must survive -race; the path is reused between attempts,
// which also proves the lock and the socket are released exactly once.
func TestListenerCloseIsSafeFromSeveralGoroutines(t *testing.T) {
	policy, cleanupPolicy := testPeer(t)
	t.Cleanup(cleanupPolicy)
	path := testEndpoint(t)

	const callers = 8
	for attempt := 0; attempt < 8; attempt++ {
		listener, err := Listen(Endpoint{Path: path, Peers: policy})
		if err != nil {
			t.Fatalf("attempt %d: listen: %v", attempt, err)
		}
		results := make([]error, callers)
		start := make(chan struct{})
		var wait sync.WaitGroup
		for index := range results {
			wait.Add(1)
			go func(index int) {
				defer wait.Done()
				<-start
				results[index] = listener.Close()
			}(index)
		}
		close(start)
		wait.Wait()
		for index, err := range results {
			if err != results[0] {
				t.Fatalf("attempt %d, caller %d: Close = %v, want the same result as caller 0 (%v)", attempt, index, err, results[0])
			}
		}
	}
}
