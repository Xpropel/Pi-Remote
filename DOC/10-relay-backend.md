# Backend Detailed Design: Relay Application Logic (Device Window / Manifest / Command Routing)

> This note describes the original relay design. See [personal protocol 5](../protocol/relay-sync.md) and [the data API](personal-data-api.md) for current behavior.

> Scope: application logic in `relay/*.js` (runs on the cloud server, but belongs to the application rather than ops; see `DOC/30-server-ops.md` for deployment and operations).
> This document is a design description covering structure and interfaces; it does not contain implementation code.

## Personal installations on a single computer

The personal installer binds the device listener and primary viewer to IPv4 loopback. The optional local-network listener shares viewer state and limits, serves the same application, and closes its sockets when the selected address or file-based approval disappears. It never starts a device listener on the additional interface.

`relay/readiness.js` verifies a co-located service. The read-only `--status` command, device supervisor and doctor query both listeners with independent nonces. Replies identify the channel and a fresh shared boot identifier. A keyed check covers the nonce, protocol, ports, active credentials and storage locations. No credentials, user paths or room names are included in the request or returned in plaintext. The route rejects browser origins and non-loopback requests. Static HTTP 200 responses, a split pair of services and old binaries without these checks are insufficient for automatic reuse. The viewer's HTML and JavaScript entry are checked separately so the app can be repaired without terminating a working service.

The optional loopback WebSocket greeting applies to supervised local devices and to reconnects from a browser that has already authenticated with a personal loopback listener. Compatible clients request it using a fresh public challenge. They withhold the token until verification. Registered browser identities keep their independent challenge flow. Ordinary remote-server clients retain the existing handshake. These checks are intended for accidental port reuse. They provide no transport encryption, do not protect against an untrusted computer, and do not replace TLS outside loopback.

## 1. Module Breakdown and Responsibilities

| Module | Current State | New Role |
|---|---|---|
| `relay/index.js` | Does not exist | **New module**: reads/writes the three-tier account/device/session index (upsert / tombstone / reconcile / query), persisted as JSONL |
| `relay/server.js` | Dual-port relay + store serving | Frame handling additions: `device_register` / `session_manifest` / `get_sessions` / `resend_snapshot`; device-level addressing for `command`; extended fields on `room_register`/`room_list`; config options; `store.record` downgraded |
| `relay/store.js` | Full transcript storage | **Downgraded to compatibility read-only**: `record` becomes a no-op (unless `PI_REMOTE_PERSIST_TRANSCRIPTS=1`); `exists/assemble` kept for one release to view legacy rooms |

### 1.1 File Split (Protocol v4 Round 1 S6)

`server.js` retains only assembly and startup; the rest is split by responsibility (moved line-for-line with identical behavior). Dependencies point strictly upward in the table with no cycles:

| File | Responsibility | Dependencies (within relay) |
|---|---|---|
| `util.js` | Logging and quiet switch (`log` / `setQuiet`), id allowlist, timing-safe comparison | — |
| `config.js` | `DEFAULT_CONFIG`, `loadConfig` (`config.json` + env vars), `normalizeAccount` | `index` |
| `wire.js` | Protocol v4: `RELAY_VERSION`, `RELAY_CAPS`, handshake parsing, error frames / `ack` / snapshot frames, backpressure-aware `send` / `broadcast` | `util`, `config` |
| `conn.js` | Shared connection logic: auth timeout, binary and malformed JSON handling, rate limiting, heartbeat | `util`, `wire` |
| `commands.js` | Command timeout table, allowlist and error messages, waiter and dedupe tables | `util`, `wire` |
| `devices.js` | Device roster: platform and path rules, allowlist sanitization, account binding, `room_list` device items | `util`, `config`, `index` |
| `pairing.js` | Pairing codes, pairing rate-limit source (`requestSource`), device token verification | `util`, `devices` |
| `rooms.js` | `Rooms` (room table, roster broadcast), resend fallback, image downgrade, local message ownership | `util`, `wire`, `devices`, `index` |
| `web.js` | Viewer port HTTP: static pages, `/healthz` body | `util`, `wire`, `devices` |
| `local.js` | Port 7001 channel: all frames for extensions and attach windows (including `pair`) | All layers above, `store` |
| `viewer.js` | Port 7002 channel: all page WebSocket frames | All layers above, `store` |
| `server.js` | `startRelay` (shared `ctx`, `Rooms`, store and index, scheduled eviction), `main`; exports match pre-split | All |

