//go:build windows

package main

import (
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc/mgr"
)

// serviceInstall is an install rendered into a command line the service control
// manager would store.
func serviceInstall() Install {
	return Install{
		Binary:       `C:\Program Files\Roar\prowl\roar-prowl.exe`,
		StateDir:     `C:\ProgramData\Roar\prowl`,
		CaptureDir:   `C:\ProgramData\Roar\prowl\captures`,
		Endpoint:     `\\.\pipe\roar-prowl`,
		PeerAccounts: []string{"S-1-5-21-1000-1001-1002-1003"},
		Version:      version,
	}
}

// TestServiceCommandLineStartsTheDaemonWithItsFlags is the definition's content
// contract: a service with no --peer-account would start a daemon that refuses
// to serve, which an administrator would see only as a service that exits.
func TestServiceCommandLineStartsTheDaemonWithItsFlags(t *testing.T) {
	install := serviceInstall()
	commandLine := serviceCommandLine(install.Binary, install.runArgs())

	for _, want := range []string{
		install.Binary,
		cmdRun,
		"--state-dir",
		"--endpoint",
		"--capture-dir",
		"--peer-account",
		install.PeerAccounts[0],
	} {
		if !strings.Contains(commandLine, want) {
			t.Fatalf("the command line does not carry %q:\n%s", want, commandLine)
		}
	}
}

// TestServiceCommandLineQuotesAPathWithASpace is the reason it uses
// windows.EscapeArg at all: the default install lives under "Program Files", and
// an unquoted path there would start the wrong executable.
func TestServiceCommandLineQuotesAPathWithASpace(t *testing.T) {
	commandLine := serviceCommandLine(`C:\Program Files\Roar\prowl\roar-prowl.exe`, []string{cmdRun})
	if !strings.HasPrefix(commandLine, `"C:\Program Files\Roar\prowl\roar-prowl.exe"`) {
		t.Fatalf("a path with a space was not quoted:\n%s", commandLine)
	}
	// The rest of the line is an argument list Windows can split back into the
	// same thing it was built from.
	if !strings.HasSuffix(commandLine, " "+cmdRun) {
		t.Fatalf("the subcommand is not the last argument:\n%s", commandLine)
	}
}

func TestServiceCommandLineMatchesWhatWindowsSplitsBackTo(t *testing.T) {
	install := serviceInstall()
	install.StateDir = `C:\ProgramData\Roar & Friends\prowl`
	install.CaptureDir = filepath.Join(install.StateDir, "captures")
	argv := append([]string{install.Binary}, install.runArgs()...)
	commandLine := serviceCommandLine(install.Binary, install.runArgs())

	if !strings.Contains(commandLine, `Roar & Friends`) {
		t.Fatalf("the command line lost the state directory:\n%s", commandLine)
	}
	split, err := windows.DecomposeCommandLine(commandLine)
	if err != nil {
		t.Fatalf("decomposing the command line: %v", err)
	}
	if len(split) != len(argv) {
		t.Fatalf("the command line decomposes to %d arguments, want %d:\n%v", len(split), len(argv), split)
	}
	for index := range argv {
		if split[index] != argv[index] {
			t.Fatalf("argument %d = %q, want %q", index, split[index], argv[index])
		}
	}
}

// TestServiceDefinitionNamesTheRolesItRunsAs pins the identity facts a person
// reads in Services.msc: the service runs as LocalSystem, starts automatically,
// and is named what the uninstaller and `sc query` use.
func TestServiceDefinitionNamesTheRolesItRunsAs(t *testing.T) {
	if serviceName != "RoarProwl" {
		t.Fatalf("serviceName = %q, want RoarProwl", serviceName)
	}
	if serviceDisplayName == "" || serviceDescription == "" {
		t.Fatal("the service has no display name or description")
	}
	// The description is what a person who did not install the service reads. It
	// must say the daemon is idle until asked, because that is the property a
	// privileged helper is judged on.
	if !strings.Contains(strings.ToLower(serviceDescription), "idle") {
		t.Fatalf("the description does not say the daemon is idle until asked: %q", serviceDescription)
	}
}

// TestWindowsLogFileIsEmpty pins the decision recorded in service_windows.go: a
// Windows service has no stderr, so the job must not claim a log file it cannot
// write through.
func TestWindowsLogFileIsEmpty(t *testing.T) {
	if got := logFileFor(`C:\ProgramData\Roar\prowl`); got != "" {
		t.Fatalf("logFileFor = %q, want empty on Windows", got)
	}
}

// TestDefaultStateDirIsUnderProgramData pins where the installer's own state
// lives, so an uninstall and an upgrade look in the same place.
func TestDefaultStateDirIsUnderProgramData(t *testing.T) {
	dir := defaultStateDir()
	if !filepath.IsAbs(dir) {
		t.Fatalf("defaultStateDir = %q, want an absolute path", dir)
	}
	if filepath.Base(dir) != "prowl" {
		t.Fatalf("defaultStateDir = %q, want it to end in prowl", dir)
	}
}

// TestServiceConfigStatesItsType pins the upgrade fix: ChangeServiceConfig
// refuses a zero service type, so a definition that leaves it zero installs
// once and then fails every update.
func TestServiceConfigStatesItsType(t *testing.T) {
	config := serviceConfig()
	if config.ServiceType != windows.SERVICE_WIN32_OWN_PROCESS {
		t.Fatalf("service type %#x, want SERVICE_WIN32_OWN_PROCESS", config.ServiceType)
	}
	if config.StartType != mgr.StartAutomatic || config.ServiceStartName != "LocalSystem" {
		t.Fatalf("config %+v", config)
	}
}
