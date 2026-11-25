package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"

	"roar.app/prowl/internal/ipc"
)

// pipeCounter distinguishes endpoints within one test process, since a per-test
// name alone would collide between two tests that ran in parallel.
var pipeCounter atomic.Uint64

// testEndpoint returns a named pipe unique to this process. Nothing creates it,
// so it names an endpoint that is genuinely absent.
func testEndpoint(t *testing.T) string {
	t.Helper()
	return fmt.Sprintf(`\\.\pipe\roar-prowl-test-%d-%d`, os.Getpid(), pipeCounter.Add(1))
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
