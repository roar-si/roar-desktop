# Visual QA report

status: complete — all matrix cells run and recorded; one residual layout finding (VQ-01) and two documented observations (VQ-02, VQ-03) remain open with workarounds
inputs: The browser feature from HEAD `167e567` (BrowserPane, tab strip, toolbar, address bar, viewport menu, mirror, connection states, Inspector Console/Network/Design, Annotator, browser evidence, Settings → Browser, TitleBar globe toggle, approval dialog, BrowserDock) and the app shell hosting it (Sidebar, TitleBar, Agents/Editor workbenches, Composer, Review)
unknowns: Real screen-reader output (VoiceOver/NVDA) and a physical-device pass — the app is desktop Electron only; see "Not verified"
grounding: HIG-LAYOUT, HIG-COLOR, ASC-CONTRAST, WEBKIT-ADAPTIVE-DARK

Build / commit: HEAD `167e567` + 13 modified files in the working tree (`git diff --stat`: 409 insertions, 151 deletions); `npm run build` → ✓ built in 1.45s; `npm run typecheck` clean
Date: 2026-11-22
Environment (OS, browser builds, fonts): Windows 11 Pro 10.0.26300, Electron 45.3.3 / Chromium 156.0.8078.100 (embedded renderer, `Roar/1.0.0` UA), screen 1920×1080 at DPR 1 / scaleFactor 1; playwright-core 1.65.1 driving the packaged app through the `_electron` harness; axe-core 4.10.3; fonts `Inter Variable`, `Segoe UI Variable Text`, `JetBrains Mono Variable`, `Cascadia Code` (font stack declared in `styles.css:4-6`)
Tester: Claude Code (automated harness + manual screenshot inspection)

Harness: `$CLAUDE_JOB_DIR/tmp/roar-qa/qa.mjs` against `tests/mock/server.mjs` and a local fixture site ("QA fixture shop"); a fresh `ROAR_USER_DATA` per run; a connected mock OpenAI provider and a "Shop" project so the composer and agent surfaces render. Results: `results.json` (24 checks, 43 axe runs, 29 contrast runs, 104 shots, 17 layout records, 45 behavior records, 0 failures, 0 renderer console errors) and `run16.log`. Screenshots: `$CLAUDE_JOB_DIR/tmp/roar-qa/shots/` and `…/crops/`.

## Coverage

| Route / component | State | Cells run | Cells passed | Failed | Not applicable (reason) |
|---|---|---|---|---|---|
| BrowserPane — empty | light, dark, 1920/1440/1280/1024/760 | 8 shots, axe, contrast, layout | 8 | 0 | — |
| BrowserPane — page loaded | light, dark | shot, axe, contrast, layout | 4 | 0 | — |
| Address bar suggestions | open list, light, dark | shot, axe, combobox semantics | 4 | 0 | — |
| Browser menu / viewport menu | open, light, dark | shot, axe, contrast | 6 | 0 | — |
| Phone viewport (390×844) | light, dark, in-pane emulation | shot (pane + window), native-view probe | 6 | 0 | Real iPhone — desktop app, no iOS target (see below) |
| Inspector — Console | populated, filtered to Errors, light, dark | shot, axe, contrast, targets, segmented semantics | 8 | 0 | — |
| Inspector — Network | rows, row selected, light, dark | shot, axe, contrast, targets, keyboard | 8 | 0 | — |
| Inspector — Design | empty, element selected, light, dark | shot, axe, contrast | 6 | 0 | — |
| Annotator | open over page, light, dark | shot, contrast, radiogroup keyboard | 4 | 0 | — |
| Settings → Browser | profiles, custom program, missing executable | shot, axe, contrast, radiogroup keyboard | 4 | 0 | — |
| Dock bottom | light, dark | shot, axe, layout | 4 | 0 | — |
| Tab strip | 8–10 tabs overflowing, keyboard, Delete | shot, axe, layout, behavior | 4 | 0 | — |
| Browser evidence in agent | light, dark | shot, axe, contrast | 4 | 0 | — |
| Approval dialog | light, dark | shot, axe, contrast | 4 | 0 | — |
| Chrome-managed mirror | real Chrome, mirrored JPEG, light, dark | shot, axe, contrast, targets, frame probe | 8 | 0 | — |
| Connection failure | missing executable, settings + pane, light, dark | shot, axe, contrast | 4 | 0 | — |
| App shell | sizes 1920/1440/1280/1024/760, large text, zoom, RTL, forced colors, contrast-more, grayscale | layout, shots, axe, contrast | 17 layout records | 16 | 1 finding (VQ-01) |

