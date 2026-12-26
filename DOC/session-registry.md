# Session Registry: Server-Side Index Layer Design

> This note records the original index design. Current relay storage can retain transcripts according to the operator’s storage settings. See [personal protocol 5](../protocol/relay-sync.md) and [the data API](personal-data-api.md) for current behavior.

> Index file layout is documented in `DOC/10-relay-backend.md` and `DOC/71-protocol-v4.md` (`accounts/admin` layout: `data/accounts/index.jsonl`, `data/accounts/admin/devices.jsonl`, `data/accounts/admin/sessions/<device>.jsonl`).

> This document designs the **session management component**: the server stores only a three-tier `"account -> device -> session manifest"` index (KB-scale)
> and **no longer stores any chat transcripts**; the single copy of conversation content lives on the local device.
> The device and connection model is specified in `DOC/device-harness.md`, and transport details remain in `readyUI/data-interface.md`;
> new frames are merged into that contract as they land.

## 1. Why Change (Cost)

Current state: the relay persists the **entire conversation** of every room as message-level JSONL (`data/rooms/<roomId>.jsonl`, 30-day retention), and snapshot assembly, seed-merge, and late-viewer replay all depend on it. For a daily developer, that produces **GB-scale sustained writes every month**:

| Cost Item | Current State | Problem |
|---|---|---|
| Disk | One full jsonl per session (MB-scale for long sessions), rolling 30 days | Turns the server from a forwarder into a chat backup; even private deploys have to buy disk |
| CPU/IO | **Every message** (including streaming `message_end`) triggers `record` + periodic `flush` | Happens to be the highest-frequency event on the channel |
| Storage semantics | Server provides "history replay" | Low actual value: `rooms.list()` defaults to online rooms only (`server.js:186-193`), offline rooms evict after 6h without viewers (`roomIdleEvictMs`), losing label/cwd too — **offline replay is already mostly broken** |

The content already lives locally (session files sit on that computer). There is zero reason for the server to hold a second copy. **The server should act purely as an index.**

## 2. New Model (One-Liner + Diagram)

```
Server persistence = index (KB-scale)     Memory = working state of online rooms
  Account file: account -> device roster    Snapshot cache for active rooms (RAM, for late viewers)
  Session file: device -> session manifest  Online state / viewers / rate limits (unchanged)
Local device = sole source of content (session jsonl + pi process)
Viewer = browse index -> ask device to restore session -> mirror (existing protocol)
```

Three principles:

1. **The server never stores chat transcripts** (configurable fallback in §8).
2. **The sole source of truth for manifests is the local extension** (official `SessionManager.list` API, accurate counts); the relay only aggregates and never infers.
3. **"Opening a session" = asking the device to launch it inside a window** (`harness_start{deviceId, sessionId}`: launch pi with that session file -> extension registers -> room online), not reading history from the server — if no window is open, nothing can be started.

## 3. Data Layout and File Formats

```
data/
├── accounts/index.jsonl                        # One line per account seen by this relay
├── accounts/admin/devices.jsonl                # One line per device (upsert): account's device roster
└── accounts/admin/sessions/<device>.jsonl      # One line per session (upsert/tombstone): device's manifest
```

Partitioned into per-account directories (not flat concatenated names; directory name is `admin` for now): `accountId`/`deviceId` are sanitized for filesystem safety (`[A-Za-z0-9_-]`, others replaced with `_`, truncated).

**Row format** (one JSON object per line, append-only; upsert by `id`, later rows override earlier ones on read):

```jsonc
// data/accounts/admin/devices.jsonl — device roster
{ "kind": "device", "id": "<deviceId>", "name": "Windows", "platform": "windows",
  "projects": ["D:\\pi-myself"], "online": false, "lastSeenAt": 1791437613000,
  "updatedAt": 1791437613000 }

// data/accounts/admin/sessions/<device>.jsonl — session manifest
{ "kind": "session", "id": "<sessionId>", "path": "C:/.../<sessionId>.jsonl",
  "name": "Refactor relay storage", "cwd": "D:\\pi-myself", "firstMessage": "Let's refactor…",
  "messageCount": 128, "sizeBytes": 86016, "createdAt": 1791400000000,
  "updatedAt": 1791437613000, "active": true, "deleted": false }
```

