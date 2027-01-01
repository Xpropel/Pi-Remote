# Personal activity reports

In protocol 5 a viewer can read aggregated usage for a single computer. The [data API](../DOC/personal-data-api.md) defines framing and cancellation. [personal.mts](personal.mts) defines `UsageParams`, `Usage` and `UsageSnapshot`. The separate team service applies its own project permissions.

## Request and response

Read `deviceId` and `accessRevision` together from the current roster. Send a query on the authenticated viewer socket.

```json
{"type":"query","id":"activity_1","op":"usage.get","params":{"deviceId":"desk","accessRevision":"0123456789abcdef0123456789abcdef"}}
```

- The optional `force:true` bypasses a fresh relay cache entry. Concurrent reads can still share one scan.
- An `ok:true` result has `data.deviceId` and `data.available`. A full response carries `snapshot`, `snapshotId`, `receivedAt` and `stale`. Show the coverage and date of a partial report. An unavailable response has a `reason` such as `device_offline` or `timeout`. Do not turn missing data into zero usage.
- Handle an `ok:false` result separately. On an access change, remove the old report from the viewer and refresh the roster.
- To stop reading, send `{"type":"cancel","id":"activity_1","op":"usage.get"}`. The last cancellation withdraws the computer request. A reply to an obsolete request cannot update the report.

### Conditional reads

Keep at most the last validated report in memory for the current connection, computer and access revision. To reopen that report, include its `snapshotId` as `params.ifSnapshotId`. The relay checks the current permission and computer state again. A hit returns `unchanged: true` and the current freshness without any `snapshot` body. A miss returns the complete report when available. For example, a hit can now be stale if the computer just went offline.

```json
{"type":"result","id":"activity_2","op":"usage.get","ok":true,"data":{"available":true,"deviceId":"desk","receivedAt":1798228800000,"snapshotId":"aa0123456789abcdef0123456789abcd","stale":true,"unchanged":true}}
```

Accept an acknowledgement only for the same conditional request and identifier. If the matching body was evicted while the request was in flight, make one ordinary read. `force: true` takes precedence over a condition. When data is available, a forced read always gets a complete body, including on offline fallback. Shared scans retain each reader's own condition. A new accepted report gets a new identifier even if two reports arrived in the same millisecond.

The identifier is opaque and valid only for the relay's in-memory report. It cannot confer access. A relay restart or memory eviction may require a full response. Clear the report on logout, disconnection, computer switch or access change. Never mix a missing body with data from another computer.

## Computer and relay

The generated `UsageRefresh`, `UsageReply` and `UsageCancel` schemas cover the computer channel. Viewer conditions stay at the relay. The relay chooses the attachment that owns the selected computer. It sends `usage_refresh` with a fresh `requestId` and `deviceId`. The [attach process](../deploy/lib/attach-usage.cjs) reads the configured Pi session directories locally. An open conversation is unnecessary. It sends `usage_snapshot` with the same request ID and device ID plus `ok:true,snapshot` or `ok:false,code`. The relay checks the sending connection, request ownership and exact result shape. A `usage_cancel` removes that reader from the active scan.

The request timeout is 8 seconds. The scanner aims to finish within 75% of that window to leave time for the reply. A snapshot can contain up to 400 days and 8 model summaries and must fit within 256 KiB. The report contains day counts, token counts, model and provider names, timezone, scan coverage and cache information. It does not include message bodies, file paths, credentials or costs. Model and provider names can identify private services. Keep the report and the caches private.

## Interpreting the data

- `v` is `usage.activity.v1`. This tag identifies the report format within protocol 5.
- Days are in ascending order. Use the computer's timezone when interpreting dates. `summary.totals` covers the 30 days through the computer's generation date. The relay verifies totals, streaks, peak dates and counts against daily rows.
- A fork or clone counts as a new session on its creation day. Pi keeps the original entry times when copying history. In a file with a `parentSession` header the scanner skips the opening sequence of user and assistant entries written strictly before the child was created. New work counts normally, including the first entry with an equal or missing write time. The scanner uses entry times for this boundary and message times for daily totals. It never follows the parent path. Removing the original from the shared history also removes its contribution.
- If a fork or clone is dated after the scan day, the scanner still excludes copied turns, marks coverage partial and rechecks the file on the next day's refresh.
- `range.hasEarlierDays: true` means the computer found more than 400 dates with activity and returned the latest 400. A complete scan still supports conditional reads and offline reuse. This limit does not change the 30-day totals. Omit the field when all recorded dates fit.
- `coverage.files` must equal the sum of `parsedFiles`, `cacheHitFiles` and `skippedFiles`. If files were skipped, errors occurred or the scan was truncated, a viewer can inspect the partial report. It cannot replace the last complete offline copy.
- The live conversation footer has a different source. Pi's `contextUsage.percent` uses percentage points, where 100 means full.

## Cache and isolation

The computer keeps incremental per-file contributions in `<agentDir>/usage-days-v5.json` and checks its source scope before reuse. When Node provides a named time zone and a time zone database version, both must match. A seasonal clock change alone leaves previously dated records usable. For older cache entries or unknown rules the offset must also match. The relay stores complete reports under `data/accounts/usage/`, keyed by a digest of the account and device. It checks the embedded account, device, access revision and schema on read. The relay can reuse a complete report for up to five minutes while its original attachment still owns the computer. Reuse stops at the computer’s local midnight. A scan requested before midnight may arrive too late to be current. Its result is marked `stale: true` and the next read can refresh it. A disconnected computer, timeout or unsupported refresh can yield a valid older report marked `stale:true`. Files from a prior access revision cannot be reused.

Run the scanner, validation and WebSocket scenarios together.

```bash
node --test test/usage-aggregate.test.mjs test/usage-contract.test.mjs test/usage-relay.test.mjs
```
