//go:build !windows

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"roar.app/prowl/internal/ipc"
)

// testEndpoint returns a control endpoint short enough for sockaddr_un on every
// Unix platform. A socket path is capped at 104 bytes on macOS and t.TempDir's
// path grows with the test's name, so the endpoint is built under the system
// temporary directory with a fixed short name instead.
func testEndpoint(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "prowl")
	if err != nil {
		t.Fatalf("creating a temporary directory: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "control.sock")
}

// joinTemp returns a path inside the test's temporary directory that is not
// created, which is how a test names something that must be absent.
func joinTemp(t *testing.T, name string) string {
	t.Helper()
	return filepath.Join(t.TempDir(), name)
}

// decodeDoctorReport parses doctor's JSON output as the documented shape rather
// than as whatever the command happened to print.
func decodeDoctorReport(t *testing.T, data []byte) doctorReport {
	t.Helper()
	var report doctorReport
	if err := json.Unmarshal(data, &report); err != nil {
		t.Fatalf("decoding the doctor report: %v\n%s", err, data)
	}
	return report
}

// checkByID finds one check in a list. It takes the slice rather than a report
// so the CLI's JSON report and the daemon's RPC result are both checked the same
// way.
func checkByID(checks []ipc.DoctorCheck, id string) *ipc.DoctorCheck {
	for index := range checks {
		if checks[index].ID == id {
			return &checks[index]
		}
	}
	return nil
}

// itoa formats a small integer for an assertion's message.
func itoa(value int) string { return strconv.Itoa(value) }

// checkFailed is the doctor status a failing check reports, spelled once so an
// assertion cannot disagree with the wire type.
const checkFailed = ipc.CheckFailed

// describeChecks renders the checks for a failure message.
func describeChecks(report doctorReport) string {
	return fmt.Sprintf("%+v", report.Checks)
}
