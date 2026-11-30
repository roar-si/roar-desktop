# Status: Roar native network environment

As of 2026-11-29, on branch `worktree-native-network-env`: the Phase 1
foundation, the TypeScript engine client, the first privileged runs of the data
plane on all three platforms (§4H), Phase 2 — TLS interception, HTTP/1.1 and
HTTP/2, rules, breakpoints, the explicit proxy listener and the control plane's
ingestion of daemon flows (§4I), Phase 3 — QUIC and HTTP/3 in both
directions, DNS, UDP, raw TCP passthrough, pinning/ECH/mTLS diagnostics, managed
Chrome's pin and unmanaged Chrome's metadata (§4J), and **Phase 4 — live
capture and visibility, complete** (§4K, §4L, §4M): pcapng from the tunnel and
from the machine's devices, the upstream socket tee, flow and process comments
in the file itself, the capture store, retention, the Capture tab with a hex
view, the agent tools, and the privileged live-capture run on Windows (§4M.3),
and **Phase 5 — security enforcement in the engine, complete** (§4N): the
daemon decides and executes every `network_send` itself (`internal/security`,
`internal/send`, protocol 4), with approval tokens it mints and verifies,
execution-time re-resolution, per-hop redirect plans, rule-rewrite approval
and the destination allowlist, proven by the security matrix against the real
daemon, a privileged send through live transparent interception, and an
exfiltration attempt run inside the packaged app. Phase 6 is implemented
(§4O) and **Phase 7 — migration, cleanup and final verification — is
complete** (§4P): every capture, rule and send runs in the network engine, the
TypeScript proxy is gone from the app, and the plan's remaining exclusions are
closed or recorded in §4P.5 with what verifies them.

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
  (`%USERPROFILE%\.claude\plans\pasted-content-id-5e45-take-full-foamy-biscuit.md`),
  which defines the eight phases referenced throughout.

---

## 1. Where the work stands

The plan has eight phases. Phase 0 is complete. **Phase 1 is complete**: the
Go daemon's foundation (authenticated control channel, lifecycle engine, IPC
contract, routing policy and its three platform implementations), the
privileged entry point and tunnel device (`cmd/roar-prowl`, `internal/tun`),
the data plane's protocol stack (`internal/netstack`), the flow layer
(`internal/flow`), the `Backend` that ties the layers together, the network
monitor (`internal/netmon`), native process attribution (`internal/procattr`),
and — as of this session — the TypeScript engine client
(`src/main/network/engine/`, §4G), so `NetworkService` now connects to the
daemon, switches between transparent and proxy modes, and falls back with a
visible diagnostic when the daemon cannot serve it. The privileged run has now
been executed (§4H): the production engine client drives the real daemon
through a real tunnel, real routes and real internet traffic, on Windows as
administrator and on Linux and macOS as root, and the defects that first run
exposed are fixed. What remains of Phase 1's promise on the TypeScript side is
ingestion of daemon flows into the flow history, which belongs with FlowStore
v2 (Phase 2). **Phase 2 is implemented** (§4I): every check that runs without
privilege passes on this machine, and the two privileged levels — the data
plane with the protocol stack in it, and real Chrome through transparent mode —
run in the `dataplane` CI job. **Phase 3 is complete and proven** (§4J): every
unprivileged check passes on this machine, and the privileged data-plane suite
and the HTTP/3 end-to-end check (`tests/e2e/http3.mjs`) pass on Windows, Linux
and macOS runners (`validation.md` §12). **Phase 4 is complete** (§4K, §4L,
§4M): the daemon writes pcapng from the tunnel and from the machine's devices
(WinDivert proved on Windows; BPF and AF_PACKET privileged on macOS and
Linux), synthesises the upstream leg its own sockets carry, joins every packet
to its flow and process in the file's own comments and a `flows.jsonl` sidecar,
serves `capture.read/export/remove` and `packets.query` with raw bytes and TCP
flags, and the control plane indexes the files in `captures.db`, applies
retention, starts and stops live capture from the settings, correlates packets
to flows, ships a windowed Capture tab with a hex/ASCII view, and drives it all
from the agent tools. The privileged live-capture end-to-end ran on Windows —
tunnel and device — with real internet and loopback traffic (`validation.md`
§15); `tests/integration/live-capture.test.ts` is the `npm run test:live-capture`
the plan named, run in the `dataplane` CI job on all three platforms. The
ETW/eBPF attribution feeds remain the one recorded deviation (§4M.4).
**Phase 5 is complete** (§4N): while the daemon serves, it is the component
that decides and puts every send on the wire — it applies the person's rules,
classifies every resolved address, holds the plan, mints the one-time token a
person's approval turns into and spends it in `send.execute`, looks the host
up again immediately before connecting, and refuses Roar's own ports. The
security matrix — 65 shared cases — runs against both executors
(`validation.md` §16).
**Phase 6 is implemented** (§4O): proven locally on Linux packages and the Windows helper lifecycle; the full NSIS install and macOS await CI, which is blocked by the GitHub account's billing. **Phase 7 is complete** (§4P).

| Phase | Scope | State |
|---|---|---|
| 0 | `network_send()` credential/SSRF fix | **Complete** (§3) |
| 1 | Native Go foundation | **Complete** — control, engine, IPC, routes, `cmd/roar-prowl`, `internal/tun`, `internal/netstack`, `internal/flow`, the `Backend`, `internal/netmon`, `internal/procattr` and the TypeScript engine client are done (§4, §4A–§4G) |
| 2 | TLS, h1/h2, rules, breakpoints, parity | **Implemented** — `internal/rules`, `internal/certs`, `internal/httpstack`, daemon-to-app RPC, flow ingestion, FlowStore schema 3, the stable leaf key; unprivileged checks pass locally, privileged ones run in CI (§4I) |
| 3 | QUIC/HTTP-3, DNS, UDP | **Implemented** — `internal/quic`, `internal/dns`, connection rules, HTTP/3 down/upstream, 0-RTT, migration, UDP classification, ECH/mTLS/pinning, QUIC trust, FlowStore schema 4, protocol 3; unprivileged checks pass locally; the privileged suite and `tests/e2e/http3.mjs` pass 7/7 on Windows, Linux and macOS (§4J, `validation.md` §12) |
| 4 | Live capture and visibility | **Complete** — `internal/capture` (pcapng writer, bounded tap, rotation, sidecars, crash recovery), the tunnel tee, the upstream socket tee, the device packet source (WinDivert/BPF/AF_PACKET), packet decoding, `capture.read/export/remove`, `packets.query` with raw bytes and flags, EPB flow/process comments and the `flows.jsonl` sidecar, `captureStore.ts`, settings and retention, live-capture start/stop from the service, packet-to-flow correlation, the windowed Capture tab with hex/ASCII detail, the agent capture/packet tools, UDP/DNS/QUIC import parsing, and the privileged live-capture end-to-end on Windows with the device path proven (§4K, §4L, §4M) |
| 5 | Security enforcement in the engine | **Complete** — `internal/security` (classification, credential detection, allowlist, the policy decision, plan hashes, the token authority), `internal/send` (plans, uploads, `send.authorize`, `send.execute` with execution-time re-resolution, the exact-wire HTTP/1.1 executor, rule-rewrite detection), protocol 4 and the `send` capability, the service's daemon executor with per-hop redirect plans, the shared conformance corpus, the matrix against the daemon, the privileged transparent send, and the packaged-app exfiltration attempt (§4N, `validation.md` §16) |
| 6 | Packaging, signing, CI, updater | **Implemented; proven on Linux and the Windows helper lifecycle** — per-machine NSIS, macOS pkg/LaunchDaemon, Linux deb/rpm/AppImage, machine-wide trust, version policy, Setup, electron-updater, required-signature CI (§4O). deb 10/10, rpm 10/10, AppImage 9/9 and Windows helper 10/10 on this machine (`validation.md` §17); the full NSIS install and macOS run only in `packaging.yml`, which GitHub has not started since 2026-11-29 (account billing) |
| 7 | Migration, cleanup, final verification | **Complete** — `proxy.ts`, `upstream.ts`, `websocket.ts`, `messages.ts` and the TypeScript send executor removed; the per-account engine serves proxy mode and sends when no helper does; `ruleEngine.ts` kept only as the conformance reference (`tests/reference/`); FlowStore schema 5 (capture id, signer, backup before migration) and settings migration tested; README, Setup, settings and agent prompt rewritten; ETW attribution and RFC 8441 closed two exclusions; the full matrix run (§4P, `validation.md` §18) |

---

## 2. What `native/prowl` contains

118 Go files (77 source at ~14,300 lines, 41 test files at ~10,800 lines, of
which `internal/flow` is 1,014 source + 1,351 test lines,
`internal/backend` is 580 source + 902 test lines, `internal/netmon` is
~1,040 source + ~1,110 test lines and `internal/procattr` is ~1,090 source +
~1,100 test lines), module `roar.app/prowl` (Go 1.27.4), own `go.mod` and
`go.sum`, source in-repo, no committed binaries.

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
  internal/netstack/   the protocol stack: gVisor over the tunnel device, with
                       promiscuous mode and spoofing, TCP and UDP forwarders,
                       original-destination extraction, the tunnel's addresses
                       and the device's reply direction
  internal/flow/       the relay layer: bounded flow table keyed by 5-tuples,
                       the TCP relay with half-close and idle timeout, bounded
                       datagram queues with drop counters, the 5 s/64 KiB peek,
                       and upstream sockets bound to the machine's own
                       default-route interface
  internal/backend/    the engine's Backend: turns interception on and off,
                       with dial-before-handshake TCP semantics, the peek and
                       server-first passthrough, flow events on the wire
                       contract, and fail-open teardown
  internal/netmon/     the network monitor: netlink, IP Helper and routing
                       socket watchers, the 500 ms debounce and its
                       classification against a fresh route table, VPN
                       detection, the route reinstall and upstream rebind,
                       sleep/wake handling, and the fail-open on a lost
                       default route
  internal/procattr/   process attribution: the bounded 250 ms lookup over
                       500 ms socket-table snapshots with the 2 s per-5-tuple
                       cache, the IP Helper owner tables on Windows, /proc
                       plus the fd scan on Linux, lsof on macOS, and the
                       flow-updated events the backend publishes with a
                       flow's process
  internal/capture/    live packet capture: the pcapng writer and its
                       recovery scanner, the non-blocking bounded tap, one
                       writer goroutine per capture with size/time rotation,
                       per-file sidecars, recovery of files a stopped daemon
                       left open, and the capture.* sink; the packet decoder
                       (IPv4/IPv6, TCP/UDP, DNS, QUIC long header) and the
                       whole-block reader behind capture.read/export/remove
                       and packets.query (Phase 4, §4K, §4L)
  internal/security/   the send boundary's decisions: destination classes,
                       credential-header detection, the allowlist, the
                       credential-policy decision and DNS pin, plan hashes,
                       and the one-time approval-token authority (Phase 5, §4N)
  internal/send/       network_send executed by the daemon: the plan table
                       and request-body uploads, the person's rules, the
                       policy decision, send.authorize, and send.execute with
                       token verification, execution-time re-resolution and
                       the exact-wire HTTP/1.1 request (Phase 5, §4N)
