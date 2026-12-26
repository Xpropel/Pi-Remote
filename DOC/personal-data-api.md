# Personal relay data API

This guide covers the browser, Android and tablet clients, the attach process on a computer and the Pi extension. All use the existing v4 WebSocket handshake. The [team service](team-api.md) has a separate origin, member keys, history and HTTP API.

## Deploying compatible versions

Upgrade the relay first. Then update the browser or mobile app, attach and the Pi extension. Reload the page and restart attach and Pi so that every connection negotiates its own capabilities. The relay still accepts protocol 3. A missing feature flag keeps the corresponding legacy behavior. No database migration is needed for personal mode.

Read the capability list in `auth_result` and intersect it with the list sent in `auth`. A viewer can read a registered computer's recent index while the computer is offline. A standalone Pi room can be live without a registered computer. Opening this room does not grant a device library or file operations.

| Capability | Participants | Fallback |
| --- | --- | --- |
| `session.pages` | Viewer and relay | One `session_list` with a `truncated` flag |
| `session.changes` with `session.pages` | Viewer and relay | Conditional refresh followed by regular pages on change |
| `session.search` with `session.pages` | Viewer and relay | Local matches and manual page loading |
| `room.delta` | Viewer and relay | Full `room_list` on each broadcast |
| `session.batch` with `session.resync` | Attach or extension and relay | Individual truncated uploads, with no inference of deletion across pages |
| `session.preview-status` with `session.preview` | Negotiated independently on viewer and attach links | Original selected preview or bounded legacy replay |
| `usage.cancel` | Negotiated independently on viewer and extension links | A pending device scan can finish after a reader leaves |

The [protocol table](../protocol/v4.json) defines negotiated names, limits and codes. The relay owns account scope. Bind each read to the authenticated connection, original request ID, expected reply type and target device or room. Use new IDs for new operations. Discard results from a replaced connection. Clear private caches on sign-out or account change.

## Reading the session library

The app asks for 100 rows at a time. A client may supply `limit` from 1 to 200. The configured `maxSessionsListed` and the viewer's byte budget can reduce the page size. The relay sorts by decreasing `updatedAt`, then ascending ID, excluding tombstones and pending removals. The first page can include offline rows. Each row's `online` flag reflects a matching live room. A row can include `lastModel`, `lastThinkingLevel`, `parentSession` and the restoration marker `clearedAt`. A sealed `firstMessage` stays sealed on the wire.

```json
{"type":"get_sessions","id":"q1","deviceId":"desk","limit":100}
```

A normal `session_list` echoes `id` and `deviceId` and includes `sessions`, `total`, `revision`, `truncated` and `nextCursor`. Fetch the next page by sending a new request with `cursor` set to `nextCursor`. Stop at `null`. Keep cursors opaque. Count rows before any client-side filtering or folder folding.

- A cursor belongs to one revision and device. If a write, online state change, cleanup, eviction or relay restart invalidates the cursor, a `stale_cursor` error requires a new first page. Rebuild the visible depth once and replace the list only after a consistent set of pages arrives.
- Revalidate from the first page with `ifRevision` and no `cursor`. An `unchanged:true` reply omits `sessions`. Preserve the cached rows and the deepest continuation. The other metadata in that response describes the first page.
- With `session.changes`, include `loaded`, the positive count of raw rows already read. A change response contains `changes` instead of `sessions`. It returns `nextCursor` for the end of the **new window**. A full first page remains a valid response to a conditional request.
- Near the viewer rate limit, `nextReadAfterMs` recommends when to read another session page while leaving room for interactive commands. On a declined read, `rate_limited` can include `retryAfterMs`. The app observes that delay and retries a declined page at most twice. Leaving the account cancels the wait. A write that may already have been delivered requires a separate outcome check. See [command receipts](../protocol/relay-sync.md).

For example, a client that read two rows sends a conditional request. The first item of the new window changed, keeping the same ID. The examples use illustrative revisions.

