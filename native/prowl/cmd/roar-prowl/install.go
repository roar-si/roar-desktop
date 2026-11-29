package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/trust"
)

// serviceName is the service manager's name for the helper. It is fixed because
// the uninstaller, the installer's recovery, and an administrator's
// `systemctl`/`sc query`/`launchctl` all address it by this string.
const serviceName = "RoarProwl"

// serviceLabel is the launchd label on macOS. It is the app's bundle id plus the
// component, so a person seeing it in `launchctl list` can tell whose it is.
const serviceLabel = "app.roar.prowl"

// Install is everything an installation defines, resolved once from flags and
// the host, and then rendered into whichever service manager this platform has.
// Keeping it a value rather than a set of globals is what lets the installer's
// output be tested on a machine that never installs anything.
type Install struct {
	// Binary is the absolute path of the executable the service starts.
	Binary string
	// StateDir holds the token, the capture directory and the log.
	StateDir string
	// CaptureDir is where packet captures are written.
	CaptureDir string
	// Endpoint is the socket or pipe the app connects to.
	Endpoint string
	// PeerUIDs, PeerGroups and PeerAccounts are who the endpoint admits, in the
	// form the service names them: a Unix uid or gid, or a Windows account.
	PeerUIDs     []uint32
	PeerGroups   []uint32
	PeerAccounts []string
	// PeerSignature is the control channel's executable-signature policy. A
	// release install writes it into the service definition so the daemon verifies
	// every connecting executable; an unsigned development install leaves it off.
	PeerSignature control.SignaturePolicy
	// TokenPath is the install token's location.
	TokenPath string
	// LogFile is where the daemon's stderr goes on platforms whose service
	// manager does not capture it. Empty means the service manager does.
	LogFile string
	// Version is the build being installed, recorded in the service definition
	// so an upgrade is visible rather than inferred.
	Version string
	// AdmitInstallGroup admits the Unix install group (roar-prowl) at the
	// endpoint, alongside any named uids. The socket and token are already
	// root:roar-prowl, so the group's members passing the file check is the
	// design; admitting them at the daemon makes the two layers agree.
	AdmitInstallGroup bool
}

// runArgs is the command line the service starts the helper with: `run` plus
// the endpoint, state directory and peers it must use. Everything the daemon
// needs to be correct is written here rather than discovered at run time, so an
// administrator reading the service definition can see exactly what it admits.
func (i Install) runArgs() []string {
	args := []string{
		cmdRun,
		"--state-dir", i.StateDir,
		"--endpoint", i.Endpoint,
		"--capture-dir", i.CaptureDir,
	}
	for _, uid := range i.PeerUIDs {
		args = append(args, "--peer-uid", strconv.FormatUint(uint64(uid), 10))
	}
	for _, gid := range i.PeerGroups {
		args = append(args, "--peer-gid", strconv.FormatUint(uint64(gid), 10))
	}
	for _, account := range i.PeerAccounts {
		args = append(args, "--peer-account", account)
	}
	// The signature policy is part of what the service definition admits, so it is
	// written here rather than left for a later doctor pass to discover. An empty
	// policy writes nothing, which is what a development install produces.
	if i.PeerSignature.Require {
		args = append(args, "--require-peer-signature")
		for _, thumbprint := range i.PeerSignature.Thumbprints {
			args = append(args, "--peer-signer-thumbprint", thumbprint)
		}
		for _, team := range i.PeerSignature.TeamIDs {
			args = append(args, "--peer-signer-team-id", team)
		}
	}
	return args
}

// endpoint builds the control endpoint this install describes.
func (i Install) endpoint() control.Endpoint {
	return control.Endpoint{
		Path: i.Endpoint,
		Peers: control.PeerPolicy{
			AllowedUIDs:     append([]uint32(nil), i.PeerUIDs...),
			AllowedGIDs:     append([]uint32(nil), i.PeerGroups...),
			AllowedAccounts: append([]string(nil), i.PeerAccounts...),
		},
	}
}

