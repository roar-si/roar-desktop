package main

import (
	"bytes"
	"errors"
	"flag"
	"strings"
	"testing"

	"roar.app/prowl/internal/wire"
)

/* ───────────── Dispatch ───────────── */

func TestRunWithNoArgsPrintsUsageAndFails(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run(nil, &stdout, &stderr); code != exitUsage {
		t.Fatalf("exit = %d, want %d", code, exitUsage)
	}
	if stdout.Len() != 0 {
		t.Fatalf("stdout = %q, want empty", stdout.String())
	}
	if !strings.Contains(stderr.String(), "roar-prowl run") {
		t.Fatalf("stderr does not list the commands:\n%s", stderr.String())
	}
}

func TestHelpGoesToStdoutAndSucceeds(t *testing.T) {
	for _, spelling := range []string{"-h", "--help", "help"} {
		t.Run(spelling, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := run([]string{spelling}, &stdout, &stderr); code != exitOK {
				t.Fatalf("%s exit = %d, want %d", spelling, code, exitOK)
			}
			// Help is what was asked for, so it is output, not an error.
			if !strings.Contains(stdout.String(), "roar-prowl doctor") {
				t.Fatalf("stdout does not list the commands:\n%s", stdout.String())
			}
			if stderr.Len() != 0 {
				t.Fatalf("stderr = %q, want empty", stderr.String())
			}
		})
	}
}

func TestVersionReportsTheProtocolAndTarget(t *testing.T) {
	for _, spelling := range []string{"version", "-v", "--version"} {
		t.Run(spelling, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := run([]string{spelling}, &stdout, &stderr); code != exitOK {
				t.Fatalf("%s exit = %d, want %d", spelling, code, exitOK)
			}
			output := stdout.String()
			if !strings.Contains(output, "roar-prowl "+version) {
				t.Fatalf("stdout does not name the build:\n%s", output)
			}
			if !strings.Contains(output, "control protocol "+itoa(wire.ProtocolVersion)) {
				t.Fatalf("stdout does not name the protocol:\n%s", output)
			}
			if stderr.Len() != 0 {
				t.Fatalf("stderr = %q, want empty", stderr.String())
			}
		})
	}
}

func TestUnknownCommandIsAUsageError(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"frobnicate"}, &stdout, &stderr); code != exitUsage {
		t.Fatalf("exit = %d, want %d", code, exitUsage)
	}
	if !strings.Contains(stderr.String(), `unknown command "frobnicate"`) {
		t.Fatalf("stderr does not name the command:\n%s", stderr.String())
	}
}

// TestCommandHelpIsNotAUsageError pins the CLI contract the installer relies on:
// a requested usage exits 0, while a malformed invocation exits 2. A wrapper
// script tells "help me" from "you typed it wrong" by that difference.
func TestCommandHelpIsNotAUsageError(t *testing.T) {
	for _, command := range []string{cmdRun, cmdInstall, cmdUninstall, cmdDoctor} {
		t.Run(command, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := run([]string{command, "-h"}, &stdout, &stderr); code != exitOK {
				t.Fatalf("%s -h exit = %d, want %d", command, code, exitOK)
			}
			if !strings.Contains(stderr.String(), "Usage: roar-prowl "+command) {
				t.Fatalf("%s -h did not print its usage:\n%s", command, stderr.String())
			}
		})
	}
}

func TestCommandRejectsAnUnknownFlag(t *testing.T) {
	for _, command := range []string{cmdRun, cmdInstall, cmdUninstall, cmdDoctor} {
		t.Run(command, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := run([]string{command, "--not-a-flag"}, &stdout, &stderr); code != exitUsage {
				t.Fatalf("%s --not-a-flag exit = %d, want %d", command, code, exitUsage)
			}
			if !strings.Contains(stderr.String(), "not-a-flag") {
				t.Fatalf("stderr does not name the flag:\n%s", stderr.String())
			}
		})
	}
}

