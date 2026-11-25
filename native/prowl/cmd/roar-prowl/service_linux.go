//go:build linux

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

// unitName is systemd's name for the helper. It is lower-case and hyphenated
// because that is the form systemd unit names take. It is deliberately not
// serviceName: that constant is the Windows service manager's name (RoarProwl),
// and no Linux component ever refers to the unit by it.
const unitName = "roar-prowl.service"

// unitPath is where systemd finds the helper's unit. It is a path under /etc
// rather than /usr/lib because the installer, not a package manager, owns it.
const unitPath = "/etc/systemd/system/" + unitName

// defaultStateDir is the daemon's state on Linux.
func defaultStateDir() string { return "/var/lib/roar-prowl" }

// systemdUnit renders the unit file. The directives are chosen for what the
// daemon actually does, not copied from a template:
//
//   - CAP_NET_ADMIN is what creating a TUN device and changing routes requires.
//     CAP_CHOWN is what handing the control socket to the install group requires
//     after Listen creates it. CAP_NET_RAW, CAP_BPF and CAP_PERFMON are
//     deliberately absent: the packet-capture and eBPF sources that will need
//     them do not exist yet, and granting a capability before the code that uses
//     it is privilege the daemon does not need to hold.
//   - ProtectSystem=strict makes everything read-only except the paths below, so
//     a defect in the daemon cannot rewrite the system's configuration.
//   - ReadWritePaths names exactly the state directory and /run, where the
//     control socket lives.
//   - Restart=on-failure rather than always: a clean exit is a person's decision
//     (uninstall, or a stop), and restarting through it would fight them.
func systemdUnit(install Install) string {
	var builder strings.Builder
	builder.WriteString("[Unit]\n")
	builder.WriteString("Description=Roar network helper\n")
	// After the network is up, so the daemon can see an interface, but before the
	// user's services, so the socket exists when the app starts.
	builder.WriteString("After=network-pre.target\n")
	builder.WriteString("Wants=network-pre.target\n")
	builder.WriteString("\n[Service]\n")
	builder.WriteString("Type=simple\n")
	builder.WriteString("ExecStart=" + quoteExec(append([]string{install.Binary}, install.runArgs()...)) + "\n")
	builder.WriteString("Restart=on-failure\n")
	builder.WriteString("RestartSec=2\n")
	builder.WriteString("NoNewPrivileges=true\n")
	builder.WriteString("CapabilityBoundingSet=CAP_NET_ADMIN CAP_CHOWN\n")
	builder.WriteString("AmbientCapabilities=CAP_NET_ADMIN CAP_CHOWN\n")
	builder.WriteString("ProtectSystem=strict\n")
	builder.WriteString("ProtectHome=true\n")
	builder.WriteString("PrivateTmp=true\n")
	builder.WriteString("ProtectKernelTunables=true\n")
	builder.WriteString("ProtectKernelModules=true\n")
	builder.WriteString("ProtectControlGroups=true\n")
	builder.WriteString("RestrictSUIDSGID=true\n")
	builder.WriteString("LockPersonality=true\n")
	builder.WriteString("ReadWritePaths=" + install.StateDir + " /run\n")
	builder.WriteString("StandardOutput=journal\n")
	builder.WriteString("StandardError=journal\n")
	builder.WriteString("SyslogIdentifier=roar-prowl\n")
	builder.WriteString("\n[Install]\n")
	builder.WriteString("WantedBy=multi-user.target\n")
	return builder.String()
}

// quoteExec renders an argv for a systemd ExecStart line. systemd splits on
// whitespace unless arguments are quoted, and a path may contain a space.
func quoteExec(argv []string) string {
	quoted := make([]string, 0, len(argv))
	for _, arg := range argv {
		quoted = append(quoted, quoteSystemdArg(arg))
	}
	return strings.Join(quoted, " ")
}