```

Outside the module, but part of this work: `.github/workflows/prowl.yml` (the
daemon validation matrix, §5) and `.github/workflows/app.yml` (the app's unit,
typecheck and the real-daemon integration/security/packaged suites, plus the
signed release packaging), `scripts/prepare-prowl-deps.mjs` (pinned acquisition
of the Windows third-party binaries, §8), `scripts/require-signing.mjs` (the
release signing gate, §8), `scripts/build-prowl.mjs` (the development/test
daemon binary the integration suite drives), `vitest.integration.config.mts`,
the `tests/integration/` suite, the `build.win.extraResources` wiring in
`package.json`, and — from an earlier session — the TypeScript engine client in
`src/main/network/engine/` (§4G): four modules at ~750 lines (`rpc.ts`,
`events.ts`, `client.ts`, `lifecycle.ts`), a wire-accurate fake daemon the
tests drive (`tests/helpers/prowl-daemon.ts`, ~260 lines), and five test files
at ~850 lines. `src/shared/prowl.ts` gained the result schemas every
`PROWL_METHODS` entry lacked (events replay, doctor, trust, rules,
breakpoints, captures, processes, capture start), `networkSettingsSchema`
gained `engineMode`, `NetworkStatus` gained an `engine` block, and
`src/main/index.ts` wires the service to the daemon at app start.

Dependencies declared in `go.mod`: `golang.zx2c4.com/wireguard` (the TUN
abstraction), `golang.org/x/sys` and `gvisor.dev/gvisor` are direct, since
`internal/tun`, `internal/routes`, `internal/netstack` and `internal/flow`
import them; `go-winio` and `x/net` are direct through `internal/control`.
`wintun` remains indirect — the wireguard tun module loads it on Windows. **The
gVisor pin is the `go` branch**, not `master`: gVisor's master tree uses the
Bazel layout, and a test file there (`pkg/tcpip/stack/bridge_test.go`,
`package bridge_test` inside the `stack` directory) makes every Go 1.27 module
consumer fail to load the package with `found packages stack and bridge` — a
long-standing, known problem upstream. The `go` branch is the gVisor-maintained
Go-module layout and carries the same code with a small dependency footprint.
`quic-go`, `gopacket` and `x/crypto` are not in the graph at all until their
phases add an import. (Phase 4's capture writes pcapng itself — §4K — so
`gopacket` is still not in the graph.)

**Present since Phase 2:** `internal/rules` (the rule engine, conformance-held
to the TypeScript reference), `internal/certs` (the leaf cache) and
`internal/httpstack` (TLS, HTTP/1.1, HTTP/2, WebSocket, SSE, breakpoints, the
proxy listener) — §4I. `internal/quic` and `internal/dns` arrived with Phase
3 (§4J), `internal/capture` with Phase 4 (§4K), and `internal/security` and
`internal/send` with Phase 5 (§4N); every package the plan names for the daemon
now exists. The `Backend`
exists now (§4D): the engine drives it, and `system.start` opens the tunnel,
installs the route set and relays flows, while `internal/netmon` (§4E) keeps
that setup aligned with the machine and `internal/procattr` (§4F) names the
processes behind its flows. Above the peek, `internal/httpstack` serves
every connection that begins with a TLS ClientHello or an HTTP request (§4I).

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

Tests: `tests/unit/network-send-policy.test.ts`, `network-send-approval.test.ts`,
`network-agent-rules.test.ts`, and the security matrix in
`tests/integration/network-send-security.test.ts` (66 cases; run by
`npm run test:security`, or alone by `npm run test:send-security`). The matrix
needs no daemon: it drives the real service, proxy and approval controller over
loopback origins with no engine configured. It covers same-origin byte-identical
replay; cross-origin preserve (approved and denied), omit and replace; the
missing-policy refusal; URL userinfo as credentials; private, loopback,
link-local, metadata, reserved, NAT64 and IPv4-mapped destinations, the
allowlist and the opt-ins; DNS pinning and rebinding; per-hop redirect checks,
including a single question per cross-origin hop; rule rewrites in sends and in
browser traffic; credentials carried unchanged; masking as display-only; denial
and timeout recorded on the flow; `_roar.security` in HAR; and Roar's own proxy
port.

### 3.1 Audit fixes (commit `5afb850`)

An audit against the plan found and fixed: the one-time approval token was
minted but never verified (the service now spends it immediately before each
hop leaves); denied and expired approvals were not recorded on the flow; a
cross-origin redirect with `redirectCredentialPolicy: 'ask'` asked twice and
resolved the hop twice; a redirect evaluation failure left the flow open;
injected resolvers were consulted for IP literals; an explicit send had no
baseline origin, so a rule moving it cross-origin with an added credential went
out unapproved (credentials a rule adds are now recorded with source `rule`);
replaying a flow whose request body was not yet recorded sent it without the
body; agent-created risky rules needed no approval; browser traffic moved by a
person's rule recorded nothing.

### 3.2 Confirmed scope decisions

- **Risky-rule approval covers creation and updates only.** When the agent
  creates or updates a rule with `rewrite_url`, `redirect`, or a `set_header` of
  a credential header, the person must approve it (refused when nobody can).
  `enable` and `restore` ask for no approval: they bring back a rule that already
  exists, written by the person or approved when the agent saved it, and add no
  content of the agent's own. `tests/unit/network-agent-rules.test.ts` pins both
  sides of this.
- **Daemon-side approval-token verification was deferred to Phase 5, and is
  now done** (§4N). In Phase 0 the TypeScript service was the executor, so it
  minted, bound and verified the token itself; when a daemon serves, the daemon
  now mints the token for its own plan (`send.authorize`), verifies and spends
  it in `send.execute`, and re-resolves the destination first.

Verified: `tsc --noEmit` clean on both projects; the unit suite and
`npm run test:security` pass (the daemon half of `test:security` needs Go and
runs in CI).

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

**Peer executable-signature enforcement — implemented (§8 item 4).** The plan's
"executable signature/path checks" were recorded here as unimplemented because a
signature policy has nothing to check until artifacts are signed. They are
implemented now: the endpoint's `PeerPolicy.Signature` carries a
`SignaturePolicy`, and the listener verifies the connecting executable's code
signature before admitting it — `WinVerifyTrust` plus the signer thumbprint on
Windows (`signature_windows.go`), `codesign --verify --strict` plus the
TeamIdentifier on macOS (`signature_darwin.go`), and a fail-closed "cannot check"
on Linux (`signature_other.go`). The verdict is recorded on every accepted `Peer`
so the audit trail says whether the peer was verified or merely permitted by the
ACL. The policy is off by a development build and on for a release install, which
writes it into the service definition. The decision record is `docs/third-party.md`
§3 and §8 item 4 below. Tests: `signature_test.go`, `signature_windows_test.go`
(against a real signed system binary), `signature_darwin_test.go`,
`listen_signature_test.go` (enforcement over the real pipe/socket).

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
inspection; protocols; transports). `src/shared/prowl.ts` mirrors them, and
since §4G the two sides talk: `src/main/network/engine/` is the control plane
half of this contract.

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

63 tests (`run_test.go`, `install_test.go`, `service_*_test.go`) drive the real
listener and token end to end: the handshake naming this build's capabilities,
an unauthenticated request refused, a wrong token producing `E_PIPE_AUTH`,
`system.start` refused with `E_UNAVAILABLE` in a build driven without a backend
(the seam keeps that engine behaviour pinned), a failed start on an
unprivileged machine typed as `E_TUN` or `E_NO_PRIVILEGE` and ending in a state
stop returns to idle, `doctor` reporting the backend this build carries, a
second daemon refused, and a prompt stop. The service definitions are asserted
by content (systemd `CapabilityBoundingSet=CAP_NET_ADMIN CAP_CHOWN`,
`Restart=on-failure`, `ProtectSystem=strict`; launchd `RunAtLoad`,
`SuccessfulExit false`; the Windows service's LocalSystem identity and command
line).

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

## 4B. `internal/netstack` — the protocol stack, implemented

The stack turns the tunnel's whole-IP-packet stream into the flows the daemon
relays. It is gVisor (`gvisor.dev/gvisor/pkg/tcpip`) over one interface, and it
owns the four things the plan assigns to it:

- **Promiscuous mode and spoofing.** A packet to `203.0.113.7` is addressed to
  neither the daemon nor the tunnel, so the NIC is put in promiscuous mode —
  without it the stack discards nearly every packet the tunnel delivers. The
  handshake's replies are sourced from `203.0.113.7`, an address the tunnel does
  not own, which is what spoofing permits. Both are set in `Open`, not left to
  the caller, and the tests assert the flag and exercise the consequence.
- **The tunnel's addresses are the stack's to assign.** `Open` assigns one IPv4
  and one IPv6 address — by default `198.18.0.1/30` (RFC 2544 benchmarking
  space, never routed on the public internet) and `fd00:726f:6172::1/64` (a
  unique-local whose middle bits spell "roar") — and reports them through
  `Addresses()` for the backend's status. The stack also gets a default route
  per family through the tunnel: without one, the handshake's own route lookup
  fails (`FindRoute` consults the route table even for a reply out the same
  interface, as `accept.go`'s call during `CreateEndpoint` shows) and no
  connection ever completes. The requirement was found in gVisor's handshake
  code before the first run; the two-stack tests pin it.
- **TCP and UDP forwarders, with original-destination extraction.**
  `tcp.NewForwarder` handles each SYN not claimed by an endpoint; the request's
  `ID()` gives the 5-tuple whose local half *is* the original destination, and
  the handler receives a `TCPRequest` carrying `Destination` and `Source` as
  `netip.AddrPort`. `Accept()` completes the client's handshake and returns an
  ordinary `net.Conn`; `Reject()` resets the client. Accepting is the caller's
  decision and happens after the handler's own work, which is the seam the
  dial-before-handshake rule needs: a backend that dials upstream first accepts
  only after the dial succeeded, so an unreachable destination is a real
  connection failure for the application. On the UDP side,
  `udp.NewForwarder` sees only *new* 5-tuples (gVisor's demuxer runs before the
  default handler, so later datagrams on a known tuple go straight into the
  existing endpoint); each new tuple becomes a `UDPSession` whose first datagram
  is already queued, handed to the handler on its own goroutine so the packet
  path never waits for a consumer.
- **The device's reply direction.** The stack's packets leave through a
  `stack.LinkEndpoint` this package builds around the `Device`: raw IP, no link
  header (`MaxHeaderLength` 0, `ARPHardwareType` none, no offloads), reads in
  batches of eight buffers with the tunnel's headroom, writes each outbound
  batch to the device in one call, and counts what happens: bytes and packets
  in and out, drops when the device refuses a write (the whole batch is
  dropped, counted, and reported as an error — never a fabricated success),
  malformed non-IP packets, and read errors other than a clean close. The read
  loop starts only after addresses, promiscuous mode, spoofing and forwarders
  are all in place, so a packet can never reach a half-built stack. `Close`
  runs the teardown in the reverse order — NIC removed, stack closed so
  accepted flows end, device closed last so a blocked read returns — waits for
  the loop to exit, and is idempotent.

The `Device` interface is the tunnel's method set (`Read`/`Write`/`Name`/
`MTU`/`Events`/`Close`), so `*tun.Tunnel` satisfies it directly, and the whole
package is testable without a privileged device.

### 4B.1 Netstack tests

- `netstack_test.go` — configuration: the defaults land in reserved space,
  wrong-family and unspecified addresses are refused before anything is built,
  the device's MTU is read through (and an impossible or unreadable one refused,
  leaving the device for its owner), custom addresses are honored, the
  interface comes up in promiscuous mode carrying both addresses, stats start at
  zero, and `Close` is idempotent, closes the device exactly once, and surfaces
  the device's own close error.
- `device_test.go` — the endpoint's contracts, driven directly: what the stack
  writes lands in the device's buffers at the tunnel's headroom with contents
  intact and the counters matching; a refused write counts the whole batch as
  dropped and counts nothing as written; a batch reaches the device in one call;
  a closed stack refuses writes; the read loop skips and counts non-IP packets
  and keeps reading; a failed (not closed) read is counted and the loop
  survives it; `Close` unblocks a waiting read and nothing is delivered after
  it; and the endpoint describes itself as a raw IP link (no header length, no
  link address, no ARP hardware, no capabilities).
- `forward_test.go` — **two real gVisor stacks against each other**. The far
  end is the wireguard module's own netstack (`tun/netstack.CreateNetTUN`),
  whose `Net` speaks ordinary `net.Conn`, connected to the stack under test
  through an in-memory packet bridge laid out with the tunnel's headroom. The
  client dials RFC 5737 documentation addresses nobody owns, which is what makes
  these tests prove promiscuous mode (the packets are accepted at all) and
  spoofing (the replies arrive as if from the dialed host): the original
  destination and source arrive in the TCP handler for both families; a round
  trip carries data both ways and honors a half-close as EOF; a rejected
  request leaves the client with a refused dial, not a timeout; two flows to two
  destinations run concurrently and both echo; closing the stack ends accepted
  flows rather than freezing them. On UDP: a session carries the original
  destination, its first datagram is queued before the handler sees it, the
  reply reaches the client with `203.0.113.7:53` as its source address, and two
  datagrams on one tuple produce exactly one handler call — the session is
  reused through the demuxer. Stats count both directions after real flows with
  zero drops or errors.

Every test is platform-independent and needs no privilege; the whole suite runs
under `-race` in seconds.

---

## 4C. `internal/flow` — the relay layer, implemented

The stack hands over accepted TCP connections and per-5-tuple UDP sessions;
`internal/flow` is what the backend uses to turn those into relays through real
upstream sockets, and it owns the five things the plan assigns to the flow
layer.

- **Lifecycle and correlation.** Every flow is registered in a bounded table
  under its 5-tuple (`flow.Key`: protocol plus client and server
  `netip.AddrPort`), named with a stable id (`tcp-17`, `udp-3`) the control
  plane can address, and finished exactly once — cleanly, on failure, or in a
  wholesale teardown. Each handle carries its own context derived from the
  manager's, so a dial in progress dies with the flow, and `Track` registers
  every socket that must die with it, which is what makes a teardown prompt
  rather than idle-timeout-shaped.
- **Bounds.** The table holds at most `MaxFlows` (default 65,536) live flows; a
  flow that cannot be registered is refused with `ErrTooManyFlows` and the
  refusal is counted — never silently queued.
- **Backpressure.** The TCP relay (`flow.Relay`) is a straight byte pump with a
  32 KiB read-ahead buffer: a slow reader blocks its writer, the kernel's
  window closes, and nothing buffers unboundedly in the daemon.
- **Bounded queues with drop counters.** The datagram relay
  (`Manager.RelayDatagrams`) runs each direction through a fixed-capacity queue
  (default 256 datagrams) over pooled 64 KiB buffers, sized so a maximum UDP
  payload is never truncated. A full queue drops the datagram and counts the
  drop on the manager rather than blocking the reader — and therefore never
  blocks the path that feeds the tunnel's read loop. The drop counter is the
  one place the status reports queue losses; the kernel drops silently at a
  full receive buffer, which is exactly why this queue counts instead of
  pretending the path is lossless.
- **The TCP relay's semantics** are the plan's raw-TCP rules: a FIN half-closes
  the other direction's write side (CloseWrite), so request-then-wait protocols
  work as they do without the daemon; a failure closes both sides and is
  reported; an idle timeout (default 5 minutes) applies per read, so it bounds
  silence rather than transfer time; and there is no silent close — the outcome
  records both byte counts and the first failure, which becomes the flow's
  finish event.
- **The peek** (`flow.Peek`, and `flow.Identify` which the backend uses)
  buffers the client's first bytes for protocol identification with the plan's
  5 s timeout and 64 KiB cap, reading exactly what the limit still allows so no
  byte is read and discarded. It ends as soon as the client has said enough (an
  `Enough` check; `AnyBytes` in Phase 1), and `Identify` also watches the
  upstream, so a server-first banner ends it at once instead of at the timeout; a client hangup is an answer, not an
  error; the deadline Peek arms is cleared on return, so the relay that follows
  sets its own.
- **Upstream sockets are bound out of the tunnel's path.** `flow.Dialer` dials
  TCP and connected UDP with the socket pinned to the machine's pre-existing
  default-route interface: `IP_UNICAST_IF` (index in network byte order) and
  `IPV6_UNICAST_IF` on Windows, `IP_BOUND_IF`/`IPV6_BOUND_IF` on macOS,
  `SO_BINDTODEVICE` on Linux. That is what keeps the daemon from intercepting
  itself and what keeps a full-tunnel VPN carrying upstream traffic. The
  interface's index is resolved once at start (`flow.ResolveInterface`), so a
  dial carries no name lookup.

### 4C.1 Flow tests

39 run on a given platform (43 defined; the per-platform binder tests add two
each on Windows, macOS and Linux):

- `flow_test.go` — the manager: registration, the 5-tuple key, distinct ids,
  live/started/finished counters, the newest-wins rule when one tuple
  re-registers, the `MaxFlows` bound with a counted refusal and re-entry after
  a finish, `Close` ending every flow and refusing new ones, `Track` closing
  immediately after a flow ended, and a config that fills defaults, honours
  explicit values, and refuses negative bounds.
- `pipe_test.go` — real loopback TCP, not `net.Pipe`, because half-close and
  the kernel's buffers are part of what is asserted: a two-way round trip with
  exact byte counts, the half-close preserved (the upstream sees the forwarded
  FIN right after the request's bytes and can still answer), the idle timeout
  ending a silent relay and closing both sockets, steady traffic never tripping
  a per-read deadline, an upstream RST ending the relay promptly with an error
  and a closed client socket, two mebibytes through a deliberately slow reader
  arriving complete (backpressure exercised, not asserted), a cancelled context
  ending a parked relay as `ErrClosed`, and binary content byte-identical.
- `queue_test.go` — in-order delivery under capacity, overflow dropped and
  counted on the shared manager counter, close draining before reporting
  closed, double close, and a push after close counted as a drop rather than
  panicking.
- `peek_test.go` — a silent client answered empty exactly at the timeout, a
  stalled client answered with its partial bytes, the limit stopping the peek
  without losing the bytes past it, a client hangup treated as an answer, an
  expired deadline not leaking into the next reader, and impossible
  configurations refused.
- `dialer_test.go` — TCP and UDP dials reaching loopback listeners, a dial to
  documentation space failing fast under its timeout, a port-zero destination
  refused as `ErrConfig`, and interface resolution. The datagram relay: a
  two-way exchange with counts, the idle timeout, load against an unread
  upstream producing counted drops (and never overcounting), a maximum-sized
  datagram arriving whole, a torn-down manager ending a parked relay as
  `ErrClosed`, and no idle timeout when configured to zero.
- `binder_windows_test.go` / `binder_darwin_test.go` /
  `binder_linux_test.go` — a dial bound to the machine's loopback interface
  reaching a loopback listener (unprivileged on Windows and macOS, guarded by
  `ROAR_E2E_ALLOW_PRIVILEGED` on Linux, where `SO_BINDTODEVICE` needs
  `CAP_NET_RAW`), and a nonexistent interface failing the dial rather than
  being silently ignored.

Every test is platform-independent except the per-platform binder files, and
the whole suite runs under `-race` in seconds.

---

## 4D. `internal/backend` — the Backend, implemented

The engine defines the `Backend` interface; this package implements it by
putting the layers in order and owning the connection semantics the plan
assigns to the backend. What `system.start` does now:

- **Start, in the plan's order, with a full rollback on any failure.** The
  tunnel opens first (typed refusals: `E_NO_PRIVILEGE` for a privilege the
  process lacks, `E_TUN` for a machine with no usable device, a non-transparent
  request refused as `E_INVALID_ARGUMENT`); the machine's routing table is read
  and the bypass interface — the lowest-metric machine default route, IPv4
  preferred — is chosen; the route set is applied through the tunnel's name
  (`E_ROUTE_CONFLICT` on failure); the protocol stack opens over the tunnel
  with this backend's handlers. A failure at any step undoes every step before
  it: routes restored, tunnel closed, nothing left behind. The daemon's own
  reach is guarded too: if the bypass interface named by the routing table
  cannot be resolved, Start refuses rather than build a daemon whose upstream
  traffic re-enters its own tunnel.
- **TCP: dial before handshake.** The forwarder's request is dialed upstream
  first (through the flow layer's bound dialer, so the socket escapes the
  tunnel); only after the dial succeeds does the backend complete the client's
  handshake. A dial failure resets the client — an unreachable destination is a
  real connection failure for the application, and the flow's finish event
  carries the error.
- **The peek, then passthrough.** After the upstream connection exists, the
  client's first bytes are buffered with the plan's 5 s timeout and 64 KiB cap
  while the upstream is watched; whichever side speaks first ends the peek, and
  both sides' early bytes are relayed untouched and counted. A client-first
  request is never held for the timeout, and a server-first banner (SSH, SMTP,
  MySQL) reaches the client the moment it arrives. (Until 2026-11-27 the peek
  read to its timeout, which held every request and every banner 5 s; §4H.) Phase 1 has no protocol stack above the peek, so
  every flow is a blind splice recorded as `passthrough`; the peek is the seam
  Phase 2 plugs the TLS/HTTP stack into.
- **UDP: one upstream socket per 5-tuple**, both directions through the flow
  layer's bounded queues with counted drops, reclaimed by the datagram idle
  timeout.
- **Flow events on the wire contract.** Every flow emits `flow-started` (id,
  source `transparent`, protocol, transport, client and server endpoints, the
  original destination, `inspection: passthrough`) and `flow-finished`
  (byte counts both ways, the upstream socket's local port for capture
  correlation, and the error when the flow did not end cleanly — there is no
  silent close). The events leave through the same emitter the engine's state
  events use. The one contract change this needed: the flow-start schema's
  `scheme` now allows `''`, because a raw relay has no application protocol and
  pretending otherwise would be a small lie the UI would have to unwind.
- **Stop, in the reverse order, idempotently.** The stack closes first (ends
  every accepted flow, unblocks the read loop), the flow manager second
  (cancels dials in flight, closes every socket a relay holds — a teardown does
  not wait out an idle timeout), the routes last, so the machine is never
  routed into a tunnel that is already gone. A second Stop is a no-op.
- **Degraded, recorded honestly.** `SetDegraded` records the control plane's
  silence. In this phase it changes nothing about the data plane — every flow
  is a blind splice that depends on no certificate and no rule — and the
  method's documentation says exactly that; the flag becomes load-bearing when
  Phase 2 terminates TLS.
- **Status.** The snapshot reports the tunnel's name, the stack's addresses,
  the installed routes, the bypass interface, the tunnel's byte counts, the
  live flow count, and the drop counters (the device's refused writes as
  `tun`, refused flows plus dropped datagrams as `queue`).

The daemon's build (`thisBuild`) constructs the backend with the shared event
sink and offers the capabilities `tun`, `routes`, `netstack` and `udp`; the
handshake, the method table and doctor are all derived from that one decision.
`serveWithBuild` is the seam the tests drive, so a test can pin the no-backend
behaviour without opening real devices.

### 4D.1 Backend tests

14 tests, plus the 63 in the `cmd/roar-prowl` suite:

- Lifecycle, over a fake device and a recorded routing table: start installs
  the splits through the tunnel and the exceptions through the machine's own
  path and reports the interface, addresses, bypass and route set; stop
  restores in order, closes the tunnel, empties the snapshot, and is
  idempotent; a failed tunnel open touches no route; a failed route apply
  closes the tunnel; a machine with no default route refuses with
  `E_ROUTE_CONFLICT`; a privilege refusal is `E_NO_PRIVILEGE`; proxy mode is
  refused as `E_INVALID_ARGUMENT`.
- Data plane, over two real protocol stacks against each other (the same
  arrangement the netstack's forwarder tests use — the client is the wireguard
  module's netstack, dialing documentation addresses nobody owns, with the
  upstream dials redirected to the test's loopback listeners): a round trip
  through tunnel, backend and real upstream socket with half-close preserved
  and the finish event's byte counts and upstream local port exact; an
  unreachable upstream refusing the client's dial fast, with the error in the
  finish event; a server-first upstream whose banner arrives without waiting for
  the peek's timeout and whose echo still works (asserted with the production
  5 s timeout); peeked bytes reaching the upstream (the
  peek borrows, it does not swallow); the flow-table bound refusing a second
  flow with a counted drop; a teardown ending a live relay promptly instead of
  at the idle timeout; degraded mode recorded without disturbing a running
  flow; and a datagram session carrying the query out, the echo back, an
  unprompted push from the upstream, and a finish event with both directions'
  counts.

Every test is platform-independent and needs no privilege; the suite runs under
`-race` in seconds.

---

## 4E. `internal/netmon` — the network monitor, implemented

Interception holds a claim on the machine's routing table, and the machine does
not stand still: adapters arrive and leave, DHCP hands out a different path,
cables move, the machine sleeps, and a VPN can claim the traffic the route set
also wants. `internal/netmon` is the component that watches for all of it and
keeps the running data plane aligned with the machine it runs on.

- **The watchers are the platforms' own.** Linux listens on a netlink route
  socket bound to `RTMGRP_LINK|ADDR|ROUTE` for both families (the daemon's own
  policy table `0x726f` is filtered out at parse time — its churn is the
  daemon's doing). Windows registers `NotifyIpInterfaceChange` and
  `NotifyRouteChange2` (bound directly from `iphlpapi.dll`, like the routes
  package's mutators) and receives suspend/resume through a message-only
  window's `WM_POWERBROADCAST`. macOS consumes the kernel's routing socket —
  see the deviation note below — and detects sleep by the wall-clock jump a
  suspension causes. Every platform source is a thin translator from kernel
  events to the package's own `Event` stream; a source that cannot deliver
  fast enough drops events and counts the drop rather than blocking a kernel
  notification thread.
- **The 500 ms debounce coalesces a burst into one decision.** A network
  switch arrives as a dozen kernel events; the monitor opens a window with the
  first and closes it once, joining the events' reasons, so the machine is
  never reinstalled a dozen times — and a churny network cannot postpone a
  needed reinstall forever, because later events do not extend the window.
- **Every decision is made from a fresh read of the routing table**, the same
  `routes.System.Read` the planner uses, never from the event's wording. The
  classification decides between: nothing (the common case — the daemon's own
  installs also show up in the kernel's notifications, and a self-inflicted
  event costs one table read); a reinstall (the bypass interface moved, or the
  tunnel's `/1` splits were wiped by an interface flap); a fail-open (the
  machine lost its default route); and a VPN report. An unreadable table is an
  unknown machine — the monitor does nothing destructive and waits for the
  next event.
- **Route reinstall and upstream rebind are the backend's to do** (`Reinstall`,
  `Suspend`, `Resume`, plus the `TunnelName`/`Bypass` accessors the monitor
  compares against). A reinstall reads the fresh table, resolves the bypass
  with the one rule the backend's start also uses (`netmon.BypassInterface`,
  moved out of the backend so the two layers cannot disagree), rebuilds the
  upstream dialer bound to it, restores the old route set and applies a fresh
  plan replaying the start's `captureLan` choice. Any reinstall failure is a
  fail-open: half of an old route set plus half of a new one is exactly the
  state that blackholes a machine, so the reactor tears everything down
  instead.
- **Sleep tears the route set down; wake puts it back.** The suspend path
  removes the routes immediately (a kernel holding routes to an interface the
  power state took away is how a laptop wakes unroutable), keeps the tunnel
  and stack up, and the wake path reinstalls against whatever topology the
  machine woke onto. Sleep and wake act at once, not debounced; the monitor
  suppresses re-classification while suspended so the teardown's own churn
  cannot trigger a reinstall.
- **VPN detection is a routing-table question.** `DetectVPN` looks for
  machine routes — never the daemon's own — through interfaces whose names
  match the virtual adapters real VPN clients create (a conservative prefix
  and product list: `utun`, `tun`, `tap`, `wg`, `ppp`, `ipsec`, `wintun`,
  `tailscale`, `zerotier`, `openvpn`, …). A split tunnel (specific prefixes)
  is reported and left alone — its longer routes win over the daemon's `/1`
  splits by construction. A full tunnel (a default route or the same `/1`
  splits through the VPN's adapter) is reported, and the engine's start path
  refuses it with `E_VPN_DETECTED` before any privileged step: the engine's
  new optional `NetworkWatcher` component carries the monitor's
  `CheckStart` veto, and a vetoed start stays idle with a diagnostic rather
  than failing.
- **Fail-open on default-route loss.** With no machine default route the
  daemon cannot keep its own traffic out of its own tunnel, so the monitor's
  reactor tears interception down (through the engine's `Stop`, which records
  the fail-open) and emits the diagnostic. The daemon stays idle afterwards;
  re-enabling is the app's decision, not a silent restart.
- **The reactor contract is what makes all of it testable.** The monitor's
  decisions run against three injected fakes — a source the test feeds, a
  scripted routing table, a recording reactor — on every platform, and the
  production reactor (`cmd/roar-prowl`) is a thin adapter that drives the
  backend and the engine and emits `network-changed`, `routes-changed` and
  diagnostic events on the wire contract.

**The macOS deviation, stated plainly.** The plan names SystemConfiguration.
Reading SystemConfiguration needs cgo, and this module's cross-build policy
(`CGO_ENABLED=0` for every non-native target, enforced by the `cross` jobs)
keeps cgo out of packages that must build everywhere — a cgo file here would
fail the darwin cross builds outright. The macOS source therefore consumes the
kernel's routing socket (`AF_ROUTE`) directly, which is the same event stream
SystemConfiguration wraps, and detects sleep via the wall-clock jump a
suspension causes (the monotonic clock does not advance during sleep, which is
why the comparison is on wall seconds). Interface, address and route coverage
is unchanged; the difference is recorded here rather than smoothed over, and
the `Source` interface is where a cgo SystemConfiguration implementation would
slot in if a native-only build ever justifies one.

### 4E.1 Netmon tests

- `netmon_test.go` — 10 platform-independent tests over the fakes: a burst
  coalescing into exactly one reinstall whose reason names the new bypass;
  an idle monitor that classifies but never acts; the fail-open on a lost
  default route (with no reinstall attempted); the reinstall when the
  tunnel's routes are wiped underneath a running daemon; the first
  classification adopting the machine's path without acting on it; the
  suspend/resume cycle (events during sleep are the machine's own; the wake
  hands the whole reaction to the reactor once; the next real change
  classifies); the VPN report firing once on appearance and never again for
  the same VPN; tolerance of an unreadable table and recovery on the next;
  clean shutdown on context cancellation; and `Detection` reporting the last
  classification. The fake `routes.System` refuses every mutation, pinning
  that the monitor never writes routes itself.
- `vpn_test.go` — 12 tests for the detection: full-tunnel signatures (the `/1`
  splits through a `utun`, a default route through one), the split-tunnel
  case, the machine's own default never being a VPN, the daemon's tunnel and
  private-table routes excluded, reserved prefixes ignored, the common adapter
  names recognized and the physical ones not, determinism, full-tunnel
  outranking split, the error type's unwrap to `ErrVPN`, the bounded route
  summary, and the shared `BypassInterface` rule (IPv4 preferred, lowest
  metric, the tunnel's own default never the bypass, IPv6-only machines).
- `source_linux_test.go` — the netlink message decoding driven by hand-built
  kernel messages (interface events with `IFLA_IFNAME`, address events with
  the interface index, the daemon's own `0x726f` table filtered from route
  events, main-table route events kept, garbage refused); the socket's open,
  close, double-close and drain; and
  `TestLinuxSourceAgainstTheKernel` (guarded by `ROAR_E2E_ALLOW_PRIVILEGED`)
  creating a real dummy interface over netlink and asserting the arrival and
  removal events arrive.
- `source_windows_test.go` — the `WM_POWERBROADCAST` mapping pinned as a pure
  function (suspend, both resume forms, unknown broadcasts, other messages),
  and the real registration: `NotifyIpInterfaceChange`/`NotifyRouteChange2`
  registered and cancelled cleanly, twice over.
- `source_darwin_test.go` — the wall-clock watchdog detecting a 30 s jump and
  two ordinary ticks reporting nothing; the routing-socket message decoding
  against hand-built `rt_msghdr`/`ifa_msghdr` messages; and the socket's open
  and close.

The monitor's decisions are covered on every platform; what cannot be tested
unprivileged is the platforms' own event delivery, and §7 records that gap.
The engine gained two tests (the watcher's `E_VPN_DETECTED` veto leaving the
backend untouched and the engine idle with a diagnostic; and the no-watcher
start), the backend gained six (reinstall moving the upstream binding and
rebuilding the route set; the no-bypass reinstall reporting `ErrNoBypass` with
nothing touched; reinstall/suspend/resume being no-ops while off; the
suspend/resume cycle over recorded routes; the wake failing open without a
default route), and the handshake's capability list gained `netmon`.

---

## 4F. `internal/procattr` — process attribution, implemented

A flow's client endpoint is the application's own socket — the tunnel
preserves it all the way in — and the operating system holds the table that
maps exactly that back to a process. `internal/procattr` reads that table,
attributes every flow, and reports the answer on the wire contract, with the
plan's timing rules enforced as guarantees rather than intentions.

- **Snapshots are warm.** A refresh loop rebuilds the socket table every
  500 ms, starting with one the moment interception turns on — the backend
  starts the resolver with itself and stops it with itself, so a daemon that
  is not intercepting reads no tables. A failed read keeps the last good
  table (stale data attributes correctly more often than no data) and the
  failure is logged once before it quiets down.
- **Lookups are bounded at 250 ms.** The resolver checks the warm snapshot,
  then waits across the *next* snapshot — a connecting socket registers in
  the kernel's tables a moment after the flow is seen, which is exactly the
  short-lived-connection case the bound exists for — and answers unresolved,
  with the mechanism that was tried, if neither lands. The 5-tuple cache
  holds resolved results for 2 s; misses are deliberately not cached, because
  the finish-time retry exists to catch a snapshot that lands after the miss.
- **The packet path never waits.** The backend attributes from a goroutine
  beside the relay: a flow is emitted immediately without a process, and a
  `flow-updated` event follows when attribution lands — resolved, or finally
  unresolved after the one retry the plan gives a miss. Existing flows are
  untouched by attribution; it is a report, not a dependency.
- **The platforms read their own tables.** Windows reads the IP Helper's
  owner tables (`GetExtendedTcpTable`/`GetExtendedUdpTable`, `OWNER_PID` —
  the same source `netstat -ano` reads, working unprivileged), with the
  image path and account read from the process itself through
  `PROCESS_QUERY_LIMITED_INFORMATION`, which normally works across accounts.
  Linux reads `/proc/net/{tcp,tcp6,udp,udp6}` and joins each socket's inode
  to its owner through `/proc/<pid>/fd` — the reading account's processes
  completely, another account's honestly (unresolved) unless the daemon runs
  as root, as the production service does. macOS reads lsof — see the
  deviation below. Each platform labels its answers on the wire:
  `ip-helper`, `procfs`, `lsof` (`lsof` is a small contract addition,
  mirrored in `src/shared/prowl.ts`, because an attribution that came from
  lsof must not be labelled as one of the plan's native mechanisms).
- **The macOS deviation, stated plainly.** The plan names libproc
  (`PROC_PIDLISTFDS`, `PROC_PIDFDSOCKETINFO`, `proc_pidpath`). libproc is a
  C library, the cross-build policy keeps cgo out of packages that must
  build for every target, and a cgo file here would fail the darwin cross
  builds outright — the same boundary §4E records for SystemConfiguration.
  The socket table is therefore read through lsof, which asks the kernel for
  exactly the same fd-to-socket mapping, with the pid, command name and
  login carried by lsof's own output. The `Source` interface is where a
  libproc implementation slots in if a native-only build ever justifies one;
  the resolver above it cannot tell the difference.
- **Metadata degrades, attribution does not disappear.** A pid whose name or
  account cannot be read — a protected process, a token ACL refusal — is
  still attributed by pid with `unknown` in the missing field; a process
  that exited before its metadata was read is an unresolved flow, retried
  once, never a silent hole. The per-pid metadata cache and the per-tuple
  result cache are both bounded (4,096 entries each), evicted rather than
  grown.
- **`processes.list` is the same table.** The resolver implements the
  engine's `ProcessLister`, so the daemon's `processes.list` method answers
  from the live snapshot — bounded at 256 entries, sorted, each with its
  mechanism — and the handshake gained the `processes` capability.

### 4F.1 Procattr tests

- `procattr_test.go` — 11 platform-independent tests over a scripted source
  and a manual clock (one that flows with real time *and* jumps when the
  test advances it, so a bounded wait consumes machine time both ways): the
  exact-endpoint resolution with injected metadata and the mechanism label;
  IPv4-mapped addresses folding onto their IPv4 spelling; the port fallback
  for an unbound UDP socket; the bounded miss (giving up after the full
  bound of machine time); the lookup that waits across the next snapshot and
  resolves when the connection registers; resolved results surviving in the
  cache past the table's churn and expiring at the TTL; misses never cached,
  so the retry works; impossible protocols and ports refused; a failed read
  keeping the last good table; `processes.list` deduplicating, sorting and
  labelling; and clean shutdown on context cancellation.
- `source_windows_test.go` — the real IP Helper tables: a listener, a
  connected TCP socket and a UDP socket this test owns all come back
  attributed to the test's own pid, which is what proves the tables' network
  byte order for ports and addresses without trusting the comments; and the
  process details of the test's own process (image name, path, account),
  with a pid that cannot exist answering nothing.
- `source_linux_test.go` — the kernel's hex address decoding pinned against
  known spellings (127.0.0.1, ::1, the IPv4-mapped form folding to IPv4,
  garbage refused); the real /proc tables attributing the test's own
  listener and UDP socket to its own pid through the inode join; and the
  process details of the test's own process.
- `source_darwin_test.go` — the lsof parser pinned against recorded `-F`
  output (local endpoint split from the remote half, the wildcard form, a
  process line with no pid ending the previous one, a port that cannot parse
  skipped); and the real lsof attributing the test's own listener and UDP
  socket, skipped honestly on a machine without lsof.
- The backend gained four tests (a resolved flow's `flow-updated` event with
  the process, a relay untouched by it; the miss retried exactly once and
  resolved on the later snapshot; the final miss reported as unresolved with
  the mechanism tried; and the resolver's refresh loop stopping with the
  backend), and the handshake's capability list gained `processes`. The
  contract change — the `lsof` source value — is mirrored in
  `src/shared/prowl.ts` and the TypeScript typecheck is clean.

---

## 4G. The TypeScript engine client — implemented

`src/main/network/engine/` is the control plane's half of the wire contract:
the first TypeScript code that talks to the daemon. It is four modules, each
owning one layer, plus the wiring in `NetworkService` that turns them into
user-visible behaviour.

- **`rpc.ts` — framing and one connection's request channel.** A
  `FrameDecoder`/`encodeFrame` pair that matches `internal/wire` byte for byte
  (4-byte big-endian length, 8 MiB cap, empty frames refused), and `ProwlRpc`
  over it: JSON-RPC 2.0 with numbered ids matched back to callers, per-call
  timeouts (30 s default, like the daemon's handler timeout), cancellation
  when the connection closes, and zod validation of every result against the
  schema the caller supplies — so a field the daemon added without a protocol
  bump is a refused call, not a silent shape change. Daemon refusals come back
  as the contract's `ProwlError` with its typed code; malformed frames, an
  answer to an unknown id, or a wrong-shaped error are protocol breaches that
  close the connection rather than guesses. A call's deadline timer is reffed
  on purpose: it is the one thing that must fire when nothing else is
  happening, or a half-dead pipe stalls its caller forever.
- **`events.ts` — the event stream.** `ProwlEventStream` consumes
  `events.push` notifications, validates each against `prowlEventSchema`,
  drops duplicates by sequence number (a live event that arrives while its
  replay is in flight wins exactly once), and fans out to subscribers with one
  listener's failure unable to stop the others. `replay()` asks
  `events.since` for everything after the last sequence seen and delivers it
  through the same path; a truncated replay — events the daemon's bounded
  buffer has already dropped — is reported as a gap via `onEventGap`, never
  papered over, which is the control-plane side of "missed flow starts are
  marked incomplete, never silently dropped". `reset()` starts the count over
  for a different daemon run, whose sequence numbers begin at one again.
- **`client.ts` — the connection.** `ProwlClient` dials the platform endpoint
  (named pipe on Windows, Unix socket elsewhere, a `dial` seam for tests),
  exchanges `system.hello` with the install token and the protocol version,
  starts the two-second heartbeat the daemon's liveness monitor is tuned for
  (a heartbeat the daemon does not answer drops the pipe and starts a clean
  reconnect), and after every handshake replays events before telling the
  owner. A drop after a successful handshake reconnects in the background with
  doubling backoff (1 s to 15 s); a handshake with a different `startedAt`
  resets the event stream, because sequence numbers count per daemon run.
  Requests while disconnected reject immediately — the caller decides what a
  missing daemon means, the client never queues into a dead channel.
- **`lifecycle.ts` — operations and platform facts.** The endpoint and token
  paths mirror `internal/control`'s defaults and `cmd/roar-prowl`'s state
  directories (`\\.\pipe\roar-prowl`, `/var/run/roar-prowl.sock`,
  `/run/roar-prowl.sock`; the token under `ProgramData\Roar\prowl`,
  `/Library/Application Support/Roar/prowl`, `/var/lib/roar-prowl`), with
  `ROAR_PROWL_ENDPOINT`/`ROAR_PROWL_TOKEN` overrides for relocated installs
  and tests. `ProwlLifecycle` maps start/stop/status/doctor onto the daemon's
  methods with the daemon's own 60 s budget for privileged work, and types a
  handshake disagreement as `ProwlProtocolMismatchError` carrying both sides'
  protocol numbers. A token that cannot be read is not an error — an
  uninstalled daemon is a normal state; the service runs the proxy only.

### 4G.1 `NetworkService` wiring — the mode switch and the fallback

`NetworkService` owns the policy; the client owns the channel.

- **Modes.** `engineMode: 'auto' | 'transparent' | 'proxy'` (default `auto`,
  so old configs load) decides the capture path once per start. `proxy` never
  touches the daemon. `transparent` requires it. `auto` tries the daemon and,
  when the connection, handshake, version check or `system.start` fails, falls
  back to the local proxy with a visible warning diagnostic — capture is
  degraded, never silently lost. An explicit `transparent` choice fails the
  environment instead: silently switching to a weaker capture path is what the
  choice was made against. A daemon found already running — the restart race,
  where the app returns before the daemon's watchdog has failed open — is
  adopted rather than fought.
- **The engine path starts honestly.** `system.start` is sent with
  `transparent: true` and `bodyLimit` from settings; `capture`, `captureLan`,
  `quic` and `dns` are false because this build's daemon captures nothing to
  disk and inspects nothing — the service must not claim flags the daemon
  would only ignore. The OS proxy is reset rather than set (transparent mode
  exists so QUIC is not disabled by an explicit proxy) and the browser
  integration is released; the local proxy listener does not run.
- **Daemon events drive the environment.** `state` and `routes-changed` events
  update the engine status the UI reads (connection, daemon state, version,
  capabilities, tunnel interface, flow count — a new `engine` block on
  `NetworkStatus`); `diagnostic` events become environment diagnostics of the
  new `engine` kind; `network-changed` becomes an info diagnostic. Flow
  events are logged, not yet stored — history ingestion is FlowStore v2 work.
- **Fail-open has a control-plane side too.** An `idle` or `failed` state
  event arriving while the service believes interception is on — the daemon
  failed open on a lost default route, or was stopped behind its back — ends
  the engine path: auto mode restarts the local proxy with a warning,
  transparent mode marks the environment failed. A dropped channel gets a
  grace window (10 s, a test seam); if the daemon does not return, or returns
  as a restarted idle daemon (the service-definition restart the handshake's
  `startedAt` exposes), the same loss path runs. Stop clears the flag before
  asking the daemon, so the teardown's own stopping/idle events cannot read as
  a loss.
- **Mode changes while running restart the environment** — the capture path is
  chosen once per run, so `engineMode` edits stop and start rather than hot-
  swap. `dispose` closes the channel after the daemon is stopped, keeping the
  quit ordering (capture first, then the daemon).

### 4G.2 Engine client tests

61 new tests over a wire-accurate fake daemon (`tests/helpers/prowl-daemon.ts`)
that speaks the real framing on both ends of an in-memory duplex pair and
implements the Phase 1 method table with the daemon's real refusal codes:

- `network-engine-rpc.test.ts` (15) — framing round trips, chunks split at
  every boundary, oversized and empty frames refused; request/response
  matching, params serialization, typed refusal errors, cancel-on-close,
  deadline expiry, notification routing, and the three protocol breaches that
  close the connection (unknown id, malformed JSON, non-2.0 version).
- `network-engine-events.test.ts` (12) — fan-out and sequence tracking, stale
  and duplicate drops, hole reporting, invalid events refused without ending
  the stream, replay delivering exactly what was missed with live events
  winning the race, truncated replays and failed replays reported as gaps, the
  run reset, and listener unsubscribe semantics.
- `network-engine-client.test.ts` (12) — handshake shape, handshake reuse,
  `E_PIPE_AUTH` and `E_PROTOCOL` with both versions, heartbeat cadence, event
  delivery, replay across a reconnect, the sequence reset when a different
  daemon run answers, rejection while disconnected, no reconnect after close,
  and the heartbeat stopping with the channel and resuming after it.
- `network-engine-lifecycle.test.ts` (7) — the per-platform endpoint and token
  paths, endpoint override order, negotiate/start/status/stop over the fake,
  the typed protocol mismatch, doctor, and the daemon's typed start refusal
  (`E_VPN_DETECTED`) carried as-is.
- `network-engine-service.test.ts` (15) — the service against the fake daemon:
  transparent start leaving the proxy out, stop, adoption of an
  already-running daemon, daemon diagnostics and flow counts reaching the
  environment, proxy mode never dialing, the missing-engine status, the auto
  fallback on a start refusal, the explicit transparent failure, the fail-open
  state event falling back (auto) or failing (transparent), the restarted-idle
  daemon falling back after a reconnect, the never-returning daemon falling
  back at the grace deadline, and the mode switch restarting the environment
  in both directions.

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
| TypeScript typecheck (the flow-start schema's `scheme` widened to allow `''`, §4D) | this machine | pass |
| TypeScript unit suite (`npm test`) | this machine | 935 pass, 0 fail — the two failures §7 recorded on the base commit no longer reproduce |
| Dependency pinning: one-byte alteration, corrupt cache, unreachable host | this machine, `scripts/prepare-prowl-deps.mjs` | a mismatch fails closed (a corrupt cache is re-fetched and re-verified); an unreachable host warns and the build continues |
| Signing report: every branch for win/mac/linux | this machine, `scripts/require-signing.mjs` | all exit 0 — a missing identity warns and the build proceeds; partial notarization warns; a present identity is logged and enforced |

For the netstack work specifically, executed on this machine (Windows 11,
go1.27.4 windows/amd64, 2026-11-26) with the same commands CI runs:

| Check | Where | Result |
|---|---|---|
| `go build ./...`, `go vet ./...`, `go mod verify` | this machine | pass |
| `go test -race -count=1 -timeout 10m ./...` — every package, netstack's 27 tests included | this machine | pass |
| The two-stack forwarder suite verbosely (`-run "TCP\|UDP\|Stats"`) | this machine | 9/9 pass in ~20 ms — original destination (v4 and v6), round trip with half-close, reject-as-refusal, concurrent flows, UDP destination and spoofed source, tuple reuse, both-direction stats |
| Cross build + vet + netstack test-binary compile: linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | this machine, `CGO_ENABLED=0` | pass |

For the flow work specifically, executed on this machine (Windows 11,
go1.27.4 windows/amd64, 2026-11-26) with the same commands CI runs:

| Check | Where | Result |
|---|---|---|
| `go build ./...`, `go vet ./...`, `go mod verify` | this machine | pass |
| `go test -race -count=1 -timeout 10m ./...` — every package, flow's 39 tests included | this machine | pass |
| The flow suite verbosely | this machine | 39/39 pass — lifecycle and bounds, half-close and idle timeout over real TCP, counted drops under load, the 5 s/64 KiB mechanics, loopback-bound dials on the host interface |
| Cross build + vet + flow test-binary compile: linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | this machine, `CGO_ENABLED=0` | pass |

The flow tests have since run on Linux and macOS runners: `prowl.yml` run
[45912941891](https://github.com/roar-si/roar-desktop/actions/runs/45912941891)
executes the suite under the race detector on linux/amd64, linux/arm64
(native), darwin/arm64 and darwin/amd64 (Intel), and all four pass. The first
attempt found two real defects this machine could not: Darwin refuses a
65507-byte loopback datagram (`net.inet.udp.maxdgram`), and the relay reported
whichever pump lost the close race instead of the idle timeout that caused it.
Of the suite, only the per-platform binder tests are platform-shaped (two per
platform; the Linux loopback-bind test is privileged-guarded like the module's
other kernel tests). See `validation.md` §9.

For the backend work specifically, executed on this machine (Windows 11,
go1.27.4 windows/amd64, 2026-11-26) with the same commands CI runs:

| Check | Where | Result |
|---|---|---|
| `go build ./...`, `go vet ./...`, `go mod verify` | this machine | pass |
| `go test -race -count=1 -timeout 10m ./...` — every package, the backend's 14 tests included | this machine | pass |
| TypeScript typecheck (`tsc --noEmit`, both projects) — the flow-start schema's `scheme` widened to allow `''` | this machine | pass |
| Cross build + vet + backend test-binary compile: linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | this machine, `CGO_ENABLED=0` | pass |

For the netmon work specifically, executed on this machine (Windows 11,
go1.27.4 windows/amd64, 2026-11-26) with the same commands CI runs:

| Check | Where | Result |
|---|---|---|
| `go build ./...`, `go vet ./...`, `go mod verify` | this machine | pass |
| `go test -race -count=1 -timeout 10m ./...` — every package, netmon's 12 monitor/detection tests plus the Windows source tests included | this machine | pass |
| The real Windows registration: `NotifyIpInterfaceChange` + `NotifyRouteChange2` registered, cancelled, re-registered, and the power-window message mapping | this machine | pass |
| Cross build + vet + netmon test-binary compile: linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | this machine, `CGO_ENABLED=0` | pass — the darwin cross builds also prove the macOS source is cgo-free, which is what makes them compile at all (§4E) |

For the procattr work specifically, executed on this machine (Windows 11,
go1.27.4 windows/amd64, 2026-11-26) with the same commands CI runs:

| Check | Where | Result |
|---|---|---|
| `go build ./...`, `go vet ./...`, `go mod verify` | this machine | pass |
| `go test -race -count=1 -timeout 10m ./...` — every package, procattr's 11 resolver tests and both real Windows source tests included | this machine | pass |
| The real Windows attribution: the IP Helper owner tables returning the test's own listener, TCP connection and UDP socket with the right pid, and the test process's own image path and account | this machine | pass |
| TypeScript typecheck (`tsc --noEmit`, both projects) — the `lsof` process source added to the contract | this machine | pass |
| Cross build + vet + procattr test-binary compile: linux/amd64, linux/arm64, darwin/amd64, darwin/arm64, windows/amd64 | this machine, `CGO_ENABLED=0` | pass |

For the engine client work specifically, executed on this machine (Windows 11,
node 26.12.1, TypeScript 7.0.2, vitest 5.1.0, 2026-11-26):

| Check | Where | Result |
|---|---|---|
| TypeScript typecheck (`tsc --noEmit`, both projects) | this machine | pass |
| TypeScript unit suite (`npx vitest run`) | this machine | 996 pass, 0 fail, 8 skipped — all pre-existing environment-guarded skips (the bundled search service, an optional analysis case, one large-repository case), none from the engine work |
| `go build ./...` and `go vet ./...` (the module this work talks to, untouched) | this machine | pass |

The engine client's integration surface is tested against the wire-accurate
fake daemon, not against the real Go daemon; running the TypeScript client
against a real `roar-prowl` binary over a real pipe is the integration run the
plan's `test:control-channel` and `test:integration` scripts name, and §7
records it as still missing. What the fake proves is the wire contract itself:
framing, handshake, refusals, event sequencing, replay and the daemon's own
state transitions are the same bytes the daemon sends.

The backend, netmon and procattr tests have since run on Linux and macOS
runners, and all pass (run
[45912941891](https://github.com/roar-si/roar-desktop/actions/runs/45912941891)):
linux/amd64 and linux/arm64 execute the whole suite, darwin/arm64 and
darwin/amd64 execute it under the race detector, and the privileged kernel job
runs the Linux netlink cases against a real kernel. That first execution found
three defects this machine could not, all fixed: `parseLsof` emitted one row per
process instead of one per socket; the sleep/wake test raced on its clock; and
`syscall.ParseRoutingMessage`'s `unsafe.Pointer` cast tripped the race
detector's checkptr instrument — a crash reachable in the daemon's own
routing-socket read loop, not only in the test. The daemon has still not opened
a real tunnel under privilege: the two-stack tests prove the data plane without
a kernel device, and the privileged start/stop of the real daemon on a real
machine remains the recorded gap (§4), not an implied coverage. See
`validation.md` §9.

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

This list was the §5 outstanding-work record. Items 1–3 and 5 are now closed by
the work in this session; what remains is recorded honestly rather than implied.

1. ~~**Privileged macOS and Windows route changes**~~ — **closed.**
   `system_windows_privileged_test.go` and `system_darwin_privileged_test.go`
   call `Add`/`Delete`/`Apply`/`Revert` against the real routing table, guarded
   by `ROAR_E2E_ALLOW_PRIVILEGED`. The Windows test was run on this machine as
   administrator (three tests pass); the macOS test runs as root in the
   `darwin-kernel` CI job.
2. ~~**Executing linux/arm64 and darwin/amd64 test binaries**~~ — **closed.**
   The `execute` CI job runs the suite under the race detector on each: darwin/
   amd64 on the Intel `macos-15-intel` runner (the x86_64 image; `macos-13` was
   retired in December 2025), linux/arm64 in an arm64 container under QEMU
   (`docker/setup-qemu-action`), so the binaries execute rather than only
   compile.
3. ~~**The macOS utun device**~~ — **closed.** The `darwin-kernel` CI job runs
   `TestDarwinDeviceAgainstTheKernel` and `TestDarwinSystemAgainstTheKernel` as
   root (`sudo env ROAR_E2E_ALLOW_PRIVILEGED=1 …`) and fails if either skipped.
   This is the "run the macOS utun test as root" item of this session's brief.
4. ~~**No wired data plane.**~~ **Closed.** The `Backend` wires the tunnel,
   the route set, the protocol stack and the flow layer together (§4D), and
   the two-stack tests move packets from a client application through the
   daemon to real upstream sockets and back. The privileged run itself was
   executed on 2026-11-27 on all three platforms (§4H, `docs/validation.md`
   §10).
5. ~~**No integration/e2e/security/packaged runs.**~~ **Closed.** The scripts
   exist and run: `npm run test:integration`, `test:control-channel`,
   `test:security`, `test:packaged` (against the real `roar-prowl` binary built
   by `scripts/build-prowl.mjs`), plus the app's own `test:e2e` (Electron, and a
   packaged build via `ROAR_E2E_EXE`). The `.github/workflows/app.yml` job runs
   the integration, security and packaged suites on Linux, Windows and macOS.
   `test:transparent`, `test:http3` and `test:live-capture` still belong to
   Phases 2–4, which are not started.
6. **The two failing unit tests** are environmental and pre-existing (§7).

---

## 4H. The first privileged runs — 2026-11-27

`tests/integration/dataplane-privileged.test.ts` (`npm run test:dataplane`,
guarded by `ROAR_E2E_ALLOW_PRIVILEGED=1` and elevation) drives the real daemon
from the production engine client with a real tunnel, real routes and real
internet traffic. It covers: idle until asked; start installing the `/1` splits
without replacing the default route; TCP and UDP relayed to the internet with
flow events and native attribution to the test's own pid; a 20 ms socket
reported resolved or explicitly unresolved, never missing; an unreachable
destination reset (dial before handshake); an SSH banner relayed at once; a
real kernel route deletion seen by netmon and the split reinstalled; a silent
control plane degraded (plain TCP still relayed) and then failed open with the
routing table restored exactly; restart and stop restoring it exactly;
`captureLan` takeovers installed and given back exactly; a crash recovered by
`doctor --fix`; and every event satisfying the contract. The `dataplane` job in
`.github/workflows/app.yml` runs it on Windows (administrator), Linux and macOS
(root), fails if anything skipped, and uploads the daemon log. Results:
`docs/validation.md` §10.

Its first runs found the data plane broken in ways no unprivileged test could
see. All are fixed, each with a test that fails without the fix:

| Defect | Effect | Fix |
|---|---|---|
| Tunnel host side unaddressed | Windows and macOS never selected the splits; nothing was intercepted | `routes.AssignTunnelAddresses` (iphlpapi, netlink, `SIOCAIFADDR`) gives the host the stack's peer address |
| Windows route rows not initialised | routes created with zero lifetimes: present in the table, never selected | `InitializeIpForwardEntry` before every row |
| Raw zero `flow.Config` in the backend | every TCP flow failed its peek ("the peek limit is 0") | `backend.New` applies `flow.Config.WithDefaults` |
| Peek read to its timeout | every client-first request and every server-first banner held 5 s | `flow.Identify` ends on enough client bytes or the upstream's first move |
| Heartbeat result omitted (`omitempty`) | the client rejected every heartbeat and dropped the channel; the daemon failed open 20 s after every start | `wire.Response.MarshalJSON` always carries `result` on success |
| Nil lists encoded as `null` | every `flow-finished` event failed the contract and was discarded | daemon-to-app types encode a nil list as `[]` (`internal/ipc/encode.go`) |
| Stop closed the tunnel before the routes | Windows restore failed on the vanished adapter; the engine ended `failed` | routes restored first; deleting a route on a vanished interface succeeds |
| Handshake did not count as contact | an app reconnecting after a silence was torn down at once by the watchdog | `SetAuthenticated` touches the liveness |
| macOS bound sockets beside only an unscoped default | every upstream dial "network is unreachable" | tagged scoped companions of the machine defaults beside the splits |
| Attribution dropped for short flows | a flow ending before the retry never got a `flow-updated` event | lookups outlive the flow; a miss asks for an immediate, coalesced snapshot, and waiters are actually woken |
| Live state published after the stack opened | a datagram waiting at start met a nil flow manager and the daemon panicked (two privileged restarts in four) | the live state is published before the stack opens; handlers refuse when no data plane is live |
| Attribution wake armed after the table check | a snapshot landing in between woke nobody; the lookup slept out its budget (caught by the macOS race job) | the wake channel is armed before the check |
| Accept loop blocked on peer verification | one slow or unsigned peer held every other control connection at "pipe busy" | peer identification runs in the connection goroutine |

---

## 4I. Phase 2 — TLS, HTTP/1.1, HTTP/2, rules, breakpoints, parity

What the daemon gained:

- **`internal/rules`** — a port of `src/main/network/ruleEngine.ts`: the same
  conditions, actions, ordering (order, creation time, id), stop and terminal
  semantics, and the same trace sentences word for word. Patterns are compiled
  as ECMAScript (`dlclark/regexp2`) and addresses are parsed and serialized by
  the WHATWG URL standard (`nationallibraryofnorway/whatwg-url`), because a rule
  is a JavaScript regular expression matched against a WHATWG-serialized
  address. Mock headers keep JavaScript's property order (`ipc.HeaderMap`).
  **Conformance:** `testdata/conformance.json` holds 80 cases generated from the
  TypeScript engine by `tests/unit/network-rule-conformance.test.ts` (which
  fails if the file drifts); the Go test requires identical output for all of
  them. A rule that cannot compile refuses the whole snapshot; a stale snapshot
  version is refused; the snapshot resets with each interception run.
- **Daemon-to-app requests on the control channel** (`internal/control/calls.go`)
  — JSON-RPC is symmetric; the daemon sends `ca.leaf` to the newest
  authenticated connection with string ids (`d1`, `d2`, …) that cannot collide
  with the app's numeric ones. The app answers only `PROWL_CLIENT_METHODS`.
- **`internal/certs`** — the leaf cache: an LRU of 2,000, concurrent handshakes
  for one host share one request, a request is bounded (10 s), an empty SNI gets
  an IP leaf, and while degraded only cached leaves are used — an uncached TLS
  host is relayed blind, never blocked or held.
- **`internal/httpstack`** — the protocol stack, a port of `proxy.ts`'s exchange
  handling held to its tests (the reference proxy's twelve tests are ported
  case for case and pass):
  - TLS: the ClientHello is read by the standard library's own parser over the
    peek; the leaf comes from the control plane; the upstream TLS handshake runs
    on the connection dialed before the client's handshake, offering the
    client's own HTTP protocols and verifying against the system roots; the
    client's handshake then completes offering exactly the protocol the server
    chose, so both sides speak h2 or both speak HTTP/1.1. An untrusted or
    unreachable upstream answers every request in the tunnel 502 with the
    reason and a `tls-upstream` diagnostic — the client is never told the server
    spoke. A client that refuses the leaf is a `pinning` diagnostic and a
    recorded failure; the pin is never bypassed.
  - HTTP/1.1 and HTTP/2 servers (`net/http`, `x/net/http2`), HTTP/1.1 and HTTP/2
    upstreams (one transport per downstream connection, the original
    destination pinned, no added compression or User-Agent).
  - Request and response rules and breakpoints at the exchange boundaries; mock,
    block, redirect, abort, delay, rewrite (with a rule-origin warning naming the
    credentials that travelled), body rewrites; the body text a rule sees is
    decoded as `body.ts` decodes it (gzip, deflate, brotli, charset).
  - WebSocket (HTTP/1.1 upgrade, both directions tapped, live messages every
    250 ms) and Server-Sent Events (streamed and tapped), ported taps.
  - Breakpoints (`Breakpoints`): a `breakpoint` event carries the held
    exchange; the app answers `breakpoints.resume` with the same patch shape
    the UI uses (or `expired`/`reject`); a hold ends on its own at 130 s, when
    its client leaves, or at stop, with a `breakpoint-released` event.
  - Bodies never travel in events: small ones inline, larger ones wait in a
    bounded store (256 MiB, 10 min) and the app reads them in 256 KiB chunks with
    `flows.body`.
  - The explicit proxy listener (loopback only): absolute-form requests, CONNECT
    tunnels intercepted like transparent TLS, blind tunnels recorded as
    passthrough flows, the self-loop refused 508.
- **Backend** — a connection whose peek is a TLS ClientHello or an HTTP request
  goes to the stack with its upstream already connected; the stack declines
  what it does not terminate (decryption off, no leaf, not TLS/HTTP) and the
  relay carries it blind, recorded with its SNI and `https` scheme. A served
  connection is reported as its exchanges, not also as a raw relay. Proxy-only
  mode (`transparent: false` with `proxy`) runs without a tunnel. Capabilities
  now include `tls`, `http1`, `http2` and `proxy`; the protocol is version 2.

What the control plane gained:

- `engine/ingest.ts` turns daemon events into history rows (a finish waits for
  its own start), reads bodies, decodes them exactly as for the legacy proxy's
  captures, records the security section when a rule moved a request to
  another origin, and bridges breakpoints through the real
  `BreakpointController` (masked view, validated decision).
- `engine/rules.ts` builds the snapshot; every saved rule version is pushed.
- `certificates.ts` keeps one stable leaf key (`leaf-key.pem`, owner-only,
  replaced with the authority) and `leafSpki()`; every leaf shares one SPKI pin.
- FlowStore schema 3: `transport`, `source`, `inspection` and the process
  path/user/source/status columns, indexes on `pid` and `protocol`, a validated
  protocol parser; a v1 or v2 history migrates in place and old rows read as
  TCP exchanges the proxy decrypted.
- `NetworkService`: `transparent` uses the daemon's tunnel with decryption per
  `captureHttps`; `proxy` uses the daemon's proxy listener; `auto` tries the
  tunnel, then the daemon's proxy, then the legacy loopback proxy — each step a
  visible warning. Browser and system proxy settings follow whichever proxy is
  live. Daemon flow events are accepted only for interception this app instance
  started, so a restarted app does not re-ingest its predecessor's buffer.

### 4I.1 Phase 2 tests

| Level | Where | What |
|---|---|---|
| Rule conformance | `internal/rules`, `network-rule-conformance.test.ts` | 80 cases, both engines |
| Leaf cache | `internal/certs` (9) | issuance, shared SPKI, IP leaves, request sharing, degraded, failure, bound, LRU, refusal of unusable answers |
| Daemon-to-app calls | `internal/control/calls_test.go` (7) | answer, refusal, no control plane, abandoned connection, deadline, newest connection, stray answers |
| Ported proxy tests | `internal/httpstack/proxy_test.go` (12) | `network-proxy.test.ts`, case for case |
| Stack | `internal/httpstack/stack_test.go` (25) | h2 and h1 tunnels, rules in tunnels, SSE streaming, ws and wss, 502/204/HEAD, rewrite, abort, expired and refused breakpoints, the body store, body decoding, transparent TLS and HTTP with pinning, passthrough cases, ClientHello identification, taps, concurrency |
| Backend | `internal/backend/httpstack_test.go` (5) | HTTP and TLS-to-h2 through the real gVisor tunnel, passthrough with SNI, degraded, proxy-only mode |
| Control plane | `network-engine-ingest.test.ts` (12), updated service/store tests | leaves, ingestion, security section, live messages, breakpoints, rule pushes, the replay gate, late attribution |
| End to end, real daemon | `tests/integration/daemon-proxy.test.ts` (13) | the reference proxy's scenarios through the real binary, plus a public origin over h2 and h1 |
| Privileged | `dataplane-privileged.test.ts` (now 15), `transparent-chromium.test.ts` (3) | HTTP served as an exchange through the tunnel and attributed; TLS passthrough naming its SNI; real Chrome pinned to Roar's SPKI loading a public HTTPS page decrypted, with a rule-tagged response and a rule mock — CI `dataplane` job, **17/17 on Windows, Linux and macOS** (`validation.md` §11.1) |

Results: `docs/validation.md` §11.

---

## 4J. Phase 3 — QUIC, HTTP/3, DNS, UDP

What the daemon gained:

- **`internal/quic`** — reads a client's first flight without terminating it:
  the Initial is decrypted with keys derived from its own destination
  connection ID (RFC 9001 §5, RFC 9369 for version 2), CRYPTO frames are
  reassembled by offset (Chrome splits and reorders them), and the ClientHello
  gives SNI, ALPN and the ECH extension. Terminated connections run on one
  quic-go transport per original destination over a packet connection
  assembled from the tunnel's client tuples, with a connection-ID router (the
  server's own IDs are registered as issued) so a migrating client continues
  its connection; quic-go validates the path and the flows are updated with
  the new client endpoint and `migrationCount`, keeping their ids. Blind
  connections learn the server's IDs from its long headers (NAT rebinding),
  and a migration to a connection ID issued inside the encrypted connection —
  invisible to any observer by design — is correlated by the time window only
  when exactly one blind connection to that server from that client address
  is live.
- **HTTP/3 in `internal/httpstack`** — h3 requests go through the same
  exchange path as h1/h2 (rules, breakpoints, bodies, taps), one flow per
  request stream with the QUIC facts. Upstream: an h3 client is served over h3
  first, then h2, then h1, falling back only before any byte was sent;
  `upstreamHttp3: always` uses h3 for h1/h2 clients when Alt-Svc or an
  HTTPS record advertised it. 0-RTT: the exact set of streams that arrived in
  0-RTT packets is taken from quic-go's packet trace (a handshake-complete
  check at handler time is a race); early non-idempotent requests get 425
  unless a request rule sets `Early-Data: 1`, and early requests are forwarded
  marked `Early-Data: 1` (RFC 8470). Upstream 0-RTT stays off. WebSocket over
  h3 is RFC 9220 extended CONNECT with the shared frame tap (the upstream
  handshake is HTTP/1.1).
- **`internal/dns`** — DNS over UDP and TCP port 53: connection rules answer
  NXDOMAIN, mocked addresses or forward to another resolver; everything else
  goes to the resolver the application chose through the bypass socket. One
  flow per query with question, rcode and answers. HTTPS/SVCB answers that
  offer h3 feed discovery; their ECH configurations are recorded (never
  stripped) and their public names tell real ECH from GREASE. DoH exchanges
  are described from their `application/dns-message` bodies; DoT (TCP 853)
  and DoQ (ALPN `doq`) are relayed blind as DNS flows.
- **Connection rules** (`internal/rules/connection.go`) — protocols `tcp`,
  `udp`, `quic`, `dns`; actions `passthrough`, `block`/`abort`, `redirect` (an
  IP and port, or `dns://ip`), and for DNS `mock` (addresses in `body`). They
  never run on exchanges, HTTP rules never run on connections, a rule mixing
  the two is refused; the TypeScript store refuses the same things in the same
  words.
