# Personal data API

Pi Remote uses WebSocket protocol 5 for the personal relay, attach process, Pi extension and viewers. The [team API](team-api.md) uses a separate service, credentials and HTTP routes. Install the matching server, extension and web or mobile build together. An old client cannot negotiate another protocol on this server. Keep a private backup of existing data before updating.

## Choose the right operation

| Goal | Request |
| --- | --- |
| Read the current roster, including devices and access revisions | `roster.get` |
| Observe connected browsers, phones and tablets | `controllers.watch` |
| Review browser and app identities, register one or revoke access | `viewers.list`, `viewers.register`, `viewers.update`, `viewers.revoke` |
| Inspect and approve a computer’s QR link | `pairings.lookup`, `pairings.approve` |
| Add a computer, cancel an unused code or revoke a registration | `pairings.create`, `pairings.cancel`, `devices.revoke` |
| Acknowledge a visible turn or dismiss a settled reminder | `inbox.read`, `inbox.dismiss` |
| Read an ordered page or one session | `sessions.list`, `sessions.get` |
| Search metadata or ask a computer for text matches | `sessions.search`, `sessions.searchContent` |
| Check the disposition of selected IDs | `sessions.check` |
| Read an archived session or export its selected file version | `sessions.preview`, `sessions.export` |
| Change a file on the computer | `sessions.rename`, `sessions.fork`, `sessions.delete` |
| Load or change settings for a computer or registered project | `profile.read`, `profile.update` |
| Inspect configured providers and models, discover models, update a provider | `models.providers`, `models.list`, `models.discover`, `models.update` |
| Inspect or change saved MCP configuration | `mcp.servers`, `mcp.update` |
| List scheduled messages or read one full message | `schedules.list`, `schedules.text` |
| Create, replace or stop a scheduled message | `schedules.create`, `schedules.cancel` |
| Read daily counts for one computer | `usage.get` |
| Interact with a running Pi process | A [room command](../protocol/relay-sync.md) such as `prompt` or `get_entries` |

The executable definitions live in [personal.mts](../protocol/personal.mts). Use [the generated JSON Schema](../protocol/personal-v5.schema.json) to validate data frames, and [v5.json](../protocol/v5.json) for handshake fields, command names, limits and error codes. The schema covers data operations. It does not describe every live room event.

## First read

1. Connect to the viewer endpoint using a secure connection outside loopback. Authenticate with `proto:5` and exactly one credential method. Administrator proof belongs on an authorized operation. Never send it as a second login credential.
2. Take the device ID and `accessRevision` from the selected device in `auth_result.devices` or a fresh roster. The relay derives the account from the connection. A different device can have a session with the same ID.
3. Send a query. The values in these examples illustrate a single device. Substitute real device IDs and revisions from your own connection.

```json
{"type":"query","id":"page_1","op":"sessions.list","params":{"deviceId":"desk","accessRevision":"0123456789abcdef0123456789abcdef","limit":100}}
```

A successful result has the same `id` and `op`. Empty results still carry a revision.

```json
{"type":"result","id":"page_1","op":"sessions.list","ok":true,"data":{"deviceId":"desk","revision":"abcdefghijklmnop","kind":"page","sessions":[],"total":0,"nextCursor":null,"truncated":false}}
```

A rejected request with a valid operation and request ID has `ok:false` and a structured error. A malformed frame without a valid reference can instead receive a protocol `error`.

```json
{"type":"result","id":"page_1","op":"sessions.list","ok":false,"error":{"code":"stale_cursor","message":"The session list changed. Refresh it before loading older sessions.","retryable":true}}
```

Use a fresh ID of 1–64 ASCII letters, digits, underscores or hyphens. Match **both** ID and operation on each connection. Discard old replies after the selected computer, account, connection or access revision changes. To withdraw a read, send the original pair in a cancel frame.

```json
{"type":"cancel","id":"page_1","op":"sessions.list"}
```

Cancellation releases that reader. Other readers may still own a shared preview or usage scan. A cancel frame never reverses a mutation.

## Viewer permissions

A successful key login supplies `viewerId` and a boolean `viewerAdmin` for that identity in `auth_result`. A token login supplies neither. Treat absent or unverified role data as read-only for viewer management. A separate explicit administrator credential can authorize an individual management operation.