// installOptions are the flags every platform's install shares.
type installOptions struct {
	binary       string
	stateDir     string
	captureDir   string
	endpoint     string
	peerUIDs     uint32List
	peerGIDs     uint32List
	peerAccounts stringList
	// peerSignature is the release signing gate: a release install names the
	// identity that signed the app, and the daemon then verifies it.
	peerSignature control.SignaturePolicy
	start         bool
	// policyFile is the packaging-time signing policy (install-policy.json).
	policyFile string
	// copyTo installs a root-owned copy of the binary at this path and points
	// the service at the copy. The macOS package, the Linux packages and the
	// AppImage's setup use it: the binary they carry lives somewhere a person
	// can write (an app bundle) or somewhere that disappears (a FUSE mount).
	copyTo string
	// installGroup admits the Unix install group; ignored on Windows.
	installGroup bool
}

// uninstallOptions are the flags uninstall shares.
type uninstallOptions struct {
	stateDir string
	// purge removes the capture directory too. Without it, uninstall leaves
	// captures alone: they are the person's data, not the install's.
	purge bool
	// forUpgrade only stops the service so its files can be replaced, leaving
	// the definition, the token and the trust in place for the install that
	// follows. The Windows installer's update path uses it.
	forUpgrade bool
	// removeBinary deletes the installed helper copy after the service is gone,
	// when it is at this platform's helper location.
	removeBinary bool
}

// installCommand resolves the install and hands it to the platform.
func installCommand(args []string, stdout, stderr io.Writer) int {
	var options installOptions
	set := flag.NewFlagSet(cmdInstall, flag.ContinueOnError)
	set.StringVar(&options.binary, "binary", "", "the helper executable to install (default: this one)")
	set.StringVar(&options.stateDir, "state-dir", "", "the daemon's state directory (default: the platform's)")
	set.StringVar(&options.captureDir, "capture-dir", "", "where captures are written (default: <state-dir>/captures)")
	set.StringVar(&options.endpoint, "endpoint", "", "the control endpoint (default: the platform's)")
	set.Var(&options.peerUIDs, "peer-uid", "a Unix uid the control endpoint admits (repeatable)")
	set.Var(&options.peerGIDs, "peer-gid", "a Unix gid the control endpoint admits (repeatable)")
	set.Var(&options.peerAccounts, "peer-account", "a Windows account the control endpoint admits (repeatable)")
	set.BoolVar(&options.peerSignature.Require, "require-peer-signature", false, "make the daemon verify every connecting executable's code signature")
	set.Var(&stringSliceFlag{values: &options.peerSignature.Thumbprints}, "peer-signer-thumbprint", "an allowed Windows signer certificate thumbprint (repeatable)")
	set.Var(&stringSliceFlag{values: &options.peerSignature.TeamIDs}, "peer-signer-team-id", "an allowed macOS signing team identifier (repeatable)")
	set.BoolVar(&options.start, "start", true, "start the service after installing it")
	set.StringVar(&options.policyFile, "policy-file", "", "the packaging-time signing policy (install-policy.json)")
	set.StringVar(&options.copyTo, "copy-to", "", "install a root-owned copy of the binary at this path and run the service from it (macOS, Linux)")
	set.BoolVar(&options.installGroup, "peer-install-group", runtimeHasInstallGroup, "admit members of the roar-prowl group (macOS, Linux)")
	if err := parseFlags(set, args, stderr); err != nil {
		if errors.Is(err, errHelp) {
			return exitOK
		}
		return exitUsage
	}
	fail := func(err error) int {
		fmt.Fprintf(stderr, "roar-prowl install: %v\n", err)
		return exitFailure
	}
	if options.policyFile != "" {
		loaded, err := loadPolicyFile(options.policyFile)
		if err != nil {
			return fail(err)
		}
		options.peerSignature.Require = options.peerSignature.Require || loaded.RequirePeerSignature
		options.peerSignature.Thumbprints = normalizeIdentities(append(options.peerSignature.Thumbprints, loaded.Thumbprints...), strings.ToUpper)
		options.peerSignature.TeamIDs = normalizeIdentities(append(options.peerSignature.TeamIDs, loaded.TeamIDs...), func(s string) string { return s })
	}
	if options.copyTo != "" {
		if !isElevated() {
			return fail(errors.New("installing the helper needs administrator rights: run this command elevated"))
		}
		copied, err := installBinaryCopy(options.binary, options.copyTo)
		if err != nil {
			return fail(err)
		}
		options.binary = copied
	}
	install, err := resolveInstall(options)
	if err != nil {
		return fail(err)
	}
	previous, existed, err := loadRecord(install.StateDir)
	if err != nil {
		return fail(err)
	}
	if existed {
		mergePeers(&install, previous)
	}
	if err := install.validate(); err != nil {
		return fail(err)
	}
	if err := prepareState(install); err != nil {
		return fail(err)
	}
	if err := installService(&install, options.start, stdout); err != nil {
		return fail(err)
	}
	if err := saveRecord(install.StateDir, recordFor(install, previous, existed, time.Now())); err != nil {
		return fail(err)
	}
	verb := "Installed"
	if existed && previous.Version != "" && previous.Version != install.Version {
		verb = fmt.Sprintf("Upgraded from %s to %s:", previous.Version, install.Version)
	}
	fmt.Fprintf(stdout, "%s %s.\n  binary:   %s\n  state:    %s\n  endpoint: %s\n  token:    %s\n",
		verb, serviceName, install.Binary, install.StateDir, install.Endpoint, install.TokenPath)
	return exitOK
}

