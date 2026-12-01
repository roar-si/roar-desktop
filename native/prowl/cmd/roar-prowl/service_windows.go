//go:build windows

package main

import (
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// serviceDisplayName is what Services.msc and `sc query` show.
const serviceDisplayName = "Roar Network Helper"

// serviceDescription explains the service to an administrator who did not
// install it. It says what it does and, more importantly, what it does not do
// until asked.
const serviceDescription = "Roar's privileged network helper. It runs idle at boot and intercepts traffic only while the Roar app has interception enabled."

// defaultStateDir is the daemon's state on Windows. ProgramData is where a
// per-machine service's data belongs, and the directory is created with an
// explicit ACL so only SYSTEM, Administrators and the installed-for account can
// reach the token.
func defaultStateDir() string {
	return filepath.Join(windowsProgramData(), "Roar", "prowl")
}

// windowsProgramData resolves %ProgramData% through the known-folder API rather
// than reading the environment, so a service with a minimal environment still
// finds the same directory the installer wrote to.
func windowsProgramData() string {
	path, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, windows.KF_FLAG_DEFAULT)
	if err != nil || path == "" {
		return `C:\ProgramData`
	}
	return path
}

// logFileFor is empty on Windows: a service has no stderr to capture, and the
// supported diagnostic surface is the control channel's status and doctor.
func logFileFor(string) string { return "" }

// secureStateDir gives the state directory a protected ACL: SYSTEM and
// Administrators own it, and nothing is inherited from ProgramData's wider
// default. It is written even when the directory already exists, so a
// reinstall repairs an ACL someone loosened.
func secureStateDir(install Install) error {
	return applyACL(install.StateDir, []string{"S-1-5-18", "S-1-5-32-544"})
}

// secureCaptureDir keeps captures to SYSTEM and Administrators. A person reads
// them through the control channel, which applies the flow's masking.
func secureCaptureDir(install Install) error {
	if install.CaptureDir == "" {
		return nil
	}
	return applyACL(install.CaptureDir, []string{"S-1-5-18", "S-1-5-32-544"})
}

// secureToken gives the token read access to SYSTEM, Administrators and the
// accounts the endpoint admits, and nothing else. The app's account needs read;
// no other local account gets any right at all.
func secureToken(install Install) error {
	if install.TokenPath == "" {
		return nil
	}
	principals := []string{"S-1-5-18", "S-1-5-32-544"}
	for _, account := range install.PeerAccounts {
		sid, err := accountSID(account)
		if err != nil {
			return fmt.Errorf("resolving %q for the token's ACL: %w", account, err)
		}
		principals = append(principals, sid)
	}
	return applyACL(install.TokenPath, principals)
}

// accountSID resolves an account or group name to its SID string, accepting a
// SID literal as-is so a caller may name a principal Windows spells differently.
func accountSID(account string) (string, error) {
	if strings.HasPrefix(account, "S-1-") {
		sid, err := windows.StringToSid(account)
		if err != nil {
			return "", err
		}
		return sid.String(), nil
	}
	// LookupSID consults the local account database and the domain the machine is
	// joined to, which is the same set the pipe's ACL will resolve the name
	// against, so a name that works here works there.
	sid, _, _, err := windows.LookupSID("", account)
	if err != nil {
		return "", err
	}
	return sid.String(), nil
}

