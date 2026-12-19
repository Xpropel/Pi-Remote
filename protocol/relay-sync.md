# relay sync and deduplication contract (v4)

> This document fills in the executable details for two contracts that only have a one-line summary in `protocol/v4.json`:
> **reconnect sync (`sync.v3`)** and **command idempotency/deduplication (`msg.cid` / `dedupeKey`)**, along with handshake versioning and
> preference sync (`prefs.sync`) conflict boundaries. Frame names and fields remain authoritative in `v4.json` / `relay/protocol.json`;
> this document only defines how both ends align when the same frame is duplicated, out of order, or late, without adding frame types.
>
> After changing the protocol, run `node protocol/sync.cjs` (to sync `v4.json` to the relay and extension copies),
> then run `test/protocol.test.js`, `test/relay-runtime-hardening.test.js`, `test/prefs-sync.test.mjs`,
> and `test/relay-low-fixes.test.js`.

## 1. Versions and Handshake

- `v4.json.proto` is the protocol version currently implemented by the relay; `minProto` is the lowest version it can still understand (currently 3).
- Missing `auth.proto`: treated as a legacy client during the compatibility period; the relay responds with its supported protocol version and filters `caps` by known names.
  This is existing compatibility behavior, **not** silently bumping the protocol version.
- Explicit `auth.proto` that cannot be parsed as an integer, or is `< minProto`: **reject the handshake**; do not accept it as `minProto`. The relay sends
  `{type:"auth_result", ok:false, code:"unsupported", error:"Protocol version is too low...", proto, minProto}`,
  and then closes the connection with `4003`. Both the viewer and local channels follow the same rule.
- `auth.proto > proto`: speak the relay's `proto` (forward compatibility); the client degrades according to `auth_result.proto`
  and `caps` without assuming the relay recognizes future frames.
- `caps` only accepts names registered in `v4.json.caps`; unregistered capability names are excluded from the connection's caps set.

## 2. Reconnect Sync (`sync.v3`)

Sync operates per **room**, anchored by `{rev, seq}`:

| Field | Meaning |
|---|---|
| `rev` | Storage generation / rewrite identifier. Changes when storage is reset, fully rewritten, or advances a generation; a mismatched `rev` means incremental sync is unusable. |
| `seq` | Monotonic sequence number for messages/events in a room. Guaranteed to increase only within the same `rev`. |
| `epoch` | Extension-side branch/instance generation counter (`navigate_tree`, terminal `/tree`, extension instance replacement). An `epoch` change only decides whether to reset storage and does **not** equal `rev`. |

### 2.1 local -> relay

1. After connecting, send `room_register`; the relay replies with `room_registered{room, epoch, rev, seq, msgCount, firstHash,
   lastHash, tailHashes}`. This is the extension-side sync anchor.
2. The extension may send `sync` as a lightweight probe; the relay only resends `room_registered` without modifying registration info.
3. The extension submits content with `snapshot{mode}`:
   - `mode:"append"`: uploads only the tail; `base` must match the stored anchor. On mismatch, the relay sends
     `snapshot_request{room, reason}`, and the extension must resend a full `snapshot` (without `mode:"append"`).
   - Without `mode:"append"`: full snapshot; the relay merges/seeds using head and tail hashes. An empty full snapshot is also authoritative
     (meaning "this session genuinely has no messages yet") and completes waiting viewers with an empty snapshot.
4. After reconnecting, the extension must first inspect `rev/seq/tailHashes` from `room_registered` to decide whether to resume; it must not unconditionally push a full snapshot.

### 2.2 viewer -> relay

1. The viewer subscribes with `subscribe{room, since?}`; `since` is the last received `{rev, seq}`.
2. If `since.rev` matches the current stored `rev` and `since.seq` aligns -> the relay replies with
   `snapshot{delta:true, baseSeq, messages}` (incremental); otherwise it sends a full `snapshot`.
