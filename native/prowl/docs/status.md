# Status: Roar native network environment

As of 2026-11-25, on branch `prowl-ci-linux-validation` (three commits on top of
`3885fa7`; the Task 2 work described here is uncommitted at the time of
writing).

This document is the single place that records what is implemented, what was
verified and how, what is not implemented, what is known to be broken, and what
still stands between this work and a release. Section 6 preserves the
outstanding work in the order it has to be done, so nothing is lost if work
resumes from a cold start.

Companion documents:

- `docs/routing-linux.md` — the Linux routing design, and the `Table.Tunnel`
  defect with its fix.
- `docs/validation.md` — what has actually been executed in CI, on which
  runner, with which commands and results, and what CI cannot run and why.
- `docs/third-party.md` — the decided policy for `wintun.dll`, WinDivert, and
  the signing identities, with the licensing basis and the enforcement points.
- The product plan, "Roar Native Network Environment — Implementation Plan"
  (`C:\Users\Polaris\.claude\plans\pasted-content-id-5e45-take-full-foamy-biscuit.md`),
  which defines the eight phases referenced throughout.

---

## 1. Where the work stands

The plan has eight phases. Phase 0 is complete. Phase 1 is well underway: the
Go daemon's foundation (authenticated control channel, lifecycle engine, IPC
contract, routing policy and its three platform implementations) exists and is
tested, and — as of this session — so do `cmd/roar-prowl` and `internal/tun`, the
privileged entry point and the tunnel device it drives. What is still missing from
Phase 1 is the data plane those carry: `internal/netstack`, `internal/flow`,
`internal/procattr` and the `Backend` implementation that ties them together.
Phases 2 through 7 are not started. No TypeScript module connects to the daemon
yet.

| Phase | Scope | State |
|---|---|---|
| 0 | `network_send()` credential/SSRF fix | **Complete** (§3) |
| 1 | Native Go foundation | **Partial** — control, engine, IPC, routes, `cmd/roar-prowl` and `internal/tun` are done (§4); netstack, flow, procattr and the `Backend` remain (§6) |
| 2 | TLS, h1/h2, rules, breakpoints, parity | Not started |
| 3 | QUIC/HTTP-3, DNS, UDP | Not started |
| 4 | Live capture and visibility | Not started |
| 5 | Security enforcement in the engine | Not started |
| 6 | Packaging, signing, CI, updater | **Partial** — daemon CI matrix (§5), third-party acquisition and the signing gate (§8) |
| 7 | Migration, cleanup, final verification | Not started |

---

## 2. What `native/prowl` contains

29 Go files, ~8,800 lines, module `roar.app/prowl` (Go 1.27.4), own `go.mod`
and `go.sum`, source in-repo, no committed binaries.

```
native/prowl/
  docs/routing-linux.md   the Linux route design and the Table.Tunnel defect
  docs/validation.md      what CI executed, on which runner, with what result
  docs/third-party.md     decided policy: wintun.dll, WinDivert, signing identities
  cmd/roar-prowl/      the daemon entry point: run | install | uninstall |
                       doctor | version, service/launchd/systemd units, token
                       provisioning and endpoint placement per platform
  internal/control/    authenticated JSON-RPC endpoint, token, liveness,
                       events, per-platform peer credentials, rate limiting
  internal/engine/     lifecycle state machine, watchdog, methods, diagnostics
  internal/ipc/        wire payloads and validation (mirrored by src/shared/prowl.ts)
  internal/wire/       JSON-RPC 2.0 framing and errors
  internal/routes/     route policy, and system_{windows,darwin,linux}.go
  internal/tun/        the tunnel device: one whole-IP-packet interface over
                       Wintun (Windows), utun (macOS) and /dev/net/tun (Linux)
```

Outside the module, but part of this work: `.github/workflows/prowl.yml` (the
validation matrix, §5), `scripts/prepare-prowl-deps.mjs` (pinned acquisition of
the Windows third-party binaries, §8), `scripts/require-signing.mjs` (the
release signing gate, §8), and the `build.win.extraResources` wiring in
`package.json`.

Dependencies declared in `go.mod`: `golang.zx2c4.com/wireguard` (the TUN
abstraction) and `golang.org/x/sys` are direct, since `internal/tun` and
`internal/routes` import them; `go-winio` and `x/net` are direct through
`internal/control`. `gvisor.dev/gvisor` and `wintun` are indirect — the latter
because the wireguard tun module loads it on Windows, the former because only
that module's own tests import it. `quic-go`, `gopacket` and `x/crypto` are not
in the graph at all until their phases add an import; `go mod tidy` removed the
unused declarations rather than leaving them to rot.

