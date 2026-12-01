# Release signing — CI configuration

This is the operational half of the signing decision in
`native/prowl/docs/third-party.md` §3: what can be configured in the repository
to sign a release, and how to do it. The policy is reported by
`scripts/require-signing.mjs`; this file names the inputs it reads.

## Signing is optional

**A release build does not require any of this.** A build without a certificate
packages, publishes and runs, and every capability of Roar and its helper — the
tunnel, routing, interception, the control channel, the local proxy, the
certificate authority, capture — behaves identically to a signed build. Signing
changes how the operating system *presents* the artifact; it does not change what
the code does.

| Missing | What the user sees | What still works |
|---|---|---|
| Windows certificate | "Unknown publisher" in the UAC prompt; SmartScreen may warn on first run | everything |
| macOS certificate | Gatekeeper requires "Open Anyway" on first launch | everything |
| macOS notarization | signed-but-not-notarized, so Gatekeeper still warns | everything |
| Linux GPG key | no detached signature for package managers to verify | everything |
| peer-signer identity | the daemon authenticates the control channel by account ACL instead of code signature | everything |

`scripts/require-signing.mjs` **always exits 0**. It prints one
`[signing] warning:` line per missing credential, naming exactly what is unset
and what its absence costs. It never blocks, fails or prevents a build, and CI
surfaces the same text as `::warning::` annotations.

## Repository secrets (optional)

Set these under **Settings → Secrets and variables → Actions** to sign releases.
The certificate and key values are **base64-encoded** files, which is the form the
workflow decodes and the form electron-builder's `CSC_LINK` accepts. Any subset
may be configured; each platform uses what it has.

### Windows (`win`)

| Secret | What it is | Where it is used |
|---|---|---|
| `WINDOWS_CSC_LINK` | base64 of the organisation Authenticode `.pfx` | decoded to a `.p12`; passed as `CSC_LINK` |
| `WINDOWS_CSC_KEY_PASSWORD` | the `.pfx` password | passed as `CSC_KEY_PASSWORD` |
| `WINDOWS_SIGNER_THUMBPRINT` | the signer certificate's SHA-1 thumbprint, uppercase hex | `ROAR_PEER_SIGNER_THUMBPRINT`, which the installer writes so the daemon can verify its control-plane peer's signature (`docs/third-party.md` §3) |

The same certificate signs the installer, `Roar.exe` and `roar-prowl.exe`; the
thumbprint is the identity the daemon's peer-signature policy names, so it comes
from that one certificate rather than a second one.

### macOS (`mac`)

| Secret | What it is | Where it is used |
|---|---|---|
| `MACOS_CSC_LINK` | base64 of the Developer ID Application certificate and key (`.p12`) | decoded and passed as `CSC_LINK` |
| `MACOS_CSC_KEY_PASSWORD` | the `.p12` password | passed as `CSC_KEY_PASSWORD` |
| `APPLE_API_KEY` | base64 of the App Store Connect API key (`.p8`) | notarization (`notarytool`) |
| `APPLE_API_KEY_ID` | the API key's id | notarization |
| `APPLE_API_ISSUER` | the API issuer UUID | notarization |
| `MACOS_INSTALLER_CSC_LINK` | base64 of the Developer ID **Installer** certificate and key (`.p12`) | decoded and passed as `CSC_INSTALLER_LINK`; signs the `.pkg` |
| `MACOS_INSTALLER_CSC_KEY_PASSWORD` | its password | `CSC_INSTALLER_KEY_PASSWORD` |
| `MACOS_TEAM_ID` | the Developer ID team identifier | `ROAR_PEER_SIGNER_TEAM_ID`, the identity the daemon's peer-signature policy names |

Notarization needs one complete group: either the three `APPLE_API_*` values or
`APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD`. Without a complete group the build is
still produced — signed if a certificate is present, just not notarized.

### Linux (`linux`)

| Secret | What it is | Where it is used |
|---|---|---|
| `GPG_PRIVATE_KEY` | base64 of the project's armored GPG private key | imported so the AppImage can be signed |
| `GPG_KEY_ID` | the key's id | `ROAR_GPG_KEY_ID`, which `scripts/require-signing.mjs` reports |

## What the workflow does with them

`.github/workflows/packaging.yml` builds, signs, verifies and installs the
packages on Windows, macOS and Linux runners.

1. **Choose the identity.** When a platform's secrets are configured they are
   decoded under `$RUNNER_TEMP` and passed to electron-builder (`CSC_LINK`,
   `CSC_KEY_PASSWORD`, `CSC_INSTALLER_LINK` for the macOS package) or imported
   (GPG). When they are not, the job generates a **throwaway CI identity** on
   the runner — a self-signed Authenticode certificate trusted only on that
   runner, a self-signed "Developer ID Application/Installer" pair, a GPG key —
   so the signing path, the required verification and the helper's
   peer-signature enforcement run on every push. A CI-signed build is internal
   and is never uploaded as an installer.
2. **Stage the helper.** `npm run prowl:stage` builds `roar-prowl` at the app's
   version and writes `install-policy.json` from `ROAR_PEER_SIGNER_THUMBPRINT` /
   `ROAR_PEER_SIGNER_TEAM_ID`; every installer passes that file to
   `roar-prowl install --policy-file`. Windows also fetches the pinned
   third-party binaries (`npm run prowl:deps`; a checksum mismatch is fatal).
3. **Package** with the platform's `dist` script and `ROAR_RELEASE=1`. Linux
   runs `scripts/sign-linux.mjs` afterwards: `SHA256SUMS` always, detached
   `.asc` signatures when `ROAR_GPG_KEY_ID` is set.
4. **Verify, required.** `scripts/verify-artifacts.mjs --require-signed` fails
   the job if any artifact is unsigned or invalid: Authenticode on the
   installer, `Roar.exe` and `roar-prowl.exe` by the expected thumbprint, with
   `wintun.dll` and WinDivert keeping their vendor signatures; `codesign
   --verify --deep --strict`, the helper signed by the app's identity with the
   hardened runtime, `pkgutil --check-signature` on the pkg, and stapled
   tickets when notarization credentials are present; `gpg --verify` of every
   Linux signature against the expected key.
5. **Install for real** (`tests/install/install.mjs`): silent install over a
   previous helper, idle until enabled, a tunnel cycle, the update path,
   machine-wide trust, the peer-signature check on Windows, and a silent
   uninstall — NSIS, the macOS pkg, and the Linux deb, rpm and AppImage.
6. **Upload.** Reports always; installers only on a manual dispatch with
   `upload_installers` and release (not CI) identities.

Signing stays optional for the product (§ "Signing is optional" above): a
local `npm run dist` without credentials still produces a working, unsigned
installer and says so. Only the CI job insists on a signature, because it
signs every run itself.

## Why the peer-signature identity is the release signer

The daemon's control channel *can* verify the connecting process's executable
signature (Windows: `WinVerifyTrust` plus the signer thumbprint; macOS:
`codesign` plus the TeamIdentifier). For that check to mean "one of our signed
binaries", the identity must be the one that signed the app and the daemon
themselves — so `WINDOWS_SIGNER_THUMBPRINT` and `MACOS_TEAM_ID` come from the
release signing certificate, not from a separate one. When they are present the
installer passes them to `roar-prowl install --require-peer-signature
--peer-signer-thumbprint …` (Windows) or `--peer-signer-team-id …` (macOS) and
the daemon enforces the check at full strength. When they are absent the policy
is off: the daemon authenticates the control channel by account ACL and every
other function is unchanged. `docs/third-party.md` §3 records the decision and
its failure modes.
