//go:build linux

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"roar.app/prowl/internal/httpstack"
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

// helperBinaryPath is where the packages and the AppImage's setup place the
// root-owned helper (`install --copy-to`). It is outside /opt/Roar so the
// service survives the app being replaced, and so the AppImage — whose files
// live on a FUSE mount that disappears — has somewhere durable to run from.
const helperBinaryPath = "/usr/lib/roar/roar-prowl"

// unitCapabilities is exactly what the daemon exercises:
//
//   - CAP_NET_ADMIN creates the TUN device and changes routes.
//   - CAP_NET_RAW opens the AF_PACKET socket of the device capture source.
//   - CAP_CHOWN hands the control socket to the install group after Listen.
//   - CAP_SYS_PTRACE and CAP_DAC_READ_SEARCH let process attribution read
//     another account's /proc/<pid>/fd and /proc/<pid>/exe: even uid 0 is
//     refused both once the bounding set drops them, and without them every
//     flow from another account's process would be unattributed.
//
// CAP_BPF and CAP_PERFMON are absent because the eBPF attribution feed they
// would serve is not implemented (status.md §4M.4); a capability granted before
// the code that uses it is privilege the daemon does not need.
const unitCapabilities = "CAP_NET_ADMIN CAP_NET_RAW CAP_CHOWN CAP_SYS_PTRACE CAP_DAC_READ_SEARCH"

// systemdUnit renders the unit file. The directives are chosen for what the
// daemon actually does, not copied from a template:
//
//   - The capabilities are unitCapabilities, and nothing else.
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
	// GODEBUG is read before main: it enables RFC 8441 WebSockets in the
	// HTTP/2 server, which nothing later in the process can.
	builder.WriteString("Environment=GODEBUG=" + httpstack.ExtendedConnectGODEBUG + "\n")
	builder.WriteString("Restart=on-failure\n")
	builder.WriteString("RestartSec=2\n")
	builder.WriteString("NoNewPrivileges=true\n")
	builder.WriteString("CapabilityBoundingSet=" + unitCapabilities + "\n")
	builder.WriteString("AmbientCapabilities=" + unitCapabilities + "\n")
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
// its access also holds as ordinary group membership (the per-uid ACL is what
// makes it immediate). It is a membership change to an existing account, which
// is why the installer does it explicitly and prints what it changed rather
// than doing it silently at daemon start.
func addAccountToInstallGroup(install Install, stdout io.Writer) error {
	for _, uid := range install.PeerUIDs {
		account, err := accountForUID(uid)
		if err != nil {
			return fmt.Errorf("resolving uid %d: %w", uid, err)
		}
		if _, err := runCommand("usermod", "--append", "--groups", installGroup, account.Username); err != nil {
			return fmt.Errorf("adding %s to the %s group: %w", account.Username, installGroup, err)
		}
		fmt.Fprintf(stdout, "Added %s to the %s group.\n", account.Username, installGroup)
	}
	return nil
}

// ensureInstallGroup creates the helper's system group when it is missing.
func ensureInstallGroup() error {
	if _, err := lookupGroupID(installGroup); err == nil {
		return nil
	}
	if _, err := runCommand("groupadd", "--system", installGroup); err != nil {
		return fmt.Errorf("creating the %s group: %w", installGroup, err)
	}
	return nil
}

// installGroupGID resolves the install group's gid. groupadd writes
// /etc/group, which the pure-Go group reader parses, so that lookup is
// authoritative here.
func installGroupGID() (int, error) {
	return lookupGroupID(installGroup)
}

// reportImmediateAccess checks that each admitted uid holds its ACL grant on
// the token, and says plainly when it does not, because that account then
// reaches the helper only after signing in again.
func reportImmediateAccess(install Install, stdout io.Writer) {
	if len(install.PeerUIDs) == 0 {
		return
	}
	granted, err := readACLUsers(install.TokenPath)
	for _, uid := range install.PeerUIDs {
		if err == nil && granted[uid]&0o4 != 0 {
			continue
		}
		fmt.Fprintf(stdout, "Note: uid %d reaches the helper through the %s group, which takes effect at its next sign-in (this filesystem did not accept a per-account grant).\n", uid, installGroup)
	}
}

// installService writes the unit, creates the group and starts the service.
func installService(target *Install, start bool, stdout io.Writer) error {
	if !isRoot() {
		return errors.New("installing the service needs root: run this command with sudo")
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
	// The group exists now, so the token can be handed to it.
	if err := secureToken(install); err != nil {
		return err
	}
	reportImmediateAccess(install, stdout)
	unit := systemdUnit(install)
	if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", unitPath, err)
	}
	fmt.Fprintf(stdout, "Wrote %s (%s, nothing else).\n", unitPath, unitCapabilities)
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

// stopService stops the unit and leaves it installed and enabled.
func stopService(stdout io.Writer) error {
	if !isRoot() {
		return errors.New("stopping the service needs root: run this command with sudo")
	}
	if _, err := os.Stat(unitPath); errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(stdout, "%s is not installed.\n", unitName)
		return nil
	}
	if _, err := runCommand("systemctl", "stop", unitName); err != nil {
		return fmt.Errorf("stopping %s: %w", unitName, err)
	}
	return nil
}
