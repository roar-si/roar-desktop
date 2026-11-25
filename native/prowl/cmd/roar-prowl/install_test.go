package main

import (
	"path/filepath"
	"strings"
	"testing"
)

/* ───────────── runArgs ───────────── */

// TestRunArgsCarriesEverythingTheDaemonNeeds is the service definition's content
// contract: the daemon must not have to discover its endpoint, its state or who
// it admits at run time, because an administrator reading the definition has to
// be able to see exactly what it grants.
func TestRunArgsCarriesEverythingTheDaemonNeeds(t *testing.T) {
	install := Install{
		Binary:       filepath.Join(string(filepath.Separator), "usr", "lib", "roar", "roar-prowl"),
		StateDir:     filepath.Join(string(filepath.Separator), "var", "lib", "roar-prowl"),
		CaptureDir:   filepath.Join(string(filepath.Separator), "var", "lib", "roar-prowl", "captures"),
		Endpoint:     filepath.Join(string(filepath.Separator), "run", "roar-prowl.sock"),
		PeerUIDs:     []uint32{1000, 1001},
		PeerGroups:   []uint32{984},
		PeerAccounts: []string{"DOMAIN\\alice"},
		Version:      version,
	}
	args := install.runArgs()

	if len(args) == 0 || args[0] != cmdRun {
		t.Fatalf("first argument = %v, want %q", args, cmdRun)
	}
	want := [][2]string{
		{"--state-dir", install.StateDir},
		{"--endpoint", install.Endpoint},
		{"--capture-dir", install.CaptureDir},
	}
	for _, pair := range want {
		index := indexOf(args, pair[0])
		if index < 0 {
			t.Fatalf("args do not carry %s: %v", pair[0], args)
		}
		if index+1 >= len(args) || args[index+1] != pair[1] {
			t.Fatalf("%s is not followed by %q: %v", pair[0], pair[1], args)
		}
	}
	// Each peer is repeated, once per value, which is how the flag parser reads
	// a repeatable flag. A comma-joined list would silently grant nobody.
	if got := countOf(args, "--peer-uid"); got != len(install.PeerUIDs) {
		t.Fatalf("--peer-uid appears %d times, want %d: %v", got, len(install.PeerUIDs), args)
	}
	if got := countOf(args, "--peer-gid"); got != len(install.PeerGroups) {
		t.Fatalf("--peer-gid appears %d times, want %d: %v", got, len(install.PeerGroups), args)
	}
	if got := countOf(args, "--peer-account"); got != len(install.PeerAccounts) {
		t.Fatalf("--peer-account appears %d times, want %d: %v", got, len(install.PeerAccounts), args)
	}
	if account := indexOf(args, "--peer-account"); account < 0 || args[account+1] != install.PeerAccounts[0] {
		t.Fatalf("the account is not carried verbatim: %v", args)
	}
}

// TestRunArgsRoundTripsThroughTheFlagParser proves the definition the installer
// writes is a command line the daemon actually accepts. A definition that only
// looks right is exactly the failure this pins.
func TestRunArgsRoundTripsThroughTheFlagParser(t *testing.T) {
	install := Install{
		Binary:       filepath.Join(string(filepath.Separator), "opt", "roar", "roar-prowl"),
		StateDir:     filepath.Join(string(filepath.Separator), "var", "lib", "roar-prowl"),
		CaptureDir:   filepath.Join(string(filepath.Separator), "var", "lib", "roar-prowl", "captures"),
		Endpoint:     filepath.Join(string(filepath.Separator), "run", "roar-prowl.sock"),
		PeerUIDs:     []uint32{1000},
		PeerGroups:   []uint32{984},
		PeerAccounts: []string{"DOMAIN\\alice"},
	}
	args := install.runArgs()

	var config runConfig
	var peerUIDs, peerGIDs uint32List
	var peerAccounts stringList
	set := runFlagSet(&config, &peerUIDs, &peerGIDs, &peerAccounts)
	// Parse the arguments the definition carries, which are the ones after `run`.
	if err := set.Parse(args[1:]); err != nil {
		t.Fatalf("the definition's flags do not parse: %v", err)
	}
	if config.StateDir != install.StateDir {
		t.Fatalf("state dir = %q, want %q", config.StateDir, install.StateDir)
	}
	if config.Endpoint != install.Endpoint {
		t.Fatalf("endpoint = %q, want %q", config.Endpoint, install.Endpoint)
	}
	if config.CaptureDir != install.CaptureDir {
		t.Fatalf("capture dir = %q, want %q", config.CaptureDir, install.CaptureDir)
	}
	if len(peerUIDs) != 1 || peerUIDs[0] != install.PeerUIDs[0] {
		t.Fatalf("peer uids = %v, want %v", peerUIDs, install.PeerUIDs)
	}
	if len(peerGIDs) != 1 || peerGIDs[0] != install.PeerGroups[0] {
		t.Fatalf("peer gids = %v, want %v", peerGIDs, install.PeerGroups)
	}
	if len(peerAccounts) != 1 || peerAccounts[0] != install.PeerAccounts[0] {
		t.Fatalf("peer accounts = %v, want %v", peerAccounts, install.PeerAccounts)
	}
}

/* ───────────── validate ───────────── */