// uninstallCommand stops and removes the service, then the install's secrets.
func uninstallCommand(args []string, stdout, stderr io.Writer) int {
	var options uninstallOptions
	set := flag.NewFlagSet(cmdUninstall, flag.ContinueOnError)
	set.StringVar(&options.stateDir, "state-dir", "", "the daemon's state directory (default: the platform's)")
	set.BoolVar(&options.purge, "purge", false, "also delete captures and the state directory")
	set.BoolVar(&options.forUpgrade, "for-upgrade", false, "only stop the service so an upgrade can replace its files; keep the definition, token and trust")
	set.BoolVar(&options.removeBinary, "remove-binary", false, "also delete the installed helper copy at this platform's helper location")
	if err := parseFlags(set, args, stderr); err != nil {
		if errors.Is(err, errHelp) {
			return exitOK
		}
		return exitUsage
	}
	stateDir := options.stateDir
	if stateDir == "" {
		stateDir = defaultStateDir()
	}
	stateDir, err := filepath.Abs(stateDir)
	if err != nil {
		fmt.Fprintf(stderr, "roar-prowl uninstall: resolving %s: %v\n", stateDir, err)
		return exitFailure
	}
	install := Install{
		StateDir:   stateDir,
		TokenPath:  control.TokenPath(stateDir),
		CaptureDir: filepath.Join(stateDir, "captures"),
		Endpoint:   control.DefaultEndpoint(),
	}
	if options.forUpgrade {
		if options.purge || options.removeBinary {
			fmt.Fprintln(stderr, "roar-prowl uninstall: --for-upgrade keeps the install; it cannot be combined with --purge or --remove-binary")
			return exitUsage
		}
		if err := stopService(stdout); err != nil {
			fmt.Fprintf(stderr, "roar-prowl uninstall: %v\n", err)
			return exitFailure
		}
		fmt.Fprintf(stdout, "Stopped %s for an upgrade; its definition, token and trust are kept.\n", serviceName)
		return exitOK
	}
	if !isElevated() {
		fmt.Fprintln(stderr, "roar-prowl uninstall: removing the helper needs administrator rights: run this command elevated")
		return exitFailure
	}
	record, _, recordErr := loadRecord(stateDir)
	// Every step runs even when an earlier one fails, so an uninstall removes
	// as much as it can; the exit code reports that something was left.
	failed := false
	if recordErr != nil {
		fmt.Fprintf(stderr, "roar-prowl uninstall: %v\n", recordErr)
		failed = true
	}
	// The service stops first: it must finish restoring the network before
	// anything it depends on is removed.
	if err := uninstallService(install, false, stdout); err != nil {
		fmt.Fprintf(stderr, "roar-prowl uninstall: %v\n", err)
		failed = true
	}
	removed, err := trust.New(stateDir).RemoveAll(context.Background())
	for _, entry := range removed {
		fmt.Fprintf(stdout, "Removed Roar's certificate authority %s from %s.\n", entry.Thumbprint, entry.Store)
	}
	if err != nil {
		fmt.Fprintf(stderr, "roar-prowl uninstall: removing the system trust: %v\n", err)
		failed = true
	}
	if err := os.Remove(recordPath(stateDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(stderr, "roar-prowl uninstall: removing %s: %v\n", recordPath(stateDir), err)
		failed = true
	}
	if options.purge {
		if err := purgeState(install); err != nil {
			fmt.Fprintf(stderr, "roar-prowl uninstall: %v\n", err)
			failed = true
		}
	}
	if options.removeBinary {
		if err := removeInstalledBinary(record.Binary, stdout); err != nil {
			fmt.Fprintf(stderr, "roar-prowl uninstall: %v\n", err)
			failed = true
		}
	}
	if failed {
		fmt.Fprintf(stderr, "roar-prowl uninstall: %s was removed incompletely; run the command again or see `roar-prowl doctor`\n", serviceName)
		return exitFailure
	}
	fmt.Fprintf(stdout, "Removed %s.\n", serviceName)
	return exitOK
}

// resolveInstall turns flags into the Install a service definition is rendered
// from, filling defaults and refusing a configuration that could not work.
func resolveInstall(options installOptions) (Install, error) {
	binary := options.binary
	if binary == "" {
		executable, err := os.Executable()
		if err != nil {
			return Install{}, fmt.Errorf("finding this executable: %w", err)
		}
		binary = executable
	}
	absolute, err := filepath.Abs(binary)
	if err != nil {
		return Install{}, fmt.Errorf("resolving %s: %w", binary, err)
	}
	info, err := os.Stat(absolute)
	if err != nil {
		return Install{}, fmt.Errorf("the binary to install is not readable: %w", err)
	}
	if info.IsDir() {
		return Install{}, fmt.Errorf("%s is a directory, not the helper binary", absolute)
	}

	stateDir := options.stateDir
	if stateDir == "" {
		stateDir = defaultStateDir()
	}
	stateDir, err = filepath.Abs(stateDir)
	if err != nil {
		return Install{}, fmt.Errorf("resolving %s: %w", stateDir, err)
	}
	endpoint := options.endpoint
	if endpoint == "" {
		endpoint = control.DefaultEndpoint()
	}
	captureDir := options.captureDir
	if captureDir == "" {
		captureDir = filepath.Join(stateDir, "captures")
	}
	captureDir, err = filepath.Abs(captureDir)
	if err != nil {
		return Install{}, fmt.Errorf("resolving %s: %w", captureDir, err)
	}

	install := Install{
		Binary:        absolute,
		StateDir:      stateDir,
		CaptureDir:    captureDir,
		Endpoint:      endpoint,
		TokenPath:     control.TokenPath(stateDir),
		PeerUIDs:      append([]uint32(nil), options.peerUIDs...),
		PeerGroups:    append([]uint32(nil), options.peerGIDs...),
		PeerAccounts:  append([]string(nil), options.peerAccounts...),
		PeerSignature: options.peerSignature,
		Version:       version,
		// The group exists only where the platform has one; Windows names
		// accounts in the pipe's ACL instead.
		AdmitInstallGroup: options.installGroup && runtimeHasInstallGroup,
	}
	install.LogFile = logFileFor(stateDir)
	return install, nil
}

// validate refuses an install that the service manager could not start. The
// peer requirement is the important one: an endpoint with no policy admits
// every account that can open the socket, which is the opposite of what the
// two-layer authentication is for.
func (i Install) validate() error {
	if i.Binary == "" || !filepath.IsAbs(i.Binary) {
		return fmt.Errorf("the binary path %q is not absolute", i.Binary)
	}
	if i.StateDir == "" || !filepath.IsAbs(i.StateDir) {
		return fmt.Errorf("the state directory %q is not absolute", i.StateDir)
	}
	if i.Endpoint == "" {
		return errors.New("the control endpoint is empty")
	}
	if len(i.PeerAccounts) == 0 && len(i.PeerUIDs) == 0 && len(i.PeerGroups) == 0 && !i.AdmitInstallGroup {
		return errors.New("no account is allowed to use the control channel: pass --peer-uid, --peer-gid or --peer-account so the endpoint admits the app and nobody else")
	}
	if i.PeerSignature.Require && len(i.PeerSignature.Thumbprints) == 0 && len(i.PeerSignature.TeamIDs) == 0 {
		return errors.New("--require-peer-signature needs at least one allowed identity: pass --peer-signer-thumbprint (Windows) or --peer-signer-team-id (macOS)")
	}
	if i.CaptureDir != "" && !within(i.CaptureDir, i.StateDir) {
		return fmt.Errorf("the capture directory %s must be inside %s, so the service's write access is the state directory and nothing else", i.CaptureDir, i.StateDir)
	}
	return nil
}

// within reports whether path is dir or inside it.
func within(path, dir string) bool {
	relative, err := filepath.Rel(dir, path)
	if err != nil {
		return false
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

// prepareState creates the daemon's state directory, its capture directory and
// its token, without clobbering a token a running install already has. Running
// it twice is a repair, not a reinstall: a token that exists and loads is left
// alone so an upgrade does not invalidate the token the app is holding.
func prepareState(install Install) error {
	if err := os.MkdirAll(install.StateDir, 0o750); err != nil {
		return fmt.Errorf("creating %s: %w", install.StateDir, err)
	}
	if err := secureStateDir(install); err != nil {
		return err
	}
	if install.CaptureDir != "" {
		if err := os.MkdirAll(install.CaptureDir, 0o750); err != nil {
			return fmt.Errorf("creating %s: %w", install.CaptureDir, err)
		}
		if err := secureCaptureDir(install); err != nil {
			return err
		}
	}
	if _, err := control.LoadToken(install.TokenPath); err == nil {
		return nil
	} else if !errors.Is(err, control.ErrTokenUnavailable) {
		return err
	}
	token, err := control.GenerateToken()
	if err != nil {
		return err
	}
	if err := control.WriteToken(install.TokenPath, token); err != nil {
		return err
	}
	return secureToken(install)
}

// removeInstallState deletes the token and, when asked, the state directory.
// The token always goes: it is the credential that would otherwise outlive the
// service it authenticated.
func removeInstallState(install Install, purge bool) error {
	if err := os.Remove(install.TokenPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("removing %s: %w", install.TokenPath, err)
	}
	if purge {
		return purgeState(install)
	}
	return nil
}

// purgeState deletes the state directory: captures, logs and records. Only an
// explicit --purge does this; captures are the person's data.
func purgeState(install Install) error {
	if err := os.RemoveAll(install.StateDir); err != nil {
		return fmt.Errorf("removing %s: %w", install.StateDir, err)
	}
	return nil
}

// uint32List collects a repeatable numeric flag.
type uint32List []uint32

func (l *uint32List) String() string {
	if l == nil || len(*l) == 0 {
		return ""
	}
	parts := make([]string, 0, len(*l))
	for _, value := range *l {
		parts = append(parts, strconv.FormatUint(uint64(value), 10))
	}
	return strings.Join(parts, ",")
}

func (l *uint32List) Set(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return errors.New("an empty id grants nobody anything")
	}
	parsed, err := strconv.ParseUint(trimmed, 10, 32)
	if err != nil {
		return fmt.Errorf("%q is not a uid or gid", value)
	}
	*l = append(*l, uint32(parsed))
	return nil
}

// stringList collects a repeatable string flag.
type stringList []string

func (l *stringList) String() string {
	if l == nil {
		return ""
	}
	return strings.Join(*l, ",")
}

func (l *stringList) Set(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return errors.New("an empty account name grants nobody anything")
	}
	*l = append(*l, trimmed)
	return nil
}