Rules:

| Rule | Description |
|---|---|
| upsert | Later write with the same `id` overwrites earlier write; read = full scan + `Map` merge (same scan/merge approach as existing store) |
| Tombstone | Local session deletion -> append `{"deleted":true}` row instead of physically deleting (out-of-order protection + recoverable) |
| Monotonic `updatedAt` | Each row carries the local clock; relay drops **older** upserts (prevents stale reconnect frames from overwriting newer state) |
| `full` reconciliation | Extension sends a full manifest (`full:true`) on each connect; relay uses it to authoritatively recompute the device's session set |
| Compaction | When a file exceeds N lines (e.g., 5000) and tombstones/overwrites exceed half, rewrite compactly on read (low priority, can defer) |
| Retention | Index files never expire (KB-scale); `retentionDays` affects only legacy `rooms` jsonl (§8) |

Size math: one session row is ~250–400B; **100 sessions/device is ~40KB**; account roster is < 2KB. A full push of 100 sessions is ~40KB (local channel limit 16MB, viewer channel 256KB — **paginate or truncate `session_list` when device/session counts grow**, see §5).

## 4. Data Provenance (Split of Responsibilities)

| Fact | Authoritative Source | Reporting Path |
|---|---|---|
| Device ID / display name / platform / projects | Local `.env` (`PI_REMOTE_DEVICE_ID/NAME`, platform from connect command, `projects` from `.env`) | Sent by both connect command `device_register` (each attach) and extension `room_register` (inside window) |
| Session manifest (which exist, name, cwd, count, size, timestamps) | **Extension** (`SessionManager.list` inside pi + active session) | `session_manifest` frame (§5) |
| Whether a session is currently active (which room) | Extension (the connection that sent `room_register`) | `room.online` + manifest `active` |
| Whether a device is online | **Whether the connection window is running** (the `attach` command connection) | `device_register` / socket disconnect |

**Reporting triggers** (extension side):

| Timing | Action |
|---|---|
| Extension connects and binds session (window only) | `session_manifest {full:true}` full sync |
| `session_start` (`new`/`resume`/`fork`/`reload`) | Upsert that session (`active:true`, previous active cleared) |
| `set_session_name` / fork / clone completes | Upsert (`name`/text changed) |
| `delete_session` succeeds | Tombstone row |
| Turn ends (`agent_settled`) | **Throttled** upsert of `updatedAt/messageCount` (>= 60s interval, avoids writing every turn) |
| Extension disconnects | No frame; relay marks `room_offline`, and `active` reconciles on next full sync |
| Connection window closes | `attach` deletes state file -> extension disconnects proactively; local pi processes stay alive; relay marks all device rooms offline |

Out-of-order / stale frames: relay drops older `updatedAt` entries; a `sessionId`'s `active` bit follows `full` reconciliation and the newest upsert.

## 5. Protocol Additions (All Additive, Existing Frames Unchanged)

