# Local Device Detailed Design (Windows / macOS / Linux): `attach` Command + Extension Window Gate and Manifest Reporting

> This guide covers the personal device launcher, Pi extension, `.env` and setup scripts.
> For the live protocol and request examples, use the [personal data API](personal-data-api.md). Team devices use the [team API](team-api.md).
> Windows, macOS and Linux default to a hidden Pi RPC process. Optional interactive launchers are described in §3.4.1. The Linux device supervisor can use tmux independently of the Pi launch mode.

## 1. Component Overview

| Component | Location | Action |
|---|---|---|
| `deploy/attach.cjs` | Project `deploy/` | Cross-platform device launcher and session catalog publisher. Windows uses `attach.cmd`. |
| `deploy/start-pi.cmd` | Existing | Reused as the spawn target (unchanged) |
| `.env` / `.env.example` | Project root | Add `PI_REMOTE_ACCOUNT` / `PI_REMOTE_DEVICE_ID` / `PI_REMOTE_DEVICE_NAME` / `PI_REMOTE_PROJECTS` |
| `extension/pi-remote-sync.ts` | Inside Pi | Window gate, `room_register`, `session_changed` hints for the active session and snapshot recovery |

## 2. `.env` Additions (Single Configuration Entry on Device)

```
PI_REMOTE_ACCOUNT=admin
PI_REMOTE_DEVICE_ID=<uuid, generated once and never changed>
PI_REMOTE_DEVICE_NAME=Windows
PI_REMOTE_PROJECTS=D:\pi-myself;D:\work\app
PI_REMOTE_BROWSE_ROOTS=off
```

- Use `off` for exact folders only. For a workspace including subfolders, use `npm run personal -- --workspace="../My project"`. Review the list with `--plan` first. Each command with `--workspace` replaces the list. See [the personal guide](../README.md) for existing installations.
- First-time bootstrap helper: `deploy/attach.cjs --init` generates the local `.env` snippet (uuid + name + default relay) and leaves existing entries untouched.
- `PI_REMOTE_LABEL` is no longer used: session titles fall back along session name -> first message -> workspace name, and the device display name uses `PI_REMOTE_DEVICE_NAME`.

## 3. `attach` Connection Command (`deploy/attach.cjs`)

### 3.1 Command Form

```
node deploy/attach.cjs [project-dir...] [--init]
```

- With no directories the command opens a window only. With directories it also launches a Pi process in each directory.
- `--init` generates the `.env` snippet and exits only when `deviceId` is not yet configured (one-time bootstrap).
- Run the command in the foreground to see connection status. Personal setup also supports automatic attach when Pi starts. `--stop` ends the current window. `--pause` blocks automatic attach for this profile until `--resume`. No duration limit applies.

### 3.2 Lifecycle (What It Does)

```
Startup
 ├─ Read .env (RELAY/TOKEN/ACCOUNT/DEVICE_ID/NAME/PROJECTS)
 │    └─ Missing deviceId -> prompt user to run --init and exit (never fail silently)
 ├─ Write window state file %USERPROFILE%\.pi\agent\remote-attach.json
 │    { deviceId, accountId, relay, startedAt, windowId }
 ├─ Connect to 7001 (role=local + localToken) -> send device_register
 │    └─ Replaced (received device_replaced) -> print "Another window is already open" and exit
 ├─ For each directory argument: spawn a pi instance (§3.4)
 ├─ Status loop (refresh terminal every 5s):
 │    Device connected · N active sessions (observed from room_list/room_register)
 │    · viewer URL http://<relay-host>:7002/
 ├─ Listen for harness_start commands from relay -> §3.5
 └─ Exit (Ctrl+C / manual stop or pause):
      delete state file -> send device_detach (optional for now; disconnect directly) -> close ws -> exit
      (spawned pi processes are NOT killed: they are independent processes, only mirroring stops)
```

### 3.3 Window State File (Single Signal for Extension Gating)

- Path: `%USERPROFILE%\.pi\agent\remote-attach.json` (Windows).
- Contents: `{ deviceId, accountId, relay, startedAt, windowId }`.
- Semantics: the record must belong to a live device window. A user pause blocks auto-attach across restarts.
- The extension watches this file with `fs.watch`: appears -> (re)connect immediately; disappears -> disconnect immediately and stop reconnecting.
- A window stays open until stopped. The extension validates the owner process and reads the adjacent private control file. The legacy expiration field is only used with older launchers.

### 3.4 Launching Pi

The default on Windows, macOS and Linux is `hidden`. The device runs `deploy/run-pi-hidden.cjs` with Pi in RPC mode and waits up to 15 seconds for the room to appear. This startup check places no limit on usage. Managed sessions stay open between replies unless you set **Settings → General → Background execution → Idle auto-stop**. Select **Never auto-stop** to remove an earlier value. An explicit `PI_REMOTE_IDLE_TIMEOUT_MINUTES` takes priority. Set it to `0` to disable the timer.