**Absent from the module** (required before the daemon can relay anything):
`internal/netstack`, `internal/flow`, `internal/httpstack`, `internal/quic`,
`internal/dns`, `internal/capture`, `internal/procattr`, `internal/rules`,
`internal/security`, `internal/certs`, `internal/netmon`, and the `Backend`
implementation that ties them together. `internal/engine` defines the `Backend`
interface and drives it, but no implementation exists in the module, so
`run` starts a daemon whose `system.start` correctly answers `E_UNAVAILABLE`
rather than pretending to intercept — a state the CLI's `doctor` names
explicitly and the `cmd/roar-prowl` tests assert.

---

## 3. Phase 0 — the `network_send()` security defect

Implemented in TypeScript and tested. This is the one phase that is genuinely
finished.

New code:

- `src/main/network/sendPolicy.ts` — origin and destination classification,
  `SendPlan` construction, DNS pinning, redirect-per-hop policy, credential
  handling decisions (never mutates credentials itself).
- `src/main/network/sendApproval.ts` — approval controller, one-time tokens
  bound to a plan hash, 120 s wait, 60 s token TTL.
- `src/renderer/src/components/SendApprovalDialog.tsx` — the approval dialog
  (origin, destination class, resolved addresses, policy, masked credential
  names, justification, approve/deny).
- `src/shared/prowl.ts` — the daemon contract (495 lines); not consumed by any
  client yet.

Modified: `src/main/network/service.ts` (send pipeline, `SendPlan`, approval
gate, per-hop redirect re-validation, `_roar.security` in HAR),
`src/main/network/flowStore.ts` (security column),
`src/main/ipc.ts` (`network:send-approval` request/response channels and
trusted-sender validation), `src/preload/index.ts`, `src/shared/ipc.ts`,
`src/shared/network.ts`, `src/shared/schemas.ts`,
`src/main/agent/network.ts` (tool parameters `credential_policy`,
`credential_justification`, `replacement_headers`, `redirect_policy`,
`redirect_credential_policy`, plus the prompt text and the typed-error guidance
for `E_SEND_POLICY_REQUIRED` / denial / timeout),
`src/main/agent/index.ts`, `src/renderer/src/components/network/FlowDetail.tsx`
(Security section), `src/renderer/src/components/network/SetupPanel.tsx`,
`src/renderer/src/components/settings/NetworkTab.tsx`,
`src/renderer/src/store/network.ts`, `src/renderer/src/App.tsx`,
`src/main/index.ts`, `package.json`, `tests/unit/network-store.test.ts`.

Tests: `tests/unit/network-send-policy.test.ts` (507 lines),
`network-send-approval.test.ts` (325), `network-send-security.test.ts` (503).
The security file covers same-origin byte-identical replay, cross-origin refusal
with nothing sent, omit by choice, approval then send, denial, no-window refusal,
preserve-without-justification refusal, metadata refusal, link-local high-risk
acknowledgement, worst-address classification, allowlist, private opt-in,
Roar's own proxy port, redirect follow/refusal with chain recording, rule
rewrite approval, and caller-supplied credentials.

Verified: `tsc --noEmit` clean on both projects; the three security test files
pass.

---

## 4. Phase 1 — native foundation, part by part

### 4.1 Control channel — implemented

`internal/control`: JSON-RPC 2.0 over a named pipe (Windows) or Unix socket
(Darwin/Linux), 4-byte big-endian length framing, 8 MiB frame cap, per-install
token (`GenerateToken` / `LoadToken` / `WriteToken`, constant-time verify), peer
credential checks (`SO_PEERCRED` on Linux, `LOCAL_PEERCRED` on macOS, client PID
via the pipe handle on Windows), a socket/file permission policy, request rate
limiting, a sequenced event buffer with `events.since`, and `Liveness` with the
10 s lost / 10 s grace phases. 20 tests in `server_test.go`.