Send exactly one form of administrator proof when required. Token authorization uses `adminToken`. A signed request uses `adminSig`, `adminBy`, `adminTs` in milliseconds and a fresh `adminNonce` of 8 to 128 characters. Use the signed-in viewer ID for `adminBy`. It may differ from the target of a revocation. A relay accepts timestamps within five minutes of its clock and remembers accepted nonces in memory while they are valid. Keep the operation's idempotency key across a safe retry and generate a fresh signature.

When another administrator changes a registered viewer's role, only its authenticated connections receive an `update` with `op:"viewer.access"` and `data:{accountId,viewerId,viewerAdmin}`. Apply it only for the current endpoint, account and viewer ID. Invalidate admin-only views on demotion. The relay checks each operation against the current registration even when the page has not yet processed this update.

### Viewer registrations

All four operations require an administrator, including on relays that allow ordinary commands without an administrator credential. Copy `ifAccountId` and `ifBoot` from the current sign-in. The examples use placeholder credentials and references.

```json
{"type":"query","id":"read_viewers","op":"viewers.list","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","limit":40}}
```

Read `data.viewers` from the result. Each entry includes the viewer ID, name, key fingerprint, administrator flag, creation and revocation times, current presence and a `registration` reference. The list excludes public keys. Active identities precede revoked identities, with newer registrations first in each group. Presence can change between reads. Request 1–64 entries at a time, with a default of 40. Use `nextCursor` until it is null. A `stale_cursor` error means the roster changed. Discard the old page and start from the beginning. Clear previous rows, pending requests and confirmations whenever administrator access changes.

```json
{"type":"mutation","id":"add_viewer","op":"viewers.register","idempotencyKey":"viewer_01_697bb8ffa544","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","viewerId":"tablet","name":"Tablet","signPub":"SIGNING_PUBLIC_KEY_BASE64","boxPub":"BOX_PUBLIC_KEY_BASE64","admin":false}}
```

Supply the two P-256 public keys as base64 SPKI. The browser requests a regular viewer by default. The enrollment proof alone does not grant an administrator role. Omit the role and name when rechecking already enrolled keys. Keep the private keys on the viewer. Check the returned `viewerId`, `accountId`, `boot` and `keyFp` before saving a successful enrollment. A different signing identity can use a retired label only after revocation. It inherits neither the prior role nor the name.

To edit a viewer, send its reviewed reference, the complete display name (up to 64 characters) and the desired administrator flag. An empty name restores the ID as the display label. A changed name or role rotates the registration reference. Use the new reference for future edits after reviewing the current entry. The viewer keeps its keys. Removing administrator rights also withdraws unused computer pairing codes issued by that viewer.

```json
{"type":"mutation","id":"edit_viewer","op":"viewers.update","idempotencyKey":"viewer_03_c3aab672cae4","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","viewerId":"tablet","ifRegistration":"37c3b7c0c1424873b25ae74cc226a34b","name":"Studio tablet","admin":false}}
```

To revoke access, use the registration from the last review.

```json
{"type":"mutation","id":"retire_viewer","op":"viewers.revoke","idempotencyKey":"viewer_02_b57c910ca233","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","viewerId":"tablet","ifRegistration":"e63468b038ce468395247a5d7e09be59"}}
```

An `access_changed` failure requires a fresh review. Never apply an old confirmation to the current occupant of a label. For a lost response, reuse the original intent and idempotency key on the same relay boot with fresh authorization. Recheck the directory before starting another operation. Successful revocation disconnects the matching viewer and returns `closed` and `ackRotationRequired:true`. A viewer can retain downloaded data and local key copies. Rotate the content key and distribute it to the remaining trusted viewers and computers to protect future content.

## Paging, search and live changes

