package main

import (
	"strings"

	"roar.app/prowl/internal/httpstack"
)

// serviceEnvironment merges the GODEBUG the daemon must start with into a
// service's existing environment block: an existing GODEBUG keeps its other
// settings and gains the one it lacks, and every other variable is kept.
func serviceEnvironment(existing []string) []string {
	out := make([]string, 0, len(existing)+1)
	found := false
	for _, entry := range existing {
		name, value, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(name, "GODEBUG") {
			found = true
			if !strings.Contains(value, httpstack.ExtendedConnectGODEBUG) {
				if value != "" {
					value += ","
				}
				value += httpstack.ExtendedConnectGODEBUG
			}
			entry = name + "=" + value
		}
		out = append(out, entry)
	}
	if !found {
		out = append(out, "GODEBUG="+httpstack.ExtendedConnectGODEBUG)
	}
	return out
}
