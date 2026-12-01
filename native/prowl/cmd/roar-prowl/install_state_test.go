package main

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func writeFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// TestPolicyFileIsStrict pins the packaging-time policy's contract: what the
// staging script writes is accepted and normalised, and a file that would make
// an install admit nothing, or that carries a field this build does not know,
// is refused rather than half-applied.
func TestPolicyFileIsStrict(t *testing.T) {
	dir := t.TempDir()
	good := writeFile(t, dir, "good.json", `{"requirePeerSignature":true,"thumbprints":[" ab12 ","AB12","cd34"],"teamIds":["TEAM1"]}`)
	loaded, err := loadPolicyFile(good)
	if err != nil {
		t.Fatal(err)
	}
	if !loaded.RequirePeerSignature || !reflect.DeepEqual(loaded.Thumbprints, []string{"AB12", "CD34"}) || !reflect.DeepEqual(loaded.TeamIDs, []string{"TEAM1"}) {
		t.Fatalf("loaded %+v", loaded)
	}
	unsigned := writeFile(t, dir, "unsigned.json", `{"requirePeerSignature":false}`)
	if loaded, err := loadPolicyFile(unsigned); err != nil || loaded.RequirePeerSignature {
		t.Fatalf("an unsigned build's policy: %+v, %v", loaded, err)
	}
	for name, content := range map[string]string{
		"requires with no identity": `{"requirePeerSignature":true}`,
		"an unknown field":          `{"requirePeerSignature":false,"admitEveryone":true}`,
		"not JSON":                  `requirePeerSignature=true`,
	} {
		path := writeFile(t, dir, strings.ReplaceAll(name, " ", "-")+".json", content)
		if _, err := loadPolicyFile(path); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
	if _, err := loadPolicyFile(filepath.Join(dir, "missing.json")); err == nil {
		t.Fatal("a missing policy file was accepted")
	}
	large := writeFile(t, dir, "large.json", `{"thumbprints":["`+strings.Repeat("A", maxPolicyFile)+`"]}`)
	if _, err := loadPolicyFile(large); err == nil {
		t.Fatal("an oversized policy file was accepted")
	}
}

// TestReinstallNeverDropsAPeer is why the record exists: the second account to
// run setup, or an upgrade run by a different administrator, widens the
// install. Dropping a peer would silently cut the first account off.
func TestReinstallNeverDropsAPeer(t *testing.T) {
	install := Install{PeerUIDs: []uint32{1001}, PeerAccounts: []string{"S-1-5-4"}}
	mergePeers(&install, installRecord{PeerUIDs: []uint32{1000, 1001}, PeerGIDs: []uint32{990}, PeerAccounts: []string{"s-1-5-4", "DOMAIN\\alice"}, InstallGroup: true})
	if !reflect.DeepEqual(install.PeerUIDs, []uint32{1000, 1001}) {
		t.Fatalf("uids %v", install.PeerUIDs)
	}
	if !reflect.DeepEqual(install.PeerGroups, []uint32{990}) {
		t.Fatalf("gids %v", install.PeerGroups)
	}
	// Account names compare case-insensitively, as Windows resolves them.
	if !reflect.DeepEqual(install.PeerAccounts, []string{"S-1-5-4", "DOMAIN\\alice"}) {
		t.Fatalf("accounts %v", install.PeerAccounts)
	}
	if !install.AdmitInstallGroup {
		t.Fatal("the install group admission was dropped")
	}
}

func TestRecordRoundTripsAndKeepsItsHistory(t *testing.T) {
	dir := t.TempDir()
	first := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	record := recordFor(Install{Version: "1.0.0", Binary: "/b", PeerUIDs: []uint32{1000}}, installRecord{}, false, first)
	if err := saveRecord(dir, record); err != nil {
		t.Fatal(err)
	}
	loaded, existed, err := loadRecord(dir)
	if err != nil || !existed {
		t.Fatalf("load: %v %v", existed, err)
	}
	upgraded := recordFor(Install{Version: "1.1.0", Binary: "/b"}, loaded, true, first.Add(48*time.Hour))
	if upgraded.InstalledAt != record.InstalledAt {
		t.Fatalf("an upgrade rewrote when the install was made: %s", upgraded.InstalledAt)
	}
	if upgraded.UpdatedAt == upgraded.InstalledAt {
		t.Fatal("an upgrade did not record when it happened")
	}
	if !reflect.DeepEqual(upgraded.PriorVersions, []string{"1.0.0"}) {
		t.Fatalf("prior versions %v", upgraded.PriorVersions)
	}
	// A repair at the same version adds no history.
	repaired := recordFor(Install{Version: "1.1.0"}, upgraded, true, first.Add(72*time.Hour))
	if !reflect.DeepEqual(repaired.PriorVersions, []string{"1.0.0"}) {
		t.Fatalf("a repair changed the history: %v", repaired.PriorVersions)
	}
	if _, _, err := loadRecord(t.TempDir()); err != nil {
		t.Fatalf("no record is not an error: %v", err)
	}
	writeFile(t, dir, recordName, "{broken")
	if _, _, err := loadRecord(dir); err == nil {
		t.Fatal("a corrupt record was accepted")
	}
}

// TestResultFileCarriesTheOutputAndTheExitCode is the elevated-run contract:
// the app reads this file because it cannot read the elevated process's
// stdout, so both streams and the outcome must be in it.
func TestResultFileCarriesTheOutputAndTheExitCode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "result.txt")
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--result-file", path, "version"}, &stdout, &stderr); code != exitOK {
		t.Fatalf("version exited %d", code)
	}
	data, _ := os.ReadFile(path)
	if !strings.Contains(string(data), "roar-prowl "+version) || !strings.HasSuffix(string(data), "exit 0\n") {
		t.Fatalf("result file: %q", data)
	}
	if !strings.Contains(stdout.String(), "roar-prowl "+version) {
		t.Fatal("the console lost the output the result file got")
	}
	if code := run([]string{"--result-file", path, "no-such-command"}, &stdout, &stderr); code != exitUsage {
		t.Fatalf("an unknown command exited %d", code)
	}
	data, _ = os.ReadFile(path)
	if !strings.Contains(string(data), "unknown command") || !strings.HasSuffix(string(data), "exit 2\n") {
		t.Fatalf("the failure did not reach the result file: %q", data)
	}
}

func TestTrustCommandUsage(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"trust"}, &stdout, &stderr); code != exitUsage {
		t.Fatalf("trust with no action exited %d", code)
	}
	if code := run([]string{"trust", "bogus"}, &stdout, &stderr); code != exitUsage {
		t.Fatalf("an unknown trust action exited %d", code)
	}
	if code := run([]string{"trust", "install"}, &stdout, &stderr); code != exitUsage {
		t.Fatalf("trust install without a certificate exited %d", code)
	}
	stdout.Reset()
	if code := run([]string{"trust", "list", "--json", "--state-dir", t.TempDir()}, &stdout, &stderr); code != exitOK {
		t.Fatalf("trust list exited %d: %s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"entries": []`) {
		t.Fatalf("an empty list is not an empty JSON array: %s", stdout.String())
	}
}

func TestUninstallForUpgradeKeepsTheInstall(t *testing.T) {
	var stdout, stderr bytes.Buffer
	for _, extra := range []string{"--purge", "--remove-binary"} {
		if code := run([]string{"uninstall", "--for-upgrade", extra, "--state-dir", t.TempDir()}, &stdout, &stderr); code != exitUsage {
			t.Fatalf("--for-upgrade with %s exited %d", extra, code)
		}
	}
}
