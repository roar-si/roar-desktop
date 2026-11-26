# Release signing — CI configuration

This is the operational half of the signing decision in
`native/prowl/docs/third-party.md` §3: what must be configured in the repository
for a release build to be signed, and therefore for `.github/workflows/app.yml`'s
`release-signing` job to pass. The policy is enforced by
`scripts/require-signing.mjs`; this file names the inputs it reads.

A release build (`ROAR_RELEASE=1`) **fails closed**: if the identity for the
platform being built is not present, the build exits non-zero before packaging
rather than producing an unsigned artifact. A development build (`npm run dist*`
without `ROAR_RELEASE=1`) is allowed to be unsigned and says so on stdout.

## Repository secrets

Set these under **Settings → Secrets and variables → Actions**. The certificate
and key values are **base64-encoded** files, which is the form the workflow
decodes and the form electron-builder's `CSC_LINK` accepts.

### Windows (`win`)

| Secret | What it is | Where it is used |
|---|---|---|
| `WINDOWS_CSC_LINK` | base64 of the organisation Authenticode `.pfx` | decoded to a `.p12`; passed as `CSC_LINK` |
| `WINDOWS_CSC_KEY_PASSWORD` | the `.pfx` password | passed as `CSC_KEY_PASSWORD` |
| `WINDOWS_SIGNER_THUMBPRINT` | the signer certificate's SHA-1 thumbprint, uppercase hex | `ROAR_PEER_SIGNER_THUMBPRINT`, which the installer writes so the daemon verifies its control-plane peer's signature (`docs/third-party.md` §3, "The control channel's peer signature") |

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
| `MACOS_TEAM_ID` | the Developer ID team identifier | `ROAR_PEER_SIGNER_TEAM_ID`, the identity the daemon's peer-signature policy names |

The Developer ID Installer identity, when the packaging adds a `.pkg`, uses the
same team; notarization is required for a release and its absence fails the job.

### Linux (`linux`)

| Secret | What it is | Where it is used |
|---|---|---|
| `GPG_PRIVATE_KEY` | base64 of the project's armored GPG private key | imported so the AppImage can be signed |
| `GPG_KEY_ID` | the key's id | `ROAR_GPG_KEY_ID`, which `scripts/require-signing.mjs` requires for a release |

## What the workflow does with them

1. **Decode.** Each secret is decoded to a file under `$RUNNER_TEMP` and exported
   through `CSC_LINK` / `CSC_KEY_PASSWORD` (or imported for GPG). A missing
   secret for the platform is a failed step, not a warning.
2. **Fetch the pinned third-party binaries.** `npm run prowl:deps` fetches
   Wintun from `wintun.net` (its only supported channel) and WinDivert from its
   GitHub release, both pinned by size and SHA-256. An unreachable host or a hash
   mismatch fails the build; there is no mirror fallback
   (`docs/third-party.md` §1, `native/prowl/docs/status.md` §8 items 1 and 5).
3. **Build the daemon** with `npm run prowl:build`, then package with the
   platform's `dist` script and `ROAR_RELEASE=1`.
4. **Verify the produced signature.** `Get-AuthenticodeSignature` must report
   `Valid` on Windows; `codesign --verify --deep --strict`, `spctl --assess` and
   `xcrun stapler validate` must pass on macOS. A missing or invalid signature
   fails the job.

## Why the peer-signature identity is the same one

The daemon's control channel verifies the connecting process's executable
signature (Windows: `WinVerifyTrust` plus the signer thumbprint; macOS:
`codesign` plus the TeamIdentifier). For that check to mean "one of our signed
binaries", the identity must be the one that signed the app and the daemon
themselves — so `WINDOWS_SIGNER_THUMBPRINT` and `MACOS_TEAM_ID` come from the
release signing certificate, not from a separate one. The installer passes them
to `roar-prowl install --require-peer-signature --peer-signer-thumbprint …`
(Windows) or `--peer-signer-team-id …` (macOS); `docs/third-party.md` §3 records
the decision and its failure modes.
