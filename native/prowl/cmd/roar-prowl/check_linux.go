//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"

	"roar.app/prowl/internal/ipc"
)

// checkPlatformService inspects the unit file and asks systemd what it is doing.
func checkPlatformService(Install) ipc.DoctorCheck {
	if _, err := os.Stat(unitPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ipc.DoctorCheck{
				ID:      "service",
				Status:  ipc.CheckFailed,
				Message: fmt.Sprintf("%s is not installed.", unitPath),
				Fix:     "Run `sudo roar-prowl install --peer-uid <uid>` to create it.",
			}
		}
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("%s cannot be read: %v.", unitPath, err),
			Fix:     "Check the file's permissions, or reinstall the helper.",
		}
	}
	output, err := runCommand("systemctl", "is-active", "roar-prowl.service")
	switch {
	case err == nil && output == "active":
		return ipc.DoctorCheck{ID: "service", Status: ipc.CheckOK, Message: "roar-prowl.service is active."}
	case err == nil:
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("roar-prowl.service is %s.", output),
			Fix:     serviceStartHint(),
		}
	default:
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckWarning,
			Message: fmt.Sprintf("roar-prowl.service is installed, but systemd could not be asked about it: %v.", err),
			Fix:     "Run this command on a machine with systemd, or start the daemon directly with `sudo roar-prowl run`.",
		}
	}
}

// serviceStartHint tells a person how to start the daemon on Linux.
func serviceStartHint() string {
	return "Start it with `sudo systemctl start roar-prowl.service`, or run `sudo roar-prowl install`."
}
