package control

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/wire"
)

// TestConcurrentEmitsArriveInSequenceOrder holds the stream to its contract
// under the daemon's real load shape: events are emitted from many goroutines
// at once (a relay finishing while its attribution lands), and the control
// plane drops any event whose sequence number is not above the last one it saw.
// A number allocated before another but queued after it would be dropped as a
// duplicate, silently — so the order a peer receives, and the order the replay
// buffer holds, must be the order the numbers were allocated in.
func TestConcurrentEmitsArriveInSequenceOrder(t *testing.T) {
	const emitters, each = 16, 4 // within the test client's queue, so nothing is shed
	h := newHarness(t, func(h *harness) []Method {
		return []Method{{Name: MethodHello, Handle: helloHandler(h.token, wire.ProtocolVersion)}}
	})
	client := h.connect(t)

	received := make(chan []int64, 1)
	go func() {
		var seqs []int64
		deadline := time.After(10 * time.Second)
		for len(seqs) < emitters*each {
			select {
			case event := <-client.events:
				seqs = append(seqs, event.Seq)
			case <-deadline:
				received <- seqs
				return
			}
		}
		received <- seqs
	}()

	start := make(chan struct{})
	var wg sync.WaitGroup
	for range emitters {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for range each {
				h.server.Emit(ipc.Event{Type: ipc.EventDiagnostic, Level: ipc.LevelInfo, Message: "concurrent"})
			}
		}()
	}
	close(start)
	wg.Wait()

	seqs := <-received
	if len(seqs) != emitters*each {
		t.Fatalf("the peer received %d of %d events", len(seqs), emitters*each)
	}
	for i := 1; i < len(seqs); i++ {
		if seqs[i] <= seqs[i-1] {
			t.Fatalf("the peer received seq %d after %d: a control plane drops it as a duplicate", seqs[i], seqs[i-1])
		}
	}

	replayed, _, latest, truncated := h.server.events.Since(0)
	if truncated || latest != int64(emitters*each) || len(replayed) != emitters*each {
		t.Fatalf("the buffer holds %d events, latest %d, truncated %v", len(replayed), latest, truncated)
	}
	var previous int64
	for _, raw := range replayed {
		var event ipc.Event
		if err := json.Unmarshal(raw, &event); err != nil {
			t.Fatalf("decoding a buffered event: %v", err)
		}
		if event.Seq <= previous {
			t.Fatalf("the buffer replays seq %d after %d", event.Seq, previous)
		}
		previous = event.Seq
	}
}
