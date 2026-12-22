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
   - To migrate plaintext history, send a complete snapshot with `enc:1`, `ackFp`, `rckWrap` and `migration:{msgCount,lastHash}` on the same frame.
     Keep the branch epoch unchanged. The relay keeps the old generation readable until validation and storage succeed.
     On a negative `migration_result`, retry from a fresh idle anchor. A reconnect that already sees the committed encrypted
     generation resumes ordinary sync. For older extensions that signal migration by incrementing the epoch and declaring
     encryption during registration, the relay requests the migration snapshot first and holds the declaration on that socket.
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

`subscribed` confirms the subscription. If the relay is still indexing stored history, it waits for the index
before caching or sending that snapshot. It uses the latest request for that room and skips viewers who have left.
If the host disconnects while a viewer is waiting for its first snapshot, the relay sends the available offline
snapshot with known final delivery receipts to the viewers still subscribed.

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
  scope     = ["room", accountId, deviceId, roomId] as JSON for a room, or deviceId for a device command
  ```

  - Arguments are **canonically serialized** (sorted object keys, array order preserved) before hashing, so different key orders map to the same request.
  - The key binds `scope`, `command`, the `args` digest, and the client key. **Reusing the same key with a different command or arguments
    will not hit this command cache**. The relay checks the request independently, including the message ID rules below.
  - Only the digest enters logs/Maps; message bodies and large base64 payloads are never placed in the key.

The viewer's successful `auth_result` also advertises `maxPayloadBytes`, the relay's
inbound limit on one uncompressed WebSocket frame. The web client counts serialized
UTF-8 bytes, including JSON escaping, attachments and frame fields. The default for
relays that omit the field is 256 KiB. An oversized draft stays editable.

When a saved account file cannot be read, `auth_result.metadataReadPending` warns that
the corresponding data may be missing. An unavailable preferences snapshot is omitted
instead of initialized as a new account. Schedule and preference writes return
`server_error` until recovery. Live inbox changes are merged after the read succeeds.

### 3.3 Hit Semantics

A relay advertising `command.lookup` accepts `lookupOnly: true` on retries. The relay
may return the prior response or attach to the original request. A cache miss returns
`result_unknown` without starting a command. The current web client uses this mode
for automated write retries on the same relay. With an older relay it reports an
unknown outcome instead of repeating a write. Reads can still run again. Repeating
the same ID on one socket does not start a second timer or deliver two final replies.

On a reconnect to the same process, a viewer can add `checkUnsent: true` to a
lookup for a message it never saw accepted. If the original socket closed
while the relay was saving the send reservation and the relay then abandoned
that attempt **before dispatch**, the relay keeps one short-lived record per
live room. The record contains identifiers and a request fingerprint. It does
not contain message text. An exact match of the request ID, message ID,
scoped deduplication key and session generation can return
`ack{ok:false, code:"offline", dedup:true, notForwarded:true}`. This response
allows the offline queue to reclaim the same message in order, after checking
the current target, ownership, cancellation and receipts. The lookup itself
cannot send a message.

A new attempt for the same message invalidates the record. A real command
result or in-flight request takes precedence. An expired or absent record,
a relay restart or an older peer cannot establish that a message was never
sent. The viewer keeps the ordinary unknown-outcome protection in those cases.

The following table describes an ordinary request without the lookup flag.

| Relay state | On retry with same key | Result |
|---|---|---|
| Unseen key | Forward normally | Send `command_accepted` (no `dedup`); device executes once |
| Completed (`done`) | Do not forward | Immediately send `ack` with `dedup:true` and the first result |
| In flight (not `done`) | Do not forward again | Send `command_accepted` (`dedup:true`) and attach the viewer to the same waiter list |
| Host disconnected during a write | Do not forward again | Send `ack{ok:false, code:"result_unknown", dedup:true}` while the key is retained |
| Host disconnected during a read | Forward when host is available | Read the current state from the reconnected host |
| Timed out but within reconcile window | Do not forward again | Same as in flight; late results still populate the dedupe table so retries can replay them |
| After reconcile window expires with no result | Forward | Treated as a new request and executed again (may also be evicted within `dedupeTtlMs`) |

- The dedupe table retains entries for `dedupeTtlMs` (default 10 minutes) and only evicts **completed entries with no waiters**;
  in-flight entries must never be evicted under capacity pressure.
- The relay budgets serialized UTF-8 results at 256 KiB each and 16 MiB in total, in addition to the 2,000-entry limit.
  Reads can run again after eviction. For writes the relay keeps a compact `result_unknown` receipt until normal TTL or count eviction,
  so loss of a large response cannot by itself trigger a second execution. The original viewer still receives the full response.
- After timeout, the relay keeps entries open for a **reconciliation window** (`COMMAND_RECONCILE_GRACE_MS`, default 60 seconds):
  when the device sends a late `command_result`, the relay still accepts it by `wireId`, runs server-side post hooks
  (such as cleaning up server copies after session deletion), and updates the dedupe table so a retry carrying the key within the window retrieves that result.
  Entries are only cleaned up once the window closes.

### 3.4 Division of Responsibility: `cid` vs `dedupeKey`

- `cid` identifies one message in a room across `prompt`, `steer`, `follow_up`, and legacy `message` frames.
  The extension tracks pending sends and remembers up to 256 recent acceptances per bridge for 10 minutes across socket reconnects.
  A repeated command for a pending message returns the existing queue item. Other known repeats return `result_unknown`
  because acceptance alone does not confirm delivery. Duplicate legacy frames are ignored.
  A deliberate new send uses a fresh `cid`, even for identical text. Preflight failures do not consume a `cid`.
- Before handing a viewer message to the host, the relay appends a timestamp and scoped ID digest to a private
  `.sends` journal. The account, device and room select the file. The same ten-minute window protects up to
  4,096 handoffs across restarts. Full journals refuse a new ID with `busy`. An exact command retry may still
  share the original result. A known ID without that result, even in a different delivery mode, returns
  `result_unknown`. A definitive negative reply or failure to hand off releases the reservation. A timeout
  or lost connection keeps it. A crash between the write and the socket send can leave an undelivered ID
  reserved. Only a terminal receipt can establish the outcome. A legacy frame with no ID has no such protection.
- Short-lived final receipts survive a relay restart. Metadata is scoped by account, device and
  room. The relay restores up to 200 recent receipts per room for ten minutes. A message using
  a settled `cid` without a matching cached command result receives `result_unknown` without a
  second dispatch. Use a fresh `cid` for an intentionally new message.
- A room-addressed command or `schedule_create` may include `expectedDeviceId` and `expectedAccountId`
  from the roster. The relay checks these before forwarding or saving and fails with `session_switched`
  if a different target now owns the room. The web outbox stores the relay endpoint (without credentials
  or URL parameters), account and device alongside the room ID. A previously unbound v1 item acquires
  its target on first claim. Older senders can omit these optional fields.
- With `msg.receipts`, the host keeps at most 200 unacknowledged final events for ten minutes in
  memory. The relay responds with `message_receipt{room,cid,eventType}` after processing the event.
  A reconnect can resend the verdict for the same account, device, room and branch epoch after
  `room_registered`. This never queues another command. The replay omits user content and error details.
  Receiving the same verdict again only acknowledges it. A host restart loses any in-memory results
  that never reached the relay.
- The relay checks the room's encryption state and plaintext policy at creation and again at
  dispatch. A change that disallows plaintext stops the timer and adds an inbox warning before
  any prompt is forwarded. New schedules for rooms without a device ID use the roster's
  “Unregistered device” identity. Earlier records with no device binding retain room-only matching.
- A periodic prompt with `deliveryPending` pauses the next dispatch until the previous run is
  injected or canceled in the host queue. If it missed an interval, its next deadline is one
  interval after the verdict. After ten minutes without a verdict, the timer stops and reports
  `deliveryUnknown`. Late confirmation can correct its outcome without restarting the timer.
- The schedule form uses an independent `creationKey` for each new request. When `schedule.createKey`
  is advertised, reusing the key and all settings (including the original absolute expiry) returns
  the original schedule for as long as it is retained, including after cancellation. A changed target
  or changed settings cannot reuse a key. A new form starts a separate request. On a legacy server,
  check the schedule list before submitting a new form after a lost response.
- A successful host queue cancellation sends a content-free `remote_message_canceled` event with the original
  `cid`. The relay includes `disposition: "canceled"` in snapshot `finalFrames`. Clients remove that pending
  bubble and outbox entry. Canceling a queued run does not stop future occurrences of an interval.
- `dedupeKey` belongs to the **command channel**: it applies only to `type:"command"`. Idempotency for message commands relies on `cid`
  plus the extension-side pending queue; do not mix the two.
- Without a `dedupeKey`, a retry cannot retrieve the previous command result. Message IDs are checked independently.
  Clients that need retry safety (especially delete/rename/switch operations) must send a stable `dedupeKey`.

### 3.5 Result Ownership on Timeout / Disconnect

- Viewer disconnect: the command keeps running; the result stays in the dedupe table so reconnecting and retrying with the same key replays it (`dedup:true`).
- Local disconnect: current waiters fail immediately with `code:"result_unknown"` because the host may already have executed the command.
  For forwarded writes, the relay keeps this failure under the original key within the normal dedupe limits even when all viewers
  disconnected first. A reconnecting viewer can therefore retry against the same relay without repeating the write.
  Reads (`get_*`, `list_*`, queue reads, exports, search and provider model queries) release their keys for a fresh attempt.
  A failed handoff that never reached the host socket is also safe to retry.
- Server-side post hooks (`onResult`) must still run when a late result arrives, even if the viewer is gone and the relay already timed out.

## 4. Preference Sync (`prefs.sync`) Conflict Boundaries

- `prefs_set{subset, baseRev}` may send only changed fields in `subset` (the current UI only sends
  `{mobileNav}`). The relay **merges fields** into the current record: omitted fields keep their existing values and must not be wiped
  by a partial update from another client.
- `rev` is monotonically incremented by the relay and `updatedAt` uses the relay clock; client clocks do not decide conflicts.
- `baseRev` is for diagnostics/logging only: stale values are not rejected (LWW, resolved by arrival order). The sender must align local state to
  `prefs_saved.rev` and accept incoming subsets on `prefs_changed`.
- `prefs_saved` includes `persisted:false` when the current revision has synced in memory and still needs a disk write.
  The relay retries the latest state periodically and during shutdown without emitting another revision.
- `auth_result.prefs` is the current snapshot (`null` when no record exists). Connections that do not declare `prefs.sync` never receive
  `prefs_changed`, and `auth_result` omits `prefs`.

## 5. Request IDs for `usage` Refreshes

- The viewer generates `requestId` for `usage_get{deviceId, requestId, force?}`; the relay echoes it verbatim in
  `usage_snapshot`, so multiple concurrent viewers each receive their own `requestId`.
- The relay sends `usage_refresh{requestId: relayRequestId}` to the device. The device's `usage_snapshot` reply
  must echo the same `relayRequestId` to settle the refresh; snapshots with a missing or mismatched id are treated as late/unsolicited pushes
  and **neither settle the request nor update the cache** (otherwise a stale snapshot could overwrite a freshly triggered forced refresh).
- When no refresh is pending, ignore replies carrying a request ID. An unsolicited push without an ID may warm
  the cache only if its `generatedAt` is newer than the cached snapshot.
- On wait timeout (`usageRequestTimeoutMs`, default 8 seconds) -> return `available:true, stale:true` if cached,
  or `available:false, reason:"timeout"` if not.

## 5.1 Transcript storage status

A viewer with `room.storage` receives `writePending: true` on affected entries of
`auth_result.rooms` and `room_list.rooms`. It clears when the relay has retried
the append and file sync. A command acknowledgement confirms the command result
independently of this flag. A positive `dropped` count can outlast the pending
state. It means some records could not be retained in this process. The original
Pi session is the source to consult when relay history is incomplete.

The personal default keeps transcripts in memory. With persistence enabled,
the relay retries after one second and doubles the delay to a maximum of 30
seconds. A failed batch retains at most 5,000 lines and 64 MiB per room, with
128 MiB shared across rooms, except for pinned generation metadata. In a long
outage the oldest buffered records are removed first. Closing the relay makes
a final attempt and reports an error if unsaved writes remain.

## 6. Compatibility Checklist

- [ ] Send new frames/fields only when the peer declares the corresponding cap; do not strip existing fields from legacy clients.
- [ ] When changing `commandTimeoutMs` tiers, update §3.1 of this document and the timeout table in `DOC/50-protocol-delta.md`.
- [ ] When changing dedupe key composition, update §3.2 of this document, `relay/commands.js`, and
      the "low-10" test case in `test/relay-runtime-hardening.test.js`.
- [ ] When changing incremental vs full snapshot rules for `sync.v3`, update §2 of this document and `test/integration-v4.test.mjs`.
- [ ] When changing preference merge semantics, update §4 of this document and `test/prefs-sync.test.mjs`.
