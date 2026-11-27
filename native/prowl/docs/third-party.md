# Third-party binaries and signing identities

Status: **decided.** This document resolves the three items that were previously
listed in `docs/status.md` §8 as undecided release gates: `wintun.dll`,
WinDivert, and the code-signing identities. It records the licensing basis, the
acquisition mechanism, and the enforcement points. `docs/status.md` no longer
lists them as gates.

Contents:

1. Wintun (`wintun.dll`) — decided
2. WinDivert — decided, with a documented driver-signature risk and its
   mitigation
3. Code-signing identities — decided
4. Enforcement summary

Related: `docs/routing-linux.md` for the route design, `docs/validation.md` for
what has actually been executed.

---

## 0. Principles

Two rules apply to every binary here:

- **Never committed.** The repository holds source and a pin, never a binary
  (including `wintun.dll`). `scripts/prepare-prowl-deps.mjs` fetches the pinned
  artifact into `resources/prowl/win/`, which is git-ignored.
- **Never re-signed.** These are the vendors' own signed builds. Modifying or
  re-signing them would break the vendor's licence (Wintun explicitly) and make
  the signature meaningless. Our own signature goes on **our** executable,
  never on theirs.

Both are enforced by the script, not by convention: every archive and every
extracted file is pinned by size and SHA-256, and any mismatch exits non-zero.
An unavailable pinned artifact fails the build; the script never substitutes a
newer release.

---

## 1. Wintun (`wintun.dll`) — decided

### What it is

The TUN driver for the Windows data plane (`internal/tun`, plan Phase 1). The
daemon creates an adapter through it and reads/writes IP packets; the netstack
consumes them. The Go binding is `golang.zx2c4.com/wintun`, which is MIT.

### The licence, as written

`wintun.dll` is **not** under the GPL source licence. The ZIP that contains it
also contains a `LICENSE.txt` with a separate "Prebuilt Binaries License",
whose operative clauses are:

> 1. DEFINITIONS. "Software" means the precise contents of the "wintun.dll"
>    files that are included in the .zip file that contains this document as
>    downloaded from wintun.net/builds.
>
> 3. b. modify or create derivative work based upon Software in whole or in
>    parts, except insofar as only the API interfaces of the "wintun.h" file
>    distributed alongside the Software (the "Permitted API") are used;
>
>    d. resell, redistribute, lease, rent, transfer, sublicense, or otherwise
>    transfer rights of the Software without the prior written consent of
>    WireGuard LLC, except insofar as the Software is distributed alongside
>    other software that uses the Software only via the Permitted API;
>
>    e. use the name of WireGuard LLC, the WireGuard project, the Wintun
>    project, or the names of its contributors to endorse or promote products
>    derived from the Software without specific prior written consent.

The vendor states on `wintun.net` that the signed prebuilt DLLs are the only
supported way of distributing Wintun. Building our own DLL from the GPL source
would be both unsupported and a different artifact from the one users run.

### The compliance question, answered

3(d) permits distribution alongside other software **only if that software
uses the Software only via the Permitted API**. That is a claim about our code,
so it was checked against the actual binding rather than assumed:

- `wintun.h` declares exactly 14 exported functions (`WINTUN_CREATE_ADAPTER_FUNC`
  … `WINTUN_SEND_PACKET_FUNC`).
- The binding resolves exactly those 14 names through `GetProcAddress`
  (`wintun.go` and `session.go`), and nothing else — no `LoadLibrary` of any
  other module, no import-library link, no relinking of the DLL.

So the binding uses the Permitted API and only the Permitted API, which is the
condition 3(b) and 3(d) attach the permission to. The two remaining
obligations are mechanical: keep the proprietary notices (3c — we ship the
vendor `LICENSE.txt` verbatim) and do not use the names to endorse anything
(3e — the UI and installer call it "Wintun" only where they must identify the
component, never as a brand for Roar).

### Decision

| Item | Decision |
|---|---|
| Version | `0.14.1`, `bin/amd64/wintun.dll` (the Windows target is x64) |
| Distribution | fetched at packaging time into `resources/prowl/win/`, **never committed** |
| Modification | none. The bytes are the vendor's; the script pins
  `e5da8447…0dafce` (427,552 bytes) and fails on any difference |