3. After `snapshot`, the relay replays cached state in a fixed order (pending queues, task list, running tools, auto-retry,
   host dialogs, extension status, compaction). **Clients must not insert post-snapshot replay frames as duplicate new messages**;
   deduplicate by `seq` (and overwrite cached frames without `seq` by type/slot).
4. Within the same `rev`, drop any `room_event` with `seq <= last received seq`; only a gap in `seq` should trigger resubscription.
5. A change in `rev` means a storage generation reset: the client clears that room's incremental baseline and rebuilds from the full `snapshot`.

### 2.3 Reconciliation Responsibility

- The relay is authoritative for `rev/seq`; clients only send the anchor they **last successfully applied** and do not advance it on their own.
- When the extension's `room_registered` anchor disagrees with the relay's `rev/seq`, the relay response wins and the extension decides whether to resume or send a full snapshot; the relay does not guess which messages a client missed.

## 3. Command Idempotency and Deduplication (`dedupeKey` / `cid`)

### 3.1 Frames and Timeouts

```
viewer -> relay   {type:"command", id, command, args, room? | deviceId?, dedupeKey?}
relay -> viewer   {type:"command_accepted", id, room?, deviceId?, timeoutMs, dedup?}
relay -> local    {type:"command", id:<wireId>, command, args, timeoutMs, room?, deviceId?}
local -> relay    {type:"command_result", id:<wireId>, ok, data? | error?, code?}
relay -> viewer   {type:"ack", id, ok, data? | error?, code?, dedup?}
```

- `command.id` is the viewer's request id; when forwarding to local, the relay replaces it with a single-use `wireId`,
  and `command_result.id` must echo `wireId`.
- The relay is the sole authority for timeouts: `command_accepted.timeoutMs` is the relay's wait cap (see
  `commandTimeoutMs` in `relay/commands.js` for tiers). The extension may return early with a shorter internal budget,
  but must not wait longer than the relay's `timeoutMs` before replying.
- On timeout, the relay sends `ack{ok:false, code:"timeout", retryable:true}`. This only means "the relay stopped waiting",
  not that the device didn't execute the command. The relay does not invent a "cancel" command for the device (the protocol currently has no safe cancel frame).

### 3.2 `dedupeKey`

- `dedupeKey` is generated by the viewer for **retrying the same logical request** (reconnects, automatic UI retries).
- The relay computes the actual deduplication key as:

  ```
  dedupeKey = scope | command | sha1(stableJson(args))[0:16] | client dedupeKey
  scope     = room.id (room-addressed) or deviceId (device-level command / harness_start)
  ```

  - Arguments are **canonically serialized** (sorted object keys, array order preserved) before hashing, so different key orders map to the same request.
  - The key binds `scope`, `command`, the `args` digest, and the client key. **Reusing the same key with a different command or arguments
    will not hit deduplication** and must execute as a new command (preventing replay of an unrelated prior result).
  - Only the digest enters logs/Maps; message bodies and large base64 payloads are never placed in the key.

### 3.3 Hit Semantics

| Relay state | On retry with same key | Result |
|---|---|---|
| Unseen key | Forward normally | Send `command_accepted` (no `dedup`); device executes once |
| Completed (`done`) | Do not forward | Immediately send `ack` with `dedup:true` and the first result |
| In flight (not `done`) | Do not forward again | Send `command_accepted` (`dedup:true`) and attach the viewer to the same waiter list |
| Timed out but within reconcile window | Do not forward again | Same as in flight; late results still populate the dedupe table so retries can replay them |
| After reconcile window expires with no result | Forward | Treated as a new request and executed again (may also be evicted within `dedupeTtlMs`) |

- The dedupe table retains entries for `dedupeTtlMs` (default 10 minutes) and only evicts **completed entries with no waiters**;
  in-flight entries must never be evicted under capacity pressure.
- Commands with oversized results (such as reads) are not retained long-term in the dedupe table; retries will execute them again. Clients should
  throttle retries accordingly based on result size.
