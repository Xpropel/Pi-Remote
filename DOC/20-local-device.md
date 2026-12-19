# Local Device Detailed Design (Windows / macOS / Linux): `attach` Command + Extension Window Gate and Manifest Reporting

> Scope: everything on the device side (connect command, pi extension, `.env`, scripts).
> Shared conventions for frames and commands are in `DOC/50-protocol-delta.md` and `readyUI/data-interface.md`.
> Originally Windows-only; macOS is now complete (launcher wrapper + spawn modes + path rules, see §3.4.1 and §9), and Linux uses tmux (see `deploy/README.md` for headless Linux server setup, window usage, and ops). The protocol and logic in this document are unchanged across platforms.

## 1. Component Overview

| Component | Location | Action |
|---|---|---|
| `deploy/attach.cjs` | Project `deploy/` | **New**: connection window command (cross-platform Node implementation, Windows wrapper `attach.cmd`) |
| `deploy/start-pi.cmd` | Existing | Reused as the spawn target (unchanged) |
| `.env` / `.env.example` | Project root | Add `PI_REMOTE_ACCOUNT` / `PI_REMOTE_DEVICE_ID` / `PI_REMOTE_DEVICE_NAME` / `PI_REMOTE_PROJECTS` |
| `extension/pi-remote-sync.ts` | Inside pi process | Window gate, extended `room_register` fields, `session_manifest` reporting, `resend_snapshot` response |

## 2. `.env` Additions (Single Configuration Entry on Device)

```
PI_REMOTE_ACCOUNT=admin                    # Fixed to admin for now (defaults to admin)
PI_REMOTE_DEVICE_ID=<uuid, generated once and never changed>
PI_REMOTE_DEVICE_NAME=Windows
PI_REMOTE_PROJECTS=D:\pi-myself;D:\work\app   # Directory allowlist (new/resume sessions can only pick from here)
```

- First-time bootstrap helper: `deploy/attach.cjs --init` generates the local `.env` snippet (uuid + name + default relay) and leaves existing entries untouched.
- `PI_REMOTE_LABEL` is no longer used: session titles fall back along session name -> first message -> workspace name, and the device display name uses `PI_REMOTE_DEVICE_NAME`.

## 3. `attach` Connection Command (`deploy/attach.cjs`)

### 3.1 Command Form

```
pi-remote attach [project-dir...] [--max-hours 12] [--init]
```

- No args = open the window only (do not spawn sessions); with directories = open the window **and** launch one pi instance in each directory (equivalent to running `start-pi.cmd` multiple times).
- `--init` generates the `.env` snippet and exits only when `deviceId` is not yet configured (one-time bootstrap).
- Runs in the foreground; the terminal acts as the status panel; Ctrl+C / closing the terminal / expiry -> clean shutdown.

### 3.2 Lifecycle (What It Does)

```
Startup
 ├─ Read .env (RELAY/TOKEN/ACCOUNT/DEVICE_ID/NAME/PROJECTS)
 │    └─ Missing deviceId -> prompt user to run --init and exit (never fail silently)
 ├─ Write window state file %USERPROFILE%\.pi\agent\remote-attach.json
 │    { deviceId, accountId, relay, startedAt, expiresAt }
 ├─ Connect to 7001 (role=local + localToken) -> send device_register
 │    └─ Replaced (received device_replaced) -> print "Another window is already open" and exit
 ├─ For each directory argument: spawn a pi instance (§3.4)
 ├─ Status loop (refresh terminal every 5s):
 │    Device connected · Remaining xx:xx · N active sessions (observed from room_list/room_register)
 │    · viewer URL http://<relay-host>:7002/
 ├─ Listen for harness_start commands from relay -> §3.5
 └─ Exit (Ctrl+C / expiry / disconnect choice):
      delete state file -> send device_detach (optional for now; disconnect directly) -> close ws -> exit
      (spawned pi processes are NOT killed: they are independent processes, only mirroring stops)
```

### 3.3 Window State File (Single Signal for Extension Gating)

- Path: `%USERPROFILE%\.pi\agent\remote-attach.json` (Windows).
- Contents: `{ deviceId, accountId, relay, startedAt, expiresAt }`.
- Semantics: **exists and not expired = window is open**; `attach` deletes it on exit or expiry.
- The extension watches this file with `fs.watch`: appears -> (re)connect immediately; disappears -> disconnect immediately and stop reconnecting.
- Dual-check expiry: `attach` deletes the file via its local timer when due; the extension also validates `expiresAt` when reading the file (safeguard against clock drift / stale file).

### 3.4 Launching pi (Windows Spawn Rules)