func TestInstallValidationRefusesBrokenInstalls(t *testing.T) {
	abs := filepath.Join(t.TempDir(), "roar-prowl")
	good := Install{
		Binary:     abs,
		StateDir:   abs,
		CaptureDir: filepath.Join(abs, "captures"),
		Endpoint:   "endpoint",
		PeerUIDs:   []uint32{1},
	}
	if err := good.validate(); err != nil {
		t.Fatalf("a valid install was refused: %v", err)
	}

	cases := []struct {
		name   string
		mutate func(*Install)
		want   string
	}{
		{"relative binary", func(i *Install) { i.Binary = "roar-prowl" }, "binary path"},
		{"empty binary", func(i *Install) { i.Binary = "" }, "binary path"},
		{"relative state dir", func(i *Install) { i.StateDir = "state" }, "state directory"},
		{"empty state dir", func(i *Install) { i.StateDir = "" }, "state directory"},
		{"empty endpoint", func(i *Install) { i.Endpoint = "" }, "control endpoint is empty"},
		{"no peers at all", func(i *Install) {
			i.PeerUIDs, i.PeerGroups, i.PeerAccounts = nil, nil, nil
		}, "no account is allowed"},
		{"capture dir outside state", func(i *Install) {
			i.CaptureDir = filepath.Join(t.TempDir(), "captures")
		}, "must be inside"},
		{"capture dir beside state", func(i *Install) {
			i.CaptureDir = abs + "-sibling"
		}, "must be inside"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			install := good
			c.mutate(&install)
			err := install.validate()
			if err == nil {
				t.Fatalf("validate accepted %+v", install)
			}
			if !strings.Contains(err.Error(), c.want) {
				t.Fatalf("error = %v, want it to mention %q", err, c.want)
			}
		})
	}
}

// TestInstallValidationAcceptsAnyPeerKind proves the peer requirement is any of
// the three, not all of them, so a platform only names the form it has.
func TestInstallValidationAcceptsAnyPeerKind(t *testing.T) {
	abs := filepath.Join(t.TempDir(), "roar-prowl")
	base := Install{Binary: abs, StateDir: abs, CaptureDir: filepath.Join(abs, "captures"), Endpoint: "endpoint"}
	cases := map[string]func(*Install){
		"uid":     func(i *Install) { i.PeerUIDs = []uint32{1000} },
		"gid":     func(i *Install) { i.PeerGroups = []uint32{984} },
		"account": func(i *Install) { i.PeerAccounts = []string{"BUILTIN\\Users"} },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			install := base
			mutate(&install)
			if err := install.validate(); err != nil {
				t.Fatalf("validate refused a %s-only install: %v", name, err)
			}
		})
	}
}

/* ───────────── within ───────────── */

func TestWithinOnlyAcceptsTheDirectoryAndItsDescendants(t *testing.T) {
	root := filepath.Join(string(filepath.Separator), "var", "lib", "roar-prowl")
	cases := []struct {
		path string
		want bool
	}{
		{root, true},
		{filepath.Join(root, "captures"), true},
		{filepath.Join(root, "captures", "2024", "a.pcapng"), true},
		{filepath.Dir(root), false},
		{root + "-sibling", false},
		{filepath.Join(string(filepath.Separator), "etc"), false},
		{filepath.Join(root, "..", "other"), false},
	}
	for _, c := range cases {
		t.Run(filepath.Base(c.path), func(t *testing.T) {
			if got := within(c.path, root); got != c.want {
				t.Fatalf("within(%q, %q) = %v, want %v", c.path, root, got, c.want)
			}
		})
	}
}

/* ───────────── Repeatable flags ───────────── */

func TestUint32ListRejectsWhatIsNotAnID(t *testing.T) {
	var list uint32List
	for _, value := range []string{"1000", " 1001 ", "4294967295"} {
		if err := list.Set(value); err != nil {
			t.Fatalf("Set(%q): %v", value, err)
		}
	}
	want := "1000,1001,4294967295"
	if got := list.String(); got != want {
		t.Fatalf("String() = %q, want %q", got, want)
	}

	for _, value := range []string{"", "   ", "-1", "4294967296", "abc", "10.5", "0x10"} {
		var fresh uint32List
		if err := fresh.Set(value); err == nil {
			t.Fatalf("Set(%q) succeeded: %v", value, fresh)
		}
	}
	// A parse failure must not append, so a bad flag cannot half-grant an
	// endpoint.
	var corrupt uint32List
	_ = corrupt.Set("1000")
	if err := corrupt.Set("nonsense"); err == nil {
		t.Fatal("a non-numeric value was accepted")
	}
	if len(corrupt) != 1 || corrupt[0] != 1000 {
		t.Fatalf("a failed Set changed the list: %v", corrupt)
	}
}

func TestUint32ListStringIsEmptyBeforeAnythingIsSet(t *testing.T) {
	var list uint32List
	if got := list.String(); got != "" {
		t.Fatalf("String() = %q, want empty", got)
	}
}

func TestStringListTrimsAndRejectsEmptyAccounts(t *testing.T) {
	var list stringList
	for _, value := range []string{" alice ", "DOMAIN\\bob", "S-1-5-21-0"} {
		if err := list.Set(value); err != nil {
			t.Fatalf("Set(%q): %v", value, err)
		}
	}
	if got, want := list.String(), "alice,DOMAIN\\bob,S-1-5-21-0"; got != want {
		t.Fatalf("String() = %q, want %q", got, want)
	}
	for _, value := range []string{"", "   "} {
		var fresh stringList
		if err := fresh.Set(value); err == nil {
			t.Fatalf("Set(%q) succeeded", value)
		}
	}
}

/* ───────────── Helpers ───────────── */

func indexOf(args []string, flag string) int {
	for index, arg := range args {
		if arg == flag {
			return index
		}
	}
	return -1
}

func countOf(args []string, flag string) int {
	count := 0
	for _, arg := range args {
		if arg == flag {
			count++
		}
	}
	return count
}