- **The UDP path** (`internal/backend/udp.go`) — DNS; a tuple the router knows
  (terminated or blind); a QUIC Initial, terminated only for a client that
  trusts Roar's leaf for QUIC with decryption on, h3 offered, no real ECH, no
  passthrough or block rule and a leaf available, everything else QUIC relayed
  blind as a metadata-only flow (version, IDs, SNI, bytes, timing, process,
  datagram counts) — never blocked, never forced to fall back; plain UDP with
  block/redirect rules, DTLS detection and datagram records.
- **QUIC trust** (`internal/backend/trust.go`, `quic.trust`) — the control
  plane names process trees; a client is trusted when its socket's process is
  the root or a descendant running the root's executable (its current one,
  symbolic links resolved — Linux's `google-chrome` launcher execs the browser
  under the same pid) or, on macOS, one inside the root's `.app` bundle. A
  trusted client that refuses the leaf with a certificate-class alert is
  remembered for ten minutes and its next connections are relayed blind; any
  other handshake failure is reported but changes nothing. Process ancestry:
  toolhelp (Windows), `/proc/<pid>/stat` (Linux), `ps` (macOS, cgo-free like
  the lsof source).
- **Which clients are trusted, and why** — the first privileged runs showed
  that Chromium accepts a certificate from a non-public root over QUIC only
  for origins forced onto QUIC (`--origin-to-force-quic-on`), whatever the
  SPKI pin says; every other host failed with `CERTIFICATE_VERIFY_FAILED`.
  So the Chrome Roar starts is launched with QUIC forced for all origins, and
  registered as trusted, only while the daemon terminates QUIC (transparent
  mode with QUIC and HTTPS decryption on); every QUIC connection it makes then
  lands on Roar's HTTP/3 server, which reaches the origin over h3, h2 or h1.
  When that state changes the managed Chrome is restarted with the matching
  flags. Roar's own (Electron) browser cannot be restarted, and forcing QUIC
  app-wide would break sites while interception is off, so **its QUIC is not
  terminated**: it is relayed untouched with its metadata, and its HTTPS over
  TCP is decrypted through the session's trust of Roar's leaves (which
  transparent mode previously never applied — fixed). This is a measured
  boundary of Chromium, not a missing feature, and the end-to-end check
  asserts exactly this behaviour.
