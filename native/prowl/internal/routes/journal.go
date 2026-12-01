package routes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// A crashed daemon cannot run its own teardown: the process is gone before Stop
// restores the routing table, so the route set it installed outlives it. That is
// exactly the state the design treats as dangerous — routes whose tunnel no
// longer exists blackhole the traffic they claim — and it is what `doctor --fix`
// is for.
//
// Guessing which routes were the daemon's is not safe: after a crash the tunnel
// interface is gone, so a route through it is indistinguishable from a route
// another product installed to an adapter that has since been removed. The
// daemon therefore writes down exactly what it installed, in a Journal, before
// it reports the start as successful, and removes that record after a clean
// restore. A journal that survives a crash is a precise, reviewable list of
// routes to take back, not a heuristic.

// journalVersion is the on-disk shape. A journal written by a newer build is
// refused rather than half-understood.
const journalVersion = 1

// Journal is what the daemon installed and has not yet removed. It is written
// atomically and owner-only, beside the install token in the state directory.
type Journal struct {
	Version int `json:"version"`
	// Tunnel is the interface the daemon created when it installed the routes.
	// It is recorded for the report, not to identify the routes: the entries
	// themselves name their interfaces.
	Tunnel string `json:"tunnel,omitempty"`
	// Added are the routes installed with Add: the /1 splits, the reserved-range
	// exceptions and any LAN prefix that had no machine route to take over.
	Added []Entry `json:"added"`
	// Held are the prefixes the daemon took over. Reverting one restores the
	// machine's own route rather than deleting the prefix outright.
	Held []Change `json:"held"`
}

// CleanupReport says what a recovery actually removed. The caller reports it
// rather than assuming; an empty journal found after a clean stop is normal and
// is not an error.
type CleanupReport struct {
	// Found is whether a journal existed, which is what distinguishes "nothing
	// to do" from "a crashed run left state behind".
	Found bool `json:"found"`
	// RemovedRoutes counts the Add entries deleted.
	RemovedRoutes int `json:"removedRoutes"`
	// RevertedTakeovers counts the prefixes handed back to the machine.
	RevertedTakeovers int `json:"revertedTakeovers"`
	// RuleRemoved records that a platform's interception rule was withdrawn.
	RuleRemoved bool `json:"ruleRemoved"`
	// Failures names every route that could not be removed. A non-empty list
	// means the journal is kept so a later run can try again.
	Failures []string `json:"failures,omitempty"`
}

// journalMaxBytes bounds the file a recovery reads. A real journal is a handful
// of routes; anything larger is not one, and reading it unbounded would make a
// support command allocate whatever a corrupted file claims.
const journalMaxBytes = 1 << 20

// WriteJournal records what is installed, atomically, so a crash during the
// write cannot leave a half-written list a recovery would act on. An existing
// journal is replaced: Apply refuses to run twice, so there is never more than
// one live route set per manager.
func WriteJournal(path string, journal Journal) error {
	if path == "" {
		return errors.New("routes: a journal path is required")
	}
	journal.Version = journalVersion
	encoded, err := json.MarshalIndent(journal, "", "  ")
	if err != nil {
		return fmt.Errorf("routes: encoding the route journal: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return fmt.Errorf("routes: creating the journal directory: %w", err)
	}
	// Write beside the target and rename, which is atomic on every platform this
	// daemon supports: a reader sees the old file or the new one, never a partial
	// one.
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, append(encoded, '\n'), 0o600); err != nil {
		return fmt.Errorf("routes: writing the route journal: %w", err)
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("routes: installing the route journal: %w", err)
	}
	return nil
}

// LoadJournal reads the journal. A missing file is not an error: it is the
// normal state of a machine that never crashed. found says which.
func LoadJournal(path string) (journal Journal, found bool, err error) {
	if path == "" {
		return Journal{}, false, nil
	}
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Journal{}, false, nil
		}
		return Journal{}, false, fmt.Errorf("routes: reading the route journal: %w", err)
	}
	if info.Size() > journalMaxBytes {
		return Journal{}, false, fmt.Errorf("routes: the route journal (%d bytes) is larger than a route set could be", info.Size())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return Journal{}, false, fmt.Errorf("routes: reading the route journal: %w", err)
	}
	if err := json.Unmarshal(raw, &journal); err != nil {
		return Journal{}, false, fmt.Errorf("routes: the route journal is not valid JSON: %w", err)
	}
	if journal.Version != journalVersion {
		return Journal{}, false, fmt.Errorf("routes: the route journal has version %d, and this build understands %d", journal.Version, journalVersion)
	}
	return journal, true, nil
}

// RemoveJournal deletes the record after a clean restore or a completed
// recovery. A journal that is already gone is success.
func RemoveJournal(path string) error {
	if path == "" {
		return nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("routes: removing the route journal: %w", err)
	}
	return nil
}

// RuleCleaner is implemented by a platform whose interception also installs a
// policy rule beside the routes. Removing it is idempotent, so a recovery calls
// it unconditionally: on a machine that never installed one it is a no-op.
type RuleCleaner interface {
	CleanRules(ctx context.Context) error
}

// CleanJournal removes exactly what a crashed run installed, using the journal
// it left behind. It is deliberately the same work Restore does, replayed from
// disk by a process that never held the routes in memory.
//
// It returns what it did. Any route that could not be removed is reported and
// the journal is kept, so a later run retries instead of silently forgetting
// routes that may still be blackholing traffic.
func CleanJournal(ctx context.Context, system System, path string) (CleanupReport, error) {
	journal, found, err := LoadJournal(path)
	if err != nil {
		return CleanupReport{}, err
	}
	if !found {
		return CleanupReport{Found: false}, nil
	}
	report := CleanupReport{Found: true}
	var failures []error
	// Reverse order, like Restore: the newest routes are the most specific, and a
	// prefix is never left pointing at neither the tunnel nor its original path.
	for index := len(journal.Added) - 1; index >= 0; index-- {
		entry := journal.Added[index]
		if err := system.Delete(ctx, entry); err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", entry, err))
			report.Failures = append(report.Failures, fmt.Sprintf("%s: %v", entry, err))
			continue
		}
		report.RemovedRoutes++
	}
	for index := len(journal.Held) - 1; index >= 0; index-- {
		change := journal.Held[index]
		if err := system.Revert(ctx, change); err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", change.After, err))
			report.Failures = append(report.Failures, fmt.Sprintf("%s: %v", change.After, err))
			continue
		}
		report.RevertedTakeovers++
	}
	// The rule outlives the routes it selected. It is inert with an empty table,
	// but a leftover rule is exactly the cosmetic state the design says a
	// recovery should remove.
	if cleaner, ok := system.(RuleCleaner); ok {
		if err := cleaner.CleanRules(ctx); err != nil {
			failures = append(failures, fmt.Errorf("withdrawing the interception rule: %w", err))
			report.Failures = append(report.Failures, fmt.Sprintf("withdrawing the interception rule: %v", err))
		} else {
			report.RuleRemoved = true
		}
	}
	if len(failures) > 0 {
		return report, fmt.Errorf("routes: recovering the routing table: %w", errors.Join(failures...))
	}
	if err := RemoveJournal(path); err != nil {
		return report, err
	}
	return report, nil
}

// recording reports whether this manager was asked to keep a journal.
func (m *Manager) recording() bool { return m.journalPath != "" }
