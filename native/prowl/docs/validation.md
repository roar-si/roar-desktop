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
| **`-race` on macOS and Windows** | The race-instrumented build requires cgo. The Windows runner image has no C toolchain by default, and the Linux job already runs the same platform-independent test set with the detector on. The platform-specific files are thin netlink/iphlpapi/route-socket wrappers, so this is a real but small gap. |
| Executing the **linux/arm64** and **darwin/amd64** test binaries | No runner of that architecture is available. These targets are compile-checked only (`go test -c`). |
| A real **utun device** on macOS | `internal/tun`'s macOS test (`TestDarwinDeviceAgainstTheKernel`) is written and compile-checked, but creating a utun requires root and the `macos-latest` job does not run tests as root. It skips there. Running it is an operator action on a machine where `ROAR_E2E_ALLOW_PRIVILEGED=1` may be set; until then the macOS utun path has unit coverage only. |
| The Linux **TUN device** on a runner without `/dev/net/tun` | The kernel job runs `TestLinuxDeviceAgainstTheKernel` as root. If a future runner image drops the device node, the test fails with `ErrUnavailable` rather than skipping, and the job's no-skip assertion fails the build, so the loss of coverage is visible. |
| The daemon **binary**, service registration, and installer | `cmd/roar-prowl` now builds and is unit-tested, but no service unit, LaunchDaemon or installer packaging is exercised. That is Phase 6. |
| **End-to-end** browser, HTTP/2, HTTP/3, live-capture, and approval tests | Phases 2–5 are not implemented. `test:http3`, `test:live-capture`, `test:control-channel`, `test:security` and `test:packaged` scripts do not exist. |
| **TypeScript** suite in CI | The workflow is scoped to the daemon. The app's unit suite is run locally; wiring it into CI is part of the packaging phase, not this validation. |

---

## 3. `internal/tun` — what is proven locally and what only a kernel can prove

**Local, Windows, 2026-11-25.** `go build ./...`, `go vet ./...`, and
`go test -race -count=1 -timeout 10m ./...` on Windows 11 (amd64, go1.27.4):
every package passed, including `internal/tun` and the `cmd/roar-prowl`
suite. `golang.zx2c4.com/wireguard` and `golang.zx2c4.com/wintun` are now direct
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