- Deployment scripts already upload every `.js` file under `relay/`, so adding files requires no script changes; `server.js` remains the systemd entry point.
- Log silencing is a process-wide switch: `startRelay` calls `setQuiet` from `cfg.quiet`; if two relays run in the same process, the later one wins (same as before the split).

## 2. In-Memory Structures (assembled in `startRelay`, `Rooms` in `rooms.js`)

```
devices: Map<deviceId, {
  accountId, name, platform, projects: string[],
  conn: ws | null,            // window connection (attach command)
  online: boolean,
  windowExpiresAt: number | null,
  lastAttachAt: number,
  activeRoomId: string | null, // current active room on this device (most recent room.online)
  startInFlight: boolean       // serial lock for harness_start
}>
rooms: existing structure extended with { accountId, deviceId } (defaults to "Unregistered device"/null)
rosters: RosterPublisher  // per-viewer bases, shared within a pruned broadcast group
sessionChanges: SessionChanges  // bounded ID and version history for conditional reads
```

`activeRoomId` maintenance: set on `room_register` (when the room is online); cleared on `room_offline` (if it points to that room); unaffected by device disconnect (rooms are independent).

## 3. `index.js` Design

### 3.1 Files and Directories

```
data/accounts/index.jsonl                             Account rows (kind=account)
data/accounts/<accountId>/devices.jsonl               Device rows (kind=device)
data/accounts/<accountId>/sessions/<deviceId>.jsonl   Session rows (kind=session)
```

- Path safety: `accountId/deviceId` are filtered to `[A-Za-z0-9_-]` (all other chars -> `_`, truncated to 64).
- Disk write strategy: **append + batched flush** (reuses the 200ms batching idea from `store.js`; index write volume is tiny, so flushing immediately is also fine — pick the simple option: one coalesced write per manifest, with `fsync` left to the OS).

### 3.2 API (Function-Level Semantics)

| Function | Semantics |
|---|---|
| `touchAccount(accountId)` | Upsert the account row in `accounts/index.jsonl` (`firstSeenAt`/`lastSeenAt`) |
| `upsertDevice(accountId, device)` | Upsert `devices.jsonl`: `name`/`platform`/`projects`/`lastAttachAt`/`updatedAt` |
| `listDevices(accountId)` | Read `devices.jsonl` -> merge into Map -> array (sorted by `lastAttachAt` descending) |
| `applyManifest(accountId, deviceId, {full, updatedAt, sessions[], removed[]}, nowAt)` | See §3.3 |
| `listSessions(accountId, deviceId, {limit})` | Read session file -> merge into Map (tombstones marked `deleted`) -> filter out `deleted` -> sort by `updatedAt` descending -> `limit` |
| `getDeviceRow(accountId, deviceId)` | Single device row (returns `null` if absent, driving `no_device`) |

### 3.3 `applyManifest` Processing Rules (Core)

1. **Frame validation**: `accountId/deviceId` are required (if missing -> log and drop); if `sessions` is not an array -> drop.
2. **Frame-level freshness**: compare against in-memory `lastManifestAt` for this device; if older -> log `manifest_stale` and drop.
3. **Row-level freshness**: compare each row's `updatedAt` against the stored row in file; if older -> skip that row.
4. **`full=true` semantics (authoritative recompute)**:
   - IDs in the frame -> upsert (and write to disk);
   - IDs **present in the file but missing from the frame** -> set `active` to `false` and write to disk (meaning "no longer active locally"; do not delete the row — the file may still exist locally and simply fell outside the latest 200);
   - `removed[]` -> write tombstone rows.