```jsonc
// — local -> relay (7001, role=local + localToken, same as existing) —

// Connect command registers device (window start; does not occupy a room)
{ "type": "device_register", "accountId": "me", "device": { "id": "<deviceId>", "name": "Windows",
  "platform": "windows", "projects": ["D:\\pi-myself"] } }

// Extension room_register adds account/device fields (old extensions omit -> "Unregistered", compatible)
{ "type": "room_register", "room": { "id": "<sessionId>", "label": "…", "cwd": "…",
  "accountId": "me", "deviceId": "<deviceId>", "deviceName": "Windows", "platform": "windows" } }

// Session manifest upsert (full=true for full reconciliation; otherwise incremental)
{ "type": "session_manifest", "accountId": "me", "deviceId": "<deviceId>",
  "full": true, "updatedAt": 1791437613000,
  "sessions": [ { "id": "<sessionId>", "cwd": "…", "name": "…", "messageCount": 128,
                  "sizeBytes": 86016, "createdAt": 1, "updatedAt": 2, "active": true } ],
  "removed": ["<deleted sessionId>"] }

// — viewer <-> relay (7002) —

// Browse a device's session manifest (returns even while offline — reads index; all online=false when offline)
{ "type": "get_sessions", "id": "c9", "deviceId": "<deviceId>" }
{ "type": "session_list", "id": "c9", "deviceId": "<deviceId>",
  "sessions": [ { "id": "<sessionId>", "name": "…", "cwd": "…", "messageCount": 128,
                  "updatedAt": 2, "active": true, "online": true } ],
  "truncated": false }

// room_list adds device roster and account/device fields (broadcast cadence unchanged)
{ "type": "room_list",
  "devices": [ { "id": "<deviceId>", "accountId": "me", "name": "Windows",
                 "platform": "windows", "online": true, "projects": ["…"], "cwd": "…" } ],
  "rooms": [ { "id": "<sessionId>", "accountId": "me", "deviceId": "<deviceId>",
               "label": "…", "cwd": "…", "online": true, "busy": false, "viewers": 1 } ] }
```

**Extend command addressing to device level** (core of the harness): `command` adds optional `deviceId` (replacing `room`).
Relay routing rule: `deviceId` -> local connection of the device's **current active room**; no active room -> `ack` returns `device_no_active_session` (readable message: `"This device has no running session; open pi first"`).
Device-level command allowlist (phase 1): `switch_session` / `new_session` / `fork` / `clone` / `get_state` / `get_sessions` — **all existing session commands, zero new execution surface**. Messaging commands like `prompt`/`steer` must still target a room (mirror semantics bind them to a specific session).

**Error code enum** (added to contract for frontend branching):
`no_device` (device never registered) / `device_offline` (registered but disconnected) / `device_no_active_session` / `session_not_found` (`sessionId` absent from manifest) / `manifest_stale` (dropped due to older `updatedAt`, log only).

**Session library paging.** Older viewers read the newest `maxSessionsListed` rows by default. With `session.pages` they can request a continuation. `session.changes` refreshes a previously read window. See the [personal data API](personal-data-api.md) for cursor invalidation, byte limits and complete upload rules.

## 6. Three Session States and UI Flow (Replaces "Offline Replay")

| State | Determination | Web Behavior |
|---|---|---|
| **Active** (inside window and current room) | `room.online` (with window open) | Subscribe directly; mirror / message / command (existing) |
| **Inactive on device** (inside window, in manifest, not a live room) | Present in manifest + room offline | Click `"Start"` -> `harness_start{deviceId, sessionId}` -> device launches pi with that file -> new room joins `room_list` -> auto-select & subscribe |
| **Manifest-only** (device offline, present in index) | No connection window running | **Visible** in list (name/cwd/count/timestamp from index); actions disabled; hint `"Run the connect command on the computer"`; **no history replay promise** |

Key UX shift (relative to `device-harness.md` §9): **offline devices show a readable manifest that cannot be opened**, replacing the old "view history" promise. Note that "offline" means no connect command is running (not necessarily powered off) — a powered-on machine without the command running looks identical to a powered-off one, which is precisely the least-privilege floor model.

Switch race: viewer clicks `"Open"` -> command in flight -> device switches -> room comes online, button shows loading meanwhile; if another viewer clicks the same session -> device-side serialization (pi session ops are already serialized in the extension command queue) decides the winner, and the latecomer follows `room_list`.

## 7. Relay-Side Storage Responsibility Split

