# ui: Pi-Remote Web Client

React 19 + TypeScript + Vite 8 + Tailwind CSS 4. Build output is written to `web/` at the repository root and served on port 7002 by the relay (see root README).
The UI design is based on a replica of the Cursor 3 Agents Window (`--cw-*` tokens) plus Pi-Remote's own components (`--cw-pi-*`).

## Interface languages

The product UI supports English (`en`) and Simplified Chinese (`zh-CN`).
Change it in **Settings → General → Interface language** on desktop or mobile,
or use the language picker before login. The preference uses the existing
`pi_remote_pi_settings_v2.prefs.language` store; a saved choice wins over the
browser language. Changing language reloads the app so module-level option
lists, notifications and visible labels all agree. Draft persistence is unchanged.

- `src/i18n/en.ts`: English catalog keyed by original source-owned messages.
  Preserve numbered placeholders such as `{0}`; values are inserted as text.
- `src/i18n/locale.ts`: language detection, safe storage reads and cross-tab sync.
- `src/i18n/index.ts`: exact catalog lookup and tagged-template interpolation.
- `i18n-plugin.ts`: TypeScript-syntax-aware Vite transform, enabled for product
  development and production. It wraps cataloged literals, JSX text/attributes,
  templates and corresponding label comparisons. Types, object keys, selectors,
  tagged code templates and developer-gallery fixtures are excluded. Browser
  number formatting and locale-aware sorting follow the selected language.
- New source-owned copy needs an English entry. `npm run test:i18n` at the
  repository root checks catalog coverage, interpolation and transform behavior.
- Relay/session/user text is never scanned or rewritten; original errors can
  still be in the language of the device. The developer gallery and attach CLI
  keep their original language.

Browser regression tests exercise the built UI against a fake WebSocket relay,
with no real credentials or remote commands:

```sh
npm ci
npm --prefix ui ci
npm run test:i18n
cd ui
npx playwright install chromium
npm run test:i18n
```

To use an existing Chromium/Chrome binary, set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to its executable path. Tests cover English
login, desktop/mobile settings, switching both ways, persistence after reload,
and preservation of names received from the relay.

## Entry points

| File | Contents | Included in production bundle |
|---|---|---|
| `index.html` | Product UI; module script is `/src/pi/main.tsx`. The first-frame script synchronously reads theme preference (`localStorage["pi_remote_pi_prefs"].theme`, falling back to legacy key `pi-remote.theme`, then system preference) and writes `<html data-pi-theme>` upfront to avoid light/dark flashing | Yes, `npm run build` → `../web/` |
| `gallery.html` | Developer gallery; script is `/src/pi/dev/main.tsx` | No. Built separately only when `PI_GALLERY=1` |

- `vite.config.ts` has only `index.html` as its production build entry. The relay falls back to `index.html` for extensionless paths, so legacy URLs `/m` and `/b` open this same UI.
- `src/pi/main.tsx` imports stylesheets in this order: `styles/tokens.local.css` → `styles/tokens.css` → `styles/index.css`, then mounts `PiApp`.
- `PiApp` selects the layout by width: ≥ 768 uses the desktop shell (`containers/DesktopApp.tsx`), otherwise phone (`containers/PhoneApp.tsx`). 768-1023 is the tablet tier of the desktop shell: the sidebar collapses by default to a 56px rail and floats over the main content when expanded (collapses on outside click, Esc, or opening a session); the right panel (changes / terminal / files) also floats over the main content without squeezing the conversation column, covering at most half the content area, and closes on clicking empty content area or pressing Esc. Tablet expand/collapse state does not persist to preferences; ≥ 1024 continues to follow the user's desktop choice.
- Relay URL: build-time `VITE_RELAY_URL` takes precedence; otherwise connects to the page's same-origin ws / wss; for non-http(s) pages uses `ws://127.0.0.1:7002` (`wsUrl` in `src/relay/useRelay.ts`). Because the dev server and relay are on different origins, set `VITE_RELAY_URL=ws://127.0.0.1:7002` when connecting to a local relay during development.

## Directory layout