5. **`full=false` (incremental)**: only upsert rows in the frame + `removed` tombstones.
6. **Truncated frame**: when `truncated:true`, skip step 4's "missing -> false" sweep (prevents truncation from clobbering active flags).
7. **Online flag**: the `active` column only reflects local active state; `online` (room online) is read live from `rooms` and is never persisted.

### 3.4 Read Path (`get_sessions`)

1. Resolve the authenticated account and read the registered device. Return `no_device` on absence and `server_error` on a read failure.
2. Reuse the device's ordered index until a write or eviction. Filter deleted rows and pending removals before paging. Derive `online` from a live room owned by this device and account.
3. Match each `session_list` to its original `id` and `deviceId`. A registered device can be offline. With `session.pages` the client can request older pages, revalidate a revision, and optionally request `session.changes` for the entire loaded window. With `session.search`, `search_sessions` can read matching metadata past that window without extending it.
4. See the [personal data API](personal-data-api.md) for the full wire contract, invalidation rules and recovery tests.

## 4. Frame Handling Design (local channel in `local.js`, viewer channel in `viewer.js`)

### 4.1 `device_register` (local channel)

```
1. Validate role=local (7001 is already authenticated) + required fields (accountId/device.id/name/platform)
2. If an existing window connection has the same deviceId and conn !== ws:
     send {type:"device_replaced"} to old conn and close it (do not touch the device's room connections)
3. devices.set(...): conn=ws, online=true, windowExpiresAt, lastAttachAt=now
4. index.upsertDevice(accountId, device) + index.touchAccount(accountId)
5. Broadcast room_list (devices changed)
6. On local disconnect (ws close): if devices.get(id).conn === ws -> online=false, conn=null, keep activeRoomId
```

- Do **not** write `online:false` to disk on disconnect (the file records only the roster and last-seen time; online state is in-memory).
- Unregistered compatibility: if a room registers without `deviceId` -> inject a fixed placeholder device `{id:"Unregistered device", online:false}` in the `devices` view.

### 4.2 `session_manifest` (local channel)

- Accept frames only from that device's **window connection or active room connection** (`ws._deviceId === deviceId` or a room of that device has `local === ws`); otherwise drop and log.
- Route through `index.applyManifest` (§3.3); disk write failures must not disrupt session forwarding (`try/catch` + log).
- The relay coalesces roster broadcasts. Metadata changes advance the device library revision. A negotiated `room.delta` viewer receives changed rows only when the patch is smaller than a snapshot.

### 4.3 `get_sessions` (viewer channel)

- The relay reads `{type:"get_sessions", id, deviceId}` from the index synchronously. `relay/sessionPages.js` returns one result or a correlated error without waiting for a device.
- Missing `deviceId` -> `error{code:no_device}`.
- The viewer token bucket still applies. A throttled negotiated read may include `retryAfterMs`.

### 4.4 Device-Level `command` Addressing

```
When msg.deviceId is present:
  dev = devices.get(deviceId)
  !dev || !dev.online            -> ack(false, device_offline)
  !dev.activeRoomId              -> ack(false, device_no_active_session)
  msg.command not in WHITELIST   -> ack(false, "This command requires specifying a room")
  room = rooms.get(dev.activeRoomId) -> existing command path (wireId/commandWaiters/timeout unchanged)
When msg.deviceId is absent -> existing room-based addressing unchanged
```

- `harness_start` uses the **same path**, except: relay-side timeout is 10s (`harnessStartTimeoutMs`); once forwarded to local, the local machine launches the process and replies with `command_result`.
- `already_running` detection for `harness_start` lives in the **local attach command** (it knows which process it just spawned), and the relay may also pre-check: if an `online` room already exists for `deviceId+cwd` -> immediately reply `already_running{roomId}` (**no need to forward locally**, saving a round-trip).

### 4.5 `resend_snapshot` (relay -> local)

