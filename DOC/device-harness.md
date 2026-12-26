# Multi-Device Support and Remote PI Launch

> The design history below includes commands from earlier releases. See [personal protocol 5](../protocol/relay-sync.md) and [the data API](personal-data-api.md) for current behavior.

> This document explains the design of devices and connection windows, and why pi does not run on the server. Protocol contracts live in `protocol/` and `readyUI/data-interface.md`; implementation details live in `DOC/10-relay-backend.md` and `DOC/20-local-device.md`.

A personal relay can run on the same computer or on a separate private host. Select a Windows, macOS or Linux device in the web or mobile UI. While it is connected, you can control Pi, open new sessions or resume work on that computer.

## 1. Current behavior

Each device has an ID and may have several Pi sessions. The relay routes device commands to attach and room commands to the Pi extension. A room uses Pi’s session ID. The original session files and model configuration live on the device. See §11 for data that can also be present on the relay.

## 2. Goals

1. Every computer has a stable identity and display name. The web sidebar picks a device first, then sessions on that device.
2. When two machines are both online, web or mobile can control each independently without interference.
3. Personal setup can start the connection automatically when Pi launches. Manual attach also works. The connection has no time limit. Use `--stop` for the current window, or `--pause` to keep the profile offline across launches until `--resume`. Stopping sharing leaves local Pi running.
4. Once launched, existing mirroring, messaging, commands, and incremental sync are reused as-is without redesigning the protocol.

Personal mode has one configured account, defaulting to `admin`. A viewer must authenticate before it can control a device. Only pair clients you trust.

## 3. Three States

```
Device offline                    Device connected (window)           Session controllable
Connect command not running  ->   User ran connect command locally -> Active session mirrored + inactive resumable + new launchable
Server cannot see it              Server sees online & actionable     Can view, message, send commands
```

| State | Determination | Web UI |
|---|---|---|
| Device offline | No connection window (command not running) | Listed in gray (from index roster §11). All actions disabled; can view **last recorded session manifest** |
| Device connected | Connect command is running | Clickable. Active sessions are online and mirrorable; inactive sessions can be resumed; new sessions can be created in allowed directories |
| Session online / offline | Extension inside that pi process is connected within the window | Online = view & send; inactive = in manifest, click "Start" to have the device launch it |

"Computer is powered on" does not mean "device is connected". The server cannot reach a machine that is not running the connect command.

> **History availability** depends on the device, the relay cache and optional transcript storage. A manifest lists sessions even when the original is unavailable. Resume uses the local Pi session file.

## 4. Overall architecture

The viewer uses the relay’s viewer port (default 7002). A Windows, macOS or Linux computer makes two kinds of outbound connections to the host port (default 7001).

- Attach represents the device and handles opening or resuming Pi. It may run in the background or in a foreground terminal.
- Each active Pi extension registers a room for its session. Closing a session leaves the connection for the computer available while attach is running.

For access between computers, use the configured private network and pairing flow. A new personal installation listens on loopback by default.

## 5. Device Identity

Configured statically in each computer's `.env`, never dynamically assigned by the web UI:

```
PI_REMOTE_ACCOUNT=admin
PI_REMOTE_DEVICE_ID=<ID generated once, never changed>
PI_REMOTE_DEVICE_NAME=Windows
PI_REMOTE_PROJECTS=D:\pi-myself;D:\work\app
PI_REMOTE_BROWSE_ROOTS=off
```

| Field | Rule |
|---|---|
| `accountId` | Fixed to `admin` for now (default of `PI_REMOTE_ACCOUNT`) |
| `deviceId` | Generated locally once, written to `.env`. Change only on OS reinstall. Never use hostname |
| `name` | Human-readable label, e.g., `Windows`, `Mac`. Editable without changing the ID |
| `platform` | `windows`, `macos` or `linux` |
| `projects` | Exact directories allowed for launches. `PI_REMOTE_BROWSE_ROOTS` separately controls browsing and launching under a directory. Use `off` for exact projects only. |

`PI_REMOTE_LABEL` is neither used as device name nor as a session title fallback (the extension no longer reads it; title fallback is session name -> first message -> workspace name).

Roster persistence: **each time the connect command runs**, `device_register` upserts into `data/accounts/admin/devices.jsonl` (§11). Ending the window does not delete the row; online state lives in memory only, and the file records only the roster and `lastAttachAt`. After a relay restart, the device appears offline again.
A new window with the same `deviceId` replaces the old window (re-running the command / process restart). It must never displace that device's pi extension connections.

## 6. Opening a connection

For a manual foreground connection from the checkout, use the following command.