```json
{"type":"get_sessions","id":"q2","deviceId":"desk","ifRevision":"exampleRevision1","loaded":2,"limit":100}
```

```json
{
  "type": "session_list",
  "id": "q2",
  "deviceId": "desk",
  "revision": "exampleRevision2",
  "total": 2,
  "truncated": false,
  "nextCursor": null,
  "changes": {
    "baseRevision": "exampleRevision1",
    "baseCount": 2,
    "removed": [],
    "upsert": [
      {"index": 0, "session": {"id": "a", "name": "Edited title", "updatedAt": 500, "online": false}}
    ]
  }
}
```

Check `baseRevision` and `baseCount` against the local window. Remove the IDs in `removed` and all IDs that have an upsert. Keep the remaining rows in order. Insert each upsert at its final zero-based `index`. Verify unique IDs, ascending positions, bounds and result length before committing. A complete window stays complete. A partial window retains the smaller of its old count and the new total. An ID leaving a page is **not** a deletion notice. Only the existing session removal protocol can clear drafts and unsent messages.

The relay retains ID and version metadata for at most 32 revisions and 32,768 rows in total. A window above 16,384 rows, a missing baseline, a different device, too many edits or an excessive payload falls back to normal paging. Each changeset carries at most 100 removals and 100 upserts, further restricted by the requested page limit. No old titles, paths or message bodies are kept in this revision cache.

## Searching the session index

When the user chooses **Search older sessions**, send the current device's first unread cursor with the search term. Omit the cursor to start at the first row. Search terms are literal, case-insensitive substrings with a maximum length of 100 UTF-16 code units. Empty or whitespace-only queries are invalid. The relay checks the title, canonical working directory and unsealed first-message preview. Encrypted previews and transcript bodies never participate in this lookup. A registered computer may be offline.

```json
{"type":"search_sessions","id":"match1","deviceId":"desk","query":"notebook","cursor":"exampleRevision1.100","limit":40}
```

The reply is `session_matches{id,deviceId,revision,sessions,truncated,nextCursor}`. Match its request ID, device and connection before accepting results. Retain the query locally. A maximum of 40 rows fit in each reply. Both `maxSessionsListed` and the viewer byte budget can further reduce that count. One request scans at most 8,192 rows and up to 4,194,304 UTF-16 code units of metadata, always inspecting at least one row if available. An empty result with a continuation can therefore be valid. Continue with the same query and its own `nextCursor`, stopping at null. On `stale_cursor`, discard the old matches and restart once without a cursor.

Search neither extends the `get_sessions` window nor changes its revision. Keep matches separate from the session cache, remove duplicates and apply the local visibility and retention settings. Cancel a pending search when the term, device, connection or page boundary changes. Opening an unloaded match uses the ordinary preview path. Body search is a separate device command with its own limits and availability.

## Updating rooms, devices and the inbox

A full `auth_result` or `room_list` can provide `rosterRev`. A `room_delta` refers to `baseRev` and provides a newer `rosterRev`. Revisions need not be consecutive. Apply the patch to the previous wire projection, before local filters or decrypted display fields.

```json
{"type":"room_delta","baseRev":8,"rosterRev":12,"rooms":{"removed":["retired"],"upsert":[]},"cleanupPending":false}
```

Each collection is optional. `rooms` and `devices` use `id`. `inbox` uses `key`. Remove listed keys, replace existing rows in place and append new rows. If `order` is present, it must name every final key exactly once. Absent collections stay unchanged. Apply all collections together.

On a missing base, inconsistent order or invalid patch, keep the visible list and send one `list_rooms`. The relay always returns a full roster for this request. A full unversioned or transport-limited snapshot cannot anchor a delta. A new connection starts fresh. The relay compares only account- and capability-filtered projections. It skips no-op updates and uses a full response if a patch would be larger or the per-relay projection budget is exhausted.

## Uploading computer history

The attach window reads the `manifestBatch` limits on its authenticated local connection. It accounts for UTF-8 encoding and the complete envelope, including a repair receipt. Incremental updates, removal arrays and previews also respect the negotiated size. Long display titles may end with an ellipsis. No local file is modified to fit the transport.