- Trigger: a viewer sends `subscribe` for an `online` room whose `room.snap` is empty or TTL-expired.
- Send `{type:"resend_snapshot", room}` to the room's local connection and arm a 3s fallback timer: if no `snapshot` arrives -> reply to the viewer with `{messages:[]}` + `snapshotPending:true`; a later `snapshot` naturally replaces it (the frontend rebuilds from `snapshot` frames).
- `snapshotPending` is a new field (`snapshot` frame + `snapshotPending?:boolean`); older UIs ignore it.

### 4.6 `room_register` / `room_list` Extensions

- `room_register`: read `msg.room.accountId` (default `admin`) / `deviceId` (default `null` -> display name `"Unregistered device"`) / `deviceName` / `platform` -> store in `rooms[id]`.
- `room_list`: `devices = index.listDevices(admin)` mapped + overlaid with in-memory `online`; room items gain `accountId/deviceId`. `list()` keeps existing `includeOffline` semantics (`devices` is unaffected by it).
- Retain "last known manifest visibility": disconnected devices must still appear in `devices[]` (sourced from file rows).

### 4.7 `store.js` Downgrade Switch

- Config `persistTranscripts = !!process.env.PI_REMOTE_PERSIST_TRANSCRIPTS` (default `false`).
- `false`: `record()` returns immediately; `flush` timer does not start; `exists()` kept (compatibility for subscribing to legacy rooms); `assemble()` kept.
- `true`: behavior is identical to before (rollback path).
- `retentionDays` sweep stays unchanged (cleans only `data/rooms`, never touches `data/accounts`).

## 5. Configuration Items (`DEFAULT_CONFIG` Additions)

| Key | Default | Source |
|---|---|---|
| `persistTranscripts` | `false` | `PI_REMOTE_PERSIST_TRANSCRIPTS` |
| `accountsDir` | `data/accounts` | Fixed |
| `maxSessionsListed` | `200` | Per reply, subject to the negotiated limit and available wire bytes |
| `harnessStartTimeoutMs` | `10000` | Fixed |
| `resendSnapshotWaitMs` | `3000` | Fixed |
| `deviceWhitelist` | `switch_session/new_session/fork/clone/get_state/get_sessions/harness_start` | Fixed (constant in code) |

## 6. Relationship with Existing Mechanisms (Unchanged List)

`ack` id matching and dedupe table (`boot+id`), default 16s command timeout (except `harness_start`), 90s for `regenerate/compact`, rate-limit exempt list (addition: `get_sessions`), slow-consumer termination, `usage_state` broadcast, epoch/generation, image downgrade, `ESSENTIAL_FORWARD` — **all unchanged**.

## 7. Errors and Edge Cases

| Case | Behavior |
|---|---|
| Manifest from an unregistered device (no `deviceId`) | Drop + log (do not create index) |
| Non-`admin` `accountId` (future multi-account) | Accepted and stored under that account's directory; UI displays only `admin` for now |
| Index file missing during `get_sessions` | Return empty `sessions[]` (not an error — device registered but never reported) |
| Window connection and room connection share the same ws (impossible by protocol split) | Defensive check: `ws._deviceId` and `ws._room` are mutually exclusive |
| Disk write failure | `try/catch` + log; must not affect the main forwarding path |

## 8. Testing and Acceptance (Backend Side)

**Unit-level (in-process relay, driven by fake frames)**:
1. `applyManifest`: upsert overwrite / tombstone / stale `updatedAt` frame drop / `full` missing -> false / truncated frame safety / row-level freshness.
2. `get_sessions`: readable while disconnected / `online` annotation / `limit` truncation / `no_device`.
3. `device_register`: registration / same-id replacement (old connection receives `device_replaced`) / disconnect mutates memory only.
4. `command` addressing: `device_offline` / `device_no_active_session` / non-allowlisted rejection / normal routing to active room.
5. `harness_start`: `already_running` pre-check (replied in-process without forwarding locally) / 10s timeout ack.
6. `resend_snapshot`: 3s fallback / replacement by late-arriving snapshot.