- **DNS resolvers** (`internal/routes/resolvers*.go`) — with DNS interception
  on, the machine's resolvers (adapter DNS servers on Windows, resolv.conf and
  systemd-resolved's upstream file on Linux and macOS) get host routes through
  the tunnel, taking over an existing host route (a cloud host's resolver) and
  restoring it exactly. Loopback, link-local, Windows' `fec0::ffff:` placeholders
  and any resolver that is a route's gateway (it would take the default
  route's next hop with it — the macOS runner's case) stay direct; queries to
  such a resolver are a boundary. On Windows the tunnel interface now has a
  fixed metric of 1, without which every takeover (LAN or resolver) lost to the
  machine's own route.
- **TLS side** — real ECH (outer name a known public name, or a learned
  `ech_required` refusal) is relayed blind as metadata-only with a diagnostic;
  Chrome's GREASE ECH is intercepted normally. A non-HTTP ALPN, or no ALPN on
  a port other than 443/8443, is relayed blind; a passthrough rule relays its
  hosts blind; a server requiring a client certificate is diagnosed as mutual
  TLS (TLS 1.3's refusal is remembered per host, because Windows turns its
  alert into a reset). Diagnostics carry a kind and a host.
- Protocol 3; capabilities `http3` and `dns`.

What the control plane gained: the wire schemas (QUIC/DNS/datagram facts,
migration updates, diagnostic kind and host, `quic.trust`), FlowStore schema 4
(`quic`, `dns`, `datagrams`; relays keep their real byte counts), settings
`quicIntercept`, `dnsIntercept`, `upstreamHttp3`, managed Chrome started with
the leaf SPKI pin and `--enable-quic` (and forced QUIC plus QUIC trust while
the daemon terminates QUIC, restarted when that changes), Roar's own browser
trusting Roar's leaves in transparent mode, the rule
editor and agent tool for connection rules, the flow detail's QUIC, DNS,
datagram and raw-connection sections, a one-click passthrough for pinning and
mutual-TLS diagnostics, and an honest coverage list in the Setup panel.

