# Protocol Delta: Devices / Connection Window / Session Manifest

> **Archived.** These changes predate the current relay. See [personal protocol 5](../protocol/relay-sync.md) and [the data API](personal-data-api.md) for current behavior.

> **Contract delta** shared by all endpoints. Defines added and updated frames, commands, error codes, state machines, and parameters.
> Existing session frames (`snapshot` / `room_event` / `command` / `ack` / `room_list` / `usage_state` …) are **unchanged** unless noted.
> This content has been merged into `readyUI/data-interface.md` (v3.1); day-to-day development should reference that file. This doc retains the design background for the delta.

## 0. Design Constraints (Common Rules)

1. **Additive**: add fields/frames only; legacy extensions without new fields place rooms under `"Unregistered device"`; legacy UIs ignore new fields.
2. **`room.id === sessionId`** always holds: launch correlation, deduplication, and index rows all key on it.
3. All local->relay frames use port 7001 (`role=local` + `localToken`); all viewer frames use port 7002 (`role=viewer` + `viewerToken`). The account is fixed to `admin` for now.
4. Timestamps are uniformly millisecond epoch; `updatedAt` is generated **locally**, and the relay only performs monotonic comparison.
5. Max single frame size <= 256KiB (viewer channel) / <= 16MB (local channel); larger payloads follow truncation rules (§4/§5).

## 1. Frame Summary Table

| Frame | Direction | Status | Purpose |
|---|---|---|---|
| `device_register` | local->relay | **New** | Start of connection window: announce device identity |
| `device_detach` | local->relay | **New (reserved, unimplemented)** | Explicitly close window |
| `room_register` | local->relay | **Updated** | +`accountId/deviceId/deviceName/platform` |
| `session_manifest` | local->relay | **New** | Session manifest upsert / full reconciliation / tombstones |
| `resend_snapshot` | relay->local | **New** | Ask extension to re-push snapshot when RAM cache is empty |
| Rate limit | — | — | Viewer and unauthenticated connections: 20/s (burst 60); authenticated local connections: unlimited; throttled requests receive `error{code:"rate_limited", id:<orig-id>}` so the frontend fails immediately instead of waiting for timeout |
| `get_sessions` | viewer->relay | **New** | Query a device's session manifest (readable while disconnected) |
| `session_list` | relay->viewer | **New** | Reply to `get_sessions` |
| `room_list` | relay->viewer | **Updated** | +`devices[]`; rooms +`accountId/deviceId/lastActivity`; un-evicted offline rooms are also emitted |
| `room_label` | local->relay | **New** | Session rename: updates room title and broadcasts roster only (avoids full `room_register`) |
| `command` | viewer->relay->local | **Updated** | `room` can be replaced with `deviceId` addressing; new command `harness_start` |
| `ack` | relay->viewer | Unchanged | Command reply (`harness_start` reuses its id matching and timeout logic) |

## 2. Device Identity and Roster

### 2.1 `room_register` (Extension, Inside Window)

```jsonc
{ "type": "room_register", "room": {
  "id": "<sessionId>", "label": "<session name>", "cwd": "<project dir>",
  "accountId": "admin", "deviceId": "<deviceId>",
  "deviceName": "Windows", "platform": "windows" } }
```

- Default / legacy extension: missing `accountId/deviceId` -> server fills `"Unregistered device"` (display placeholder), no error.
- Missing `accountId` defaults to `admin` (fixed value for now); only a missing `deviceId` classifies as unregistered.

### 2.2 `device_register` (Connect Command, Window Start)

```jsonc
{ "type": "device_register", "accountId": "admin",
  "device": { "id": "<deviceId>", "name": "Windows", "platform": "windows",
              "projects": ["D:\\pi-myself", "D:\\work\\app"],
              "windowExpiresAt": null } }
```

| Field | Rule |
|---|---|
| `id` | `PI_REMOTE_DEVICE_ID` from local `.env` (UUID; changed only on reinstall) |
| `name` / `platform` | Display name (<= 64 chars, truncated by relay) / `windows` · `macos` · `linux` (relay normalizes `win32` and `darwin` to the first two; path case rules follow platform: insensitive on `windows` and `macos`, sensitive on `linux`) |
| `projects` | Directory allowlist for creating/resuming sessions (`;`-separated from `.env`) |
| `windowExpiresAt` | Legacy metadata. Current launchers send `null`. |

**Replacement rule**: a new `device_register` with the same `deviceId` replaces the previous window connection (old ws closes; does not emit `room_offline` or touch its rooms). It must never replace that device's pi extension connections.