**E2E (reuses the existing suite, fake device/extension connecting to 7001)**:
7. Fake window connection registers -> appears in `room_list.devices` with `online=true`; disconnects -> `online=false`.
8. Fake extension sends manifest (`full` + incremental + tombstone) -> fake viewer runs 3 rounds of `get_sessions` assertions.
9. Real keeper (`pi --mode rpc`) + real extension: extension does not connect when window gate is closed (pending step 1 integration).
10. Regression: all 72 existing E2E checks pass (additive protocol does not break legacy paths).

## 9. File-Level Change List

| File | Change |
|---|---|
| `relay/index.js` | New (§3) |
| `relay/server.js` | Frame branches in §4; in-memory extensions; config items; `store.record` switch; `room_list` shape |
| `relay/store.js` | Make `record` a no-op (behind switch); leave the rest untouched |
| `relay/config.example.json` | Add documentation notes (no secrets) |
| Deployment | Update `deploy-relay.ps1` to upload `index.js` (see server ops doc §4) |

## 10. Protocol v4 Round 1: Handshake and Error Codes (Relay Side)

See `DOC/71-protocol-v4.md` §1–§2 for the contract; the error code table, capability names, and limits live in `relay/protocol.json` (generated from `protocol/v4.json` by `node protocol/sync.cjs`; do not edit by hand).

### 10.1 Handshake

- Read `auth.proto / caps / client`: missing `proto` or below `minProto` is treated as v3, and higher than this relay is clamped to this relay's version; `caps` retains only names defined in the protocol; `client` retains only short strings for `kind/version/platform`. All three are stored on connection state, and the auth log line includes `proto=… client=…`.
- Success replies on both channels include `proto`, `caps`, and `boot`; local also includes `auth:"legacy"` (shared `localToken` login; `"token"` is only emitted once device tokens are used). v3 clients ignore these unknown fields.
- `caps` comes from `RELAY_CAPS` in `wire.js` and **lists only implemented capabilities**: currently all six from round 1 (`device.token`, `err.v4`, `health`, `msg.cid`, `room.label`, `sync.v3`). Add future capabilities in the same commit that implements them — peers send new frames based on advertised caps.
- Failure: `auth_result{ok:false, error, code:"auth_failed"}`, followed by close code 4003.

### 10.2 Error Codes

All failures leave through two helpers: `errorFrame(code, message, {id, room, deviceId})` (query/protocol-level `error` frames) and `ackFrame(id, false, {error, code})` (commands/writes). Both helpers uniformly do three things: fill `internal` when code is missing; add `retryable:true` for retryable codes (omit the field otherwise); supply the table's default message when no message is provided.

| Scenario | Frame | `code` |
|---|---|---|
| Auth failure / 10s unauthenticated timeout | `auth_result` / `error` | `auth_failed` / `auth_timeout` |
| Binary frame, non-JSON, rate limited | `error` | `binary_not_allowed` / `bad_json` / `rate_limited` |
| Unknown frame type | `error` | `unknown_type` (message preserves the frame name: legacy extensions inspect it to detect `room_label` support) |
| Exception thrown in frame handler | `error` | `server_error` |
| local: incomplete `device_register` or connection already bound to a room; invalid `room_register` id or connection is already a device window | `error` | `bad_args` (legacy `bad_device` / `bad_room` are not in the code table and no client depends on them) |
| `message` / `command` / `abort` room does not exist | `ack` | `no_room` |
| Empty message; device command fails exclusive-or args check; command disallowed at device level | `ack` | `bad_args` |
| Room's local connection is disconnected | `ack` | `room_offline` |
| Device window is offline during `harness_start` | `ack` | `device_offline` |
| `harness_start` serial lock is busy | `ack` | `harness_busy` |
| Command timeout | `ack` | `timeout` |
| Local disconnected; in-flight command outcome unknown | `ack` | `result_unknown` |
| `history` (deprecated) | `ack` | `unsupported` |
| Local `command_result` failure | `ack` | Pass through local `code`; if missing (legacy extension), fill `internal` and keep message verbatim |
| `remote_message_failed` (both top-level frame and `event` paths) | `room_event` | Same as above |