## Matrix results

| Dimension | Values run | Result | Evidence |
|---|---|---|---|
| Viewport | 1920×1080, 1440×900, 1280×840 (light + dark), 1024×700, 760×520 (light + dark), in-pane phone 390×844, tablet preset 820×1180 in the viewport menu | Pass except VQ-01. No horizontal document scroll at any size (`horizontalScroll:false`); no element past the viewport; all panes ≥ their declared minimums (browser 319 at the 760 window, review 280+, editor group 360+). At 1024 the review floats (371 px) over the tiles as designed, covering the review slot only — tile and composer measured clear (`paneOverTile 0`, `paneOverComposer 0`) | `shots/45`–`58`, `13`–`18`; `results.json` `layout[]`, `notes[]` |
| Appearance | light, dark, and system theme resolution after the Sidebar fix | Pass. Both themes inspected on every surface; the theme toggle switches reliably after moving the Sidebar from `dataset.theme` to reactive store state | `shots/01`–`12`, `15`–`20`, `31`–`34`, `42`–`43`, `49`–`58`, `71`–`75` |
| Contrast | WCAG 2.2 AA text 4.5:1, large text 3:1, computed over composited ancestor backgrounds | Pass. 29 runs / 576 text runs, 0 below threshold, 0 unknown backgrounds. Strict global minimum 4.80 (light Console error badge, 10 px/600, measured composited), dark minimum 5.37. Pre-fix token failures were found and corrected | `results.json` `contrast[]`; table below |
| Forced colors | Chromium `forcedColors: active` | Pass. Media query matches; controls adopt system colours; selected tab keeps a visible non-colour indicator (border/box-shadow probe); axe 0 violations | `shots/59`–`60`; behavior `forced-colors-selected` |
| Reduced motion | `prefers-reduced-motion: reduce` | Pass. Media query matches; transition durations collapse from 0.15 s to ≈1e-05 s; no layout shift or hidden content | checks `reduced motion *`; behavior `forced-colors-selected` captured under the same emulation |
| Text size | Message text size 130 % (in-app slider) | Pass. No clipping: the Draft start screen was switched to `my-auto` + `pt-5` so a short tile scrolls instead of clipping its top; no horizontal scroll; axe 0 violations | `shots/44`; `layout[] large-text-light` |
| RTL | `dir="rtl"` exploratory | Pass for overflow (no horizontal scroll; sidebar moves to the right edge, browser dock to the left). Exploratory only — the product ships LTR | `shots/69`–`70`; check `RTL layout has no horizontal overflow` |
| Grayscale | `filter: grayscale(1)` | Pass. State remains distinguishable by shape, labels and the selected-tab border, not by hue alone | `shots/63`–`64` |
| Browsers | Chromium 156 (Electron 45.3.3) and the managed real Chrome (mirror path) | Chromium pass. WebKit N/A — the renderer requires the `window.roar` preload bridge (`src/renderer/src/lib/utils.ts:3`, `export const api = window.roar`), so there is no web build Playwright WebKit could load; Playwright WebKit is also not the app runtime. Firefox N/A for the same reason | `results.json` `meta`; `shots/71`–`72` |

## Real-device pass (record separately from emulation)

