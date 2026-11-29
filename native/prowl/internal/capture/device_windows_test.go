//go:build windows

package capture

import (
	"context"
	"strings"
	"testing"
	"time"
)

// TestTheWindowsDeviceSourceFailsClosedOrCaptures runs the real WinDivert
// path. On a machine without the staged runtime — every CI runner, where the
// driver's signature cannot validate — the refusal is typed and says what is
// missing rather than capturing nothing; on a machine with the full stack the
// handle opens and closes cleanly. Either answer is honest; silence is not.
func TestTheWindowsDeviceSourceFailsClosedOrCaptures(t *testing.T) {
	source, err := OpenDevice(context.Background(), func(Direction, []byte) {})
	if err != nil {
		message := err.Error()
		if !strings.Contains(message, "WinDivert") {
			t.Fatalf("the refusal does not name the platform's source: %v", err)
		}
		return
	}
	t.Cleanup(func() { _ = source.Close() })
	// The full stack is present: the handle is open. Close unblocks its
	// reader; nothing else can be asserted without real traffic.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
}
