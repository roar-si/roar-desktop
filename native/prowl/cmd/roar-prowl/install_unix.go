//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

// installGroup is the Unix group that owns the socket and token. It exists so a
// normal app process can reach the endpoint without being root: the socket is
// 0660 root:<group> and the token is 0640 root:<group>, and membership in the
// group is what distinguishes Roar's app from every other local account.
const installGroup = "roar-prowl"

// isRoot reports whether this process may change the service.
func isRoot() bool { return os.Geteuid() == 0 }

// logFileFor is where the daemon's stderr goes when the service manager does not
// capture it. macOS's launchd writes it to a file; on Linux systemd's journal
// already holds it, and this returns the empty string so nothing duplicates it.
func logFileFor(stateDir string) string {
	if runtime.GOOS == "darwin" {
		return filepath.Join(stateDir, "prowl.log")
	}
	return ""
}

// runCommand runs a system tool with fixed arguments and returns its combined
// output. Nothing here takes a shell: the arguments are built from paths this
// process chose, so a path with a space is the only hostile input a local
// administrator could produce.
func runCommand(name string, args ...string) (string, error) {
	command := exec.Command(name, args...)
	output, err := command.CombinedOutput()
	if err != nil {
		trimmed := strings.TrimSpace(string(output))
		if trimmed != "" {
			return trimmed, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, trimmed)
		}
		return "", fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return strings.TrimSpace(string(output)), nil
}

// lookupGroupID resolves a group name.
func lookupGroupID(name string) (int, error) {
	group, err := user.LookupGroup(name)
	if err != nil {
		return -1, err
	}
	value, err := strconv.Atoi(group.Gid)
	if err != nil {
		return -1, fmt.Errorf("the group %s has a non-numeric id %q", name, group.Gid)
	}
	return value, nil
}

// accountForUID resolves a uid to its account.
func accountForUID(uid uint32) (*user.User, error) {
	return user.LookupId(strconv.FormatUint(uint64(uid), 10))
}

// tokenGroup is the group that may read the token: the install group when the
// installer created it, otherwise the first admitted account's primary group.
// The daemon is root and reads the file regardless; the group is for the app.
func tokenGroup(install Install) (int, error) {
	if group, err := lookupGroupID(installGroup); err == nil {
		return group, nil
	}
	if len(install.PeerUIDs) > 0 {
		account, err := accountForUID(install.PeerUIDs[0])
		if err != nil {
			return -1, fmt.Errorf("resolving uid %d: %w", install.PeerUIDs[0], err)
		}
		group, err := strconv.Atoi(account.Gid)
		if err != nil {
			return -1, fmt.Errorf("%s has a non-numeric primary group %q", account.Username, account.Gid)
		}
		return group, nil
	}
	if len(install.PeerGroups) > 0 {
		return int(install.PeerGroups[0]), nil
	}
	return -1, errors.New("the install names no account that could read the token")
}

// secureStateDir makes the state directory traversable so the app can reach the
// token, and owned by root so a non-root process cannot replace it.
func secureStateDir(install Install) error {
	if err := os.Chmod(install.StateDir, 0o755); err != nil {
		return fmt.Errorf("setting the mode on %s: %w", install.StateDir, err)
	}
	return os.Chown(install.StateDir, 0, 0)
}

// secureCaptureDir keeps captures to the daemon. A person reads them through the
// control channel, which applies the flow's masking; a file on disk that any
// local account could open would bypass that.
func secureCaptureDir(install Install) error {
	if install.CaptureDir == "" {
		return nil
	}
	if err := os.Chmod(install.CaptureDir, 0o700); err != nil {
		return fmt.Errorf("setting the mode on %s: %w", install.CaptureDir, err)
	}
	return os.Chown(install.CaptureDir, 0, 0)
}

// secureToken gives the token to root and the install group at 0640. That is the
// only shape that is both readable by the app and unreadable by every other
// local account: 0600 would lock the app out, and 0644 would publish it.
func secureToken(install Install) error {
	if install.TokenPath == "" {
		return nil
	}
	group, err := tokenGroup(install)
	if err != nil {
		return err
	}
	if err := os.Chown(install.TokenPath, 0, group); err != nil {
		return fmt.Errorf("setting the owner of %s: %w", install.TokenPath, err)
	}
	return os.Chmod(install.TokenPath, 0o640)
}

// ensureInstallGroup creates the helper's group when it is missing. It does not
// add members: macOS resolves group membership through Directory Services, and
// each platform's installer decides whether to change an account's groups.
func ensureInstallGroup() error {
	if _, err := lookupGroupID(installGroup); err == nil {
		return nil
	}
	if _, err := runCommand("groupadd", "--system", installGroup); err != nil {
		return fmt.Errorf("creating the %s group: %w", installGroup, err)
	}
	return nil
}

// chownSocket hands the control socket to root and the install group. Listen
// creates it with the right mode but as the daemon's own group, which is root's;
// without this the app's account would fail the socket's own permission check
// before the token was ever read.
func chownSocket(path string, install Install) error {
	group, err := tokenGroup(install)
	if err != nil {
		return err
	}
	if err := os.Chown(path, 0, group); err != nil {
		return fmt.Errorf("handing %s to group %d: %w", path, group, err)
	}
	return os.Chmod(path, 0o660)
}

// statUIDGID reads a file's owner, for the daemon's startup report.
func statUIDGID(path string) (uid int, gid int, err error) {
	info, err := os.Lstat(path)
	if err != nil {
		return -1, -1, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return -1, -1, errors.New("this platform does not report a file's owner")
	}
	return int(stat.Uid), int(stat.Gid), nil
}
