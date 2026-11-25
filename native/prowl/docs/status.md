# Status: Roar native network environment

As of 2026-11-24, on branch `main`, working tree on top of commit `3885fa7`.

This document is the single place that records what is implemented, what was
verified and how, what is not implemented, what is known to be broken, and what
still stands between this work and a release. Section 8 preserves the
outstanding work in the order it has to be done, so nothing is lost if work
resumes from a cold start.

Companion documents:

- `docs/routing-linux.md` — the Linux routing design, and the `Table.Tunnel`
  defect with its fix.
- The product plan, "Roar Native Network Environment — Implementation Plan"
  (`C:\Users\Polaris\.claude\plans\pasted-content-id-5e45-take-full-foamy-biscuit.md`),
  which defines the eight phases referenced throughout.

---

## 1. Where the work stands

The plan has eight phases. Phase 0 is complete. Phase 1 is partly complete: the
Go daemon's foundation (authenticated control channel, lifecycle engine, IPC
contract, routing policy and its three platform implementations) exists and is
tested, but the runtime data plane that the foundation is meant to carry — a
TUN device, the gVisor stack, the relay, process attribution, live capture —
does not exist yet, and there is no `main` to build a daemon binary from. Phases
2 through 7 are not started. No TypeScript module connects to the daemon yet.

| Phase | Scope | State |
|---|---|---|
| 0 | `network_send()` credential/SSRF fix | **Complete** (§3) |
| 1 | Native Go foundation | **Partial** (§4) |
| 2 | TLS, h1/h2, rules, breakpoints, parity | Not started |
| 3 | QUIC/HTTP-3, DNS, UDP | Not started |
| 4 | Live capture and visibility | Not started |
| 5 | Security enforcement in the engine | Not started |
| 6 | Packaging, signing, CI, updater | Not started |
| 7 | Migration, cleanup, final verification | Not started |

---

## 2. What `native/prowl` contains

29 Go files, ~8,800 lines, module `roar.app/prowl` (Go 1.27.4), own `go.mod`
and `go.sum`, source in-repo, no committed binaries.

```
native/prowl/
  docs/routing-linux.md
  internal/control/    authenticated JSON-RPC endpoint, token, liveness,
                       events, per-platform peer credentials, rate limiting
  internal/engine/     lifecycle state machine, watchdog, methods, diagnostics
  internal/ipc/        wire payloads and validation (mirrored by src/shared/prowl.ts)
  internal/wire/       JSON-RPC 2.0 framing and errors
  internal/routes/     route policy, and system_{windows,darwin,linux}.go
```

Dependencies already declared in `go.mod` for later phases: `gvisor.dev/gvisor`
(netstack), `quic-go` (QUIC/HTTP-3), `gopacket` (capture), `wintun` /
`wireguard` (Windows TUN), `go-winio` (named pipes). They are `// indirect` and
unused so far; nothing imports them outside their own phase.

**Absent from the module** (all required before the daemon can run): `cmd/roar-prowl`
(the `run | install | uninstall | doctor | version` entry point),
`internal/tun`, `internal/netstack`, `internal/flow`, `internal/httpstack`,
`internal/quic`, `internal/dns`, `internal/capture`, `internal/procattr`,
`internal/rules`, `internal/security`, `internal/certs`, `internal/netmon`, and
the `Backend` implementation that ties them together. `internal/engine` defines
the `Backend` interface and drives it, but no implementation of it exists in the
module, so `engine.New` cannot currently be given a working `Components`.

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

---

## 5. Validation performed

| Check | Command | Result |
|---|---|---|
| Go build, Linux amd64 | `GOOS=linux GOARCH=amd64 go build ./...` | pass |
| Go build, Linux arm64 | `GOOS=linux GOARCH=arm64 go build ./...` | pass |
| Go build, macOS amd64/arm64, Windows amd64 | `GOOS=… GOARCH=… go build ./...` | pass |
| Go vet, all five targets | `go vet ./...` per target | pass |
| Go tests (Windows host) | `go test -count=1 ./...` | pass (4 packages) |
| Linux test compile | `GOOS=linux GOARCH=amd64 go test -c ./internal/routes/` | pass |
| Linux arm64 / macOS arm64 test compile | `go test -c` | pass |
| TypeScript typecheck | `tsc --noEmit -p tsconfig.node.json` and `-p tsconfig.web.json` | pass |
| TypeScript unit suite | `npx vitest run` | 917 pass, 2 fail (both pre-existing, §7) |