| Device and OS | Safari version | Check | Result | Evidence |
|---|---|---|---|---|
| — | — | — | N/A | The product is a desktop Electron application; it has no iOS or mobile web target, so there is no device to test and no Safari to drive. The phone behaviour that ships is the in-pane 390×844 viewport in the managed browser, which was tested (below) |

In-pane phone viewport (emulation, not a device): `Emulation.setDeviceMetricsOverride` inside the managed Chrome tab, page area 390×844 in a 319 px pane. Verified: the mirror renders the mobile layout (viewport menu shows Phone 390×844 selected), the native page view stays at the window size (1280×840 — emulation is inside the tab, not an app window resize), scrolling and the tab strip stay usable at the pane width. Evidence `shots/13`–`18`, behavior `native-views`.

## Adaptive Dark Mode

Declared posture: N/A for this runtime. `color-scheme` is declared per theme (`styles.css:36` dark, `:66` light) and the app follows the system theme through the `system` setting; there is no Safari build, so Safari 27.3's Adaptive Dark Mode does not apply.
Safari build: none (Electron).
Observed result: light and dark rendered on every surface; no flash-of-wrong-theme observed in the captures; toggle reliability fixed (Sidebar reads the store, not `dataset.theme`).

## Automated accessibility

| Tool | Routes | Violations | Triage |
|---|---|---|---|
| axe-core 4.10.3, tags `wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa`, `resultTypes: ['violations']` | empty, page, suggestions, browser menu, viewport menu, console, network, network detail, design empty/selected, annotator, settings, dock bottom, agent evidence, approval, large text, sizes 1920–760, forced colors, contrast-more, zoom 1.5/2, chrome mirror, connection-failed settings — 43 runs | 0 | No triage required |
| Unit tests (`npm test`) | whole repo | — | 43 files, 605 passed, 1 skipped |
| Manual keyboard walk (`focus-walk`) | browser pane toolbar, inspector tabs, resizer, annotator, settings | — | Every focused control reported a visible outline (2–3 px solid, accent or fg); see findings VQ-06/VQ-07 |
| Target size (2.5.8, 24×24 CSS px) | all browser surfaces | — | All toolbar controls 28×28, swatches 24×24, tab close affordances 24×24; one 7 px resizer strip under 24 px on one axis (VQ-03) |

## Contrast

Measured minima per run (`results.json` `contrast[]`, composited over ancestors, alpha-aware):

| Run / pair | Ratio | Min | Result |
|---|---|---|---|
| empty / body text, light | 5.24 | 4.5 | Pass |
| empty / body text, dark | 6.82 | 4.5 | Pass |
| suggestions, light / dark | 6.09 / 6.11 | 4.5 | Pass |
| browser menu, light / dark | 5.09 / 5.66 | 4.5 | Pass |
| console, light (10 px/600 "3" badge on `danger-soft`) / dark | 4.80 / 5.37 | 4.5 | Pass — lowest measured pair in the run |
| network, light / dark | 5.63 / 6.49 | 4.5 | Pass |
| network detail, light / dark | 5.46 / 5.72 | 4.5 | Pass |
| design empty + selected, light / dark | 5.24 / 6.11–6.49 | 4.5 | Pass |
| annotator, light / dark | 5.24 / 6.11 | 4.5 | Pass |
| settings → browser, light / dark | 4.90 / 5.91 | 4.5 | Pass |
| agent evidence, light / dark | 5.24 / 6.49 | 4.5 | Pass |
| approval dialog, light / dark | 6.41 / 6.11 | 4.5 | Pass |
| chrome mirror, light / dark | 5.09 / 5.66 | 4.5 | Pass |
| connection-failed settings, light | 6.41 | 4.5 | Pass |

Token pairs (computed from `styles.css`; fixes at `styles.css:47-49`, `:75-79`, `:98-105`):