A new remote launch by folder can carry a temporary `launchId`. Only the first room echoes that value. The browser checks the device, canonical directory and matching launch before sending a waiting draft. A previous generated extension may lack this feature. For a hidden launch, the runner can ask that Pi's RPC connection for its session ID. If it cannot confirm the session, the draft stays with the user. Repeatedly pressing Start during a slow launch should not create duplicate workers.

A private process file under `pi-remote-exit/` tracks a managed worker after startup. A current extension updates the session ID on a switch. Maintenance compares the process record with the device-only instance in the roster and, on Linux, the OS process start time. A different session in the same folder does not establish ownership. A new attach owner can recover matching hidden workers. Tmux adoption also checks the configured workspace. Restart is refused if a tmux session has additional panes or ownership cannot be established.

The following table describes the optional Windows `console` launcher.

| Rule | Value |
|---|---|
| Form | `cmd.exe /c start "" /D "<cwd>" deploy\start-pi.cmd` (`start` opens a new console; `/D` sets working directory) |
| Detached | Yes (`detached:true`, `stdio:"ignore"`, `windowsHide:false`) — parent exit does not affect child pi |
| Environment | Inherits current process environment (`.env` is loaded and injected by `start-pi.cmd`) |
| Online wait | Also arms room-online wait after spawn (default 6000ms): timeout returns `spawn_failed` and releases the directory slot; non-zero exit from `cmd.exe` / `start` likewise releases the slot and reports the failure instead of silently treating it as success |
| Serial | Only one `harness_start` / startup arg is handled at a time (in-command `starting` lock) to prevent concurrent double-launch |
| Dedupe | Before launching, checks whether this cwd already has a process it just spawned (in-memory `spawnedByCwd`) plus the relay's `already_running` pre-check; local process scanning is display-only, not authoritative |
| Directory check | Remote launches require a listed project or a permitted folder under a browse root. Local CLI arguments are separate. |

### 3.4.1 macOS / Linux Launch Rules

| Platform / `PI_REMOTE_LAUNCHER` | Form | Notes |
|---|---|---|
| macOS `terminal` | Write one-shot `<tmp>/pi-remote-*.command` (`0700`, created exclusively with `wx`) -> `open -a <PI_REMOTE_TERMINAL_APP or Terminal> <script>` | First line of the script deletes itself, then `cd -- '<cwd>' && exec /bin/bash '<start-pi.sh>' [--session '<path>']`; all paths use POSIX single-quote escaping. Non-zero `open` exit -> delete script, release slot, log `Launch failed` |
| macOS / Linux `tmux` | `tmux new-session` with a unique name, the project directory and a direct argument vector | Passes process and exit record names to `start-pi.sh`. Credentials supplied only in the parent environment use a one-time private file. On tmux 3.2 or later a failed pane stays available for local inspection. Remote errors include an exit code when available. Pane contents stay local. |
| Linux `terminal` | Unsupported | Logs a warning and uses the default hidden launcher. |

