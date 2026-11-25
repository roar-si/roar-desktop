# Linux routing design (prowl)

Status: implemented in `internal/routes/system_linux.go`. This document is the
authority for the design; the code comments cite it rather than restating it.

Related: `docs/status.md` for implementation status, remaining work, validation
gaps and release gates. Overall product plan: the "Roar Native Network
Environment — Implementation Plan" (routing section, `internal/routes`).
## What the route set must achieve

From the product contract (`internal/routes/routes.go`):

- The machine's own default route is **never replaced**. The tunnel takes
  `0.0.0.0/1` + `128.0.0.0/1` and `::/1` + `8000::/1`, which beat `0.0.0.0/0`
  by prefix length and cover the whole address space between them.
- A family with no default route gets no splits.
- Loopback, link-local, multicast, the limited broadcast address and the
  tunnel's own prefixes stay direct.
- `captureLan == true`: on-link LAN prefixes (including LAN DNS resolvers) are
  captured. `captureLan == false`: the LAN stays direct.
- The daemon's own upstream sockets must not re-enter the tunnel, and a crashed
  daemon must **fail open** (traffic returns to the machine's normal path
  without the daemon having to run cleanup).

## The two route classes

The platform must place two genuinely different things:

| Operation | Contents | Table |
|---|---|---|
| `Add` / `Delete` | `/1` splits through the TUN, and reserved-range exceptions via the machine's default gateway | **main** (`254`) |
| `Apply` / `Revert` | LAN prefix takeovers (only when `captureLan`) | **intercept table** `0x726f` (29295), selected by one rule per family |

Why the split matters: a `/1` route installed in a higher-priority policy table
would shadow the machine's **main** table for unmarked traffic — including the
connected LAN route the machine depends on. That would break
`captureLan == false` (LAN must stay direct), break link-local unicast, and
diverge from the plan's "splits in the main table, default route untouched"
design. Only the takeovers need to outrank the machine's own more-specific
connected route, and those are exactly the routes that belong in a private
table.

### Interception rule (the takeover path)

```
ip rule add not fwmark 0x726f table 0x726f pref 32764
```

Encoding: `fib_rule_hdr{ family: AF_INET|AF_INET6, action: FR_ACT_TO_TBL,
flags: FIB_RULE_INVERT }`, `FRA_PRIORITY = 32764`, `FRA_TABLE = 0x726f`,
`FRA_FWMARK = 0x726f`, `FRA_FWMASK = 0xffffffff`.

Verified semantics (Linux v6.12, `net/core/fib_rules.c`):

- `fib_rule_match()` runs the mark test **before** `ops->match()`:
  `if ((rule->mark ^ fl->flowi_mark) & rule->mark_mask) goto out;` and returns
  `(rule->flags & FIB_RULE_INVERT) ? !ret : ret`.
  With a non-zero `FRA_FWMARK` and a full mask, a rule carrying
  `FIB_RULE_INVERT` matches exactly the traffic whose mark is **not**
  `BypassMark`. A marked socket does not match the rule and falls through to
  `main`, which is the wg-quick `ip rule add not fwmark … table …` pattern.
- `FRA_FWMARK` non-zero makes the kernel default `mark_mask` to `0xffffffff`;
  `FRA_FWMASK` is sent explicitly anyway so the encoded rule is self-describing
  (and `rule_exists` compares the mask).
- Priority `32764` sits after `local` (pref 0) and before `main` (pref 32766):
  every product rule the machine already has keeps precedence, and anything the
  intercept table does not cover falls through to `main`.
- Rules are **per address family**: `lookup_rules_ops()` matches on exact
  `ops->family` (AF_UNSPEC is rejected), so AF_INET and AF_INET6 rules are
  installed and removed independently. This is why the daemon counts
  references per family instead of using one global flag.
- `frh_get_table()` prefers `FRA_TABLE` (u32) over the u8 `frh.table`, so table
  ids above 255 are always sent as `FRA_TABLE` (the u8 field stays 0).

### Reference counting

The rule itself is only needed while the intercept table holds at least one
route. `linuxSystem.installed[family]` counts the routes this process has
applied in that family:

- `hold(family)` increments; when the count goes `0 → 1` it installs the rule
  and tolerates `-EEXIST` (a rule left by a previous run).
- `release(family)` decrements (never below zero); when the count goes
  `1 → 0` it deletes the rule and tolerates `-ENOENT`/`-ESRCH`.
- A failed route insert releases the hold it just took, so a failed `Apply`
  does not leak a rule.