- A list page can contain up to 200 rows. Use the returned `nextCursor` exactly. The server may lower the page size to fit its response budget. Observe `nextReadAfterMs` when supplied.
- To revalidate the saved raw window, replace `cursor` with `ifRevision` and the positive number of loaded records in `loaded`. A response with `kind:"unchanged"` preserves it. For `kind:"changes"`, match `baseRevision` and `baseCount` against the raw window, apply `removed` and the indexed `upsert` rows, then publish the new revision atomically. If the base, positions or identities do not match, restart from a page.
- `sessions.search` searches titles, directories and available plaintext previews. It takes `query` and up to 40 results. Its cursor advances through the underlying rows. A sparse page can be empty and still have a continuation.
- `sessions.searchContent` explicitly asks the selected computer to inspect file contents. Search terms and results use protected envelopes when required. The relay checks access before dispatch and on return. A page is bounded by file count, byte and result limits. Continue using that search's own cursor.
- For `stale_cursor`, start a new window. For `access_changed`, discard the affected data, refresh the roster and recheck access before another request. A missing row alone cannot prove deletion. `sessions.check` returns separate `removed`, `restored` and `pending` arrays for at most 200 IDs.
- `update` with `op:"roster"` carries a full projection or changes relative to `baseRev`. Apply it only to the matching roster. Use `roster.get` with an empty params object to recover a missing base. Reset local baselines after a change in the relay's `boot` value.
- After a fork, clone or session switch, use the session ID in the command result. A roster can arrive before that reply. For a switch made directly in Pi, the viewer follows a single newly online session in the same directory on the same computer. If several candidates appear or another Pi was already running there, the viewer keeps the original session and draft until the user chooses a session or the original returns.

## Preview, export and edits

A preview uses `deviceId`, `sessionId` and `accessRevision`. Track the initial result and later `update` frames with `op:"sessions.preview"` and the same ID. Loading, unavailable and ready are distinct states. Changing the selected session cancels the old preview. A preview does not start Pi.

The computer receives `session_preview` with the selected session ID, file revision, preview ID, device ID and a required boolean `requireSealed`. When true, an attachment without a content key refuses the read. A successful `session_archive` or a failure `session_preview_result` must match the exact selection. The computer never receives a viewer-supplied file path.

During discovery the computer can remember a few file positions for a large conversation with a single continuous branch. Its first preview then reads the header, first question and visible tail. These positions stay on the computer and apply only to the exact file revision. The computer checks the selection and file again before delivery. Forks, gaps, large visible records and changed files use the normal reader on the current authorized revision. Run `node --expose-gc test/labs/attach-history.mjs --long` to measure discovery and preview reads separately.

Plaintext preview, export and content search check the active room and previous transcript files, segments, checkpoints and migrations. A preview and export of the same file can share one disk check. Each retains independent authorization and cancellation. Before returning plaintext or reusing a cached preview, the relay checks the current file identities again. If the selection changes, discard the result and reload from the current catalog.

Export and file mutations use the selected `fileRevision` and `clearedAt` in addition to that identity. For a session that has never been cleared use `clearedAt:0`. Refresh an unknown file version first. The relay and computer both check the version before use. A caller-supplied path cannot replace an authorized session selection.

A mutation requires a unique `idempotencyKey` of 16–64 ASCII letters, digits, underscores or hyphens. Add administrator proof when configured. A personal file rename has this form.

```json
{"type":"mutation","id":"rename_1","op":"sessions.rename","idempotencyKey":"edit_b17d4016ff114a45","params":{"deviceId":"desk","sessionId":"session_1","accessRevision":"0123456789abcdef0123456789abcdef","fileRevision":"observed_file_revision","clearedAt":0,"name":"Design review"}}
```

Retry only an unchanged intent with its original key. Reusing the key for a changed edit returns `idempotency_conflict`. The relay reserves the identity before dispatch. It may replay a recent successful result. A retained `already_applied` or `result_unknown` receipt calls for reading the current state before taking another action. After a revision conflict, show the newer state and let the user review the edit. Never silently overwrite another person's changes.

### Verify device and project settings

Profile, model and MCP writes include the relevant `ifRevision`. Treat project overrides separately from global defaults. Mask credentials and private transport details. A saved MCP row describes configuration. The live room's `get_mcp_runtime` reports observed tool registration separately.

`models.providers`, `models.list` and `mcp.servers` return 50 rows by default and accept a limit up to 100. Read until `nextCursor` is null. Keep the same filters, scope and revision. An empty search starts and ends on the first page. A continuation must add rows. The provider summary counts available models across all matching providers, including later pages.