// applyACL replaces a path's DACL with a protected list granting full control to
// each principal. It is a replace rather than a merge: inheritance is what puts
// a broad grant on a file in ProgramData, so leaving it in place would defeat
// the point.
func applyACL(path string, principals []string) error {
	var builder strings.Builder
	// D:P makes the DACL protected, which stops ProgramData's inheritable
	// entries from being added to it.
	builder.WriteString("D:P")
	for _, principal := range principals {
		builder.WriteString("(A;;GA;;;")
		builder.WriteString(principal)
		builder.WriteString(")")
	}
	descriptor, err := windows.SecurityDescriptorFromString(builder.String())
	if err != nil {
		return fmt.Errorf("building an access control list for %s: %w", path, err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		return fmt.Errorf("reading the access control list for %s: %w", path, err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("setting the access control list on %s: %w", path, err)
	}
	return nil
}

// runtimeHasInstallGroup is false: the pipe's ACL names accounts directly.
const runtimeHasInstallGroup = false

// installService creates or updates the service, then starts it.
func installService(target *Install, start bool, stdout io.Writer) error {
	install := *target
	if !isElevated() {
		return errors.New("installing the service needs an elevated prompt: run this command as Administrator")
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connecting to the service control manager: %w", err)
	}
	defer manager.Disconnect()

	args := install.runArgs()
	config := serviceConfig()
	service, existing, err := openOrCreateService(manager, install.Binary, config, args)
	if err != nil {
		return err
	}
	defer service.Close()
	if err := setServiceEnvironment(); err != nil {
		return err
	}
	if existing {
		// An upgrade points the existing service at the new binary and the new
		// argument list rather than deleting and recreating it, so the service's
		// recovery configuration and SID survive. The command line travels in the
		// same ChangeServiceConfig call as the rest of the definition.
		update := config
		update.BinaryPathName = serviceCommandLine(install.Binary, args)
		if err := service.UpdateConfig(update); err != nil {
			return fmt.Errorf("updating %s: %w", serviceName, err)
		}
		fmt.Fprintf(stdout, "Updated the existing %s service.\n", serviceName)
	} else {
		fmt.Fprintf(stdout, "Created the %s service.\n", serviceName)
	}
	return finishInstall(service, start, stdout)
}

// serviceConfig is the service definition. ServiceType is stated rather than
// left zero: CreateService defaults a zero type to an own-process service, but
// UpdateConfig hands the zero to ChangeServiceConfig, which refuses it with
// ERROR_INVALID_PARAMETER — so an install over an existing service, which is
// every upgrade, failed while a first install worked.
func serviceConfig() mgr.Config {
	return mgr.Config{
		ServiceType:      windows.SERVICE_WIN32_OWN_PROCESS,
		DisplayName:      serviceDisplayName,
		Description:      serviceDescription,
		StartType:        mgr.StartAutomatic,
		ErrorControl:     mgr.ErrorNormal,
		ServiceStartName: "LocalSystem",
		// An unrestricted service SID lets the daemon's own objects be scoped to
		// it, and changing the SID type later requires a reinstall.
		SidType: windows.SERVICE_SID_TYPE_UNRESTRICTED,
	}
}

// finishInstall sets the recovery actions and starts the service. A service
// that is already running — an update made without stopping it first, as the
// app's Setup does — is stopped and started again, because its process is the
// previous binary and the definition just written applies only to the next
// start. The stop waits for the daemon to restore the network.
func finishInstall(service *mgr.Service, start bool, stdout io.Writer) error {
	if status, err := service.Query(); err == nil && status.State != svc.Stopped {
		if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
			return fmt.Errorf("stopping the running %s to replace it: %w", serviceName, err)
		}
		if err := waitForStop(service); err != nil {
			return fmt.Errorf("stopping the running %s to replace it: %w", serviceName, err)
		}
		fmt.Fprintf(stdout, "Stopped the running %s so the new definition takes effect.\n", serviceName)
	}
	// Recovery: restart twice, then leave it alone until the day's failure count
	// resets. A crashing daemon that restarts forever would hide the crash.
	actions := []mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 2e9},
		{Type: mgr.ServiceRestart, Delay: 5e9},
	}
	if err := service.SetRecoveryActions(actions, 86400); err != nil {
		return fmt.Errorf("setting the recovery actions on %s: %w", serviceName, err)
	}
	if err := service.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		return fmt.Errorf("setting the recovery actions on %s: %w", serviceName, err)
	}
	if !start {
		fmt.Fprintf(stdout, "The %s service is installed and will start at the next boot.\n", serviceName)
		return nil
	}
	if err := service.Start(); err != nil {
		return fmt.Errorf("starting %s: %w", serviceName, err)
	}
	fmt.Fprintf(stdout, "Started %s. It runs at every boot and stays idle until the app connects.\n", serviceName)
	return nil
}

// openOrCreateService opens the service, creating it when it does not exist.
func openOrCreateService(manager *mgr.Mgr, binary string, config mgr.Config, args []string) (*mgr.Service, bool, error) {
	service, err := manager.OpenService(serviceName)
	if err == nil {
		return service, true, nil
	}
	if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return nil, false, fmt.Errorf("opening %s: %w", serviceName, err)
	}
	service, err = manager.CreateService(serviceName, binary, config, args...)
	if err != nil {
		return nil, false, fmt.Errorf("creating %s: %w", serviceName, err)
	}
	return service, false, nil
}

// serviceCommandLine is the command line the service control manager starts the
// helper with, on create and on every update. It is separate so the
// definition can be checked against the flags the daemon really accepts without touching a
// machine's service database.
func serviceCommandLine(binary string, args []string) string {
	commandLine := windows.EscapeArg(binary)
	for _, arg := range args {
		commandLine += " " + windows.EscapeArg(arg)
	}
	return commandLine
}