Consequences: with `captureLan == false` no rule is ever installed at all; the
machine's own policy routing (VPN clients, custom rules) is untouched. With
`captureLan == true` an empty intercept table is harmless — the rule matches,
the table lookup misses, `fib_rules_lookup()` continues to `main` — so even a
leftover rule is fail-open.

### Why the daemon cannot intercept itself

`BypassMark = 0x726f` is the mark the daemon sets (`SO_MARK`) on every upstream
socket. The mark is checked by the inverted rule, so the daemon's own traffic
skips the intercept table. On `main`, the daemon's `/1`-split problem is solved
the same way it is on every other platform: upstream sockets are bound to the
pre-existing default-route interface (`SO_BINDTODEVICE`), which for a gateway
destination does not select the TUN. The mark adds the interception-table
escape; both are needed because they escape different things.

## Reading the table

`RTM_GETROUTE` with `AF_UNSPEC` dumps **every** table in
`net->ipv4.fib_table_hash` (`inet_dump_fib`), and the IPv6 dump behaves the
same way. One dump is therefore partitioned by table id:

- `RT_TABLE_MAIN` (254): `Existing` (+ `Defaults` when `dst_len == 0`)
- `RT_TABLE_LOCAL` (255): `Existing` — the local table legitimately covers
  `127.0.0.0/8` and the machine's own addresses, and the planner's
  "already covered directly" test wants to see it
- `interceptTable` (0x726f): `Detour` — the daemon's own routes, which
  `Table.machineRoute()` must never treat as the machine's

Table id: `rtm_table` (u8) is `RT_TABLE_COMPAT` (`0xfc`) for ids > 255, with
the real id in `RTA_TABLE`; the reader takes `RTA_TABLE` when present and
otherwise `rtm_table`.

Parsed per route: `RTA_DST` → prefix; `RTA_GATEWAY` → gateway; `RTA_OIF` →
interface name; `RTA_PRIORITY` → metric; `RTA_TABLE` → table id. `RTN_UNICAST`,
`RTN_LOCAL`, `RTN_BROADCAST`, `RTN_ANYCAST` and `RTN_MULTICAST` are kept;
`RTF_CLONED`-flagged cache entries are skipped, and routes carrying
`RTA_MULTIPATH`, `RTA_VIA` or `RTA_IIF` are skipped because they cannot be
represented as one `Entry`.

On-link prefixes come from the interface table (`readInterfaces`), the same
source the Darwin reader uses.

## Add and Delete (main table)

`RTM_NEWROUTE` + `NLM_F_CREATE|NLM_F_EXCL`, protocol `RTPROT_STATIC` (4; values
≥ 4 are passed through uninterpreted), `rtm_scope = RT_SCOPE_LINK` for on-link
entries and `RT_SCOPE_UNIVERSE` for gatewayed ones, `rtm_type = RTN_UNICAST`,
`rtm_dst_len`, `RTA_TABLE`, `RTA_DST` (when `dst_len > 0`), `RTA_OIF`,
`RTA_GATEWAY` (when not on-link), `RTA_PRIORITY` (when metric > 0).

`-EEXIST` is handled the way an idempotent install must be: the table is
dumped, and the route is accepted only when an entry with the same prefix,
metric, interface and gateway exists. Anything else is a **conflict reported to
the caller** (`E_ROUTE_CONFLICT` at the engine boundary), never silently
replaced — `NLM_F_REPLACE` is deliberately not used, because it only replaces
at the same priority and would clobber a VPN's own `/1` route.

`RTM_DELROUTE` is sent with the same attributes but `rtm_type = RTN_UNSPEC`,
`rtm_scope = RT_SCOPE_NOWHERE` (0xff) and the protocol tag, so the match does
not depend on the type/scope the kernel resolved while still only ever
matching a route the daemon itself installed (`fib_table_delete` compares the
protocol only when it is non-zero). `-ESRCH`/`-ENOENT` mean "already gone" and
are success, so a restore after a crash that cleared the table succeeds.

## Apply and Revert (intercept table)

`Apply`:

1. `hold(family)` — install the rule if this is the first route in the family.
2. Purge every route for the prefix in the intercept table (`RTM_DELROUTE` with
   only `RTA_TABLE` + `RTA_DST`, protocol 0, type 0, scope `RT_SCOPE_NOWHERE`;
   loop until `-ESRCH`, bounded). The table belongs to the daemon, so anything
   found there for the prefix is a leftover from an earlier run that would
   otherwise compete with the new route.
3. Install the takeover route with the same encoding as `Add`.

If step 2 or 3 fails, the hold is released; the returned error joins the
release failure so a rule that could not be withdrawn is visible.

`Revert` deletes the route from the intercept table and releases the hold.
Deleting a route that is already gone is success, and the hold is released
regardless, because the manager only reverts what it applied.