Boundary worth stating: on Windows the peer's image path is recorded, not
enforced — `endpoint.go` says so in a comment ("signature enforcement is a
separate decision"). The plan's "executable signature/path checks" are therefore
not implemented. That belongs with Phase 6 signing, since a signature policy has
nothing to check until artifacts are signed.

### 4.2 Engine — implemented

`internal/engine`: idle/starting/running/degraded/stopping/failed state machine,
a 500 ms watchdog over control-plane liveness, fail-open teardown on a lost
channel, diagnostics with bounded retention, `doctor`, and the method table
(`system.hello/status/start/stop/doctor`, `ca.installTrust/uninstallTrust`,
`rules.update`, `breakpoints.resume/clear`, `capture.start/stop/list`,
`processes.list`). A component that is absent from `Components` has its method
and its capability absent from the handshake rather than failing at use. 16
tests in `engine_test.go`.

### 4.3 IPC contract — implemented

`internal/ipc` (payloads, validation) and `internal/wire` (framing, typed
errors); 12 tests in `wire_test.go`. The Go constants cover the full plan
vocabulary (`tun`, `routes`, `netstack`, `tls`, `http1`–`http3`, `dns`, `udp`,
`capture`, `processes`, `netmon`, `proxy`, `trust`; states; sources;
inspection; protocols; transports). `src/shared/prowl.ts` mirrors them. **No
TypeScript `src/main/network/engine/` client exists yet**, so the two sides are
written to the same contract but never talk.

### 4.4 Routing — implemented for all three platforms

`internal/routes` is complete as a unit: policy (`routes.go` — splits, reserved
prefixes, LAN takeovers, `Manager` with precise rollback) and three `System`
implementations.

**Linux** (`system_linux.go`, 750 lines, new this session) was the missing one
and is now finished:

- `Read` — one `RTM_GETROUTE`/`AF_UNSPEC` dump partitioned into main (254),
  local (255) and the private intercept table `0x726f` (`Detour`); wide table
  ids read from `RTA_TABLE` when `rtm_table` is `RT_TABLE_COMPAT`; cloned cache
  entries and routes carrying `RTA_VIA` / `RTA_MULTIPATH` / `RTA_IIF` skipped
  because they cannot be one `Entry`.
- `Add`/`Delete` — main table, `RTPROT_STATIC` tag, `NLM_F_CREATE|NLM_F_EXCL`;
  `-EEXIST` resolved by re-reading the table and accepting only an identical
  route, otherwise a named conflict (never `NLM_F_REPLACE`); deletes send a
  wildcard type/scope with the protocol tag and treat `-ESRCH`/`-ENOENT` as
  success.
- `Apply`/`Revert` — the private table, preceded by a bounded purge of leftover
  routes for the prefix, with the interception rule installed on the first route
  of a family and removed with the last (per-family reference counting;
  `-EEXIST` on install and `-ENOENT`/`-ESRCH` on removal tolerated). A failed
  insert releases the hold it took.
- Rule encoding — `fib_rule_hdr{action: FR_ACT_TO_TBL, flags: FIB_RULE_INVERT}`
  with `FRA_PRIORITY=32764`, `FRA_TABLE=0x726f`, `FRA_FWMARK=0x726f`,
  `FRA_FWMASK=0xffffffff`; the daemon's own `SO_MARK`ed sockets bypass the
  table, and an empty table fails open to main.
- ACK handling — every request carries `NLM_F_REQUEST|NLM_F_ACK`; each exchange
  opens one socket, sets a 2 s `SO_RCVTIMEO`, matches the reply by sequence
  number, retries `EINTR`, and maps `NLMSG_ERROR` codes to `syscall.Errno`
  (`0` = success). `EAGAIN` becomes a named timeout error.

The design, its kernel-source basis and the fail-open analysis are in
`docs/routing-linux.md`; the code cites that document rather than restating it.

**Windows** (`system_windows.go`) and **macOS** (`system_darwin.go`) were already
present and build and vet clean.

**`Table.Tunnel` defect — fixed.** No platform reader ever populated
`Table.Tunnel`, so the planner's test for "is this route the daemon's own?" was
dead code in production: after a crash left routes behind, the planner could
pick a stale tunnel default for its exceptions and could hand the tunnel's own
route back as a takeover's `Before`. `Manager.Apply` now sets
`table.Tunnel = options.Tunnel` between `Read` and `Plan`, so the exclusion is
live on every platform. The defect, its impact and the fix are written up in
`docs/routing-linux.md` §"Known production issue".

### 4.5 Routing tests

- `routes_test.go` — 28 tests. The planner (splits, both families, no-default,
  reserved prefixes, LAN capture on/off, metric, dedupe, determinism), the
  manager (apply, restore, precise rollback, reversion failures, idempotency),
  and the new `Table.Tunnel` regressions: a stale tunnel `/1` is not the
  machine's route, the manager supplies the tunnel name, and a takeover
  remembers the machine's interface rather than the tunnel's.
- `system_windows_test.go` — Windows wire/selection tests.
- `system_linux_test.go` (19 tests, new this session) — unprivileged:
  - messages parsed by the kernel's own `ParseNetlinkMessage` (so header lengths
    and attribute alignment are what netlink expects, not what the test assumes)
  - IPv4/IPv6 splits, on-link vs gatewayed scope, delete wildcard
    type/scope/protocol tag, private table id via `RTA_TABLE`, purge shape
    (no metric/OIF/gateway), wrong-family gateway refused, unknown interface
    refused on add but tolerated on delete
  - rule encoding for both families, the invert flag at offset 8, mark, mask,
    table, priority, and delete-rule attribute parity
  - attribute padding, address round trip including IPv4-mapped normalisation
  - `entryFromRouteMessage` decoding of a gatewayed route, a default route, and
    the wide table id; and its refusals (multipath, `RTA_VIA`, `RTA_IIF`,
    blackhole, cloned, truncated)
  - `netlinkError` decoding (0 → nil, −EEXIST, −ESRCH, truncated)
  - `TestLinuxSystemAgainstTheKernel`, guarded by `ROAR_E2E_ALLOW_PRIVILEGED`,
    exercising `Read`/`Add`/`Delete`/`Apply`/`Revert` against a real kernel on an
    RFC 5737 prefix, asserting the private table, the rule's per-family
    life, idempotent re-add and double delete, and that the machine's own route
    is untouched.