```
ui/
├─ index.html  gallery.html  vite.config.ts  tsconfig*.json
├─ public/                         favicon, pi mark icon
└─ src/
   ├─ pi/                          New UI
   │  ├─ main.tsx  PiApp.tsx       Product entry points
   │  ├─ containers/               Containers: wire up useRelay, pass data and actions to components (DesktopApp, PhoneApp, TranscriptContainer, ComposerContainer, DialogsContainer...)
   │  ├─ model/                    Pure functions (no React / DOM dependency, loaded directly by node --test): transcriptView, composerView, outbox, slashMenu, changesView...
   │  ├─ hooks/                    usePiDevice (layout, keyboard, safe area), usePiUiState, usePiShortcuts, useNow...
   │  ├─ styles/                   Tokens and Tailwind entry (see "Tokens")
   │  └─ dev/                      Developer gallery, used only by gallery.html; product code must not import it (checked by test/pi-structure.test.mjs)
   │     ├─ main.tsx  PiStage.tsx  registry.ts  stage.ts   Gallery routing, stage, screen registry
   │     ├─ screens/{a,b,c,_stress}/   Design screens (one file per screen); underscore-prefixed ones are dev screens
   │     ├─ play/                  Initial state for #/play interactive variants
   │     ├─ LiveRoute.tsx  fakeRelay.ts  fixtures/live/  live/   #/live: real containers + fake relay
   │     └─ fixtures/gallery/  frames/                    Mock data and backdrop frames for the gallery
   ├─ components/
   │  ├─ pi/                       Pi components (props only, never touch relay)
   │  │  ├─ shared/                PiRoot (theme / layout root), PiShell, PiSidebar, PiTopBar, PiOverlay (dialogs / sheets / menus), buttons and controls, pi-theme.css
   │  │  ├─ shell/                 Shell and lists: login, pairing, no-device, session menu, rename / delete, search results, session info card
   │  │  ├─ conversation/          Conversation stream and right panes: PiTranscript, approval card, code block, diff, terminal / changes / files panes, task panel, lightbox
   │  │  └─ composer/              Input area, menus, dialogs, settings: PiComposerDock, slash / @ / model menus, command palette, queue, dialogs, settings pages
   │  ├─ kit/                      Base components copied from the replica (chrome, composer, controls, diff, menu, sidebar, stream, icons)
   │  └─ ui/                       Only streaming-markdown-core.ts remains (pure streaming markdown logic)
   ├─ relay/                       WebSocket client useRelay, sync rules, command channel, device roster, attention, drafts
   ├─ chat/  shell/  mobile/  conversation/   Pure logic and hooks retained from the old UI and imported directly by the new UI (see below)
   └─ lib/                         Small utilities (cn, etc.)
```

- Gallery area codes a / b / c correspond to `components/pi/shell`, `conversation`, and `composer`, respectively. Screen IDs (for example `a/login`) also serve as screenshot filenames, so the gallery keeps these codes.
- Components do not read from relay or storage. Data flows in from containers via props; interactive state toggles go through `PiStaticProvider` (gallery static mode) and `PiLayerProvider` (overlay registration, Esc layering).
- The old UI's components, styles, and pages were removed during the cutover. What remains in `chat/`, `shell/`, `mobile/`, and `conversation/` is pure logic and hooks still used by the new UI, such as `chat/composerMachine.ts` (send lock), `chat/slashCommands.ts`, `chat/composer/faviconBadge.ts` (completion badge), `chat/composer/sound.ts`, `shell/breakpoints.ts` (768 breakpoint and tablet tier), `mobile/useMobileViewport.ts` (keyboard and visual viewport), and `conversation/remoteImage.ts`. Six additional model files (`chat/{entryCopy,optionsKey,thinkingLevels,usageLine}.ts`, `conversation/{attachmentModel,diffModel}.ts`) currently have no UI references and are kept per the implementation plan's retention table for later cleanup.

## Tokens

| File | Source | Rule |
|---|---|---|
| `src/pi/styles/tokens.css` | Official replica tokens, light `:root`, generated by the replica project's `tokens/work/gen.py` | Copy verbatim, do not edit by hand. Never rename published tokens; only add new ones |
| `src/pi/styles/tokens.local.css` | Kit-level supplementary tokens (absent from official set, needed by kit) | Loaded before `tokens.css`, so official variables automatically override them if added later |
| `src/pi/styles/theme.css` | `--cw-*` → Tailwind 4 theme mapping, generated by the replica project's `scripts/gen-theme.mjs` | Do not edit by hand. Usage: `bg-cw-surface`, `text-cw-md`, `rounded-cw-card`, or directly `bg-(--cw-surface)` |
| `src/pi/styles/index.css` | Tailwind entry; imports `theme.css` and `base.css` in order (base styles also copied verbatim from the replica) | `source(none)`, scans only `components/kit`, `components/pi`, and `src/pi` |
| `src/components/pi/shared/pi-theme.css` | Pi's own `--cw-pi-*` variables, plus `--cw-*` overrides for dark theme and phone layout | Imported by `PiRoot` |

