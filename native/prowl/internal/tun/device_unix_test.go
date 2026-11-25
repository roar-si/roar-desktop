//go:build linux || darwin

package tun

import (
	"errors"
	"os"
	"testing"
	"time"
)

// privileged reports whether the caller allowed a test to create a real device.
// The CI workflow sets it only in the job that grants the capability.
func privileged() bool { return os.Getenv("ROAR_E2E_ALLOW_PRIVILEGED") != "" }

// assertCloseUnblocksRead proves the read loop's exit condition on a real
// device: a read that is already waiting returns ErrClosed when Close runs,
// rather than the platform's own descriptor error or nothing at all.
//
// The read is a loop rather than a single call because a freshly created
// interface that is up can already hold frames the kernel queued for it — IPv6
// neighbour discovery arrives within milliseconds — so the read that matters is
// the one still waiting when Close runs, not the first one. Successful reads are
// discarded; the first error is the result.
func assertCloseUnblocksRead(t *testing.T, name string) {
	t.Helper()
	second, err := Open(Config{Name: name, MTU: DefaultMTU})
	if err != nil {
		t.Fatalf("opening a second device for the close test: %v", err)
	}
	bufs := [][]byte{make([]byte, Headroom+MaxPacketSize)}
	sizes := []int{0}
	result := make(chan error, 1)
	go func() {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			count, err := second.Read(bufs, sizes)
			if err != nil {
				result <- err
				return
			}
			if count == 0 {
				// A read that reports neither a packet nor an error is the one
				// outcome that would make the engine's read loop spin, so it is
				// named rather than mistaken for the interrupt.
				result <- errors.New("a read returned no packet and no error, which would spin a read loop")
				return
			}
		}
		result <- errors.New("the device kept returning queued packets, so no read was waiting when Close ran")
	}()
	// Let the read reach the device, then close it. The sleep is bounded by the
	// select below: a read that never returns fails the test rather than hangs.
	time.Sleep(100 * time.Millisecond)
	if err := second.Close(); err != nil {
		t.Fatalf("closing while a read waits: %v", err)
	}
	select {
	case err := <-result:
		if !errors.Is(err, ErrClosed) {
			t.Fatalf("a read interrupted by Close = %v, want ErrClosed", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Close did not unblock a read that was waiting on the device")
	}
}