| Rule | Value |
|---|---|
| Form | `cmd.exe /c start "" /D "<cwd>" deploy\start-pi.cmd` (`start` opens a new console; `/D` sets working directory) |
| Detached | Yes (`detached:true`, `stdio:"ignore"`, `windowsHide:false`) — parent exit does not affect child pi |
| Environment | Inherits current process environment (`.env` is loaded and injected by `start-pi.cmd`) |
| Online wait | Also arms room-online wait after spawn (default 6000ms): timeout returns `spawn_failed` and releases the directory slot; non-zero exit from `cmd.exe` / `start` likewise releases the slot and reports the failure instead of silently treating it as success |
| Serial | Only one `harness_start` / startup arg is handled at a time (in-command `starting` lock) to prevent concurrent double-launch |
| Dedupe | Before launching, checks whether this cwd already has a process it just spawned (in-memory `spawnedByCwd`) plus the relay's `already_running` pre-check; local process scanning is display-only, not authoritative |
| Argument injection | **Never** interpolate user input into command lines; directories come only from the `projects` allowlist (validated by `attach`) or local CLI args |

### 3.4.1 macOS / Linux Launch Rules

| Platform / `PI_REMOTE_LAUNCHER` | Form | Notes |
|---|---|---|
| macOS `terminal` (default) | Write one-shot `<tmp>/pi-remote-*.command` (`0700`, created exclusively with `wx`) -> `open -a <PI_REMOTE_TERMINAL_APP or Terminal> <script>` | First line of the script deletes itself, then `cd -- '<cwd>' && exec /bin/bash '<start-pi.sh>' [--session '<path>']`; all paths use POSIX single-quote escaping. Non-zero `open` exit -> delete script, release slot, log `Launch failed` |
| macOS / Linux `tmux` | `tmux new-session -d -s pi-<dir-name>-<rand> -c <cwd> /usr/bin/env PI_REMOTE_EXIT_FILE=<exit-code-file> /bin/bash <start-pi.sh> [--session <path>]`; on tmux >= 3.2 append `; set-option -w -t =<session>: remain-on-exit failed` in the same command | Args are split as argv and executed directly by tmux without `sh -c`; trailing `;` is escaped as `\;`; session name allows only `[A-Za-z0-9_-]`. Missing tmux immediately returns `spawn_failed`; waits for tmux response before returning `started`, and if pi exits within ~1.5s also returns `spawn_failed` (with exit code and last pane line, keeping the failed pane alive); exit code reads pane status first and falls back to the exit-code file if tmux dropped `pane_dead_status` (even after the session closes). Same-cwd / same-session occupancy is checked against live tmux session state. Attach via `tmux ls` / `tmux attach -t …` |
| Linux `terminal` | Unsupported; falls back to tmux and logs a one-time notice in the window | Desktop terminals vary widely; can be added later as needed |