### 4J.1 Phase 3 tests

| Level | Where | What |
|---|---|---|
| QUIC reading | `internal/quic/sniff_test.go` | real quic-go v1 and v2 first flights, reordered CRYPTO, bounds, headers |
| HTTP/3 | `internal/quic/endpoint_test.go` | h3 down/upstream with an h3 rule, TCP fallback before sending, 0-RTT (early POST 425, early GET marked, rule override, post-handshake POST), migration keeping the flow, RFC 9220 WebSocket, router, correlation ambiguity |
| DNS | `internal/dns/dns_test.go` | forward, block/mock/redirect, HTTPS discovery and ECH hand-off, TCP framing |
| Rules | `internal/rules/connection_test.go`, conformance corpus (83 cases, h3 and connection rules) | decisions and refusals, both engines |
| TLS | `internal/httpstack/phase3_test.go` | real ECH vs GREASE, non-HTTP ALPN, passthrough rule, mTLS on TLS 1.2/1.3 h1/h2, DoH |
| Data plane | `internal/backend/phase3_test.go` (through the gVisor bridge) | DNS, UDP block/redirect/DTLS, trusted QUIC terminated as h3, untrusted QUIC blind with metadata, blind migration correlated |
| Routes | `internal/routes/resolvers_test.go` | resolver host routes, takeover of a host-routed resolver, gateway and loopback/link-local/site-local exclusions, resolv.conf |
| Trust | `internal/backend/trust_test.go`, `internal/quic` | same program, symlinks, macOS bundles; only certificate alerts count as refusals |
| Control plane | `tests/unit/network-phase3.test.ts` | QUIC/DNS/datagram ingestion and migration, diagnostics, QUIC trust pushes, transparent-mode browser trust and QUIC termination, settings, connection rules |
| End to end, privileged | `tests/e2e/http3.mjs` (CI `dataplane`) | managed Chrome's QUIC decrypted (h3 both ways, attributed), Roar's browser decrypted over TLS and relayed over QUIC, unmanaged Chrome metadata-only and loading, DNS recorded, DNS rule answering — **7/7 on Windows, Linux and macOS** |

Results: `docs/validation.md` §12.

## 4K. Phase 4 — live capture and visibility: the first slice

**Scope of this slice.** The foundation the rest of Phase 4 builds on: the
daemon writes every packet that crosses the tunnel, in both directions, to
pcapng files in its capture directory, behind the `capture.start`,
`capture.stop` and `capture.list` methods and the `capture` event that the
Phase 1 contract already defined but nothing implemented. It is roughly a third
of the phase. **Phase 4 is not complete**; what remains is listed at the end of
this section and in §6 item 11.

What the daemon gained:

- **`internal/capture/pcapng.go`** — a pcapng writer for exactly what the
  daemon needs: one little-endian section (`shb_os`, `shb_userappl`), one
  interface with `LINKTYPE_RAW` (101), no snap limit and `if_tsresol` = 9
  (nanoseconds), and one Enhanced Packet Block per packet with the direction
  in `epb_flags` (outbound: the host sent it into the tunnel; inbound: the
  daemon wrote it to the host — the way any analyser reads a capture of the
  tunnel interface). The plan named `gopacket/pcapgo`; the format the daemon
  writes is three block types, so the writer lives in the module rather than
  adding a dependency to a privileged service. Its reader half, `scanPcapng`,
  reads a file once front to back holding one block, takes the timestamp
  resolution from the interface header (10^-n and 2^-n, with 128-bit
  arithmetic for finer than a nanosecond), and stops at the last whole block
  of a cut-off file.
- **`internal/capture/recorder.go`** — the `engine.CaptureSink`:
  - `Tap` never blocks and never retains the packet: it copies into a bounded
    queue (8,192 packets and 32 MiB by default) or drops and counts. The
    queue is guarded the same way as the flow layer's datagram queues (a
    non-blocking send under a read lock that `stop` takes for writing), so no
    packet is queued after a capture ends and none is sent on a closed
    channel.
  - One writer goroutine owns the open file; it flushes every second so a
    capture in progress is readable, and rotates between blocks at
    `rotateMb` or `rotateMinutes`, whichever comes first. The time limit
    counts from a file's first packet, so a quiet capture produces no empty
    files and does not close a file the moment traffic resumes.
  - Each file is one `CaptureInfo` (`<capture>-001`, `-002`, …; the capture id
    is its UTC start second and six random hex digits). Drops are reported
    with the file that was open when they happened.
  - A closed file gets a sidecar (`.json`, written to a temporary name and
    renamed) with its counts and times, so a list after a daemon restart
    reports the same numbers. A file the daemon never closed is read back
    once, reported with `recovered: true` (a new optional wire field, mirrored
    in `src/shared/prowl.ts`) and an unknown — zero — drop count, and given a
    sidecar so the scan is not repeated. Only files named as this package
    names them are ever listed, read or recovered; a sidecar that contradicts
    its file's name or holds impossible counts is ignored.
  - A write failure (a full or vanished disk) ends the capture with an
    `error` diagnostic of kind `capture`, a `stopped` event for the file, and
    the writer goroutine exits; the next `capture.start` works.
  - Refusals, each `E_CAPTURE`: a second capture while one runs; a tunnel
    capture while interception is not running through the tunnel; and
    `mode: device`, by name — capturing from the network device (WinDivert,
    pf or AF_PACKET) is not in this build — rather than capturing nothing.
  - Files are created `0600` with `O_EXCL`; the directory is created `0700`
    when missing (the installer already creates it with the service-only ACL
    or mode).
- **The tunnel tee** (`internal/backend/tap.go`) — a decorator over the
  `netstack.Device` the backend opens, installed from the first packet of
  every run when a tap is configured. Packets the host sends are tapped after
  the device read; packets the stack produces are tapped *before* the device
  write, because Linux's offload path may coalesce a batch in place as it
  writes it. Nothing type-asserts on the device, so the decorator is
  transparent to the stack, the routes and the Windows LUID lookup (which is
  inside `internal/tun`).
