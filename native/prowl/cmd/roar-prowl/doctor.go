package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"roar.app/prowl/internal/control"
	"roar.app/prowl/internal/ipc"
	"roar.app/prowl/internal/routes"
	"roar.app/prowl/internal/wire"
)

// doctorTimeout bounds the whole remote conversation. A daemon that accepts the
// connection and then stops answering must not hang a support command.
const doctorTimeout = 15 * time.Second

// doctorReport is the machine-readable form of `roar-prowl doctor`. It is a
// documented shape rather than an accident of printing: the installer's
// post-install step and CI both read it with `--json`.
type doctorReport struct {
	OK       bool   `json:"ok"`
	Version  string `json:"version"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	Endpoint string `json:"endpoint"`
	StateDir string `json:"stateDir"`
	Token    string `json:"tokenPath"`
	// Daemon is what the running daemon said, or absent when nothing answered.
	Daemon *daemonReport     `json:"daemon,omitempty"`
	Status *ipc.StatusResult `json:"status,omitempty"`
	Checks []ipc.DoctorCheck `json:"checks"`
	// Fix is the route recovery `--fix` ran, or absent when it was not asked for.
	Fix       *fixReport `json:"fix,omitempty"`
	Connected bool       `json:"daemonConnected"`
}

// fixReport is what a `--fix` run removed. It is separate from the checks so CI
// can read the counts without parsing prose.
type fixReport struct {
	JournalPath       string   `json:"journalPath"`
	StaleJournal      bool     `json:"staleJournal"`
	RemovedRoutes     int      `json:"removedRoutes"`
	RevertedTakeovers int      `json:"revertedTakeovers"`
	RuleRemoved       bool     `json:"ruleRemoved"`
	Failures          []string `json:"failures,omitempty"`
	SkippedReason     string   `json:"skippedReason,omitempty"`
}

// daemonReport is the daemon's identity and its own health report.
type daemonReport struct {
	Hello  ipc.HelloResult  `json:"hello"`
	Doctor ipc.DoctorResult `json:"doctor"`
}

// doctorOptions are the flags `doctor` accepts.
type doctorOptions struct {
	stateDir  string
	endpoint  string
	tokenPath string
	asJSON    bool
	// fix asks doctor to remove the route state a crashed run left behind.
	fix bool
}

// doctorCommand checks this machine and, when it is running, the daemon. It
// reports every check it managed to run even when an earlier one failed,
// because the useful support report is the whole picture rather than the first
// thing that went wrong.
func doctorCommand(args []string, stdout, stderr io.Writer) int {
	var options doctorOptions
	set := flag.NewFlagSet(cmdDoctor, flag.ContinueOnError)
	set.StringVar(&options.stateDir, "state-dir", "", "the daemon's state directory (default: the platform's)")
	set.StringVar(&options.endpoint, "endpoint", "", "the control endpoint (default: the platform's)")
	set.StringVar(&options.tokenPath, "token-file", "", "the install token (default: <state-dir>/token)")
	set.BoolVar(&options.asJSON, "json", false, "print the report as JSON")
	set.BoolVar(&options.fix, "fix", false, "remove the routes a crashed daemon left behind (needs an administrator)")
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
	if absolute, err := filepath.Abs(stateDir); err == nil {
		stateDir = absolute
	}
	endpoint := options.endpoint
	if endpoint == "" {
		endpoint = control.DefaultEndpoint()
	}
	tokenPath := options.tokenPath
	if tokenPath == "" {
		tokenPath = control.TokenPath(stateDir)
	}

	report := doctorReport{
		Version:  version,
		Platform: ipc.ThisPlatform(),
		Arch:     runtime.GOARCH,
		Endpoint: endpoint,
		StateDir: stateDir,
		Token:    tokenPath,
	}
	install := Install{
		StateDir:  stateDir,
		TokenPath: tokenPath,
		Endpoint:  endpoint,
		Version:   version,
	}
	report.Checks = append(report.Checks, checkStateDir(stateDir))
	report.Checks = append(report.Checks, checkService(install))

	token, tokenErr := control.LoadToken(tokenPath)
	if tokenErr != nil {
		report.Checks = append(report.Checks, tokenCheckFailure(tokenPath, tokenErr))
	} else {
		report.Checks = append(report.Checks, ipc.DoctorCheck{
			ID:      "token",
			Status:  ipc.CheckOK,
			Message: "The install token is present and readable.",
		})
	}
	report.Checks = append(report.Checks, runRemoteChecks(context.Background(), endpoint, token, &report))
	// `--fix` is deliberately local: the daemon that would have done the restore
	// is the one that crashed, so the recovery runs in this process, against the
	// journal the daemon wrote before it installed the routes.
	if options.fix {
		report.Fix = runRouteRepair(stateDir, report.Connected)
		report.Checks = append(report.Checks, routeRepairCheck(*report.Fix))
	}

	report.OK = true
	for _, check := range report.Checks {
		if check.Status == ipc.CheckFailed {
			report.OK = false
		}
	}
	if options.asJSON {
		encoded, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			fmt.Fprintf(stderr, "roar-prowl doctor: encoding the report: %v\n", err)
			return exitFailure
		}
		fmt.Fprintf(stdout, "%s\n", encoded)
	} else {
		printDoctorReport(stdout, report)
	}
	if !report.OK {
		return exitFailure
	}
	return exitOK
}

// journalName is the crash-recovery record the daemon writes beside its token.
// doctor and the daemon must agree on it, so it is spelled once.
const journalName = "routes.json"

// runRouteRepair removes the routes a crashed run left behind, using the journal
// the daemon wrote before it installed them. A daemon that is running owns its
// routes and is never touched: repairing a live interception would tear it down
// behind the app's back.
func runRouteRepair(stateDir string, daemonConnected bool) *fixReport {
	path := filepath.Join(stateDir, journalName)
	if daemonConnected {
		return &fixReport{JournalPath: path, SkippedReason: "the daemon is running, so its routes are live and are left alone"}
	}
	report, err := routes.CleanJournal(context.Background(), routes.NewSystem(), path)
	result := &fixReport{
		JournalPath:       path,
		StaleJournal:      report.Found,
		RemovedRoutes:     report.RemovedRoutes,
		RevertedTakeovers: report.RevertedTakeovers,
		RuleRemoved:       report.RuleRemoved,
		Failures:          report.Failures,
	}
	if err != nil && len(report.Failures) == 0 {
		// A journal that could not be read is a failure to report, not a silent
		// "nothing to do".
		result.Failures = []string{err.Error()}
	}
	return result
}

// routeRepairCheck renders a fix report as a doctor check. A successful repair
// is an OK check; a skipped one is a warning, because the caller asked for a
// repair that could not run.
func routeRepairCheck(report fixReport) ipc.DoctorCheck {
	switch {
	case report.SkippedReason != "":
		return ipc.DoctorCheck{
			ID:      "routes",
			Status:  ipc.CheckWarning,
			Message: report.SkippedReason + ".",
			Fix:     "Stop interception from the app first, then run `roar-prowl doctor --fix`.",
		}
	case len(report.Failures) > 0:
		return ipc.DoctorCheck{
			ID:      "routes",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("Recovered %d route(s) and %d takeover(s), but %d could not be removed: %s.", report.RemovedRoutes, report.RevertedTakeovers, len(report.Failures), strings.Join(report.Failures, "; ")),
			Fix:     "Run this command as an administrator. The journal is kept so a later run can finish the job.",
		}
	case !report.StaleJournal:
		return ipc.DoctorCheck{
			ID:      "routes",
			Status:  ipc.CheckOK,
			Message: "The routing table holds no leftover state from a crashed daemon.",
		}
	default:
		return ipc.DoctorCheck{
			ID:      "routes",
			Status:  ipc.CheckOK,
			Message: fmt.Sprintf("Removed %d route(s) and restored %d takeover(s) a crashed daemon left behind.", report.RemovedRoutes, report.RevertedTakeovers),
		}
	}
}

// checkStateDir verifies the directory the daemon keeps its token and captures
// in. A world-writable one is reported rather than fixed: replacing a
// permission an administrator chose is a decision, not a repair.
func checkStateDir(stateDir string) ipc.DoctorCheck {
	info, err := os.Stat(stateDir)
	if errors.Is(err, os.ErrNotExist) {
		return ipc.DoctorCheck{
			ID:      "state",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The state directory %s does not exist.", stateDir),
			Fix:     "Run `roar-prowl install` as an administrator. It creates the directory, the token and the service together.",
		}
	}
	if err != nil {
		return ipc.DoctorCheck{
			ID:      "state",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The state directory %s cannot be read: %v.", stateDir, err),
			Fix:     "Check the directory's permissions, or run `roar-prowl install` to recreate it.",
		}
	}
	if !info.IsDir() {
		return ipc.DoctorCheck{
			ID:      "state",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("%s is not a directory.", stateDir),
			Fix:     "Move the file out of the way and run `roar-prowl install`.",
		}
	}
	if mode := info.Mode().Perm(); mode&0o002 != 0 {
		return ipc.DoctorCheck{
			ID:      "state",
			Status:  ipc.CheckWarning,
			Message: fmt.Sprintf("The state directory %s is writable by every local account (mode %04o).", stateDir, mode),
			Fix:     "Run `roar-prowl install` again; it restores the directory's ownership and mode.",
		}
	}
	return ipc.DoctorCheck{
		ID:      "state",
		Status:  ipc.CheckOK,
		Message: fmt.Sprintf("The state directory %s is in place.", stateDir),
	}
}

// tokenCheckFailure explains why the token could not be used, since that is
// almost always the reason the app cannot connect.
func tokenCheckFailure(path string, err error) ipc.DoctorCheck {
	fix := "Run `roar-prowl install` as an administrator to rewrite the token."
	if errors.Is(err, os.ErrPermission) {
		fix = "This account cannot read the token. Add the account to the roar-prowl group (Linux, macOS), then sign in again — or run this command as root."
	}
	return ipc.DoctorCheck{
		ID:      "token",
		Status:  ipc.CheckFailed,
		Message: err.Error(),
		Fix:     fix,
	}
}

// runRemoteChecks talks to the daemon when one is running. A daemon that is not
// running is the normal state after an uninstall, so the absence is one check
// with a fix rather than an error path.
func runRemoteChecks(ctx context.Context, endpoint string, token []byte, report *doctorReport) ipc.DoctorCheck {
	dialCtx, cancel := context.WithTimeout(ctx, doctorTimeout)
	defer cancel()
	client, err := control.Dial(dialCtx, endpoint)
	if err != nil {
		if errors.Is(err, control.ErrNoListener) {
			return ipc.DoctorCheck{
				ID:      "daemon",
				Status:  ipc.CheckFailed,
				Message: fmt.Sprintf("Nothing is listening on %s.", endpoint),
				Fix:     serviceStartHint(),
			}
		}
		if errors.Is(err, os.ErrPermission) {
			return ipc.DoctorCheck{
				ID:      "daemon",
				Status:  ipc.CheckFailed,
				Message: fmt.Sprintf("This account is not allowed to open %s: %v.", endpoint, err),
				Fix:     "Add this account to the roar-prowl group (Linux, macOS) or to the endpoint's accounts on Windows, then sign in again.",
			}
		}
		return ipc.DoctorCheck{
			ID:      "daemon",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The daemon could not be reached on %s: %v.", endpoint, err),
			Fix:     "Check that the service is running, then run `roar-prowl doctor` again.",
		}
	}
	defer client.Close()

	if token == nil {
		return ipc.DoctorCheck{
			ID:      "daemon",
			Status:  ipc.CheckFailed,
			Message: "The daemon is running, but this account cannot read the install token, so the handshake was not attempted.",
			Fix:     "Run `roar-prowl doctor` as root, or add this account to the roar-prowl group and sign in again.",
		}
	}
	hello, err := client.Hello(dialCtx, string(token), version)
	if err != nil {
		return handshakeFailure(err)
	}
	report.Daemon = &daemonReport{Hello: hello}
	report.Connected = true

	report.Checks = append(report.Checks,
		ipc.DoctorCheck{
			ID:      "handshake",
			Status:  ipc.CheckOK,
			Message: fmt.Sprintf("The daemon speaks protocol %d as version %s on %s/%s.", hello.Protocol, hello.Version, hello.Platform, hello.Arch),
		})

	var status ipc.StatusResult
	if err := client.Call(dialCtx, "system.status", nil, &status); err != nil {
		return remoteFailure("status", "The daemon's status could not be read", err)
	}
	report.Status = &status

	var daemonDoctor ipc.DoctorResult
	if err := client.Call(dialCtx, "system.doctor", nil, &daemonDoctor); err != nil {
		return remoteFailure("doctor", "The daemon's own checks could not be read", err)
	}
	report.Daemon.Doctor = daemonDoctor

	statusText := ipc.CheckOK
	summary := fmt.Sprintf("The daemon is %s with %d capabilities.", status.State, len(hello.Capabilities))
	if !daemonDoctor.OK {
		statusText = ipc.CheckFailed
		summary = fmt.Sprintf("The daemon is %s, but its own checks report a problem.", status.State)
	}
	return ipc.DoctorCheck{ID: "daemon", Status: statusText, Message: summary}
}

// handshakeFailure turns a refused handshake into the check that names the
// cause, because a token mismatch and a protocol mismatch need different fixes.
func handshakeFailure(err error) ipc.DoctorCheck {
	var refusal *wire.Error
	if errors.As(err, &refusal) {
		// The typed code is on Data, not on Code: Code is the JSON-RPC code.
		code := ""
		if refusal.Data != nil {
			code = refusal.Data.Code
		}
		switch code {
		case wire.ErrPipeAuth:
			return ipc.DoctorCheck{
				ID:      "handshake",
				Status:  ipc.CheckFailed,
				Message: "The daemon rejected the install token.",
				Fix:     "The token on disk and the token the daemon loaded disagree. Run `roar-prowl install` again, then restart the service.",
			}
		case wire.ErrProtocol:
			return ipc.DoctorCheck{
				ID:      "handshake",
				Status:  ipc.CheckFailed,
				Message: refusal.Message,
				Fix:     "The app and the daemon are different versions. Install the version of Roar that matches this daemon.",
			}
		}
		return ipc.DoctorCheck{
			ID:      "handshake",
			Status:  ipc.CheckFailed,
			Message: refusal.Message,
			Fix:     "Restart the RoarProwl service and run `roar-prowl doctor` again.",
		}
	}
	return ipc.DoctorCheck{
		ID:      "handshake",
		Status:  ipc.CheckFailed,
		Message: fmt.Sprintf("The handshake failed: %v.", err),
		Fix:     "Restart the RoarProwl service and run `roar-prowl doctor` again.",
	}
}

// remoteFailure reports a method that could not be answered.
func remoteFailure(id, summary string, err error) ipc.DoctorCheck {
	var refusal *wire.Error
	if errors.As(err, &refusal) {
		return ipc.DoctorCheck{ID: id, Status: ipc.CheckFailed, Message: summary + ": " + refusal.Message, Fix: serviceStartHint()}
	}
	return ipc.DoctorCheck{ID: id, Status: ipc.CheckFailed, Message: fmt.Sprintf("%s: %v.", summary, err), Fix: serviceStartHint()}
}

// printDoctorReport writes the human-readable report. The check symbols are
// fixed-width so a column of them reads at a glance in a terminal.
func printDoctorReport(w io.Writer, report doctorReport) {
	fmt.Fprintf(w, "roar-prowl doctor\n")
	fmt.Fprintf(w, "  version    %s\n", report.Version)
	fmt.Fprintf(w, "  platform   %s/%s\n", report.Platform, report.Arch)
	fmt.Fprintf(w, "  endpoint   %s\n", report.Endpoint)
	fmt.Fprintf(w, "  state      %s\n", report.StateDir)
	fmt.Fprintf(w, "  token      %s\n\n", report.Token)

	for _, check := range report.Checks {
		fmt.Fprintf(w, "  %s  %-10s %s\n", doctorMark(check.Status), check.ID, check.Message)
		if check.Fix != "" && check.Status != ipc.CheckOK {
			fmt.Fprintf(w, "      %-10s %s\n", "", check.Fix)
		}
	}
	if report.Daemon != nil {
		for _, check := range report.Daemon.Doctor.Checks {
			fmt.Fprintf(w, "  %s  %-10s %s\n", doctorMark(check.Status), "daemon/"+check.ID, check.Message)
			if check.Fix != "" && check.Status != ipc.CheckOK {
				fmt.Fprintf(w, "      %-10s %s\n", "", check.Fix)
			}
		}
	}
	if report.Status != nil {
		fmt.Fprintln(w)
		printDaemonStatus(w, *report.Status, report.Daemon.Hello)
	}
	fmt.Fprintln(w)
	if report.OK {
		fmt.Fprintln(w, "Everything that can be checked from here is in order.")
	} else {
		fmt.Fprintln(w, "Some checks failed. Each one above names what to change.")
	}
}

// printDaemonStatus summarizes what the running daemon is doing.
func printDaemonStatus(w io.Writer, status ipc.StatusResult, hello ipc.HelloResult) {
	fmt.Fprintf(w, "  daemon     %s %s (protocol %d)\n", hello.Version, hello.Platform+"/"+hello.Arch, hello.Protocol)
	fmt.Fprintf(w, "  state      %s\n", status.State)
	if status.Interface != nil {
		fmt.Fprintf(w, "  interface  %s\n", *status.Interface)
	}
	if status.BypassInterface != nil {
		fmt.Fprintf(w, "  bypass     %s\n", *status.BypassInterface)
	}
	if len(hello.Capabilities) > 0 {
		fmt.Fprintf(w, "  capable    %s\n", strings.Join(hello.Capabilities, " "))
	}
	fmt.Fprintf(w, "  flows      %d\n", status.Flows)
	for _, diagnostic := range status.Diagnostics {
		fmt.Fprintf(w, "  note       %s\n", diagnostic)
	}
}

// doctorMark is the fixed-width symbol for a check's status.
func doctorMark(status string) string {
	switch status {
	case ipc.CheckOK:
		return "ok  "
	case ipc.CheckWarning:
		return "warn"
	default:
		return "fail"
	}
}