- Missing-tmux hints match the platform/distro: macOS prints `brew install tmux`; Linux detects `apt` / `dnf` / `yum` / `pacman` / `zypper` / `apk` and prints the matching command, falling back to `apt`+`dnf` if undetected (never suggests `brew` on Linux).
- Dangerous characters: Windows still rejects `" & | < > ^ %` and control characters; POSIX rejects only `\0 \r \n` (paths are not parsed by a shell).
- Path comparison: **case-insensitive** on Windows and macOS (default APFS), case-sensitive on Linux; POSIX local paths are passed through `realpath` first (pi's cwd comes from `getcwd()`, so macOS `/tmp` is `/private/tmp`), letting allowlist symlinks match the same directory; session directory names encode the real path to match pi.
- `start-pi.sh`: `.env` parsing matches `parseEnv` in `attach.cjs` (cross-checked in tests), exporting values without executing them; compatible with macOS system bash 3.2; pi lookup order is `PI_REMOTE_PI_BIN` -> `PATH` -> nvm (`~/.nvm/versions/node/*/bin`, newest by version) -> `/opt/homebrew/bin`, `/usr/local/bin`, etc. Because pi is a `#!/usr/bin/env node` script, after finding pi its sibling `node` directory is prepended to `PATH` (both Homebrew and nvm co-locate them), so background tmux sessions and launchd launches work even without `node` in default `PATH`; if symlinked, it follows the link to locate its own `.env`. When `PI_REMOTE_EXIT_FILE` is set it skips `exec`, writing the exit code to disk on normal exit, 127, or signal termination.
- Keep awake (macOS / Linux): while the attach window is open, runs `caffeinate -i -w <attach-pid>` (macOS) or `systemd-inhibit --what=idle:sleep` (Linux, tracking the attach process) to prevent idle sleep — sleeping drops the relay connection and marks the device and all sessions offline on the web. Display sleep and lid-close sleep still work normally; closing the window or force-killing attach releases the inhibitor. The status line shows "Keep awake"; set `PI_REMOTE_KEEP_AWAKE=0` in `.env` to disable. On Linux non-login sessions without polkit permission, `systemd-inhibit` refuses and `attach` prints a single notice line without affecting the connection.
- Platform identifiers: `device_register.platform` / `room_register.platform` are standardized to `windows` / `macos` / `linux` (shared mapping table in attach and extension; relay also normalizes legacy `darwin` to `macos`). Default device names by platform: `Windows` / `Mac` / `Linux`.

### 3.5 Handling `harness_start` (Remote Launch Within Window)

```
Receive command{command:"harness_start", args:{cwd|sessionId}}
 ├─ Validate working directory for new and resumed sessions against projects and active browse roots
 │            sessionId present in local manifest and not deleted (else ack false session_not_found)
 ├─ starting lock: busy -> ack false "Another session is starting, please wait" (no queuing)
 ├─ already_running pre-check: online room exists for cwd (relay may already pre-check) — local checks spawnedByCwd again
 ├─ Start the selected launcher, including --session <path> when resuming
 └─ Report started, already_running or a failure and reason
```

The web UI checks for the room to come online. A startup failure or a retry does not change the idle preference.

### 3.6 Disconnects and Errors

| Case | Behavior |
|---|---|
| Relay unreachable | Exponential backoff reconnect (1s -> 20s); terminal shows `"Reconnecting…"`; **do not delete state file** (window is still open) |
| Replaced | Receive `device_replaced` -> print notice and exit (delete state file) |
| `--stop` or `--pause` | Close this window and respect the selected restart policy |
| pi launch failed | ack `spawn_failed` + reason; window stays open |
| User runs `pi` directly in a terminal | A configured profile can start a background device window. With automatic attach disabled, Pi stays local until you start the window. |

## 4. Extension Changes (`extension/pi-remote-sync.ts`)

### 4.1 Window gate

Starting Pi directly can load the active profile and start the device launcher in the background. Set `PI_REMOTE_AUTO_ATTACH=0` to require a manual window. A user pause stops automatic attach until `--resume`.

```
shouldConnect():
  read attachFile; missing -> false
  invalid, stale or paused -> false
  deviceId mismatches .env -> false (prevents copied state files)
Connect loop (adaptation of existing backoff logic):
  !shouldConnect() -> if connected, close actively + stop reconnecting; otherwise keep waiting
  shouldConnect() && disconnected -> connect immediately (reset backoff)
fs.watch(attachFile directory) -> re-evaluate shouldConnect immediately on change (skip backoff)
```

- Transition switch: `PI_REMOTE_ALWAYS_ONLINE=1` temporarily restores "always connect" (for debugging/migration); unset by default.

### 4.2 `room_register` Extension

Carries `accountId/deviceId/deviceName/platform` (all from `.env`; defaults defined in contract §2.1).

### 4.3 Updating the session list

Only the registered device launcher publishes the catalog. A Pi extension can tell the launcher that its own session has changed. The `session_changed` notice contains device and session IDs. It carries no path, title, text or deletion instruction.

| Event | What happens |
|---|---|
| Connection or requested rescan | The launcher observes the allowed files, sends bounded pages and waits for the relay to confirm them. |
| User message or assistant reply | The extension groups nearby events. It allows up to 250 ms for a user message and four seconds for an ongoing reply before checking whether Pi has appended it. |
| End of a turn or a session change | A 40 ms delay groups related events. A session switch can flush a pending notice for the outgoing session. |
| An update arrives mid-scan | The launcher queues another check. A known session can be rechecked directly. New IDs and large bursts trigger a broader scan. |
| A folder is unreadable or files move during a scan | Keep the previous record until a subsequent observation can confirm the change. |
| Device access changes | The relay retires stale reads and requires requests to use the current access revision. |

See the [catalog transaction and receipt rules](personal-data-api.md) for the conditions under which the relay accepts, replaces or removes records.

### 4.4 `resend_snapshot` Response

On receiving `{type:"resend_snapshot", room}` -> immediately push a fresh `snapshot` (reusing existing `pushSnapshot`, using the room id from the frame).

## 5. Install, update and recover

A full checkout supports `npm run personal -- --plan` to inspect the profile and `npm run personal` to install or update it. For a standalone device kit, run the sync script supplied with that kit. Restart Pi after a successful extension update.

- On Windows use `.\deploy\sync-extension.ps1`. On macOS or Linux use `bash deploy/sync-extension.sh`.
- If setup reports a conflict, inspect the affected files and keep any changes you need. Follow [extension recovery](../deploy/README.md#extension-recovery) before using an explicit replacement option or restoring a private backup.
- Keep the matching launcher, extension and protocol files together when updating a device. Stop the launcher and close Pi before a manual replacement. Preserve the private device state, profile and `.env`.
- To take a computer offline, use `--pause`. To disconnect it permanently, also revoke its registration from **Settings → Devices**. Keep an independent copy of your sessions before removing local files.

## 6. Testing and Acceptance (Local Side)

**Local loop** (relay on `127.0.0.1`, no cloud needed):
1. `attach --init` -> `.env` snippet generated; running a second time does not overwrite.
2. `attach` -> terminal shows connected; device appears in viewer list with `online=true`; with automatic attach disabled, verify that the extension waits for the device window.
3. `attach D:\pi-myself` -> new console launches pi -> room comes online -> viewer sees it and can send messages.
4. Run `attach D:\pi-myself` again -> receives `device_replaced` and exits; the old window's rooms stay with the new owner.
5. Ctrl+C -> state file deleted -> extension disconnects -> device flips to disconnected; pi processes keep running.
6. Leave a window running, pause it with `--pause`, then use `--resume`. Check that each Pi session reappears exactly once.
7. Fake viewer sends `harness_start{cwd}` -> spawns pi in new console; `{sessionId}` -> spawns specified session; two concurrent requests -> second is blocked by `starting` lock.
8. E2E regression: all 72 existing tests pass with the window open.

## 7. File-Level Change List

| File | Change |
|---|---|
| `deploy/attach.cjs` | Launcher CLI, state file, `device_register`, session catalog, process management and cleanup |
| `deploy/attach.cmd` | Windows wrapper: probes `node` (`PATH` -> `where node.exe` -> `%ProgramFiles%\nodejs` / `%LOCALAPPDATA%\Programs\nodejs` / nvm-windows), prints an actionable error and exits 127 if missing; otherwise runs `node "%~dp0attach.cjs" %*`, passing args and exit code through |
| `deploy/start-pi.cmd` | Unchanged (spawn target) |
| `.env.example` | Add 4 variables with comments |
| `extension/pi-remote-sync.ts` | Generated extension. Edit `extension/src/` and rebuild before syncing. |
| `deploy/sync-extension.ps1` | Syncs the active Pi profile and checks for local edits. See [extension recovery](../deploy/README.md#extension-recovery). |

## 8. Boundaries and Red Lines

- The launcher can use locally configured provider credentials to retrieve available models. Keep credentials out of viewer responses, diagnostics and logs. Only return session content for authorized requests in the active device scope.
- Pass launch arguments directly. Check remote working directories against the device’s project and browse-root policy.
- The window is the exposure boundary: when the gate is closed, the extension makes zero connections (does not even retry).
- Windows-specific: console spawn / `%USERPROFILE%` / `.cmd` wrapper; macOS / Linux substitute the launch table in §3.4.1 and `.sh` wrappers, with the same state file path `~/.pi/agent/remote-attach.json`.

## 9. macOS / Linux File List

| File | Role |
|---|---|
| `deploy/start-pi.sh` | Loads `.env` into env vars and runs `exec pi "$@"` (counterpart to `start-pi.cmd`); when `PI_REMOTE_EXIT_FILE` is set, waits for pi in the foreground and writes exit code to disk; supplements `PATH` with `node`, follows symlinks (see §3.4.1) |
| `deploy/attach.sh` | `exec node attach.cjs "$@"` (counterpart to `attach.cmd`); locates `attach.cjs` even when invoked via symlink; if `node` is missing from `PATH`, tries nvm first, then `/opt/homebrew/bin` and `/usr/local/bin` |
| `deploy/sync-extension.sh` | Uses the same extension and profile checks as the PowerShell command. |
| `deploy/deploy-relay.sh` / `deploy-web.sh` | Cloud deployment (the PowerShell and Bash entry points use the same installers) |
| Optional `.env` additions | `PI_REMOTE_LAUNCHER` (`terminal` / `tmux`), `PI_REMOTE_TERMINAL_APP`, `PI_REMOTE_PI_BIN`, `PI_REMOTE_KEEP_AWAKE` (macOS / Linux, default on), `PI_REMOTE_LAUNCH_WAIT_MS` |

New machine: copy project -> `npm install` -> `node deploy/setup.cjs ws://<relay>:7001` -> click "Add device" in the web UI for a pairing code -> `deploy/attach.sh --pair XXXX-XXXX` (exchanges for this machine's own device ID and token, saved to `.env`) -> `deploy/sync-extension.sh` -> `deploy/attach.sh`. For legacy deployments still using the shared token, replace the pairing step with `deploy/attach.sh --init`.
