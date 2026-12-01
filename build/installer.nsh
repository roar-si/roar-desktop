; Roar's per-machine installer hooks: the network helper service.
;
; electron-builder inserts these macros into its NSIS template:
;   customInit       .onInit, in the elevated instance too, before anything is
;                    replaced
;   customInstall    after the files are copied
;   customUnInstall  before the files are deleted
;
; The helper (resources\prowl\roar-prowl.exe) is installed as the RoarProwl
; service running as LocalSystem. It starts idle at boot and does nothing on
; the network until the Roar app asks it to start interception. The service
; runs from the install directory, which only administrators can write, so a
; standard account cannot replace the binary a SYSTEM service executes.
;
; Who may use it: S-1-5-4 (INTERACTIVE) — every account signed in at this
; machine, which is who a per-machine install serves — plus SYSTEM and
; Administrators, which the helper always admits. A release build also writes
; the signer it was built with into install-policy.json, and the helper then
; refuses any connecting executable not signed by it.

!define ROAR_PROWL_EXE "$INSTDIR\resources\prowl\roar-prowl.exe"
!define ROAR_PROWL_POLICY "$INSTDIR\resources\prowl\install-policy.json"

!macro customInit
  ; A running helper holds roar-prowl.exe and wintun.dll open, and an update
  ; replaces both. Stop it first; Stop-Service waits for the stop, which is the
  ; helper restoring the network. Absent or already stopped is not an error.
  ; (The non-elevated outer instance cannot stop it; the elevated one can.)
  nsExec::ExecToLog '"$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Stop-Service -Name RoarProwl -ErrorAction SilentlyContinue"'
  Pop $0
!macroend

!macro customInstall
  DetailPrint "Installing the Roar network helper service"
  ; install creates the service, or updates an existing one in place (binary
  ; path, arguments, recovery), keeps an existing token, widens rather than
  ; narrows the admitted accounts, and starts it idle.
  nsExec::ExecToLog '"${ROAR_PROWL_EXE}" install --peer-account S-1-5-4 --policy-file "${ROAR_PROWL_POLICY}"'
  Pop $0
  ${if} $0 != 0
    DetailPrint "The Roar network helper did not install (exit code $0)."
    ${ifNot} ${Silent}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Roar is installed, but its network helper service could not be set up (exit code $0).$\r$\n$\r$\nRoar still works and captures through its local proxy. Open Network > Setup in Roar to repair the helper."
    ${endif}
    ; A silent deployment sees the failure in the exit code; the files stay.
    SetErrorLevel 3
  ${endif}
!macroend

!macro customUnInstall
  ; An update runs the previous version's uninstaller with --updated: the new
  ; installer already stopped the service and will update it in place, so the
  ; definition, the token and the person's system trust must survive.
  ${ifNot} ${isUpdated}
    DetailPrint "Removing the Roar network helper service"
    ; Stops the service (which restores the network), deletes it, removes its
    ; token and record, and removes Roar's authority from LocalMachine\Root if
    ; Roar placed it there. Captures are the person's data and are kept.
    nsExec::ExecToLog '"${ROAR_PROWL_EXE}" uninstall'
    Pop $0
    ${if} $0 != 0
      DetailPrint "The Roar network helper was not removed completely (exit code $0)."
      SetErrorLevel 3
    ${endif}
  ${endif}
!macroend
