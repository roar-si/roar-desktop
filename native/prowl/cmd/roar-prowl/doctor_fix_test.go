package main

import (
	"bytes"
	"net"
	"net/netip"
	"path/filepath"
	"testing"

	"roar.app/prowl/internal/routes"
)

// doctorFixStateDir builds a state directory holding a journal the way a crashed
// daemon leaves one: no listener is running, and the journal names a real route
// through an interface this machine has.
func doctorFixStateDir(t *testing.T) (stateDir, journalPath string) {
	t.Helper()
	stateDir = t.TempDir()
	journalPath = filepath.Join(stateDir, journalName)
	if err := routes.WriteJournal(journalPath, routes.Journal{
		Tunnel: "RoarTun",
		Added:  []routes.Entry{{Destination: netip.MustParsePrefix("198.51.100.0/24"), Interface: firstInterface(t)}},
	}); err != nil {
		t.Fatalf("writing the journal a crashed run leaves: %v", err)
	}
	return stateDir, journalPath
}

// firstInterface names an interface the machine has, so a recovery's Delete
// calls reach the platform's real code path.
func firstInterface(t *testing.T) string {
	t.Helper()
	interfaces, err := net.Interfaces()
	if err != nil || len(interfaces) == 0 {
		t.Skip("this machine has no network interfaces")
	}
	return interfaces[0].Name
}

// TestDoctorFixRemovesACrashedRunsRoutes drives `doctor --fix` end to end against
// a journal written the way a crashed daemon leaves one.
func TestDoctorFixRemovesACrashedRunsRoutes(t *testing.T) {
	stateDir, journalPath := doctorFixStateDir(t)

	var stdout, stderr bytes.Buffer
	doctorCommand([]string{
		"--state-dir", stateDir,
		"--endpoint", testEndpoint(t),
		"--json",
		"--fix",
	}, &stdout, &stderr)

	report := decodeDoctorReport(t, stdout.Bytes())
	if report.Fix == nil {
		t.Fatalf("doctor --fix produced no fix report: %s", stdout.String())
	}
	if !report.Fix.StaleJournal {
		t.Fatal("the fix did not find the crashed run's journal")
	}
	// Without elevation the delete is refused, and the report says so; with it the
	// delete succeeds. Either way, a run with no failures removed the journal.
	if len(report.Fix.Failures) == 0 {
		if _, found, _ := routes.LoadJournal(journalPath); found {
			t.Fatal("a completed recovery left the journal behind")
		}
	} else {
		t.Logf("the recovery reported failures (expected without privilege): %v", report.Fix.Failures)
	}
}

// TestDoctorFixSkipsWhileTheDaemonRuns proves the guard: a running daemon owns
// its routes, and the repair reports that it skipped rather than tearing them
// down.
func TestDoctorFixSkipsWhileTheDaemonRuns(t *testing.T) {
	fixture := startServe(t)
	var stdout, stderr bytes.Buffer
	doctorCommand([]string{
		"--state-dir", fixture.config.StateDir,
		"--endpoint", fixture.config.Endpoint,
		"--token-file", fixture.config.TokenPath,
		"--json",
		"--fix",
	}, &stdout, &stderr)

	report := decodeDoctorReport(t, stdout.Bytes())
	if report.Fix == nil {
		t.Fatalf("doctor --fix produced no fix report: %s", stdout.String())
	}
	if report.Fix.SkippedReason == "" {
		t.Fatalf("the repair did not report why it skipped a running daemon: %+v", report.Fix)
	}
	routesCheck := checkByID(report.Checks, "routes")
	if routesCheck == nil {
		t.Fatalf("doctor --fix added no routes check: %+v", report.Checks)
	}
	if routesCheck.Status == checkFailed {
		t.Fatalf("a skipped repair was reported as a failure: %+v", routesCheck)
	}
}

// TestDoctorWithoutFixTouchesNothing proves the flag is required: a plain doctor
// run leaves a crashed run's journal alone.
func TestDoctorWithoutFixTouchesNothing(t *testing.T) {
	stateDir, journalPath := doctorFixStateDir(t)
	var stdout, stderr bytes.Buffer
	doctorCommand([]string{"--state-dir", stateDir, "--endpoint", testEndpoint(t), "--json"}, &stdout, &stderr)
	report := decodeDoctorReport(t, stdout.Bytes())
	if report.Fix != nil {
		t.Fatal("doctor ran a repair without --fix")
	}
	if _, found, _ := routes.LoadJournal(journalPath); !found {
		t.Fatal("a plain doctor run removed the journal")
	}
}