| Pair | Ratio | Min | Result |
|---|---|---|---|
| light `fg` #1c1b1f / bg #faf9f6 | 16.27 | 4.5 | Pass |
| light `fg` / surface #f2f0ec | 15.05 | 4.5 | Pass |
| light `fg-muted` #4f4e56 / bg (was #5c5b63) | 7.80 | 4.5 | Pass |
| light `fg-muted` / surface | 7.22 | 4.5 | Pass |
| light `fg-subtle` #5f5e65 / bg (was #8c8b93 → 3.20) | 6.09 | 4.5 | Pass — fixed |
| light `fg-subtle` / surface (was 2.96) | 5.63 | 4.5 | Pass — fixed |
| light `danger` #a32424 / bg (was #d43c3c → 4.42) | 7.04 | 4.5 | Pass — fixed |
| light `ok` #127a3a / #f3f3f3 (was #16a34a → 2.97) | 4.89 | 4.5 | Pass — fixed |
| dark `fg` #ececf0 / bg #0f0f11 | 16.25 | 4.5 | Pass |
| dark `fg-muted` #a3a3ad / bg | 7.66 | 4.5 | Pass |
| dark `fg-subtle` #9999a8 / bg (was #6d6d78 → 3.75) | 6.82 | 4.5 | Pass — fixed |
| dark `fg-subtle` / surface (was 3.57) | 6.49 | 4.5 | Pass — fixed |
| dark `danger` #ff8c8c / bg (was #ff6b6b) | 8.55 | 4.5 | Pass |
| dark `ok` #4ade80 / bg | 10.99 | 4.5 | Pass |
| light `accent-fg` #fff on each accent | 5.17 (blue) – 5.72 (violet) | 4.5 | Pass |
| dark `accent-fg` #17120a on each accent | 6.84 (violet) – 10.27 (green) | 4.5 | Pass |

Computed translucent pair not used by in-scope browser text (reported, not harness-measured): `text-accent` over `bg-accent-soft` in the light theme is 4.06 (amber on bg), 3.80 (amber on surface), 4.29 (amber on elevated); blue 4.01/3.72/4.20, green 4.19/3.89/4.39, coral 4.35/4.04/4.56, violet 4.39/4.07/4.60. In the browser surfaces this pair was removed where it carried text (drop zones and split hints use `text-fg`); outside the browser feature it is used by `Composer.tsx:138` PersonaChip, `FileReview` note badges and `SessionView` icon chrome — outside this change's scope and routed to `color-and-theming`. Dark theme equivalents are 4.95–8.05.

## Findings