```sh
node deploy/attach.cjs [project-dir...]
```

Personal setup can open the same connection automatically. No maximum connection time applies. Optional operating system startup services are separate. See the [personal setup guide](../README.md) for startup, recovery and manual pause controls.

1. **Register device**: connect to `7001` and send `device_register` (`accountId`/`deviceId`/`name`/`projects` from local `.env`, `platform` supplied by the connect command).
2. **Open the gate**: write the local window state file (`~/.pi/agent/remote-attach.json`, holding `deviceId` and the active owner). **The pi extension connects to relay only while this file exists**; exiting deletes it. The extension watches it via `fs.watch`, reconnecting immediately on creation (skipping backoff) and disconnecting immediately on removal.
3. **Handle launch requests** by resolving a permitted directory or an existing Pi session. Start Pi in the background by default. A terminal, console or tmux launcher may be selected on supported platforms.
4. **Display status**: print live status in the terminal — device connected, active sessions (registered rooms inside the window, grouped by `cwd`), viewer URL.
5. **Exit disconnects**: Ctrl+C / closing terminal -> delete state file and drop device registration -> extension disconnects and device flips to offline. Already-running local pi processes are **unaffected**; only mirroring stops.

The authoritative answer to "are pi processes active on this device" is **which extensions have registered rooms inside the window** (relay `rooms.online` is authoritative and shown as "Online" on the web); local process scanning is only a terminal display enhancement, never authoritative.

A hidden session runs Pi in RPC mode. It remains open when idle by default. An explicit idle preference applies only to managed sessions and does not expire the connection.

The device handles settings and credential updates locally. Use a trusted private connection. Session traffic goes through the Pi extension. The relay and any authenticated client with access to the conversation must be trusted.

## 7. Remote Operations Inside Window (New / Resume Inactive Session)

The web UI enables actions only for "Connected" devices; offline devices disable buttons and prompt "Run the connect command on the computer".

```
Web action (with deviceId)
        │
        ▼
Relay forwards to this device's connection window
        │
        ├─ New: harness_start{deviceId, cwd}
        │      ├─ Online session already exists for cwd -> already_running with roomId (relay may pre-check)
        │      └─ Otherwise -> spawn pi in new local console -> extension registers -> room online
        │
        └─ Resume: harness_start{deviceId, sessionId}
               Spawn pi with that session file -> extension registers -> room online (= open inactive session)
```

For both new and resumed sessions, attach checks the real working directory against the current project list and permitted browse roots. A resume also requires a valid local session. Busy launch requests are rejected. The web UI uses the room’s arrival to confirm the connection. A startup timeout is independent of the lifetime of the session.

Two devices can launch independently in parallel. Requests carry `deviceId`, and the relay routes each only to its matching window connection.

## 8. Protocol Additions

Existing session frames (`snapshot`, `room_event`) are unchanged; `command` adds only device-level addressing and `harness_start`.

```jsonc
// Extension room_register adds account/device fields (old extensions without deviceId -> "Unregistered device")
{ "type": "room_register", "room": { "id": "<sessionId>", "label": "…", "cwd": "…",
  "accountId": "admin", "deviceId": "<deviceId>", "deviceName": "Windows", "platform": "windows" } }

// Connect command registers device (window start; does not occupy a room)
{ "type": "device_register", "accountId": "admin", "device": { "id": "<deviceId>",
  "name": "Windows", "platform": "windows", "projects": ["D:\\pi-myself"] } }
```

Remote operations inside a window are not a new frame — they reuse `command` with name `harness_start` and either `cwd` or `sessionId` in `args`; replies reuse `ack`. Wire format is defined in `DOC/50-protocol-delta.md`.

- `status`: `started` (launched locally; session may not be online yet) / `already_running` (online session already exists for `cwd`, identified by `roomId`).
- Failures return `ok:false` with both an error code and readable message: device offline / directory not allowed / session not in manifest / local launch failed.
- Verify the device and session before retrying a launch. The relay uses `harnessStartTimeoutMs` for a command reply. The frontend separately checks whether the room has appeared.
- Device commands provide `deviceId`. Some commands use the device connection, others require an active Pi extension. Messages target a room. See [the v4 protocol](71-protocol-v4.md) for the current contract.
- Error code enum (in contract for frontend branching): `no_device` / `device_offline` (= connect command not running) / `device_no_active_session` / `session_not_found` / `cwd_not_allowed` / `spawn_failed`; `manifest_stale` is log-only.
- `device_detach` is reserved and unimplemented; the web UI offers no "Disconnect this device" button (see §10 and D6): semantics would disconnect only the window, not local pi processes.
- Viewer `room_list` adds `devices[]` (`online` = window open) and room `accountId/deviceId`. In steady state `session_manifest` reports only inside a window (step 0 still runs always-on; see §12); frames are specified in `DOC/50-protocol-delta.md`.