- Scope: `PiRoot`'s root node `[data-pi-root]`, mirrored onto `<html>` as `data-pi-theme` and `data-pi-layout` (so portaled menus follow along).
- Light/dark depends solely on `[data-pi-theme="light"|"dark"]`. Phone layout depends solely on `[data-pi-layout="phone"]`.
- Layout type is `PiLayout = "desktop" | "phone"` (`components/pi/shared/viewport.ts`), which is what a component's `viewport` prop accepts. Gallery stage pixel dimensions use a separate type `PiStageSize = "1440x900" | "390x844"`, used only in gallery route `vp=` parameters and stage sizing; `piLayoutOf` is the single conversion site.
- Never write literal color values in components; always use variables. `test/pi-structure.test.mjs` enforces an allowlist that may only shrink.
- Z-index uses only the five `--cw-pi-z-*` tiers: raised 10, popover 30, sheet 40, modal 50, chrome 60. Local stacking inside cards must be registered in `ALLOW` inside `test/pi-p4-base.test.mjs`.
- Product directories must not contain `--cw-ch5-*` (chapter-frame-only variables from the replica).
- The entire dark palette and phone font sizes are inferred values; acceptance checks structure and contrast (the contrast block at the end of `test/design-tokens.test.mjs`).

## Developer gallery

During development: run `npm run dev`, then open `http://localhost:<port>/gallery.html`.

| Route | Contents |
|---|---|
| `#/pi` | Index: lists links per screen, viewport, and theme grouped by area; dev screens are labeled "dev screen" |
| `#/pi/<id>?vp=1440x900\|390x844&theme=light\|dark` | A design screen. The stage sits flush at top-left (0,0) at the exact viewport size; static, used for L1 screenshots |
| `#/play/<id>?vp=...&theme=...` | Interactive version of the same components (Radix, focus, Esc layering), excluded from screenshot diffing. `#/play/overlays` is the overlay-primitive self-test page |
| `#/live/<id>?vp=...&theme=...[&interactive]` | Real container tree + fake relay (`fixtures/live/<id>.ts`), taking the same branch as `PiApp`, used for L2 screenshots. Interactive when `interactive` is set |
| `vp=device` (`#/play`, `#/live`) | Device mode: no fixed stage is drawn; `PiRoot` runs in product mode filling the window, for Chrome device emulation |

- Adding a screen: in `src/pi/dev/screens/<a|b|c>/<id>.tsx`, write `export const piScreen: PiScreenMeta = { id, area, title, themes?, keyboard?, states?, notes? }`, and default-export a component taking `{ viewport, theme }` (`viewport` is layout `"desktop" | "phone"`). `id` must match the filename. The registry auto-registers screens via `import.meta.glob("./screens/**/*.tsx")`.
- Screenshot scripts read the screen manifest from `window.__PI_GALLERY__`. Stage readiness is signaled by `[data-pi-stage="<id>"][data-pi-ready]`.
- Build as a single file openable directly via `file://` (JS inlined into `gallery.html`):
  ```bash
  PI_GALLERY=1 npx vite build --base ./ --outDir dist/gallery --emptyOutDir
  open dist/gallery/gallery.html        # or file://.../ui/dist/gallery/gallery.html#/pi
  ```

## Visual regression

Visual baselines and screenshot diffing tools are not included in this public repository; if needed, build your own screenshot regression suite against `gallery.html` using Playwright.

## Common commands

```bash
cd ui
npm run dev -- --port 5173 --strictPort         # dev server; product page /, gallery /gallery.html#/pi
VITE_RELAY_URL=ws://127.0.0.1:7002 npm run dev  # connect to local relay (npm run relay at repo root)
npx tsc -b                                       # type check (tsconfig.app.json already sets noEmit)
npm run lint                                     # oxlint, must report 0 errors
npm run build                                    # tsc -b + vite build -> ../web/ (directory served by relay)
npm run build -- --outDir dist/build-check --emptyOutDir                    # check build only without touching ../web/
PI_GALLERY=1 npx vite build --base ./ --outDir dist/gallery --emptyOutDir   # single-file gallery build
cd .. && npm test                                # all unit / protocol / source-structure tests (incl. test/pi-*.test.mjs)
```

- Dependencies are installed in `ui/`'s own `node_modules` (`npm ci`). The root `npm ci` installs only the three packages used by the relay and tests.
- Tests import `.ts` files from `ui/src` directly using Node's built-in type stripping, which requires Node ≥ 22.18.
- New test files must be added to `scripts.test` in the root `package.json`.