| ID | Location | Observation | Severity | Owner skill |
|---|---|---|---|---|
| VQ-01 | `browser/BrowserDock.tsx:56-86` with `agents/AgentsWorkbench.tsx:283-315`, measured 760×520 and 640×420 (zoom 2) | Residual, open. A right-docked browser at the window minimum with the sidebar expanded floats over the workbench: at 760×520 the pane is 319 px wide (x 441–760) and covers 288 of the composer's 435 px (x 294–729); the send button (x 689–721) lies under the pane once scrolled into view (before scrolling it is below the fold at y 562–594 in a 520 px window). At 200 % zoom (inner 640×420) the send button is fully covered (`sendCovered: true`). Typing still works in the uncovered 147 px; pressing Ctrl+B to collapse the sidebar widens the dock to 760 and yields overlap 0 (pane 375, tile 379, composer 327), and closing the browser restores the whole dock. This comes from the pane's own 320 px minimum plus a 272 px sidebar in a 760 px window — the floating rule caps the pane at half the dock but still overlays the tile. Fixing it further needs a design decision (auto-collapse the sidebar, or shrink the composer controls) that is outside a QA pass. | Medium | layout-and-responsiveness |
| VQ-02 | `browser/BrowserDock.tsx:56-86`; `agents/AgentsWorkbench.tsx:283-317`; `editor/EditorWorkbench.tsx:290-330` | Fixed. The dock decided "overlay" from window width only, and the workbenches floated the review/agent pane from `NARROW_WINDOW`; at 1024×700 the workbench then had to float the review over the tile, and the split browser pane covered the composer. Now the dock reserves the room the open review/agent actually needs (`MIN_TILE + DIVIDER + MIN_REVIEW`, `MIN_EDITOR_GROUP + DIVIDER + MIN_AGENT`), the workbenches measure their container with `ResizeObserver` and float the side pane only below both minimums, and the dock floats the browser only when the side pane cannot fit. Verified at 1920/1440/1280: no pane overlaps tile, review or composer (`paneOverTile 0`, `paneOverReview 0`, `paneOverComposer 0`); at 1024 the review floats and the pane covers the review slot only (371 of 379 px) with tile and composer clear. | Fixed (verified) | layout-and-responsiveness |
| VQ-03 | `ui.tsx:538-560` Resizer | Observation, open. The split/resize divider is a 7 px hit strip (553×7 measured), under the 24×24 target size on one axis. It is keyboard operable (`onStep` arrow keys) and resets on double-click, and axe reports no target-size violation because it is not the only way to reach the function (the pane is also toggled from the toolbar/TitleBar). Left as designed; recorded for awareness. | Low | interaction-design |
| VQ-04 | `Composer.tsx:325-330` (shell, measured in the app-shell cell) | Observation, mitigated. The model picker's wrapper `div.min-w-0.shrink` reports `scrollWidth 94 > clientWidth 87` at 1440/1280, large text, zoom 1.5 and RTL (78/87 on the empty state). No element extends past the viewport, and 4× crops of the footer (`crops/crop-composer-1280.png`, `footer-6x-1280.png`) show "mock-gpt ▾" fully legible, so this is a wrapper-level rounding/scrollWidth artifact, not visible clipping. Recorded so a later Composer pass can confirm. | Low | typography-system |
| VQ-05 | `styles.css:152-159`; `ui.tsx:543`; `browser/BrowserPane.tsx:293`; `browser/Inspector.tsx:47,201` | Fixed. Focus was invisible on inputs, textareas and the resizer (`outline: none` on `:focus-visible`, `outline-none` on the Resizer). Removed the suppressions and strengthened the global ring to `2px solid var(--accent)`. Verified by the keyboard walk: every focused control reports a visible outline. | Fixed (verified) | accessibility-engineering |
| VQ-06 | `browser/BrowserPane.tsx` tab strip, `browser/Inspector.tsx` inspector tabs, `agents/ReviewPane.tsx:220-250`, `editor/EditorWorkbench.tsx:196-208` | Fixed. Tablists had no roving tabindex or arrow-key navigation and the close affordances were sub-24 px buttons with duplicate accessible names. Added `tabIndex={active ? 0 : -1}`, ArrowLeft/Right/Home/End in every tablist, `aria-keyshortcuts="Delete"`, Delete closes the focused tab (verified 10 → 9 tabs), `aria-hidden` on pointer-only close affordances, 24 px hit areas, and moved "New tab" out of the scrolling strip so it stays reachable when tabs overflow (scroll 881 > 293, last tab focusable and reachable). | Fixed (verified) | accessibility-engineering |
| VQ-07 | `browser/Annotator.tsx:63-84,178-192`; `settings/BrowserTab.tsx:110-122`; `ui.tsx:57-75,141-150` | Fixed. The annotator's tool and colour groups declared `role="radiogroup"` but behaved as a row of independent buttons (5 tab stops); the colour swatches were 18 px. Added roving tabindex + arrow/Home/End handling to both groups (one tab stop, checked radio focusable), enlarged the swatches to 24 px, and made it a single stop for the settings profile group too. `IconButton` gained `pressed` → `aria-pressed` for true toggles (pick, inspector, viewport); `Segmented` exposes `aria-pressed`. Verified: `radio-tabindex`, `radio-arrows`, `toolbar-toggle-semantics`. | Fixed (verified) | accessibility-engineering |
| VQ-08 | `browser/BrowserPane.tsx:219-310`; `browser/Inspector.tsx:231-246` | Fixed. The address bar had no combobox semantics, and network rows were mouse-only. Added `role="combobox"`, `aria-expanded`, `aria-controls`, `aria-activedescendant`, option ids, `tabIndex={-1}` on options; network rows are focusable with Enter/Space selection and a visible focus background; console output is a `role="log"` region; tab errors are folded into the tab's accessible name instead of a nested label. | Fixed (verified) | accessibility-engineering |
| VQ-09 | `Sidebar.tsx:532-538` | Fixed. The theme toggle read `document.documentElement.dataset.theme` during render, which lagged the store and could latch the toggle on its last value. Now resolves `settings.theme` reactively with a `useMediaQuery('(prefers-color-scheme: dark)')` fallback for `system`. Verified by repeated light/dark captures. | Fixed (verified) | color-and-theming |
| VQ-10 | `SessionView.tsx:30-36`; `styles.css` mirror background; `AgentsWorkbench.tsx:81-84`; `EditorWorkbench.tsx:253` | Fixed. The draft screen clipped its top in a short tile (bottom-docked browser) because it centred with `justify-center` inside a scroll container — now `my-auto` + `pt-5`; the mirror's hardcoded `#202124` background was replaced with the `bg` token so it follows the theme; drag/drop hints that sat as `text-accent` on `accent-soft` now use `text-fg`. | Fixed (verified) | layout-and-responsiveness |
| VQ-11 | `styles.css:47-49,75-79,98-105` | Fixed. Token pairs failed before this pass: light `fg-subtle` 3.20/2.96, dark `fg-subtle` 3.75/3.57, light `danger` 4.42, light `ok` 2.97. Now 6.09/5.63, 6.82/6.49, 7.04, 4.89; light accents darkened so `accent-fg` reaches 5.17–5.72. All 576 measured text runs pass. | Fixed (verified) | color-and-theming |
| VQ-12 | `SessionStatus.tsx:90-92` | Fixed. The session status mark changed on its own without being announced; now `role="status"`. | Fixed | accessibility-engineering |

