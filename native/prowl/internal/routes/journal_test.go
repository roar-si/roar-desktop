package routes

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// journalFixture is a manager over a recording system that keeps its journal in
// a temporary file, the way the daemon does.
func journalFixture(t *testing.T) (*Manager, *recordingSystem, string) {
	t.Helper()
	system := &recordingSystem{table: defaultTable()}
	return NewManager(system), system, filepath.Join(t.TempDir(), "routes.json")
}

/* ───────────── The record itself ───────────── */

// TestJournalRoundTripsThroughDisk pins the shape the recovery reads back: the
// exact entries and takeovers, with the version a newer build is refused on.
func TestJournalRoundTripsThroughDisk(t *testing.T) {
	path := filepath.Join(t.TempDir(), "routes.json")
	want := Journal{
		Tunnel: "RoarTun",
		Added: []Entry{
			{Destination: mustPrefix("0.0.0.0/1"), Interface: "RoarTun", Metric: DefaultTunnelMetric},
			{Destination: mustPrefix("169.254.0.0/16"), Gateway: mustAddr("192.168.1.1"), Interface: "Ethernet", Metric: 25},
		},
		Held: []Change{{Before: Entry{Destination: mustPrefix("192.168.1.0/24"), Interface: "Ethernet", Metric: 25}, After: Entry{Destination: mustPrefix("192.168.1.0/24"), Interface: "RoarTun", Metric: DefaultTunnelMetric}}},
	}
	if err := WriteJournal(path, want); err != nil {
		t.Fatalf("writing the journal: %v", err)
	}
	got, found, err := LoadJournal(path)
	if err != nil || !found {
		t.Fatalf("loading the journal: found=%v err=%v", found, err)
	}
	if got.Version != journalVersion {
		t.Fatalf("journal version is %d, want %d", got.Version, journalVersion)
	}
	if len(got.Added) != len(want.Added) || len(got.Held) != len(want.Held) {
		t.Fatalf("the journal lost entries: %+v", got)
	}
	if got.Added[0].Destination != want.Added[0].Destination {
		t.Fatalf("the first added route is %s, want %s", got.Added[0].Destination, want.Added[0].Destination)
	}
	if got.Held[0].Before.Interface != "Ethernet" || got.Held[0].After.Interface != "RoarTun" {
		t.Fatalf("the takeover did not survive the round trip: %+v", got.Held[0])
	}
}

// TestJournalMissingIsNotAnError is the normal state of a machine that never
// crashed: nothing on disk, nothing to do.
func TestJournalMissingIsNotAnError(t *testing.T) {
	_, found, err := LoadJournal(filepath.Join(t.TempDir(), "absent.json"))
	if err != nil {
		t.Fatalf("a missing journal is not an error, got %v", err)
	}
	if found {
		t.Fatal("a missing journal was reported as found")
	}
}

// TestJournalRefusesAFutureVersion refuses a file a newer build wrote rather
// than acting on a shape this build does not understand.
func TestJournalRefusesAFutureVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "routes.json")
	if err := os.WriteFile(path, []byte(`{"version":99,"added":[]}`), 0o600); err != nil {
		t.Fatalf("writing a future journal: %v", err)
	}
	if _, _, err := LoadJournal(path); err == nil {
		t.Fatal("a journal from a newer version must be refused")
	}
}