For a complete multi-part scan, send contiguous `session_manifest` frames with `full:true`, `truncated:true`, `scope:"device"` and the same `root`, `coverage`, `deviceId` and `updatedAt`. Each part has `batch:{id,index,count,total}`. The ID is 32 lowercase hex characters, index starts at zero, count is the number of parts and total is the number of distinct session rows. Only the last part may carry a repair `resyncId`.

On the negotiated attach link, a single full scan with missing or unknown coverage can only supply upserts. The relay rejects a multi-part scan without valid coverage on every part. Older clients keep their original single-root contract.

The relay retains at most 8 MiB per transfer and 24 MiB of staged wire data overall. Only the final verified part applies the scan. A mismatched page, missing tail, duplicate ID, intervening write or socket change discards the staged scan. A five-second idle period releases unfinished staging and requests a new observation using the existing `session.resync` backoff. This affects only file metadata uploads. Model runs continue independently.

The relay sends `session_manifest_applied{deviceId,batchId}` after committing the index. Before sending any separate removal for that scan, the device checks the directory again. Lost acknowledgements force a fresh observation. Never infer file deletion from an unavailable drive, a partial scan or a folder removed from settings.

| `coverage` | Files checked for implicit removal |
| --- | --- |
| `tree` | JSONL files one project directory below the root |
| `flat` | Direct JSONL children of the root |
| `both` | Both of these depths |
| `listed` | No implicit removals |

Project-local history folders can be outside the main history tree. A `projectFile` row requires a matching Pi header, file identity and registered workspace. Rescanning a restored file preserves its new generation. Oversized or incomplete batches remain upsert-only. The Pi extension can upload extra truncated pages for its own projects. It cannot declare unrelated folders empty.

## Preview and usage reads

1. Select an unloaded session using `session_preview{id,deviceId,sessionId}`. Use a fresh 1–64 character ID with ASCII letters, digits, underscores or hyphens. Cancel that specific watch with `session_preview{id}`.
2. Expect `session_preview_status` with `state:"loading"` or `"unavailable"` and a machine-readable failure code, or a `session_archive` bearing the same viewer ID. A cache hit can arrive immediately. An empty message array can be a valid empty session.
3. Match the selection and connection again after asynchronous decryption. An old preview must never replace a newer selection. A failed refresh can leave a clearly marked older copy visible.
4. **Retry preview** only rereads the file. It cannot start Pi or submit a prompt. The original file keeps its full history. When only a suffix fits, the device sends complete messages and an omitted count. When even one message cannot fit, the client reports `payload_too_large`.

Multiple viewers share a single host operation with its own `previewId`. A capable host receives `session_preview_cancel` when the last viewer leaves. A superseded preview, disconnect or file-read expiry cannot publish an older result. [Usage aggregation](../protocol/usage-activity.md) also supports withdrawal by the final reader.

## Local verification

Use a checkout with the root and UI dependencies installed. These commands use loopback, temporary profiles and synthetic data.

```sh
node --test test/session-pages.test.mjs test/roster-delta.test.mjs test/manifest-batch.test.mjs test/session-preview.test.mjs test/ui-relay-requests.test.mjs
node test/labs/relay-interface.mjs
node test/labs/session-window.mjs
npm --prefix ui run test:queue
```

The first lab optionally accepts a path to a trusted older checkout with dependencies installed. It compares uncompressed JSON bytes for repeated reads and broadcasts. The second lab locates the oldest title after one normal page and compares paging with and without change support on the same relay. Timings depend on local load and are not performance guarantees.

For an optional real Pi round trip on Linux or macOS, install the Pi CLI and Chromium for Playwright, build the UI, then run `node test/labs/personal-pi.mjs`. It registers an isolated attach window, loads the extension in Pi, sends one browser message to a local model fixture and verifies history, usage and reload without another generation. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to use an installed Chromium binary.