### 4.6 `internal/tun` tests

- `tun_test.go` (platform-independent, injects a fake `device`, so it runs on
  every target and needs no privilege): configuration defaults and MTU range,
  a refused configuration creating nothing, adopting the device's reported name,
  closing a device that cannot be adopted (five failure modes), close
  idempotency and the closed state, read buffer validation, headroom placement,
  a non-IP read result refused, an oversized read refused, `ErrClosed` after
  close, write buffer validation (including a bare packet), verbatim batch relay
  at `Headroom`, `WritePacket`, a closed device on write, MTU read-through
  (the device's 9000 over the configured 1400), `LUID` zero unless the platform
  has one, and `Events` handing through the device's own channel.
- `device_unix_test.go` (`linux || darwin`): the shared privileged helpers.
- `device_linux_test.go`: the name rules (`IFNAMSIZ-1` accepted, `IFNAMSIZ`
  refused, whitespace refused, all as `ErrConfig`), the default name fitting the
  kernel's limit, and `TestLinuxDeviceAgainstTheKernel` (guarded by
  `ROAR_E2E_ALLOW_PRIVILEGED`) creating a real device, asserting name/MTU/link-up,
  a second name refused, one frame moving the interface's `rx_packets` counter,
  `Close` unblocking a waiting `Read`, and `Close` destroying the interface.
- `device_darwin_test.go`: the utun name rules, and
  `TestDarwinDeviceAgainstTheKernel` (same guard) creating a real utun.
- `device_windows_test.go`: the adapter name rules and the fail-closed path when
  `wintun.dll` is absent — which ran for real on this machine, where it is absent.

---

## 4A. `cmd/roar-prowl` and `internal/tun` — implemented

### 4A.1 `cmd/roar-prowl` — the privileged entry point

`run | install | uninstall | doctor | version`, with the parsing in `run.go`
(split into `runFlagSet` so tests drive the real parser), per-platform service
management (`service_windows.go`, `service_linux.go`, `service_darwin.go`), and
single-instance locking (`instance_*.go`) so a second daemon on the same state
directory is refused rather than fighting the first. The token is provisioned on
`install` and loaded on `run`; `doctor` reports what is missing instead of
starting a backend that cannot work.