Device command codes `no_device` / `device_offline` / `device_no_active_session` / `cwd_not_allowed` / `session_not_found`, `get_sessions` codes `no_device` / `timeout` / `server_error`, and `subscribe` codes `no_room` / `room_full` remain unchanged except for the added `retryable` field.

`test/relay.test.js` has a source-scanning test asserting that every hardcoded code in `relay/*.js` exists in the code table. To add a new code, update `protocol/v4.json` first and then re-run sync.

### 10.3 Message `cid` (`msg.cid`)

`cid` is generated by the web client in the format `[A-Za-z0-9_-]{1,cidMax}`, validated by `cleanCid` in `store.js`.

| Stage | What the Relay Does |
|---|---|
| viewer `message` frame carries `cid` | If invalid, reply `ack{code:"bad_args"}` and do not forward; if valid, include it on the forwarded `message` frame only when the extension declared `msg.cid` (legacy extensions receive unchanged frames) |
| viewer `command` for `prompt` / `steer` / `follow_up` | If `args.cid` is invalid, reply `bad_args`; if valid, forward as-is inside `args` |
| local `event`: `remote_message` / `remote_message_delivered` / `remote_message_failed` | Strip invalid `cid`, forward valid `cid` verbatim to viewers; `remote_message_delivered` is not persisted and is sent as a critical frame (never skipped under viewer backpressure) |
| local top-level `remote_message_failed` | Carry valid `cid` into the viewer event and remove the echo matching it |
| Store | `remote` rows store `cid`, and echoed messages in snapshots carry `cid`; failures with `cid` remove only that entry (no-op if unmatched), while failures without `cid` (legacy extension) fall back to removing the latest matching text; when a pi user message supersedes an echo, duplicate texts dequeue FIFO (oldest first), and reopening the index (legacy files without drop rows) follows the same rule |

### 10.4 Device Tokens and Pairing (`device.token`)

See `DOC/71-protocol-v4.md` §4 for the contract.

Current clients register a public key and receive `keyRegistered: true`. A paired computer may have no device token. A viewer declaring `device.pair-status` receives a non-secret reference to correlate its own code with the resulting roster entry. See the current flow in section 4 of the protocol. The token exchange below describes compatibility with earlier clients.

**Pairing codes**: viewer `pair_create{id, name?}` -> `ack{data:{code:"XXXX-XXXX", expiresAt}}`. Codes live in memory only (`ctx.pairCodes`), use the alphabet and length from `limits`, expire after `cfg.pairCodeTtlMs` (default `limits.pairCodeTtlMs`, shortenable in tests), and allow at most 20 unused codes at once; logs never print the code itself.

**`pair` frame** (port 7001, first frame on an unauthenticated connection):

1. Per-source rate limit: if a source hits 10 failures within 1 minute -> `pair_result{code:"rate_limited"}`, even with a valid code (the code is not invalidated); other sources are unaffected.
   The source (`requestSource`) is the peer IP, mapping IPv4-mapped addresses back to IPv4 and grouping IPv6 by `/64`; if the peer is loopback and sends `X-Forwarded-For` (local reverse proxy, e.g., Caddy forwarding `wss` to `127.0.0.1:7001`), use the last hop; non-loopback peers are not trusted for that header (clients can spoof it).
   Failure tracking is in memory only (`ctx.pairFailures`: source -> failure timestamps in the past minute), capped at 1000 sources (evicting the least recently failing entry); periodic timers prune expired entries.
