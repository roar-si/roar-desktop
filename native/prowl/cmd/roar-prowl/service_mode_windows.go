//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"roar.app/prowl/internal/ipc"
)

// serviceWaitHint is how long the service manager is told a start or stop may
// take. It is the bound the manager uses to decide a hang, so it must exceed the
// daemon's own shutdown budget.
const serviceWaitHint = uint32(60_000)

// runAsService runs the daemon under the service control manager when one
// started this process. It reports handled=false when the process was started
// from a console, which is the path `roar-prowl run` takes for a foreground
// debugging run.
func runAsService(config runConfig, logger *slog.Logger) (bool, int) {
	isService, err := svc.IsWindowsService()
	if err != nil || !isService {
		return false, exitOK
	}
	handler := &serviceHandler{config: config, logger: logger}
	if err := svc.Run(serviceName, handler); err != nil {
		logger.Error("prowl: running as a service", "error", err)
		return true, exitFailure
	}
	return true, handler.exitCode()
}

// serviceHandler adapts the daemon's foreground loop to the service control
// manager's protocol: it reports starting and running, and turns a stop request
// into the cancellation the foreground loop already handles.
type serviceHandler struct {
	config runConfig
	logger *slog.Logger

	mu       sync.Mutex
	code     int
	hasCode  bool
	shutdown chan struct{}
	done     chan struct{}
}

// Execute runs the daemon until the manager asks it to stop.
func (h *serviceHandler) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending, WaitHint: serviceWaitHint}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h.shutdown = make(chan struct{})
	h.done = make(chan struct{})

	// The stop request is read on its own goroutine for the daemon's whole life:
	// the manager sends it once, and a loop that only read requests while idle
	// would miss it if the service was busy.
	accepts := svc.AcceptStop | svc.AcceptShutdown
	go h.watch(requests, status, cancel, accepts)

	ready := func() { status <- svc.Status{State: svc.Running, Accepts: accepts, WaitHint: serviceWaitHint} }
	err := serve(ctx, h.config, h.logger, ready)
	close(h.done)

	status <- svc.Status{State: svc.StopPending, WaitHint: serviceWaitHint}
	if err != nil {
		h.logger.Error("prowl: stopped", "error", err)
		h.setExitCode(exitFailure)
		return false, uint32(exitFailure)
	}
	h.setExitCode(exitOK)
	return false, uint32(exitOK)
}

// watch forwards stop requests to the daemon and keeps answering interrogations.
func (h *serviceHandler) watch(requests <-chan svc.ChangeRequest, status chan<- svc.Status, cancel context.CancelFunc, accepts svc.Accepted) {
	for request := range requests {
		switch request.Cmd {
		case svc.Interrogate:
			status <- svc.Status{State: svc.Running, Accepts: accepts, WaitHint: serviceWaitHint}
		case svc.Stop, svc.Shutdown:
			// Tell the manager the stop is in progress before cancelling, so a
			// pending teardown is not mistaken for a hang.
			status <- svc.Status{State: svc.StopPending, WaitHint: serviceWaitHint}
			cancel()
			return
		}
	}
}

// exitCode is what the process exits with once Execute returns.
func (h *serviceHandler) exitCode() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.hasCode {
		return exitOK
	}
	return h.code
}

func (h *serviceHandler) setExitCode(code int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.code = code
	h.hasCode = true
}

// isElevated reports whether this process holds an elevated token. A service
// runs as SYSTEM and is always elevated; an ordinary console is elevated only
// when it was started from an administrator prompt.
func isElevated() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

// currentAccount names the account the daemon runs as, in the domain\name form
// an administrator recognizes from the service's logon tab.
func currentAccount() string {
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		return ""
	}
	name, domain, _, err := user.User.Sid.LookupAccount("")
	if err != nil {
		return user.User.Sid.String()
	}
	if domain != "" {
		return domain + `\` + name
	}
	return name
}

// checkService reports whether the daemon's service is installed and running.
func checkService(install Install) ipc.DoctorCheck {
	manager, err := mgr.Connect()
	if err != nil {
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The service control manager could not be opened: %v.", err),
			Fix:     "Run this command from an elevated prompt.",
		}
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The %s service is not installed.", serviceName),
			Fix:     "Run `roar-prowl install --peer-account <account>` from an elevated prompt to create it.",
		}
	}
	if err != nil {
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The %s service could not be opened: %v.", serviceName, err),
			Fix:     "Run this command from an elevated prompt.",
		}
	}
	defer service.Close()
	status, err := service.Query()
	if err != nil {
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The %s service's state could not be read: %v.", serviceName, err),
			Fix:     serviceStartHint(),
		}
	}
	switch status.State {
	case svc.Running:
		return ipc.DoctorCheck{ID: "service", Status: ipc.CheckOK, Message: fmt.Sprintf("The %s service is running.", serviceName)}
	case svc.StartPending:
		return ipc.DoctorCheck{ID: "service", Status: ipc.CheckWarning, Message: fmt.Sprintf("The %s service is starting.", serviceName), Fix: serviceStartHint()}
	case svc.Stopped:
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckFailed,
			Message: fmt.Sprintf("The %s service is stopped.", serviceName),
			Fix:     serviceStartHint(),
		}
	default:
		return ipc.DoctorCheck{
			ID:      "service",
			Status:  ipc.CheckWarning,
			Message: fmt.Sprintf("The %s service is in state %d.", serviceName, status.State),
			Fix:     serviceStartHint(),
		}
	}
}

// serviceStartHint tells a person how to start the daemon on this platform.
func serviceStartHint() string {
	return "Start it with `sc start " + serviceName + "` from an elevated prompt, or run `roar-prowl install`."
}