// quoteSystemdArg quotes one argument the way systemd's parser expects.
func quoteSystemdArg(arg string) string {
	if arg != "" && !strings.ContainsAny(arg, " \t\n\"'\\") {
		return arg
	}
	var builder strings.Builder
	builder.WriteByte('"')
	for _, r := range arg {
		switch r {
		case '"', '\\':
			builder.WriteByte('\\')
			builder.WriteRune(r)
		case '\n':
			builder.WriteString("\\n")
		default:
			builder.WriteRune(r)
		}
	}
	builder.WriteByte('"')
	return builder.String()
}

// addAccountToInstallGroup puts each admitted account in the helper's group, so
// a normal app process can open a 0660 socket and read a 0640 token without
// being root. It is a membership change to an existing account, which is why the
// installer does it explicitly and prints what it changed rather than doing it
// silently at daemon start.
func addAccountToInstallGroup(install Install, stdout io.Writer) error {
	for _, uid := range install.PeerUIDs {
		account, err := accountForUID(uid)
		if err != nil {
			return fmt.Errorf("resolving uid %d: %w", uid, err)
		}
		if _, err := runCommand("usermod", "--append", "--groups", installGroup, account.Username); err != nil {
			return fmt.Errorf("adding %s to the %s group: %w", account.Username, installGroup, err)
		}
		fmt.Fprintf(stdout, "Added %s to the %s group; they must sign in again for it to take effect.\n", account.Username, installGroup)
	}
	return nil
}

// installService writes the unit, creates the group and starts the service.
func installService(install Install, start bool, stdout io.Writer) error {
	if !isRoot() {
		return errors.New("installing the service needs root: run this command with sudo")
	}
	if err := ensureInstallGroup(); err != nil {
		return err
	}
	if err := addAccountToInstallGroup(install, stdout); err != nil {
		return err
	}
	// The group exists now, so the token can be handed to it.
	if err := secureToken(install); err != nil {
		return err
	}
	unit := systemdUnit(install)
	if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", unitPath, err)
	}
	fmt.Fprintf(stdout, "Wrote %s (CAP_NET_ADMIN and CAP_CHOWN, nothing else).\n", unitPath)
	if _, err := runCommand("systemctl", "daemon-reload"); err != nil {
		return fmt.Errorf("reloading systemd: %w", err)
	}
	if _, err := runCommand("systemctl", "enable", unitName); err != nil {
		return fmt.Errorf("enabling %s: %w", unitName, err)
	}
	if !start {
		fmt.Fprintf(stdout, "Enabled %s. It will start at the next boot.\n", unitName)
		return nil
	}
	if _, err := runCommand("systemctl", "restart", unitName); err != nil {
		return fmt.Errorf("starting %s: %w", unitName, err)
	}
	fmt.Fprintf(stdout, "Started %s. It runs at every boot and stays idle until the app connects.\n", unitName)
	return nil
}

// uninstallService stops and disables the unit, removes it, and deletes the
// token. It never touches the network: interception is off before this runs,
// because the daemon's owner is the one asking for it.
func uninstallService(install Install, purge bool, stdout io.Writer) error {
	if !isRoot() {
		return errors.New("removing the service needs root: run this command with sudo")
	}
	// A unit that is not installed is not an error: uninstall is the command a
	// person runs when they are not sure what state the machine is in.
	if _, err := os.Stat(unitPath); err == nil {
		_, _ = runCommand("systemctl", "stop", unitName)
		_, _ = runCommand("systemctl", "disable", unitName)
		if err := os.Remove(unitPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("removing %s: %w", unitPath, err)
		}
		if _, err := runCommand("systemctl", "daemon-reload"); err != nil {
			return fmt.Errorf("reloading systemd: %w", err)
		}
		fmt.Fprintf(stdout, "Removed %s.\n", unitPath)
	}
	// The socket goes whether or not the unit did: a leftover socket is what
	// makes a later install think a daemon is running.
	if err := os.Remove(install.Endpoint); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("removing %s: %w", install.Endpoint, err)
	}
	if err := removeInstallState(install, purge); err != nil {
		return err
	}
	return nil
}
