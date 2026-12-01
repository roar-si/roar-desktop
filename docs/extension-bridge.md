# The Roar extension bridge

How Roar drives the browser you already use. The `extension` browser profile —
"Your Chrome, through the Roar extension" — is not an attach mode: Roar never
reads a debugging port or starts a browser. A Roar-built extension inside your
browser relays Chrome's DevTools protocol to Roar over native messaging, and
everything downstream of that relay is the same code that drives Roar's
embedded browser.

```
Chrome, Edge, Brave or Chromium (the user's browser, real profile, visible)
 └─ Roar extension (MV3 service worker)          extension/
     └─ chrome.runtime.connectNative('app.roar.bridge')
         └─ roar-bridge (Go): stdio ⇄ pipe byte relay     native/bridge/
             └─ ExtensionBridge (main process)            src/main/browser/extension-bridge.ts
                 └─ BridgeCdpSession implements CdpSession   src/main/browser/cdp.ts
                     └─ BrowserManager → BrowserTab → the browser_* agent tools
```

## Setup

**Set up Roar in Chrome** (Settings → Browser) stages everything and registers it:

1. The host binary (`roar-bridge`) is copied from the app's resources to
   `<userData>/bridge/`, and the extension sources to `<userData>/bridge/extension/`.
2. The native-messaging manifest `app.roar.bridge.json` is written beside the
   host, naming the host's path and the one allowed origin — the extension's
   pinned id (`chrome-extension://eoddaabikhiiemijnacaoacllioapeha/`, derived
   from the `key` committed in the extension's manifest, so it is stable).
3. Each installed browser is registered: on Windows a per-user registry value
   under `HKCU\Software\<browser>\NativeMessagingHosts\app.roar.bridge`; on
   macOS and Linux a copy of the manifest in the browser's
   `NativeMessagingHosts` folder. Nothing is written machine-wide and no
   elevation is used.
4. `<userData>/bridge.json` is written so the host can find the listener: the
   endpoint (a per-user named pipe on Windows, a Unix socket elsewhere, mode
   0600) and the token that authenticates it.

The user then loads the extension once via `chrome://extensions` → Developer
mode → *Load unpacked*, picking the folder Roar names in the dialog. Roar
connects the moment that browser is running with the extension enabled.

## Wire protocol

One transport, one framing: Chrome's native-messaging framing (a
little-endian `uint32` length followed by UTF-8 JSON) between the extension
and the host on stdio, and the same framing between the host and Roar on the
pipe. The host never parses a message; after the handshake it is a byte pump.

**Host handshake** (the first two frames on the pipe, after the host is
spawned by Chrome with the extension's origin as its last argument):

- host → Roar: `{"type":"host-hello","protocol":1,"hostVersion":…,"origin":"chrome-extension://<id>/","token":…,"pid":…}`
- Roar → host: `{"type":"host-welcome","protocol":1,"appVersion":…}` or
  `{"type":"host-bye","error":…}` (then close).

**Extension ⇄ Roar** (relayed frames; the contract with zod schemas lives in
`src/shared/extension.ts` and is mirrored by `extension/background.js`):

- extension → Roar: `hello` (protocol, versions, user agent, granted origins),
  `tabs` (the tab list), `granted` (site-access changes), `tabs.created` /
  `tabs.create.err`, `cdp.attached` / `cdp.attach.err`, `cdp.result` /
  `cdp.error` (answers by id), `cdp.event` (DevTools events), `cdp.detached`
  (Chrome ended control: `canceled_by_user` means the person clicked away the
  debugging banner), and `bridge.error` (sent by the host itself when setup is
  wrong).
- Roar → extension: `hello`, `tabs.refresh`, `tabs.create`, `tabs.close`,
  `cdp.attach`, `cdp.command`, `cdp.detach`.

A tab's DevTools session is `chrome.debugger` attached by the extension; from
Roar it is a `BridgeCdpSession`, indistinguishable from the embedded
browser's. That is why tabs, the mirror, and every `browser_*` tool work
unchanged against the user's browser.

## What the extension does

- Connects the native port and keeps it (a connected native-messaging port
  keeps an MV3 service worker alive on Chrome 116+; the worker reconnects
  with a backoff if Chrome suspends it).
- Attaches `chrome.debugger` to a tab when Roar asks, forwards commands and
  events, and reports detachments with their reason. Chrome's
  "… started debugging this tab" banner is part of the design: the person
  always sees when a tab is controlled and can end it from the banner.
- Tracks tabs (`chrome.tabs`) and pushes the list; creates and closes tabs
  for Roar.
- Refuses to attach to browser pages (`chrome://`, extension pages, the Web
  Store, `devtools://`) — pages Roar must not drive.
- Holds the site-access grants (`optional_host_permissions`) the user gives
  in the toolbar popup, and reports them to Roar.

## Security model

- **The pipe is local and authenticated.** The endpoint is a named pipe whose
  name is derived from the user's account (Windows) or a 0600 Unix socket.
  The host must present the token Roar published in `bridge.json` (owner-only
  by way of the user profile) and the exact extension origin; Roar refuses
  everything else with `host-bye`.
- **The origin is checked twice.** Chrome only starts the host for origins in
  the manifest's `allowed_origins`; the host re-checks its caller's origin
  against the same manifest before doing anything.
- **The renderer is not a party.** The bridge lives in the main process; the
  window only receives status events over the normal `extension:*` IPC
  (sender-asserted, zod-validated like every channel).
- **Least reach.** The extension requests `nativeMessaging`, `debugger`,
  `tabs` and `storage` only; site access is an explicit, revocable grant per
  origin (or all sites) made in the popup. Roar's agent may only browse
  granted sites, and Roar's approval engine still holds every sensitive
  action — including uploads (`browser_upload`) — for the user.
- **Masking is unchanged.** Credentials in headers, bodies and page data are
  hidden in the main process before anything reaches the window or the model,
  exactly as for the embedded browser.

## Development and tests

- `npm run bridge:build` builds the host for this platform into
  `resources/bridge/bin` (a build artifact, not committed). `npm run
  extension:icons` re-renders the extension icons from the brand symbol.
- Unit tests: `tests/unit/extension-bridge.test.ts` (the service over real
  sockets, with the test playing the host), `tests/unit/bridge-session.test.ts`
  (the CdpSession adapter), `tests/unit/extension-protocol.test.ts` (schemas).
- `npm run test:bridge` builds the real host and drives it end to end over a
  real pipe (`tests/integration/bridge-host.test.ts`).
- The e2e suite (`tests/e2e/browser.mjs`) stages the folder the setup would
  write and runs `tests/e2e/support/extension-stub.mjs`, a scripted extension
  that answers the relay like a tiny page — so the pane, mirroring, tab
  adoption and the agent tools are exercised through the bridge without a
  browser in CI. A manual pass with a real Chrome is part of release testing:
  load the staged extension, grant a site in the popup, drive a tab, and
  confirm the banner and the pause behavior at a sign-in page.
- The HTTP/3 self-check (`src/main/network/http3check.ts`) spawns its own
  Chrome pinned to Roar's SPKI key to keep verifying the daemon's QUIC
  termination; Roar itself never starts the user's browser.