| Re-signing | none. Our Authenticode signature covers `roar-prowl.exe` and the
  installer, not the vendor DLL |
| Shipped licence | `WINTUN-LICENSE.txt` (the vendor `LICENSE.txt`, unmodified) and
  `wintun.h` (the definition of the Permitted API) are staged and wired into the
  Windows package via `build.win.extraResources` (`resources/prowl/win` →
  `resources/prowl`). Reproducing them in the About/licence screens is Phase 6 |
| Placement | the Go binding loads `wintun.dll` by bare name with
  `LOAD_LIBRARY_SEARCH_APPLICATION_DIR`, so it must end up **next to
  `roar-prowl.exe`**. The launch order is fixed by that: the installer step
  copies it there before the service starts (Phase 6; nothing copies today
  because `roar-prowl.exe` does not exist yet) |
| Fail-closed | if the pinned archive is unavailable or its hash differs, the
  Windows build fails. No fallback to a newer release, no local rebuild |
| Integrity check | CI verifies the staged DLL's Authenticode signature is
  `Valid` and signed by `CN=WireGuard LLC`, thumbprint
  `DF98E075A012ED8C86FBCF14854B8F9555CB3D45` (checked on this machine: Valid,
  signer WireGuard LLC, timestamping by DigiCert) |

---

## 2. WinDivert — decided

### What it is

The `captureMode: 'device'` packet source (plan Phase 4): traffic that bypasses
the TUN — interface-bound and loopback traffic, and VPN edge cases. It is not on
the interception path, which is TUN.

### The licence, as written

The vendor `LICENSE` begins:

> WinDivert is dual-licensed under your choice of the GNU Lesser General Public
> License (LGPL) Version 3 or the GNU General Public License (GPL) Version 2.

There is no commercial option and no published SHA-256 for the release asset
(GitHub reports `no-digest`), so the pin below was measured from the artifact we
fetched and is now the authority.

### Decision

**LGPL-3.0 is taken**, not GPL-2.0. GPL-2.0 would make the whole app
GPL-licensed; LGPL-3.0 permits a proprietary application to ship an unmodified
LGPL library provided the four LGPL obligations are met, and they are met here
by construction:

| LGPLv3 obligation | How it is met |
|---|---|
| Ship the licence | `WINDIVERT-LICENSE.txt` (vendor file, unmodified) and
  `windivert.h` are staged and wired into the Windows package via
  `build.win.extraResources`; reproducing the notice in the UI is Phase 6 |
| Do not modify the library | the bytes are the vendor's; pinned
  `c1e060ee…d7d9a2` (`WinDivert.dll`, 47,616 bytes) and `8da08533…a90ddc2`
  (`WinDivert64.sys`, 94,144 bytes). The script fails on any difference |
| Allow the user to replace and relink it | `WinDivert.dll` is **loaded at
  runtime by name from the install directory**; it is not linked into
  `roar-prowl.exe`, and the driver is loaded by the DLL. A user can drop in
  their own build of the DLL without rebuilding Roar. Nothing about our
  installer locks or hashes the file after installation |
| Offer the corresponding source | the pinned source tarball
  `v2.2.2.tar.gz` (`300c1b14…9b08336`, 164,606 bytes) is fetched and verified by
  the same script, recorded in `resources/prowl/manifest.json`, and shipped with
  the release as the written offer. The release notes name the exact upstream
  URL |
| Attribution / notices | the About and licence screens list WinDivert 2.2.2
  under LGPL-3.0 with the upstream URL (Phase 6) |

We do not take the GPL-2.0 branch, we do not modify the DLL or the driver, and
we do not statically link it. Because the LGPL branch is chosen, no part of
Roar is forced to GPL.

### The kernel-driver signature risk, documented

This is the reason WinDivert could not be waved through, and it is a real
finding, not a formality:

| File | Authenticode | Signer |
|---|---|---|
| `x64/WinDivert.dll` | **NotSigned** | — |
| `x64/WinDivert64.sys` | **Valid** (timestamped) | `CN=成都密思听科技有限公司`, Sectigo Public Code Signing CA EV R36 |

