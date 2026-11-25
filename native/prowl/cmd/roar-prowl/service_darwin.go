//go:build darwin

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

// plistPath is where launchd finds the daemon. Per-machine daemons live in
// /Library/LaunchDaemons; a LaunchAgent in ~/Library would run as the user and
// could not open the tunnel.
const plistPath = "/Library/LaunchDaemons/" + serviceLabel + ".plist"

// defaultStateDir is the daemon's state on macOS. It is under
// /Library/Application Support rather than /var/lib because that is where a
// per-machine application's persistent data belongs on this platform.
func defaultStateDir() string { return "/Library/Application Support/Roar/prowl" }

// launchdJob renders the daemon's plist. The keys are chosen for what the
// daemon does:
//
//   - RunAtLoad starts it at boot, idle, so the socket exists before the app.
//   - KeepAlive/SuccessfulExit=false restarts it after a crash but not after a
//     clean stop, so `launchctl bootout` and uninstall are respected.
//   - StandardOutPath and StandardErrorPath capture the log, because a
//     LaunchDaemon has nowhere else to put stderr.
//   - ThrottleInterval keeps a crash loop from spinning the disk.
func launchdJob(install Install) string {
	args := append([]string{install.Binary}, install.runArgs()...)
	var builder strings.Builder
	builder.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	builder.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	builder.WriteString(`<plist version="1.0">` + "\n")
	builder.WriteString("<dict>\n")
	builder.WriteString("\t<key>Label</key>\n")
	builder.WriteString("\t<string>" + xmlEscape(serviceLabel) + "</string>\n")
	builder.WriteString("\t<key>ProgramArguments</key>\n")
	builder.WriteString("\t<array>\n")
	for _, arg := range args {
		builder.WriteString("\t\t<string>" + xmlEscape(arg) + "</string>\n")
	}
	builder.WriteString("\t</array>\n")
	builder.WriteString("\t<key>RunAtLoad</key>\n\t<true/>\n")
	builder.WriteString("\t<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>\n")
	// launchd's default throttle is ten seconds; two is enough to recover from a
	// transient failure without hammering the disk.
	builder.WriteString("\t<key>ThrottleInterval</key>\n\t<integer>2</integer>\n")
	builder.WriteString("\t<key>ProcessType</key>\n\t<string>Interactive</string>\n")
	if install.LogFile != "" {
		builder.WriteString("\t<key>StandardOutPath</key>\n\t<string>" + xmlEscape(install.LogFile) + "</string>\n")
		builder.WriteString("\t<key>StandardErrorPath</key>\n\t<string>" + xmlEscape(install.LogFile) + "</string>\n")
	}
	builder.WriteString("</dict>\n</plist>\n")
	return builder.String()
}

// xmlEscape escapes the characters a plist string may not contain literally.
// Paths are the only untrusted input, and a path may legally contain '&'.
func xmlEscape(value string) string {
	var builder strings.Builder
	for _, r := range value {
		switch r {
		case '&':
			builder.WriteString("&amp;")
		case '<':
			builder.WriteString("&lt;")
		case '>':
			builder.WriteString("&gt;")
		case '"':
			builder.WriteString("&quot;")
		case '\'':
			builder.WriteString("&apos;")
		default:
			builder.WriteRune(r)
		}
	}
	return builder.String()
}

// installService writes the plist, gives the token to the install group and
// loads the daemon.
func installService(install Install, start bool, stdout io.Writer) error {
	if !isRoot() {
		return errors.New("installing the daemon needs root: run this command with sudo")
	}
	if err := ensureInstallGroup(); err != nil {
		return err
	}
	if err := secureToken(install); err != nil {
		return err
	}
	if err := os.Chmod(install.LogFile, 0o640); err != nil {
		return fmt.Errorf("preparing %s: %w", install.LogFile, err)
	}
	plist := launchdJob(install)
	if err := os.WriteFile(plistPath, []byte(plist), 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", plistPath, err)
	}
	fmt.Fprintf(stdout, "Wrote %s.\n", plistPath)
	// bootout first: loading a label that is already loaded fails, and install is
	// allowed to be a repair of an existing install.
	_, _ = runCommand("launchctl", "bootout", "system/"+serviceLabel)
	if _, err := runCommand("launchctl", "bootstrap", "system", plistPath); err != nil {
		return fmt.Errorf("loading %s: %w", plistPath, err)
	}
	if !start {
		// bootstrap already started it; a stopped daemon is a two-step choice.
		_, _ = runCommand("launchctl", "bootout", "system/"+serviceLabel)
		fmt.Fprintln(stdout, "Loaded the daemon and left it stopped.")
		return nil
	}
	fmt.Fprintln(stdout, "Loaded the daemon. It runs at every boot and stays idle until the app connects.")
	return nil
}

// uninstallService unloads and removes the daemon, then its token.
func uninstallService(install Install, purge bool, stdout io.Writer) error {
	if !isRoot() {
		return errors.New("removing the daemon needs root: run this command with sudo")
	}
	if _, err := os.Stat(plistPath); err == nil {
		_, _ = runCommand("launchctl", "bootout", "system/"+serviceLabel)
		if err := os.Remove(plistPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("removing %s: %w", plistPath, err)
		}
		fmt.Fprintf(stdout, "Removed %s.\n", plistPath)
	}
	// A socket left behind makes a later install or a doctor run believe a
	// daemon is listening.
	if err := os.Remove(install.Endpoint); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("removing %s: %w", install.Endpoint, err)
	}
	if err := removeInstallState(install, purge); err != nil {
		return err
	}
	if purge {
		if err := os.Remove(install.LogFile); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("removing %s: %w", install.LogFile, err)
		}
	}
	return nil
}
