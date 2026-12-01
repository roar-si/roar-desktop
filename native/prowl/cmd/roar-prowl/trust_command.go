package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"time"

	"roar.app/prowl/internal/trust"
)

// trustCommand places or removes Roar's certificate authority in the
// machine-wide trust store, or lists what Roar placed there.
//
//	roar-prowl trust install   --certificate <ca.pem>
//	roar-prowl trust uninstall --certificate <ca.pem>
//	roar-prowl trust list      [--json]
//
// It is a command rather than a control-channel method on purpose: a root that
// every account trusts is an administrator's decision, and the channel admits
// standard accounts. The app runs it through the platform's elevation prompt
// when the person asks for system-wide trust (internal/trust).
func trustCommand(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "Usage: roar-prowl trust <install|uninstall|list> [flags]")
		return exitUsage
	}
	action := args[0]
	switch action {
	case "-h", "--help", "help":
		fmt.Fprintln(stdout, "Usage: roar-prowl trust <install|uninstall|list> [flags]\n\n  install    place Roar's certificate authority in the machine-wide store\n  uninstall  remove it\n  list       show what Roar placed there")
		return exitOK
	case "install", "uninstall", "list":
	default:
		fmt.Fprintf(stderr, "roar-prowl trust: unknown action %q; use install, uninstall or list\n", action)
		return exitUsage
	}
	set := flag.NewFlagSet(cmdTrust+" "+action, flag.ContinueOnError)
	var certificate, stateDir string
	var asJSON bool
	set.StringVar(&certificate, "certificate", "", "the authority's PEM file (install, uninstall)")
	set.StringVar(&stateDir, "state-dir", "", "the daemon's state directory (default: the platform's)")
	set.BoolVar(&asJSON, "json", false, "print the result as JSON")
	if err := parseFlags(set, args[1:], stderr); err != nil {
		if errors.Is(err, errHelp) {
			return exitOK
		}
		return exitUsage
	}
	if stateDir == "" {
		stateDir = defaultStateDir()
	}
	stateDir, err := filepath.Abs(stateDir)
	if err != nil {
		fmt.Fprintf(stderr, "roar-prowl trust: resolving %s: %v\n", stateDir, err)
		return exitFailure
	}
	store := trust.New(stateDir)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	if action == "list" {
		entries, err := store.List(ctx)
		if err != nil {
			fmt.Fprintf(stderr, "roar-prowl trust list: %v\n", err)
			return exitFailure
		}
		if asJSON {
			return writeJSON(stdout, stderr, map[string]any{"entries": nonNil(entries)})
		}
		if len(entries) == 0 {
			fmt.Fprintln(stdout, "Roar has not placed a certificate authority in the machine-wide store.")
			return exitOK
		}
		for _, entry := range entries {
			state := "present"
			if !entry.Present {
				state = "missing from the store"
			}
			fmt.Fprintf(stdout, "%s  %s  %s (%s)\n", entry.Thumbprint, entry.Store, entry.Subject, state)
		}
		return exitOK
	}

	if certificate == "" {
		fmt.Fprintf(stderr, "roar-prowl trust %s: --certificate is required\n", action)
		return exitUsage
	}
	if !isElevated() {
		fmt.Fprintf(stderr, "roar-prowl trust %s: changing the machine-wide trust store needs administrator rights: run this command elevated\n", action)
		return exitFailure
	}
	parsed, err := trust.ParseFile(certificate)
	if err != nil {
		fmt.Fprintf(stderr, "roar-prowl trust %s: %v\n", action, err)
		return exitFailure
	}
	var entry trust.Entry
	if action == "install" {
		entry, err = store.Install(ctx, parsed)
	} else {
		entry, err = store.Uninstall(ctx, parsed)
	}
	if err != nil {
		fmt.Fprintf(stderr, "roar-prowl trust %s: %v\n", action, err)
		return exitFailure
	}
	if asJSON {
		return writeJSON(stdout, stderr, entry)
	}
	if action == "install" {
		fmt.Fprintf(stdout, "Every account on this machine now trusts %s (%s), in %s.\n", entry.Subject, entry.Thumbprint, entry.Store)
	} else {
		fmt.Fprintf(stdout, "Removed %s (%s) from %s.\n", entry.Subject, entry.Thumbprint, entry.Store)
	}
	return exitOK
}

func writeJSON(stdout, stderr io.Writer, value any) int {
	encoder := json.NewEncoder(stdout)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(value); err != nil {
		fmt.Fprintf(stderr, "roar-prowl: writing JSON: %v\n", err)
		return exitFailure
	}
	return exitOK
}

func nonNil(entries []trust.Entry) []trust.Entry {
	if entries == nil {
		return []trust.Entry{}
	}
	return entries
}