// TestJournalRefusesUnreadableAndOversized refuses corruption and a file too
// large to be a route set, rather than reading it unbounded.
func TestJournalRefusesUnreadableAndOversized(t *testing.T) {
	dir := t.TempDir()
	broken := filepath.Join(dir, "broken.json")
	if err := os.WriteFile(broken, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadJournal(broken); err == nil || !strings.Contains(err.Error(), "not valid JSON") {
		t.Fatalf("a corrupt journal must be reported, got %v", err)
	}
	huge := filepath.Join(dir, "huge.json")
	if err := os.WriteFile(huge, make([]byte, journalMaxBytes+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadJournal(huge); err == nil || !strings.Contains(err.Error(), "larger") {
		t.Fatalf("an oversized journal must be reported, got %v", err)
	}
}

/* ───────────── Apply and Restore keep the record ───────────── */

// TestApplyWritesTheJournalAndRestoreRemovesIt is the lifecycle the recovery
// depends on: a successful Apply leaves a record, and a clean Restore takes it
// away.
func TestApplyWritesTheJournalAndRestoreRemovesIt(t *testing.T) {
	manager, system, path := journalFixture(t)
	plan, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", CaptureLan: true, JournalPath: path})
	if err != nil {
		t.Fatalf("applying the route set: %v", err)
	}
	journal, found, err := LoadJournal(path)
	if err != nil || !found {
		t.Fatalf("Apply left no journal: found=%v err=%v", found, err)
	}
	if len(journal.Added) != len(system.installed) {
		t.Fatalf("the journal records %d added routes and the system %d", len(journal.Added), len(system.installed))
	}
	if len(journal.Held) != len(plan.Takeovers) {
		t.Fatalf("the journal records %d takeovers, the plan has %d", len(journal.Held), len(plan.Takeovers))
	}
	if err := manager.Restore(context.Background()); err != nil {
		t.Fatalf("restoring: %v", err)
	}
	if _, found, _ := LoadJournal(path); found {
		t.Fatal("a clean Restore left the journal behind")
	}
}

// TestFailedApplyLeavesNoJournal proves a start that could not install its
// routes leaves nothing a recovery would act on.
func TestFailedApplyLeavesNoJournal(t *testing.T) {
	manager, system, path := journalFixture(t)
	system.failAdd = func(entry Entry) error {
		if entry.Destination == mustPrefix("0.0.0.0/1") {
			return errors.New("the kernel refused the split")
		}
		return nil
	}
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun", JournalPath: path}); err == nil {
		t.Fatal("the apply was expected to fail")
	}
	if _, found, _ := LoadJournal(path); found {
		t.Fatal("a failed Apply left a journal behind")
	}
}

// TestApplyWithoutAJournalPathKeepsNoRecord pins that a test or an embedding
// that does not name a path pays no price for the feature.
func TestApplyWithoutAJournalPathKeepsNoRecord(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	manager := NewManager(system)
	if _, err := manager.Apply(context.Background(), Options{Tunnel: "RoarTun"}); err != nil {
		t.Fatalf("applying without a journal: %v", err)
	}
	if manager.recording() {
		t.Fatal("the manager claims a journal it was not given")
	}
}

/* ───────────── Recovering a crashed run ───────────── */

// TestCleanJournalRemovesWhatTheCrashedRunInstalled is the feature: a journal
// left by a run that never restored is replayed against the real routing table.
func TestCleanJournalRemovesWhatTheCrashedRunInstalled(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	path := filepath.Join(t.TempDir(), "routes.json")
	journal := Journal{
		Tunnel: "RoarTun",
		Added: []Entry{
			{Destination: mustPrefix("0.0.0.0/1"), Interface: "RoarTun", Metric: DefaultTunnelMetric},
			{Destination: mustPrefix("128.0.0.0/1"), Interface: "RoarTun", Metric: DefaultTunnelMetric},
		},
		Held: []Change{{Before: Entry{Destination: mustPrefix("192.168.1.0/24"), Interface: "Ethernet"}, After: Entry{Destination: mustPrefix("192.168.1.0/24"), Interface: "RoarTun"}}},
	}
	if err := WriteJournal(path, journal); err != nil {
		t.Fatalf("writing the journal: %v", err)
	}
	report, err := CleanJournal(context.Background(), system, path)
	if err != nil {
		t.Fatalf("recovering: %v", err)
	}
	if !report.Found {
		t.Fatal("the recovery did not see the journal")
	}
	if report.RemovedRoutes != 2 || report.RevertedTakeovers != 1 {
		t.Fatalf("recovery removed %d routes and %d takeovers, want 2 and 1", report.RemovedRoutes, report.RevertedTakeovers)
	}
	if len(system.deleted) != 2 {
		t.Fatalf("the system saw %d deletions, want 2", len(system.deleted))
	}
	if len(system.reverted) != 1 {
		t.Fatalf("the system saw %d reverts, want 1", len(system.reverted))
	}
	// Reverse order: the last installed route is the first removed.
	if system.deleted[0].Destination != mustPrefix("128.0.0.0/1") {
		t.Fatalf("the first deletion was %s, want the last added route", system.deleted[0].Destination)
	}
	if _, found, _ := LoadJournal(path); found {
		t.Fatal("a completed recovery left the journal behind")
	}
}

// TestCleanJournalKeepsTheRecordWhenARouteCannotBeRemoved is the honest failure:
// a recovery that could not remove everything names what failed and keeps the
// record so a later run retries.
func TestCleanJournalKeepsTheRecordWhenARouteCannotBeRemoved(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	system.failDel = func(entry Entry) error { return errors.New("access denied") }
	path := filepath.Join(t.TempDir(), "routes.json")
	journal := Journal{Added: []Entry{{Destination: mustPrefix("0.0.0.0/1"), Interface: "RoarTun"}}}
	if err := WriteJournal(path, journal); err != nil {
		t.Fatal(err)
	}
	report, err := CleanJournal(context.Background(), system, path)
	if err == nil {
		t.Fatal("a recovery that removed nothing must report the failure")
	}
	if len(report.Failures) != 1 {
		t.Fatalf("the report names %d failures, want 1", len(report.Failures))
	}
	if _, found, _ := LoadJournal(path); !found {
		t.Fatal("a failed recovery must keep the journal for a retry")
	}
}

// TestCleanJournalWithNothingToDo is the common case: no journal, no failure.
func TestCleanJournalWithNothingToDo(t *testing.T) {
	system := &recordingSystem{table: defaultTable()}
	report, err := CleanJournal(context.Background(), system, filepath.Join(t.TempDir(), "absent.json"))
	if err != nil {
		t.Fatalf("recovering with no journal: %v", err)
	}
	if report.Found {
		t.Fatal("a recovery with no journal reported that it found one")
	}
	if len(system.deleted) != 0 {
		t.Fatal("a recovery with no journal touched the routing table")
	}
}

// TestCleanJournalWithdrawsTheInterceptionRule proves a platform that exposes a
// rule cleaner has it invoked, which is the cosmetic state the design says a
// recovery should also clear.
func TestCleanJournalWithdrawsTheInterceptionRule(t *testing.T) {
	system := &ruleCleaningSystem{recordingSystem: &recordingSystem{table: defaultTable()}}
	path := filepath.Join(t.TempDir(), "routes.json")
	if err := WriteJournal(path, Journal{Added: []Entry{{Destination: mustPrefix("0.0.0.0/1"), Interface: "RoarTun"}}}); err != nil {
		t.Fatal(err)
	}
	report, err := CleanJournal(context.Background(), system, path)
	if err != nil {
		t.Fatalf("recovering: %v", err)
	}
	if !system.cleaned {
		t.Fatal("the interception rule was not withdrawn")
	}
	if !report.RuleRemoved {
		t.Fatal("the report does not record that the rule was withdrawn")
	}
}

// ruleCleaningSystem is a system that also implements RuleCleaner.
type ruleCleaningSystem struct {
	*recordingSystem
	cleaned bool
}

func (s *ruleCleaningSystem) CleanRules(context.Context) error {
	s.cleaned = true
	return nil
}
