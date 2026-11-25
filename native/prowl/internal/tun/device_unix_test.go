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
		_, err := second.Read(bufs, sizes)
		result <- err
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