| Responsibility | Current (`store.js`) | New (`index.js` + RAM) |
|---|---|---|
| Chat transcripts | Disk jsonl (every message) | **Not persisted**; active rooms retain one snapshot cache in RAM (`room.snap`, existing TTL) for late subscribers; if absent, ask extension to re-push (`resend_snapshot` in §8) |
| Room metadata (`label`/`cwd`) | In-memory registry + inferred from snapshot | Registry memory unchanged; **new persistence source = matching row in device's `sessions` index** |
| Room placement under device | None | `rooms[].accountId/deviceId` (carried by `room_register`) |
| Device roster | None | `data/accounts/admin/devices.jsonl` (upserted on every attach) |
| Session manifest | None | `data/accounts/admin/sessions/<device>.jsonl` |
| `list_sessions` (viewer-initiated pull) | None | New `get_sessions` frame -> reads index file (does not disturb device) |

**`resend_snapshot` (small protocol addition)**: when a viewer subscribes to an online room whose RAM snapshot cache is missing, the relay sends `{type:"resend_snapshot"}` to local and the extension replies with a `snapshot` (existing frame). This replaces assembling from disk.

## 8. Migration (Incremental, Behind a Flag)

1. **New deployments**: `PI_REMOTE_PERSIST_TRANSCRIPTS` unset = stopped by default — `store.record` becomes a no-op and rooms jsonl files stop being created; `retentionDays` sweep continues as before (cleaning old files).
2. **Upgrading old deployments**: after relay restart, the rooms map rebuilds in memory (online rooms re-register via `room_register`; RAM snapshots refill from the extension's connect `snapshot` — **extensions already push a full snapshot on bind/switch**); legacy jsonl files stay for 30 days and age out, while `store.exists()` continues allowing subscriptions to legacy room IDs (read-once).
3. **Code**: keep `store.js` (legacy path + one release of read compatibility) and add `index.js`; both are small and kept separate.
4. **First connect after upgrade**: extension sends `full` manifest + full snapshot, populating the server index (**zero manual migration**).

## 9. Rollout Order (Reordered, Each Step Independently Deployable)

| Step | Contents | Dependencies | Acceptance |
|---|---|---|---|
| 0 | **Index layer**: `index.js` + `session_manifest` writes + `get_sessions` reads + `accountId/deviceId` on `room_register` | None (missing device fields map to `"Unregistered"`) | E2E: manifest upsert/tombstone/stale drop/`full` reconcile; `get_sessions` readable offline |
| 1 | **Connect command**: `deploy/attach.cjs` — `device_register` + local attach state file + extension window gate + `harness_start` launch (`cwd`/`sessionId`) | Step 0 | E2E (fake window): register / replace / manual disconnection / gate; `started` / `already_running` / 3 error kinds |
| 2 | **UI device/session selection**: `room_list.devices` + `session_list`; offline devices show indexed manifest, connected devices can resume/create | Step 0/1 | E2E + browser: offline shows manifest, connected resumes old session and auto-subscribes |
| 3 | **Device-level command addressing + error codes in contract**: `command{deviceId}` allowlist + 6-code enum | Step 1 | E2E: UI branches for `device_offline` / `cwd_not_allowed` / `session_not_found` |

## 10. Open Decisions

| # | Decision | Recommendation |
|---|---|---|
| D1 | Source of `accountId`: `PI_REMOTE_ACCOUNT` in local `.env` (same value on all devices of one user) / server-derived | Explicit in `.env`, default `default`; transparent for single-user private deploys |
| D2 | Stop persisting transcripts by default (`PI_REMOTE_PERSIST_TRANSCRIPTS`) | Yes, off by default; primary driver of the cost reduction |
| D3 | Device-level command allowlist boundary | Start with the allowlist (§5); messaging always targets a room |
| D4 | Show last manifest for offline devices | **Yes** (tagged `"Offline"`) — that is the value of the index; configurable to hide |
| D5 | Manual connection control | No duration limit. Use `--stop`, `--pause` or `--resume`. |
| D6 | Allow web UI to disconnect a device | Yes (helpful when a window is left open); closes only the window, never local pi |

> Once D1/D2 are settled, start §9 step 0 (`index.js` + manifest protocol + E2E) alongside step 1 (connect command); steps 2/3 depend on step 1.
> D4/D5/D6 do not block starting — implement recommended defaults and adjust anytime.