**Roster persistence**: each register upserts one row into `data/accounts/<accountId>/devices.jsonl` (fields in §3.2). Window disconnect flips `online=false` in memory only and **never deletes the file row**.

### 2.3 `room_list` (Broadcast)

```jsonc
{ "type": "room_list",
  "devices": [ { "id": "<deviceId>", "accountId": "admin", "name": "Windows",
                 "platform": "windows", "online": true,
                 "projects": ["D:\\pi-myself"], "lastAttachAt": 1791437613000,
                 "latencyMs": 38 } ],
  "rooms": [ { "id": "<sessionId>", "accountId": "admin", "deviceId": "<deviceId>",
               "label": "…", "cwd": "…", "online": true, "busy": false, "viewers": 1,
               "lastActivity": 1791437613000 } ] }
```

- `devices[]` = full roster (including offline devices), `online` = window is active. Unregistered rooms use the fixed placeholder entry `{id:"Unregistered device", online:false}`.
- `latencyMs` (v4 additive field): smoothed device <-> relay latency in integer milliseconds. Sourced from relay keepalive `ping`/`pong` RTT on the local connection (attach window), smoothed with EMA (weight 0.3 for new sample) and rounded; **returns a number only when online and at least one pong has arrived**. Returns `null` when offline, freshly connected without samples, or missing `_state` (never `0`, never extrapolated, never carried over from a prior connection). Older clients ignore it; the unregistered placeholder entry omits it (stays `{id, online}`).
- `rooms[]` also includes `lastActivity` (used by the frontend to pick the latest room when multiple online rooms share a cwd); **un-evicted offline rooms are emitted too** (`online:false`, powering the `"Ended N"` fold and replay). See `readyUI/data-interface.md` §4.2 for details.
- Broadcast cadence is unchanged (room set changes / device online-offline / viewer count changes), and the payload stays backward compatible (older UIs read only `rooms`).

## 3. Session Manifest

### 3.1 `session_manifest` (Extension -> Relay, Window Only)

```jsonc
{ "type": "session_manifest", "accountId": "admin", "deviceId": "<deviceId>",
  "full": true, "updatedAt": 1791437613000,
  "sessions": [ { "id": "<sessionId>", "path": "C:/.../<sessionId>.jsonl",
                  "name": "Refactor relay storage", "cwd": "D:\\pi-myself",
                  "firstMessage": "Let's refactor…", "messageCount": 128,
                  "sizeBytes": 86016, "createdAt": 1, "updatedAt": 2,
                  "active": true } ],
  "removed": ["<deleted sessionId>"] }
```

| Rule | Description |
|---|---|
| `full` | `true` = **authoritative full snapshot** for the device's session set (relay recomputes: upserts listed rows, clears `active` on missing rows, writes tombstones for `removed`); `false` = incremental |
| Incremental | Carries only changed rows (active switch / rename / throttled turn end / deletion tombstones) |
| `active` | `true` for the current local active session, `false` otherwise (previous active cleared on full sync) |
| Monotonic `updatedAt` | Each row carries the local clock; relay drops **older** upserts (prevents stale reconnect frames from overwriting newer state) and logs `manifest_stale` |
| Truncation | The original extension reports the newest 200 sessions and keeps the active entry. With `session.batch` the bridge can send more upserts. Only a complete verified attach scan may infer removals. See the [personal data API](personal-data-api.md). |
| Deletion | IDs in `removed[]` write tombstone rows (`deleted:true`); rows are never physically deleted |

**Persistence**: `data/accounts/<accountId>/sessions/<deviceId>.jsonl`, one session upsert per line (later lines override earlier ones), tombstones preserved.

**Row format** (on disk):

```jsonc
{ "kind": "session", "id": "<sessionId>", "path": "…", "name": "…", "cwd": "…",
  "firstMessage": "…", "messageCount": 128, "sizeBytes": 86016,
  "createdAt": 1, "updatedAt": 2, "active": false, "deleted": false }
```

### 3.2 `devices.jsonl` Row Format

```jsonc
{ "kind": "device", "id": "<deviceId>", "name": "Windows", "platform": "windows",
  "projects": ["D:\\pi-myself"], "lastAttachAt": 1791437613000, "updatedAt": 1791437613000 }
```

`accounts/index.jsonl`: `{ "kind": "account", "id": "admin", "firstSeenAt": 1, "lastSeenAt": 2 }`.

### 3.3 `get_sessions` / `session_list` (Viewer Query, **Readable While Disconnected**)