`Apply`/`Revert` never touch `main`, so the machine's own LAN route is always
still there for the daemon's interface-bound upstream socket.

### Fail-open analysis

- Missing/empty intercept table → `fib_rules_lookup` continues to `main`
  (`fib4_rule_action` initializes `err = -EAGAIN`; `__fib6_rule_action`
  returns `-EAGAIN` for a missing table and for a lookup miss).
  The kernel deletes a custom table's contents when the last route goes, so an
  emptied table degrades to "no interception", not "no connectivity".
- TUN disappears (crash, unload, sleep) → `fib_sync_down_dev` marks the
  nexthops on that device DEAD across **all** tables; the `/1` splits in
  `main` stop resolving and the machine's default route takes over.
- The daemon's own traffic is marked, so it never depends on the rule.

## Wire format

All netlink values are native-endian. Attribute values are padded to 4 bytes;
`nlmsg_len` includes the 16-byte `nlmsghdr` and the padded attributes.

```
nlmsghdr   { len u32, type u16, flags u16, seq u32, pid u32 }
rtmsg      { family u8, dst_len u8, src_len u8, tos u8,
             table u8, protocol u8, scope u8, type u8, flags u32 }
fib_rule_hdr { family u8, dst_len u8, src_len u8, tos u8,
               table u8, res1 u8, res2 u8, action u8, flags u32 }
```

`fib_rule_hdr.flags` is at offset 8 and carries `FIB_RULE_INVERT = 0x2`
(this replaces the `res3` byte of older kernels; both x/sys and the uapi header
agree on the 12-byte layout).

## Error handling and ACK

Each operation opens one `AF_NETLINK`/`SOCK_RAW|SOCK_CLOEXEC`/`NETLINK_ROUTE`
socket, binds it, reads its assigned port id, sets `SO_RCVTIMEO` to 2 s, sends
one message, and reads until it sees the reply with its own sequence number:

- `NLMSG_ERROR` with code 0 → success
- `NLMSG_ERROR` with a negative code → `syscall.Errno(-code)`
- `NLMSG_DONE` → success (for dumps)
- `EINTR` → retry; `EAGAIN`/`EWOULDBLOCK` → a clear timeout error naming the
  2 s budget rather than a bare errno

Messages carry `NLM_F_REQUEST|NLM_F_ACK` (plus `NLM_F_CREATE|NLM_F_EXCL` for
new routes and rules).

## Known production issue: `Table.Tunnel` is never populated

**Symptom.** `Table.machineRoute()` excludes routes whose `Interface` equals
`Table.Tunnel`, so a daemon route left behind by an earlier run is not mistaken
for the machine's own path (`primaryDefaults`, `existingRoute`,
`coveredDirectly`). No platform's `Read` ever sets `Table.Tunnel` — only
`routes_test.go` does — so in production the exclusion is dead code.

**Impact.** After a crash that left routes behind, the planner can take a stale
`/1` split or a stale takeover as "the machine's route": `primaryDefaults` may
pick the tunnel instead of the machine's default and then plan exceptions via
the tunnel, and `existingRoute` may hand the platform a `Before` entry that is
really the daemon's own route, so `Revert` restores the tunnel rather than the
machine's path. It cannot blackhole traffic on Linux (fail-open via the
device-down path and the empty intercept table), but it makes the restored
state wrong and the exceptions route into the tunnel.

**Fix.** `Manager.Apply` knows the tunnel name. After `Read` and before
`Plan`, set `table.Tunnel = options.Tunnel`:

```go
table, err := m.system.Read(ctx)
if err != nil { ... }
// The tunnel name is the manager's to supply: the platform table reports
// interfaces but not which one the daemon created, and the planner needs it
// to tell the daemon's own leftover routes from the machine's.
table.Tunnel = options.Tunnel
plan, err := Plan(table, options)
```

This also makes `Detour` meaningful on Windows and macOS (those readers leave
it empty; Linux fills it), so the exclusion works on every platform.

## Verification

- `system_linux_test.go` — unprivileged wire-format tests (rtmsg field
  offsets, attribute presence/alignment/values, rule invert flag, mark, mask,
  table and priority, delete wildcard type/scope, protocol tag) and
  ACK-decoding tests.
- `ROAR_E2E_ALLOW_PRIVILEGED`-guarded integration test — `Read`, `Add`,
  `Delete`, `Apply`, `Revert` against a real kernel, with per-family rule
  assertions. Requires `CAP_NET_ADMIN`; runs in CI on Linux only.
- `routes_test.go` — the planner and manager contracts, including the
  `Table.Tunnel` regression.
