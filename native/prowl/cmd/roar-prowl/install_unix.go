//go:build !windows

package main

import (
	"errors"
	"fmt"
	"io"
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

// runtimeHasInstallGroup is true: macOS and Linux admit the install group.
const runtimeHasInstallGroup = true

// errACLUnsupported marks a filesystem that cannot carry the per-uid grant.
// The install group still admits the account, after its next sign-in.
var errACLUnsupported = errors.New("POSIX ACLs are not supported")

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
// local account: 0600 would lock the app out, and 0644 would publish it. Each
// admitted uid is granted read on top, where the platform supports it, so an
// account the installer just admitted does not have to sign in again before
// its group membership reaches its processes.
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
	if err := os.Chmod(install.TokenPath, 0o640); err != nil {
		return err
	}
	if err := grantPeerUIDs(install.TokenPath, install.PeerUIDs, 0o4); err != nil && !errors.Is(err, errACLUnsupported) {
		return err
	}
	return nil
}

// admitInstallGroup creates the install group if needed and adds its gid to the
// peers the endpoint admits.
func admitInstallGroup(install *Install) error {
	if !install.AdmitInstallGroup {
		return nil
	}
	if err := ensureInstallGroup(); err != nil {
		return err
	}
	gid, err := lookupGroupID(installGroup)
	if err != nil {
		return fmt.Errorf("resolving the %s group: %w", installGroup, err)
	}
	install.PeerGroups = unionUint32(install.PeerGroups, []uint32{uint32(gid)})
	return nil
}

// installBinaryCopy places a root-owned copy of the helper at dst and returns
// dst. The copy is written beside the destination and renamed over it, so a
// running service keeps the inode it has and the next start gets the new one.
func installBinaryCopy(src, dst string) (string, error) {
	if !filepath.IsAbs(dst) {
		return "", fmt.Errorf("--copy-to %q is not an absolute path", dst)
	}
	if src == "" {
		executable, err := os.Executable()
		if err != nil {
			return "", fmt.Errorf("finding this executable: %w", err)
		}
		src = executable
	}
	src, err := filepath.EvalSymlinks(src)
	if err != nil {
		return "", fmt.Errorf("resolving %s: %w", src, err)
	}
	if resolved, err := filepath.EvalSymlinks(dst); err == nil && resolved == src {
		// Already running from the destination: a repair, nothing to copy.
		return dst, nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return "", fmt.Errorf("creating %s: %w", filepath.Dir(dst), err)
	}
	in, err := os.Open(src)
	if err != nil {
		return "", fmt.Errorf("opening %s: %w", src, err)
	}
	defer in.Close()
	temp := dst + ".new"
	_ = os.Remove(temp)
	out, err := os.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o755)
	if err != nil {
		return "", fmt.Errorf("creating %s: %w", temp, err)
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(temp)
		return "", fmt.Errorf("copying the helper to %s: %w", temp, err)
	}
	if err := out.Sync(); err != nil {
		out.Close()
		_ = os.Remove(temp)
		return "", fmt.Errorf("flushing %s: %w", temp, err)
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(temp)
		return "", err
	}
	if err := os.Chown(temp, 0, 0); err != nil {
		_ = os.Remove(temp)
		return "", fmt.Errorf("handing %s to root: %w", temp, err)
	}
	if err := os.Chmod(temp, 0o755); err != nil {
		_ = os.Remove(temp)
		return "", err
	}
	if err := os.Rename(temp, dst); err != nil {
		_ = os.Remove(temp)
		return "", fmt.Errorf("placing %s: %w", dst, err)
	}
	return dst, nil
}

// removeInstalledBinary deletes the installed helper copy, but only at this
// platform's helper location: the path comes from a record on disk, and an
// uninstall must not become a way to delete an arbitrary file as root.
func removeInstalledBinary(path string, stdout io.Writer) error {
	if path == "" {
		path = helperBinaryPath
	}
	if filepath.Clean(path) != helperBinaryPath {
		fmt.Fprintf(stdout, "The helper runs from %s, not %s; leaving it for its installer to remove.\n", path, helperBinaryPath)
		return nil
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("removing %s: %w", path, err)
	}
	// The directory goes too when the helper was its only file.
	_ = os.Remove(filepath.Dir(path))
	fmt.Fprintf(stdout, "Removed %s.\n", path)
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
	if err := os.Chmod(path, 0o660); err != nil {
		return err
	}
	// A socket on a filesystem without ACLs still admits the install group;
	// the daemon must start either way, and doctor reports the boundary.
	if err := grantPeerUIDs(path, install.PeerUIDs, 0o6); err != nil && !errors.Is(err, errACLUnsupported) {
		return err
	}
	return nil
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