## Not verified

- **WebKit / Safari**: the renderer has no web build — it imports `window.roar` from the preload bridge (`src/renderer/src/lib/utils.ts:3`) and the app is packaged as Electron only. Playwright's WebKit browser is installed in the cache but would load nothing meaningful, so no WebKit cell was run. This also makes the WEBKIT-ADAPTIVE-DARK check N/A (recorded above).
- **Firefox / other engines**: same reason; the product ships Chromium only.
- **Real iPhone / iPad pass**: no mobile or iOS target exists. Phone behaviour was exercised as in-pane emulation in the managed Chrome tab (390×844 and 820×1180 presets), which is what the feature actually ships; no physical device was used.
- **Screen readers**: no VoiceOver, NVDA or TalkBack session was run (Windows host, no mobile target). Semantics and names were asserted in the DOM and by axe, and keyboard order was walked, but spoken output was not listened to.
- **Translucent-surface contrast beyond `accent-soft`**: only `accent-soft` (`color-mix(… 15%, transparent)`) carries text in the touched surfaces; it was computed both against the three base surfaces and directly. The harness reported 0 samples with an unknown background. Popovers/shadows over page content (`bg-elevated` over the mirror image) do not composite text over the JPEG in the measured tree.
- **Native Chrome window itself** (the real browser UI outside the app): the managed browser opens a real Chrome window; its own chrome was not audited (not our UI). Only the in-app mirror, inspector and agent bridge were checked.
- **Long-running sessions / performance**: frame delivery and the mirror JPEG were verified for correctness (`mirror-frame`), not for frame rate under load.
- **Localisation / translated strings**: RTL was explored with `dir="rtl"` only; no translated copy was available, so text expansion in other languages is untested.