## 9. Web UI

Desktop, mobile, and comparison pages share the same device and session selector.

Left sidebar from top to bottom:

1. **Devices**: one row per device showing name, platform, connected/offline. Offline = gray, displaying its last recorded session manifest (from index, tagged `"Offline"`).
2. **Connected devices** additionally show an action area: `"New session"` (pick directory from `projects`) and `"Resume inactive session"` (pick from manifest).
3. **Session list**: active sessions at top (online, subscribable and messageable); inactive sessions grouped by `cwd` below (clicking `"Start"` asks the device to launch).
4. Empty state reads `"No sessions on this device"`; offline hint reads `"Run the connect command on the computer to interact"` instead of `"Local pi disconnected"`.

When an offline device is selected, its manifest is readable but cannot be opened; the composer is disabled. Mobile places the device selector above the session list without duplicating data structures.

## 10. Non-Goals

- Never move pi or model API calls to the cloud server.
- Never use remote bash to launch pi. Bash remains disabled by `PI_REMOTE_ALLOW_BASH` and is unrelated to this feature.
- Only enable automatic startup on a computer you control. Pause sharing before leaving the computer permanently offline.
- See [session removal](../README.md#preview-hide-or-delete-a-session) for the difference between hiding history and moving a session to Trash. Device revocation is separate.
- Pairing a device or viewer does not create a second user account.
- Never merge the connection window and pi extension into one socket. Closing pi takes only that session offline; while the window remains open, the device stays online.

## 11. Session files and relay data

Pi retains the original files on the device. The relay stores the manifest, session metadata, delivery receipts and enabled features such as schedules and archives. These may contain private content. Protect the entire data directory even with transcript storage disabled.

```
data/accounts/index.jsonl                    # Accounts seen by this relay
data/accounts/<account>/devices.jsonl        # Devices used by this account
data/accounts/<account>/sessions/<device>.jsonl # Conversation manifest on this device
```

| File | What One Line Holds |
|---|---|
| `index.jsonl` | Account: id, first seen, last seen |
| `devices.jsonl` | Device: id, name, platform, allowed directories, last attach time (`lastAttachAt`) |
| `sessions/<device>.jsonl` | Conversation: session id, title, directory, local file path, message count, updated time, active flag |

The relay uses the latest entry for each ID. A disconnected device can leave a stale manifest. Recent messages may remain in relay memory until cleanup or restart. The list and message availability can therefore differ.

Optional transcript storage (`persistTranscripts` or `PI_REMOTE_PERSIST_TRANSCRIPTS=1`) keeps copies of conversation branches on disk. It is off by default. See [the personal guide](../README.md) for size limits, retention and account directories.

## 12. Rollout Order

> Phase breakdown follows `DOC/71-protocol-v4.md`. The connect command replaces the earlier "daemon" step.

0. **Index layer**: manifest persistence, extension `session_manifest` (still always-on in this step, without the window gate), `get_sessions`, and account/device fields on `room_register`. Independent of the connect command; missing device fields map to `"Unregistered device"`.
1. **Connection window**: `deploy/attach.cjs` (registration, state file, window gate, launch by `cwd` / `sessionId`), plus `harness_start` routing and device-level command addressing.
2. **Device-first web UI**: read-only manifests for offline devices do not depend on the connect command; `"Start"` and `"New"` depend on step 1.
3. **Wrap-up**: launch intermediate state and timeouts, plus `harness_start` serialization and `already_running` pre-check. Depends on step 1.

## 13. Decisions (Finalized in Doc 00)

The table below defers to `DOC/71-protocol-v4.md` §8 and is no longer open.

| # | Decision | Resolution |
|---|---|---|
| D1 | Source of `accountId` | `PI_REMOTE_ACCOUNT` in `.env`, defaults to `admin`; fixed for now |
| D2 | Stop writing transcripts by default (`PI_REMOTE_PERSIST_TRANSCRIPTS`) | Yes, off by default; primary cost saving |
| D3 | Device-level command allowlist boundary | Allowlist includes `harness_start` (§8); messaging always targets a room |
| D4 | Show last manifest for offline devices | **Yes** (tagged `"Offline"`) — that is the value of the index; configurable to hide |
| D5 | Manual connection control | No duration limit. Use `--stop`, `--pause` or `--resume`. |
| D6 | Allow web UI to disconnect a device | Out of scope for now; `device_detach` reserved to close only the window, never local pi |