The user-mode DLL is unsigned, which is acceptable because **our** signed
process loads it. The kernel driver is signed by a third party whose
certificate expired on **2023-05-26** and whose local `X509Chain.Build`
returns **False** (`NotTimeValid`) on this machine. The signature is
timestamped by `Sectigo RSA Time Stamping Signer #3`, valid to 2033-08-11,
which is what lets Windows still treat the file as validly signed after
expiry — Windows verifies a timestamped signature against the timestamp, not
the current clock. But the chain result is a warning about the deployment
environment, not about the artifact:

- Windows enforces kernel-mode code-signing policy (`ci.dll`) on driver load.
  A driver whose signer chain is not trusted, or whose timestamp cannot be
  validated, fails to load — and with Device Guard / HVCI it fails to load even
  when the enforcing policy is relaxed.
- Our installer must therefore not assume the driver loads. It installs the
  payload and the daemon reports the device capture source as **unavailable**
  with the exact Windows error if `WinDivertOpen` fails, rather than failing
  the install or, worse, silently degrading interception.

**Mitigation, decided:** `captureMode: 'device'` is an optional source. Its
failure path is explicit and reported in `system.status` and the Setup matrix;
TUN capture and interception do not depend on it. The mitigation for a
certificate problem is never "ship a different binary" — it is to surface the
error and to keep the supported path working. If a future WinDivert release
ships a driver under a currently valid signer, the pin is moved by bumping this
document and the script's three constants (version, archive hash, file hashes),
which is a reviewable one-line change per value.

| Item | Decision |
|---|---|
| Version | `2.2.2-A`, `x64/` |
| Distribution | fetched at packaging time, **never committed** |
| Licence taken | LGPL-3.0 |
| Modification | none; both binaries unmodified |
| Loading | runtime, by name, from the install directory (`WinDivert.dll`,
  driver alongside it) |
| Re-signing | none |
| Fail-closed | unavailable artifact or hash mismatch fails the Windows build |
| Driver-load failure | reported as an unavailable capture source; interception
  continues over TUN |

---

## 3. Code-signing identities — decided

The question is not "which certificate do we buy in the abstract" but "which
identity signs which artifact, and what does the build do when it is absent".
The identities are **decided and wired**; the certificates themselves are
procurement inputs supplied to CI as secrets, which is the only part that cannot
be created inside the repository.

### Windows