```jsonc
// Request
{ "type": "get_sessions", "id": "c9", "deviceId": "<deviceId>" }
// Reply (echoes id verbatim; unknown device -> error no_device)
{ "type": "session_list", "id": "c9", "deviceId": "<deviceId>",
  "sessions": [ { "id": "<sessionId>", "name": "…", "cwd": "…",
                  "messageCount": 128, "sizeBytes": 86016,
                  "updatedAt": 2, "active": false,
                  "online": false, "deleted": false } ],
  "truncated": false }
```

- `online` = whether the session is currently an active room (`room.online`); can be `true` only inside a window.
- Exclude tombstones and pending removals before taking the first page. The original `truncated` field remains. Negotiated `session.pages` readers can follow `nextCursor` to reach older records.
- This is a **new reply pattern** (relay answers directly with `id`, no local hop). Frontend matches by `id` with a 10s timeout.

## 4. Command Channel Extensions

### 4.1 Addressing: `room` -> `deviceId`

```jsonc
{ "type": "command", "id": "c10", "deviceId": "<deviceId>",
  "command": "switch_session", "args": { "sessionPath": "C:/.../<sessionId>.jsonl" } }
```

| Rule | Description |
|---|---|
| Routing | `deviceId` -> local connection of that device's **current active room**; no active room -> `ack{ok:false,error:"device_no_active_session"}` (message: `"This device has no running session; start or create one first"`) |
| Allowlist | Device-level commands allow only: `switch_session` / `new_session` / `fork` / `clone` / `get_state` / `get_sessions` / `harness_start`; anything else -> `ack{ok:false,error:"This command requires specifying a room"}` |
| No resend | Frontend does **not auto-resend** device-level commands (same tier as session operations, see doc 40). Relay applies per-command timeout tiers (30s for session ops, 15s for `get_state`/`get_sessions`, 10s for `harness_start`, see timeout table in §4.11.1); frontend waits 10s for `harness_start` and 35s total for other device commands (never shorter than relay tier, avoiding premature `"result unknown"` errors that provoke duplicate runs) |
| Compatibility | Commands without `deviceId` behave identically to before (routed by `room`) |

### 4.2 New Command `harness_start` (Remote Action Inside Window)

```jsonc
// Request (exactly one of cwd or sessionId; missing both -> bad args)
{ "type": "command", "id": "c11", "deviceId": "<deviceId>",
  "command": "harness_start", "args": { "cwd": "D:\\pi-myself" } }
{ "type": "command", "id": "c12", "deviceId": "<deviceId>",
  "command": "harness_start", "args": { "sessionId": "<sessionId>" } }

// Reply (ack.data)
{ "ok": true, "status": "started" }                       // Launched locally (session may not be online yet)
{ "ok": true, "status": "already_running", "roomId": "…" } // Online session already exists for cwd
{ "ok": false, "error": "Device offline (run pi-remote attach on the computer)", "code": "device_offline" }
```

| Rule | Value |
|---|---|
| Timeout | **10s** on relay (waits only for `"started"` ack; room online is driven by `room_list` with a separate 60s frontend watch window) |
| Resend | **Auto-resend forbidden** (idempotency enforced by serial lock in `attach` + `already_running` check) |
| `cwd` validation | Must be inside the device's `projects` list -> else `cwd_not_allowed` |
| `sessionId` validation | Must exist in the device's manifest (not deleted) -> else `session_not_found` |
| Launch failure | Local spawn failure -> `spawn_failed` + readable reason |
| Session online correlation | After `started`: `sessionId` mode waits for a room with `room.id === sessionId`; `cwd` mode waits for the newest room matching `deviceId+cwd` |

## 5. Snapshot Interaction with Window (`resend_snapshot`)

- Trigger: viewer subscribes to an `online=true` room when relay RAM lacks a cached snapshot (`room.snap` empty or TTL expired).
- Behavior: relay sends `{type:"resend_snapshot"}` to the room's local connection; extension replies with a `snapshot` (existing frame, broadcast to room viewers).
- Fallback: if no reply within 3s -> relay responds with an empty `messages` snapshot flagged `snapshotPending:true` (frontend shows `"Pulling session from device…"`, naturally replaced when the real `snapshot` arrives).
- `PI_REMOTE_PERSIST_TRANSCRIPTS` is off by default: **disk assembly is no longer the default path**, and this frame replaces it.

## 6. Error Code Enum (`ack.error` / `error` frame)