- Missing-tmux hints match the platform/distro: macOS prints `brew install tmux`; Linux detects `apt` / `dnf` / `yum` / `pacman` / `zypper` / `apk` and prints the matching command, falling back to `apt`+`dnf` if undetected (never suggests `brew` on Linux).
- Dangerous characters: Windows still rejects `" & | < > ^ %` and control characters; POSIX rejects only `\0 \r \n` (paths are not parsed by a shell).
- Path comparison: **case-insensitive** on Windows and macOS (default APFS), case-sensitive on Linux; POSIX local paths are passed through `realpath` first (pi's cwd comes from `getcwd()`, so macOS `/tmp` is `/private/tmp`), letting allowlist symlinks match the same directory; session directory names encode the real path to match pi.
- `start-pi.sh`: `.env` parsing matches `parseEnv` in `attach.cjs` (cross-checked in tests), exporting values without executing them; compatible with macOS system bash 3.2; pi lookup order is `PI_REMOTE_PI_BIN` -> `PATH` -> nvm (`~/.nvm/versions/node/*/bin`, newest by version) -> `/opt/homebrew/bin`, `/usr/local/bin`, etc. Because pi is a `#!/usr/bin/env node` script, after finding pi its sibling `node` directory is prepended to `PATH` (both Homebrew and nvm co-locate them), so background tmux sessions and launchd launches work even without `node` in default `PATH`; if symlinked, it follows the link to locate its own `.env`. When `PI_REMOTE_EXIT_FILE` is set it skips `exec`, writing the exit code to disk on normal exit, 127, or signal termination.
- Keep awake (macOS / Linux): while the attach window is open, runs `caffeinate -i -w <attach-pid>` (macOS) or `systemd-inhibit --what=idle:sleep` (Linux, tracking the attach process) to prevent idle sleep — sleeping drops the relay connection and marks the device and all sessions offline on the web. Display sleep and lid-close sleep still work normally; closing the window, expiring, or force-killing attach releases the inhibitor. The status line shows "Keep awake"; set `PI_REMOTE_KEEP_AWAKE=0` in `.env` to disable. On Linux non-login sessions without polkit permission, `systemd-inhibit` refuses and `attach` prints a single notice line without affecting the connection.
- Platform identifiers: `device_register.platform` / `room_register.platform` are standardized to `windows` / `macos` / `linux` (shared mapping table in attach and extension; relay also normalizes legacy `darwin` to `macos`). Default device names by platform: `Windows` / `Mac` / `Linux`.

### 3.5 Handling `harness_start` (Remote Launch Within Window)

```
Receive command{command:"harness_start", args:{cwd|sessionId}}
 ├─ Validate: cwd in projects (else ack false cwd_not_allowed)
 │            sessionId present in local manifest and not deleted (else ack false session_not_found)
 ├─ starting lock: busy -> ack false "Another session is starting, please wait" (no queuing)
 ├─ already_running pre-check: online room exists for cwd (relay may already pre-check) — local checks spawnedByCwd again
 ├─ Launch:
 │    cwd       -> start-pi.cmd (new session)
 │    sessionId -> start-pi.cmd, then extension/local selects session file via --session <path>
 └─ Reply command_result: {ok:true, status:"started"} (does NOT wait for session to come online)
      Failure -> {ok:false, code:"spawn_failed", error:<readable reason>}
```

> `--session <path>` requires the pi CLI to support booting directly into a specified session file (currently `start-pi.cmd` only runs `pi %*`;
> if pi lacks that flag at implementation time, the fallback is "start a new pi and have the extension run `switch_session{sessionPath}`" —
> choose at implementation time; the contract is unchanged).

### 3.6 Disconnects and Errors

| Case | Behavior |
|---|---|
| Relay unreachable | Exponential backoff reconnect (1s -> 20s); terminal shows `"Reconnecting…"`; **do not delete state file** (window is still open) |
| Replaced | Receive `device_replaced` -> print notice and exit (delete state file) |
| `--max-hours` reached | Terminal prints `"Window expired, disconnected"`, delete state file, disconnect, exit |
| pi launch failed | ack `spawn_failed` + reason; window stays open |
| User runs `pi` directly in terminal (no window) | Extension gate is closed -> does not connect to relay (terminal works normally, no mirroring) |

## 4. Extension Changes (`extension/pi-remote-sync.ts`)

### 4.1 Window Gate (Runs Before Everything Else)

```
shouldConnect():
  read attachFile; missing -> false
  JSON.parse failure / expiresAt < now -> false
  deviceId mismatches .env -> false (prevents copied state files)
Connect loop (adaptation of existing backoff logic):
  !shouldConnect() -> if connected, close actively + stop reconnecting; otherwise keep waiting
  shouldConnect() && disconnected -> connect immediately (reset backoff)
fs.watch(attachFile directory) -> re-evaluate shouldConnect immediately on change (skip backoff)
```

- Transition switch: `PI_REMOTE_ALWAYS_ONLINE=1` temporarily restores "always connect" (for debugging/migration); unset by default.

### 4.2 `room_register` Extension

Carries `accountId/deviceId/deviceName/platform` (all from `.env`; defaults defined in contract §2.1).

### 4.3 `session_manifest` Reporting

| Trigger | Payload |
|---|---|
| Connect and bind session | `full:true` full snapshot (`SessionManager.list` + active flag), truncated beyond 200 entries |
| `session_start` (`new`/`resume`/`fork`/`reload`) | Incremental: new session `active:true`, previous active cleared to `false` |
| `set_session_name` / `fork` / `clone` completes | Incremental: affected row |
| `delete_session` succeeds | `removed:[sessionId]` |
| `agent_settled` | Incremental: current active session `updatedAt/messageCount` (throttled >= 60s) |
| Window close / disconnect | Nothing sent (relay reflects it naturally via `room_offline`) |

- Data source: `SessionManager.list` (official API, accurate `messageCount`) + `sm.getSessionFile/getCwd`.
- Strictly **read-only** pi APIs + existing WS sends; no new execution surface.

### 4.4 `resend_snapshot` Response

On receiving `{type:"resend_snapshot", room}` -> immediately push a fresh `snapshot` (reusing existing `pushSnapshot`, using the room id from the frame).

## 5. Install / Upgrade / Init (Windows)

| Scenario | Action |
|---|---|
| New machine | Copy project -> `deploy\attach.cjs --init` (generates `deviceId`/name) -> `deploy\sync-extension.ps1` (installs extension) -> first `attach` |
| Extension upgrade | `sync-extension.ps1` (MD5 verified) -> restart pi (gate logic changes require restart) |
| Command upgrade | Pull updated `deploy/attach.cjs`; takes effect immediately (stateless) |
| Uninstall | Delete `~/.pi/agent/extensions/pi-remote-sync.ts` + `PI_REMOTE_*` entries in `.env` |

## 6. Testing and Acceptance (Local Side)

**Local loop** (relay on `127.0.0.1`, no cloud needed):
1. `attach --init` -> `.env` snippet generated; running a second time does not overwrite.
2. `attach` -> terminal shows connected; device appears in viewer list with `online=true`; **extension does not connect when `attach` is not running** (gate).
3. `attach D:\pi-myself` -> new console launches pi -> room comes online -> viewer sees it and can send messages.
4. Run `attach D:\pi-myself` again -> receives `device_replaced` and exits; the old window's rooms **stay online**.
5. Ctrl+C -> state file deleted -> extension disconnects -> device flips to disconnected; pi processes keep running.
6. `--max-hours 0.02` (~1 minute) -> automatically disconnects on expiry.
7. Fake viewer sends `harness_start{cwd}` -> spawns pi in new console; `{sessionId}` -> spawns specified session; two concurrent requests -> second is blocked by `starting` lock.
8. E2E regression: all 72 existing tests pass with the window open.

## 7. File-Level Change List

| File | Change |
|---|---|
| `deploy/attach.cjs` | New: CLI / state file / `device_register` / status display / spawn / `harness_start` handling / exit cleanup |
| `deploy/attach.cmd` | Windows wrapper: probes `node` (`PATH` -> `where node.exe` -> `%ProgramFiles%\nodejs` / `%LOCALAPPDATA%\Programs\nodejs` / nvm-windows), prints an actionable error and exits 127 if missing; otherwise runs `node "%~dp0attach.cjs" %*`, passing args and exit code through |
| `deploy/start-pi.cmd` | Unchanged (spawn target) |
| `.env.example` | Add 4 variables with comments |
| `extension/pi-remote-sync.ts` | 4 changes in §4 (gate / register / manifest / `resend_snapshot`) |
| `deploy/sync-extension.ps1` | Matches `sync-extension.sh` semantics: never overwrites when target is already symlinked/hardlinked to source; writes temp file then renames; verifies MD5 after sync |

## 8. Boundaries and Red Lines

- The `attach` command **never reads model keys** and never relays session content; it only manages device identity and process launching.
- Never build command lines from web input; directories come strictly from the allowlist.
- The window is the exposure boundary: when the gate is closed, the extension makes zero connections (does not even retry).
- Windows-specific: console spawn / `%USERPROFILE%` / `.cmd` wrapper; macOS / Linux substitute the launch table in §3.4.1 and `.sh` wrappers, with the same state file path `~/.pi/agent/remote-attach.json`.

## 9. macOS / Linux File List

| File | Role |
|---|---|
| `deploy/start-pi.sh` | Loads `.env` into env vars and runs `exec pi "$@"` (counterpart to `start-pi.cmd`); when `PI_REMOTE_EXIT_FILE` is set, waits for pi in the foreground and writes exit code to disk; supplements `PATH` with `node`, follows symlinks (see §3.4.1) |
| `deploy/attach.sh` | `exec node attach.cjs "$@"` (counterpart to `attach.cmd`); locates `attach.cjs` even when invoked via symlink; if `node` is missing from `PATH`, tries nvm first, then `/opt/homebrew/bin` and `/usr/local/bin` |
| `deploy/sync-extension.sh` | Extension sync + MD5 (counterpart to `sync-extension.ps1`); does not overwrite when target is already symlinked to source; leaves no temp file on failure |
| `deploy/deploy-relay.sh` / `deploy-web.sh` | Cloud deployment (counterpart to `.ps1`; remote scripts executed on the server are identical) |
| Optional `.env` additions | `PI_REMOTE_LAUNCHER` (`terminal` / `tmux`), `PI_REMOTE_TERMINAL_APP`, `PI_REMOTE_PI_BIN`, `PI_REMOTE_KEEP_AWAKE` (macOS / Linux, default on), `PI_REMOTE_LAUNCH_WAIT_MS` |

New machine: copy project -> `npm install` -> `node deploy/setup.cjs ws://<relay>:7001` -> click "Add device" in the web UI for a pairing code -> `deploy/attach.sh --pair XXXX-XXXX` (exchanges for this machine's own device ID and token, saved to `.env`) -> `deploy/sync-extension.sh` -> `deploy/attach.sh`. For legacy deployments still using the shared token, replace the pairing step with `deploy/attach.sh --init`.
