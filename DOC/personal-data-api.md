# Personal data API

Pi Remote uses WebSocket protocol 5 for the personal relay, attach process, Pi extension and viewers. The [team API](team-api.md) uses a separate service, credentials and HTTP routes. Install the matching server, extension and web or mobile build together. An old client cannot negotiate another protocol on this server. Keep a private backup of existing data before updating.

## Choose the right operation

| Goal | Request |
| --- | --- |
| Read the current roster, including devices and access revisions | `roster.get` |
| Read an ordered page or one session | `sessions.list`, `sessions.get` |
| Search metadata or ask a computer for text matches | `sessions.search`, `sessions.searchContent` |
| Check the disposition of selected IDs | `sessions.check` |
| Read an archived session or export its selected file version | `sessions.preview`, `sessions.export` |
| Change a file on the computer | `sessions.rename`, `sessions.fork`, `sessions.delete` |
| Load or change settings for a computer or registered project | `profile.read`, `profile.update` |
| Inspect configured providers and models, discover models, update a provider | `models.providers`, `models.list`, `models.discover`, `models.update` |
| Inspect or change saved MCP configuration | `mcp.servers`, `mcp.update` |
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

## Paging, search and live changes

- A list page can contain up to 200 rows. Use the returned `nextCursor` exactly. The server may lower the page size to fit its response budget. Observe `nextReadAfterMs` when supplied.
- To revalidate the saved raw window, replace `cursor` with `ifRevision` and the positive number of loaded records in `loaded`. A response with `kind:"unchanged"` preserves it. For `kind:"changes"`, match `baseRevision` and `baseCount` against the raw window, apply `removed` and the indexed `upsert` rows, then publish the new revision atomically. If the base, positions or identities do not match, restart from a page.
- `sessions.search` searches titles, directories and available plaintext previews. It takes `query` and up to 40 results. Its cursor advances through the underlying rows. A sparse page can be empty and still have a continuation.
- `sessions.searchContent` explicitly asks the selected computer to inspect file contents. Search terms and results use protected envelopes when required. The relay checks access before dispatch and on return. A page is bounded by file count, byte and result limits. Continue using that search's own cursor.
- For `stale_cursor`, start a new window. For `access_changed`, discard the affected data, refresh the roster and recheck access before another request. A missing row alone cannot prove deletion. `sessions.check` returns separate `removed`, `restored` and `pending` arrays for at most 200 IDs.
- `update` with `op:"roster"` carries a full projection or changes relative to `baseRev`. Apply it only to the matching roster. Use `roster.get` with an empty params object to recover a missing base. Reset local baselines after a change in the relay's `boot` value.

## Preview, export and edits

A preview uses `deviceId`, `sessionId` and `accessRevision`. Track the initial result and later `update` frames with `op:"sessions.preview"` and the same ID. Loading, unavailable and ready are distinct states. Changing the selected session cancels the old preview. A preview does not start Pi.

The computer receives `session_preview` with the selected session ID, file revision, preview ID, device ID and a required boolean `requireSealed`. When true, an attachment without a content key refuses the read. A successful `session_archive` or a failure `session_preview_result` must match the exact selection. The computer never receives a viewer-supplied file path.

Plaintext preview, export and content search check the active room and previous transcript files, segments, checkpoints and migrations. A preview and export of the same file can share one disk check. Each retains independent authorization and cancellation. Before returning plaintext or reusing a cached preview, the relay checks the current file identities again. If the selection changes, discard the result and reload from the current catalog.

Export and file mutations use the selected `fileRevision` and `clearedAt` in addition to that identity. For a session that has never been cleared use `clearedAt:0`. Refresh an unknown file version first. The relay and computer both check the version before use. A caller-supplied path cannot replace an authorized session selection.

A mutation requires a unique `idempotencyKey` of 16–64 ASCII letters, digits, underscores or hyphens. Add administrator proof when configured. A personal file rename has this form.

```json
{"type":"mutation","id":"rename_1","op":"sessions.rename","idempotencyKey":"edit_b17d4016ff114a45","params":{"deviceId":"desk","sessionId":"session_1","accessRevision":"0123456789abcdef0123456789abcdef","fileRevision":"observed_file_revision","clearedAt":0,"name":"Design review"}}
```

Retry only an unchanged intent with its original key. Reusing the key for a changed edit returns `idempotency_conflict`. The relay reserves the identity before dispatch. It may replay a recent successful result. A retained `already_applied` or `result_unknown` receipt calls for reading the current state before taking another action. After a revision conflict, show the newer state and let the user review the edit. Never silently overwrite another person's changes.

Profile, model and MCP writes include the relevant `ifRevision`. Treat project overrides separately from global defaults. Mask credentials and private transport details. A saved MCP row describes configuration. The live room's `get_mcp_runtime` reports observed tool registration separately.

## Computer publication

Only the registered attach process publishes that computer's catalog. One transaction uses a fixed `generation`, positive `sequence`, batch ID, location, part count and total row count. Send `session_manifest` parts with zero-based indices. Use the negotiated `pageBytes`, `maxBytes`, `maxParts` and `maxRows`. Wait for `session_manifest_applied` with the matching generation, sequence and batch ID before advancing the baseline. A partial observation cannot delete unseen sessions.

A complete observation of at least 256 records may revalidate a previously committed digest with `session_catalog_check`. `session_catalog_patch` can replace at most 64 existing observations against one exact base. Additions, removals or an unknown baseline require an ordinary upload. The local Pi extension can signal `session_changed`. It does not replace the catalog writer.

## Verification

Run `npm run check:protocol` after generating changes with `npm run sync:protocol`. The following checks use isolated fixtures.

```bash
node --test test/data-contract.test.mjs test/data-api.test.mjs test/catalog-database.test.mjs test/content-search.test.mjs
node test/labs/relay-interface.mjs
```

For live replies, signed operations, versioned reconnects, terminal input and encryption upgrades, see [the synchronization guide](../protocol/relay-sync.md).
