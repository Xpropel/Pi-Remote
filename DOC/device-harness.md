# Multi-Device Support and Remote PI Launch

> This document explains the design of devices and connection windows, and why pi does not run on the server. Protocol contracts live in `protocol/` and `readyUI/data-interface.md`; implementation details live in `DOC/10-relay-backend.md` and `DOC/20-local-device.md`.

Personal setup: one cloud relay, with multiple personal computers (Windows, Mac) connecting to it. Web and mobile pick a device first, then view sessions on that device; **while the device is inside a "connection window"**, the web UI can launch pi, resume inactive local sessions, or start a new session in an allowed directory.

## 1. Current State

Today there is no "device" concept.

| What Exists Today | What It Actually Is |
|---|---|
| Room `room` | One pi session; `id` comes from the local `sessionId` |
| Left sidebar | All rooms mixed together, grouped by project directory `cwd` |
| UI copy | Desktop, mobile, and comparison pages all say "Local session" |
| Online | That session's pi extension is still connected to relay; if the computer is on without pi running, the server cannot see it |
| Extension | Runs inside the pi process and **actively connects to `7001`**; when pi exits, the connection drops |
| Launch method | The user runs `deploy\start-pi.cmd` on that machine (no Mac script yet) |
| `PI_REMOTE_LABEL` | No longer used (kept only for legacy config compatibility): session titles fall back along "session name -> first message -> workspace name", and device display names use `PI_REMOTE_DEVICE_NAME` |

Commands already route to the local connection that registered the session. If two computers run pi at the same time, both sessions appear, but the list cannot tell which machine owns which, and identically named directories collide.

The relay does not run pi and does not store model keys. The cloud server only forwards frames and indexes manifests. Chat transcripts remain on each computer; the server stores only accounts, devices, and session manifests (§11).

## 2. Goals

1. Every computer has a stable identity and display name. The web sidebar picks a device first, then sessions on that device.
2. When two machines are both online, web or mobile can control each independently without interference.
3. **Devices do not stay permanently connected to the server**: a device is online only while the user runs the "connect command" (e.g., before stepping away). Within that window, the web UI can list what conversations exist, see which are active, resume inactive ones, and launch new pi sessions in allowed directories. pi starts on that computer, never in the cloud.
4. Once launched, existing mirroring, messaging, commands, and incremental sync are reused as-is without redesigning the protocol.

No signup/login system. The account is fixed to `admin` for now (default of `PI_REMOTE_ACCOUNT` in `.env`), and the web UI does not display accounts. Anyone who can open the page holds the viewer token.

## 3. Three States

```
Device offline (default)          Device connected (window)           Session controllable
Connect command not running  ->   User ran connect command locally -> Active session mirrored + inactive resumable + new launchable
Server cannot see it              Server sees online & actionable     Can view, message, send commands
```

| State | Determination | Web UI |
|---|---|---|
| Device offline | No connection window (command not running) | Listed in gray (from index roster §11). All actions disabled; can view **last recorded session manifest** |
| Device connected | Connect command is running | Clickable. Active sessions are online and mirrorable; inactive sessions can be resumed; new sessions can be created in `projects` |
| Session online / offline | Extension inside that pi process is connected within the window | Online = view & send; inactive = in manifest, click "Start" to have the device launch it |

"Computer is powered on" does not mean "device is connected". The server cannot reach a machine that is not running the connect command.

> **Storage model**: the server stores only the "account -> device -> session manifest" index, never chat transcripts; offline sessions are "manifest readable, history unreadable". Opening an inactive session means asking the device to launch pi with that session file. See §11 for the conceptual layout.

## 4. Overall Architecture

```
Web / Mobile
    │  7002  viewer (unchanged)
    ▼
Cloud relay
    │  7001  accepts outbound connections from local devices only
    ├──────────────────────┬─────────────────────────┐
    ▼                      ▼                         ▼
 Windows connect cmd     Mac connect cmd           pi on each computer
 (run before leaving;    (same; cross-platform     (extension connects to 7001
  foreground, exit=off)   same Node script)         only inside window)
    │ register device + launch/resume pi             │ one connection per active session
    └────────────────────────────────────────────────┘
```

Keep the two connections separate — do not merge them:

- **Connection window (connect command)**: represents the device. While open, it announces "I am online" and handles "launch/resume pi". Runs in the foreground; exiting (Ctrl+C / closing terminal / expiry) disconnects it.
- **pi extension**: represents a session. **Connects to relay only while the connection window is open** (gated by a local state file, §6). Multiple pi processes mean one connection per session; when pi exits its connection drops, while the window stays open and the device remains online.

Mac in the diagram represents the second device conceptually; initial execution builds the Windows connect command only.

Both initiate outbound connections to `7001` using the existing `localToken`. The cloud never dials back into home or office networks.

## 5. Device Identity

Configured statically in each computer's `.env`, never dynamically assigned by the web UI:

```
PI_REMOTE_ACCOUNT=admin
PI_REMOTE_DEVICE_ID=<ID generated once, never changed>
PI_REMOTE_DEVICE_NAME=Windows
PI_REMOTE_PROJECTS=D:\pi-myself;D:\work\app
```

| Field | Rule |
|---|---|
| `accountId` | Fixed to `admin` for now (default of `PI_REMOTE_ACCOUNT`) |
| `deviceId` | Generated locally once, written to `.env`. Change only on OS reinstall. Never use hostname |
| `name` | Human-readable label, e.g., `Windows`, `Mac`. Editable without changing the ID |
| `platform` | Initial connect command sets `windows`; `mac` reserved for follow-up |
| `projects` | Directories allowed for launching/creating pi. Web UI can choose only from this list |