- For `profile.update`, compare the flattened `applied` fields with the submitted patch. Also verify their values in `settings` for the device or `projectOverride` for a project. A cleared field is absent from that document even when a global value is inherited. Compare model lists in order. See the [model selection limits](../protocol/relay-sync.md#device-and-workspace-model-settings).
- For `models.update` and `mcp.update`, `changed` must agree with whether the revision advanced. An unchanged edit cannot require a restart. A model import reports `added` and `existing` counts that sum to the number requested. Importing only existing IDs leaves the revision unchanged.
- Clearing the final field of an MCP project override can return `removed`. Reload that workspace to display the inherited server. Global settings remain intact.

When a confirmation contradicts the submitted edit, read the current state. Never resubmit automatically. An unchanged save does not broadcast a settings change.

## Computer registration

Creating, cancelling and revoking a registration always require an administrator, even when `requireAdminForCommands` is off. Include exactly one proof as described in [viewer permissions](#viewer-permissions). Copy `ifAccountId` and `ifBoot` from the authenticated connection. The server rejects a different account or an earlier relay process. The examples use a placeholder proof. Supply a fresh request ID and a random `idempotencyKey` for each new operation. Replace the placeholder locally or use a signed request.

```json
{"type":"mutation","id":"registration_1","op":"pairings.create","idempotencyKey":"request_1_c71b7867f1f44510","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","name":"Office"}}
```

The result includes `accountId`, `boot`, `pairRef`, `serverTime`, `expiresAt` and the one-time `code`. The timestamps are milliseconds. The reference is independent of the code. Only the requesting administrator receives the code. The code is kept in memory and the relay accepts up to 20 outstanding codes, including computer-initiated requests. Never save it in logs or browser storage.

- For a lost reply, repeat the same operation and parameters with the original idempotency key, current authorization and a fresh request ID. A live code keeps its original reference and expiration. A spent or cancelled code cannot be returned again. The relay remembers up to 4,096 recent registration results for 24 hours or the life of that relay process, whichever ends first. It refuses new requests when full.
- To replace an unused code, include `replacePairRef` in a **new** `pairings.create` intent. Only one concurrent replacement can succeed. If the computer has already claimed it, check the roster first. The relay issues no second code.
- To withdraw an unused code, send `pairings.cancel` with its reference. A result with `cancelled:false` means the offer was already inactive. Check for an existing registration before assuming that a computer never connected. Removing a viewer or taking away its administrator role also retires outstanding codes issued by that identity.

```json
{"type":"mutation","id":"registration_2","op":"pairings.cancel","idempotencyKey":"request_2_c71b7867f1f44510","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","pairRef":"6ea61882-6d80-4664-9079-52a72132e2af"}}
```

A successful claim adds `pairRef` to the paired device in the roster. Match this exact value even if another computer appears at the same time. To revoke a computer, send its ID and the reference the user reviewed. Send `null` only for an existing registration without a reference. A different current registration returns `access_changed` without disconnecting it.

```json
{"type":"mutation","id":"registration_3","op":"devices.revoke","idempotencyKey":"request_3_c71b7867f1f44510","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","deviceId":"desk","ifPairRef":"6ea61882-6d80-4664-9079-52a72132e2af"}}
```

The result identifies the registration, the number of device tokens revoked and the number of connections closed. Key-based registrations can have zero device tokens. Check the refreshed roster before taking any further action.

### Computer-initiated pairing

Run `node deploy/attach.cjs --link` on the computer. Keep its connection open. Open the same-computer link for a loopback address, or scan the QR code from a phone that can reach the private viewer address. The viewer clears the address fragment and signs in to the corresponding personal relay. Use the eight uppercase letters and digits from the code, without the display hyphen. Only the lookup needs the code. It carries no administrator credential.

```json
{"type":"query","id":"qr_1","op":"pairings.lookup","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","code":"K7Q4MX2P"}}
```

The result includes `pairRef`, `accountId`, `boot`, the computer's name and platform, `checkDigits`, `serverTime` and `expiresAt`. A keyed computer also supplies `keyFp` and `boxPub` together. Display the two digits including any leading zero. Compare them with the computer before approval. Derive the countdown from the server's time interval starting at the local request time. The computer receives `pair_claimed` once during review. It has no new access yet.

Submit the returned reference only after confirmation. This operation always requires a current administrator proof, including when ordinary commands are unrestricted. A viewer with an established content key can include a sealed `contentKeyGrant` with `to`, `nonce` and `ct` for a keyed computer. The relay determines the sender from the authenticated connection.

```json
{"type":"mutation","id":"qr_2","op":"pairings.approve","idempotencyKey":"qr_request_2_a3013025","adminToken":"EXAMPLE_ONLY","params":{"ifAccountId":"admin","ifBoot":"0b6ad14d05e2","ifPairRef":"6ea61882-6d80-4664-9079-52a72132e2af"}}
```

The computer gets `pair_result` on its original socket. The viewer receives only an account, boot, reference, device ID and name. After a lost confirmation, retry the exact same parameters and idempotency key with a new request ID and fresh authorization. Reuse the original sealed envelope if there was one. This can return a receipt without issuing another credential. A new link requires another review, even if the computer reuses its code. Check the computer and the current roster if the relay has restarted or the registration has changed. To cancel a waiting request, select **Cancel request** in the computer’s link window or press Ctrl-C in that terminal. Closing a browser tab alone leaves the command running.

## Online devices and connection addresses

Advertise `viewer.controllers` and open one live query when the viewer displays the Devices page.
The initial result identifies the current connection with `selfId`. Mark the matching controller,
and derive category totals from the rows. The IDs are per connection. A reconnect has a new ID.

```json
{"type":"query","id":"devices1","op":"controllers.watch","params":{"ifAccountId":"admin"}}
```

A live `update` with `op:"controllers"` replaces the controller list and access addresses for that account.
Check the account and increasing revision, and keep the initial `selfId`. The rows carry display
metadata only. They omit room IDs, IP addresses, credentials and persistent browser identifiers.
The last component that closes the list releases the watch. A manual refresh starts a new query.

```json
{"type":"cancel","id":"devices1","op":"controllers.watch"}
```

A viewer can independently advertise `viewer.endpoints`. Its successful sign-in includes
`endpoints:{accountId,relayId,access}`. A `viewer.endpoints` update carries the same fields whenever
the relay changes its advertised addresses, even with the Devices page closed. Replace saved alternatives
with the latest set, including an empty set. Check each alternate’s `/healthz` relay ID before considering it
for reconnection. This public ID helps route a connection. Authentication still requires a credential.

The Add controller panel starts with the server URL alone. One-scan join includes the viewer token.
An app link includes it only if the sender explicitly checks the option for that address. Treat any
link, QR image or exported PNG containing a token as a credential.

## Inbox receipts

Negotiate `room.inbox`. A subscription can open in a background tab, so subscribing leaves reminders
unread. Send `inbox.read` when a focused viewer shows the latest turn at the bottom of the subscribed
conversation. Send `inbox.dismiss` for an explicit dismissal of a completed or failed item. A waiting item
has no receipt and must be answered at its source.

Copy the coordinates from the displayed inbox row. A reminder for a standalone room can have
`deviceId:null`. Use `at` as `expectedAt` and `receiptId` as `ifReceiptId`. A replacement can reuse the
same key and millisecond, so keeping both is important.

```json
{"type":"mutation","id":"mark1","op":"inbox.read","idempotencyKey":"eb16173ca6674a87aedfcadbf7acf14e","params":{"ifAccountId":"admin","roomId":"work","deviceId":"desk","key":"turn:work:1800000000000","expectedAt":1800000000000,"ifReceiptId":"0123456789abcdef0123456789abcdef"}}
```

These operations are available to a signed-in viewer even when host commands require an administrator.
They reject administrator credentials. The result confirms the account, room, device, key, time and
receipt. `changed:false` means the item was already absent. An outdated receipt fails with `inbox_changed`.
On `inbox_save_failed` keep the reminder visible. The relay publishes the removal only after committing it.
Use the roster for the final displayed state on all connected viewers.

## Scheduled messages

Negotiate `room.schedule` when signing in. Use the same target for every schedule operation. Copy
`ifAccountId` from the authenticated account and `roomId`, `deviceId` and `clearedAt` from the selected
room in the roster. An uncleared room uses `0`. Use the device’s current `accessRevision`, or `null`
when there is no confirmed grant for a live room. A null revision cannot bypass project restrictions.

```json
{"type":"query","id":"timers1","op":"schedules.list","params":{"ifAccountId":"admin","roomId":"work","deviceId":"desk","clearedAt":0,"accessRevision":"0123456789abcdef0123456789abcdef"}}
```

`schedules.list` returns the target and an ordered `schedules` array. The response calls the verified
owner `accountId`. A frame with `type:"update"` and `op:"schedules"` carries the same data for one room.
Discard the entire update if any target field changed. Each entry contains `textPreview` and `hasText`.
To view the full message, query `schedules.text` with the same target and the selected `scheduleId`.
Only the requester receives the body. Discard it when the row closes or its grant changes.

```json
{"type":"mutation","id":"timer2","op":"schedules.create","idempotencyKey":"4cdb4b869d984370815323b0f3aec287","params":{"ifAccountId":"admin","roomId":"work","deviceId":"desk","clearedAt":0,"accessRevision":"0123456789abcdef0123456789abcdef","kind":"every","intervalMs":3600000,"maxFires":3,"segment":"follow_up","text":"Summarize the latest test run."}}
```

For a single delivery, use `kind:"once"` with an absolute `at` timestamp in milliseconds. Recurring
messages require `intervalMs` of at least 60,000. The optional `expireAt` must fall after the first
delivery. Use `segment:"follow_up"` to queue the message after the current turn or `"steer"` to send
it during the turn. The same administrative policy applies to schedule mutations and host commands.

Use a fresh idempotency key for each new intent. If the connection drops, first check the list. An
explicit retry with a fresh request ID and the original key, target and settings resolves the retained
creation without another timer. A restored backup holds active schedules for manual review.
To replace one, include its ID as `replaces` in a new creation. Two viewers cannot replace it twice.
To dismiss it or stop future runs, mutate `schedules.cancel` with the target and `scheduleId`.
A run already queued at the host can still require cancellation in Pi.

If storage fails, keep the original row visible and use the latest schedule update to reconcile it.

| Error | Preview while the write is pending | Viewer action |
| --- | --- | --- |
| `schedule_dismiss_failed` | `state: "held"` and `pendingAction: "dismiss"` | Keep the restored copy on hold. Offer **Retry** for dismissal and hide the reschedule form. |
| `schedule_cancel_failed` | `state: "armed"` and `pendingAction: "cancel"` | Warn the reader that the previous schedule could resume after a restart. Offer **Retry** for cancellation. |

Show `lastError` on either pending row. Send `schedules.cancel` with the original target and ID to
retry. The relay also retries the save independently. A successful write clears `pendingAction` and
publishes the settled state. These pending fields are transient. Update the viewer and relay together
so both recognize the schedule preview fields.

## Usage reports

Send `usage.get` with the selected `deviceId` and `accessRevision`. A full report includes a `snapshotId`. A later query can send `ifSnapshotId` to recheck it without transferring the daily rows again. Handle `unchanged: true`, `stale: true` and `available: false` separately. Use `force: true` for a manual refresh. Only reuse a body for its original login, computer and sharing revision. See [activity reports](../protocol/usage-activity.md) for the exact envelopes and offline behavior.

Forks and clones add sessions. Copied turns that predate the new session do not add messages or tokens. Run `node test/labs/personal-pi.mjs` with Pi installed and the viewer built to check the four sessions against five local model requests.

For an open or growing log of at least 1 MiB the computer can keep a bounded in-memory copy of the counters through the last complete line. On growth it reads and checks every byte of the old prefix before counting only the new rows. Rewrites fall back to a full scan. The new scan still counts as one parsed file. A restart can discard these hints without changing the on-disk cache format.

Run `node --expose-gc test/labs/attach-usage.mjs 1200 8 4` to compare consecutive appends to the same synthetic tool log. The `tools` and `tools-repeat` phases report the number of old tool rows decoded, along with elapsed time, CPU time and memory.

To reproduce the payload comparison with 366 days of synthetic local messages, run `node test/labs/relay-usage.mjs`. It measures uncompressed viewer response bytes and checks that repeated reads use a single scan. Add `--long-history` to exercise the 400-day display limit with 401 days of activity.

## Computer publication

Only the registered attach process publishes that computer's catalog. One transaction uses a fixed `generation`, positive `sequence`, batch ID, location, part count and total row count. Send `session_manifest` parts with zero-based indices. Use the negotiated `pageBytes`, `maxBytes`, `maxParts` and `maxRows`. Wait for `session_manifest_applied` with the matching generation, sequence and batch ID before advancing the baseline. A partial observation cannot delete unseen sessions.

A complete observation of at least 256 records may revalidate a previously committed digest with `session_catalog_check`. `session_catalog_patch` can replace at most 64 existing observations against one exact base. Additions, removals or an unknown baseline require an ordinary upload. The local Pi extension can signal `session_changed`. It does not replace the catalog writer.

### A project changes its Pi history directory

The computer sends `device.sessionSources` on registration and refreshes the registration on the same socket when a scan discovers a different effective location. A registration on that socket cannot change the workspace grant. The object contains `root` and `overrides`. A null root suspends the entire library. Each override has a `project` tag and a nullable `source` tag. Use null to suspend just that project. Send the full set of exceptions ordered by ascending, unique project tags. The limit is 1,024 exceptions. Exceeding it suspends the library until a bounded set can be verified.

Tags are lowercase SHA-256 hex digests over UTF-8. For a project, hash the native normalized project key. For a project-specific folder, hash `JSON.stringify(["project", realFolder])`. The root tag hashes `JSON.stringify([kind, root, relative])` where `kind` is `tree`, `environment`, `global` or `relative`, and the absent relative setting serializes as null. Use the tags only to detect a change. The computer still validates each selected file and its workspace before reading.

A change advances the public `accessRevision`, retires outstanding requests, and clears the computer's usage, file and preview caches on the relay. The relay immediately withholds observations for changed projects, or the entire old catalog after a root change. A newly permitted location requires fresh observations before any withheld rows can reappear. Changing a source cannot authorize deletion, and the original files remain on the computer. An explicit `PI_CODING_AGENT_SESSION_DIR` keeps precedence over project overrides.

### Catalogs larger than one transaction

A single transaction still has a maximum of 16,384 rows, 8 MiB and 128 parts. When a complete observation exceeds that budget the sender can split the sorted rows into an inventory. The relay can certify 256 to 262,144 rows across 2 to 16,384 pages. A clipped, partial or unverifiable scan can publish individually confirmed observations without asking for a digest.

1. Sort session IDs in ascending ASCII order. Keep the same authenticated computer, account, access revision, platform, project list, root, coverage, generation and observation time throughout the inventory.
2. Submit each page as its own `session_manifest` with `full:true` and `truncated:true`. Each batch has its own ID, `index:0`, `count:1` and the number of rows on that page. Include `inventory:{id,index,count,total}` with a shared 32-character lowercase hexadecimal ID, zero-based page index, number of pages and total row count. Use `resyncId` only on the last page.
3. Wait for the batch receipt before advancing the sequence. Each accepted page is durable independently. Neither a partial inventory nor its completed proof authorizes implicit deletion. The computer must independently verify removals.
4. Only the last successful receipt can return a `catalogDigest`, and only if the relay verifies consecutive pages, strictly increasing IDs, unchanged scope and database revisions, and the exact total of visible rows. A missing digest means a complete baseline has not been established.
5. Send `presence:true` on subsequent `session_catalog_check` and `session_catalog_patch` requests for this inventory. For a patch, use the last confirmed digest as `baseDigest` and replace the baseline only with the value in the new receipt. A different check mode cannot reuse the proof. On `upload_required` re-observe and submit the pages with fresh batch IDs, starting at the unconsumed sequence.

The initial digest is SHA-256 over the UTF-8 bytes of `pi-remote-catalog-presence-v1` followed by LF, then `JSON.stringify([root, coverage, total, count])` and each `JSON.stringify(page.sessions)` in order without separators. Use the original wire representation of each array. The digest is returned as lowercase hexadecimal. Its only purpose is to recognize an unchanged observation.

## Verification

Run `npm run check:protocol` after generating changes with `npm run sync:protocol`. The following checks use isolated fixtures.

```bash
node --test test/data-contract.test.mjs test/data-api.test.mjs test/catalog-database.test.mjs test/catalog-import.test.mjs test/content-search.test.mjs
node test/labs/relay-interface.mjs
node test/labs/viewer-directory.mjs 100 2000
```

Run `node test/labs/relay-load.mjs 10000` on an otherwise idle machine to compare full catalog imports, replays, conditional reads and edits. It uses temporary data and loopback connections. `requestsMs` includes preparing and sending the requests. `computerEncodeMs` and `computerSendMs` are the publisher’s cumulative synchronous times for each phase. `computerPeakBuffered` is the highest queued byte count on its socket. A separate viewer measures `otherViewerMs` on its own event loop, independent of both the publisher and the relay. Compare repeated runs on the same hardware. Concurrent jobs can still affect all three processes or threads.

With a built `web/` and the Chromium used by the UI tests, run `node test/labs/personal-link.mjs`. It starts the local link window, approves a computer, checks that the saved key works and cancels another pending request. The test uses temporary profiles and only loopback connections.

For live replies, signed operations, versioned reconnects, terminal input and encryption upgrades, see [the synchronization guide](../protocol/relay-sync.md).
