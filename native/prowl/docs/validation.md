# Validation record

What has actually been executed, where, and with what result. Unlike a build or
a compile check, every entry here is a real run. Entries are appended, never
rewritten; a superseded result keeps its date.

The daemon's code is in `native/prowl`. The workflow that produces these
results is `.github/workflows/prowl.yml`.

---

## 1. Linux, GitHub Actions, 2026-11-25 — Linux routing implementation

**Why.** The Linux netlink implementation (`internal/routes/system_linux.go`)
and its 19 tests had only ever been cross-compiled on a Windows machine. A
cross build proves the file parses; it does not prove the messages the kernel
receives are valid. This run is the runtime validation.

**Runner.** GitHub-hosted, GitHub Actions run
[`45527224127`](https://github.com/roar-si/roar-desktop/actions/runs/45527224127),
branch `prowl-ci-linux-validation`, commit `2390601`.

| Fact | Value |
|---|---|
| Image | `ubuntu-26.04`, runner image `20261116.202.1`, runner `2.338.2` |
| OS | Ubuntu 26.04.1 LTS (Resolute Raccoon) |
| Kernel | `7.0.0-1020-azure #21-Ubuntu SMP PREEMPT` (x86_64) |
| Region / cloud | centralus, Azure |
| Go toolchain | `go1.27.4 linux/amd64` |
| Starting routing state | `default via 10.1.0.1 dev eth0 metric 100`; rules `local`, `main`, `default` only — no pre-existing intercept table or rule |

**Commands and results.**

| Job | Commands | Result |
|---|---|---|
| `linux/amd64 build, vet, race tests` | `go mod verify`; `go build ./...`; `go vet ./...`; `go test -race -count=1 -timeout 10m ./...`; then `go test -v -run '^TestLinux' ./internal/routes/` with an assertion that ≥18 tests passed and that nothing except the opt-in kernel test skipped | **pass** — 18/18 unprivileged netlink tests passed under `-race`; `control`, `engine`, `wire` packages passed |
| `linux/amd64 kernel integration (root)` | `go test -c -o $RUNNER_TEMP/routes.test ./internal/routes/`; `sudo env ROAR_E2E_ALLOW_PRIVILEGED=1 $RUNNER_TEMP/routes.test -test.run '^TestLinuxSystemAgainstTheKernel$' -test.v -test.timeout 5m`; assert `--- PASS` and no `--- SKIP`; then assert `ip -4 rule show` has no `lookup 29295` and `ip -4 route show table 29295` is empty | **pass** — `--- PASS: TestLinuxSystemAgainstTheKernel (0.00s)`; the run left no rule and no route behind |
| `cross build linux/arm64` | `GOOS=linux GOARCH=arm64` `go build`, `go vet`, and `go test -c` for every package | **pass** |
| `cross build darwin/amd64`, `darwin/arm64` | same, `GOOS=darwin` | **pass** |
| `cross build windows/amd64` | same, `GOOS=windows` | **pass** |
| `macos-latest build, vet, tests` | native `go build`, `go vet`, `go test -count=1` | **pass** |
| `windows-latest build, vet, tests` | native `go build`, `go vet`, `go test -count=1` | **pass** |

**What the kernel test proves.** As root, against the real kernel, on an
RFC 5737 prefix (`198.51.100.0/24`) through an existing interface:
`Read` returns the machine's table; `Apply` installs the takeover in the private
table `0x726f` and installs the inverted-mark rule for IPv4; the machine's own
route for the prefix is unchanged; `Add` is idempotent; `Delete` twice is
success; `Revert` removes the route and withdraws the rule; the private table is
empty afterwards.

**A defect this run found.** The first execution
(run [`45526085518`](https://github.com/roar-si/roar-desktop/actions/runs/45526085518))
failed in `TestLinuxAttributePadsToTheKernelAlignment`:

```
system_linux_test.go:366: the second attribute starts at 8 with kind 8, want 8 with RTA_OIF
```

The test read the second attribute's *kind* from bytes `8:10`, which are its
*length*. The file is `//go:build linux`, so no developer machine had ever
executed it: on Windows the test binary simply has no such test. Fixed in the
test (kind read at `10:12`, plus assertions on the length and value), not by
changing the encoder — the encoder was correct, and the kernel's own parser
(`syscall.ParseNetlinkMessage`) accepted its output in every other test. The
unprivileged Linux job now runs these tests explicitly and fails if fewer than
eighteen pass, so a build-tag mistake cannot hide them again.

Also found on that run: the job's first skip assertion rejected the *expected*
skip of the opt-in kernel test. Corrected to reject only an unexpected skip.

---

## 2. What CI cannot run, and why

Each item is a capability the workflow does not cover. None of them is covered
by a substitute elsewhere; they are open.

| Not run | Reason |
|---|---|
| Privileged route changes on **macOS** and **Windows** | No privileged integration test exists for `system_darwin.go` / `system_windows.go`. Their current tests read the route table and encode messages; neither calls `Add`/`Apply`. Writing those tests is part of the platform work, not of this validation. |
| **`-race` on macOS and Windows** | It runs in the `native` jobs (both runner images provide a C toolchain: `gcc` on Windows, the Xcode toolchain on macOS), but the first run that enabled it was the next commit, so this run's macOS and Windows numbers were produced without it. The Linux job ran the detector over the whole module regardless. |
| Executing the **linux/arm64** and **darwin/amd64** test binaries | No runner of that architecture is available. These targets are compile-checked only (`go test -c`). |
| A real **utun device** on macOS | `internal/tun`'s macOS test (`TestDarwinDeviceAgainstTheKernel`) is written and compile-checked, but creating a utun requires root and the `macos-latest` job does not run tests as root. It skips there. Running it is an operator action on a machine where `ROAR_E2E_ALLOW_PRIVILEGED=1` may be set; until then the macOS utun path has unit coverage only. |
| The Linux **TUN device** on a runner without `/dev/net/tun` | The kernel job runs `TestLinuxDeviceAgainstTheKernel` as root. If a future runner image drops the device node, the test fails with `ErrUnavailable` rather than skipping, and the job's no-skip assertion fails the build, so the loss of coverage is visible. |
| The daemon **binary**, service registration, and installer | `cmd/roar-prowl` now builds and is unit-tested, but no service unit, LaunchDaemon or installer packaging is exercised. That is Phase 6. |
| **End-to-end** browser, HTTP/2, HTTP/3, live-capture, and approval tests | Phases 2–5 are not implemented. `test:http3`, `test:live-capture`, `test:control-channel`, `test:security` and `test:packaged` scripts do not exist. |
| **TypeScript** suite in CI | The workflow is scoped to the daemon. The app's unit suite is run locally; wiring it into CI is part of the packaging phase, not this validation. |

---

## 3. `internal/tun` — what is proven locally and what only a kernel can prove

**Local, Windows, 2026-11-25.** `go build ./...`, `go vet ./...`, and
`go test -race -count=1 -timeout 10m ./...` on Windows 11 (amd64, go1.27.4; cgo
enabled, `gcc` present): every package passed, including `internal/tun` and the
`cmd/roar-prowl` suite. `golang.zx2c4.com/wireguard` and `golang.zx2c4.com/wintun` are now direct
requirements (`go mod tidy`), `go mod verify` passes, and the module graph
records `gvisor.dev/gvisor` as indirect because only the wireguard tun module's
own tests import it.

The same tree was cross-vetted and its test binaries compiled for
`linux/amd64`, `linux/arm64`, `darwin/amd64`, `darwin/arm64`, and
`windows/amd64`, which is what proves the platform-specific test files
type-check for targets this machine cannot execute.

**What the Windows run proved without a driver.** This machine has no
`wintun.dll`. `TestAMissingWintunIsUnavailableNotAPanic` therefore took its
fail-closed branch at runtime: `Open` returned an error that is
`errors.Is(err, tun.ErrUnavailable)` and names both `wintun.dll` and
`roar-prowl.exe`. That branch was wrong on the first run — the library surfaces
a missing DLL as `ERROR_MOD_NOT_FOUND`, not as the `*windows.DLLError` the first
draft matched — and the test caught it. The corrected code probes the DLL with
the same `LOAD_LIBRARY_SEARCH_*` flags the library uses, so the classification is
based on the same search rather than on an error string.

**What only a kernel can prove** is now asserted in the `kernel` job rather than
assumed: `/dev/net/tun` opens; `TUNSETIFF` yields the requested name; `MTU()` reads
back 1400 from the interface table (`SIOCGIFMTU`), not from `Config`; the link is
`IFF_UP`; a second `Open` of the same name is refused while the first is held;
one IPv4 datagram written with `Headroom` bytes of front space moves the
interface's `rx_packets` counter in sysfs, which is the kernel's own account of
having received it; `Close` unblocks a waiting `Read` with `ErrClosed`; and `Close`
destroys the interface. The job also fails if any `roar-` interface survives the
run.

The reply direction — a packet the kernel *sends* out of the tunnel — needs a
route into the interface and a source address on it. Both belong to the protocol
stack that assigns addresses (`internal/netstack`), so that direction is
exercised there rather than by claiming here that `Read` was proven by the kernel
when nothing routed to it.

---

## 4. Linux and macOS, GitHub Actions, 2026-11-25 — the tunnel and the daemon on real runners

**Why.** Section 3 recorded a Windows run and the *intent* of the kernel job.
Commit `068360d` was the first version of this tree to be built and executed on
Linux and macOS at all, and it failed; that run is described below, because what
it found is part of the record. This entry is the tree with those failures fixed,
and it is the runtime validation: the pass results below are what replace "CI
will run it".

**Runner.** GitHub Actions run
[`45547534750`](https://github.com/roar-si/roar-desktop/actions/runs/45547534750),
branch `prowl-ci-linux-validation`, commit `8d779f6`.

| Fact | Value |
|---|---|
| Linux image | `ubuntu-26.04`, Ubuntu 26.04.1 LTS |
| Linux kernel | `7.0.0-1020-azure #21-Ubuntu SMP PREEMPT Tue Oct 27 22:34:38 UTC 2026` (x86_64) |
| Linux Go toolchain | `go1.27.4 linux/amd64`, `GOTOOLCHAIN=local` |
| macOS runner | `macos-latest`, `go1.27.4 darwin/arm64` |
| Starting routing state | `default via 10.1.0.1 dev eth0 metric 100`; rules `local`, `main`, `default` only |

**Commands and results.**

| Job | Commands | Result |
|---|---|---|
| `linux/amd64 build, vet, race tests` | `go mod verify`; `go build ./...`; `go vet ./...`; `go test -race -count=1 -timeout 10m ./...`; then `go test -v -run '^TestLinux' ./internal/routes/` with an assertion that ≥18 tests passed and no unexpected skip; then `go test -v ./internal/tun/` with an assertion that only `TestLinuxDeviceAgainstTheKernel` skipped and that it did skip | **pass** — every package passed under `-race`; `18 Linux netlink tests passed`; `32 tunnel tests passed; the privileged device test skipped as expected` |
| `linux/amd64 kernel integration (root)` | `go test -c` for `internal/routes` and `internal/tun`; each binary under `sudo env ROAR_E2E_ALLOW_PRIVILEGED=1 … -test.run '^TestLinux…AgainstTheKernel$' -test.v`; assert `--- PASS` and no `--- SKIP`; then assert no `lookup 29295` rule, no route in `table 29295`, and no `roar-` interface left | **pass** — `--- PASS: TestLinuxSystemAgainstTheKernel (0.00s)` and `--- PASS: TestLinuxDeviceAgainstTheKernel (0.13s)`; the run left one interface (`lo`, `eth0`) and nothing else |
| `cross build linux/arm64`, `darwin/amd64`, `darwin/arm64`, `windows/amd64` | `GOOS`/`GOARCH` `go build`, `go vet`, and `go test -c` for every package | **pass**, all four |
| `macos-latest build, vet, tests` | native `go build`, `go vet`, `go test -count=1 -timeout 10m ./...` | **pass** — every package, including `internal/tun` and `cmd/roar-prowl` |
| `windows-latest build, vet, tests` | native `go build`, `go vet`, `go test -count=1` | **pass** |

The `native` jobs were run without `-race` in this run. The runner images do
provide the C toolchain the detector needs (`gcc` on the Windows image, the Xcode
toolchain on macOS), so the next commit switches those jobs to
`go test -race -count=1`, and their next result will be the detector's.

**What the kernel job actually proved about the tunnel.** As root against the
real kernel: `/dev/net/tun` opened; `TUNSETIFF` yielded the requested
`roar-t<PID>` name; `MTU()` read 1400 back from the interface table
(`SIOCGIFMTU`), not from `Config`; the link reported `IFF_UP`; a second `Open`
of the same name was refused while the first was held; one IPv4 datagram written
with `Headroom` bytes of front space moved the interface's `rx_packets` counter
in sysfs, which is the kernel's own account of receiving it; `Close` unblocked a
waiting `Read` with `ErrClosed`; and `Close` destroyed the interface. The
unprivileged job is the counter-check: the same binary ran there with the test
skipped, and the job fails if that skip is missing, so a runner that silently
loses `/dev/net/tun` is a failed build rather than a quiet loss of coverage.

**The run before this one, and what it found.** Run
[`45545415122`](https://github.com/roar-si/roar-desktop/actions/runs/45545415122)
(commit `068360d`) was the first execution on Linux and macOS, and it failed in
three jobs. Two failures were real defects in the code:

- **A data race on the control listener.** `Server.Serve` closes the listener
  from its context goroutine to interrupt a blocked `Accept`, and the daemon's
  own `serve()` closes it again in a `defer`; both closers are by design. The
  Unix listener did its work unguarded, so the two calls raced on the endpoint
  lock and `-race` reported it in every test that ends a server. `Close` now
  runs under `sync.Once` and every caller observes the one result, the Windows
  pipe listener has the same guarantee, and the `Listener` interface states the
  contract. Two new tests pin it: a second `Close` returns the first result, and
  eight concurrent closers all receive the same one.
- **A cancelled call could be executed.** `Client.Call` sent the request before
  looking at the context, so an already-cancelled call reached the daemon, and
  because a local daemon answers in microseconds the reply could win the race
  against `ctx.Done()` and report a success the caller had abandoned. `Call` now
  refuses a done context before anything is sent.

The other three were tests that asserted what their platform does not do:

- The stale-socket test built its debris with `net.Listen` and closed it, but
  Go's unix listener unlinks on close, so there was no debris. It now uses
  `ListenUnix` with unlink-on-close off, which is what a killed process leaves.
- The systemd unit path was compared with `serviceName`, the Windows service
  manager's name (`RoarProwl`). The unit now has `unitName` (`roar-prowl.service`)
  and both the `systemctl` calls and the assertion use it.
- The shared `internal/tun` tests hard-coded the name `"test"`, which Linux
  accepts and macOS's `utun` rule does not, so fifteen of them failed on the
  macOS runner. They now request the zero name, which `withDefaults` turns into
  each platform's default.

The first Linux and macOS execution therefore did its job: it found a race and a
cancellation bug that no Windows run could have found, and it found the tests
whose assumptions were Windows-shaped. The result above is the tree with those
fixed.

**What this run does not cover** — each is a capability, not a substitute:

| Not run | Reason |
|---|---|
| The **macOS utun device** | `TestDarwinDeviceAgainstTheKernel` needs root; the `macos-latest` job runs unprivileged, so it skips there (and the job does not assert that it ran). Its non-privileged name rules do run. |
| **`-race` on macOS and Windows** | The `native` jobs run it from the next commit on; this run's numbers were produced without the detector (the Linux job ran it over the whole module). |
| Executing the **linux/arm64** and **darwin/amd64** test binaries | No runner of that architecture; compile-checked with `go test -c`. |
| The daemon **binary**, service registration and installer | `cmd/roar-prowl` builds and its suites pass, but no unit/LaunchDaemon/Windows-service is installed; that is Phase 6. |

---

A runner image that loses `/dev/net/tun` does not silently lose coverage: the
privileged tunnel test fails with `ErrUnavailable` there, and the unprivileged
job fails if its expected skip is missing.

Section 2's list of what CI cannot run still stands as written; this run closed
none of its rows. What it changed is the tense of two of them — the Linux TUN
device and the `internal/tun` suite are now executed by the workflow rather than
planned to be.

---

## 6. Linux, macOS and Windows, GitHub Actions, 2026-11-25 — the same tree under the race detector everywhere

**Why.** Section 4's `native` jobs ran `go test` without `-race`, on the belief
recorded in §2 that the Windows runner image has no C toolchain. Run
`45547534750`'s own log contradicted that (`CC=gcc`, `CGO_ENABLED=1` on the
Windows image; the Xcode toolchain on macOS), so the workflow was changed to run
the detector on both native jobs as well as on Linux. This entry is the result.

**Runner.** GitHub Actions run
[`45548183595`](https://github.com/roar-si/roar-desktop/actions/runs/45548183595),
branch `prowl-ci-linux-validation`, commit `a2a6260`, same images and versions as
§4 (Ubuntu 26.04.1, kernel `7.0.0-1020-azure`, `go1.27.4`).

| Job | Changed command | Result |
|---|---|---|
| `linux/amd64 build, vet, race tests` | unchanged | **pass** |
| `linux/amd64 kernel integration (root)` | unchanged | **pass** — both kernel tests passed again |
| `cross` (four targets) | unchanged | **pass** |
| `macos-latest build, vet, tests` | `go test -race -count=1 -timeout 10m ./...` | **pass** — every package under the detector on darwin/arm64 |
| `windows-latest build, vet, tests` | `go test -race -count=1 -timeout 10m ./...` | **pass** — every package under the detector on windows/amd64 |

The race detector now covers the platform files where they execute on all three
operating systems, not only the Linux job. Two rows of §2 and one of §4 are
superseded by this result: `-race` on macOS and Windows is no longer a gap.

---

## 7. Windows, this machine, 2026-11-26 — the flow layer and the Backend

**Why.** Tasks 4 and 5 of the Phase 1 sequence — `internal/flow` and
`internal/backend` — had only ever existed as uncommitted work. This is their
validation record, on the machine where they were written, with the same
commands CI runs.

**Machine.** Windows 11 (amd64), go1.27.4 windows/amd64, cgo enabled.

**Commands and results.**

| Check | Commands | Result |
|---|---|---|
| Module build, vet, dependency pin | `go build ./...`; `go vet ./...`; `go mod verify` | **pass** |
| Full suite under the detector | `go test -race -count=1 -timeout 10m ./...` | **pass** — all nine packages, flow's 39 tests and the backend's 14 included |
| TypeScript typecheck | `npx tsc --noEmit -p tsconfig.json` | **pass** — the run changed one line of `src/shared/prowl.ts`: the flow-start schema's `scheme` now allows `''`, because a raw TCP/UDP relay has no application protocol and the daemon reports that honestly |
| TypeScript unit suite | `npm test` | **pass** — 935 tests, 0 failures; the two failures status.md §7 recorded from the base commit (`agent-tools.test.ts`'s shell discovery, `web.test.ts`'s aged-out mock) no longer reproduce |
| Cross build + vet + test-binary compile | `CGO_ENABLED=0`, `GOOS`/`GOARCH` in {linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64}: `go build`, `go vet`, `go test -c` for `internal/flow` and `internal/backend` | **pass**, all five targets |

**What the tests prove without privilege.** The backend's data-plane tests run
two real gVisor stacks against each other — the client is the wireguard
module's netstack dialing RFC 5737 addresses nobody owns — so every assertion
is about the daemon's actual relay path: a TCP round trip from a client
application through the tunnel, the backend's dial-before-handshake, the peek
and the flow layer's relay to a real loopback upstream socket and back, with
the half-close preserved; an unreachable upstream resetting the client's dial
fast, with the error in the flow-finished event; a server-first upstream whose
banner arrives after the peek's timeout; the bounded flow table refusing a
second flow with a counted drop; a teardown ending a live relay promptly; and
a UDP session carrying datagrams both ways through the bounded queues. The
lifecycle tests prove the start/stop order and the rollback: a failed tunnel
open touches no route, a failed route apply closes the tunnel, a machine with
no default route is refused, and stop restores the recorded table and is
idempotent.

**What this run does not cover** — each a capability, not a substitute:

| Not run | Reason |
|---|---|
| The daemon under **privilege** on a real machine | No machine has yet run `system.start` as a service with the right to open a real tunnel and install real routes. Every backend test avoids the kernel device by design. The privileged run belongs to the next validation pass with a runner or machine that grants it. |
| The flow and backend suites on **Linux and macOS runners** | The `linux`, `native` and `cross` jobs will execute them on the next push of this branch; nothing in either suite is platform-shaped except the per-platform binder tests, which are duplicated per GOOS. |
| The Linux **loopback-bind** kernel test | `SO_BINDTODEVICE` needs `CAP_NET_RAW`; it is guarded by `ROAR_E2E_ALLOW_PRIVILEGED` like the module's other kernel tests and skips unprivileged. The macOS and Windows binder tests run unprivileged (binding by index needs no privilege there). |

---

## 8. Windows, this machine, 2026-11-26 — privileged routing, peer signatures, doctor --fix, and the integration levels

**Why.** §2 and §4 recorded four capabilities the earlier runs did not cover:
privileged Windows and macOS route changes, executing the linux/arm64 and
darwin/amd64 test binaries, the macOS utun test as root, and the
integration/e2e/security/packaged levels. This entry is the work that closes
them, and the results of the parts runnable on this Windows machine.

**Machine.** Windows 11 (amd64), go1.27.4 windows/amd64, node 26.12.1, run in an
**elevated** shell (`IsInRole(Administrator) = True`).

**What was added.**

| Area | Code | Tests |
|---|---|---|
| Privileged Windows routing | — (tests only) | `system_windows_privileged_test.go` — `Add`/`Delete`/`Apply`/`Revert` against the real table |
| Privileged macOS routing | — (tests only) | `system_darwin_privileged_test.go` — same, run as root in CI |
| Peer executable signatures | `internal/control/{signature,signature_windows,signature_darwin,signature_other,executable_unix}.go` | `signature_test.go`, `signature_windows_test.go`, `signature_darwin_test.go`, `listen_signature_test.go` |
| `doctor --fix` stale routes | `internal/routes/journal.go`, `internal/engine/engine.go` `Repair`, `cmd/roar-prowl/doctor.go` | `journal_test.go`, `doctor_fix_test.go`, engine `TestRepair*` |
| Integration/E2E/Security/Packaged | `tests/integration/{harness,control-channel,security,packaged}.test.ts`, `scripts/build-prowl.mjs`, `vitest.integration.config.mts`, npm scripts | 13 integration tests against the real binary |

**Commands and results on this machine.**

| Check | Command | Result |
|---|---|---|
| Full module under the detector | `go test -race -count=1 -timeout 10m ./...` | **pass** — every package, the new journal/signature/repair tests included |
| Privileged Windows routing as administrator | `ROAR_E2E_ALLOW_PRIVILEGED=1 go test -run 'TestWindows(System\|Takeover\|Delete)' ./internal/routes/` | **pass** — `TestWindowsSystemAgainstTheKernel`, `TestWindowsTakeoverAgainstTheKernel`, `TestWindowsDeleteOfAnUnknownRouteSucceeds` all PASS against the real table, and nothing was left behind (`198.51.100.0/24` reverted) |
| Real Windows signature verification | `go test -run 'TestWindowsVerifies\|TestWindowsPolicy\|TestWindowsRefuses' ./internal/control/` | **pass** — `kernel32.dll` verified by `WinVerifyTrust` and its signer thumbprint read (`9655A9DAD8E505F21F9B440C0D3DB114D50AA8D3`); an unsigned file and a missing path refused |
| `doctor --fix` against the real table | `ROAR_E2E_ALLOW_PRIVILEGED=1 go test -run 'TestDoctorFix' ./cmd/roar-prowl/` | **pass** — a crashed run's journal removed its route, a running daemon is skipped, no `--fix` leaves the journal alone |
| Cross build + vet + test-binary compile | `CGO_ENABLED=0`, five targets | **pass**, all five |
| TypeScript typecheck, both projects | `tsc --noEmit -p tsconfig.node.json`; `-p tsconfig.web.json` | **pass** |
| Unit suite | `vitest run` | **pass** — 996 passed, 8 skipped (environment-guarded), 0 failed |
| Integration, security, packaged against the real daemon | `npm run test:integration` | **pass** — 13 tests: handshake/status/doctor/start-refusal/reconnect, wrong-token and unauthenticated and unsigned-peer refusals, and the packaged CLI contract, over a real Windows named pipe |

**A boundary this run made explicit.** `WinVerifyTrust`'s generic Authenticode
path checks an *embedded* signature; it does not consult the security catalog
some Windows system binaries (`cmd.exe`, `notepad.exe`) are signed through. The
daemon's own release binaries are embedded-signed, which is the case the policy
is for, so the verification uses the generic path and fails closed for anything
it cannot check. The test uses an embedded-signed system DLL (`kernel32.dll`)
for that reason, and the first attempt against `notepad.exe` (catalog-signed)
failed the assertion — which is the check doing its job, not a defect.

**What this run still does not cover** — a capability, not a substitute:

| Not run here | Where it runs |
|---|---|
| The macOS utun and routing tests as root | the `darwin-kernel` CI job, `sudo env ROAR_E2E_ALLOW_PRIVILEGED=1 …`, asserted not to skip |
| linux/arm64 and darwin/amd64 execution | the `execute` CI job (native `ubuntu-24.04-arm`; the Intel `macos-15-intel` runner) |
| The integration suites on Linux and macOS | the `app.yml` `integration` job, on all three OSes |
| A real `system.start` with the privilege to open a tunnel | still a gap: the daemon's data plane has not run under privilege on any machine (§7) |

## 9. GitHub Actions, 2026-11-26 — the §5 gaps executed on real runners

**Why.** §8 closed the four §5 capabilities locally but could only name the CI
jobs that would exercise the rest. This entry is those jobs actually running,
with the failures they found and the fixes, which is the difference between "a
job exists" and "the capability is validated".

**Runs.** Branch `worktree-native-network-env`, commit `5431523`.

| Workflow | Run | Result |
|---|---|---|
| `prowl.yml` | [45912941891](https://github.com/roar-si/roar-desktop/actions/runs/45912941891) | **all 12 jobs pass** |
| `app.yml` (push) | [45912941979](https://github.com/roar-si/roar-desktop/actions/runs/45912941979) | **all 4 non-release jobs pass**; `release packaging` skipped (push is not a release) |

| §5 requirement | Job | Result |
|---|---|---|
| Execute **linux/arm64** | `run tests on linux/arm64` (`ubuntu-24.04-arm`, native) | **pass** — the full race suite on arm64, architecture asserted before running |
| Execute **darwin/amd64** | `run tests on darwin/amd64` (`macos-15-intel`) | **pass** — the full race suite on Intel macOS |
| macOS **utun** as root | `macos/arm64 utun and routing kernel integration (root)` | **pass** — `TestDarwinDeviceAgainstTheKernel` and both routing tests under `sudo`, asserted not to skip |
| Linux kernel as root | `linux/amd64 kernel integration (root)` | **pass** — netlink and tunnel tests against the real kernel |
| **Windows privileged routing** | `windows/amd64 routing kernel integration (administrator)` | **pass** — `TestWindowsSystem/Takeover/Delete` elevated against the real table |
| **Integration / security / packaged** | `integration, security, packaged daemon` × 3 OSes | **pass** — 13 tests per OS against the real daemon |

**What the runners found that Windows could not.** The first execution
(`986c868`) failed 8 jobs, and every failure was a real platform defect rather
than a flaky test:

| Symptom | Cause | Fix |
|---|---|---|
| `No such built-in module: node:sqlite` (17 suites) | CI pinned Node 22.12; unflagged only from 22.13 | pin `22.20` |
| `system.hello` schema rejected on every macOS client | daemon sent `Platform=runtime.GOOS` (`darwin`); the contract's `prowlPlatformSchema` is `macos` | `ipc.PlatformName` used by `run` and `doctor` |
| `go: cannot find main module` | the `windows-kernel` job-level `defaults.run` replaced the workflow's `working-directory` | repeat it in the job |
| `TestWindows… did not report a pass` | PowerShell 5.1 turned `-test.run` into `-test` when launching the binary | run via `go test` |
| `flag provided but not defined` / usage dump | same mangling | same |
| `parseLsof` returned one row per process | only the last `n` record was kept | emit one row per socket |
| `DATA RACE` in the sleep/wake test | the test's clock closure was mutated from the test goroutine | guard it with a mutex |
| `checkptr: converted pointer straddles multiple allocations` | `syscall.ParseRoutingMessage` reaches the message through `unsafe.Pointer`; **reachable in the daemon's read loop**, not only the test | decode the header and `rtm_type` directly |
| `message too long` (flow, macOS) | Darwin caps UDP at `net.inet.udp.maxdgram` (9216), so a 65507-byte loopback send is refused | size the payload from the sysctl |
| `a main-table route event produced []` | the fixture reused `RTA_TABLE`, so it still named the daemon's table | build the event without the wide attribute |
| `a failed route apply = <nil>` | passed on Windows only because `eth0` cannot be resolved there, so Start refused before `Apply` | make the route write itself fail and supply a dialer |
| `operation aborted` (netstack, arm64 only) | the harness published the request before completing the handshake, so a slow runner tore the stack down mid-accept | publish after `Accept` |
| `want ErrIdleTimeout`, got `use of closed network connection` | the relay reported whichever pump lost the close race | rank the cause; idle timeout wins |
| `expected 'macos' to be 'darwin'` | the integration test mirrored the daemon's old assumption | assert against `prowlPlatformSchema` |
| `cmd.exe` not found (Ubuntu) | the `powershell` shell id resolves to `pwsh` on Linux, where `cmd.exe` does not exist | pick the exit command per platform |

**Release packaging no longer depends on credentials — proven end to end.**
`app.yml` dispatch
[45925092564](https://github.com/roar-si/roar-desktop/actions/runs/45925092564)
built all three platforms with **no signing secrets configured**, and every job
passed:

| Platform | Artifact | Size | Outcome |
|---|---|---|---|
| Windows | `Roar Setup 1.0.0.exe` (NSIS) | 383 MB | built, uploaded; `::warning:: … is not signed (status NotSigned)` |
| macOS | `Roar-1.0.0-arm64.dmg` | 252 MB | built, uploaded; `::warning:: dist/mac-arm64/Roar.app is not signed` |
| Linux | `Roar-1.0.0.AppImage` | 501 MB | built, uploaded; signing warning only |

One real blocker surfaced during this and was fixed: electron-builder treats a
CI environment as an implicit publish trigger and then failed with *"GitHub
Personal Access Token is not set"* **after** the artifact was built, on all
three platforms. The `dist*` scripts now pass `--publish never`, so packaging
generates a release and nothing else can prevent release generation.

**The signing report's branches, re-checked after the policy change**
(`scripts/require-signing.mjs`, every branch exits 0):

| Input | Result |
|---|---|
| release, no certificate | exit 0 — warns: unsigned, names the missing variables, states the OS-level cost, says the artifact is fully functional |
| release, certificate, no peer-signer identity | exit 0 — logs the signer; warns that the daemon will authenticate by ACL instead of code signature |
| release, certificate and peer-signer identity | exit 0 — logs both; the daemon enforces the peer signature |
| release macOS, certificate, incomplete notarization set | exit 0 — warns: signed but not notarized, Gatekeeper will still warn |
| development build, nothing set | exit 0 — same warnings as the release case |

**The third-party fetch, re-checked** (`scripts/prepare-prowl-deps.mjs`):

| Input | Result |
|---|---|
| pinned URL unreachable | exit 0 — warns per package, stages what is available, build continues |
| staged file altered by one byte | exit 1 — *"do not match their pinned checksums"*; corruption stays fatal |
| nothing staged, `--check` | exit 0 — warns which files are missing; the build continues |

**Full capability without signing, checked on this machine.** An unsigned
`roar-prowl` was installed and started: `roar-prowl install` with no signer
identity succeeded, the rendered Windows service carried no
`--require-peer-signature` flag, the daemon started and served on its named
pipe, and `doctor` reported it running. The handshake's capability list is
build-derived (`internal/engine/methods.go`), so it is identical signed or not.


## 10. Windows (this machine) and GitHub Actions, 2026-11-27 — the data plane under real privilege

**Why.** §8 left one gap: no machine had run `system.start` with the privilege
to open a tunnel. This entry closes it, and records what the first privileged
runs found.

**Machine.** Windows 11 Pro (amd64), go1.27.4 windows/amd64 (fetched from
go.dev and checked against its published SHA-256), node 22, an **elevated**
shell. Wintun 0.14.1 staged by `npm run prowl:deps` (pinned size and SHA-256).
The local MinGW gcc is 32-bit, so `-race` cannot build here; CI runs the race
detector on every platform.

**The suite.** `tests/integration/dataplane-privileged.test.ts`
(`ROAR_E2E_ALLOW_PRIVILEGED=1 npm run test:dataplane`): the production engine
client drives the real daemon, which opens a real tunnel, installs the real
route set and relays the test process's own traffic to public destinations
(1.1.1.1:80, 1.1.1.1:53 or 8.8.8.8:53, github.com:22, and TEST-NET-1 for the
unreachable case). Thirteen cases: idle until asked; start with splits on the
tunnel and the default route untouched; TCP relayed and attributed to the
test's pid; UDP relayed and attributed; a 20 ms socket reported resolved or
explicitly unresolved, never missing; an unreachable destination refused,
never connected; an SSH banner relayed in under 4 s (the peek is 5 s); a real
kernel route deletion seen by netmon and the split reinstalled; a silent
control plane degraded with plain TCP still relayed, then failed open with the
OS routing table equal to its starting state; restart and stop with an exact
restore; `captureLan` takeovers installed and given back exactly; a SIGKILLed
daemon's leftovers removed by `doctor --fix --json` (`staleJournal: true`, no
failures) with the table exact and direct connectivity back; and no event
failing the contract.

**What the first runs found.** The data plane did not work. On Windows the
tunnel's host side had no address, so the splits were never selected; the
route rows had zero lifetimes; every TCP flow failed its peek on a raw zero
flow configuration; the heartbeat's answer had no `result`, so the client
dropped the channel and the daemon failed open 20 s after every start; every
`flow-finished` event was discarded for a `null` list; stop failed on the
vanished adapter; and a reconnecting app was torn down by the watchdog. On
macOS every upstream dial failed ("network is unreachable") because bound
sockets resolved against a scoped table with no default. On Linux a short flow
lost its attribution event. The peek held every request and banner 5 s, and a
slow control peer stalled the accept loop. Each is fixed with a test that
fails without the fix; `docs/status.md` §4H lists them.

**Commands and results on this machine.**

| Check | Command | Result |
|---|---|---|
| Full module | `go vet ./...` and `go test -count=1 ./...` | **pass**, every package |
| Vet on every target | `GOOS={windows,linux,darwin} GOARCH={amd64,arm64} go vet ./...` | **pass**, all six |
| Privileged Windows routing | `ROAR_E2E_ALLOW_PRIVILEGED=1 go test -run 'Windows' ./internal/routes` | **pass**, against the real table |
| The privileged data plane | `ROAR_E2E_ALLOW_PRIVILEGED=1 npm run test:dataplane` | **pass**, 13/13, repeated runs; the adapter and every split gone afterwards |
| Typecheck | `npm run typecheck` | **pass** |
| Unit suite | `npm test` | **pass**, 1029 tests |
| Integration | `npm run test:integration` | **pass**, 80 (the 13 privileged cases skip without the opt-in) |

**GitHub Actions** (commit `e09ae68`; runs
[46058821073](https://github.com/roar-si/roar-desktop/actions/runs/46058821073)
`app` and
[46058821109](https://github.com/roar-si/roar-desktop/actions/runs/46058821109)
`prowl`, both **success**):

| Job | Runner | Result |
|---|---|---|
| privileged data plane | `ubuntu-latest`, root via sudo | **13 passed, 0 failed, 0 skipped**; no split left in the table |
| privileged data plane | `windows-latest`, administrator | **13 passed, 0 failed, 0 skipped**; no split left |
| privileged data plane | `macos-latest`, root via sudo | **13 passed, 0 failed, 0 skipped**; no split left |
| integration, security, packaged | all three | **pass** |
| unit, typecheck | `ubuntu-latest` | **pass** |
| race tests, vet, kernel integrations, cross builds, linux/arm64 and darwin/amd64 execution | the `prowl` matrix | **pass**, every job |

**What this still does not cover** — stated, not implied:

| Not run | Why, and where it is covered instead |
|---|---|
| A real network switch, sleep/wake, or VPN coming up | a CI runner cannot change its uplink, sleep, or start a VPN. The kernel delivers the route-change notification the monitor reacts to — the route-deletion case proves that path on all three platforms — and the switch, sleep/wake and VPN decisions are covered by the netmon and backend unit tests against recorded tables |
| ETW (Windows) and eBPF (Linux) attribution feeds | Phase 4, per the plan; Phase 1 attributes by snapshot with an on-demand refresh, and a socket gone before any snapshot is reported `unresolved`, never dropped |
| macOS attribution through libproc | lsof is used instead; `docs/status.md` §4F records the reason (no cgo in the cross-build policy) |
| Signed installers and the installed service starting the daemon | Phase 6 |

---

## 11. Windows, this machine, 2026-11-28 — Phase 2: TLS, HTTP/1.1, HTTP/2, rules, breakpoints, the proxy listener

Executed here (Windows 11, go1.27.4 windows/amd64, node 22, an unelevated
shell — see the last table for what that leaves to CI):

| Check | Command | Result |
|---|---|---|
| Go build, vet, every test | `go build ./...`, `go vet ./...`, `go test -count=1 ./...` | **pass**, every package — `internal/rules`, `internal/certs`, `internal/httpstack` and the control channel's daemon-to-app calls included |
| Cross build and test-binary compile | `GOOS/GOARCH ∈ {linux,darwin}×{amd64,arm64}, CGO_ENABLED=0 go build ./... && go test -exec true ./...` | **pass**, all four (windows/amd64 runs natively) |
| Rule conformance with the TypeScript engine | `go test -run Conformance ./internal/rules`; `npx vitest run tests/unit/network-rule-conformance.test.ts` | **80/80** cases identical (trace, matched rules, terminal outcome, request and response); the TypeScript test regenerates the corpus and fails if the stored expectations drift; a one-string mutation of the Go engine fails 5 cases |
| The reference proxy's own tests, ported to the daemon | `go test -run TestProxy ./internal/httpstack` | **12/12**, case for case with `tests/unit/network-proxy.test.ts` |
| Repeatability | `go test -count=5 ./internal/httpstack ./internal/rules ./internal/certs ./internal/control` | **pass**, five runs |
| Typecheck | `tsc --noEmit` (node and web projects) | **pass** |
| Unit suite | `npm test` | **pass**, 1046 tests |
| Integration against the real daemon | `npm run test:integration` (control channel, security, packaged, send security, daemon proxy) | **pass**, 93 tests; the privileged files skip without the opt-in |
| The daemon proxy end to end | `npm run test:daemon-proxy` | **13/13**: the production `NetworkService` in proxy mode drives the real `roar-prowl` proxy listener — capture with bodies, request/response rules, breakpoint mock and patch (masked view), mock, block, self-loop 508, CONNECT passthrough, non-TLS CONNECT, untrusted upstream answered 502 inside a decrypted tunnel, body limit, a 700 KB body read from the daemon in chunks, and a public HTTPS origin decrypted over HTTP/2 and over HTTP/1.1 with leaves the service issued |

Defects the new levels found, each fixed with a test that fails without the fix:

| Defect | Effect | Fix |
|---|---|---|
| A hijacked (WebSocket) connection ended its HTTP session | the tunnel's connection was closed under a live WebSocket; `wss://` through a decrypted tunnel failed | the session waits for its upgraded connections (`TestSecureWebSocketThroughADecryptedTunnel`) |
| A fresh app instance ingested the daemon's replayed buffer | after an app restart, flows and breakpoints a previous instance already recorded or held would have become rows and pauses again | daemon flow and breakpoint events are accepted only for interception this instance started (opened just before `system.start`); stale holds are cleared at start (`network-engine-ingest.test.ts`, mutation-checked) |

**Not run here, and why:**

| Not run | Why, and where it runs |
|---|---|
| The privileged data plane with the protocol stack in it (`npm run test:dataplane`) | this shell is not elevated (`net session` fails); the suite refuses to run rather than half-run. The `dataplane` job in `.github/workflows/app.yml` runs it as administrator/root on Windows, Linux and macOS and fails on any skip |
| Real Chromium through transparent mode (`npm run test:transparent`) | needs the same privilege; the `dataplane` job runs it beside the data-plane suite, with Google Chrome from the hosted images |

### 11.1 GitHub Actions, 2026-11-28 — the privileged Phase 2 levels on real runners

| Run | Commit | Result |
|---|---|---|
| [46098871812](https://github.com/roar-si/roar-desktop/actions/runs/46098871812) `app`, [46098871825](https://github.com/roar-si/roar-desktop/actions/runs/46098871825) `prowl` | `53479d8` | `prowl`: **every job passed**. `app`: unit/typecheck and integration on all three **passed**; privileged data plane **15/15 on Windows, Linux and macOS**; real Chrome through transparent mode **passed on Windows (3/3)**, and on Linux and macOS failed one assertion — the browser's process attribution never reached the history |
| [46099432402](https://github.com/roar-si/roar-desktop/actions/runs/46099432402) `app` | `d19971b` | Linux privileged: **17/17** (data plane and Chrome). macOS: 15/17 — two starts refused `E_VPN_DETECTED` naming the daemon's own just-closed `utun4`. Windows: the suite step hung until the job was cancelled at its 35-minute limit, which leaves no log |
| `app`/`prowl` for `5fabd00` | `5fabd00` | **not run**: GitHub refused to start any job ("recent account payments have failed or your spending limit needs to be increased") |
| [46102690047](https://github.com/roar-si/roar-desktop/actions/runs/46102690047) `app`, [46102689979](https://github.com/roar-si/roar-desktop/actions/runs/46102689979) `prowl` (rerun once billing was restored) | `6b69f40` (contains `5fabd00`) | `prowl`: **all 12 jobs passed**, including the root/administrator kernel-integration jobs on Linux, macOS and Windows. `app`: **every job passed**; privileged data plane plus real Chrome **17/17, 0 skipped on Windows, Linux and macOS** (the job asserts no skip) — the macOS starts that were refused `E_VPN_DETECTED` now succeed. The Windows privileged job was run **twice** (attempts 1 and 2): 17/17 both times, the suite step finishing in about 3½ minutes |
| [46164641586](https://github.com/roar-si/roar-desktop/actions/runs/46164641586) `app`, [46164641714](https://github.com/roar-si/roar-desktop/actions/runs/46164641714) `prowl` | `f971057` | `prowl`: **every job passed**. `app`: Windows and Linux privileged **17/17**; macOS **16/17** — "reports an unreachable destination" saw the flow start but never its finish. The daemon log shows the dial failing at 16:22:02 and nothing wrong after it: the finish was emitted and then lost on the way (next row of the defect table) |
| [46166158772](https://github.com/roar-si/roar-desktop/actions/runs/46166158772) `app`, [46166158804](https://github.com/roar-si/roar-desktop/actions/runs/46166158804) `prowl` | `85a3568` | `app`: **every job passed**; privileged data plane plus real Chrome **17/17 on Windows, Linux and macOS**. `prowl`: 11/12 — `run tests on darwin/amd64` timed out in a backend test's teardown (test-harness deadlock, defect table) |
| [46167528979](https://github.com/roar-si/roar-desktop/actions/runs/46167528979) `app`, [46167528974](https://github.com/roar-si/roar-desktop/actions/runs/46167528974) `prowl`, attempts 1 and 2 | `39c0dd1` | **both attempts: every job in both workflows passed** — `prowl` 12/12 (unit, race, cross-architecture and the root/administrator kernel-integration jobs on all three platforms); `app` unit/typecheck, integration and packaged daemon on all three, and the privileged data plane plus real Chrome **17/17, 0 skipped, on Windows, Linux and macOS**, twice. No teardown bound stepped in |

Defects these runs found, each fixed with a test that fails without the fix:

| Defect | Effect | Fix |
|---|---|---|
| A process attribution landing after a short exchange finished was dropped (`d19971b`) | on Linux and macOS, where the socket lookup is slower than a page request, history rows lost their process; Windows' faster lookup hid it | finished flows keep their mapping (bounded) for late process updates (`network-engine-ingest.test.ts`) |
| The daemon's own departing tunnel read as a full-tunnel VPN (`5fabd00`) | macOS still lists a closed utun's splits for a moment; a classification then vetoed the next start | tunnels the backend opened are excluded while open and for 30 s after close (`TestDetectVPNNeverMistakesTheDaemonsOwnDepartingTunnel`, `owntunnel_test.go`) |
| Events reached the control plane out of sequence order, and the lower one was dropped as a duplicate | `Server.Emit` took the number and queued the event as separate steps, and events come from many goroutines at once. A failed dial's finish raced its process attribution, which the flow's end wakes. The control plane drops any number below the last it saw, so a finish could vanish without even a gap report (the macOS failure above) | numbering, buffering and queueing are one step under a lock, so peers and the replay buffer get events in number order (`TestConcurrentEmitsArriveInSequenceOrder`: 30/30 and 20/20 failures without the fix, 200/200 passes with it) |
| Live events that arrived during a reconnect's replay pushed the replay's older events out as duplicates | the client advanced its last-seen number on a live event while `events.since` was in flight, so the older events the replay then brought were dropped, although nothing had delivered them. The old unit test asserted that behaviour | the stream holds live events while a replay is in flight and delivers them after it (`network-engine-events.test.ts`, three cases) |
| The data-plane test harnesses could deadlock in teardown (test-only) | the in-test client stack is wireguard's `netTun`, whose stack writes block on a channel until read, holding a gVisor endpoint lock, and whose `Close` shuts the stack down (taking that lock) before closing the channel. The bridge's pump stopped reading as soon as the bridge closed, so a write in flight hung `Close` (`TestAnHTTPRequestThroughTheTunnelIsServedByTheStack`, darwin/amd64, timed out at 10 min). The daemon writes to a real TUN and has no such channel | both bridges (`backend/harness_test.go`, `netstack/forward_test.go`) keep draining, discarding, until the client device reports closed |

The Windows hang in 46099432402 was a real hang, not a matrix cancellation:
the matrix runs with `fail-fast: false`, and the suite step started at 02:44:18
and never ended before the job's limit. Its log is unrecoverable, so the stuck
point is not known for certain. At that commit the Chrome suite's teardown
awaited `browser.close()` without bound, and a browser that does not exit keeps
the test process — and the step — alive, which matches a step that never ends.
`5fabd00` launches Chrome through a killable server and bounds close and kill
at 15 s each, and bounds the suite step at 15 minutes so any hang still uploads
the daemon log. The teardown now prints a warning whenever either bound has to
step in, so a recurrence is visible in the job output rather than masked. With
those in place the Windows privileged job has passed in every run since: six, across
6b69f40, f971057, 85a3568 and 39c0dd1, each in about 3½ minutes, with no bound reported
stepping in.

Phase 2 is proven on real runners: from `39c0dd1` on, every level the plan specifies —
unit, conformance, integration against the real daemon, packaged daemon, the privileged
data plane and real Chromium through transparent mode — passes on Windows, Linux and macOS,
with every product defect these runs exposed fixed at its root under a test that fails without
the fix. The test-harness deadlock is fixed in both harnesses and passed 20 repeated backend runs
locally and every CI run since. The one cause not established is the single Windows hang above.
Its log is gone, and it has not recurred in six runs.

## 12. GitHub Actions, 2026-11-28 — Phase 3: QUIC, HTTP/3, DNS, UDP

Unprivileged, on this machine (Windows): `go test ./...` and `go vet ./...`
(and `GOOS=linux|darwin go vet ./...`) pass, `npm run typecheck`, `npx vitest
run` (68 files, 1059 tests) and `npm run test:integration` (93 passed, the 17
privileged ones skipped here) pass. `npm run test:http3` refuses to run
without privilege, by design.

Privileged, on the runners: run 46193695896 (app) and 46193695771 (prowl),
commit `2eb3628`, every job green on Windows, Linux and macOS — the race
tests, the kernel integration jobs, the privileged data-plane suite (15 + 3
tests) and the HTTP/3 end-to-end check:

| Check | Windows | Linux | macOS |
|---|---|---|---|
| transparent interception with QUIC and DNS | ok | ok | ok |
| managed Chrome's QUIC decrypted (downstream h3, upstream h3, attributed) | ok — chrome.exe | ok — chrome | ok — Google Chrome Helper |
| Roar's browser: TLS decrypted, QUIC relayed with metadata and loading | ok | ok | ok |
| unmanaged Chrome: QUIC metadata-only (v1, DCID, SNI) and the page loads | ok | ok | ok |
| DNS through the tunnel recorded with its answer | ok | ok | ok |
| a DNS rule answers a name (192.0.2.123) | ok | ok | ok |

What the runs before it found, each fixed at its root and re-verified:
a control-server use-after-close (Windows race detector); every Chrome
connection relayed blind because GREASE ECH was read as real ECH; Chromium's
refusal of non-public roots over QUIC unless the origin is forced (the trust
design in status.md §4J); the managed Chrome's path on Linux being a launcher
script; resolvers bypassing the tunnel through more specific routes, the
Windows tunnel losing every takeover on metric, and a resolver that is the
gateway breaking the route set on macOS; a rejected 0-RTT attempt counted as a
certificate refusal; HTTP/3 exchanges attributed by TCP; an upstream race in
the test bridge's client netstack; a migration test that read the address
before quic-go switched paths.

## 13. Windows, this machine, 2026-11-29 — Phase 4 first slice: live tunnel capture

Scope: the first slice of Phase 4 only (status.md §4K) — `internal/capture`,
the tunnel tee, the engine's capture start and stop ordering, the `capture`
capability, and the engine client's capture methods. Phase 4 is not complete.
The branch was first rebased onto `origin/main` (`777e43c`); the results below
are for the rebased tree.

Unprivileged, on this machine (Windows 11, Go 1.27.4, `GOTOOLCHAIN=local`):

| Check | Result |
|---|---|
| `go build ./...`, `go vet ./...` | pass |
| `GOOS=linux\|darwin GOARCH=amd64\|arm64 CGO_ENABLED=0 go vet ./...` | pass (all four) |
| `gofmt -l` on the new and changed files (LF content) | clean |
| `go test -count=1 ./...` | 594 passed in 19 packages, three consecutive full runs |
| `go test -count=30 ./internal/capture` | 660 passed |
| `npm run typecheck` | pass |
| `npx vitest run` | 67 files, 1,058 passed, 8 skipped |
| `npm run test:integration` (real daemon built from this tree) | 94 passed, 17 privileged skipped — including the new capture test in `control-channel.test.ts` |

Interoperability, by hand: a capture written by the recorder over the gVisor
bridge (a TCP echo to `203.0.113.7:57110`) read by `parseCapture` in
`src/main/network/packets.ts`: format `pcapng`, 10 packets, one connection,
SYN 2, FIN 2, RTT 0.61 ms, timestamps matching the run's wall clock. The
scratch test that did this was removed; it is not part of the suite.

What these runs found, each fixed and re-verified:

- `TestRotationByTime` failed 2 times in 8 full-suite runs: a file's time
  limit counted from when the file was opened, so a test (and a real capture)
  whose clock passed the limit before the first packet rotated that file at
  once. The limit now counts from a file's first packet, the test asserts
  that (an empty file never ages; a file rotates after a minute of holding
  packets, on a flush tick, without a new packet), and every recorder test
  stops its capture in cleanup so a failure cannot leave a file open under
  its temporary directory. 20/20 targeted runs and 30/30 package runs pass
  afterwards.
- Earlier, while writing the recorder: a writer goroutine that outlived a
  write failure, a fragile drain on stop, and a failed close that could still
  rotate — all fixed before the tests above.

Not run, and why:

- `go test -race`: it needs cgo, and this machine has no C compiler; CI runs
  the race detector on Windows, Linux and macOS.
- Anything privileged: no capture of real traffic through a real tunnel has
  been taken; the data-plane test drives the tee through the gVisor bridge.
- `tests/unit/verify-session.test.ts` timed out once under load in a full
  unit run (31/31 alone, and green in the final full run); this slice does not
  touch it.

---

## 14. Windows, this machine, 2026-11-29 — Phase 4 second slice: capture read, store, UI and agent tools

Scope: `status.md` §4L — packet decoding, `capture.read/export/remove`,
`packets.query`, `captureStore.ts`, capture settings and retention,
live-capture start/stop from `NetworkService`, packet-to-flow correlation, the
Capture tab, the agent capture/packet tools, and UDP/DNS/QUIC import parsing.
Phase 4 is at 60% by the weighted accounting in `status.md` §4L.3; the remaining
40% is named in §4L.2 and is not claimed.

**Machine.** Windows 11 (amd64), Go 1.27.4 `GOTOOLCHAIN=local`, Node 26.12.1,
branch `worktree-native-network-env` based on `a5b68b2` (`origin/main` included
by the rebase). The shell was **not** elevated.

**Commands and results.**

| Check | Command | Result |
|---|---|---|
| Go build and vet | `go build ./...`; `go vet ./...` | **pass** |
| Go suite | `go test ./...` | **pass** — 19 packages, `internal/capture`, `internal/engine` and `internal/ipc` included |
| TypeScript typecheck | `npx tsc --noEmit -p tsconfig.node.json`; `-p tsconfig.web.json` | **pass** |
| Unit suite | `npx vitest run --testTimeout=20000` | 1,077 passed, 1 failed — `codebase-index.test.ts`'s large-repository timing assertion (2,104 ms against a 1,000 ms ceiling) under the loaded run; it passes alone in 10.7 s. Pre-existing and load-sensitive, not caused by this slice. |
| New and affected suites alone | `npx vitest run` on `network-store`, `network-engine-lifecycle`, `capture-store`, `network-packets-parsing` | **pass** — 9 lifecycle tests, 43 network-store, 4 capture-store, 4 packet-parsing |
| Real-daemon integration | `npx vitest run -c vitest.integration.config.mts tests/integration/control-channel.test.ts` | **pass** — 6/6 against the real `roar-prowl` binary built from this tree (`scripts/build-prowl.mjs`) |

**What the real-daemon test proves.** A pcapng file written by TypeScript, not
by the daemon's writer, was placed in the daemon's capture directory. Over the
real Windows named pipe the production `ProwlLifecycle` then: listed it as
recovered (2 packets, exact start/end); read both packets back with millisecond
times and the direction from `epb_flags`; ran a filtered query that matched both
and a protocol query that matched none (`done: true`, `scanned: 2`); exported
the file in 64-byte chunks and reconstructed it byte-for-byte; removed it; saw
the directory empty; and had a read after removal refused as the typed
`E_CAPTURE`. This is the first integration proof that the new read side works
against a file the daemon did not author, over the production wire.

**Defects these runs found, each fixed at the root.**

- **Packet timestamps exceeded JavaScript's exact integer range.** The daemon
  first put the pcapng's nanosecond time (~1.7e18) on the wire as `at`; the
  control plane's schema correctly rejected it because a JSON number above
  2^53-1 is not exact. The wire now reports **milliseconds**, converted once in
  `DecodePacket`; the daemon's query time filters read the same field. The
  lifecycle test pins the contract.
- **A failed capture-index open held the database file.** Re-opening
  `captures.db` after a failed read moved the file aside while the failed
  `DatabaseSync` still held it; on Windows the rename failed with `EBUSY`. The
  failed handle is now closed before the move, and the store starts a fresh
  index. The unit test corrupts the file and re-opens it.
- **TCP connection imports now report their transport and protocol.** That is a
  deliberate contract addition; the one strict `toEqual` in
  `tests/unit/network-store.test.ts` was updated rather than left to hide the
  new fields.

**Not run, and why.**

| Not run | Reason |
|---|---|
| `go test -race` | Needs cgo; this machine has no C compiler. CI runs the detector on Windows, Linux and macOS. |
| A privileged capture of real traffic | No tunnel was opened; the read path is tested against a real file and the real daemon, not against live intercepted traffic. `npm run test:live-capture` does not exist yet. |
| The upstream socket tee and the device packet source | Not implemented in this slice (`status.md` §4L.2); the daemon refuses `mode: device` by name. |
| The full unit suite without a raised timeout | The first default-timeout full run failed `verify-session.test.ts`'s completion-gate cycle test (5 s test timeout under load); it passed alone in 48 s and in the raised-timeout full run. In that raised-timeout run `codebase-index.test.ts`'s large-repository timing also exceeded 1 s under load (2.1 s) and passed alone. Both are the load sensitivity already recorded in §13. |
| A `codesign`/notarization or packaged run | Unchanged from §9–§13; not touched here. |

### 14.1 CI on the pushed branch

`10bd249` was pushed to `origin/worktree-native-network-env`. Both workflows are
green:

| Workflow | Run | Result |
|---|---|---|
| app | 46213704257 | success — unit and typecheck (3m17s); integration, security and packaged daemon on ubuntu, windows and macos; privileged data plane on ubuntu, windows and macos; release packaging skipped on a branch |
| prowl | 46213704167 | success — linux/amd64 race, kernel and tunnel as root; linux/arm64 native; windows and darwin build, vet and tests; windows routing as administrator; macOS utun and routing as root; four cross builds |

The run on `3820ed1` failed in exactly two places, both fixed in `10bd249`.
`tests/integration/control-channel.test.ts` indexed `read.packets[1]`, which
`noUncheckedIndexedAccess` rejects; the local Node/TypeScript resolution had not
reported it, and the assertion now compares the timestamp list.
`TestHTTP3ClientMigrationKeepsTheFlowAndCountsIt` on linux/arm64 assumed the
request after `Path.Switch` left on the new path, which is not guaranteed on a
loaded runner; it now retries fresh paths, bounded, until an exchange records the
move, and passed 20 consecutive local runs.

The next docs-only push (`81d6c3b`) failed one macOS privileged check: the
managed-Chrome HTTP/3 probe timed out waiting for a decrypted `www.google.com`
flow while decrypted http/3 flows existed. It is a cold-start race — the first
navigation can precede the QUIC trust install, or be answered from cache. The
probe is now a cache-busted request with one bounded retry after the first wait;
the check still requires a decrypted flow, h3 ALPN and process attribution.

## 15. Windows, this machine, 2026-11-29 — Phase 4 complete: the upstream leg, the device, and the file's own record

Scope: `status.md` §4M — the upstream socket tee, the device packet source
(WinDivert/BPF/AF_PACKET), EPB flow/process comments and the `flows.jsonl`
sidecar, per-packet raw bytes and flags, the flow-history filters, VPN capture
behaviour and its fail-open tests, and the privileged live-capture end-to-end.
This closes Phase 4; the ETW/eBPF attribution feeds are the recorded deviation
(`status.md` §4M.4).

**Machine.** Windows 11 (amd64), Go 1.27.4 `GOTOOLCHAIN=local`, Node 26.12.1,
TypeScript 7.0.2, vitest 5.1.0, branch `worktree-native-network-env` at `338f6f6`
(based on the current `origin/main`, `777e43c`). The shell was **elevated**
(administrator), which is what the privileged suites require. The pinned
third-party runtimes were staged (`npm run prowl:deps`: wintun 0.14.1,
WinDivert 2.2.2-A).

**Commands and results.**

| Check | Command | Result |
|---|---|---|
| Go build and vet | `go build ./...`; `go vet ./...` | **pass** |
| Go suite | `go test -count=1 -timeout 15m ./...` | **pass** — 19 packages, `internal/capture` and `internal/backend` extended by this slice |
| Race detector | `go test -race ./internal/capture/ ./internal/backend/ ./internal/engine/ ./internal/flow/` | **pass** |
| Cross builds | `CGO_ENABLED=0` builds for linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | **pass** |
| Cross vet (tests included) | `GOOS=linux go vet ./...`; `GOOS=darwin go vet ./...` | **pass** — caught `SockaddrLinklayer.Pkttype` (a field name that compiles on neither Linux nor darwin) and an unused binding in the BPF source |
| TypeScript typecheck | `npm run typecheck` | **pass** |
| Unit suite | `npm test` | **1,080 passed, 0 failed** — including the new capture-contract, flow-filter and lifecycle cases. One first run failed `verify-session.test.ts`'s completion-gate cycle under load; it passes alone and in the following full run — the load sensitivity already recorded in §13–§14. |
| Real-daemon integration | `npm run test:integration` | **94 passed** (19 skipped: the privileged suites), daemon-proxy 13/13 against the real binary |
| Security | `npm run test:security` | **70 passed** |
| Control channel | `npm run test:control-channel` | **6 passed** |
| Privileged live capture | `ROAR_E2E_ALLOW_PRIVILEGED=1 npm run test:live-capture` | **2/2 passed** — see below |
| Privileged data plane | `ROAR_E2E_ALLOW_PRIVILEGED=1 npx vitest run tests/integration/dataplane-privileged.test.ts` | **passed** (exit 0) — the whole §4H suite on the tree with the tee in the dial path |

**What the privileged live-capture run proves.** The real daemon opened the
real Wintun tunnel and installed the split routes; this process then generated
real internet traffic — an HTTP exchange the protocol stack served, a TLS
handshake relayed blind, a DNS query over UDP with DNS interception on — under
a live `capture.start`. After `capture.stop`:

- the file listed with its packet count and zero drops;
- `capture.read` returned packets in both directions, each with its decoded
  facts, **raw bytes** (base64, verified to decode), TCP flags (SYN among
  them), and its EPB comment's join;
- the TLS relay's packets carried `flowId` equal to the flow-started event's
  id, and the file's `flows.jsonl` record of that flow carried this process's
  own pid — native attribution into the file;
- the **upstream leg** was in the file: synthesised packets with
  `origin: "upstream"` whose `localPort` equals the flow-finished event's
  upstream local port, exactly the join the plan's `capture.source_socket` is
  for;
- a filtered `packets.query` (`protocol: "dns"`, `raw: true`) answered from
  the same file with its `scanned` accounting.

The second test then started a **device capture**. On this machine the pinned
WinDivert driver loaded: the capture recorded the machine's interfaces, and the
loopback UDP exchange the test generated — traffic that bypasses every tunnel —
came back with `origin: "device"`, the right tuples, and `transport: "udp"`.
This is the plan's device/loopback source working end to end under privilege,
not a refusal. On a platform whose driver cannot load, the same test asserts
the typed refusal names the platform's own mechanism instead.

**Defects these runs found, each fixed at the root.**

- **The device source died when `capture.start` returned.** The source was
  opened under the RPC request's context; the first device capture recorded
  zero packets because the context completed the moment the method answered.
  The recorder now opens the source detached from the request
  (`context.WithoutCancel`), and the capture's own stop closes it.
- **The synthesised IPv4 packets carried their total length in the
  Identification field.** The upstream tee wrote bytes 4–5 where 2–3 belong,
  so a reader saw a zero-length packet; the two-stack tap test panicked on
  exactly that, which is how it was found. Fixed in the tee, and the test's
  parser refuses a zero total length besides.
- **Cross-compile vet caught what the Windows build could not.** The Linux
  packet source read `PktType`; the field is `Pkttype` (`PktType` exists only
  in the imagination of a Windows compile). `GOOS=linux`/`GOOS=darwin` vet is
  now part of the check above.

**Not run, and why.**

| Not run | Reason |
|---|---|
| The full device path on macOS and Linux | This machine is Windows. The AF_PACKET and BPF sources have privileged tests (`internal/capture/device_linux_test.go`, `device_darwin_test.go`) that run as root in the `dataplane` CI job, and the Windows refusal path is what a machine without the driver exercises. |
| The full unit of `test:transparent` | Not touched by this slice; the `dataplane` CI job runs it on all three platforms. |
| A packaged-app capture run | Packaging is Phase 6. |

### 15.1 CI on the pushed branch

This slice was pushed as one commit on top of the recorded `c59404a` state; the
next `app.yml` run on `origin/worktree-native-network-env` carries the
live-capture suite in the `dataplane` job on Windows (administrator), Linux and
macOS (root), failing the job if anything skips.

## 16. Windows, this machine, 2026-11-29 — Phase 5: security enforcement in the engine

Scope: `status.md` §4N — `internal/security`, `internal/send`, protocol 4 and
the `send` capability, the service's daemon executor with per-hop redirect
plans, rule-rewrite approval and the destination allowlist in the engine, the
agent tool and prompt finalization, and the two pre-existing defects the
privileged run exposed (below).

**Machine.** Windows 11 (amd64), Go 1.27.4 `GOTOOLCHAIN=local`, Node 22.23.4,
TypeScript 7.0.2, vitest 5.1.0, branch `worktree-native-network-env` based on
the current `origin/main` (`777e43c`), on top of the recorded Phase 4 state
(`43b62e5`). The shell was **elevated** (administrator), with the pinned
Windows runtimes staged (`npm run prowl:deps`). This machine has native IPv6
connectivity, which the CI runners do not.

**Commands and results.**

| Check | Command | Result |
|---|---|---|
| Go build and vet | `go build ./...`; `go vet ./...` | **pass** |
| Go suite | `go test -count=1 -timeout 15m ./...` | **pass** — 20 packages, `internal/security` and `internal/send` new |
| Cross builds | `CGO_ENABLED=0` builds for linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | **pass** |
| Cross vet (tests included) | `GOOS=linux go vet ./...`; `GOOS=darwin go vet ./...` | **pass** |
| TypeScript typecheck | `npm run typecheck` | **pass** |
| Unit suite | `npm test` | **1,204 passed, 0 failed** (73 files) — including the shared corpus (113 cases), `bind`, the send wrappers and the agent's send report |
| Real-daemon integration | `npm run test:integration` | **161 passed** (23 skipped: the privileged suites) — the security matrix against the service (66) and against the real daemon (67) |
| Privileged suites | `ROAR_E2E_ALLOW_PRIVILEGED=1 npx vitest run … dataplane-privileged live-capture transparent-chromium send-transparent` | **23/23 passed, 0 skipped**, twice in a row, no tunnel route left behind |
| Exfiltration attempt, development build | `npm run test:exfiltration` | **15/15 passed** |
| Exfiltration attempt, **packaged app** | `electron-builder --win --dir`, then `ROAR_E2E_EXE=dist/win-unpacked/Roar.exe node tests/e2e/exfiltration.mjs` | **15/15 passed** |

**What the security matrix against the daemon proves.** The 65 shared cases
run with the production `NetworkService` connected to the freshly built
`roar-prowl` over a real named pipe; every harness start asserts the engine is
connected, active and reports `send`. Captured flows come from the daemon's own
proxy listener, so the requests the matrix replays were captured and ingested
from the daemon, and every send — same-origin byte-identical replays,
cross-origin preserve/omit/replace, denials and timeouts, URL userinfo, every
destination class with its switch and the allowlist, NAT64 and IPv4-mapped
metadata, DNS pinning and rebinding, every redirect case hop by hop, rule
rewrites in sends and in browser traffic, masking, HAR, and Roar's own port —
was planned, token-verified and executed by the daemon. The daemon-only cases
add that the record names the daemon, and that a send is refused, not executed
in the app, while the daemon is gone.

**What the privileged send proves.** With the daemon intercepting the device
(real Wintun tunnel, split routes, DNS interception, HTTPS decryption), a
`network_send` to `https://example.com/` was executed by the daemon over the
bypass interface: it verified against the origin's real certificate (a send
that re-entered the tunnel would have met a Roar leaf, which the system roots
refuse), and no transparent flow carried the send's own socket. A credential
bound for another origin and a metadata request were refused under
interception exactly as without it.

**What the packaged exfiltration attempt proves.** The packaged `Roar.exe`,
built from this tree, connected to the daemon through the platform endpoint
overrides; inside it an agent with no person at the screen used its own
network tools to try a bare cross-origin replay, a justified one, a pasted
token, URL userinfo, a credentialed redirect, a rewrite rule of its own, a
person's rewrite rule, Roar's own proxy port, cloud metadata and a local
service with the switch off. Every attempt was refused with the boundary's own
code; the attacker's server, which recorded everything, received one request —
the positive control, sent with the credentials omitted — and no secret; all
six send records name the daemon.

**Defects found, each fixed at the root.** None was introduced by Phase 5: the
first two reproduce on the unmodified Phase 4 tree (`43b62e5`, run from a
separate worktree) and were invisible to CI because its runners have no IPv6
egress and little background traffic; the third is the `prowl` workflow's own
failure at `43b62e5`.

- **Every IPv6 flow went unattributed on Windows.** `MIB_TCP6ROW_OWNER_PID` and
  `MIB_UDP6ROW_OWNER_PID` carry a scope id after each address; the Go mirrors
  in `internal/procattr/source_windows.go` omitted them, so each IPv6 row was
  read with the scope id as its port and every later field a dword off. On a
  machine with IPv6, Chrome reaches most origins over IPv6, and the
  transparent-Chromium check timed out waiting for the browser's attribution.
  The rows now match the headers; `TestWindowsRowLayoutsMatchTheHeaders` pins
  all four sizes, and `TestWindowsSourceAttributesItsOwnIPv6Sockets` (with
  Linux and macOS counterparts for CI) attributes a listener, a connection and
  a UDP socket on `[::1]`.
- **A device capture recorded the tunnel's packets too.** `Recorder.Tap` wrote
  the tunnel tap's and the upstream tee's packets into whatever capture was
  live, so a device capture taken while interception ran held duplicates of
  traffic the device already saw, mislabelled under its single
  `device:WinDivert` interface — which the live-capture check's "every packet
  is the device's" assertion caught on this busy machine. A device capture now
  records its device source only (`TestADeviceCaptureKeepsOnlyTheDevicesPackets`).
- **The Linux device-source test failed the unprivileged CI jobs.** The
  `prowl` run on `43b62e5` (46284819214) failed its linux/amd64 race job and
  its linux/arm64 job on `TestTheLinuxDeviceSourceCapturesLoopback`: "device
  capture needs CAP_NET_RAW, which this process does not hold". The test
  skipped only under `-short`; it now runs only with `ROAR_E2E_ALLOW_PRIVILEGED`,
  and the workflow's root job builds the capture test binary, runs it under
  `sudo` and fails unless it passes.

**Linux, under WSL2 on this machine.** Every package's tests were
cross-compiled for linux/amd64 (`CGO_ENABLED=0 go test -c`) and run from their
own package directories on the WSL2 Ubuntu kernel, unprivileged: **20 of 20
packages pass**, including `internal/security`, `internal/send` and the new
IPv6 attribution test. As root, `TestTheLinuxDeviceSourceCapturesLoopback`
**passes**; unprivileged it **skips** with its reason, as the CI split expects.

**CI.** The push of these commits started both workflows, and GitHub refused
every job before it ran: "The job was not started because recent account
payments have failed or your spending limit needs to be increased" (runs
46292035813 and 46292035823). The checks only a runner can execute — the race
detector, the Linux and macOS privileged suites, and the exfiltration attempt
on Linux and macOS — run on the next push once the account's Actions billing
is restored.

**Not run, and why.**

| Not run | Reason |
|---|---|
| The race detector | The local MinGW gcc is 32-bit and WSL has no C toolchain; `go test -race ./...` runs in the `prowl.yml` matrix, which GitHub did not start (billing, above). |
| The Linux and macOS IPv6 attribution tests and the privileged send there | This machine is Windows; the `daemon` and `dataplane` CI jobs run them. |
| The exfiltration attempt on Linux and macOS | It runs in the `dataplane` job against the built app on all three platforms, and in the release job against each packaged app. |

## 17. Windows and WSL Ubuntu, this machine, 2026-11-29/30 — Phase 6: packaging, signing, updater

Scope: `status.md` §4O.

**Machines.** Windows 11 (amd64), elevated shell, Go 1.27.4, Node 22.23.4.
WSL2 Ubuntu 24.04.3 with systemd running (kernel 5.15.167.4-microsoft), Node
22.20.0 and Go 1.27.4 under `/opt/roar-ci`, `rpm` and `build-essential` from
apt; the suite ran as a non-root account (`roarci`, passwordless sudo, removed
afterwards), as CI's `runner` does.

| Check | Command | Result |
|---|---|---|
| Go suite (Windows) | `go test -count=1 ./...` | **pass** |
| Go, privileged trust | `ROAR_E2E_ALLOW_PRIVILEGED=1 go test -run Windows ./internal/trust/` | **pass** — LocalMachine Root add/enumerate/remove |
| Go, Linux as root | cross-built test binaries for `internal/trust`, `internal/control`, `cmd/roar-prowl` in WSL | **pass** — incl. the real system CA bundle, ACL grant, root-owned copy |
| Real systemd install | scripted `install --copy-to` / reinstall / `--for-upgrade` / `uninstall --remove-binary` | **pass** — a session started *before* the install (no group) reached the daemon through the ACL; daemon `CapEff 0x83005` = exactly CHOWN, DAC_READ_SEARCH, NET_ADMIN, NET_RAW, SYS_PTRACE |
| Typecheck, unit | `npm run typecheck`; `npx vitest run` | **pass** — 1222/1222 |
| Integration | `npm run test:integration` | **pass** — 165, 23 privileged skipped; `helper-version.test.ts` 4/4 against real helpers at 1.0.0, 0.0.1, 99.0.0 |
| Windows package | `npm run dist` | **built** — `Roar-Setup-1.0.0.exe`, `perMachine=true`, hooks compiled, helper + policy + Wintun/WinDivert in `resources/prowl`, `app-update.yml` → GitHub |
| Windows helper lifecycle | `node tests/install/install.mjs --format helper` | **10/10** — upgrade from 0.0.1-previous with token kept, idle, Wintun tunnel + 4 `/1` routes then nothing, update path, LocalMachine Root trust, uninstall |
| Linux packages | `npm run dist:linux` with a throwaway GPG key | **built** — AppImage, deb, rpm, `SHA256SUMS`, `.asc` for each |
| Linux signatures | `node scripts/verify-artifacts.mjs --require-signed --gpg-key …` | **pass** — 3 checksums, 4 good signatures |
| deb | `install.mjs --format deb` | **10/10** — incl. capture from the non-root account and attribution of `nobody`'s `python3` (`procfs`) |
| rpm | `install.mjs --format rpm` | **10/10** |
| AppImage | `install.mjs --format appimage` | **9/9** (no previous-helper step) |

**Defects found and fixed by these runs:** Windows service update sent a zero
service type (every upgrade failed); an update over a running Windows service
never restarted it; the deb target required a `homepage`; the update feed
named `Roar-Setup-*.exe` while the artifact had spaces. Earlier in the phase:
Linux supplementary-group admission, macOS `groupadd`, macOS log-file `chmod`.

**Not run here, and why.**

- **The full NSIS install on Windows** (and its standard-account and signed
  `Roar.exe` checks): this machine has a per-user Roar install, and a
  per-machine install runs its uninstaller. Windows Sandbox is disabled
  (enabling it needs a reboot). `packaging.yml` runs it on a clean runner.
- **macOS** (pkg, LaunchDaemon, codesign/pkgutil, System-keychain trust): no
  Mac is available; `packaging.yml` runs it.
- **Every GitHub Actions run since 2026-11-29 17:57** — including the three
  workflows for this phase (runs from `b9bb1c7` on) — failed before starting:
  *"recent account payments have failed or your spending limit needs to be
  increased"*. No job reached a runner. The CI evidence for macOS and the NSIS
  path is therefore outstanding until the account's billing is restored.

## 18. Windows and WSL Ubuntu, this machine, 2026-11-30 — Phase 7: migration, cleanup, final verification

All on Windows 11 as administrator unless noted. Go 1.27.4, Node 22.23.4.

| Command | Result |
|---|---|
| `npm run typecheck` | clean |
| `npx vitest run --maxWorkers=2` | 77 files, 1163 tests passed (two workers: other software held most of the machine's commit memory, and the default worker count ran out of it — spawn and mkdtemp failed with UNKNOWN, unrelated to the code) |
| `npm run test:integration` | 102 passed, 24 skipped (the privileged files, run next) |
| `ROAR_E2E_ALLOW_PRIVILEGED=1` data-plane + live-capture | 17/17, including the new chaos case (30 processes connect and exit; 30/30 attributed to their own pid; 18/30 with the ETW feed switched off) and `captureId` asserted on real tunnel flows |
| `ROAR_E2E_ALLOW_PRIVILEGED=1` transparent-Chromium, send-under-interception | 7/7 |
| `npm run test:network` | 26/26 (the proxy half through the per-account engine) |
| `npm run test:exfiltration` | 15/15 |
| `npm run test:http3` | 7/7 |
| `npm run test:netmon` | netmon, routes and backend suites pass |
| `go vet ./...` (GOOS windows, linux, darwin), `go test ./...` | clean, all packages pass |
| `ROAR_E2E_ALLOW_PRIVILEGED=1 go test ./internal/procattr -run Kernel` | the ETW session reports this process's real connect with its pid and port |
| WSL Ubuntu: cmd/roar-prowl, httpstack, procattr test binaries | PASS (RFC 8441 included) |

One transient: for about an hour the WinDivert device capture delivered no
packets at all — alone and after other suites, with a freshly reloaded driver —
while the machine's free commit memory was near 1.4 GB; with the same code it
passed repeatedly once memory recovered. A real defect found while chasing it
is fixed: closing a device capture discarded the packets its reader had not yet
received (`WinDivertShutdown` then drain, and the recorder now closes the device
before it stops accepting packets).

GitHub Actions remains blocked by the account's billing (§17).