// TestInstallWithoutAPeerFailsBeforeTouchingTheMachine proves the peer policy is
// a precondition, not a warning: an endpoint admitting nobody in particular is
// refused at argument resolution, before any directory or service is written.
func TestInstallWithoutAPeerFailsBeforeTouchingTheMachine(t *testing.T) {
	var stdout, stderr bytes.Buffer
	stateDir := t.TempDir()
	// On Unix the install group is admitted by default (--peer-install-group);
	// turning it off is what leaves the endpoint admitting nobody.
	code := run([]string{cmdInstall, "--state-dir", stateDir, "--peer-install-group=false"}, &stdout, &stderr)
	if code != exitFailure {
		t.Fatalf("exit = %d, want %d", code, exitFailure)
	}
	if !strings.Contains(stderr.String(), "no account is allowed to use the control channel") {
		t.Fatalf("stderr does not explain the refusal:\n%s", stderr.String())
	}
}

func TestDoctorReportsAMissingStateDirectory(t *testing.T) {
	var stdout, stderr bytes.Buffer
	stateDir := joinTemp(t, "absent-state")
	code := run([]string{cmdDoctor, "--json", "--state-dir", stateDir, "--endpoint", testEndpoint(t)}, &stdout, &stderr)
	if code != exitFailure {
		t.Fatalf("exit = %d, want %d", code, exitFailure)
	}
	report := decodeDoctorReport(t, stdout.Bytes())
	if report.OK {
		t.Fatal("a doctor run with no state directory reported ok")
	}
	if state := checkByID(report.Checks, "state"); state == nil || state.Status != checkFailed {
		t.Fatalf("the state check did not fail: %+v", report.Checks)
	}
	// The daemon half must still be reported: one missing directory must not stop
	// the rest of the diagnosis.
	if checkByID(report.Checks, "daemon") == nil {
		t.Fatalf("the daemon check is missing: %+v", report.Checks)
	}
}

/* ───────────── Logging and flags ───────────── */

func TestNewLoggerRejectsUnknownSettings(t *testing.T) {
	cases := []struct{ level, format string }{
		{"verbose", "text"},
		{"info", "yaml"},
	}
	for _, c := range cases {
		var buffer bytes.Buffer
		if _, err := newLogger(&buffer, c.level, c.format); err == nil {
			t.Fatalf("newLogger(%q, %q) succeeded", c.level, c.format)
		}
	}
	for _, c := range []struct{ level, format string }{
		{"", ""}, {"debug", "json"}, {"warn", "text"}, {"WARNING", "TEXT"}, {"error", "json"},
	} {
		var buffer bytes.Buffer
		if _, err := newLogger(&buffer, c.level, c.format); err != nil {
			t.Fatalf("newLogger(%q, %q): %v", c.level, c.format, err)
		}
	}
}

func TestParseFlagsDistinguishesHelpFromAMistake(t *testing.T) {
	newSet := func() *flag.FlagSet {
		set := flag.NewFlagSet("probe", flag.ContinueOnError)
		set.Bool("ok", false, "a flag")
		return set
	}
	var stderr bytes.Buffer

	if err := parseFlags(newSet(), []string{"-h"}, &stderr); !errors.Is(err, errHelp) {
		t.Fatalf("parseFlags(-h) = %v, want errHelp", err)
	}
	if err := parseFlags(newSet(), []string{"--not-a-flag"}, &stderr); err == nil || errors.Is(err, errHelp) {
		t.Fatalf("parseFlags(--not-a-flag) = %v, want an ordinary error", err)
	}
	// A positional argument is never valid: this command takes flags only.
	stderr.Reset()
	if err := parseFlags(newSet(), []string{"extra"}, &stderr); err == nil || errors.Is(err, errHelp) {
		t.Fatalf("parseFlags(extra) = %v, want an ordinary error", err)
	}
	if !strings.Contains(stderr.String(), `unexpected argument "extra"`) {
		t.Fatalf("stderr does not name the argument:\n%s", stderr.String())
	}
	if err := parseFlags(newSet(), []string{"--ok"}, &stderr); err != nil {
		t.Fatalf("parseFlags(--ok): %v", err)
	}
}
