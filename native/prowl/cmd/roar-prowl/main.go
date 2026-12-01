// Command roar-prowl is Roar's privileged network helper.
//
// It is the data plane: it opens the tunnel, installs the route set, terminates
// and forwards traffic, and reports flows to the control plane over an
// authenticated local channel. The Electron app is the control plane and the
// only thing that asks it to start; the helper runs idle at boot and does
// nothing on the network until it is told to.
//
// Subcommands:
//
//	run        serve the control channel (console, or under the service manager)
//	install    create the token, state directory and service definition
//	uninstall  stop and remove the service, token and capture directory
//	doctor     report what is wrong, from this machine and from the daemon
//	trust      place or remove Roar's authority in the machine-wide store
//	version    print the build
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"roar.app/prowl/internal/wire"
)

// startTime is when this process began, reported in the handshake so the
// control plane can tell a restarted daemon from one that has been idle.
var startTime = time.Now()

// shutdownBudget bounds the teardown that restores the machine. It is generous
// because a shutdown is exactly when a half-removed route set must not be left
// behind, and it is finite because a wedged daemon must still exit.
const shutdownBudget = 30 * time.Second

// errHelp means the command's own usage was requested, which is a success
// rather than a usage error.
var errHelp = errors.New("the command's usage was requested")

// version is the build's version. The release build sets it with
// -ldflags "-X main.version=..."; a source build says "dev", which is what the
// handshake reports so a mismatched helper is visible rather than guessed.
var version = "dev"

// commit is the source revision, when the build knows it.
var commit = ""

// Subcommands, spelled once so usage and dispatch cannot drift apart.
const (
	cmdRun       = "run"
	cmdInstall   = "install"
	cmdUninstall = "uninstall"
	cmdDoctor    = "doctor"
	cmdTrust     = "trust"
	cmdVersion   = "version"
)

// Exit codes. They are the CLI's contract with the installer and with CI: a
// deployment script distinguishes "the machine is misconfigured" from "the
// command was wrong", so the values are fixed rather than incidental.
const (
	exitOK      = 0
	exitFailure = 1
	exitUsage   = 2
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

// run is main's body, separated so tests drive the real dispatch without
// replacing the process.
func run(args []string, stdout, stderr io.Writer) int {
	// --result-file copies everything the command prints into a file. It is for
	// an elevated run started by the app: the platform's elevation prompt (UAC's
	// RunAs in particular) cannot hand the elevated process's output back, and a
	// failure the person cannot read is a failure they cannot fix.
	if len(args) >= 2 && args[0] == "--result-file" {
		file, err := os.OpenFile(args[1], os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if err != nil {
			fmt.Fprintf(stderr, "roar-prowl: opening the result file: %v\n", err)
			return exitFailure
		}
		defer file.Close()
		shared := &lockedWriter{w: file}
		code := run(args[2:], io.MultiWriter(stdout, shared), io.MultiWriter(stderr, shared))
		fmt.Fprintf(shared, "exit %d\n", code)
		return code
	}
	if len(args) == 0 {
		usage(stderr)
		return exitUsage
	}
	command := args[0]
	rest := args[1:]

	// --help and --version are accepted before the subcommand, because that is
	// where people put them.
	switch command {
	case "-h", "--help", "help":
		usage(stdout)
		return exitOK
	case "-v", "--version":
		command = cmdVersion
		rest = nil
	}

	switch command {
	case cmdVersion:
		printVersion(stdout)
		return exitOK
	case cmdRun:
		return runServe(rest, stdout, stderr)
	case cmdInstall:
		return installCommand(rest, stdout, stderr)
	case cmdUninstall:
		return uninstallCommand(rest, stdout, stderr)
	case cmdDoctor:
		return doctorCommand(rest, stdout, stderr)
	case cmdTrust:
		return trustCommand(rest, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "roar-prowl: unknown command %q\n\n", command)
		usage(stderr)
		return exitUsage
	}
}

// usage prints the command list and the flags people actually need.
func usage(w io.Writer) {
	fmt.Fprint(w, `roar-prowl — Roar's privileged network helper

Usage:
  roar-prowl run        Serve the control channel.
  roar-prowl install    Create the token, state directory and service.
  roar-prowl uninstall  Stop and remove the service, then its state.
  roar-prowl doctor     Report what is wrong, locally and in the daemon.
  roar-prowl trust      Place or remove Roar's authority machine-wide.
  roar-prowl version    Print this build's version.

  --result-file <path> before the command also writes its output to <path>.

Run "roar-prowl <command> --help" for that command's flags.

The helper is installed once, by an administrator, and runs idle at boot. It
does not touch the network until the Roar app asks it to start interception.
`)
}

// printVersion writes the build identity. The protocol number is included
// because a helper is correct or not relative to the app that will connect, and
// that is the fact a support report needs.
func printVersion(w io.Writer) {
	line := fmt.Sprintf("roar-prowl %s", version)
	if commit != "" {
		line += " (" + commit + ")"
	}
	fmt.Fprintf(w, "%s\ncontrol protocol %d\n%s/%s\n", line, wire.ProtocolVersion, runtime.GOOS, runtime.GOARCH)
}

// newLogger builds the diagnostic logger. The helper logs to stderr, which the
// service manager captures: systemd sends it to the journal and launchd writes
// it to a file. A Windows service has no stderr, which is why the control
// channel's status and doctor are the supported diagnostics there.
func newLogger(w io.Writer, level string, format string) (*slog.Logger, error) {
	var parsed slog.Level
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "", "info":
		parsed = slog.LevelInfo
	case "debug":
		parsed = slog.LevelDebug
	case "warn", "warning":
		parsed = slog.LevelWarn
	case "error":
		parsed = slog.LevelError
	default:
		return nil, fmt.Errorf("unknown log level %q: use debug, info, warn or error", level)
	}
	options := &slog.HandlerOptions{Level: parsed}
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "", "text":
		return slog.New(slog.NewTextHandler(w, options)), nil
	case "json":
		return slog.New(slog.NewJSONHandler(w, options)), nil
	default:
		return nil, fmt.Errorf("unknown log format %q: use text or json", format)
	}
}

// parseFlags parses one command's flags with a consistent error shape. A
// requested usage is returned as errHelp so the caller can exit 0, while a
// malformed invocation is an ordinary error the caller maps to exitUsage. The
// distinction matters to a wrapper script that tells a typo from a broken
// machine by the exit code.
func parseFlags(set *flag.FlagSet, args []string, stderr io.Writer) error {
	set.SetOutput(stderr)
	set.Usage = func() {
		fmt.Fprintf(stderr, "Usage: roar-prowl %s [flags]\n\n", set.Name())
		set.PrintDefaults()
	}
	if err := set.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return errHelp
		}
		return err
	}
	if set.NArg() != 0 {
		fmt.Fprintf(stderr, "roar-prowl %s: unexpected argument %q\n", set.Name(), set.Arg(0))
		set.Usage()
		return fmt.Errorf("unexpected argument %q", set.Arg(0))
	}
	return nil
}

// lockedWriter serialises the two streams that share a result file.
type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}