2. Codes are case-insensitive and ignore spaces and hyphens; missing -> `pair_invalid`, expired -> `pair_expired` (both count toward the source's failure tally, logged as `Pairing failed:` with source).
3. `device.name` (defaults to `name` from `pair_create`) and `device.platform` are required; `device.id` is optional (`[A-Za-z0-9._-]` only); otherwise `bad_args` and the code remains valid.
4. When `id` is omitted, the relay generates a UUID; generate a 32-byte token (`base64url`), write its SHA-256 to `device-tokens.jsonl` (revoking old tokens for the same device), write the device into the roster (`name/platform`), and consume the code. Disk write failure returns `server_error` and leaves the code valid for retry.
5. Disconnect all active connections using that device's old token (send `error{code:"device_revoked"}` first, then close with 4003).
6. Reply `pair_result{ok:true, accountId, deviceId, deviceToken}`, close the connection (1000), and broadcast `room_list`.

**local auth**:

| `auth` Frame | Result |
|---|---|
| Registered key | Challenge authentication binds the connection to the registered device. Revoked keys are refused. |
| Includes `deviceToken` | Authenticates strictly by token with no fallback to shared token. Compare token SHA-256 via timing-safe compare against every row in the account: mismatch -> `auth_failed`; belongs to another device -> `device_mismatch`; belongs to this device but revoked -> `device_revoked`. Success -> `auth:"token"`, echoes `deviceId`, binds connection to that device |
| Includes only `token` (shared `localToken`) | Succeeds with `auth:"legacy"` while `cfg.allowLegacyLocal` is truthy (disabled via `PI_REMOTE_ALLOW_LEGACY_LOCAL=0`); otherwise `auth_failed` |

All failures send `auth_result{ok:false, code, error}` followed by close code 4003.

**Binding**: when a token-authenticated connection sends `device_register` (`device.id`), `room_register` (`room.deviceId`; missing counts as mismatch), or `session_manifest` (`deviceId`) for a device other than its bound device -> `error{code:"device_mismatch"}`, drop the frame, keep the connection open. The account is taken from the token's account. Connections using the shared token are exempt from this rule (transition period).

**Revocation**: viewer `device_revoke{id, deviceId}` -> missing `deviceId` returns `bad_args`; if absent from roster, memory, and token table -> `no_device`; otherwise revoke its registered key and all its tokens, disconnect its window and extension connections (regardless of auth mode), reply `ack{data:{revoked, closed}}`, and broadcast `room_list`.

**Roster**: each entry in `room_list.devices[]` adds `auth` (auth method of the online window connection: `"key"` / `"token"` / `"legacy"`, or `null` when offline) and `paired` (whether an active key or token exists). The `"Unregistered device"` entry stays `{id, online}`. The token table is cached in full in memory (`AccountIndex.tokenCache`, write-through to disk before updating cache), so broadcasting the roster never hits disk.

### 10.5 Health Check and Index Cache (`health`)

**`GET /healthz`** (port 7002, `GET`/`HEAD`, no token required) -> `{ok:true, proto, version, uptimeSec, rooms:{online,total}, devices:{online,total}, viewers}`, with `Cache-Control: no-store`.

- `rooms` counts from `rooms.list()` (matches what viewers see; offline rooms pending eviction are excluded); `devices` counts from the roster excluding the `"Unregistered device"` entry; `viewers` is the count of authenticated viewer connections.
- `version` is the `RELAY_VERSION` constant in `relay/wire.js` (deployments ship only `relay/`, so `package.json` on the server does not track releases and cannot be used); `uptimeSec` counts from startup of this relay instance.
- Returns counts and version only: no room names, paths, device names, or IDs.

**Index cache**: `AccountIndex` caches the merged results of `index.jsonl`, each account's `devices.jsonl`, and each device's `sessions/*.jsonl` in memory (`fileCache`). Each file is read once on first use; subsequent queries (`findDevice` / `listDevices` / `getDeviceRow` / `listSessions` / `getSession`, plus every roster broadcast) do not touch disk. Write-through: append to disk first, update cache on success, then compact by size as before (compaction rewrites the file from the merged cache). `applyManifest` reconciles against a copy of the cache so disk failures leave the cache untouched. Read errors other than `ENOENT` are not cached and retry next time. Trade-off: manually editing these files at runtime has no effect until the relay restarts.