| `code` | Trigger | Suggested Human-Readable Message |
|---|---|---|
| `no_device` | `get_sessions` / device command targets a device that never registered | `"This device has never connected"` |
| `device_offline` | Device is registered but window is not running | `"Device offline: run pi-remote attach on the computer"` |
| `device_no_active_session` | Device command sent when device has no active session | `"This device has no running session; start or create one first"` |
| `session_not_found` | `harness_start{sessionId}` not found in manifest | `"This session does not exist on this device"` |
| `cwd_not_allowed` | Directory is not in `projects` allowlist | `"This directory is not in the device's allowlist"` |
| `spawn_failed` | Local pi launch failed | `"Local launch failed: <reason>"` |
| `manifest_stale` | Manifest dropped due to older `updatedAt` | Log only, not user-facing |

## 7. State Machines

### 7.1 Device (3 States)

```
Disconnected ──attach──▶ Connected (window) ──exit/manual stop──▶ Disconnected
   │                          │
   │                          └─ Active session online (room.online) -> web can mirror / message / command
   └─ Roster exists (index): last manifest readable, all actions disabled
```

### 7.2 Session (3 States, Inside Window)

```
Manifest-only ──harness_start{sessionId}──▶ Active (room.id===sessionId) ──pi exits──▶ Manifest-only
   │                                              │
   └─ Disconnected device: stays manifest-only     └─ Subscribe / mirror / message / command (existing)
New: harness_start{cwd} ──▶ New sessionId room comes online (correlated by deviceId+cwd)
```

## 8. Parameter Table (Defaults, Centralized)

| Parameter | Default | Location |
|---|---|---|
| `harnessStartTimeoutMs` | 10000 | relay |
| `localHost` / `viewerHost` | `127.0.0.1` / `0.0.0.0` | relay (7001 listens on loopback by default; public exposure requires explicit config) |
| `roomIdleEvictMs` / `storeIdleEvictMs` | 6h / 30min | relay (aligns offline room body retention with list visibility) |
| `sessionOnlineWatchMs` (frontend watch window) | 60000 | frontend |
| `maxSessionsListed` | 200 | Upper bound per reply, also subject to byte limits |
| `maxManifestBatch` | 200 | Rows per extension frame |
| `manifestThrottleMs` (turn-end throttle) | 60000 | extension |
| `resendSnapshotWaitMs` | 3000 | relay |
| `retentionDays` (legacy `rooms` cleanup) | 30 | relay (affects legacy transcript files only) |

## 9. Compatibility Matrix

| Combination | Behavior |
|---|---|
| Old extension + new relay | Rooms filed under `"Unregistered device"`; no manifest; `harness_start` unavailable (no window) |
| New extension + old relay | New frames rejected with `unknown_type` (extension logs and degrades to legacy behavior); **long-term coexistence unsupported** |
| Old UI + new relay | Reads only `rooms`; device panel hidden (everything else works) |
| New UI + old relay | Device/manifest requests hit `unknown_type`/no reply -> frontend degrades to room list only |

## 10. Explicitly Unsupported (`wontfix-by-design`)

The following five items were classified as **permanently unsupported** during feature-mapping review (v2 §5) and recorded here. They are not "unimplemented" — they are "out of scope by design": neither the protocol nor UI reserves channels for them, and future reviews should cite this section rather than re-discovering them.

- **Local vs. remote race to answer (O3, dead end)**: simultaneous racing replies between local terminal and remote viewer for the same dialog are unsupported. A pi dialog has a single reply outlet, so race arbitration is uncontrollable; remote answering uses O2 takeover semantics only (when enabled with a viewer online, remote takes over and the local prompt is suppressed).
- **Custom SDK host (O5, excluded)**: we will not build a custom SDK host that spawns separate session processes. Pi-Remote attaches to running pi processes to mirror and inject; a custom host would mean writing another pi and is off the roadmap.
- **Raw keystroke passthrough (no channel)**: raw keys and terminal escape sequences are not forwarded. The protocol has only message and command channels, not a keystroke channel, so local terminal keystrokes (including control keys) never traverse Pi-Remote.
- **Mirroring built-in pi picker state (no signal)**: built-in pickers (settings/model selector, etc.) are not mirrored. They bypass `ctx.ui` and cannot even be observed via method taps, leaving zero signal to capture; remote blindness when one is open locally is expected.
- **Mapping `custom` / factory / renderer output (hard boundary)**: content that relies on local code to render is not mapped. Custom entries, factory outputs, and custom renderers exist only locally and cannot be serialized over the protocol; remote UIs show only structured protocol-expressible content.