- **The engine** — `system.start` with `capture: true` now starts a tunnel
  capture after the backend is running (it was accepted and logged, then
  ignored). A capture that cannot start leaves interception running and says
  why in the status diagnostics; proxy-only starts and builds without a
  recorder say so too. Every teardown — the user's stop, the watchdog's
  fail-open and the network monitor's — ends the capture *before* the tunnel,
  so the last file closes with everything the tunnel carried; a capture that
  cannot close never holds up restoring the network. `system.start`'s
  `captureDir` and `capture.start`'s `dir` now go through one resolver with
  the same containment rule (inside the installer's directory).
- **The daemon build** (`cmd/roar-prowl/run.go`) — the recorder is the
  backend's tap and the engine's capture sink, its section header names
  `roar-prowl <version>`, and the handshake now advertises `capture`.

What the control plane gained: `ProwlLifecycle.startCapture`, `stopCapture`
and `listCaptures` (`src/main/network/engine/lifecycle.ts`), which validate
and default the parameters with the shared schema before they leave and
validate the daemon's answer, and the `recovered` field in
`prowlCaptureInfoSchema`. **Nothing in the app calls them yet**: the
`NetworkService` still starts interception with `capture: false`, and there is
no capture setting, store, IPC channel, UI or agent tool.

Interoperability, checked by hand on this machine (2026-11-29, not a committed
test, because it needs a Go-written file and the TypeScript importer in one
run): a capture written by the real recorder over the real gVisor bridge, read
by the app's own importer (`parseCapture` in `src/main/network/packets.ts`),
gave format `pcapng`, 10 packets, one connection to the original destination
`203.0.113.7:57110` with SYN 2, FIN 2, an RTT, and the right wall-clock times.
The integration test below checks the opposite direction against the real
binary.

### 4K.1 Phase 4 first-slice tests

| Level | Where | What |
|---|---|---|
| Format | `internal/capture/pcapng_test.go` | an independent decoder: section, interface and packet fields, every length mod 4, zero padding, `epb_flags`, `packetBlockSize`; scanning whole, cut short, corrupt lengths, foreign files; timestamp resolutions |
| Recorder | `internal/capture/recorder_test.go` | refusals; both directions recorded in order and copied; the list from live counters, sidecars and after a restart; the open file readable while written; byte and packet bounds dropping and accounting for every packet; rotation by size (three files) and by time (an empty file never ages, the limit counts from the first packet, a quiet file still rotates on a tick); recovery of a cut file and rejection of a lying sidecar; a write failure ending the capture with a diagnostic and the writer exiting; concurrent taps racing a stop; a stop with an expired context |
| Data plane | `internal/backend/tap_test.go` (through the gVisor bridge) | a real TCP connection through the tunnel: the client's SYN and request outbound to the original destination, the SYN-ACK and echo inbound from it, no drops, list and file agree; no tap leaves the device unwrapped |
| Engine | `internal/engine/capture_test.go` | `system.start` with capture starts it in the daemon's directory with `captureLan`; capture stops before the backend on every stop; failures leave interception running with a diagnostic; proxy-only and capture-less builds; directory containment for both entry points; `capture.start`'s error codes |
| Handshake | `cmd/roar-prowl/run_test.go` | the build advertises `capture` |
| Engine client | `tests/unit/network-engine-lifecycle.test.ts` | parameters defaulted and validated before sending, results validated, `recovered` parsed, a contract-breaking answer refused |
| Real daemon | `tests/integration/control-channel.test.ts` | over the real pipe: `capture` advertised, a file left by a stopped daemon (written byte by byte in TypeScript, microsecond resolution) listed as recovered with its packets and times, the tunnel and device refusals as `E_CAPTURE`, an outside directory as `E_INVALID_ARGUMENT`, nothing written |

Results: `docs/validation.md` §13. Not yet run: the race detector (it needs
cgo, which this machine lacks; CI runs `go test -race` on all three platforms)
and any privileged run — a capture of real traffic through a real tunnel has
been exercised only through the gVisor bridge.

**What remained of Phase 4 after the first slice** (the consumption half is now
delivered — the read/export/query methods, `captureStore.ts`, settings,
retention, the Capture UI and the agent tools are §4L; the socket tee, device
source, EPB comments/`flows.jsonl`, ETW/eBPF, VPN capture behaviour and the
privileged/e2e runs are still open and are listed in §4L.2):

1. The upstream socket tee (`capture.source_socket`): synthesised IP packets
   for the daemon's own upstream connections, which bypass the tunnel.
2. The device packet source (`captureMode: device`): WinDivert on Windows,
   pf/BPF on macOS, AF_PACKET on Linux, for traffic that bypasses the tunnel
   and loopback; WinDivert's acquisition is decided in `docs/third-party.md`
   and still has to be built.
3. Correlation in the file: EPB comments with flow id, protocol and pid, and
   the `flows.jsonl` sidecar; and `capture.read` / `capture.export` /
   `packets.query`, without which the app cannot read the daemon's
   service-only capture directory.
4. The control plane: `captureStore.ts` and `captures.db`, the
   `liveCapture`/`captureMode`/`captureRetentionMb`/`captureRetentionMinutes`
   settings, retention, ingestion of `capture` events, IPC channels, the
   Capture tab (`CapturePanel`, the virtualised `PacketTable`, packet detail,
   "Follow flow"), process attribution in the UI, and the agent's
   `network_capture`/`network_packets` live actions.
5. UDP, DNS and QUIC parsing for imported captures in `packets.ts` (it reads
   TCP only).
6. The ETW/eBPF event feeds for short-lived-process attribution (deferred
   from Phase 1, §4F), VPN coexistence for capture, and the plan's tests:
   live-capture end to end, short-lived and unresolved attribution on all
   platforms, VPN fail-open.

## 4L. Phase 4 — live capture: the read path, the store, the Capture UI and the agent tools

**Scope of this slice.** The consumption half of live capture. The first slice
(§4K) produced pcapng from the tunnel but nothing could read it: the capture
directory belongs to the service, and the app started interception with
`capture: false`. This slice makes the files usable end to end — the daemon
decodes them and serves bounded windows, the control plane indexes them and
applies the retention settings, the app starts and stops capture through the
setting, the UI shows packets and their flows, and the agent can drive it. It
also extends imported-capture parsing from TCP-only to UDP, DNS and QUIC. The
phase is **60% complete** by the weighted accounting in §4L.3; the remaining
40% is named in §4L.2 and is not claimed.

### 4L.1 What the daemon gained

- **`internal/capture/decode.go`** — one IP packet to its facts: IPv4 and IPv6
  (walking extension and fragment headers), TCP and UDP ports, ICMP, a DNS
  question/answer summary (A, AAAA, CNAME, HTTPS; compression pointers with a
  loop guard), and a QUIC long header's version/DCID/SCID. A QUIC short header
  is deliberately left as UDP because its connection IDs cannot be decoded
  without a known DCID length. Packet times cross the wire in **milliseconds**:
  a nanosecond epoch value (~1.7e18) exceeds the exact integer range of a JSON
  number, and the first lifecycle test caught the schema rejecting it. That is
  fixed at the source, not by loosening the schema.
- **`internal/capture/read.go`** — a whole-block pcapng scanner that hands each
  packet and its `epb_flags` direction to a callback, holding one block at a
  time and stopping at the last whole block of a cut-off file. It reuses the
  writer's resolution and byte-order rules, so a file the daemon wrote is read
  by the daemon's own definitions.
- **`Recorder.Read/Query/Export/Remove`** — a packet window (offset/limit by
  packet index), a filtered query (protocol, transport, address, port,
  direction, time and minimum length, with the number scanned), a raw-byte
  export in 1 MiB chunks, and deletion of a finished file. Every method
  validates the id against the package's own name pattern before joining a path;
  an active capture is readable but not deletable; deletes refuse a capture that
  is still being written.
- **`engine.CaptureReader`** — a separate optional interface, offered only when
  the sink implements it, so a build or fake that can start and list captures is
  not forced to pretend it can read them. `capture.read`, `capture.export`,
  `capture.remove` and `packets.query` appear in the handshake's method table
  accordingly.

### 4L.2 What the control plane and the app gained

- **`src/main/network/captureStore.ts`** — `captures.db` (SQLite, like the flow
  history) is an index of what the daemon reports: upsert on sync, delete a row
  the daemon no longer lists, and retention by total size and age that never
  chooses an active file. A corrupt or foreign database is closed, moved aside,
  and replaced rather than taking the launch down.
- **Settings** — `liveCapture`, `captureMode` (`tun`/`device`), `captureLan`
  (`unicast`/`internet-only`), `captureRotateMb`, `captureRotateMinutes`,
  `captureRetentionMb`, `captureRetentionMinutes`, all defaulted so an older
  config loads. The Settings UI exposes each; `device` is labelled unavailable
  because the daemon refuses it by name.
- **`NetworkService`** — starts capture after transparent interception when
  `liveCapture` is set (separately from `system.start`, so a capture failure
  never takes interception down), ingests `capture` events with one debounced
  list per burst, reports `status.liveCapture`, and serves
  `liveCaptures/startLiveCapture/stopLiveCapture/capturePackets/removeLiveCapture/exportLiveCapture`.
  Retention runs after every list. Export streams chunks to a file rather than
  holding a capture in memory. `capturePackets` correlates each packet to flows
  by client/server ports, address compatibility and time overlap, through a new
  `FlowStore.flowsForPacket`.
- **IPC and preload** — six channels and matching `RoarApi.network` methods,
  with the capture query validated by `networkCaptureQuerySchema`.
- **Capture UI** — a Capture tab: live files with start/stop, export and delete;
  protocol, transport, direction, address and port filters; a paged packet table
  with per-packet DNS/QUIC detail and "follow flow" links into `FlowDetail`.
- **Agent tools** — `network_capture` gains `start_live`, `stop_live`,
  `list_captures`, `read_capture` and `export_capture`; `network_packets` gains
  live `query` and `follow_flow` (bounded to 20,000 scanned packets, and it says
  when it stopped); `network_status` reports the live capture files, packets,
  bytes and drops.
- **`src/main/network/packets.ts`** — imported captures now parse UDP, DNS and
  QUIC metadata alongside TCP, and each connection reports its transport and
  protocol. A short-header QUIC packet remains UDP, for the same reason as the
  daemon's decoder.

### 4L.3 Tests and completion accounting

| Level | Where | What |
|---|---|---|
| Decoder | `internal/capture/decode_test.go` | IPv4 TCP, DNS over UDP and TCP, QUIC long header and version negotiation, a short header left as UDP, IPv6 UDP, a non-first fragment, a non-IP frame |
| Reader | `internal/capture/read_test.go` | a real file written by the package's writer: packet windows and `done`, DNS/QUIC fields, the `epb_flags` direction, filtered queries (protocol/address/port/direction/paging), export byte-identical and past-the-end, delete then delete-again, missing and path-shaped ids |
| Engine | `internal/engine/capture_read_test.go` | the read methods are absent without a reader and present with one; a valid read passes; a path-shaped id and a zero limit are refused |
| Store | `tests/unit/capture-store.test.ts` | newest-first sync, persistence across reopen, a row the daemon stopped listing, size and age retention never choosing an active file, remove, and recovery of an unreadable database |
| Parsing | `tests/unit/network-packets-parsing.test.ts` | DNS question/answer, QUIC long vs short header, a UDP datagram through Ethernet/IP, and a pcap with both a DNS and a QUIC exchange |
| Contract | `tests/unit/network-engine-lifecycle.test.ts` | read/query/export/remove over the fake daemon: defaults applied before sending, results validated, DNS/QUIC parsed, and invalid parameters (zero limit, port 70000, zero length) never leaving the app |
| Real daemon | `tests/integration/control-channel.test.ts` | over the real pipe: a TypeScript-written pcapng read back as two packets with millisecond times, a filtered query and an empty one, chunked export byte-identical to the file, remove, and a read after removal refused as `E_CAPTURE` |

**Phase 4 accounting.** Weights are the author's estimate of each part's share
of the phase, fixed here when the phase was at 60% so the accounting was
measurable rather than asserted.

| Area | Weight | State |
|---|---|---|
| pcapng writer, bounded recorder, tunnel tee, lifecycle, `capture.start/stop/list` (first slice) | 30% | **done** (§4K) |
| Packet decoding, `capture.read/export/remove`, `packets.query`, contract | 10% | **done** |
| `captureStore.ts`, settings, retention, capture events, service start/stop, packet-to-flow correlation, IPC | 12% | **done** |
| Capture UI (list, filters, packet table/detail, follow-flow) | 5% | **done** |
| UDP/DNS/QUIC import parsing | 3% | **done** |
| Upstream socket tee (`capture.source_socket`) | 10% | **done** (§4M.1) |
| Device packet source (WinDivert / pf / AF_PACKET) | 15% | **done** (§4M.2) |
| EPB flow comments and `flows.jsonl` file correlation | 5% | **done** (§4M.3) |
| ETW/eBPF event feeds, VPN-specific capture behaviour, privileged and live-capture end-to-end runs | 10% | **delivered by §4M, the ETW/eBPF feeds excepted** (§4M.4) |
| **Total** | **100%** | **complete (§4M); the ETW/eBPF feeds are the recorded deviation** |

**What this slice did not do.** Every item below is delivered by §4M; the list
is kept for the record of what was outstanding when the slice ended.

1. ~~**The upstream socket tee is not implemented.**~~ **Delivered** (§4M.1).
2. ~~**The device packet source is not implemented.**~~ **Delivered** (§4M.2).
3. ~~**Correlation is in the control plane, not in the file.**~~ **Delivered in
   the file** (§4M.3): EPB comments carry the flow id, protocol, direction,
   process and origin; the `flows.jsonl` sidecar records the flows themselves.
   The control-plane join by 5-tuple and time remains, for the flows a packet's
   tuple matches but whose comment the daemon could not write (an exchange the
   protocol stack reports).
4. ~~**Packet detail is metadata, not bytes.**~~ **Delivered** (§4M.3): queries
   return bounded raw bytes, TCP flags, and the join; the Capture tab renders a
   hex/ASCII view.
5. ~~**The packet table is paged, not virtualised.**~~ **Delivered** (§4M.3):
   the loaded pages are the ring, and the table renders only the rows the
   viewport can see.
6. **Native per-packet process attribution.** Delivered where the daemon knows
   it: a packet's comment carries the pid of the flow behind its tuple when
   attribution has landed (§4M.3). The ETW/eBPF event feeds that sharpen
   short-lived attribution are the one remaining deviation (§4M.4).
7. ~~**VPN-specific capture behaviour is not added.**~~ **Delivered** (§4M.5).
8. ~~**Nothing privileged or end-to-end was captured.**~~ **Delivered** (§4M.3,
   `validation.md` §15): real internet and loopback traffic through a real
   tunnel recorded, read back, and the device source exercised on Windows.
9. ~~**Flow history filters were not extended.**~~ **Delivered** (§4M.3):
   `network_flows` filters by protocol, transport, source and pid. A
   `capture_id` filter on flow history has no producer — a flow's capture
   membership lives in the capture's own `flows.jsonl`, which is the plan's
   file-level mechanism.

---

## 4M. Phase 4 — live capture: the upstream leg, the device, and the file's own record

**Scope of this slice.** Everything Phase 4 had left after §4K and §4L: the
upstream socket tee, the device packet source, the file-level flow record,
per-packet raw evidence, the flow-history filters, VPN capture behaviour and
its tests, and the privileged live-capture end-to-end run. Phase 4 is complete
with one recorded deviation (§4M.4).

### 4M.1 The upstream socket tee (`capture.source_socket`)

The daemon's own connections to origins bypass the tunnel, so the tunnel tap
never sees them. `internal/backend/sockettee.go` wraps the upstream dialer: a
dialed connection is observed at its own endpoints, and every byte its sockets
carry becomes the IP packet the machine actually put on the wire — the
three-way handshake on first use, an outbound segment for every write (padded
to MTU-sized segments with advancing sequence numbers), an inbound one for
every read, the FIN on half-close and on close, the reset on a write error, and
one datagram each way for UDP. The transport checksums are computed with the
pseudo-header, the IPv4 header checksum with it, and the IPv6 packet without a
header checksum, as the wire requires. Each synthesised packet's comment names
its origin `upstream` and carries the daemon socket's own local port — the
port the flow-finished event publishes for exactly this join. The dialer is
wrapped at start, on reinstall, and in proxy-only mode; a connection whose
local address is not an IP one is passed through unwrapped rather than
invented, and a connection without a half-close is closed whole, the same way
the relay treats it.

The first cross-check caught a real defect the two-stack tests could not: the
synthesised IPv4 packets carried their total length in the Identification
field (bytes 4–5, not 2–3), so a reader saw a zero-length packet where the
segment was. The tap test's parser now also refuses a zero total length, and
the tee's packets are checksum-verified in both the unit and the data-plane
tests.

### 4M.2 The device packet source (`captureMode: 'device'`)

`internal/capture/device.go` and its three platform files read the packets that
bypass the tunnel — the physical interface, VPN adapters, and loopback — so a
capture works without interception and still sees what interception cannot:

- **Windows — WinDivert.** The NETWORK layer opened in sniff and read-only
  mode: every packet copied, nothing diverted, nothing reinjected. The DLL is
  the pinned vendor binary staged beside the daemon (§8 item 2), loaded at run
  time; a missing DLL, a driver the machine's signature enforcement rejects,
  or a missing privilege is a typed refusal that names the platform's own
  cause — never a silent absence of packets.
- **macOS — BPF.** One device per direction per eligible interface (up, and
  broadcast, loopback or point-to-point — the point-to-point case is a VPN's
  utun), immediate mode with a bounded read timeout, the datalink type read
  from the device rather than assumed. The ioctls are spelled from xnu's
  `bpf.h` because the cross-build policy keeps C headers out.
- **Linux — AF_PACKET.** One SOCK_RAW socket bound to every interface at once
  (ifindex zero), so a VPN adapter arriving or leaving never changes what the
  capture sees; the socket's per-packet type gives the direction. It needs
  `CAP_NET_RAW`, which the production service holds.

Every source normalises its frames to raw IP packets before delivery —
Ethernet (with VLAN tags), BSD loopback's address-family header, or the raw
form — and a frame that carries no IP packet is skipped: the capture exists for
network visibility, not link-layer archaeology. The capture file's interface
description names the mechanism (`device:WinDivert`, `device:BPF`,
`device:AF_PACKET`), the handshake advertises the `device` capability only when
the build carries a source, and a source that refuses after the capture's first
file opened takes the file with it: a capture the caller never saw must not
appear in the list. The source is opened detached from the request that
started it — the capture's own stop closes it — because the first privileged
run found the source dying the moment `capture.start` returned.

### 4M.3 The file's own record, and the read path

- **EPB comments.** Every packet block carries an `opt_comment` with the JSON
  the daemon knew at capture time: `flowId`, `protocol`, `direction`, `pid`,
  `source` (`tunnel`/`upstream`/`device`) and the upstream packet's
  `localPort`. The join is made on the tap path — a light read of the packet's
  own headers into the flow table's key — and only flows the control plane
  really saw are named: a connection the protocol stack reports as its
  exchanges has a handle for bounding the relay but no announced flow, so its
  packets are captured without a comment's join rather than with a dangling
  one. Its process is still named (a quiet attribution), and the exchange
  itself is joined by tuple and time in the control plane, where that join was
  already tested.
- **`flows.jsonl`.** One sidecar per file, written by the same writer goroutine
  through the same bounded queue: a `started` line from each flow-started
  event, an `updated` line from each attribution, a `finished` line from each
  finish — bounded at 50,000 lines, counted beyond. A read merges the lines
  into one record per flow; `capture.remove` takes the sidecar; a capture
  whose flow records were dropped still holds every packet.
- **Raw evidence.** `capture.read` and `packets.query` take `raw` and return
  each packet's first bytes, base64, bounded at 4,096; a query can filter on
  `flowId`. TCP flags are decoded into named flags in analyst order.
- **The app.** The Capture tab's packet table is a window over the loaded
  pages — only the visible rows render, so a capture of any size scrolls like
  a table — and the packet detail shows the hex/ASCII view, the flags, the
  origin (the daemon's own upstream leg and device packets are labelled), and
  the process. The agent's `network_capture` gains `flow_id` filtering, its
  packet lines name flags and pid, and `network_flows` filters by protocol,
  transport, source and pid — the columns FlowStore schema 4 already carried.
  Device capture is startable while interception is off: the daemon needs no
  tunnel to read the machine's devices.

### 4M.4 The recorded deviation — closed for Windows in Phase 7

**Update (Phase 7, §4P.3):** the Windows ETW feed is implemented and proven
against the kernel; the eBPF feed remains, as the plan's *optional* Linux
enhancement. The text below is the Phase 4 record.

The plan's ETW (Windows) and eBPF (Linux) event feeds — the answer to
processes that die before their socket leaves the table — are not implemented.
The plan's Phase 4 scope line does not name them; §6 item 7 deferred them here
from Phase 1, and the snapshot mechanism, the bounded lookup, the retry and
the quiet per-flow attribution are all in place, which is what the plan's
"short-lived/unresolved attribution on all platforms" is tested by (the
privileged suites assert a short-lived flow is resolved or explicitly
unresolved on every platform, and the capture's comments carry the pid once
the flow's attribution landed). The wire contract's `etw` and `ebpf` source
values remain reserved for them.

### 4M.5 VPN coexistence for capture, and its tests

- A vetoed start — the network watcher's full-tunnel VPN refusal — never
  reaches the capture, and the engine stays idle with the veto's diagnostic
  (an engine test pins it).
- Every teardown path already stopped the capture before the tunnel (§4K);
  the watchdog's fail-open is now pinned by an engine test: the stop ordering
  is `capture.stop,backend.stop`, so the last file closes with everything the
  tunnel carried.
- The device source is the capture-side VPN answer: it reads every interface
  at once (WinDivert's filter and AF_PACKET's ifindex zero) or every eligible
  interface (BPF, including point-to-point adapters), so a VPN arriving or
  leaving changes what it sees, not whether it sees.

### 4M.6 Tests

| Level | Where | What |
|---|---|---|
| Comments and joins | `internal/capture/meta_test.go` | comment round trip, refusals of foreign comments, the link-layer normaliser (raw, Ethernet, VLAN, BSD loopback), `ReadEndpoints` against the decoder, TCP flag naming |
| Recorder | `internal/capture/recorder_meta_test.go` | comments written into the file and read back with flowId/pid/flags/raw; the flow-id query filter; the `flows.jsonl` lifecycle (started/updated/finished, merge, remove); a device capture from an injected source, including the refusal that leaves nothing behind; the flow-line bound |
| Device source | `internal/capture/device_{windows,linux,darwin}_test.go` | Windows: the real WinDivert path, refusing by name where the driver cannot load; Linux: real loopback capture as root; macOS: real BPF as root, skipped honestly elsewhere |
| Upstream tee | `internal/backend/sockettee_test.go` | a relay through the two-stack bridge with a live capture: the tunnel's copy and the upstream leg both in the file, checksums verified, the comment's local port matching the finish event's; segment sizing and sequence monotonicity; datagrams both ways |
| Engine | `internal/engine/capture_lifecycle_test.go` | the fail-open teardown's `capture.stop,backend.stop` ordering; the vetoed VPN start starting no capture; `capture.start` passing the device mode through |
| Control plane | `tests/unit/network-engine-lifecycle.test.ts` | the read's `raw` default, flows merging, the packet join fields on the wire, the flow-id and raw query parameters, a contract-breaking flow record refused |
| Store | `tests/unit/network-store.test.ts` | the flow list filtered by protocol, transport, source and pid, an impossible pid matching nothing |
| Privileged, end to end | `tests/integration/live-capture.test.ts` (`npm run test:live-capture`, the `dataplane` CI job) | the tunnel → file → packet path under real privilege with real internet traffic: HTTP served as an exchange, TLS relayed blind with its flow id in the packets and its process in the file, DNS over UDP decoded with raw bytes, the upstream leg joined by the finish event's local port, the file's flow record carrying this process's pid; then the device capture — the real WinDivert path on Windows — capturing the loopback datagrams only a device source can see. On a platform whose source refuses, the refusal is typed and names the mechanism |

Results: `docs/validation.md` §15.

---

## 4N. Phase 5 — security enforcement in the engine

Phase 0 closed the `network_send` defect in the TypeScript service. Phase 5
moves the enforcement into the component that actually puts a send on the
wire: when a daemon serves, the daemon decides and executes every send, and
the service never executes one itself.

### 4N.1 The contract (protocol 4)

`wire.ProtocolVersion` and `PROWL_PROTOCOL_VERSION` are 4, and the handshake
reports the `send` capability. An older peer would leave a send unchecked by the
engine, so a mismatch is the existing `E_PROTOCOL` refusal and auto mode's
fallback. Four methods (`internal/engine/methods.go`, validated in
`internal/ipc/send.go` field for field against `prowlSendPlanParamsSchema` and
its siblings in `src/shared/prowl.ts`):

- `send.plan` takes the request the service assembled (the replayed flow's
  headers and body plus the caller's own), the caller's credential choice, the
  baseline origin, the person's send policy and the loopback ports the service
  listens on. It applies the request rules, recognises a rewrite itself (cause
  `rule`), runs the policy decision, resolves the host once and classifies every
  address, and holds the result as a plan with a SHA-256 hash of everything that
  will leave (`security.Hash`: method, URL, headers, body digest, pinned
  addresses, origins, policy, class, reason). A rule's mock answers locally; an
  abort ends the send. Nothing is contacted but the resolver.
- `send.authorize` turns a person's approval into a one-time token
  (`security.Authority`: 24 random bytes, bound to the plan id and hash, valid
  once, for 60 s, compared in constant time). It mints only for a plan the
  daemon holds, named with its own hash, that needs approval.
- `send.execute` names a plan and a token, and nothing about the request: the
  service cannot change what is sent after the plan exists. The plan is
  consumed whatever happens. A plan that needs approval runs only with its
  token; a token is spent whether or not it matched. The host is looked up
  again immediately before the connection opens — the connection still goes
  only to the plan's pinned addresses, but if the destination as a whole became
  more sensitive than the one decided (DNS rebinding while the person was
  answering) and the person's own switches do not cover the new class, the send
  is refused `E_SEND_BLOCKED`. The request is written by hand as HTTP/1.1, the
  same bytes the service's executor writes: headers in order, hop-by-hop fields
  and `Expect` removed, the framing set for the body, a missing `Host` filled
  in, URL userinfo as Basic credentials only when no `Authorization` was given,
  repeated `Cookie` fields joined, `Connection: close`. The response's headers
  are kept in wire order; the body is read to the body limit and held in the
  body store for `flows.body`; the response rules run on the hop that answers
  last. The daemon never follows a redirect itself.
- `send.upload` carries a request body larger than 1 MiB in ordered 256 KiB
  chunks, so a replay of a body up to the 16 MiB limit fits the 8 MiB frame.

The daemon dials through `Backend.SendDial`: the data plane's own upstream
dialer while interception runs — bound to the bypass interface, so a send never
re-enters the tunnel, and tapped by a live capture like any upstream leg — and a
direct dialer while it is off. `Backend.OwnPorts` adds the daemon's proxy
listener to the ports no send may reach.

New refusals: `E_SEND_POLICY_REQUIRED`, `E_SEND_APPROVAL_REQUIRED`,
`E_APPROVAL_INVALID`, `E_SEND_BLOCKED`, `E_SEND_DNS`, `E_SEND_UPSTREAM`.

### 4N.2 `internal/security`

A faithful port of `src/main/network/sendPolicy.ts`: destination classes
(IPv4, IPv6, IPv4-mapped and -compatible, NAT64, the cloud metadata
addresses), credential-header detection (the named set and the pattern),
credential sources, the allowlist (exact, `.suffix`, `*.suffix`; IP literals
exactly; never link-local or metadata), the policy decision (a missing choice
refused, never filled in; a rule rewrite or a redirect hop decided by the
person; omit and replace applied only because the agent chose them), and the
DNS pin. The two implementations are held to one corpus,
`tests/fixtures/send-policy.json` (64 addresses, 31 header names, 17 allowlist
cases), read by `internal/security/conformance_test.go` and
`tests/unit/network-send-conformance.test.ts`.

### 4N.3 The control plane

`NetworkService.send` (`src/main/network/service.ts`) chooses its executor
before anything is recorded: the daemon whenever interception is active
through it, the service only when no daemon serves. A daemon that serves but
cannot take the send — disconnected, or a build without `send` — refuses it;
this process never executes it instead. With the daemon, the first hop is one
`send.plan` (rules, policy and destination together), an approval binds the
person's decision with the controller's own checks (`SendApprovalController.bind`:
the destination, the policy and the credential headers they saw) before the
daemon mints the token, and each hop runs with `send.execute`. Redirect hops are
planned one at a time through the same dispatcher (`planHop`): a same-origin
hop keeps the pinned addresses, a cross-origin hop asks the person once and
runs on the addresses they saw. The security record says which component
enforced the send (`executor: 'daemon' | 'service'`), and the flow's Security
section, the HAR and the agent's report show it.

### 4N.4 The agent

The `network_send` description states the engine's enforcement; the refusal
guidance gained `E_APPROVAL_INVALID`, `E_SEND_DNS` and a moved destination; the
report shows who enforced the send. The system prompt's Network section was
rewritten to the architecture as it now is — transparent interception through
the daemon or the loopback proxy, HTTP/3 and DNS included, metadata-only and
passthrough flows named honestly — and to the send boundary (it still said
QUIC/HTTP-3 "will not appear", which stopped being true with Phase 3).

### 4N.5 Tests

| Level | Where | What |
|---|---|---|
| Go unit | `internal/security` | the shared corpus; every policy branch (same/cross origin, preserve/omit/replace, explicit and URL credentials, every class with its switch and the allowlist, rule and redirect causes, supplied addresses, literals, typed DNS failures); hash coverage; tokens: once, spent on mismatch, expiry, revocation, bound, unguessable |
| Go unit | `internal/send` | against real loopback servers: the exact wire bytes of a replay; a plan that needs approval leaves only with its own token, once; tokens never cross plans; unsafe destinations and metadata; rebinding refused before any dial; a rule rewrite is the `rule-rewrite` question; a rule's credential is recorded as the rule's; mocks and aborts contact nothing; Roar's ports; typed refusals; ordered uploads of a 3 MiB body; the bounded, held response body with interim 1xx skipped; redirects returned, never followed; userinfo as Basic; TLS verified against the roots; HEAD; plan expiry; a rule's body rewrite; the Host fill; supplied addresses never follow a rule to another host |
| Go unit | `internal/engine` | the send methods exist only with a sender, and validate before it |
| TS unit | `network-send-conformance`, `network-send-approval`, `network-engine-lifecycle`, `network-agent-send` | the corpus; `bind`; inline and chunked bodies, authorize/execute, contract refusals; the agent's report and guidance |
| Integration | `send-security-matrix.ts` | the 65 shared cases defined once and run against the service (`network-send-security.test.ts`) and against the real daemon (`network-send-security-daemon.test.ts`, capture through the daemon's listener), plus the daemon's own record and its refusal when the daemon is gone |
| Privileged | `send-transparent.test.ts` | a public HTTPS send while the daemon intercepts the device: verified against the real origin, no transparent flow for its own socket; the boundary holds under interception |
| Packaged | `tests/e2e/exfiltration.mjs` (`npm run test:exfiltration`) | inside the packaged app, an injected agent with nobody at the screen tries every route — bare and justified cross-origin replay, a pasted token, URL userinfo, a credentialed redirect, its own rewrite rule, a person's rule, Roar's port, metadata, a local service — all refused; a positive control proves the attacker reachable; every send decided by the daemon; the attacker never sees a secret |

CI: the matrix against the daemon runs in `npm run test:integration` on all
three platforms; `send-transparent.test.ts` joins the privileged `dataplane`
job; the exfiltration attempt runs in the `dataplane` job against the built app
and in the release job against each platform's packaged app.

### 4N.6 Two earlier defects the privileged run exposed

Running the whole privileged suite on this machine — which, unlike the CI
runners, has IPv6 connectivity and heavy background traffic — found two
defects from earlier phases. Both reproduce on the unmodified Phase 4 tree, and
both are fixed at the root (`validation.md` §16):

- **IPv6 attribution on Windows** (`internal/procattr/source_windows.go`). The
  `MIB_TCP6ROW_OWNER_PID` and `MIB_UDP6ROW_OWNER_PID` mirrors lacked the scope
  id that follows each address, so every IPv6 row was misread and every IPv6
  flow went unattributed. The rows now match the headers, their sizes are
  pinned, and live IPv6 attribution tests exist for all three platforms.
- **Device captures held the tunnel's packets** (`internal/capture/recorder.go`).
  The tunnel tap and the upstream tee wrote into a device capture as well,
  duplicating traffic the device already saw under the file's single device
  interface. A device capture now records its device source only.
- **The Linux device-source test failed every unprivileged CI job.**
  `TestTheLinuxDeviceSourceCapturesLoopback` opens an AF_PACKET socket, which
  needs `CAP_NET_RAW`, but skipped only under `-short`; the `prowl` workflow's
  unprivileged Linux jobs (amd64 with the race detector, and arm64) failed on
  it at the recorded Phase 4 commit. It now runs only with
  `ROAR_E2E_ALLOW_PRIVILEGED`, like the other kernel tests, and the workflow's
  root job runs it and fails unless it passes.

---

## 4O. Phase 6 — packaging, signing, CI, updater

The helper is now installed per machine by every installer, kept in step with
the app, and placed, upgraded and removed with its service. Commits `6ea553f`
(daemon), `e7226ca` (installers and the control plane) and `b9bb1c7` (CI).

### 4O.1 Installers

| Platform | Artifact | What installs the helper | Where it runs from |
|---|---|---|---|
| Windows | `Roar-Setup-<v>.exe`, per-machine NSIS (`perMachine: true`) | `build/installer.nsh`: `customInit` stops a running service, `customInstall` runs `roar-prowl install --peer-account S-1-5-4 --policy-file …`, `customUnInstall` runs `roar-prowl uninstall` except on an update | `C:\Program Files\Roar\resources\prowl\roar-prowl.exe` (administrators only), service `RoarProwl`, LocalSystem, automatic, restart-on-failure |
| macOS | `Roar-<v>.pkg` (plus dmg and zip) | `build/pkg-scripts/postinstall`: `install --copy-to /Library/PrivilegedHelperTools/app.roar.prowl`, admitting `SUDO_UID` or the console user | `/Library/PrivilegedHelperTools/app.roar.prowl`, root:wheel 0755, LaunchDaemon `app.roar.prowl` |
| Linux | `roar_<v>_amd64.deb`, `roar-<v>.x86_64.rpm`, `Roar-<v>.AppImage` | `build/linux/after-install.sh` / `after-remove.sh` (electron-builder's template body kept verbatim): install on every configure/upgrade, remove only on `remove`/`purge`/rpm `0`; the AppImage through the app's Setup (pkexec) | `/usr/lib/roar/roar-prowl`, root:root 0755, systemd `roar-prowl.service` |

Decisions recorded here because the plan left them open or said otherwise:

- **The app itself stays `asInvoker`.** The plan wrote
  `requestedExecutionLevel: requireAdministrator`; in electron-builder that
  sets the *app's* manifest, which would run all of Roar elevated and undo the
  privilege split the helper exists for. `perMachine: true` is what makes the
  installer elevate.
- **The helper runs from `resources\prowl`**, not `$INSTDIR\prowl`: that is
  where electron-builder places extra resources, and it is equally
  administrator-only.
- **Who is admitted.** Windows: INTERACTIVE (S-1-5-4) — every account signed in
  at the machine, which is who a per-machine install serves — plus SYSTEM and
  Administrators. macOS and Linux: the installing account by uid, and the
  `roar-prowl` group. A reinstall widens and never narrows this
  (`install.json`, §4O.2).
- **A per-user install is migrated, not duplicated.** electron-builder's
  per-machine installer runs an existing per-user install's uninstaller
  (`uninstallOldVersion HKEY_CURRENT_USER`); the person's data in AppData is
  untouched.
- **Artifact names carry no spaces** (`Roar-Setup-<v>.exe`): GitHub rewrites
  spaces in asset names, so the old name could never match the update feed's
  `latest.yml`.

### 4O.2 The helper's install contract (`cmd/roar-prowl`)

- `install.json` in the state directory records version, binary, peers,
  signature policy and prior versions. A reinstall merges peers from it, keeps
  the token, and reports `Upgraded from A to B`.
- `--policy-file install-policy.json`: the peer-signature policy written at
  packaging time by `scripts/stage-prowl.mjs` from
  `ROAR_PEER_SIGNER_THUMBPRINT` / `ROAR_PEER_SIGNER_TEAM_ID`; strict JSON, and
  a policy that requires a signature must name an identity.
- `--copy-to`: a root-owned copy written beside the target and renamed over
  it, so a running service keeps its inode.
- `uninstall --for-upgrade` stops the service and keeps everything;
  `uninstall` removes the service, token, record, socket and the system trust
  Roar placed; `--remove-binary` deletes the helper copy only at the
  platform's helper location; `--purge` adds captures.
- `trust install|uninstall|list` (`internal/trust`): Roar's authority in
  LocalMachine Root (crypt32), the System keychain with admin trust settings,
  or the Linux system bundle (Debian, Fedora, openSUSE and Arch layouts). Only a
  self-signed CA named `Roar Network CA` is accepted; every placement is
  recorded and removal acts on the record, never on names. It is an elevated
  command rather than a control-channel method, because the channel admits
  standard accounts and a machine-wide root is an administrator's decision.
- `--result-file` before any command copies its output and exit code to a
  file, for an elevated run whose stdout the app cannot read.
- Linux: per-uid POSIX ACLs on the token and socket, so an account admitted by
  the installer reaches the helper without signing in again (verified with a
  session started before the install, §4O.6); the unit grants `CAP_NET_ADMIN
  CAP_NET_RAW CAP_CHOWN CAP_SYS_PTRACE CAP_DAC_READ_SEARCH`, exactly what the
  daemon now exercises (AF_PACKET capture; attribution across accounts).

Defects fixed on the way, each with a test:

1. Linux peer admission checked only SO_PEERCRED's primary gid, so the install
   group admitted nobody (`TestPermitsUnionsKernelAndDatabaseGroups`).
2. macOS install called `groupadd`, which macOS does not have, and `chmod`ed a
   log file that did not yet exist — every fresh macOS install failed.
3. Windows: `UpdateConfig` sent a zero service type, which ChangeServiceConfig
   refuses, so every install over an existing service — every upgrade — failed
   (`TestServiceConfigStatesItsType`).
4. Windows: an update over a running service never restarted it, so the
   previous binary kept serving.

Defects 3 and 4 were found by the packaged-install test's upgrade step.

### 4O.3 Version policy and the app's Setup

- `src/main/network/engine/helper.ts`: transparent interception runs only with
  the helper of the app's own version (`expectedHelperVersion`, set in a
  packaged build). Older, newer or unversioned is refused with the remedy; an
  explicit transparent choice fails, auto mode falls back visibly to the
  helper's proxy listener, which needs only the negotiated protocol.
- Setup (`network.setupHelper`) installs or updates the bundled helper through
  the platform's elevation prompt — UAC via `Start-Process -Verb RunAs` with
  the file and command line base64-embedded, `osascript … with administrator
  privileges` with every argument `quoted form of`, or `pkexec` (from a private
  copy for an AppImage, whose FUSE mount root cannot read) — then reconnects
  and restarts capture that was running. Machine-wide trust
  (`network.setSystemTrust`) runs `roar-prowl trust` the same way.
- `NetworkStatus.helper` reports bundled, installed, connected, version,
  expected, compatibility, remedy and machine-wide trust; the Setup tab shows
  it with Install/Update and Trust-for-all-accounts actions.

### 4O.4 Updates

`src/main/updater.ts` runs electron-updater against the GitHub releases feed
(`build.publish`), in packaged builds only and never with
`ROAR_DISABLE_UPDATES=1`. Updates download automatically and install on quit
or on request (About → Updates). The helper follows the app: the Windows
installer and the Linux packages update the service in place; on macOS and
for an AppImage the version check reports the older helper and Setup updates
it.

### 4O.5 Signing and CI

`.github/workflows/packaging.yml` signs every run — with the release
identities when configured, otherwise with a throwaway identity generated on
the runner — then `scripts/verify-artifacts.mjs --require-signed` and the
install suite. It replaces app.yml's dispatch-only release job, whose
signature check was informational. `docs/release-secrets.md` lists the
inputs, including the macOS installer certificate the pkg needs.

### 4O.6 Tests

| Level | What | Where it ran |
|---|---|---|
| Go | trust store (fake and real), install record and policy, ACL encoding and filesystem grant, binary copy and guarded removal, `--result-file`, the unit's exact capabilities, peer admission, service type | Windows (all, LocalMachine Root as administrator); WSL Ubuntu 24.04 as root (Linux suites, the real system CA bundle) |
| systemd | real install, reinstall, `--for-upgrade`, uninstall; a session started before the install reaches the daemon through the ACL; `CapEff` = exactly the five capabilities | WSL Ubuntu 24.04 with systemd |
| TS unit | version order and policy, install/trust arguments, Windows argv quoting round-tripped through the real parser, the PowerShell script decoded by real PowerShell, elevation outcomes, the updater's state machine | Windows, 1222/1222 |
| Integration | `helper-version.test.ts`: the service against real helpers at the app's, an older and a newer version | Windows |
| Packaged install | `tests/install/install.mjs` | see `validation.md` §17 |


## 4P. Phase 7 — migration, cleanup and final verification

### 4P.1 One data plane

The TypeScript proxy (`proxy.ts`), its upstream client (`upstream.ts`), its
WebSocket and message taps (`websocket.ts`, `messages.ts`), the TypeScript send
executor (`evaluateSend`, local token minting and verification) and the
proxy-only process resolver are removed from the app. Every capture, rule,
breakpoint and `network_send` runs in `roar-prowl`:

- **The per-account engine** (`src/main/network/engine/local.ts`) is the same
  binary started by the app under the signed-in account whenever the helper is
  not installed or cannot serve: a fresh token and endpoint per launch, a peer
  policy admitting only this account, proxy mode only, stopped with capture,
  and `--lifeline-stdin` (new in `cmd/roar-prowl`) so it stops when the app
  exits, even by crashing.
- `NetworkService` keeps one `EngineConnection` per engine (`helper`,
  `account`) and sends every data-plane call to the one serving; events from an
  engine that is not serving never touch the history. Auto mode runs the
  helper's tunnel, then the helper's proxy, then the per-account engine; an
  explicit transparent choice still fails rather than degrade; a lost engine
  hands capture to the per-account engine once per run, never in a loop.
- `ruleEngine.ts` moved to `tests/reference/ruleEngine.ts`: it is the
  conformance reference that writes `internal/rules/testdata/conformance.json`,
  and is no longer part of the app. `ruleOriginSecurity` moved to
  `sendPolicy.ts`, which now holds only what the control plane needs around the
  engine's decision.

### 4P.2 Data model and migrations

FlowStore schema 5 adds `capture_id` (with an index) and `process_signer`; an
older history is copied whole (`VACUUM INTO flows.db.schema-<n>-backup-<time>`)
before it is migrated, and a newer one is still kept aside untouched. The
daemon stamps each `flow-started` with the capture file being written; process
attribution records the publisher of the executable (Authenticode subject,
including catalog-signed system binaries, on Windows; the codesign authority on
macOS; Linux executables carry no signature). Settings written by the first
network release and by builds before it load through the real config store with
every later field defaulted (`network-settings-migration.test.ts`).

### 4P.3 Exclusions closed

- **ETW attribution (Windows).** A real-time session on
  Microsoft-Windows-Kernel-Network, filtered in the kernel to TCP
  connect/accept and UDP send/receive, keeps each report by local endpoint; a
  lookup that misses the snapshot consults it, and a flow still unresolved after
  its retry gets the corrected attribution (`etw`) once the feed's batch lands.
  Pure Go over `x/sys/windows` — the available library is GPL-3.0 and was
  rejected. Proven against the kernel and by the chaos case (§4P.4).
- **WebSockets over HTTP/2 (RFC 8441).** Refused with 501 before; now carried
  through the same path as HTTP/3's RFC 9220. Go's HTTP/2 server enables
  extended CONNECT only when the process starts with `GODEBUG=http2xconnect=1`,
  so every launcher sets it: the systemd unit, the launchd plist, the Windows
  service's Environment value, the per-account engine and the harness.
- **Coverage gaps the audit found:** the capture-mode setting had no control in
  Settings; `network_status` did not report the engine or the helper; the IPC
  flow query dropped protocol, transport, source and pid filters; a WinDivert
  device capture discarded its unread tail on close.

### 4P.4 Verification

`validation.md` §18 records every command and result. In short, on this
Windows machine as administrator: typecheck; unit 1163/1163; integration 102
plus the privileged data-plane, live-capture, transparent-Chromium and
send-under-interception suites; `test:network` 26/26, `test:exfiltration`
15/15, `test:http3` 7/7; go vet on windows, linux and darwin and `go test
./...`; the cmd, httpstack and procattr suites on Linux under WSL. The
control-channel loss, network change (`npm run test:netmon`), sleep/wake and VPN
decisions are the Go suites over recorded tables plus the privileged real
route deletion; the short-lived attribution chaos case starts thirty processes
that connect and exit at once, and all thirty are attributed to the process
that opened each socket.

### 4P.5 What remains, and why it is not done here

- **macOS attribution through libproc, and macOS power notifications.** The
  macOS sources use lsof and the routing socket with wall-clock sleep detection
  (§4E, §4F), because cgo is outside the cross-build policy. Both work and are
  tested on macOS runners; replacing them needs a macOS machine or CI to verify,
  and CI has not run since 2026-11-29 (account billing). Code that cannot be run
  is not added to a privileged daemon.
- **eBPF attribution on Linux** — the plan's optional enhancement. The /proc
  snapshot with its on-miss refresh attributes the privileged suite's
  short-lived flows on Linux runners.
- **CI evidence for macOS and the NSIS install** — `packaging.yml` and the
  `dataplane` jobs await the account's billing (§4O).

---

## 6. Remaining work

Ordered so each item is independently testable and the security posture never
regresses.

1. ~~**`cmd/roar-prowl`**~~ — **done** (§4A.1).
2. ~~**`internal/tun`**~~ — **done** (§4A.2). The Wintun acquisition and
   licensing question was decided before this item (§8 item 1,
   `docs/third-party.md` §1); `npm run prowl:deps` stages the DLL next to the
   daemon, and the Windows test asserts the fail-closed path when it is absent.
3. ~~**`internal/netstack`**~~ — **done** (§4B). gVisor stack with
   promiscuous mode and spoofing, TCP and UDP forwarders with
   original-destination extraction from the forwarders' connection identifiers,
   the tunnel's addresses assigned by the stack, and the device's reply
   direction owned by its link endpoint. The gVisor pin moved from a `master`
   snapshot to the `go` branch, which is gVisor's Go-module layout — the
   master tree fails to load on Go 1.27 for every module consumer (§2).
4. ~~**`internal/flow`**~~ — **done** (§4C). Lifecycle, correlation,
   backpressure, bounded queues and drop counters, and upstream sockets bound
   to the pre-existing default-route interface.
5. ~~**The `Backend` implementation**~~ — **done** (§4D). Wires the tunnel, the
   route set, the protocol stack and the flow layer into `engine.Backend`,
   with dial-before-handshake TCP semantics, the 5 s/64 KiB peek,
   server-first passthrough, flow events on the wire contract, and fail-open
   teardown.
6. ~~**`internal/netmon`**~~ — **done** (§4E). Netlink/`NotifyIpInterfaceChange`
   /routing-socket watchers, the 500 ms debounce, route reinstall, upstream
   rebind, sleep/wake handling, VPN detection with the engine's `E_VPN_DETECTED`
   start veto, and fail-open on default-route loss. The macOS watcher consumes
   the kernel's routing socket rather than SystemConfiguration — cgo is the one
   thing the cross-build policy cannot carry, and §4E records the deviation.
7. ~~**`internal/procattr`**~~ — **done** (§4F). Bounded 250 ms lookups over
   500 ms snapshots with the 2 s per-tuple cache, the IP Helper owner tables
   on Windows, `/proc` plus the fd scan on Linux, lsof on macOS, the
   `flow-updated` events the backend publishes, and `processes.list` served
   from the live snapshot. macOS libproc and the ETW/eBPF event feeds are the
   two recorded deviations: libproc needs cgo the cross-build policy cannot
   carry (§4F), and the event feeds are the short-lived-process enhancement
   that belongs with Phase 4's live capture — the snapshot mechanism, the
   bounds and the retry are all in place, which is what Phase 1's tests
   cover.
8. ~~**TypeScript engine client**~~ — **done** (§4G). `src/main/network/engine/`
   connects `NetworkService` to the daemon: framing and validated JSON-RPC
   (`rpc.ts`), sequenced events with replay and gap reporting (`events.ts`),
   handshake, heartbeat and reconnect (`client.ts`), platform endpoint and
   token resolution with start/stop/doctor and protocol negotiation
   (`lifecycle.ts`), the transparent/proxy mode switch behind the new
   `engineMode` setting, and the auto-mode fail-open fallback with a visible
   diagnostic. Ingesting the daemon's flow events into the flow history is
   FlowStore v2 work and stays with Phase 2.
9. ~~**Phase 2**~~ — **implemented** (§4I). The privileged levels (the data
   plane with the stack in it, real Chrome through transparent mode) run in the
   `dataplane` CI job; their first results belong in `validation.md`. Removing
   `proxy.ts` / `upstream.ts` / `ruleEngine.ts` from the runtime path is the
   plan's Phase 7 item: the legacy proxy remains only as the fallback when no
   daemon can serve, and `network_send` still uses the TypeScript engine until
   Phase 5 moves sends into the daemon.
10. ~~**Phase 3**~~ — **implemented** (§4J). Originally: QUIC/HTTP-3 both directions, `internal/quic`, `internal/dns`,
    UDP relay, raw TCP passthrough, pinning/ECH/mTLS diagnostics, managed Chrome
    SPKI, unmanaged-Chrome metadata-only.
11. ~~**Phase 4 — 60% complete**~~ — **complete** (§4K, §4L, §4M). Done: the
    pcapng writer, the tunnel tee, the recorder behind `capture.start/stop/list`
    with rotation, sidecars and crash recovery; packet decoding;
    `capture.read/export/remove` and `packets.query`; `captureStore.ts`
    (`captures.db`), the capture settings and retention; live-capture
    start/stop from the service; packet-to-flow correlation; the Capture UI;
    the agent capture and packet tools; UDP/DNS/QUIC import parsing; the
    upstream socket tee; the device packet source (WinDivert / BPF /
    AF_PACKET); EPB flow/process comments and the `flows.jsonl` sidecar;
    per-packet raw bytes and flags; the flow-history filters; VPN capture
    behaviour and its fail-open tests; and the privileged live-capture
    end-to-end (`npm run test:live-capture`, the `dataplane` CI job), run on
    Windows with the device path proven. The ETW/eBPF attribution feeds are
    the recorded deviation (§4M.4).
12. ~~**Phase 5**~~ — **complete** (§4N). `internal/security`, approval-token
    verification in the engine (`send.authorize` mints, `send.execute` spends
    and re-resolves), per-hop redirect plans, rule-rewrite approval, the
    destination allowlist, agent tool and prompt finalization, the security
    matrix against the daemon and the packaged-app exfiltration attempt.
13. **Phase 6** — **implemented** (§4O). Outstanding: the `packaging.yml` runs on GitHub — the full NSIS install (standard account, signed `Roar.exe` admitted, unsigned client refused) and the macOS pkg — which need the account's Actions billing restored; then record them in `validation.md`.
14. ~~**Phase 7**~~ — **complete** (§4P). Originally: runtime cleanup, FlowStore v2 migration verification, settings
    migration, README/SetupPanel/agent-prompt rewrite, full matrix, and a final
    audit that no architectural exclusion remains.

---

## 7. Outstanding issues

**Broken or incomplete in this work**

- ~~The daemon's data plane has never run under privilege.~~ **Closed
  2026-11-27** (§4H, `docs/validation.md` §10). The first privileged run found
  that the data plane did not work at all on Windows and macOS; the defects are
  fixed and the run is now a CI job on all three platforms.
- ~~The TypeScript engine client has never talked to a real daemon process.~~
  **Closed this session.** `tests/integration/control-channel.test.ts` builds the
  real `roar-prowl` binary (`scripts/build-prowl.mjs`) and drives it with the
  production `ProwlClient`/`ProwlLifecycle` over a real named pipe or Unix
  socket: handshake, status, doctor, a wrong token (`E_PIPE_AUTH`), an
  unprivileged start refusal, and a reconnect. `tests/integration/security.test.ts`
  checks the unauthenticated and unsigned-peer refusals, and
  `tests/integration/packaged.test.ts` checks the packaged CLI contract. All
  thirteen pass on this machine (Windows, over a named pipe).
- The daemon's flow events are consumed but not yet stored: `NetworkService`
  logs them and surfaces the daemon's flow count, and the flow history
  ingests them only when FlowStore v2 carries the transport/source/
  inspection/process columns (§6 item 9). Until then the daemon's flows are
  visible as counts, not rows.
- ~~Windows peer executable path is recorded but not enforced.~~ **Closed this
  session.** The peer executable's code signature is verified before the
  connection is admitted (§4.1, §8 item 4); the verdict is recorded on every
  `Peer`.
- ~~macOS and Windows routing have never executed under privilege.~~ **Closed this
  session.** The Windows privileged routing test ran on this machine as
  administrator; the macOS one runs as root in the `darwin-kernel` CI job, as
  does the utun device test.
- The netstack, flow, backend, netmon and procattr tests have run on Linux and
  macOS runners as well as this Windows machine, and all pass (run
  [45912941891](https://github.com/roar-si/roar-desktop/actions/runs/45912941891)).
  The netmon sources' own event delivery is exercised against a real kernel
  event on all three platforms by the privileged data-plane suite: a split
  route deleted underneath the running daemon is noticed and reinstalled
  (§4H). A real uplink switch, sleep/wake and a VPN appearing cannot be produced
  on a CI runner; those decisions are covered by the unit tests over recorded
  tables (§4E.1).

**Known limitations of the Phase 2 stack** (design decisions, not defects)

- Header order on the wire is normalized: Go's HTTP server reads headers into a
  map, so a recorded request lists them lowercased and sorted, with `host`
  first — the reference proxy lowercases too (Node does), but keeps wire order.
  Repeated values of one header keep their order, which is what rules see.
- An HTTP/1.1 mock's reason phrase on the wire is the standard one; the
  recorded `statusText` is the rule's (`Mocked by Roar`), as in the reference.
- QUIC is relayed blind and ECH is not unwrapped: both are Phase 3. A browser
  that uses QUIC or ECH to a host reaches it as metadata/passthrough, never
  blocked; the Chromium test turns both off to exercise exactly Phase 2.
- WebSocket over HTTP/2 (RFC 8441) is refused 501, as the reference refuses it;
  WebSocket over HTTP/3 is Phase 3.
- A rule's regular expression is bounded (250 ms per match), which JavaScript is
  not: the daemon is privileged and the input is attacker-shaped.
- The first connection of a fresh app instance does not ingest the daemon's
  buffered flow events (they belong to the instance that asked for them); a
  reconnect within one app run replays and reports gaps as before.

**Known limitations of `internal/procattr`** (design decisions, not defects)

- macOS attributes through lsof, not libproc; §4F states the reason and the
  boundary. lsof is spawned twice per snapshot (`-iTCP`, `-iUDP`), which is
  measurable CPU on a busy macOS machine and the first thing a libproc
  implementation would remove.
- The ETW (Windows) and eBPF (Linux) event feeds — the plan's answer to
  processes that die before their socket leaves the table — are not
  implemented. The snapshot, the bounded lookup, the one retry and the quiet
  per-flow attribution the capture's comments use are the mechanism, tested on
  every platform; the event feeds are the recorded deviation of Phase 4
  (§4M.4). The wire contract's `etw` and `ebpf` source values are reserved
  for them.
- A non-root daemon cannot read another account's file descriptors, so
  Linux attribution under a non-root run is complete only for the daemon's
  own account. The production service runs with the privileges that make
  the table complete; the tests record what the reading account sees rather
  than implying root coverage.
- The port fallback — attributing by local port when the exact address is
  not in the table — admits only the row the kernel recorded at an
  unspecified address, which is the case it exists for: an application's
  unconnected UDP socket sits at `0.0.0.0` in the kernel's table while the
  flow carries its concrete address. A row at another specific address is a
  different socket, and a flow whose own row has left the table stays
  unresolved rather than borrowing a neighbour's owner; the exact match
  always wins when it is present.

**Known limitations of `internal/tun`** (design decisions, not defects)

- The tunnel is not addressed or routed by this package. The backend gives its
  host side the peer half of the protocol stack's point-to-point link
  (`routes.AssignTunnelAddresses`, §4H) — one address per family, so the kernel
  answers only for that address — and the route manager installs the `/1`
  splits. (The earlier design left the host side unaddressed; Windows and macOS
  then never selected the splits.)
- `Write` reports only whether the batch could be handed to the device. Linux
  returns a byte total, Windows returns a packet count while silently dropping on
  a full ring, and no platform reports a trustworthy per-packet count, so a
  fabricated count is not offered. This is the link layer's best-effort
  contract, documented on the method.
- `BatchSize` and `File` are not exposed: nothing consumes them yet, and an
  unused accessor is a promise the package would have to keep.

**Known limitations of `internal/netstack`** (design decisions, not defects)

- The stack forwards what its handlers accept and refuses what they refuse; it
  has no rules, no TLS, no DNS and no QUIC — those are later phases. A `Config`
  with nil handlers is a stack that resets every TCP attempt and answers every
  UDP datagram with an ICMP port-unreachable, which is the correct behavior for
  a data plane that is not wired up.
- The TCP request boundary is deliberately low-level: the handler decides when
  (and whether) the client handshake completes, which is what the plan's
  dial-before-handshake semantics need. The 10 s dial timeout and the RST on
  failure belong to the flow layer and the `Backend` (§6 item 5); a handler
  that abandons a request holds its in-flight slot, and the netstack counts on
  its documented contract rather than enforcing a deadline it cannot know.
- UDP sessions are created one goroutine per new 5-tuple, and the session lives
  until its consumer closes it; idle-timeout eviction and the bounded flow
  table are the flow layer's business (§6 item 4), not the stack's.
- The gVisor pin is a branch snapshot (`v0.0.0-20261126180955-5c59f4b3e772`
  from the `go` branch), not a tagged release — gVisor publishes no tags. The
  branch is maintained for Go-module consumers; a periodic re-pin is part of
  dependency maintenance.

**Known limitations of `internal/flow`** (design decisions, not defects)

- The relay layer classifies nothing. `Peek` buffers the first bytes and hands
  them back; what TLS ClientHello or HTTP request detection makes of them is
  the protocol stack's business (Phase 2), and until then every flow is a blind
  splice recorded as `passthrough`.
- The bypass interface was resolved once at backend start; since `internal/netmon`
  (§4E) it is re-resolved and the dialer rebuilt on every classified change,
  while the flows already running keep the sockets they hold.
- Queue drops are the bounded queues' own counter. The kernel drops silently at
  a full receive buffer and gVisor drops silently at a full endpoint buffer, so
  the counters describe the relay's losses, not every loss on the path — the
  honest boundary, stated rather than smoothed over.
- The dialer dials addresses, not names: the tunnel delivers packets to the
  destination the client already resolved, so there is no DNS step to time out
  or to rebind.

**Pre-existing failures, no longer failing**

- The two failures the previous version of this list recorded —
  `tests/unit/agent-tools.test.ts`'s `run_command in every local shell` cases
  (a PATH shim shadowing `cmd.exe` on machines with nvm shims, fixed by
  spelling `cmd.exe`) and `tests/unit/web.test.ts`'s aged-out recency mock —
  both pass in this session's run: 935 tests, 0 failures. The
  `codebase-index.test.ts` timing case, flaky under load, passed too.

**Known limitations of `internal/netmon`** (design decisions, not defects)

- The macOS watcher consumes the kernel's routing socket rather than
  SystemConfiguration, and detects sleep by wall-clock jump; §4E states the
  reason and the boundary. A manual wall-clock step larger than ten seconds
  reads as a wake — its reaction, a topology re-check, is harmless.
- The platform sources' own event delivery for interface switches, sleep/wake
  and VPNs has not been exercised against real kernel events (a route deletion
  has, on all three platforms — §4H): the Windows notifications cannot be triggered without
  admin rights, and no unprivileged Linux or macOS test can make an interface
  or route change. The Windows registration itself, the message parsing, and
  every monitor decision are tested; the Linux kernel test
  (`TestLinuxSourceAgainstTheKernel`) creates a real dummy interface and runs
  wherever `ROAR_E2E_ALLOW_PRIVILEGED` allows.
- VPN detection is name-based, by design: the routing table carries no
  interface types. The list is conservative, so an unknown VPN adapter is
  reported as no VPN rather than guessed at; a VPN the list does not know
  still coexists through the route planner's ordinary rules.
- A reinstall failure fails open rather than retrying. The monitor keeps
  watching, and the app's own re-enable is how interception comes back; a
  retry loop over a broken machine would be a second thing to debug, not a
  recovery.
- The daemon does not re-enable interception after fail-open. The plan's
  "resume reinstalls if capture was active" covers sleep/wake (which `Resume`
  does); a default-route loss is a fail-open, and the app decides what to do
  with an idle daemon.

**Known limitations of `internal/backend`** (design decisions, not defects)

- Above the peek, only TLS and HTTP/1.x are classified (Phase 2, §4I); DNS,
  QUIC and other UDP are Phase 3, so they remain blind relays recorded as
  `passthrough`, and `scheme: ''` on the wire says honestly that no
  application protocol was identified for them.
- `SetDegraded` puts the leaf cache in cached-only mode: plaintext HTTP and TLS
  hosts whose leaves are cached continue decrypted, and a new TLS host is
  relayed blind until the control plane returns.
- The bypass interface was chosen once at start from the routing table; since
  `internal/netmon` (§4E) a classified network change re-chooses it and
  rebinds the upstream dialer. What a change does *not* do is migrate a
  flow's existing socket: the 5-tuple was bound at dial time, and the socket
  dies with its flow like any other.
- Resolvers are reported as an empty list: DNS handling arrives with Phase 3.

**Known limitations of the routing design** (documented, not defects)

- A full-tunnel VPN's own policy rules at priority ≤ 32764 take precedence for
  the traffic they claim; detection and reporting as `E_VPN_DETECTED` belongs to
  `internal/netmon` and the engine, not to the route layer.
- A rule left behind after a crash is inert (empty table → fall-through to main)
  and is cosmetic; `doctor --fix` (implemented this session, §4.1 and the
  `internal/routes` journal) removes it along with the routes a crashed run left,
  driven by the journal the daemon writes before it installs the routes.
- Windows and macOS readers leave `Table.Detour` empty; only Linux fills it. On
  those platforms leftover-route exclusion relies on `Table.Tunnel`, which now
  works.

---

## 8. Release gates

This section previously listed five unresolved conflicts. All five are decided.
None of them can block a release: a missing certificate or third-party archive
produces an informational warning and the build proceeds with every capability
intact. Nothing here is undecided.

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
3. **Signing identities — DECIDED and optional.** One Authenticode identity for
   the installer, app and `roar-prowl.exe`; macOS Developer ID Application +
   Installer with notarization and stapling; Linux GPG for the AppImage. These
   are *available* identities, not requirements: `scripts/require-signing.mjs`
   always exits zero and reports each missing credential as an informational
   warning naming what it costs (an "Unknown publisher" prompt, a Gatekeeper
   "Open Anyway", a missing detached signature). The `dist` scripts sign when the
   material is present and package unsigned when it is not, and every capability
   is identical either way. Record: `docs/third-party.md` §3,
   `docs/release-secrets.md`.
4. **Code-signature enforcement for the control channel — DECIDED and
   implemented, opt-in.** This is the daemon verifying that its peer executable
   is signed by an identity it trusts. It is implemented in `internal/control`
   (`signature.go`, `signature_windows.go`, `signature_darwin.go`,
   `signature_other.go`, `executable_unix.go`) and enforced in each listener's
   `Peer`. An install whose build knows its release signer turns it on
   (`--require-peer-signature` plus the Windows thumbprint or the macOS team id);
   an install that cannot name a signer leaves it off and authenticates the
   control channel by account ACL, with every other function unchanged. A policy
   that *is* on still fails closed (`ErrPeerRejected`) rather than admitting a
   peer it could not check. The decision, its failure modes and the identities
   are recorded in `docs/third-party.md` §3 ("The control channel's peer
   signature — decided and enforced"). This is the fifth of the five decisions in
   this section; all five are now decided.
5. **CI policy for third-party sources — DECIDED and implemented.** Every archive
   and extracted file is pinned to a size and SHA-256. A **checksum or size
   mismatch is fatal** and a corrupted cache is re-fetched and re-verified, with
   no substitution of a different release and no mirror fallback. An
   **unreachable host is an informational warning**: the build continues without
   the optional archive, and the capability that needs it reports its absence at
   run time rather than the build failing. Verified on this machine: an
   unreachable pinned URL warns and exits 0; a one-byte alteration of a staged DLL
   is caught by `--check` and exits 1. The vendored source offer is pinned the
   same way.

Nothing here is outside this work any longer: the certificate material is
optional, and the Wintun archive being unavailable produces a warning rather
than a failed Windows build.

---

## 9. Preserved state

- Branch `worktree-native-network-env` carries the Phase 1 foundation
  (`cmd/roar-prowl`, `internal/tun`, third-party and validation work), the
  `internal/netstack` work (§4B), the `internal/flow` work (§4C), the
  `internal/backend` work (§4D), the `internal/netmon` work (§4E), the
  `internal/procattr` work (§4F) and the TypeScript engine client (§4G) as its
  newest commits; before this branch,
  `prowl-ci-linux-validation` held three commits on top of `3885fa7`, with run
  `45527224127` green.
- The gVisor pin is `v0.0.0-20261126180955-5c59f4b3e772` — a snapshot of
  gVisor's `go` branch, the layout maintained for Go-module consumers. The
  previously pinned `master` snapshot cannot be loaded by Go 1.27 at all
  (`pkg/tcpip/stack/bridge_test.go` breaks the package scan for every
  importer, §2); nothing in this module imported gVisor before the netstack,
  which is why the defect was invisible until now.
- No binary is tracked — `resources/prowl/` is ignored, and `wintun.dll` is
  fetched at packaging time and never committed.
- The Phase-0 TypeScript work in `src/` and `tests/` is committed on this
  branch; the backend touched two lines of it — the flow-start schema's
  `scheme` now allows `''` (§4D) and the process source enum gained `lsof`
  (§4F) — and this session completed its engine half (§4G): the missing
  result schemas in `src/shared/prowl.ts`, `engineMode` in the network
  settings (defaulted, so old configs load), the `engine` block on
  `NetworkStatus`, the `engine` diagnostic kind, and the daemon wiring in
  `src/main/index.ts`. The typecheck and the full unit suite are clean.
- The plan file and `docs/routing-linux.md` are the design authorities;
  `docs/third-party.md` is the authority for the third-party decisions.
- Outstanding work is §6, open issues §7, release-gate state §8.
- This session added, on top of the Phase 1 foundation: the `internal/routes`
  journal and `doctor --fix` (crash recovery), control-channel peer
  executable-signature enforcement, privileged Windows and macOS routing tests,
  the CI jobs that execute linux/arm64 and darwin/amd64 and run the macOS kernel
  tests as root, and the integration/security/packaged suites that drive the
  real daemon. The five release decisions in §8 are all decided.
- 2026-11-27 added the privileged data-plane suite and its CI job on all three
  platforms, and fixed what its first runs found (§4H): tunnel addressing,
  Windows route lifetimes, flow defaults, the peek, the heartbeat result, null
  lists, stop ordering, handshake liveness, macOS scoped defaults, short-flow
  attribution and the control accept loop. Commits 93b4910 through e09ae68;
  CI runs 46058821073 and 46058821109 green.
- 2026-11-28 added Phase 2 (§4I): `internal/rules`, `internal/certs`,
  `internal/httpstack`, daemon-to-app RPC, flow ingestion, FlowStore schema 3,
  the stable leaf key, the daemon proxy mode, and the tests in §4I.1.
- 2026-11-29 completed Phase 4 (§4M): the upstream socket tee, the device
  packet source, the file's own flow record, per-packet raw evidence, the
  flow-history filters, VPN capture behaviour, and the privileged
  live-capture end-to-end with the device path proven on Windows.
- 2026-11-30 completed Phase 7 (§4P). Earlier note, kept for history: the next task was Phase 5 (item 12 of §6) —
  `internal/security`, approval-token verification in the engine, the
  destination allowlist and the packaged-app exfiltration test — unless
  instructed otherwise.
