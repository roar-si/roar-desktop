//go:build darwin

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"roar.app/prowl/internal/httpstack"
)

// plistPath is where launchd finds the daemon. Per-machine daemons live in
// /Library/LaunchDaemons; a LaunchAgent in ~/Library would run as the user and
// could not open the tunnel.
const plistPath = "/Library/LaunchDaemons/" + serviceLabel + ".plist"

// defaultStateDir is the daemon's state on macOS. It is under
// /Library/Application Support rather than /var/lib because that is where a
// per-machine application's persistent data belongs on this platform.
func defaultStateDir() string { return "/Library/Application Support/Roar/prowl" }

// helperBinaryPath is where the package and the app's setup place the
// root-owned helper (`install --copy-to`). PrivilegedHelperTools is the
// platform's location for a daemon's executable; the copy in the app bundle is
// writable by any administrator and replaced by every app update, so the
// LaunchDaemon never runs it directly.
const helperBinaryPath = "/Library/PrivilegedHelperTools/app.roar.prowl"

// ensureInstallGroup creates the helper's group in the local Directory
// Services node. macOS has no groupadd; dseditgroup is the supported tool, and
// it assigns a free gid itself.
func ensureInstallGroup() error {
	if _, err := lookupGroupID(installGroup); err == nil {
		return nil
	}
	if _, err := runCommand("/usr/sbin/dseditgroup", "-o", "create", "-r", "Roar network helper", installGroup); err != nil {
		return fmt.Errorf("creating the %s group: %w", installGroup, err)
	}
	// The pure-Go group reader still parses /etc/group only, which a DS group
	// is not in: confirm the group through Directory Services itself, so a
	// create that did not land is an error here rather than a mystery at the
	// next lookup.
	if _, err := dsclGroupGID(installGroup); err != nil {
		return fmt.Errorf("confirming the %s group after creating it: %w", installGroup, err)
	}
	return nil
}

// installGroupGID resolves the install group's gid. The group dseditgroup
// creates lives in Directory Services, which the pure-Go group reader cannot
// see: it parses /etc/group only. Ask that file first, then dscl — the same
// record the kernel's group checks consult — before giving up.
func installGroupGID() (int, error) {
	gid, err := lookupGroupID(installGroup)
	if err == nil {
		return gid, nil
	}
	return dsclGroupGID(installGroup)
}

// dsclGroupGID resolves a group's gid through Directory Services. The pure-Go
// group reader parses /etc/group only, and a group dseditgroup creates lives
// in the local DS node, not in that file — so the install's own resolver asks
// dscl, the same record the kernel's group checks consult.
func dsclGroupGID(name string) (int, error) {
	output, err := runCommand("/usr/bin/dscl", ".", "-read", "/Groups/"+name, "PrimaryGroupID")
	if err != nil {
		return -1, err
	}
	return parsePrimaryGroupID(output)
}

// parsePrimaryGroupID reads the gid out of `dscl -read` output, whose record
// line looks like "PrimaryGroupID: 501".
func parsePrimaryGroupID(output string) (int, error) {
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "PrimaryGroupID:" {
			gid, err := strconv.Atoi(fields[1])
			if err != nil {
				return -1, fmt.Errorf("the group record's PrimaryGroupID %q is not a number", fields[1])
			}
			return gid, nil
		}
	}
	return -1, fmt.Errorf("the group record names no PrimaryGroupID")
}

// addAccountToInstallGroup puts each admitted account in the helper's group.
// macOS resolves membership at the time of each file check, so the account's
// running session reaches the socket and the token without signing in again.
func addAccountToInstallGroup(install Install, stdout io.Writer) error {
	for _, uid := range install.PeerUIDs {
		account, err := accountForUID(uid)
		if err != nil {
			return fmt.Errorf("resolving uid %d: %w", uid, err)
		}
		if _, err := runCommand("/usr/sbin/dseditgroup", "-o", "edit", "-a", account.Username, "-t", "user", installGroup); err != nil {
			return fmt.Errorf("adding %s to the %s group: %w", account.Username, installGroup, err)
		}
		fmt.Fprintf(stdout, "Added %s to the %s group.\n", account.Username, installGroup)
	}
	return nil
}

// prepareLogFile creates the daemon's log if it does not exist yet, owned by
// root and readable by the install group, so launchd can append to it.
func prepareLogFile(install Install) error {
	if install.LogFile == "" {
		return nil
	}
	file, err := os.OpenFile(install.LogFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
	if err != nil {
		return fmt.Errorf("preparing %s: %w", install.LogFile, err)
	}
	if err := file.Close(); err != nil {
		return err
	}
	group, err := tokenGroup(install)
	if err != nil {
		return err
	}
	if err := os.Chown(install.LogFile, 0, group); err != nil {
		return fmt.Errorf("preparing %s: %w", install.LogFile, err)
	}
	return os.Chmod(install.LogFile, 0o640)
}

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
	// GODEBUG is read before main: it enables RFC 8441 WebSockets in the
	// HTTP/2 server, which nothing later in the process can.
	builder.WriteString("\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>GODEBUG</key>\n\t\t<string>" + xmlEscape(httpstack.ExtendedConnectGODEBUG) + "</string>\n\t</dict>\n")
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
func installService(target *Install, start bool, stdout io.Writer) error {
	if !isRoot() {
		return errors.New("installing the daemon needs root: run this command with sudo")
	}
	if err := admitInstallGroup(target); err != nil {
		return err
	}
	install := *target
	if err := ensureInstallGroup(); err != nil {
		return err
	}
	if err := addAccountToInstallGroup(install, stdout); err != nil {
		return err
	}
	if err := secureToken(install); err != nil {
		return err
	}
	if err := prepareLogFile(install); err != nil {
		return err
	}
	plist := launchdJob(install)
	if err := os.WriteFile(plistPath, []byte(plist), 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", plistPath, err)
	}
	fmt.Fprintf(stdout, "Wrote %s.\n", plistPath)
	// bootout first: loading a label that is already loaded fails, and install is
	// allowed to be a repair of an existing install.
	_, _ = runCommand("launchctl", "bootout", "system/"+serviceLabel)
	// bootout returns before launchd has finished unloading the job, and a
	// bootstrap that lands in that window fails with status 5, as a reinstall
	// over a busy daemon once did. The label is gone when print cannot find it.
	for i := 0; i < 20; i++ {
		if _, err := runCommand("launchctl", "print", "system/"+serviceLabel); err != nil {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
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

// stopService unloads the daemon and leaves its definition in place; the
// install that follows bootstraps it again.
func stopService(stdout io.Writer) error {
	if !isRoot() {
		return errors.New("stopping the daemon needs root: run this command with sudo")
	}
	if _, err := os.Stat(plistPath); errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(stdout, "%s is not installed.\n", plistPath)
		return nil
	}
	_, _ = runCommand("launchctl", "bootout", "system/"+serviceLabel)
	return nil
}
