//go:build linux

package main

import (
	"path/filepath"
	"strings"
	"testing"
)

// unitInstall is an install rendered into a unit, with the paths a real install
// on this platform would have.
func unitInstall() Install {
	return Install{
		Binary:     "/usr/lib/roar/roar-prowl",
		StateDir:   "/var/lib/roar-prowl",
		CaptureDir: "/var/lib/roar-prowl/captures",
		Endpoint:   "/run/roar-prowl.sock",
		PeerUIDs:   []uint32{1000},
		PeerGroups: []uint32{984},
		Version:    version,
	}
}

// TestSystemdUnitGrantsOnlyWhatTheDaemonUses is the privilege contract. Adding a
// capability to this unit is adding it to the daemon's whole lifetime, so the
// assertion is exact rather than a subset check: CAP_NET_ADMIN for the TUN
// device and routes, CAP_NET_RAW for the AF_PACKET device capture, CAP_CHOWN to
// hand the socket to the install group, and CAP_SYS_PTRACE with
// CAP_DAC_READ_SEARCH for process attribution across accounts. Nothing is
// granted before the code that would use it exists.
func TestSystemdUnitGrantsOnlyWhatTheDaemonUses(t *testing.T) {
	unit := systemdUnit(unitInstall())
	const want = "CAP_NET_ADMIN CAP_NET_RAW CAP_CHOWN CAP_SYS_PTRACE CAP_DAC_READ_SEARCH"
	if !strings.Contains(unit, "CapabilityBoundingSet="+want+"\n") {
		t.Fatalf("the unit's bounding set is not exactly what the daemon uses:\n%s", unit)
	}
	if !strings.Contains(unit, "AmbientCapabilities="+want+"\n") {
		t.Fatalf("the unit's ambient set is not exactly what the daemon uses:\n%s", unit)
	}
	for _, forbidden := range []string{"CAP_BPF", "CAP_PERFMON", "CAP_SYS_ADMIN", "CAP_DAC_OVERRIDE", "CAP_SETUID"} {
		if strings.Contains(unit, forbidden) {
			t.Fatalf("the unit grants %s, which this build does not use:\n%s", forbidden, unit)
		}
	}
	if !strings.Contains(unit, "NoNewPrivileges=true\n") {
		t.Fatalf("the unit does not set NoNewPrivileges:\n%s", unit)
	}
}

// TestSystemdUnitRestartsOnFailureOnly is why Restart=on-failure and not always:
// a clean exit is a stop or an uninstall, and restarting through it would fight
// the person who asked for it.
func TestSystemdUnitRestartsOnFailureOnly(t *testing.T) {
	unit := systemdUnit(unitInstall())
	if !strings.Contains(unit, "Restart=on-failure\n") {
		t.Fatalf("the unit does not restart on failure:\n%s", unit)
	}
	if strings.Contains(unit, "Restart=always\n") {
		t.Fatalf("the unit restarts after a clean stop:\n%s", unit)
	}
}

// TestSystemdUnitWritesOnlyWhereItMust is the confinement contract:
// ProtectSystem=strict turns the rest of the file system read-only, and
// ReadWritePaths must name exactly the state directory and /run, where the
// socket lives, so a defect cannot rewrite the machine's configuration.
func TestSystemdUnitWritesOnlyWhereItMust(t *testing.T) {
	install := unitInstall()
	unit := systemdUnit(install)
	want := "ReadWritePaths=" + install.StateDir + " /run\n"
	if !strings.Contains(unit, want) {
		t.Fatalf("ReadWritePaths is not %q:\n%s", want, unit)
	}
	if !strings.Contains(unit, "ProtectSystem=strict\n") {
		t.Fatalf("the unit does not make the system read-only:\n%s", unit)
	}
	if !strings.Contains(unit, "ProtectHome=true\n") {
		t.Fatalf("the unit does not hide the home directories:\n%s", unit)
	}
}

// TestSystemdUnitStartsTheDaemonWithItsFlags ties the definition to the command
// line: the service must run `run` with the endpoint, state and peers, or the
// daemon would refuse to start because no account is admitted.
func TestSystemdUnitStartsTheDaemonWithItsFlags(t *testing.T) {
	install := unitInstall()
	unit := systemdUnit(install)
	line := execStartLine(unit)
	if line == "" {
		t.Fatalf("the unit has no ExecStart line:\n%s", unit)
	}
	for _, want := range []string{
		install.Binary,
		cmdRun,
		"--state-dir " + install.StateDir,
		"--endpoint " + install.Endpoint,
		"--peer-uid 1000",
		"--peer-gid 984",
	} {
		if !strings.Contains(line, want) {
			t.Fatalf("ExecStart does not carry %q:\n%s", want, line)
		}
	}
}

func TestSystemdUnitIsACompleteFile(t *testing.T) {
	unit := systemdUnit(unitInstall())
	for _, section := range []string{"[Unit]", "[Service]", "[Install]"} {
		if !strings.Contains(unit, section) {
			t.Fatalf("the unit has no %s section:\n%s", section, unit)
		}
	}
	if !strings.HasSuffix(unit, "\n") {
		t.Fatal("the unit does not end with a newline")
	}
	if !strings.Contains(unit, "WantedBy=multi-user.target\n") {
		t.Fatalf("the unit is not enabled for multi-user.target:\n%s", unit)
	}
}

// TestQuoteExecProtectsAPathWithASpace is the installer's one piece of
// argument-quoting: systemd splits ExecStart on whitespace, so an installation
// directory with a space would otherwise start the daemon with the wrong
// arguments and no error.
func TestQuoteExecProtectsAPathWithASpace(t *testing.T) {
	line := quoteExec([]string{"/opt/Roar App/roar-prowl", "run", "--state-dir", "/var/lib/roar-prowl"})
	if !strings.HasPrefix(line, `"/opt/Roar App/roar-prowl"`) {
		t.Fatalf("a path with a space was not quoted: %s", line)
	}
	if !strings.Contains(line, " run ") {
		t.Fatalf("plain arguments were quoted unnecessarily: %s", line)
	}
	// The quote and the backslash are the two characters that would let an
	// argument break out of its quoting.
	escaped := quoteExec([]string{`a"b\c`})
	if escaped != `"a\"b\\c"` {
		t.Fatalf("quoteExec(%q) = %s, want %s", `a"b\c`, escaped, `"a\"b\\c"`)
	}
}

// execStartLine returns the ExecStart directive's value, which is where the
// service's command line lives.
func execStartLine(unit string) string {
	for _, line := range strings.Split(unit, "\n") {
		if value, ok := strings.CutPrefix(line, "ExecStart="); ok {
			return value
		}
	}
	return ""
}

// TestUnitPathIsUnderEtc pins where the installer's own unit lives, so an
// uninstall and an upgrade look in the same place.
func TestUnitPathIsUnderEtc(t *testing.T) {
	if !strings.HasPrefix(unitPath, "/etc/systemd/system/") {
		t.Fatalf("unitPath = %q, want it under /etc/systemd/system", unitPath)
	}
	// The unit is named by unitName, which is systemd's spelling, not serviceName,
	// which is the Windows service manager's. Conflating the two would put a
	// capitalized name in a systemd path and break `systemctl` in practice.
	if got := filepath.Base(unitPath); got != unitName {
		t.Fatalf("unitPath = %q, want it named %s", unitPath, unitName)
	}
	if unitName != "roar-prowl.service" {
		t.Fatalf("unitName = %q, want \"roar-prowl.service\"", unitName)
	}
}