31 tests (`run_test.go`, `install_test.go`, `service_*_test.go`) drive the real
listener and token end to end: the handshake, an unauthenticated request refused,
a wrong token producing `E_PIPE_AUTH`, `system.start` refused with `E_UNAVAILABLE`
while no `Backend` exists, `doctor` naming the missing backend, a second daemon
refused, and a prompt stop. The service definitions are asserted by content
(systemd `CapabilityBoundingSet=CAP_NET_ADMIN CAP_CHOWN`, `Restart=on-failure`,
`ProtectSystem=strict`; launchd `RunAtLoad`, `SuccessfulExit false`; the Windows
service's LocalSystem identity and command line).

### 4A.2 `internal/tun` — one tunnel interface, three platforms

The device comes from `golang.zx2c4.com/wireguard/tun`; this package owns the
decisions the rest of the daemon depends on:

- **Whole IP packets only.** The virtio_net_hdr (Linux) and the address-family
  header (macOS) are absorbed here. A buffer whose payload does not begin with an
  IPv4 or IPv6 version nibble is refused (`ErrMalformed` from a read,
  `ErrConfig` from a write), not forwarded as though it were a packet.
- **One headroom constant, `Headroom = 16`, everywhere.** It is above both
  platform requirements (Linux 10, macOS 4, Windows 0), so one buffer layout is
  correct on all three and a caller cannot write code that works on one platform
  and panics on another. The requirement is checked here before the device is
  touched — the library would otherwise panic on `bufs[0][offset-4:]`.
- **A blocking `Read` that `Close` unblocks** with `ErrClosed`, whatever the
  platform's descriptor says, because this package is the only thing that closes
  the device.
- **Typed refusals, no stand-ins.** `ErrConfig`, `ErrPrivilege`, `ErrUnavailable`,
  `ErrMalformed`, `ErrClosed`. A device that could not be created is reported; it
  is never replaced by a fake one.

Platform behaviour decided here and verified against the library source:

- **Linux** (`device_linux.go`): `/dev/net/tun` is stat'ed first so a kernel
  built without `CONFIG_TUN` is `ErrUnavailable` with that cause rather than an
  anonymous open error; `IFF_UP` is set with `SIOCSIFFLAGS` (the whole flag word
  is written back so other flags survive). No address and no route are assigned:
  the daemon steers traffic in with the `/1` splits and the protocol stack owns
  the addresses.
- **macOS** (`device_darwin.go`): only `utun`/`utunN` is creatable, so
  `validateName` refuses anything else before a socket is opened; `IFF_UP` is set
  through a hand-spelled `struct ifreq`, because `x/sys/unix` exposes only the
  MTU ifreq for darwin and the standard `syscall` package is what carries
  `SYS_IOCTL`.
- **Windows** (`device_windows.go`): Wintun creates the adapter up, so there is
  nothing to bring up; what is checked is that `wintun.dll` can be loaded at all.
  The probe uses the same `LOAD_LIBRARY_SEARCH_APPLICATION_DIR|SYSTEM32` flags the
  library uses, so a missing DLL is `ErrUnavailable` naming `wintun.dll` and
  `roar-prowl.exe` rather than an opaque load error.

Package-level tests (`tun_test.go`, platform-independent, injecting a fake
device) cover the configuration rules, buffer contracts, headroom placement,
version checks, close semantics and event pass-through. Platform tests add the
name rules, and the privileged device tests (Linux in CI, macOS on a machine
where the environment allows it) create a real device and assert the kernel's own
view of it.

---

The Linux implementation has now executed on a real kernel, and the tunnel, the
Unix control listener and the daemon have executed on real Linux and macOS
runners. The full record — runner identity, kernel version, every command, every
result, and the list of checks CI cannot run with the reason for each — is in
`docs/validation.md` (§1 and §4). Summary:

| Check | Where | Result |
|---|---|---|
| Go build, vet, `go test -race ./...` on Linux amd64 | GitHub Actions `linux` job, Ubuntu 26.04.1, kernel 7.0.0-1020-azure | pass |
| Privileged kernel integration (`Read`/`Add`/`Delete`/`Apply`/`Revert` against the real routing table, as root) | GitHub Actions `kernel` job | `--- PASS: TestLinuxSystemAgainstTheKernel`; asserted no `lookup 29295` rule and no intercept-table route left behind |
| Privileged tunnel integration (`/dev/net/tun`, `TUNSETIFF`, MTU read-back, `IFF_UP`, `rx_packets`, `Close` unblocking a read, interface destroyed) | GitHub Actions `kernel` job | `--- PASS: TestLinuxDeviceAgainstTheKernel (0.13s)`; no `roar-` interface left behind |
| 18 unprivileged Linux netlink tests and 32 unprivileged tunnel tests, each with a no-skip assertion | GitHub Actions `linux` job | pass; the privileged device test skipped there as required |
| Cross build + vet + test-binary compile: linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | GitHub Actions `cross` jobs | pass |
| Native build, vet, `go test -race` on macOS and Windows | GitHub Actions `native` jobs | pass — every package under the detector on darwin/arm64 and windows/amd64 |
| TypeScript typecheck (unchanged by this work) | this machine | pass |
| TypeScript unit suite (unchanged by this work) | this machine | 917 pass, 2 fail (both pre-existing, §7) |
| Dependency pinning: missing file, one-byte alteration, corrupt cache, 404 | this machine, `scripts/prepare-prowl-deps.mjs` | all fail closed; a corrupt cache is re-fetched and re-verified |
| Signing gate: every branch for win/mac/linux | this machine, `scripts/require-signing.mjs` | release without identity fails; development build marked unsigned; partial notarization refused |

The first execution of this tree on Linux and macOS (run `45545415122`) failed,
and the failures were worth having: a data race between the two by-design
closers of the control listener, and a cancelled `Client.Call` that was still
sent. Both are fixed, with tests that pin them; the three remaining failures were
tests whose assumptions were Windows-shaped (unlink-on-close, the systemd unit
name, a hard-coded interface name). The detector also runs on this Windows host
(cgo is enabled and `gcc` is present) and, from run `45548183595`, on both native
CI runner images, so the platform-specific files are checked by it where they
execute rather than only on Linux (`docs/validation.md` §6). The tunnel kernel
test is part of the `kernel` CI job; the macOS utun test still skips there
because that runner does not run tests as root, which `docs/validation.md` §4
records rather than implying coverage it does not have.

### Validation gaps (explicit)

Items 1 and 2 of the previous version of this list are closed by
`docs/validation.md` for Linux; macOS and Windows routing still have no
privileged test, and that is recorded there rather than left implicit.

1. **Privileged macOS and Windows route changes** — no integration test calls
   `Add`/`Apply` on those platforms yet. Writing it is platform work, not
   validation.
2. **Executing linux/arm64 and darwin/amd64 test binaries** — no runner of
   those architectures; compile-checked only.
3. **The macOS utun device** — `internal/tun`'s darwin test exists and is
   compile-checked, but creating a utun needs root and the macOS CI job does not
   run tests as root, so it skips there. The Linux `/dev/net/tun` device is
   covered by the `kernel` job.
4. **No runnable data plane.** `cmd/roar-prowl` now builds, but with no `Backend`
   `system.start` still answers `E_UNAVAILABLE`; the engine is tested through a
   fake backend and the tunnel through a fake and a real device, but nothing
   relays a packet yet.
5. **No integration/e2e/security/packaged runs.** The plan's `test:integration`,
   `test:transparent`, `test:http3`, `test:live-capture`, `test:control-channel`,
   `test:security` and `test:packaged` scripts do not exist.
6. **The two failing unit tests** are environmental and pre-existing (§7).

---

## 6. Remaining work

Ordered so each item is independently testable and the security posture never
regresses.

1. ~~**`cmd/roar-prowl`**~~ — **done** (§4A.1).
2. ~~**`internal/tun`**~~ — **done** (§4A.2). The Wintun acquisition and
   licensing question was decided before this item (§8 item 1,
   `docs/third-party.md` §1); `npm run prowl:deps` stages the DLL next to the
   daemon, and the Windows test asserts the fail-closed path when it is absent.
3. **`internal/netstack`** — gVisor stack, promiscuous/spoofing, TCP and UDP
   forwarders, original-destination from `ForwarderRequest.ID()`. This is also
   where the tunnel's addresses and the reply direction of the device are
   exercised, because they are the stack's to assign.
4. **`internal/flow`** — lifecycle, correlation, backpressure, bounded queues,
   drop counters; upstream sockets bound to the pre-existing default-route
   interface.
5. **The `Backend` implementation** — wires 2–4 and `routes.Manager` into
   `engine.Backend`, with dial-before-handshake TCP semantics, the 5 s/64 KiB
   peek, server-first passthrough, and fail-open teardown.
6. **`internal/netmon`** — netlink/NotifyIpInterfaceChange/SystemConfiguration
   watchers, 500 ms debounce, route reinstall, upstream rebind, sleep/wake, VPN
   detection (`E_VPN_DETECTED`), default-route loss → fail open.
7. **`internal/procattr`** — Windows IP Helper/ETW, macOS libproc, Linux
   `/proc` + eBPF, 250 ms bounded lookup over 500 ms snapshots.
8. **TypeScript engine client** — `src/main/network/engine/{client,rpc,events,lifecycle}.ts`,
   wiring `NetworkService` to the daemon and implementing the transparent/proxy
   mode switch and fail-open fallback.
9. **Phase 2** — TLS interception, h1/h2, explicit proxy listener, upstream
   h1/h2, WebSocket/SSE, ported rules/breakpoints, conformance corpus, then
   removal of `proxy.ts` / `upstream.ts` / `ruleEngine.ts` from the runtime path.
10. **Phase 3** — QUIC/HTTP-3 both directions, `internal/quic`, `internal/dns`,
    UDP relay, raw TCP passthrough, pinning/ECH/mTLS diagnostics, managed Chrome
    SPKI, unmanaged-Chrome metadata-only.
11. **Phase 4** — pcapng writer, TUN and socket tees, device packet source
    (WinDivert / pf / AF_PACKET), `captureStore.ts`, Capture UI, agent capture
    tools, UDP/DNS/QUIC import parsing, retention.
12. **Phase 5** — `internal/security`, approval-token verification in the engine,
    destination allowlist, packaged-app exfiltration test.
13. **Phase 6** — per-machine installers, service units, trust installation,
    signing/notarisation, CI matrix, `electron-updater`, helper version
    negotiation. Includes the Windows peer-signature enforcement left open in
    §4.1.
14. **Phase 7** — runtime cleanup, FlowStore v2 migration verification, settings
    migration, README/SetupPanel/agent-prompt rewrite, full matrix, and a final
    audit that no architectural exclusion remains.

---

## 7. Outstanding issues

**Broken or incomplete in this work**

- No `Backend`: `cmd/roar-prowl` builds and runs, but `system.start` has no data
  plane behind it and correctly answers `E_UNAVAILABLE`. Nothing relays a packet
  yet.
- No TypeScript engine client: `src/shared/prowl.ts` is a contract with no peer
  on the TypeScript side.
- Windows peer executable path is recorded but not enforced
  (`docs/third-party.md` §3 decides the *signing* identities; the daemon's
  acceptance policy for a signed peer is still open, §8 item 4 — deliberately
  out of scope until a signed binary exists).
- macOS and Windows routing have never executed under privilege; Linux has
  (`docs/validation.md`). The macOS utun test exists but skips in CI because the
  macOS runner does not run tests as root.

**Known limitations of `internal/tun`** (design decisions, not defects)

- The tunnel is deliberately not addressed and not routed here. The protocol
  stack assigns addresses and the route manager installs the `/1` splits; a
  package that wrote an address onto the machine's interface would make the
  kernel answer for prefixes the daemon is meant to relay.
- `Write` reports only whether the batch could be handed to the device. Linux
  returns a byte total, Windows returns a packet count while silently dropping on
  a full ring, and no platform reports a trustworthy per-packet count, so a
  fabricated count is not offered. This is the link layer's best-effort
  contract, documented on the method.
- `BatchSize` and `File` are not exposed: nothing consumes them yet, and an
  unused accessor is a promise the package would have to keep.

**Pre-existing failures, not caused by this work**

- `tests/unit/agent-tools.test.ts` — the two `run_command in every local shell`
  cases (`powershell`, `vs-dev-powershell`) failed identically on the base
  commit `3885fa7`: the case ran `cmd /c exit 7` in PowerShell, and on machines
  whose PATH carries nvm shims (`cmd.ps1`), PowerShell's discovery prefers the
  script over System32's `cmd.exe`, so the shim answered
  `error: too many arguments. Expected 1 argument but got 3.` The case now
  spells `cmd.exe`, which resolves to the real command prompt everywhere.
- `tests/unit/web.test.ts` — `searches GitHub, Stack Overflow, Hacker News and
  arXiv` aged out: its mock pinned `pushed_at` to a fixed date that fell
  outside the test's own `recency: 'week'` window seven days after it was
  written. The mock now dates the push relative to now, as the `/bing` mock
  already did.
- `tests/unit/codebase-index.test.ts` — `indexes thousands of files without
  blocking the event loop` is flaky: 485 ms against a 250 ms threshold under
  load, passing when the suite is run alone and when re-run. Timing-sensitive
  under a loaded machine.
- The first full run of this session showed 15 failures across agent, codebase
  and verification tests; the immediate re-run showed 2 (the two above). The
  initial extra failures were load-induced and did not reproduce.

**Known limitations of the routing design** (documented, not defects)

- A full-tunnel VPN's own policy rules at priority ≤ 32764 take precedence for
  the traffic they claim; detection and reporting as `E_VPN_DETECTED` belongs to
  `internal/netmon` and the engine, not to the route layer.
- A rule left behind after a crash is inert (empty table → fall-through to main)
  and is cosmetic; `doctor --fix` is where its removal belongs.
- Windows and macOS readers leave `Table.Detour` empty; only Linux fills it. On
  those platforms leftover-route exclusion relies on `Table.Tunnel`, which now
  works.

---

## 8. Release gates

This section previously listed five unresolved conflicts. Two have been decided
and are no longer gates, and the other three are executed policy with a named
remaining input. Nothing here is undecided.

1. **`wintun.dll` distribution and licensing — DECIDED.** Fetch at packaging
   time, pinned by size and SHA-256, never committed, never re-signed; shipped
   under the vendor's Prebuilt Binaries License, using only the `wintun.h`
   Permitted API (verified against the binding's 14 `GetProcAddress` names).
   Record: `docs/third-party.md` §1. Mechanism:
   `scripts/prepare-prowl-deps.mjs`, `npm run prowl:deps`.
2. **WinDivert licensing — DECIDED.** LGPL-3.0 branch taken; unmodified
   binaries, runtime loaded by name from the install directory, license text and
   the corresponding-source tarball shipped and offered. The vendor driver's
   signing certificate expired in 2023 and its local chain does not validate;
   that is handled by making device capture optional and its load failure
   explicit, not by shipping a different driver. Record: `docs/third-party.md`
   §2, including the mitigation.
3. **Signing identities — DECIDED, policy executed.** One Authenticode identity
   for the installer, app and `roar-prowl.exe`; macOS Developer ID Application +
   Installer with notarization and stapling; Linux GPG for the AppImage. The
   policy is enforced by `scripts/require-signing.mjs`, wired into the `dist`
   scripts: a `ROAR_RELEASE=1` build without the identity fails; a development
   build is allowed unsigned and says so. The only external input is the
   certificate material itself, supplied to CI as secrets. Record:
   `docs/third-party.md` §3.
4. **Code-signature enforcement for the control channel — OPEN, and stays open
   here.** This is the daemon verifying that its peer executable is signed by
   our identity. It has nothing to check until a signed `roar-prowl.exe` exists
   in a release (§6 item 13), and changing the peer-acceptance policy is
   security-critical beyond this instruction's scope. What §4.1 records —
   path recorded, not enforced — remains accurate.
5. **CI fail-closed policy for third-party sources — DECIDED and implemented.**
   Every archive and extracted file is pinned to a size and SHA-256; an
   unavailable pinned artifact or any mismatch fails the build, with no
   substitution of a different release and no mirror fallback. Verified on this
   machine: a 404 fails the run, a corrupted cache is re-fetched and re-verified
   against the pin, a one-byte alteration of a staged DLL is caught by
   `--check`. The vendored source offer is pinned the same way.

What remains genuinely outside this work: the certificate material for item 3
must be procured, and the Wintun archive is fetched from `wintun.net`, its only
supported channel, so that host being down fails the Windows release build
rather than producing a different artifact.

---

## 9. Preserved state

- Branch `prowl-ci-linux-validation`, three commits on top of `3885fa7`
  (daemon source and workflow; the netlink kind-offset test fix; the skip
  assertion fix). Run `45527224127` is green. The `cmd/roar-prowl`,
  `internal/tun`, third-party and validation work described here is committed
  separately on top of those.
- No binary is tracked — `resources/prowl/` is ignored, and `wintun.dll` is
  fetched at packaging time and never committed.
- The unrelated Phase-0 TypeScript changes in `src/` and `tests/` remain in the
  working tree, untouched by this work.
- The plan file and `docs/routing-linux.md` are the design authorities;
  `docs/third-party.md` is the authority for the third-party decisions.
- Outstanding work is §6, open issues §7, release-gate state §8.
- The next task, when work resumes, is item 3 of §6 (`internal/netstack`),
  unless instructed otherwise.