| Artifact | Identity | Mechanism |
|---|---|---|
| `Roar Setup *.exe` (NSIS), `Roar.exe`, all shipped `.exe`/`.dll` | one organisation Authenticode certificate (OV or EV, per the CA's requirements for an installer that registers a service) | electron-builder `win.certificateFile` + `win.certificatePassword` via `CSC_LINK` / `CSC_KEY_PASSWORD`, or `win.azureSignOptions` when the identity is held in Azure Trusted Signing |
| `roar-prowl.exe` | **the same** identity | it is a build artifact of the same release; signing it with a second identity would make the service's binary indistinguishable in trust terms from an unsigned one, and would double the certificate surface |
| `wintun.dll`, `WinDivert.dll`, `WinDivert64.sys` | **the vendors'**, unchanged | see §1 and §2. We never re-sign them |

One identity for app, daemon, and installer: this is what lets the daemon's own
policy (a later phase) check "this executable is Roar's" against a single known
signer instead of a list.

### macOS

| Artifact | Identity | Mechanism |
|---|---|---|
| `Roar.app`, the daemon binary inside it | `Developer ID Application` | `mac.identity`, hardened runtime + entitlements |
| `Roar-*.dmg`, and the helper `.pkg` when Phase 6 adds it | `Developer ID Installer` | `mac.identity` for the bundle, the pkg is signed in the packaging step |
| Notarization | Apple ID + API key or app-specific password | `notarytool` then `stapler` on app, dmg, and pkg |

`mac.notarize` is enabled for release builds only.

### Linux

| Artifact | Identity | Mechanism |
|---|---|---|
| `*.AppImage` | project GPG key | detached GPG signature alongside the artifact, public key published |
| deb/rpm, when Phase 6 adds them | repository key | package signing at packaging time |

### The control channel's peer signature — decided and enforced

The daemon's control channel is now verified on the executable's own code
signature, not only on the endpoint's ACL and the install token. This is the
"executable signature/path check" §4.1 of `docs/status.md` recorded as
unimplemented; it is implemented and a release requirement.

| Platform | Mechanism | The identity a policy names |
|---|---|---|
| Windows | `WinVerifyTrust` (generic Authenticode) plus the signer's certificate thumbprint read from the file's own embedded PKCS#7 | the organisation Authenticode certificate's thumbprint, the **same** identity that signs `roar-prowl.exe`, `Roar.exe` and the installer (§3) |
| macOS | `codesign --verify --strict` plus the TeamIdentifier from `codesign -d --verbose=4` | the Developer ID team identifier that signs `Roar.app` and the daemon inside it (§3) |
| Linux | none — packages are signed, not executables | the policy is off; a required policy refuses every peer rather than admitting one it cannot check |

Why verify the executable and not just the account: the endpoint's ACL names an
account, and the token names a secret, but neither says the *program* holding
the token is ours. A different binary run by the same admitted account — a
script a user is tricked into running, a market-installed helper that inherited
the group — would otherwise pass both layers. The signature is what makes the
peer "one of our signed binaries" rather than "any program the account runs".

The mechanism is the platform's own verification on purpose: it honours the
trust settings, revocation policy and chain rules the operating system already
uses to decide whether to run the file, so a private check cannot disagree with
the OS about what is signed. The one thing it does not do is trust a signature
merely because the chain validates — the policy names the signer, so a valid
signature by another vendor is refused.

Decisions:

- **Fail closed when on.** A required policy that cannot verify (the platform
  cannot check, the executable cannot be read, or the signer is not the one
  named) refuses the connection with `ErrPeerRejected`. It never falls back to
  admitting a peer it could not check. This is the behaviour *of an enabled
  policy*; it is not a reason to refuse to build when the identity is absent.
- **Off unless the build can name its signer.** The policy is only meaningful
  when the installer knows which identity signed the app and the helper, so it is
  written into the service definition only when a release signer identity is
  configured: `--require-peer-signature` with `--peer-signer-thumbprint`
  (Windows) or `--peer-signer-team-id` (macOS). Without that identity the policy
  stays off, the daemon authenticates the control channel by account ACL, and
  every capability is unchanged. Enforcement lives in `internal/control`
  (`signature*.go`) and is recorded on every accepted `Peer`, so the audit trail
  says whether the peer was verified or merely permitted by the ACL.
- **Documented, not implicit.** This section and `docs/status.md` §8 item 4
  record the decision, so the release gate is a decision with an owner rather
  than an open question.

### The policy, which is the actual decision

- **Signing is optional and never blocks a release.** A build with
  `ROAR_RELEASE=1` and no signing identity packages normally and produces a
  fully functional artifact. `scripts/require-signing.mjs` always exits zero and
  prints one informational warning per missing credential, naming what is unset
  and what its absence costs. Signing affects the operating system's
  *presentation* of the artifact (publisher name, SmartScreen/Gatekeeper
  prompts), not the behaviour of the code.
- **A missing prerequisite is never a build failure.** An unreachable
  third-party host is a warning; only a **checksum or size mismatch** is fatal,
  because that is a corrupted artifact rather than a missing prerequisite. A
  missing archive leaves the dependent capability to report its absence at run
  time instead of failing the build.
- **Verification is a report, not a gate.** CI still runs
  `Get-AuthenticodeSignature` on Windows and `codesign --verify` / `stapler
  validate` on macOS, but the result is an `::warning::` annotation when the
  artifact is unsigned. An unsigned artifact is a successful release under this
  policy.
- **When an identity is present it is used at full strength.** electron-builder
  signs from `CSC_LINK`, and the daemon's peer-signature policy is wired to the
  release signer. Absent it, the daemon authenticates the control channel by
  account ACL; every capability is unchanged.
- **The daemon's own signature is reported, not required.** The earlier
  "never shipped unsigned" rule is dropped: an unsigned helper is still a
  working helper. What remains is that the build log and `doctor` state the
  signing status plainly, so no diagnostic artifact claims a verified identity
  it does not have.

---

## 4. Enforcement summary

Every value below is a full pin: it must equal
`scripts/prepare-prowl-deps.mjs` and `resources/prowl/manifest.json` byte for
byte. `--check` compares all of them, and a mismatch exits non-zero.

| Artifact | Bytes | SHA-256 |
|---|---|---|
| `wintun-0.14.1.zip` | 750540 | `07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51` |
| `wintun/bin/amd64/wintun.dll` | 427552 | `e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce` |
| `wintun/include/wintun.h` | 10362 | `510a5984fbf73efd21a61ada60edfe05e1a38a77c8c47f6d62e0ab1cdbdd460f` |
| `wintun/LICENSE.txt` | 5431 | `183adac21e7d96c508c8fd34d394b7b6708bc81564ad1bad61ab66143a008cd2` |
| `WinDivert-2.2.2-A.zip` | 405137 | `63cb41763bb4b20f600b6de04e991a9c2be73279e317d4d82f237b150c5f3f15` |
| `WinDivert-2.2.2-A/x64/WinDivert.dll` | 47616 | `c1e060ee19444a259b2162f8af0f3fe8c4428a1c6f694dce20de194ac8d7d9a2` |
| `WinDivert-2.2.2-A/x64/WinDivert64.sys` | 94144 | `8da085332782708d8767bcace5327a6ec7283c17cfb85e40b03cd2323a90ddc2` |
| `WinDivert-2.2.2-A/include/windivert.h` | 20041 | `5017a1768c1592fd664c0c2d3d2d30f81fad4ab98d322b1914c6f0a33fcacdf9` |
| `WinDivert-2.2.2-A/LICENSE` | 61349 | `14a0cb5214d536e4fdae6aa3f5696f981eeda106cd026e9794bba489ee79d628` |
| `v2.2.2.tar.gz` (LGPL source offer) | 164606 | `300c1b14e08652e0f8647bf06e9b212f924af76cb2459bd0f88da481c9b08336` |

Vendor Authenticode signers, verified in the packaging step:

| File | Expected |
|---|---|
| `wintun.dll` | `Valid`, subject `CN=WireGuard LLC`, thumbprint `DF98E075A012ED8C86FBCF14854B8F9555CB3D45` |
| `WinDivert.dll` | `NotSigned` — expected, and acceptable: our signed process loads it |
| `WinDivert64.sys` | `Valid`, timestamped; see §2 for the signer-chain warning |

Peer-signature enforcement (which the release installer enables):

```
roar-prowl install --peer-account <sid> --require-peer-signature \
  --peer-signer-thumbprint <windows-signer-thumbprint>          # Windows
roar-prowl install --peer-uid <uid> --require-peer-signature \
  --peer-signer-team-id <apple-team-id>                          # macOS
roar-prowl doctor --fix                                          # remove a crashed run's routes
```

Commands:

```
npm run prowl:deps        # fetch and stage (idempotent)
npm run prowl:deps:check  # validate a staged set, no network
npm run prowl:deps -- --force   # re-fetch and re-verify
```

### What this leaves open, stated plainly

- The Wintun archive is fetched from `wintun.net`, a third-party host, because
  that is the only supported distribution channel. If it is down, the Windows
  release build fails; it does not fall back to a mirror.
- The WinDivert release has no upstream SHA-256. The pin in this document is
  the first-party measurement of the artifact, and it is what every later build
  is verified against.
- The WinDivert kernel driver's signer expired before this decision and its
  chain does not validate locally. The decision handles it by making device
  capture optional and its failure explicit, not by shipping a different
  driver.
- Signing certificates are external procurement. The policy above means their
  absence produces a *failed* release build rather than an unsigned one. The
  Windows thumbprint and macOS team id that the peer-signature policy names
  come from the same certificates, so the installer's release step reads them
  from the signing identity rather than hand-copying them.
