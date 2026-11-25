//go:build !windows

package main

import (
	"log/slog"
	"os"
	"os/user"
	"strconv"

	"roar.app/prowl/internal/ipc"
)

// runAsService handles the case where a service manager started this process.
// On Unix the manager runs the daemon in the foreground and owns its lifecycle
// through signals, which serveInForeground already handles, so there is a
// separate path only on Windows.
func runAsService(runConfig, *slog.Logger) (bool, int) { return false, exitOK }

// isElevated reports whether this process may change the network. On Unix the
// service runs as root with a capability bounding set; a console run is elevated
// only when it was started as root.
func isElevated() bool { return isRoot() }

// currentAccount names the account the daemon runs as.
func currentAccount() string {
	account, err := user.Current()
	if err != nil || account.Username == "" {
		return strconv.Itoa(os.Getuid())
	}
	return account.Username
}

// checkService delegates to the platform's service manager, because the way a
// definition is inspected differs too much between systemd and launchd to share
// a body.
func checkService(install Install) ipc.DoctorCheck { return checkPlatformService(install) }
