# Personal relay synchronization and delivery in protocol 5

Use [v5.json](v5.json) for limits and supported names, [personal.mts](personal.mts) for data codecs, and [the data API guide](../DOC/personal-data-api.md) for queries, mutations and examples. The private team service has its [own API](../DOC/team-api.md). After editing personal contracts, run `npm run sync:protocol` and `npm run check:protocol`.

## 1. Versions and handshake

The personal contract sets `minProto` and `proto` to 5. Both sockets expect the number `5` in `proto`. A missing, string, fractional, older or future value gets `unsupported_protocol` in the corresponding `auth_result`, `pair_result` or `pair_request_result` followed by close code 4003. This happens before processing a token, signature challenge or pairing code. Update attach, the Pi extension, relay and viewers as a unit.

Use one credential per connection. A viewer presents a viewer token or a registered viewer key. A computer uses its registered device key, a device token, or the shared local token if the operator allows it. A key client responds to a challenge before it becomes an authenticated peer. Authorization for management operations is separate. After authentication, registered capability names describe available features within protocol 5. The older names of individual features, such as `sync.v3`, do not select an earlier wire version.

A browser receives the initial rooms, devices, inbox and `rosterRev` in `auth_result`. Apply `update` frames with `op:"roster"` to their exact baseline. Use `roster.get` after a gap. On a changed relay `boot`, discard volatile request correlations and revalidate any saved state.