// uninstallService stops and removes the service, then its token.
func uninstallService(install Install, purge bool, stdout io.Writer) error {
	if !isElevated() {
		return errors.New("removing the service needs an elevated prompt: run this command as Administrator")
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connecting to the service control manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		// Uninstall is the command a person runs when unsure of the state.
		service = nil
	} else if err != nil {
		return fmt.Errorf("opening %s: %w", serviceName, err)
	}
	if service != nil {
		// Stop waits for the daemon to finish restoring the network before the
		// service is marked for deletion, so an uninstall cannot cut a teardown
		// short.
		if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
			fmt.Fprintf(stdout, "The %s service did not accept a stop request: %v\n", serviceName, err)
		} else if err := waitForStop(service); err != nil {
			fmt.Fprintf(stdout, "The %s service is still stopping: %v\n", serviceName, err)
		}
		if err := service.Delete(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
			service.Close()
			return fmt.Errorf("deleting %s: %w", serviceName, err)
		}
		service.Close()
		fmt.Fprintf(stdout, "Removed the %s service.\n", serviceName)
	}
	if err := removeInstallState(install, purge); err != nil {
		return err
	}
	return nil
}

// waitForStop polls the service until it reports stopped. A service that ignores
// the request is reported rather than waited on forever.
func waitForStop(service *mgr.Service) error {
	for attempt := 0; attempt < 100; attempt++ {
		status, err := service.Query()
		if err != nil {
			return err
		}
		if status.State == svc.Stopped {
			return nil
		}
		if status.State == svc.StopPending {
			time.Sleep(200 * time.Millisecond)
			continue
		}
		return fmt.Errorf("the service is %v", status.State)
	}
	return errors.New("it did not stop within 20 seconds")
}

// statUIDGID does not exist on Windows: the ACL is the ownership model, and the
// daemon reports it through doctor instead.
func statUIDGID(string) (int, int, error) {
	return -1, -1, errors.New("Windows has no uid or gid")
}

// chownSocket is a no-op on Windows: the named pipe has no filesystem entry and
// its DACL is set when it is created.
func chownSocket(string, Install) error { return nil }

// ensureInstallGroup is a no-op on Windows: the pipe's ACL names the accounts
// directly, so there is no group to create.
func ensureInstallGroup() error { return nil }

// stopService stops the service and waits for it, leaving it installed. The
// installer's update path calls it before replacing the files the running
// service holds open; a service that does not exist is already stopped.
func stopService(stdout io.Writer) error {
	if !isElevated() {
		return errors.New("stopping the service needs an elevated prompt: run this command as Administrator")
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connecting to the service control manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		fmt.Fprintf(stdout, "The %s service is not installed.\n", serviceName)
		return nil
	}
	if err != nil {
		return fmt.Errorf("opening %s: %w", serviceName, err)
	}
	defer service.Close()
	if _, err := service.Control(svc.Stop); err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
			return nil
		}
		return fmt.Errorf("stopping %s: %w", serviceName, err)
	}
	return waitForStop(service)
}

// installBinaryCopy is refused on Windows: the service runs from the
// per-machine install directory, which only administrators can write.
func installBinaryCopy(string, string) (string, error) {
	return "", errors.New("--copy-to is for macOS and Linux; on Windows the service runs from the install directory")
}

// removeInstalledBinary is refused on Windows: the uninstaller removes the
// install directory, including the helper.
func removeInstalledBinary(string, io.Writer) error {
	return errors.New("--remove-binary is for macOS and Linux; on Windows the uninstaller removes the files")
}

// setServiceEnvironment gives the service the environment it must start
// with. The service control manager reads a service's Environment value
// (REG_MULTI_SZ) when it starts the process; GODEBUG is read before main and
// enables RFC 8441 WebSockets in the HTTP/2 server, which nothing later in the
// process can. Any other entry an administrator added is kept.
func setServiceEnvironment() error {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\`+serviceName, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("opening the %s service key: %w", serviceName, err)
	}
	defer key.Close()
	existing, _, err := key.GetStringsValue("Environment")
	if err != nil && !errors.Is(err, registry.ErrNotExist) {
		return fmt.Errorf("reading the %s service environment: %w", serviceName, err)
	}
	return key.SetStringsValue("Environment", serviceEnvironment(existing))
}
