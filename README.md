<p align="center">
  <img src="assets/icon/pi-remote-icon-256.png" alt="Pi-Remote icon" width="112">
</p>

<h1 align="center">Pi-Remote</h1>

<p align="center">Multi-device remote control & real-time sync for the <strong>pi</strong> coding agent — across Web, Android, and iOS.</p>

<p align="center">
  <a href="https://github.com/Xpropel/Pi-Remote/tags"><img src="https://img.shields.io/github/v/tag/Xpropel/Pi-Remote?style=flat-square&label=version&logo=git&logoColor=white&color=047abd" alt="Version"></a>
  <a href="https://github.com/Xpropel/Pi-Remote/stargazers"><img src="https://img.shields.io/github/stars/Xpropel/Pi-Remote?style=flat-square&logo=github&color=f59e0b" alt="Stars"></a>
  <a href="https://github.com/Xpropel/Pi-Remote/network/members"><img src="https://img.shields.io/github/forks/Xpropel/Pi-Remote?style=flat-square&logo=github&color=6366f1" alt="Forks"></a>
  <a href="https://github.com/Xpropel/Pi-Remote/commits/main"><img src="https://img.shields.io/github/last-commit/Xpropel/Pi-Remote?style=flat-square&logo=git&logoColor=white&color=10b981" alt="Last Commit"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Xpropel/Pi-Remote?style=flat-square&color=0ea5e9" alt="License"></a>
  <a href="#contributing--community"><img src="https://img.shields.io/badge/PRs-welcome-10b981?style=flat-square&logo=githubsponsors&logoColor=white" alt="PRs Welcome"></a>
</p>

<p align="center">
  <a href="#mobile-apps-android--ios"><img src="https://img.shields.io/badge/Android-Live%20Updates%20%C2%B7%20Fluid%20Cloud-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android App"></a>
  <a href="#mobile-apps-android--ios"><img src="https://img.shields.io/badge/iOS-Dynamic%20Island%20%C2%B7%20SwiftPM-111827?style=flat-square&logo=apple&logoColor=white" alt="iOS App"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Host-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-475569?style=flat-square&logo=gnubash&logoColor=white" alt="Host OS"></a>
  <a href="#security-model"><img src="https://img.shields.io/badge/Security-E2EE%20%C2%B7%205m%20RAM%20Cache-7C3AED?style=flat-square&logo=letsencrypt&logoColor=white" alt="Security"></a>
  <a href="#core-features"><img src="https://img.shields.io/badge/i18n-6%20Languages-0284C7?style=flat-square&logo=googletranslate&logoColor=white" alt="6 Languages"></a>
</p>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/React%2019-Vite%208-0EA5E9?style=flat-square&logo=react&logoColor=white" alt="React 19 + Vite 8"></a>
  <a href="ui/capacitor.config.ts"><img src="https://img.shields.io/badge/Capacitor-7-119EFF?style=flat-square&logo=capacitor&logoColor=white" alt="Capacitor 7"></a>
  <a href="#how-it-works"><img src="https://img.shields.io/badge/Transport-WebSocket%20v4-F97316?style=flat-square&logo=socketdotio&logoColor=white" alt="WebSocket v4"></a>
</p>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