- After timeout, the relay keeps entries open for a **reconciliation window** (`COMMAND_RECONCILE_GRACE_MS`, default 60 seconds):
  when the device sends a late `command_result`, the relay still accepts it by `wireId`, runs server-side post hooks
  (such as cleaning up server copies after session deletion), and updates the dedupe table so a retry carrying the key within the window retrieves that result.
  Entries are only cleaned up once the window closes.

### 3.4 Division of Responsibility: `cid` vs `dedupeKey`

- `cid` belongs to **message injection** (`prompt`/`steer`/`follow_up`): the extension uses it to correlate echo, delivery, and failure events;
  it is not responsible for ensuring a generic command executes only once.
- `dedupeKey` belongs to the **command channel**: it applies only to `type:"command"`. Idempotency for message commands relies on `cid`
  plus the extension-side pending queue; do not mix the two.
- Commands without `dedupeKey` are not deduplicated across retries: the relay only shares the result among waiters attached to the same forwarded attempt.
  Clients that need retry safety (especially delete/rename/switch operations) must send a stable `dedupeKey`.

### 3.5 Result Ownership on Timeout / Disconnect

- Viewer disconnect: the command keeps running; the result stays in the dedupe table so reconnecting and retrying with the same key replays it (`dedup:true`).
- Local disconnect: all entries waiting on that connection fail immediately with `code:"result_unknown"` (the command may already have executed)
  instead of leaving viewers waiting for timeout; keyed entries are removed from the dedupe table so "unknown" is never replayed as a completed result.
- Server-side post hooks (`onResult`) must still run when a late result arrives, even if the viewer is gone and the relay already timed out.

## 4. Preference Sync (`prefs.sync`) Conflict Boundaries

- `prefs_set{subset, baseRev}` may send only changed fields in `subset` (the current UI only sends
  `{mobileNav}`). The relay **merges fields** into the current record: omitted fields keep their existing values and must not be wiped
  by a partial update from another client.
- `rev` is monotonically incremented by the relay and `updatedAt` uses the relay clock; client clocks do not decide conflicts.
- `baseRev` is for diagnostics/logging only: stale values are not rejected (LWW, resolved by arrival order). The sender must align local state to
  `prefs_saved.rev` and accept incoming subsets on `prefs_changed`.
- `auth_result.prefs` is the current snapshot (`null` when no record exists). Connections that do not declare `prefs.sync` never receive
  `prefs_changed`, and `auth_result` omits `prefs`.

## 5. Request IDs for `usage` Refreshes

- The viewer generates `requestId` for `usage_get{deviceId, requestId, force?}`; the relay echoes it verbatim in
  `usage_snapshot`, so multiple concurrent viewers each receive their own `requestId`.
- The relay sends `usage_refresh{requestId: relayRequestId}` to the device. The device's `usage_snapshot` reply
  must echo the same `relayRequestId` to settle the refresh; snapshots with a missing or mismatched id are treated as late/unsolicited pushes
  and **neither settle the request nor update the cache** (otherwise a stale snapshot could overwrite a freshly triggered forced refresh).
- When no refresh is pending, unsolicited `usage_snapshot` pushes from the device may be used only to warm the relay cache.
- On wait timeout (`usageRequestTimeoutMs`, default 8 seconds) -> return `available:true, stale:true` if cached,
  or `available:false, reason:"timeout"` if not.

## 6. Compatibility Checklist

- [ ] Send new frames/fields only when the peer declares the corresponding cap; do not strip existing fields from legacy clients.
- [ ] When changing `commandTimeoutMs` tiers, update §3.1 of this document and the timeout table in `DOC/50-protocol-delta.md`.
- [ ] When changing dedupe key composition, update §3.2 of this document, `relay/commands.js`, and
      the "low-10" test case in `test/relay-runtime-hardening.test.js`.
- [ ] When changing incremental vs full snapshot rules for `sync.v3`, update §2 of this document and `test/integration-v4.test.mjs`.
- [ ] When changing preference merge semantics, update §4 of this document and `test/prefs-sync.test.mjs`.