`viewer.endpoints` supplies the relay ID and advertised connection addresses after authentication.
Use [`controllers.watch`](../DOC/personal-data-api.md#online-devices-and-connection-addresses) for the
online device list. Cancel that query when the last device list closes.

Subscriptions preserve unread results. A client that displays a settled turn sends an `inbox.read` mutation.
Explicit dismissals use `inbox.dismiss`. Both operations match the displayed receipt and account before
publishing a roster change. See [inbox receipts](../DOC/personal-data-api.md#inbox-receipts).

Computer pairing, cancellation and revocation use the [registration mutations](../DOC/personal-data-api.md#computer-registration). A roster's `pairRef` identifies one registration, independently of the computer ID. Invalidate a pending confirmation if either changes or the administrator loses access.

[Viewer registrations](../DOC/personal-data-api.md#viewer-registrations) use a separate, administrator-only `viewers.list` query and `viewers.register`, `viewers.update` and `viewers.revoke` mutations. Directory pages and confirmations are valid only for the account and relay boot that issued them. Discard pending reads and confirmations when `viewer.access` changes.

For a [computer-initiated link](../DOC/personal-data-api.md#computer-initiated-pairing), the pending local socket owns a single request. `pairings.lookup` takes the short code. `pairings.approve` takes the reviewed reference, including on an explicit retry. Replacing the pending request retires that reference. No administrator proof or wrapped grant belongs in the public receipt.

## 2. Reconnect Sync (`sync.v3`)

Sync operates per **room**, anchored by `{rev, seq}`:

| Field | Meaning |
|---|---|
| `rev` | Storage generation / rewrite identifier. Changes when storage is reset, fully rewritten, or advances a generation; a mismatched `rev` means incremental sync is unusable. |
| `seq` | Monotonic sequence number for messages/events in a room. Guaranteed to increase only within the same `rev`. |
| `epoch` | Extension-side branch/instance generation counter (`navigate_tree`, terminal `/tree`, extension instance replacement). An `epoch` change only decides whether to reset storage and does **not** equal `rev`. |

### 2.1 Computer to relay

Each `room_register` claims a single room. The response `room_registered` includes the room, epoch, storage revision, sequence, message count, first and last hashes and recent tail hashes. A `sync` probe reads these anchors without changing writer ownership. An optional request ID is 32 lowercase hexadecimal characters. A page sender waits for that ID on its own connection before advancing. A busy indexing response is not a commit.

- A new empty mirror accepts an initial snapshot. A nonempty tail may carry `truncated:true` and a positive `dropped` count. A whole empty snapshot confirms only an already-empty history.
- A continuation uses `snapshot` with `mode:"append"`, `base:{rev,count,hash}` and the new messages. The relay checks the revision, the exact boundary and any intervening live records. A stale revision gets `history_conflict`. A boundary mismatch may trigger `snapshot_request`. Re-read the active branch before a replacement. Never downgrade an uncertain page transfer to a destructive partial replacement.
- A truncated snapshot can extend a verified overlap. Missing ranges, an empty partial response, a partial append or an unflagged positive drop count cannot reset the original. Only a complete replacement can select another branch. An explicit epoch change within the same process represents a branch switch. On Pi process replacement, account for a new instance before interpreting its epoch.
- For records too large for the reading window, the computer prepares the same bounded display projection before sending the live message or building a snapshot. `message.truncated` describes that one display record. `snapshot.truncated` describes the outer history window. Retain the distinction when rendering and offering copy or retry actions.

#### Migrating a plaintext history

A key-authenticated writer reports its account key fingerprint and registers without a proposed room pointer. While `keyPending:true`, a reservation does not permit regular commands or body writes. An encrypted room must confirm the existing wrap. An empty room may install a new room key. Only a verified migration can convert an existing plaintext mirror.

1. The relay checks the original record count, sequence and storage state. For a complete source it returns `migrationSource:{rev,seq,count,nonce,hints}`. If it returns `migrationBlocked:true`, keep the old history. Resolve missing or damaged files and pending deliveries before retrying. Never treat the absence of readable messages as an empty source.
2. Independently compute SHA-256 over UTF-8 lines. Start with `pi-remote-migration-source-v1`, the room ID, revision and nonce, each followed by LF. Then append each existing message as canonical JSON followed by LF. Recursively sort object keys and preserve array order. Match the old mirror's range in the active branch. Sparse hints identify earlier display truncation, omitted images, missing image addresses and legacy summary timestamps. The expected digest stays on the relay.
3. A small complete candidate carries `enc:1`, `ackFp`, `rckWrap` and `migration:{msgCount,lastHash,sourceDigest}`. Larger candidates carry `migration:{id,baseRev,index,from,total,lastHash,final,sourceDigest}`. Use one nonempty page in flight. Start at index and offset zero, verify each `migration_progress` ID, index, landed count and hash, and set `final` only on the last page. Keep the proposed wrap fixed throughout. No conversion accepts a clipped substitute for a complete original.
4. An explicit `migration_cancel` uses the room and transfer ID. Revocation, source drift, changed keys, an expired reservation or invalid page also cancels unpublished work. The source check allows 75 seconds including queue time. An unfinished page transfer expires after 90 seconds without activity. Page limits are 12 MiB, 4,096 pages, 200,000 messages and 256 MiB in total. A smaller storage or display limit can reject migration. Memory-only service also requires the complete candidate to fit its retained window.
5. Check the successful `migration_result` against the last sent count and hash. A progress receipt cannot activate a room. With persistence on, activation follows a synced candidate and one atomic file replacement. A new `room_registered` advertises the committed encrypted revision. Reconnect to inspect actual state after an uncertain outcome. A negative result keeps the old generation available and never authorizes a plaintext retry.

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

On successful viewer sign-in, `auth_result.transcriptPersistence` is a boolean
reporting the active relay's setting for **new transcript writes**. A missing
field means the viewer cannot determine the setting. This does not describe
older files, computer history, account metadata, scheduled prompts or the
success of individual writes. Check room storage warnings separately.

When a saved account file cannot be read, `auth_result.metadataReadPending` warns that
the corresponding data may be missing. An unavailable preferences snapshot is omitted
instead of initialized as a new account. Schedule and preference writes return
`server_error` until recovery. Live inbox changes are merged after the read succeeds.

### 3.3 Hit Semantics

A relay advertising `command.lookup` accepts `lookupOnly: true` on retries. The relay
may return the prior response or attach to the original request. A cache miss returns
`result_unknown` without starting a command. The current web client uses this mode
for automated write retries on the same relay. Reads can still run again. Repeating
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
a relay restart cannot establish that a message was never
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

### 3.4 Message identity and command retries

- `cid` identifies one message in a room across `prompt`, `steer` and `follow_up`. A bare `message` frame is rejected.
  The extension tracks pending sends and remembers up to 256 recent acceptances per bridge for 10 minutes across socket reconnects.
  Recording a terminal receipt starts a fresh ten-minute window for that ID, even if the message waited
  longer than ten minutes in Pi. Acknowledging the receipt clears its replay copy without shortening this window.
  A repeated command for a pending message returns the existing queue item. Other known repeats return `result_unknown`
  because acceptance alone does not confirm delivery.
  A deliberate new send uses a fresh `cid`, even for identical text. Preflight failures do not consume a `cid`.
- An editable message queued on the computer returns `{ disposition: "queued", queueId }`. Obtain the
  list from `remote_queue_state` or `queue_get`. Plaintext listings and replay can shorten previews to fit
  the viewer connection. Item IDs, order, status, original `textLen` and edit versions survive this step.
  Fetch a truncated entry with `queue_get { id, full: true }` before editing. A full-text read that exceeds
  the connection limit returns `payload_too_large` and leaves the original entry intact.
- During `queue_send` an interrupt may wait for Pi to finish its current turn. New arrivals keep their
  queue position. If `abort` stops the selected item before injection, its command fails with `aborted`
  and is not retryable. The affected message IDs receive their own failure receipts. With an observed
  end of turn and a confirmed idle host, a rejected selection can release the other queued messages.
- Every protocol 5 viewer receives terminal receipts for its subscriptions, including `delivery_receipts` when the relay recovers a previously unavailable report. A viewer does not need to negotiate an extra flag for message IDs.
- A computer can identify the exact remote command behind a user `message_end`. In this case it adds `event.cid`. In an encrypted room it also attaches `event.delivery` with `enc:1` and a ciphertext of up to 2,048 base64 characters. The sealed object is at most 1,024 bytes and contains `type:"message.delivery"`, `room`, `cid` and `bodyHash`. The last field is the lowercase hexadecimal SHA-256 digest of the ASCII string `event.message.ct`. Verify every field before using the association.
- A user `message_start` and its matching `message_end` represent a single delivery. The extension
  pairs the Pi timestamp with the message content across slow hooks. It keeps up to 50 entries per
  session, evicting completed pairs first. When either timestamp is missing, the fallback match lasts
  15 seconds. A distinct end-only message can still confirm its own request.
- A local user entry carries neither field. Equal text or an equal message hash does not prove that a pending remote request was delivered. The relay stores its replacement decision as an internal sequence reference. The user message on disk and in snapshots contains neither the delivery proof nor the ID. A definitive receipt independently resolves its own echo, including after a reconnect.
- Before handing a viewer message to the host, the relay appends a timestamp and scoped ID digest to a private
  `.sends` journal. The account, device and room select the file. The same ten-minute window protects up to
  4,096 handoffs across restarts. Full journals refuse a new ID with `busy`. An exact command retry may still
  share the original result. A known ID without that result, even in a different delivery mode, returns
  `result_unknown`. A definitive negative reply or failure to hand off releases the reservation. A timeout
  or lost connection keeps it. A crash between the write and the socket send can leave an undelivered ID
  reserved. Only a definitive receipt establishes the outcome. All three send commands require a valid `cid`.
- Short-lived final receipts survive a relay restart. Metadata is scoped by account, device and
  room. The relay restores up to 200 recent receipts per room for ten minutes. A message using
  a settled `cid` without a matching cached command result receives `result_unknown` without a
  second dispatch. Use a fresh `cid` for an intentionally new message.
- A room-addressed command includes `expectedDeviceId` and `expectedAccountId`
  from the roster. The relay checks these before forwarding or saving and fails with `session_switched`
  if a different target now owns the room. The web outbox stores the relay endpoint (without credentials
  or URL parameters), account and device alongside the room ID. Review any incomplete local draft before resending it.
- With `msg.receipts`, the host keeps at most 200 unacknowledged final events for ten minutes in
  memory. The relay responds with `message_receipt{room,cid,eventType}` after processing the event.
  A reconnect can resend the verdict for the same account, device, room and branch epoch after
  `room_registered`. This never queues another command. The replay omits user content and error details.
  A matched user message confirms delivery even if Pi reports a subsequent model or extension error.
  Only an unknown outcome may be replaced with a definitive verdict. Duplicate reports leave the original
  timestamp intact. Receiving the same verdict again only acknowledges it. A host restart loses any in-memory results
  that never reached the relay.
- The relay checks the room's encryption state and plaintext policy at creation and again at
  dispatch. A change that disallows plaintext stops the timer and adds an inbox warning before
  any prompt is forwarded. New schedules for rooms without a device ID use the roster's
  “Unregistered device” identity. Earlier records with no device binding retain room-only matching.
- A periodic prompt with `deliveryPending` pauses the next dispatch until the previous run is
  injected or canceled in the host queue. A receipt must reach the relay before
  `lastFiredAt + 600000` (milliseconds). The cutoff uses the relay's receipt time even when a
  batch flush or restart delays processing. A receipt at or after the cutoff can correct the
  outcome but cannot restart the timer. A missing verdict stops the timer with `deliveryUnknown`.
  During startup, an unreadable receipt keeps dispatch paused for up to ten minutes while the
  relay retries the read. If a timely receipt is recovered after an interval was missed, the
  next run is one interval after recovery. Missed runs never accumulate.
  If the timer already stopped, an uncertain last delivery still reports `deliveryUnknown`.
  A later confirmed delivery restores the original stop reason and the queued run time.
  When expiry and the confirmation deadline both pass during a pause, the earlier deadline
  determines why the timer stopped. Expiry wins a tie.
- A verified personal backup restore changes each active schedule to `state:"held"` in the recovered
  copy. These records occupy their original slots but cannot fire, even after a later restart. Use
  `schedules.text` for explicit review, `schedules.cancel` to dismiss, or `schedules.create` with
  `replaces` set to the held ID, a fresh `idempotencyKey` and a new complete schedule. Account, computer,
  room and current access must match. Replacement and retirement commit together. Only the new ID
  can dispatch. A retry of the same request returns the original decision. A competing replacement
  cannot create another timer.
- Each new form uses its own `idempotencyKey`. Reusing that key and all settings (including
  the original absolute expiry) returns the retained schedule, even after cancellation.
  The [personal data API](../DOC/personal-data-api.md#scheduled-messages) specifies the
  required target, query and mutation frames, and the scoped `schedules` update.
- If Pi finishes its queue but the computer cannot identify a particular injection, it sends `remote_message_unknown` with its `cid` and timestamp. The relay keeps the existing echo, records `disposition:"unknown"`, and halts any affected timer with `deliveryUnknown`. A viewer asks the user to check the session and never retries on that signal alone. A later definitive receipt can resolve the same ID. A duplicate or contradictory report cannot reverse a definitive verdict, trigger another alert or refresh its expiration time.
- When the computer hands a command to an extension handler that has no completion callback, `expanded:true` and `disposition:"dispatched"` indicate handoff only. The viewer should not create a waiting chat bubble for that command.
- A successful host queue cancellation sends a content-free `remote_message_canceled` event with the original
  `cid`. The relay includes `disposition: "canceled"` in snapshot `finalFrames`. Clients remove that pending
  bubble and outbox entry. Canceling a single queued run before the confirmation deadline
  keeps future occurrences of an active interval. A late cancellation leaves the timer stopped.
- During a remote stop, the extension only restores the pre-stop terminal draft when every
  returned item matches its original remote submission and the editor contents still agree.
  Local and ambiguous entries stay in the editor. A delivery that settled during the stop
  cannot transfer its outcome to another request with the same text.
- `queue_send` with interruption waits up to ten seconds for the stop response and idle state
  together. A busy result leaves the entry pending for the next normal queue boundary.
  A late response to that interrupt cannot inject the item. Waiting for a user message during
  an ongoing Pi turn does not impose a time limit on that turn.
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
  The relay retries the latest state periodically and during shutdown without incrementing the revision.
- For `prefs.confirm` viewers, snapshots, changes and receipts also carry `savedNavRev` while `persisted:false`.
  This is the last navigation revision confirmed on disk. The tab keeps its latest explicit choice in session
  storage for that login. It can replay against the saved navigation revision after a restart. If another device
  selected a different navigation mode in the meantime, the viewer shows a conflict.
- A successful write retry sends `prefs_changed` to confirming viewers, including the original sender.
  This same-revision update omits `persisted` and `savedNavRev`. The tab releases its pending choice only for
  matching revision, navigation revision, mode and edit ID, or after reconciling a newer snapshot.
- `auth_result.prefs` is the current snapshot (`null` when no record exists). Connections that do not declare `prefs.sync` never receive
  `prefs_changed`, and `auth_result` omits `prefs`.

### Device and workspace model settings

`profile.update` replaces an entire `enabledModels` list or `modelThinkingLevels` map at the
reviewed profile revision. Pi uses all available models for cycling when `enabledModels`
is missing or empty. On the first edit the viewer reads all available choices across
providers at a single catalog revision. Later edits use the complete saved selection.
A search result or a visible page alone cannot supply the initial list.

Keep one or more choices when saving an explicit selection. Clear `enabledModels` with
`null` to return to all available models. Leave Pi-resolved patterns, short names and
thinking suffixes intact when changing other fields. The viewer offers a separate
confirmation before clearing these rules.

Each selection accepts up to 4,096 entries. A qualified key can contain 120 provider
characters, a slash and 160 model ID characters. A single `models.import` still accepts
at most 200 models. The negotiated UTF-8 frame limit applies to the complete request,
including its envelope. If a selection exceeds either limit, edit `settings.json` on
the computer. The viewer never sends a truncated selection. The computer preserves an
unrecognized selection when editing unrelated fields and declines to replace it remotely.

## 5. Usage and storage

`usage.get` uses a viewer query ID. The relay assigns a separate `requestId` to each computer scan. The relay can share a single computer scan across viewers. The last cancellation withdraws the underlying read, and an obsolete response cannot populate the current cache. See [the activity contract](usage-activity.md).

## 5.1 Transcript storage status

A viewer with `room.storage` receives `writePending: true` on affected entries of
`auth_result.rooms` and subsequent roster updates. It clears when the relay has retried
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

## 6. Terminal input and sealed commands

The command names under `sealedRoomCommands` in [v5.json](v5.json) carry protected request and result envelopes in encrypted rooms. A binding ties the operation to the target, command, deduplication key and expected session identity. A replay must preserve the original envelope. A failed protected command returns a protocol code without private host diagnostics.

### Session approval policy

`get_approval_policy` takes `{}` and returns `{revision,scope,allowlist}`. Call it when reviewing a running session. Connecting or navigating must never write policy. Only an explicit save sends `set_approval_policy` with `{expectedRevision,scope,allowlist}`. A successful response contains `{ok:true,revision,scope,allowlist}`. Verify the returned fields against the submitted draft.

A revision is a random 32-character lowercase hexadecimal string. A concurrent edit or session switch invalidates older revisions, including when the policy later returns to identical values. On `revision_conflict` or an uncertain result, keep the draft, read fresh state and require a new decision. Never automatically retry it against a newer revision. Both commands and successful results use the sealed command envelope in encrypted rooms.

Scopes are `read-only`, `workspace` and `full`. The list has at most 64 distinct nonempty strings of up to 160 UTF-16 code units. Reject control characters, line separators and leading or trailing whitespace. Validate the entire replacement before changing either field. Switching to a different Pi session clears temporary exemptions, preserves a read-only limit and resets full access to workspace scope. The separate `approval_gate_switch` action targets only the selected online session and applies immediately. It needs a boolean `enabled`. If provided, `tier` and the entire `tools` list must be valid. The relay never stores a switch to replay to future sessions.

When `requireAdminForCommands` is enabled, `set_approval_policy`, `set_active_tools` and `approval_gate_switch` require one administrator proof per action. Sign the final frame, including any sealed arguments. The relay verifies the proof, removes the credential fields and forwards only the operation. A retry must never reuse the proof. Treat an uncertain result as a prompt to read the latest settings. Tool lists and updates use the same sealed transport as approval policies in encrypted rooms.

### Terminal input

Every `shell_open` creates a new input stream even when reattaching to a running shell. Use the returned `shellId` and `inputId`, then send a positive sequence starting at 1. A successful input receipt must match all three values. The first character is sent immediately. Pending keystrokes can share the next packet only while the same stream remains active. Discard unsent keys on a missing, ambiguous or mismatched receipt. Never blindly replay keystrokes or paste a delayed clipboard value into a replacement terminal.

## 7. Verification

Run these suites after changing generation, command, migration or terminal handling.

```bash
node --test test/integration-v5.test.mjs test/relay-runtime-hardening.test.js test/prefs-sync.test.mjs
node --test test/store-migration.test.cjs test/room-content.test.cjs test/e2ee-shell-wire-parity.test.mjs
node test/labs/room-migration.mjs 32 2048 32
```

The migration workload runs a temporary relay and a separate observer, decrypts every record after publication and reports the observer's response latency. The optional fourth argument adds simulated acknowledgement latency in milliseconds.
