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
  <a href="#security-model"><img src="https://img.shields.io/badge/Security-Optional%20E2EE%20%C2%B7%205m%20RAM%20Cache-7C3AED?style=flat-square&logo=letsencrypt&logoColor=white" alt="Security"></a>
  <a href="#core-features"><img src="https://img.shields.io/badge/i18n-6%20Languages-0284C7?style=flat-square&logo=googletranslate&logoColor=white" alt="6 Languages"></a>
</p>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/React%2019-Vite%208-0EA5E9?style=flat-square&logo=react&logoColor=white" alt="React 19 + Vite 8"></a>
  <a href="ui/capacitor.config.ts"><img src="https://img.shields.io/badge/Capacitor-7-119EFF?style=flat-square&logo=capacitor&logoColor=white" alt="Capacitor 7"></a>
  <a href="#how-it-works"><img src="https://img.shields.io/badge/Transport-WebSocket%20v5-F97316?style=flat-square&logo=socketdotio&logoColor=white" alt="WebSocket v5"></a>
</p>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

**Using Pi on your own devices?** [Start on one computer](#quick-start) with a local-only setup. Then [connect your phone](#connect-a-phone-on-trusted-wi-fi), [pause sharing](#stop-or-pause-access) or [troubleshoot an installation](#find-and-repair-a-problem). Personal access has no time limit. A new background session stays open when idle.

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
  <img src="https://img.shields.io/badge/Fluid%20Cloud-Live%20Status-0EA5E9?style=flat-square" alt="Fluid Cloud">
  <img src="https://img.shields.io/badge/Build-Zero%20Docker%20APK-475569?style=flat-square" alt="Zero Docker APK">
</p>

- **Live Updates & Fluid Cloud (Android 16 / API 36)** show progress and signal when Pi needs a reply or confirmation. By default, the lock screen shows only status and progress. In **Settings → Notifications**, you can allow details for the current verified, unencrypted session. Switching sessions or disconnecting turns details off.
- **Background updates** depend on the device’s power settings. In **Settings → Notifications**, use **Request exemption** if you need background updates. This can increase battery use. When an exemption is active, **Battery settings** takes you to Android to change it. The app checks the current setting when you return.
- **Multi-Server Profiles & Deep Links** — Save and switch between multiple relays (LAN, Cloudflare Tunnel, or self-hosted servers), with QR scanning and `pi-remote://` deep links.
- **File downloads** go to `Download/Pi-Remote/` on Android 10 and newer. Earlier versions use the app’s own downloads folder. The app keeps existing files when names collide and shows the saved location. If Pi returns only part of a file or a live conversation, the downloaded name starts with `preview-`. Use the source on your computer for the full contents.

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
# From the repository root with Node.js >= 22.18
npm ci
npm --prefix ui ci

# Build the Android APK with JDK 21, Android SDK 36 and Build Tools 35.0.0
# Local debug output is dist/Pi-Remote-v<version>-android-debug.apk
npm run build:android -- --check
npm run build:android

# To test alongside the main installation, use this debug variant instead
npm run build:android -- --parallel

# Build unsigned iOS IPA on macOS (requires Xcode; pass --simulator for iOS Simulator)
# Output: dist/Pi-Remote-v<version>-ios-unsigned.ipa
npm run build:ios
```

**Upgrading Android.** Keep the old app installed until you have verified the new build. The v2.5.3 debug APK used a different signer from v2.4.0–v2.5.2. Back up your viewer identity and save pending drafts first. Release builds require a pinned certificate. If the original key is unavailable, a separate Parallel app can coexist with the old one. See [Android signing and upgrades](DOC/android-signing.md).

---

## Core Features

- **Real-Time Mirroring & Remote Input** — Output, thinking, tool calls, diffs, and status changes sync live with incremental catch-up after disconnects. Queue or steer follow-up messages while pi is busy.
- **Interactive Q&A & Approvals (`ask_user`)** — Answer model questions (single-select with inline custom input while keeping all options visible, multi-select, confirmations, free text) and tool approval prompts directly from web or mobile, including live hot-reclamation of open local prompts.
- **Remote File Viewer with 5-Minute Ephemeral Cache** — Click Markdown links (`[label](path)`, `file:///...#L10-L20`), inline code paths with line ranges (`bridge.ts:160-170`), or bare file path mentions in model replies — including in archived / unloaded sessions:
  - Line-range jump & highlight, Markdown Preview / Source toggle, animated file loading view, and one-click manual refresh.
  - **In-memory file previews.** The extension can prefetch referenced files up to 512 KiB. Previews expire after five minutes by default. Edits through Pi invalidate the preview. Encrypted rooms skip prefetching. For a fresh copy, open the file while the source computer is connected. Manual requests support up to 5 MiB.
- **Smart Session, Model Picker & Official Context Presets** — Existing sessions automatically resume with their last-used model and thinking level; new sessions use your configured default model. Cursor-style model picker shows context window + thinking level (`1M Max`, `128K High`, `Fast`) with hover-only descriptions and an inline Edit panel (`Context`, `Effort`, `Options`); Settings › Models offers official catalog/family context-window & max-output presets.
- **Unified Cloud Speech-to-Text (STT) & Push-to-Talk** — Relay exposes `/api/stt/{config,test,transcribe}` (supporting binary WAV, JSON base64, and multipart upload) with `0600` masked key storage and pure in-memory audio forwarding. Built-in support for **Alibaba Cloud DashScope** (`qwen3.8-omni-flash`, `qwen3-asr-flash`), **DeepSeek ASR** (`/tools/asr`), and user-defined custom providers (`openai_whisper`, `dashscope_chat_audio`, `deepseek_asr`) managed in Settings › General › Voice Input, paired with universal 16kHz PCM WAV push-to-talk across Web, iOS, and Android.
- **Devices and QR sign-in** — Connect Windows, macOS and Linux hosts to one relay. In **Settings → Device**, pair a Pi host or view the online browsers, phones and tablets for your account. Choose **Add controller device** to share a server address by QR code, link or PNG. The default QR contains only the URL. Choose **One-scan join** to include the viewer token, or explicitly include it in an app link. Share token-bearing images only with trusted recipients. The relay can advertise a configured `PI_REMOTE_PUBLIC_URL`, a temporary `--tunnel` address or an enabled LAN listener.
- **Interactive Shell & Scheduled Tasks** — Built-in interactive PTY shell (including E2EE shell support), remote bash, session tree / fork / clone / compact, inbox notifications, and scheduled messages.
- **6 Languages & Adaptive Themes** — Pi-Remote opens in English by default on desktop, tablet, and mobile. The login page and Settings let you switch to Simplified Chinese, Japanese, Korean, French, or Spanish. Your choice is saved on the device. **Settings → General → Voice input → Dictation language** controls speech recognition independently. **System default** selects the first supported device language and falls back to English. Light, dark, and system themes are available.

---

## How It Works

<p align="center">
  <img src="assets/readme/how-it-works-en.png" alt="How Pi-Remote works" width="100%">
</p>

| Component | Location | Role |
|---|---|---|
| Sync extension | `extension/src/` → `extension/pi-remote-sync.ts` | Runs inside the local `pi` process. Streams session events, executes remote commands, handles interactive prompts, and pre-uploads referenced small files to the relay's 5-min ephemeral RAM cache |
| Device attach daemon | `deploy/attach.cjs` & `deploy/lib/` | Keeps the device reachable, launches new sessions on demand, manages session archives, and serves `get_file` for archived/unloaded sessions inside allowed directories |
| Relay server | `relay/` | Authenticates devices and viewers, routes traffic and maintains the session index. File previews stay in memory. The relay stores operational data and can also store [message history](#stored-sessions-and-recovery). |
| Web UI | `ui/` | Cursor-style desktop, tablet, and mobile interface built with React + Vite |
| Mobile apps | `android/` & `ios/` | Native Capacitor wrappers adding Android 16 Live Updates / Fluid Cloud, iOS Dynamic Island Live Activities, multi-server profiles, and native file export |

For personal clients, see [live synchronization and commands](protocol/relay-sync.md) and [queries and mutations](DOC/personal-data-api.md). The [team API](DOC/team-api.md) has its own sign-in, project permissions and event stream.

---

## Quick Start

Install [Pi](https://github.com/earendil-works/pi) on the computer that will run your sessions. Use Node.js 24 LTS, or a version supported by both Pi-Remote (22.18 or newer) and your Pi release. Pi 1.10.0 requires Node.js 22.19 or newer.

```bash
npm install -g @earendil-works/pi-coding-agent
pi --version
```

**Using Pi Remote with a private group?** Choose **Team** on the sign-in screen and enter the team server address and your own member key. First-time members can redeem an invitation there. See [Set up a private team](DOC/90-private-team-mode.md) for the separate service, first administrator, project grants and recovery. Personal setup remains independent.

This branch uses [WebSocket protocol 5](protocol/v5.json) for personal service and the separate [team HTTP and WebSocket API v2](DOC/team-api.md). Before upgrading, [back up the personal relay](#back-up-a-personal-relay) or [save a private team backup](DOC/90-private-team-mode.md#storage-and-recovery). Use the same release for the service, attach process, Pi extension, workers and web or mobile clients. Older network versions are rejected. Teams use individual member keys and project grants. The [Docker guide](deploy/docker/README.md) includes standalone configurations for both modes.

### Personal setup on this computer

**Installing from a release archive with limited connectivity?** Device and relay archives include the locked `ws` package. Setup checks its SHA-512 digest against `package-lock.json` and installs it offline using a temporary npm cache. Node.js and npm must already be available. Device setup also needs Pi. For a server-only relay archive run `npm run setup:runtime` from the extracted directory. This step leaves service credentials and Pi profiles untouched. A source checkout or a web rebuild can still require registry access.

1. In the Pi-Remote directory run `npm run personal`. It checks Pi, installs the locked relay dependency, prepares the web app, creates local credentials and installs the extension. Device archives include a web build. Setup verifies it against the sources, lockfiles and asset inventory before use. A source checkout or changed bundle triggers a local build. A new installation listens on this computer only.
2. Run `pi` in your project. If this is your first time using Pi, configure your provider in Pi and check that you can send a message there. Pi-Remote uses that session's model. Provider keys stay in Pi.
3. Open the printed address on this computer. Sign in with `viewerToken` from `relay/config.json`. Keep all tokens private. A device token or model API key will not sign you into the web app.
4. Open the running session, send a short message and reload the page. You should see the same reply once.

Use `npm run personal -- --plan` to preview changes or `npm run personal -- --check` for read-only checks of the installed files. Neither command starts the server. If auto-attach is disabled, run `node deploy/attach.cjs` in this directory before starting Pi.

Rerun `npm run personal` after a failed installation. It keeps existing credentials, user preferences and unrelated developer packages. A damaged relay dependency is replaced only after the replacement loads successfully. The prior copy is kept in the reported backup directory. If the installer stopped after verifying the new dependency, leave the `.personal-deps-` folder in place. Setup can finish that step offline after checking the package files and loading the dependency again. If two terminals start setup, let the first finish and retry. The installer checks UI source files, the lockfile and the built assets, including pages loaded on demand. Unchanged installs reuse the current build.

**Keep the data folder private.** The relay can save device and session names, preferences and delivery receipts even with message storage off. Scheduled prompts are saved as plaintext for later delivery. Check [stored sessions and recovery](#stored-sessions-and-recovery) before sharing a backup.

#### Sign in and connect another device

- **Open your sessions on a browser or phone.** Use the viewer address and `viewerToken` from the same installation. A join QR contains a reusable secret. Treat it like a password. Use the URL-only option for screenshots or screen sharing. The default address works on this computer. See the private network instructions below before adding a phone.
- **Add a computer running Pi.** In Settings → Device, choose Add device. Use your administrator viewer identity or enter `adminToken` in this tab. Generate a single-use code and run the displayed command on that computer. Closing the dialog hides the code. To withdraw it, choose **Cancel pairing code**. If you lose the response, reopen the dialog in the same tab and choose **Check previous request**. Personal LAN access opens the viewer channel only.
- **Request approval from the computer.** If the computer can reach the device channel, use `node deploy/attach.cjs --link`. For a local address, click **Open on this computer to approve**. For a private network address, use **Scan QR** or **Paste link** on the personal sign-in screen. In a browser, first choose **Switch server** to see these options. Check the relay address before entering its viewer token. Sign in to review the computer name and both digits. Approval is a separate step. To withdraw a request, use **Cancel request** in the link window or press Ctrl-C in the terminal.
- **Open an encrypted conversation.** Follow Enable viewer identity, enter `adminToken` when prompted and confirm the backup warning. The registration field uses the token once. You can name the viewer at registration. Leave **Administrator** unchecked for ordinary access, or select it to let this viewer manage other viewers and computers. Keep a key-holding computer online during setup. Save a password-protected backup before clearing site data. Where browser identity is unavailable, use HTTPS or the local browser on the computer. Access credentials alone cannot recover encrypted history.
- **Switch or exit.** Use Settings → General → Switch server or Exit in the device hub. Other tabs sharing that sign-in also exit. The server address is retained, and that login’s saved viewer token and temporary administrator access are cleared. This keeps the local identity and encrypted history keys available for the next sign-in. To remove an identity, review the backup warning under Device first.
- **Review browser or app access.** Open Settings → Device → Authorized viewers. If prompted, choose Manage viewers and enter the administrator token for this tab. Choose **Edit** to label a browser or change another viewer’s administrator rights. This affects the personal relay only. Check the name and key fingerprint before changing access. If its registration changes during review, check the refreshed list and confirm again. Revocation disconnects that identity. Copies of messages and keys already saved on the device remain there.
- **Revoke a computer.** Use Device → Revoke and confirm. Check that it goes offline. This stops remote access for its current key and tokens. Local Pi stays running. Revoke does not delete past copies of data or keys.

#### Choose models for new sessions and cycling

In **Settings → Models & sessions**, choose a default for new sessions. Expand a provider to change the models Pi cycles through with **Ctrl+P**. Filtering the list keeps choices from other pages and providers. Leave at least one model selected. To return to all current and future models, choose **Use all available models** and confirm. This clears the saved selection and its rules while keeping the default model and separate thinking settings.

Pi also accepts patterns such as `local/*:high` and short names that can match more than one provider. For those selections, use `/scoped-models` in Pi or edit `enabledModels` in `settings.json` on the computer. The app leaves these rules in place until you explicitly clear them.

#### Review what Pi can do

Open a running conversation and go to **Settings → Approval & execution**. The session policy comes from Pi. Connecting a phone, returning to a tab or opening Settings leaves it unchanged. Review the scope and exempt commands together, then save your changes. Importing older browser preferences only fills in the draft. The separate approval gate switch takes effect immediately in the selected session. If the relay requires an administrator for changes, it checks that permission on each policy, tool selection or gate update. Opening a conversation never sends administrator credentials to the computer.

If someone saves another change first, read the latest policy and compare it with your draft before saving again. Reconnecting to the same running session keeps its settings. When Pi switches sessions, temporary command exemptions are cleared. A read-only scope stays read-only and full access returns to workspace scope.

#### Choose where new sessions can start

By default the project list includes the Pi Remote checkout and the folder picker can browse your home directory. To choose different folders, run these commands in the checkout. Replace the example path with an existing folder. For an existing installation, stop sharing and any separately running relay before applying the change.

```sh
npm run personal -- --plan --workspace="../My project"
npm run personal -- --workspace="../My project"
```

- A semicolon separates projects in the device configuration. If the installation folder contains a semicolon or ends in a space, choose a different project with `--workspace` before installing. For a move, choose a destination that keeps each project path intact.
- Each `--workspace` adds a folder to the **replacement list** for this command. Repeat it for up to eight folders. The browser can open their subfolders. Relative paths start at the checkout. Run the preview first.
- Add `--projects-only` to allow starts only in the exact folders. With no `--workspace`, `npm run personal -- --projects-only` keeps the current project list and switches off folder browsing.
- These settings govern folder browsing and remote launches. An already running Pi session, its tools and the session library have their own access. Keep viewer credentials private. The diagnostics report folder counts without exposing paths.

The folder browser lets you switch roots. Large folders use pages of up to 500 entries. If a folder disappears, retry opens that same folder. You can also select a different root or return to the last folder.

If a **tmux** session stays offline on first launch, look for a prompt on the computer running Pi. The web app can show an attach command for the exact session. Run it on that computer, check the folder and decide whether you trust it. In tmux, press `Ctrl+b`, release both keys, then press `d` to detach without stopping Pi. Check the conversation before sending a waiting draft again.

**Working in two tabs.** An untouched editor can pick up the shared draft for the same conversation. If the tabs contain different edits, the page that detects the conflict keeps its version in that tab and displays a notice. Finish or copy that version before closing the tab, signing out or clearing local caches. If the browser reports an outage, queued texts wait for a fresh sign-in. Check the conversation before retrying a message whose delivery is uncertain.

#### Stop or pause access

Personal connections have no time limit. The older `--max-hours` option is accepted and ignored, including in existing startup scripts. The Mac login agent no longer sets a duration. Pairing codes and unanswered network requests still expire.

Hidden Pi sessions also keep running after a reply by default. To reclaim memory when idle, use **Settings → General → Background execution → Idle auto-stop**. Choose **Never auto-stop** to disable a previous setting. An explicit `PI_REMOTE_IDLE_TIMEOUT_MINUTES` on the computer takes priority. Use `0` to disable that timer. Changing this preference does not close the relay or a terminal you opened yourself.

| Intent | In the Pi Remote folder | Result |
| --- | --- | --- |
| Stop the current window | `node deploy/attach.cjs --stop` | Existing Pi processes stay offline until a new Pi starts or you resume |
| Stay offline across launches | `node deploy/attach.cjs --pause` or `/pi-remote offline` in Pi | Pauses sharing for this profile, including other projects |
| Allow automatic connections again | `node deploy/attach.cjs --resume` or `/pi-remote online` in Pi | Open Pi processes can reconnect. Manual mode still requires a foreground attach window |

These controls apply to the selected Pi profile. They leave the local Pi processes running. Starting a foreground attach window explicitly also resumes access. A separate relay started outside the attach window stays under its owner's control.

#### Find and repair a problem

Run `npm run personal -- --diagnose` from this directory. It works before the first install, checks Pi in a temporary profile and examines the installed files, model selection, local configuration, startup state and both listeners. It does not start a service, send a prompt or upload a report. A saved default model does not guarantee that the provider will respond.

1. If the check finds missing sources, a different Pi profile or inconsistent credentials, resolve those first. Preserve the original files. Never generate new credentials over an existing installation.
2. For damaged dependencies, web assets or an outdated extension, run `npm run personal` and restart Pi. A stopped service is normal before starting Pi. Check for a manual pause if it stays offline.
3. Run the diagnostic again. Send a short message in Pi and confirm a reply in the browser.

A successful `/healthz` response means the relay is running. If the computer list suddenly looks empty, run `npm run personal -- --diagnose`. The local check distinguishes an empty list from an unreadable one (`device_list_unavailable`). Keep the original records and check the data folder before pairing again. Repeat the check after restoring access.

For help, use `npm run --silent personal -- --diagnose --json` to print a summary. Exit code 1 means a blocking issue, 0 means no blocking issues. From the browser, use **Settings → About → Export diagnostics** or **Settings → Device → Diagnostics → Copy diagnostics**. Review the summary before sharing. Names, identifiers, paths, raw logs, credentials and message text are omitted. Local screens, raw log files and the detailed device command `node deploy/attach.cjs --doctor` can contain private information.

#### Memory during long sessions

If diagnostics report that recent messages exceed the cache target, close unused projects and check for storage warnings. Active conversations can continue. Pi Remote keeps unsaved data in memory and never enables transcript storage automatically. Keep the Pi session files on the computer. The relay cache is temporary.

In `relay/config.json`, `cacheTotalMaxBytes` targets 96 MiB of recent message payloads across rooms, including preloaded history. The relay can reload durable inactive rooms and compress other messages in memory. Data with no safe replacement can exceed the target. Per-room limits and idle cleanup still apply. Set this target to `0` to disable aggregate management. Serialized replies have a separate 32 MiB cache (`snapshotCacheMaxBytes`, `0` disables reuse). These figures exclude other memory used by the process.

#### Stored sessions and recovery

Pi keeps its own session files on the computer. The relay keeps recent messages in memory by default. Reopen the session in Pi with `pi --continue` in the same project, or use `pi --resume` to choose one. Existing session names, device information, preferences and delivery receipts can still be stored on the relay.

**If you chose a custom Pi history folder**, keep `PI_CODING_AGENT_SESSION_DIR` consistent across your terminal and launcher. That variable takes precedence over Pi's `sessionDir`. A relative `sessionDir` is resolved from the project folder. Add the project itself with `--workspace` so the device can find its history. For a shared directory outside the projects, set the location in your own global Pi settings. A setting inside a project cannot expand the device library to an unrelated folder.

When a project's history folder changes, the next computer scan withdraws the previous location from the shared list and clears cached previews and usage. An unreadable project setting suspends that project's history until you fix the setting. Check the original file on the computer. The relay keeps the hidden records and waits for a fresh observation before showing them again.

If reopening fails, confirm which file is open in Pi. Keep the original at its original path and store backup copies outside the active history folder. When two files have the same session ID, Pi Remote may ask you to resolve the ambiguity. Preserve both files until you have checked them.

If you need a separate disk copy of the messages, set `persistTranscripts` to `true` in `relay/config.json` and restart the relay. Check for a `PI_REMOTE_PERSIST_TRANSCRIPTS` override. Protect the data directory and keep the original Pi files. The relay maintains a copy of the current branch, with a default 256 MiB file budget per session and a separate retention policy. The browser normally loads up to 10,000 recent messages or 24 MiB. A short view alone does not mean the original is gone.

- **Registration records cannot be verified.** Run `npm run personal -- --diagnose` to check account records, computer registrations, device credentials and viewer identities separately. Stop the relay before restoring files. Preserve a private copy, including the damaged file. Follow [registration recovery](deploy/README.md#registration-recovery) to avoid reactivating a retired device.
- **Storage retries.** Run `npm run personal -- --diagnose` on the relay computer. It reports delayed reads, pending metadata writes and the number of transcripts awaiting a retry. If writes are pending, keep Pi and the relay running. Check disk space and folder permissions, then repeat the check before restarting. A recovery notice lasts five minutes and shows how long the relay observed the delay. Check recent messages and cancellations in Pi before repeating them.
- **Delivery records are unavailable.** Check the conversation on your computer before sending the same message again. Pi keeps a small recovery copy of recent receipts while it is running. The warning clears when the relay can verify and save them. Check disk space, folder access and any sync client that might replace files while the relay runs. Stop the relay before restoring a backup.
- **Changing the personal account.** Only the configured profile runs its timers. Stop the relay before changing configuration and keep the original account and data directories together. Include the hidden `.pi-remote-profile.json` and `.profiles/` entries in backups. A different profile uses its own transcript directory. Switching back restores the original data and normal missed-run rules apply. A device registered under a different profile cannot join the current one. Check the account before pairing again. If old files have several possible owners the relay leaves them in place. Check the originals in Pi before any migration.
- **The relay history file changed or is missing.** Keep Pi open. Pause any file sync on the relay computer. Preserve both versions. If a sync client temporarily moved the original, let it return to its original path and wait for the warning to clear. Check the latest reply in Pi before closing anything. If the warning stays, save a copy of your work in Pi first. Pending messages have a bounded memory buffer and may be lost on shutdown. Stop the relay before restoring a backup. Only one writer should manage the relay data directory.
- **Saving is delayed.** Check free space and write access for the relay account. Keep Pi running while the relay retries. An interrupted write can lose unflushed data. If the retry buffer fills, confirm the missing messages in Pi.
- **Saving is paused.** Stop the relay before repairing its files. Back up the entire affected directory, including numbered segments. Check the disk and restore missing or damaged files from a verified copy. Restart the relay and reopen the original in Pi. The updated extension can refresh the live view while preserving damaged files. It does not repair missing records on disk.
- **Session at its storage limit.** New replies still reach live viewers. Keep the session in Pi. Start another session or check free space and review `persistMaxRoomBytes` before restarting. Raising the limit does not recover omitted records by itself.

#### Back up a personal relay

Close Pi, run `node deploy/attach.cjs --stop` and stop any separate relay service. Choose a new private directory outside the installation. Its parent must exist. From the Pi Remote directory run the first command and save the printed SHA-256 separately. Replace `SAVED_SHA256` with that value for the other two commands.

```sh
node deploy/personal.cjs --backup=../private-copy
node deploy/personal.cjs --verify-backup=../private-copy --expect=SAVED_SHA256
node deploy/personal.cjs --restore-backup=../private-copy --out=../recovery --expect=SAVED_SHA256
```

If a storage outage may have interrupted a conversation, add `--check-history` to the verification command. It compares message sequences and checkpoint counts inside the copy and prints counts only. If any transcript needs review, keep the backup and check the original conversation in Pi. [History checks and limits](deploy/README.md#check-stored-conversations)

If verification reports pending relay removals, the restored service will finish cleaning up the relay copies on startup. Pi has already confirmed the original removals.

Recovery creates a fresh pair of `accounts/` and `rooms/` directories and leaves your installation unchanged. Keep the backup private even with message persistence off. Save Pi's original session files, configuration, credentials and browser identity backups separately. Review old permissions and pending scheduled messages before using the copy. Follow the [switch and rollback instructions](deploy/README.md#7-backups) or the separate instructions for [Docker](deploy/docker/README.md#back-up-and-restore) and [teams](DOC/90-private-team-mode.md).

#### Preview, hide or delete a session

Choose a device and select **Load older sessions** at the end of the sidebar, phone list or search results. The counter shows how much of that device's library has loaded. Your current selection and search stay open. If you still see a limited list, update the relay, computer launcher, extension and web or mobile client together. Older clients retain their original limit.

To find an older conversation, type a keyword in **Search sessions** and choose **Search older sessions**. This checks the selected device's indexed titles, working directories and unencrypted first-message previews. You can search the index while the computer is offline. Full message search and uncached previews require the computer.

Select an unloaded session to read a preview without starting Pi. Updated clients request the selected preview on demand. Large histories show recent messages and the number omitted. The original Pi file keeps the full conversation and its branches. If a read fails, choose **Retry preview** to read the file again without sending a message. Reconnect an offline computer first.

| Action | What happens | How to reverse it |
| --- | --- | --- |
| Archive | Moves a row to Archive in this browser. Pi and scheduled messages keep running. | Open Archive and choose Unarchive. On a phone, open More first. If automatic archiving is enabled, its interval starts again for this row. |
| Remove from this browser | With **Also delete history when deleting a session** turned off, only the list changes. | In **Settings → Data & privacy**, choose **Show hidden sessions** for this device. |
| Delete the source file | With that setting on, close the target session in Pi first. Check the device, the Trash warning and the number of scheduled messages in the dialog. Deletion cancels those schedules and clears the relay copy. Updated browsers also clear that session’s drafts and queued sends. | If the device moved the file to Trash, restore it to the same project and allow a directory scan. A direct deletion requires your own backup. Restoring the file does not recreate canceled schedules or old queued sends. |

If a Trash move fails, check the file on the device. An incomplete directory scan retains earlier entries. **Relay cleanup is pending** means the device has confirmed removal. Check disk space and permissions on the relay. It retries its own cleanup, including after restart when it saved the pending record. Keep `pending-removals.json` with the account files and avoid sending another delete. Copies in backups or in the system Trash follow your own retention policy.

With the relay stopped, `npm run personal -- --diagnose` checks the selected account’s pending cleanup file without modifying it. If a count appears, check storage and restart the relay to resume cleanup. If the file cannot be verified, keep the original account directory and check permissions and your last verified backup before restarting.

#### A viewer falls behind

The browser may skip intermediate updates on a slow connection. It can catch up on the current response without reloading the session. Very large previews show only part of the text. A stalled viewer reconnects independently. Other viewers and Pi can keep working. If the result of an action is unclear, check it in Pi before repeating it.

The default soft threshold is 1 MiB of buffered data per viewer (`viewerLagBytes`). At the 64 MiB send limit (`viewerMaxBufferBytes`), essential replies can wait in order for up to 3.5 seconds without progress. They have a separate queue of up to 4 MiB or 96 frames per viewer and 32 MiB across viewers. The relay also tracks outstanding sends across viewers, up to 128 MiB at the default settings. The process also needs memory for other work. A snapshot that cannot fit keeps the newest whole messages. Open the session in Pi to see omitted history. Run `npm run personal -- --diagnose` within five minutes to check for stalled viewers or oversized replies.

#### Check a running setup

Run `npm run personal -- --status` to check this installation without starting anything. It verifies both local ports, the served page and its JavaScript entry, the attach window and any extra LAN listener. A stopped system is normal before the first launch. Use `--check` for a deeper check of installed files.

- If a port is busy or belongs to another installation, leave that service running and select two available ports in this copy. If your older Pi Remote relay is still running, close Pi, use `node deploy/attach.cjs --stop` and stop any separately started relay from the matching checkout. Run `npm run personal` and reopen Pi.
- For a missing or damaged page, run `npm run personal` and reload. The relay and Pi can keep working during the web repair. A changed viewer token may require signing in again.

#### Connect a phone on trusted Wi-Fi

Run `npm run personal` first. Close Pi, run `node deploy/attach.cjs --stop` and stop any separately started relay. In the Pi Remote directory run `npm run personal -- --lan`. If multiple private addresses are available, choose the trusted one explicitly, for example `npm run personal -- --lan=192.168.1.15`. Start Pi again, then open **Add controller device** on the computer or run `npm run qr`. A phone on the same network can scan the code. If scanning fails, check the firewall and Wi-Fi client isolation.

- Only the viewer listens on the selected additional address. Device connections stay on loopback. LAN uses unencrypted HTTP. Keep the join code private because it contains a reusable viewer token. To display only an address use `npm run qr -- --url-only`.
- Use `npm run personal -- --local-only` to withdraw that listener, including its connected phones, while keeping the local session. Allow a few seconds. This does not rotate credentials. Stop any separate tunnel or public proxy yourself. Stop an older relay that listens on all interfaces before changing it.
- If the address disappears or the extra port is busy, local access stays available. After a network change, stop the relay and select the address again. Access is tied to an IP, so disable it before leaving a trusted network.
- For a second installation or busy ports, while stopped run `npm run personal -- --ports=7101,7102` to set the device and viewer ports together. Reopen the printed viewer address. Your browser may ask for the viewer token again.

#### Moving an installation or keeping two copies

- For a second independent setup, set `PI_CODING_AGENT_DIR` to a separate absolute directory before installation and in every terminal that runs Pi. Use separate local and viewer ports if both run at once. Pi history, extension settings, logs and attach state follow the selected profile. Set `PI_CODING_AGENT_SESSION_DIR` separately if you previously overrode session storage.
- To move an existing installation on the same computer, close Pi, run `node deploy/attach.cjs --stop` and stop any separate relay. Back up your files. Move the whole directory, including hidden files, `.env`, `relay/config.json`, `data/` and `.personal-web/`. Keep the same Pi profile. In the new directory run `npm run personal -- --relocate`, then `npm run personal -- --check`. Start Pi again.
- Relocation updates the Pi pointer and absolute configuration paths inside the old installation. It preserves keys, opt-outs, external directories and the contents of session files. It requires the old directory to be gone. If interrupted, rerun the relocation command. Keep any `.pi-remote-*.pending` recovery files private. After manual edits, save both versions before reconciling them.
- If setup reports a conflict, check the named environment variable or the separate `pi-remote.env` under your Pi profile. A personal install needs the same identity and server in both Pi and the relay. Back up any existing profile before changing it.

#### Web updates and recovery

- After switching checkouts, run `npm run personal -- --plan` to see whether setup can reuse a verified build. Run `npm run personal` to apply the plan. When the previous build matches the current source, dependencies and protocol, setup can restore it offline. Use `npm run personal -- --rebuild` to force a new build.
- For this web build, npm installs the development tools, platform-specific packages and local command links. Your npm settings stay unchanged. If an existing compiler fails, setup can retry once in a temporary directory. With an empty cache, reconnect to the npm registry and rerun the command. Keep your lockfile and any local packages.
- Keep `.personal-web/`, including `state.json`. If a file list is lost, setup can reconstruct it from a complete saved build or the installed files when every filename and digest matches the recorded release. If an update stops midway, run the same setup command again. For manual edits made after a crash, save your version of the affected file before retrying.
- To restore the previous compatible web release run `npm run personal -- --rollback-web`, then refresh open pages. This only changes the web app. It preserves the relay, Pi, credentials, conversations and unrelated files in `web/`. The restored version stays selected across ordinary reruns until the web sources change or you use `--rebuild`.
- Setup checks the viewer’s protocol before switching builds. An old or unmarked viewer cannot be selected for rollback. Keep the current installation and run `npm run personal -- --rebuild` from matching sources. For a version change, keep the matching software and data backup together.
- The current and previous releases are kept so older pages can open settings during an upgrade. A tab older than that may need a reload. Save any unsent draft before refreshing.

#### Update Pi and the device launcher

- **Choose the right Pi.** If several copies are installed, set `PI_REMOTE_PI_BIN` in `.env` to the executable you want. A relative path starts in the directory containing `.env`. A nonempty file value wins over the same environment variable. A path set only in the shell starts in its working directory. Run `npm run personal -- --plan` to verify the version. Use that executable when you start Pi yourself.
- **Check the target.** In **Settings → Devices**, select the computer and check its version. The Pi update targets the detected global npm installation, including a custom prefix. If the available version changes after confirmation, check the new version before trying again. Host restart and component updates require a supervised launcher.
- **Keep your work.** Finish active requests and answer prompts before restarting. Pi Remote restarts the Pi processes it manages. It can follow a change of session within the same Pi process. If a tmux session also contains other panes, restart Pi manually in its pane. If installation succeeded but a restart failed, check the reported counts and restart only the affected Pi. A terminal you opened yourself remains under your control.
- **A session cannot be verified.** For sessions managed by the current extension, the launcher checks the history file before stopping Pi. Restore access to the original folder and retry. If multiple files have the same ID, keep copies of both and check which one belongs to this project. On Pi 0.76 or later a verified empty session can reopen with its original ID even before the first message creates a history file. Older launchers without session markers may open a new session in the same directory.
- **Recover an interrupted device update.** Keep `.pi-remote-device.pending` private. Let any active update finish. With the original profile, start the same attach command again or run `npm run personal` in a full checkout. A complete update is retained. Partial changes are rolled back unless you independently edited the same files. In that case, save the current copies and compare them to `component-backup/` in the device state directory before retrying. Existing local logs can contain private information.

#### Keep a customized Pi extension

Ordinary installs and verified updates use `npm run personal`. If setup detects an unrecognized or edited extension, it stops before replacing it. Keep your copy if you need its changes.

1. Run `npm run personal -- --plan` and check the Pi profile and the conflicting files. To preview a replacement, run `npm run personal -- --replace-extension --plan`.
2. Only if you want the bundled extension, finish any work, close Pi and the device launcher, then run `npm run personal -- --replace-extension`. On a conflict, setup saves the original files outside the extensions folder before switching. Restart Pi to load the new version.
3. Keep the private backup with its `RESTORE.txt`. See [extension recovery](deploy/README.md#extension-recovery) for restoring a custom version, a device-only install or an interrupted update.

### Manual setup with LAN access

For a separate fresh installation that accepts phones on your trusted LAN, follow these steps. The viewer port is reachable by other devices. Keep viewer credentials private and use a trusted connection.

**1. Initialize local config once (macOS / Linux / Windows):**

```bash
npm install
npm --prefix ui install
npm --prefix ui run build
node deploy/setup.cjs --local --lan   # generates relay/config.json (3 random tokens) + local .env (mode 0600)
```

Without `--lan` the viewer accepts this computer only. With `--lan`, remote bash and shell start disabled. Add `--allow-remote-exec` to enable them. Anyone holding `viewerToken` can then run commands on this computer. Existing `relay/config.json` files keep their settings.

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

Both personal ports now default to this computer. The [Docker template](deploy/docker/README.md) treats a missing or empty `PI_REMOTE_VIEWER_BIND` as `127.0.0.1`. Select the host’s private IPv4 address explicitly to keep LAN access. For a standalone relay, the corresponding setting is `PI_REMOTE_VIEWER_HOST`. See [backup and recovery](deploy/docker/README.md#back-up-and-restore) before upgrading.

### Tailscale private-network mode

If your devices share a Tailscale tailnet, you can keep both relay ports on `127.0.0.1` with zero public ports and let Tailscale handle WireGuard encryption plus trusted HTTPS (browser and mobile voice input work out of the box):

```bash
# Generate a Tailscale-ready personal relay config (loopback + allowLegacyLocal=false)
node deploy/setup.cjs --local --tailscale

# Or start Docker with the Tailscale overlay (from deploy/docker)
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d

# Expose HTTPS privately over your tailnet only
tailscale serve --bg https / http://127.0.0.1:7002
```

- **Pair this computer.** After `--local --tailscale`, run `node deploy/attach.cjs --link` and approve the device in the viewer. Keep `allowLegacyLocal` disabled. The local `--check`, `--status` and `--diagnose` commands report an unpaired profile separately from service availability.
- For cross-machine `pi` hosts over Tailscale, set `"localHost": "tailscale"` (or `PI_REMOTE_LOCAL_HOST=tailscale`) in `relay/config.json` to bind port `7001` only to the detected `100.64.0.0/10` address. `viewerHost: "tailscale"` works the same way.
- `npm run qr` and `npm run personal -- --diagnose` detect `tailscale serve` and warn if public Funnel is enabled (read-only; never prints hostnames/IPs in diagnostics). Tailscale addresses stay separate from plain LAN QR candidates.
- Private team mode (`8443`) supports the same pattern via `"deploymentMode": "tailscale"` and `"publicOrigin": "https://<node>.<tailnet>.ts.net"` in `<team-data-dir>/config.json` (see [team/config.example.json](team/config.example.json)) and `tailscale serve --bg https / http://127.0.0.1:8443`.

---

## Sending and scheduling messages

- **First message.** Select the computer, workspace and model. Pi Remote waits for the computer to identify the new session and confirm the requested model, reasoning level and any Ask only tool restrictions. Opening an existing session places your text in its draft. If a setting is rejected, review the message and settings before trying again. Keep the web app and Pi extension up to date together so the computer can recheck queued messages.
- **Draft recovery.** While a new session is starting, this tab keeps a recovery copy of the submitted text. After a reload, return to New session to review it. Once a session opens, look in that session. Restoring text never sends it automatically.
- **Working on two screens.** If another screen saves a queued edit first, choose **Use new** to load it or **Use mine** to save your version. Retrying a failed image message uses its original images and leaves other draft text alone. If an image is unavailable, attach it again.
- **Delivery status.** Pi can accept a message while it is busy. The queue shows the editable device copy once, even when the browser is still waiting for its receipt. If delivery is unconfirmed, check the session history first. **Retry** opens a review. **Back** keeps the message for later. **Send again** starts a new request that may repeat a task and incur another model charge. Removing a local entry cannot withdraw a request that already reached Pi.
- **One-time messages.** The form shows your local time zone. A skipped clock time cannot be scheduled. For a repeated time, pick the UTC offset. A draft follows the device’s local clock. After the first submission, retrying the unchanged form keeps the original instant, even if the device changes time zones. The relay can deliver up to 15 minutes late if the host returns. An earlier expiry closes that window. For an unconfirmed result, check the original conversation before sending again.
- **Pending.** On the phone home screen or desktop sidebar, open Pending to review questions, errors and unread results. Loading a background tab preserves unread results on updated clients. A visible reply at the bottom of the conversation marks that turn read across devices. A failed clear leaves the reminder available to retry.
- **Task lists.** Large lists show up to 120 rows around the active step. The progress count covers the entire list. Protected sessions share task numbers and coarse status only. Check the original names in Pi.
- **Recurring messages.** While a run waits for delivery, the relay skips missed intervals. The relay must receive a delivery or cancellation receipt before the ten-minute deadline. A receipt at or after the deadline corrects the outcome and leaves the timer stopped. After a restart the relay uses the original receipt time and skips missed runs. Stopping the timer prevents future runs. To withdraw a run that is already queued, cancel that item on the device queue as well.
- **Recovering timers.** If a schedule table cannot be read safely, the relay pauses that account’s timers and retries automatically. If another program replaces a loaded table, a byte-for-byte copy can resume automatically. A different version blocks new sends and saves for that account. Check the storage status and preserve both versions before deciding which to use. To restore a known-good copy, pause the relay first and keep the account directory together, including any `schedules.handoff` file. It contains temporary random identifiers for a batch of due messages. After an interruption, review any unconfirmed sends in Pi. The same pause applies while the relay checks session deletion records. This protects all rows in a shared schedule file until their destinations can be verified.
- **Restore from backup.** A normal restart keeps active timers. Restoring an older copy through the personal or Docker recovery tool puts its active messages on hold. In the session queue, open **Review**, check Pi for previous deliveries and expand the message. Dismiss it or choose a new time or interval. A reviewed copy starts a new schedule with a new delivery ID. Its old repeat count and expiry do not carry over.
- **Retrying a schedule change.** If dismissal of a restored copy cannot be saved, the message stays on hold. Choose **Retry** to finish removing it. If cancellation of an active timer cannot be saved, retry before restarting the relay. Its last saved schedule could otherwise run again. The relay also retries pending changes when storage recovers.
- **Session copies.** New offline sends and schedules follow the target account, device and session. Old schedules without a device binding still match by room. Review those timers before opening a copied session on another device. Separate installations without a device ID share the same “Unregistered device” identity.
- **Offline text.** Each session can queue 50 messages for the same server, account and device. The browser saves them in IndexedDB for this login. Tabs sharing the login send them in saved order when the selected session is available again. A message keeps its original delivery mode. If a message is **not queued**, it remains in the input box. Check browser storage and send it manually when ready.
- **Upgrading.** Older messages with a known destination migrate on sign-in. For an item without a device, check the current computer and its history, then use **Retry** or **Cancel**. An unreadable old queue is left intact. Finish pending work before changing versions, switching servers or clearing site data.
- **Local data.** Text drafts use local storage and can remain after logout. Image drafts use tab session storage for up to ten sessions. Offline messages with images stay in the composer. Logging out discards this login's queue. If storage is unavailable, a later login can finish cleanup. A failed cancellation keeps a message ID as a precaution. Keep that tab open and check the queue when storage is available again. Use a separate browser profile on a shared computer.
- **Scheduled text.** The relay stores the full plaintext prompt in the account's `schedules.json` to run it later. Lists show a preview. Finished tasks are retained for up to 24 hours before cleanup. The relay checks for an encrypted session or a policy that disallows plaintext both when scheduling and when the task is due.

---

## Security Model

The following settings cover the personal relay. The [team service](DOC/90-private-team-mode.md) uses separate credentials, storage and text-only Pi workers. Its shared history and selected file snapshots are readable by the server operator.

- **Delivery receipts.** Even with transcript storage off, the relay keeps up to 200 recent message IDs, outcomes and timestamps per account, device and session in `data/accounts/<account>/receipts/`. Before forwarding a message with a client ID it stores a digest of the scoped ID and a timestamp in a separate `.sends` file. The check covers the last ten minutes and holds up to 4,096 IDs per session. A full table or a write error prevents new forwards. These files omit message text. Old files are swept at startup and every minute. Deleting the session clears both kinds of records.
- **End-to-end encryption is conditional.** Message contents are encrypted only when the device uses a device key, the relay supports encryption and the account content key has reached the device. Otherwise the session runs in plaintext and the relay operator can read it. The lock beside the session title shows which applies. Session metadata such as titles and times stays readable by the relay. `cryptoPlaintextRooms` in `relay/config.json` defaults to `allow`. Set it to `readonly` or `deny` to restrict plaintext sessions.
- **Separated credentials**: Local extension channel (7001) and viewer channel (7002) use distinct tokens (plus optional Ed25519 device key auth & QR pairing). Secrets and `.env` files are gitignored.
- **Strict path jail & ephemeral-only file relay**: `get_file` is strictly confined to the session's `cwd` (blocking `..` traversal and symlink escapes). The relay's 5-minute file cache stays strictly in memory, is never written to disk, expires automatically after 5 minutes, and is completely bypassed for E2EE encrypted rooms.
- **Connection gating**: A device is only reachable while its attach window / extension is running.
- **Server-only config templates**: Complete operator settings live in [relay/config.example.json](relay/config.example.json) (copied to `relay/config.json`) and [team/config.example.json](team/config.example.json) (`<team-data-dir>/config.json`, or `--config`). Web, iOS, and Android clients cannot override these server settings.
- **Personal permissions.** The `adminToken` is optional. Both `requireAdminForCommands` and `requireAdminForStt` default to `false`. Remote Bash and shell access are enabled by default. Set `allowRemoteBash` and `allowRemoteShell` to `false` to turn them off.
- **Team confirmations.** By default, `requireAdminProof=true` requires your own member key for administrative changes and shared session deletion. Replacing a worker and signing out another device always require your key. See [team access settings](DOC/90-private-team-mode.md).
- **HTTP security headers & CSP**: Static responses, `/healthz`, and `/api/stt/*` emit `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`; static pages use SHA-256 `script-src` hashes for `index.html` inline bootstrap scripts (with optional `cspConnectSrc` / `cspExtraConnectSrc` and `securityHeaders: false` opt-out).
- **Local shell & `ask_user` toggles**: Disable remote bash with `PI_REMOTE_ALLOW_BASH=0`, interactive PTY shell with `PI_REMOTE_ALLOW_SHELL=0`, or both with `PI_REMOTE_DISABLE_SHELL=1`. Set `PI_REMOTE_ASK_USER=0` to skip registering `ask_user` so a host extension such as `pi-ask-user` stays authoritative (see `.env.example` for the `ctx.ui.custom()` fallback note).
- **Single-user self-hosted design**: Anyone holding your viewer token can interact with your sessions; always protect remote access with Tailscale, a private network, Cloudflare Tunnel, or a TLS reverse proxy.

---

## Development & Verification

Use Node.js 22.18 or later and install both sets of locked dependencies. The full test runner builds temporary web assets and leaves any installed personal page untouched. Add new tests to [test/suite.json](test/suite.json). CI and local runs verify that each test file appears exactly once.

```bash
npm ci
npm --prefix ui ci
npm run check:protocol
npm run check:extension
npm run check:deploy
npm run check:types
npm run check:js
npm run check:tests
npm run test:i18n
npm test
```

`npm run check:js` checks syntax and name resolution across the server and tooling. It also applies strict TypeScript checks to handwritten team modules and the [listed relay and installer modules](scripts/check-js-refs.mjs). Edit team protocol sources in `team/protocol/*.mts` and run `npm run sync:protocol` to update the server and browser copies.

For browser workflows, install Playwright Chromium once. Build the production UI first. This writes to `web/` in the checkout. To reuse that build in the Node suite, run `npm test -- --built-web`.

```bash
npm --prefix ui exec -- playwright install chromium
npm --prefix ui run build
npm --prefix ui run check:browser
npm --prefix ui run test:queue
npm --prefix ui run test:i18n
npm --prefix ui run test:team
```

Use synthetic sessions to measure page refreshes, file reads and roster costs locally.

```bash
node test/labs/viewer-directory.mjs 100 2000
node --expose-gc test/labs/attach-history.mjs --long
node test/labs/relay-interface.mjs
node test/labs/session-window.mjs
node --expose-gc test/labs/relay-archive.mjs 5000 32 64
node --expose-gc test/labs/relay-roster.mjs 250 40
node --expose-gc test/labs/transcript-batches.mjs
```

The viewer directory check counts registry reads with 100 connected identities and 2,000 registrations. The history check follows 18,000 messages through repeated appends, a preview and a rewrite. To compare revisions, run both commands with a second v5 checkout as the last argument. Install its dependencies first. Compare CPU time and peak memory alongside the first and last response times.

The transcript batch lab checks that streaming fragments produce the same reply as individual updates. With Chromium installed and the UI built, the two browser labs below measure separate personal and team workloads using disposable loopback services. Compare the same workload on the same machine. Each reports long tasks, frame intervals and input latency over two animation frames. The personal lab also checks the final answer and the unsent draft.

```bash
node test/labs/transcript-browser.mjs --cpu 2 --rows 900 --shape tools --rounds 3
node test/labs/team-browser.mjs --cpu 2 --shape markdown --rounds 3
```

For the personal browser lab, add `--stream list` to exercise 385 formatted items and a final correction, or `--stream terminal` to read an earlier command line while output continues. The terminal trial checks the complete text and the draft, then verifies that scrolling back to the bottom resumes following new output.

After building the UI, run `node test/labs/personal-link.mjs` to approve a computer in Chromium, sign in with the saved device key and cancel a separate request. With Pi installed, `node test/labs/personal-pi.mjs` sends five messages through a local test model. It switches real Pi sessions, clones the latest reply and forks an earlier one, then checks draft recovery, context and usage totals. Both use temporary profiles. The [team checks](DOC/team-api.md#storage-and-verification) cover shared sessions, permissions and long conversations.

To exercise both packaged applications on Linux, install Pi, Chromium for Playwright and the `zip` and `unzip` tools. The optional check installs a device copy in a temporary home and starts Pi. It verifies that the installed extension starts the personal relay, then enrolls a separate team worker with the packaged server. Each browser session sends one request to a local test model. The standard archive check runs without Pi when you omit `--with-pi`.

```bash
npm run package:release
node test/labs/release.mjs --with-pi
```

For repeatable ZIPs, build the same Git index and commit with the same Node, Vite and ZIP tool versions. The packager uses the commit time in UTC and the executable bits from Git. To choose a different timestamp, set `SOURCE_DATE_EPOCH` to whole Unix seconds. ZIP rounds down to even seconds and uses 1980 for earlier dates.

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

- [Personal data API, upgrades and verification](DOC/personal-data-api.md)
- [Team data API and database upgrade notes](DOC/team-api.md)
- Deployment & troubleshooting: [deploy/README.md](deploy/README.md)
- Docker Compose deployment: [deploy/docker/README.md](deploy/docker/README.md)
- Server-only relay config template: [relay/config.example.json](relay/config.example.json)
- Private team mode & config template: [DOC/90-private-team-mode.md](DOC/90-private-team-mode.md), [team/config.example.json](team/config.example.json)
- UI development: [ui/README.md](ui/README.md)
- [Personal synchronization and commands](protocol/relay-sync.md)
- [Historical Pi capability inventory](readyUI/pi-interface-inventory.md)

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