Pi-Remote attaches to a running [pi](https://github.com/earendil-works/pi) session through pi's official extension API. It never modifies pi's source code and never hijacks your terminal. Your session stays in the local pi process on Windows, macOS, or Linux at all times, while your browser, Android app, or iPhone stays synced in real time — letting you read replies, inspect referenced files, answer model questions, switch models, run commands, and launch sessions across multiple machines.

> **Relationship to pi**: Pi-Remote is a companion tool built for [pi](https://github.com/earendil-works/pi), Earendil's terminal coding agent, using pi's official extension API. It is not a fork, variant, or replacement of pi — pi continues running in your local terminal while Pi-Remote adds a remote mirror and control surface.

> [!NOTE]
> **Project Status Notice**: Pi-Remote is under active, rapid development and **still has many design flaws, rough edges, and potential bugs** across its architecture, UI/UX, and multi-platform behavior. Everyone is warmly welcome to test it out, report issues via [Issues](https://github.com/Xpropel/Pi-Remote/issues), and submit Pull Requests to help optimize and improve it together!

<p align="center">
  <img src="assets/readme/design-single.png" alt="Pi-Remote Desktop & Mobile UI preview" width="100%">
</p>
<p align="center"><sub>Three-pane desktop workspace with inline diffs, clickable file links, and adaptive light/dark themes on the left; real-time mobile companion on the right.</sub></p>

---

## Mobile Apps (Android & iOS)

Pi-Remote now ships with **native Android and iOS Capacitor apps** alongside the responsive Web UI — bringing live task status right to your phone's Dynamic Island, Lock Screen, and status bar.

<p align="center">
  <img src="assets/readme/mobile-showcase.png" alt="Pi-Remote Mobile Apps — Live Diffs, Multi-Host Control, and Cloud Speech-to-Text" width="100%">
</p>
<p align="center"><sub>Mobile companion views: live code diffs &amp; file viewer, multi-host &amp; remote controller hub, and unified Cloud Speech-to-Text providers.</sub></p>

### Android App (`android/`)

<p>
  <img src="https://img.shields.io/badge/Android%2016-API%2036%20Live%20Updates-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android 16 Live Updates">
  <img src="https://img.shields.io/badge/Fluid%20Cloud-4--Stage%20Capsule-0EA5E9?style=flat-square" alt="Fluid Cloud">
  <img src="https://img.shields.io/badge/Build-Zero%20Docker%20APK-475569?style=flat-square" alt="Zero Docker APK">
</p>

- **Live Updates & Fluid Cloud (Android 16 / API 36)** — Live status capsule (`Working` / `Thinking` / `Running` / `Worked`), 3-node task progress cards, live thinking preview, provider brand badges, and background keep-alive settings to prevent OS throttling.
- **Multi-Server Profiles & Deep Links** — Save and switch between multiple relays (LAN, Cloudflare Tunnel, or self-hosted servers), with QR scanning and `pi-remote://` deep links.
- **Native File Downloads** — Files opened from model replies can be saved straight to `Download/Pi-Remote/` via the built-in `PiFileSaverPlugin`.

### iOS App (`ios/`)

<p>
  <img src="https://img.shields.io/badge/iOS-ActivityKit%20%C2%B7%20Dynamic%20Island-111827?style=flat-square&logo=apple&logoColor=white" alt="iOS Dynamic Island">
  <img src="https://img.shields.io/badge/Packaging-SwiftPM%20%C2%B7%20Zero%20CocoaPods-F05138?style=flat-square&logo=swift&logoColor=white" alt="SwiftPM">
  <img src="https://img.shields.io/badge/Install-Unsigned%20IPA%20%C2%B7%20Sideload%20Ready-6366F1?style=flat-square" alt="Unsigned IPA">
</p>

- **Dynamic Island & Lock Screen Live Activities** — Powered by `ActivityKit` + `PiLiveActivityExtension` (WidgetKit), showing real-time agent phase, active task progress, thinking snippet, and provider brand icon without unlocking or switching back to the app.
- **Native File Export & Keyboard Polish** — Export remote files through the native iOS share sheet, plus WKWebView keyboard focus/resume polish and full iOS Safari PWA support.
- **Zero CocoaPods & No Paid Developer Account Needed** — Built with Capacitor 7 + SwiftPM (`ios/App/CapApp-SPM`). Produces a clean unsigned `.ipa` ready for SideStore, AltStore, Sideloadly, TrollStore, or direct deployment via Xcode with a free Apple ID.

### Building Mobile Apps Locally (No Docker Required)

```bash
# Prerequisites: Node >= 22.18, UI dependencies installed
npm install
npm --prefix ui install

# Build Android APK (requires JDK 17/21 + Android SDK)
# Output: dist/Pi-Remote-v<version>-android-debug.apk (pass --release for release APK)
npm run build:android

# Build unsigned iOS IPA on macOS (requires Xcode; pass --simulator for iOS Simulator)
# Output: dist/Pi-Remote-v<version>-ios-unsigned.ipa
npm run build:ios
```

---

## Core Features

- **Real-Time Mirroring & Remote Input** — Output, thinking, tool calls, diffs, and status changes sync live with incremental catch-up after disconnects. Queue or steer follow-up messages while pi is busy.
- **Interactive Q&A & Approvals (`ask_user`)** — Answer model questions (single-select with inline custom input while keeping all options visible, multi-select, confirmations, free text) and tool approval prompts directly from web or mobile, including live hot-reclamation of open local prompts.
- **Remote File Viewer with 5-Minute Ephemeral Cache** — Click Markdown links (`[label](path)`, `file:///...#L10-L20`), inline code paths with line ranges (`bridge.ts:160-170`), or bare file path mentions in model replies — including in archived / unloaded sessions:
  - Line-range jump & highlight, Markdown Preview / Source toggle, animated file loading view, and one-click manual refresh.
  - **Zero persistent file storage on the relay**: small referenced files (≤ 512 KB) are pre-uploaded asynchronously to a pure in-memory 5-minute TTL cache on the relay (never written to disk, automatically invalidated after `write`/`edit`, and disabled for E2EE rooms). Once expired (> 5 min), clicking immediately pulls the latest version from your machine (up to 5 MB).
- **Smart Session, Model Picker & Official Context Presets** — Existing sessions automatically resume with their last-used model and thinking level; new sessions use your configured default model. Cursor-style model picker shows context window + thinking level (`1M Max`, `128K High`, `Fast`) with hover-only descriptions and an inline Edit panel (`Context`, `Effort`, `Options`); Settings › Models offers official catalog/family context-window & max-output presets.
- **Unified Cloud Speech-to-Text (STT) & Push-to-Talk** — Relay exposes `/api/stt/{config,test,transcribe}` (supporting binary WAV, JSON base64, and multipart upload) with `0600` masked key storage and pure in-memory audio forwarding. Built-in support for **Alibaba Cloud DashScope** (`qwen3.8-omni-flash`, `qwen3-asr-flash`), **DeepSeek ASR** (`/tools/asr`), and user-defined custom providers (`openai_whisper`, `dashscope_chat_audio`, `deepseek_asr`) managed in Settings › General › Voice Input, paired with universal 16kHz PCM WAV push-to-talk across Web, iOS, and Android.
- **Multi-Device, Remote Controllers & QR Join** — Connect Windows, macOS, and Linux machines to one relay simultaneously. Settings › Devices is organized into two halves: **Pi Hosts** on top (`Add Device` pairing) and **Remote Control Devices** below (live online Web / Phone / Tablet controller counts and roster), with an **Add Control Device** QR share panel (one-scan join link, native App deep link, URL-only mode, copy link, and PNG export; automatically detects configured `PI_REMOTE_PUBLIC_URL`, live `--tunnel` random domains, and LAN IPs). You can also run completely serverless via `setup --local` or `npm run relay:tunnel`.
- **Interactive Shell & Scheduled Tasks** — Built-in interactive PTY shell (including E2EE shell support), remote bash, session tree / fork / clone / compact, inbox notifications, and scheduled messages.
- **6 Languages & Adaptive Themes** — Simplified Chinese, English, Japanese, Korean, French, and Spanish, with light / dark / system themes across desktop, tablet, and mobile.

---

## How It Works

<p align="center">
  <img src="assets/readme/how-it-works-en.png" alt="How Pi-Remote works" width="100%">
</p>

| Component | Location | Role |
|---|---|---|
| Sync extension | `extension/src/` → `extension/pi-remote-sync.ts` | Runs inside the local `pi` process. Streams session events, executes remote commands, handles interactive prompts, and pre-uploads referenced small files to the relay's 5-min ephemeral RAM cache |
| Device attach daemon | `deploy/attach.cjs` & `deploy/lib/` | Keeps the device reachable, launches new sessions on demand, manages session archives, and serves `get_file` for archived/unloaded sessions inside allowed directories |
| Relay server | `relay/` | Lightweight Node WebSocket relay handling auth, routing, device/session index, and a pure-RAM 5-minute ephemeral file cache (no model credentials, no persistent file storage) |
| Web UI | `ui/` | Cursor-style desktop, tablet, and mobile interface built with React + Vite |
| Mobile apps | `android/` & `ios/` | Native Capacitor wrappers adding Android 16 Live Updates / Fluid Cloud, iOS Dynamic Island Live Activities, multi-server profiles, and native file export |

Full wire protocol details: [readyUI/data-interface.md](readyUI/data-interface.md).

---

## Quick Start

**Prerequisite**: Install [pi](https://github.com/earendil-works/pi) first and verify it runs locally (`Node >= 22.18`):

```bash
npm install -g @earendil-works/pi-coding-agent
```

Run locally without a cloud server (with built-in temporary random domain + one-scan mobile QR code — no typing long tunnel URLs or tokens):

**1. Initialize local config once (macOS / Linux / Windows):**

```bash
npm install
node deploy/setup.cjs --local   # generates relay/config.json (3 random tokens) + local .env (mode 0600)
```

**2. Sync the extension once — then just run `pi` directly anywhere:**

```bash
# macOS / Linux:
deploy/sync-extension.sh        # installs extension & writes ~/.pi/agent/pi-remote.json
pi                              # run pi directly in any project — auto-loads .env & brings this host online in the background!
# Optional: interactive foreground window with QR / Cloudflare tunnel:
# deploy/attach.sh --tunnel     # or LAN only: deploy/attach.sh --qr

# Windows (PowerShell):
powershell -ExecutionPolicy Bypass -File deploy\sync-extension.ps1
pi                              # run pi directly in any terminal/folder — auto-connects silently (zero popup window!)
# Optional: check/stop background attach anytime:
# deploy\attach.cmd --status  |  deploy\attach.cmd --stop  (or /pi-remote status | offline inside pi)
```

> **Zero-script auto-online**: After running `sync-extension` once, `~/.pi/agent/pi-remote.json` points the extension at your `.env` and `deploy/attach.cjs`. Whenever you type `pi` in any directory, Pi-Remote automatically loads your `.env`, silently starts `attach` in the background if not already running, and brings both your machine and active session online immediately. Set `PI_REMOTE_AUTO_ATTACH=0` in `.env` if you prefer the strict manual attach-window mode.

**3. Scan on your phone to join**: Scan the terminal QR or the local `127.0.0.1` QR page using the **Android / iOS app ("Scan QR")** or your phone camera (supports both universal `#t=` one-scan join and `pi-remote://` native app deep links). You can also run `npm run relay:tunnel`, `npm run relay:qr`, or `node deploy/qr.cjs <any-temp-url>` anytime (compatible with Cloudflare, ngrok, cpolar, frp, and local Docker).

For production server deployment (systemd, reverse proxy, token management, troubleshooting), see [deploy/README.md](deploy/README.md) or [deploy/docker/README.md](deploy/docker/README.md) (including the Docker `tunnel` profile & QR join flow).

---

## Security Model

- **Separated credentials**: Local extension channel (7001) and viewer channel (7002) use distinct tokens (plus optional Ed25519 device key auth & QR pairing). Secrets and `.env` files are gitignored.
- **Strict path jail & ephemeral-only file relay**: `get_file` is strictly confined to the session's `cwd` (blocking `..` traversal and symlink escapes). The relay's 5-minute file cache stays strictly in memory, is never written to disk, expires automatically after 5 minutes, and is completely bypassed for E2EE encrypted rooms.
- **Connection gating**: A device is only reachable while its attach window / extension is running.
- **Secured-by-default listeners & auth**: Both relay channels bind `127.0.0.1` by default (expose via Tailscale / `tailscale serve` or an explicit host + TLS). Shared `localToken` login is off by default (`allowLegacyLocal: false`); devices authenticate with paired device tokens / Ed25519 keys.
- **Local shell toggles**: Remote bash and the interactive PTY shell are disabled by default; enable them explicitly with `PI_REMOTE_ALLOW_BASH=1` / `PI_REMOTE_ALLOW_SHELL=1`. `PI_REMOTE_DISABLE_SHELL=1` force-disables both.
- **Admin-gated host config**: `settings_set`, model provider writes, MCP server writes and host ops (update/restart) require `adminToken` / `adminSig`; a viewer token alone is rejected. STT provider config writes and `/api/stt/test` are admin-only too.
- **Single-user self-hosted design**: Anyone holding your viewer token can interact with your sessions; always keep access on a private network (Tailscale / WireGuard) or a TLS reverse proxy, never a raw public port.

---

## Development & Verification

```bash
npm install
npm --prefix ui install

npm run build:extension    # assemble extension/pi-remote-sync.ts from extension/src/*.ts
npm run check:extension    # verify extension bundle is up to date
npm run check:js           # static syntax & reference guard for relay/deploy/scripts
npm run check:tests        # verify all test files are registered
npm run test:i18n          # verify 6-language i18n parity
npm test                   # run full unit & protocol test suite
cd ui && npx tsc -b && npm run build
```

---

## Contributing & Community

**Pi-Remote is evolving rapidly — we warmly welcome everyone to help improve and optimize this project together!**

Whether you use Pi-Remote daily on your desktop, test the new **Android** and **iOS** apps on different devices, or have ideas to make remote coding smoother, your contributions make a huge difference:

- **Bug reports & device feedback**: Open an [Issue](https://github.com/Xpropel/Pi-Remote/issues) — feedback on Android Live Updates / Fluid Cloud across ROMs, iOS Dynamic Island / sideloading, network edge cases, and UX rough edges is especially valuable.
- **Pull Requests welcome**: Improvements to mobile native features, UI/UX polish, performance, security hardening, translations, or documentation are all appreciated.
- **Before opening a PR**: Please run `npm test`, `npm run check:extension`, `npm run check:js`, `npm run test:i18n`, and `cd ui && npx tsc -b && npm run build`, and ensure no `.env`, tokens, private keys, or personal session files are included.

If you find Pi-Remote helpful, feel free to star the repo, share ideas in Issues/Discussions, or jump in with a PR — let's build the best remote companion for `pi` together!

---

## Documentation

- Deployment & troubleshooting: [deploy/README.md](deploy/README.md)
- UI development: [ui/README.md](ui/README.md)
- Sync protocol & command specs: [readyUI/data-interface.md](readyUI/data-interface.md)
- Terminal vs. remote capability inventory: [readyUI/pi-interface-inventory.md](readyUI/pi-interface-inventory.md)

## Credits

| Role | Contributor |
| --- | --- |
| Founder | Xpropel |
| UI design | Muse (Meta) |
| Code implementation | DeepSeek |
| Project planning | Claude, ChatGPT |

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Xpropel/Pi-Remote&type=Date)](https://star-history.com/#Xpropel/Pi-Remote&Date)

## License

[MIT](LICENSE)
