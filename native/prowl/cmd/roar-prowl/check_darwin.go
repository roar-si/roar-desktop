//go:build darwin

package main

import (
	"errors"
	"fmt"
	"os"
	"strings"

	"roar.app/prowl/internal/ipc"
)

// checkPlatformService inspects the plist and asks launchd whether the job is
// loaded.
func checkPlatformService(Install) ipc.DoctorCheck {
	if _, err := os.Stat(plistPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ipc.DoctorCheck{
				ID:      "service",
				Status:  ipc.CheckFailed,
				Message: fmt.Sprintf("%s is not installed.", plistPath),
				Fix:     "Run `sudo roar-prowl install --peer-uid <uid>` to create it.",
			}
		}
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("%s cannot be read: %v.", plistPath, err),
			Fix:     "Check the file's permissions, or reinstall the helper.",
		}
	}
	output, err := runCommand("launchctl", "print", "system/"+serviceLabel)
	if err != nil {
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: "The launchd job is installed but not loaded.",
			Fix:     serviceStartHint(),
		}
	}
	if strings.Contains(output, "state = running") {
		return ipc.DoctorCheck{ID: "service", Status: ipc.CheckOK, Message: "The launchd job is running."}
	}
	return ipc.DoctorCheck{
		ID:      "service",
		Status:  ipc.CheckWarning,
		Message: "The launchd job is loaded but is not running.",
		Fix:     "It starts on demand or at the next boot. Start it now with `sudo launchctl kickstart system/" + serviceLabel + "`.",
	}
}

// serviceStartHint tells a person how to start the daemon on macOS.
func serviceStartHint() string {
	return "Start it with `sudo launchctl bootstrap system " + plistPath + "`, or run `sudo roar-prowl install`."
}