`PI_REMOTE_LABEL` is neither used as device name nor as a session title fallback (the extension no longer reads it; title fallback is session name -> first message -> workspace name).

Roster persistence: **each time the connect command runs**, `device_register` upserts into `data/accounts/admin/devices.jsonl` (§11). Ending the window does not delete the row; online state lives in memory only, and the file records only the roster and `lastAttachAt`. After a relay restart, the device appears offline again.
A new window with the same `deviceId` replaces the old window (re-running the command / process restart). It must never displace that device's pi extension connections.

## 6. Connect Command (Replaces Always-On Daemon; Core Addition)

**No boot-time background daemon.** A device is offline by default and online only while someone runs the command. This avoids three pitfalls of the old design: Windows Scheduled Tasks in Session 0 cannot pop up desktop console windows, launch agents need separate maintenance, and "computer powered on" would mean "exposed to the network".

Command form (single Node script `deploy/attach.cjs`; Windows wrapper `attach.cmd` first, `attach.sh` later):

```
pi-remote attach [project-dir...] [--max-hours 12]
```

It does five things:

1. **Register device**: connect to `7001` and send `device_register` (`accountId`/`deviceId`/`name`/`projects` from local `.env`, `platform` supplied by the connect command).
2. **Open the gate**: write the local window state file (`~/.pi/agent/remote-attach.json`, holding `deviceId` and expiry). **The pi extension connects to relay only while this file exists**; exiting deletes it. The extension watches it via `fs.watch`, reconnecting immediately on creation (skipping backoff) and disconnecting immediately on removal.
3. **Handle launch requests**: handle `harness_start` from the web UI inside the window — spawn a new pi in an allowlisted `projects` directory, or launch pi with a specified `sessionId` file. Launch matches the existing `start-pi.cmd` (new console + working directory), keeping extension, `.env`, and terminal behavior identical.
4. **Display status**: print live status in the terminal — device connected, active sessions (registered rooms inside the window, grouped by `cwd`), viewer URL, elapsed/remaining time.
5. **Exit disconnects**: Ctrl+C / closing terminal / `--max-hours` expiry -> delete state file and drop device registration -> extension disconnects and device flips to offline. Already-running local pi processes are **unaffected**; only mirroring stops.

The authoritative answer to "are pi processes active on this device" is **which extensions have registered rooms inside the window** (relay `rooms.online` is authoritative and shown as "Online" on the web); local process scanning is only a terminal display enhancement, never authoritative.

We do not hide pi behind `pi --mode rpc` as a headless subprocess: the local terminal remains the primary interface, and the web UI remains the mirror. (A `--headless` flag can be reserved if unattended mode is ever needed; out of scope here.)

The connect command does not read model keys or forward chat content — it handles only device identity and process launching; session data always travels over each extension's own connection.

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

Constraints: `cwd` must be in `PI_REMOTE_PROJECTS`; `sessionId` must appear in that device's session manifest (§11). The web UI offers no free-form path input. The connect command processes only one launch request at a time, rejecting concurrent requests without queuing (prevents double-spawn). `started` means only "launched locally"; **room online is determined by the new room appearing in `room_list`** — the web UI needs a `"Starting…"` intermediate state and an overall timeout (§8).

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
- **`harness_start` never auto-resends** (resending spawns duplicates). The relay waits **10s** for `"started"`; room online is driven by `room_list` with a separate **60s** frontend watch window.
- Device-level command addressing: `command` gains optional `deviceId` (replacing `room`). `harness_start` is routed to the device's **connection window** so it works whenever the device is online to resume or create sessions. All other allowlisted commands route to the device's current active session; no active session -> `device_no_active_session`. Allowlist: `switch_session` / `new_session` / `fork` / `clone` / `get_state` / `get_sessions` / `harness_start`. `prompt`/`steer` always target a room (mirror semantics).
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
- Never use remote bash to launch pi. Bash (`PI_REMOTE_ALLOW_BASH`) and interactive shell (`PI_REMOTE_ALLOW_SHELL`) are off by default and unrelated to this feature.
- **No auto-start on boot, no always-on daemon**: a connection window must be intentionally opened by a person — that is part of the security model (offline literally means "nobody is running the command").
- Never delete sessions remotely, shut down machines, or reboot other devices from the web UI. ("Disconnect this device" is out of scope; `device_detach` is reserved only, see D6.)
- No second user account system. Devices register via their own `.env`, not web "invite codes".
- Never merge the connection window and pi extension into one socket. Closing pi takes only that session offline; while the window remains open, the device stays online.

## 11. Server Retains Only the Manifest Index

Chat transcripts stay in each device's own session files. The server does not keep a jsonl transcript copy per conversation. Only the `admin` account exists for now.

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

Only the last line per id is retained. **Inside a window** the manifest updates live; **outside a window** the last snapshot stays visible (stale, yet informative about recent work). Currently watched sessions are forwarded through relay RAM and dropped on disconnect or restart; to view transcripts, the device must be inside a connection window so local pi pushes the mirror.

`data/rooms/*.jsonl` is the legacy transcript store. Production stops writing to it by default (re-enable with `PI_REMOTE_PERSIST_TRANSCRIPTS=1`). Existing files expire under the original retention period.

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
| D5 | Auto-expire window (`--max-hours` default) | Auto-disconnect after 12h by default; Ctrl+C disconnects anytime |
| D6 | Allow web UI to disconnect a device | Out of scope for now; `device_detach` reserved to close only the window, never local pi |