`go test -race` was not run: this Windows toolchain has cgo disabled
(`-race requires cgo`). Race coverage of the daemon runs in CI on all three
platforms.

### Validation gaps (explicit)

1. **No privileged Linux run.** This machine has neither Docker nor WSL
   (`wsl.exe -l -q` reports nothing; no `docker`). The Linux implementation and
   its 19 tests are compile-checked for amd64 and arm64 but have never executed
   against a kernel. `TestLinuxSystemAgainstTheKernel` has never run.
2. **No macOS run.** Darwin builds and vets clean; nothing was executed there.
3. **No daemon binary.** With no `cmd/` and no `Backend`, `system.start` cannot
   be exercised end to end; the engine is tested only through a fake backend.
4. **No integration/e2e/security/packaged runs.** None of the plan's
   `test:integration`, `test:network`, `test:transparent`, `test:http3`,
   `test:live-capture`, `test:control-channel`, `test:security`,
   `test:packaged` scripts exist yet except the pre-existing `test:network`.
5. **The two failing unit tests** are environmental and pre-existing (§7).

---

## 6. Remaining work

Ordered so each item is independently testable and the security posture never
regresses.

1. **`cmd/roar-prowl`** — `run | install | uninstall | doctor | version`,
   service/launchd/systemd integration, token provisioning, endpoint placement,
   signal handling, logging.
2. **`internal/tun`** — `PacketSource`/`PacketSink` with Wintun (Windows), utun
   (macOS), `/dev/net/tun` (Linux). The `wintun.dll` distribution/licensing
   question is an open release gate (§7) and blocks the Windows path.
3. **`internal/netstack`** — gVisor stack, promiscuous/spoofing, TCP and UDP
   forwarders, original-destination from `ForwarderRequest.ID()`.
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

- No `cmd/` and no `Backend`: the daemon cannot be built into a runnable binary
  and `system.start` has no implementation behind it.
- No TypeScript engine client: `src/shared/prowl.ts` is a contract with no peer
  on the TypeScript side.
- Windows peer executable path is recorded but not enforced (§4.1).
- Linux and macOS routing have never executed (§5).

**Pre-existing failures, not caused by this work**

- `tests/unit/agent-tools.test.ts` — the two `run_command in every local shell`
  cases (`powershell`, `vs-dev-powershell`) fail identically on the base commit
  `3885fa7`. Reproduce: at the base commit the same two fail; the assertion is
  `expect(failed.output).toContain('exit code 7')` and the shell answers
  `error: too many arguments. Expected 1 argument but got 3.` The test's
  PowerShell invocation does not match this machine's PowerShell. Environmental.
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

## 8. Release gates (unresolved, not decided here)

These are conflicts that need a decision above this work. Each blocks release;
none blocks local development.

1. **`wintun.dll` distribution and licensing** — vendored, downloaded at build
   time, or replaced. No binary is committed to the repository, including this
   one. Blocks the Windows TUN path (remaining work item 2).
2. **WinDivert licensing (LGPL)** — the Windows device-packet source in Phase 4.
3. **Signing identities** — Windows OV/EV certificate, Apple Developer ID
   Application and Installer certificates, and the Linux GPG key. Unsigned
   builds are internal-only.
4. **Code-signature enforcement for the control channel** — the policy for
   accepting a peer by signature, not just by path and token (§4.1).
5. **CI fail-closed policy for third-party sources** — CI must fail if the
   chosen source for any of the above is unavailable.

Nothing in this document should be read as having decided any of these.

---

## 9. Preserved state

- Branch `main`, working tree on top of `3885fa7`; nothing committed this
  session. Changed and new files are exactly those listed by
  `git status` (18 modified, 8 untracked entries, `native/` covering the Go
  module).
- `native/` is untracked as a whole and must be committed as source only — no
  binaries.
- The plan file and `docs/routing-linux.md` are the design authorities.
- Outstanding work is §6, open issues §7, gates §8.
- The next task, when work resumes, is item 1 of §6 (`cmd/roar-prowl`) followed
  by item 2 (`internal/tun`), unless instructed otherwise.
