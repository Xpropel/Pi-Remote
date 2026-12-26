# pi Terminal Data Interface Specification (Streaming)

> For readyUI component development. This document defines the complete format of **all streaming data seen by mobile/web clients**:
> **identical** to using pi manually in a local terminal — thinking process, tool calls, task queues, retries, and compaction, nothing omitted.
>
> Data pipeline: `local pi (official CLI) -> pi-remote-sync extension -> relay(7001) -> relay(7002) -> your UI`
>
> **Protocol v4**, compatible with v3. The device and session frame examples below include legacy shapes. Follow the [personal data API](../DOC/personal-data-api.md) when implementing negotiated pages, roster deltas, preview watches or cancellation. The [private team API](../DOC/team-api.md) runs on a separate service.
> Reference implementations: `ui/src/relay/sync.ts` (snapshot/event alignment rules), `ui/src/relay/commands.ts` (command timeouts and retries).

---

## 0. Version Updates (Frontend Must-Read)

### v4 (Handshake / Error Codes / Message IDs / Device Tokens - 2026-10-09, Round 1)

The full contract lives in `DOC/71-protocol-v4.md`; machine-readable parts (versions, capabilities, error codes, limits) live in `protocol/v4.json`. Below lists only the impact on sections of this file. The rule remains **additive only**: all v3 frame names and fields are preserved, and older clients keep working.

| Area | Contents | Corresponding sections |
|---|---|---|
| Handshake | `auth` adds `proto:4`, `caps`, `client`; `auth_result` returns `proto`, `caps` (local channel also returns `auth:"token"|"legacy"`). Feature-gate by `caps`, no longer guessing via `unknown_type` | §3, §4.1 |
| Errors | Every failure returned to a v4 client carries `code` (`ack.code` / `error.code`); see `errors` in `protocol/v4.json`. Drive UI logic by code, never by matching message text. The several wire shapes noted at the end of §3 still exist, but all carry a code under v4 | §3, §4.9, §4.10 |
| Message IDs | `args.cid` on `prompt` / `steer` / `follow_up`; event `remote_message.cid`, new event `remote_message_delivered{cid, at}`, `remote_message_failed.cid/code` | §4.11, §5.3 |
| Device tokens | New viewer frames `pair_create`, `device_revoke`; `room_list.devices[]` adds `auth`, `paired`; new local-channel frames `pair` / `pair_result` | §4.2, §4.12 |
| Health check | `GET /healthz` (viewer port) | §3 |
| Local channel | All frames (including v3 frames omitted here: `event`/`state`/`usage`/`sync`/`snapshot{mode:"append"}`/`room_registered`/`snapshot_request`/`command_result`/`room_label`/`room_closed`) are specified in DOC/71 §6 | §13 `LocalChannelMessage` |

### v3.1 (Devices / Connection Windows / Session Manifests - 2026-10-08)

Merges the protocol delta (devices, connection windows, session manifests). The delta doc labeled the step v2.9 -> v3.0; because this file was already at **v3** before merging, the version is bumped +0.1 to **v3.1**.

Additive: only new fields and frames. When old extensions omit new fields, rooms fall under "unregistered device"; old UIs ignore unknown fields. Existing session frames (`snapshot` / `room_event` / `command` / `ack` / `room_list` / `usage_state`, etc.) keep their semantics except where marked "Change" below or noted in body text. The `ack` frame itself is unchanged.

| Kind | Item | Section |
|---|---|---|
| New frame | `device_register` (local->relay, connection window starts) | §4.12.1 |
| New frame | `device_detach` (local->relay, **reserved for this release, unimplemented**) | §4.12.2 |
| Change | `room_register` adds `accountId` / `deviceId` / `deviceName` / `platform` (`epoch` / `instance` retained) | §4.12.3 |
| New frame | `session_manifest` (local->relay, manifest upsert / full reconciliation / tombstones) | §4.12.4 |
| New frame | `resend_snapshot` (relay->local); replaces default disk assembly when online without RAM cache; `snapshot` may carry `snapshotPending` | §4.5, §4.12.5 |
| New frame | `get_sessions` (viewer->relay) / `session_list` (relay->viewer, readable even while disconnected) | §4.2.1 |
| New frame | `room_label` (local->relay): session rename updates only room title and broadcasts roster instead of full `room_register` | §4.12.3 |
| Change | `room_list` adds `devices[]`; `rooms[]` adds `accountId` / `deviceId`. Broadcast cadence unchanged | §4.2 |
| Change | `command` accepts `deviceId` in place of `room`; new command `harness_start`. Still routes solely by `room` when `deviceId` is omitted | §4.11 |
| Error codes | `no_device` / `device_offline` / `device_no_active_session` / `session_not_found` / `cwd_not_allowed` / `spawn_failed` / `manifest_stale` | §3 |
| State machines | Device 3-state; in-window session 3-state | §4.12.6 |
| Parameters | `windowMaxHours`, `harnessStartTimeoutMs`, `sessionOnlineWatchMs`, `maxSessionsListed`, `maxManifestBatch`, `manifestThrottleMs`, `resendSnapshotWaitMs`, `retentionDays` | §11 |

### v3 (Data Pipeline: Incremental Sync / Acceptance Receipt / Deduplicated Retry / Payload Projection - 2026-10-08)

All new fields are optional: legacy frontends omitting `since` and `dedupeKey` continue working with "full snapshot + no deduplication".

**1. Stored records carry sequence numbers (`seq`), rooms carry storage generations (`rev`)**
- Every record persisted by the relay (`message_end` messages, `remote_message` echoes, messages from extension snapshots) gets a monotonically increasing per-room `seq`.
- Each room has a `rev`: storage generation, rotated when room storage resets (branch switch), resetting `seq` to 0; preserved across relay restarts (stored on line 1 of the room file).
- `snapshot` carries `rev` and `seq` (highest persisted `seq`); **persisted** `room_event` frames (`message_end`, `remote_message`) carry `seq` and `rev`; all other events omit them.

**2. Reconnect receives deltas only**
- `subscribe` may carry `since:{rev, seq}` (last seen `rev` and highest `seq`). Matching `rev` and valid `seq` -> returns `snapshot{delta:true, baseSeq, seq, rev, messages}` containing only records after `baseSeq`; otherwise (`rev` changed or delta exceeds safety valve) returns a full snapshot.
- Frontend alignment rules (implemented in `sync.ts`):
  - Full snapshot: rebuild completely and store `rev/seq`.
  - Delta snapshot: different `rev` -> resubscribe without `since` for full snapshot; `baseSeq === current seq` -> append; `seq <= current seq` -> ignore; otherwise resubscribe with current `since`.
  - Sequenced event: different `rev` -> resubscribe full; `seq <= current` -> duplicate, ignore; `seq === current+1` -> apply; gap -> resubscribe with `since` to fill.
  - Unsequenced event (streaming deltas, state updates): apply directly.
  - Rate-limit resubscriptions (reference implementation: once per 1.5s).
- Delta snapshots are also pushed proactively **while subscribed**: when the extension backfills tail messages after downtime or `compact` appends `compactionSummary`, the relay pushes a `delta:true` snapshot to viewers.

**3. Relay instance ID (`boot`)**: viewer `auth_result` includes `boot` (randomly generated on relay process start). A changed `boot` after reconnect means the relay restarted and the command deduplication table was lost (see item 4).

**4. Commands: acceptance receipt + deduplicated retry**
- Upon receiving `command`, the relay replies first with `{type:"command_accepted", id, room, timeoutMs}`. `timeoutMs` is the relay's authoritative timeout; frontends reset their timer from it instead of guessing.
- Requests may include `dedupeKey` (≤128 chars, kept identical when retrying the same logical request). Same room + same key: in-flight -> coalesced onto the same execution (`command_accepted.dedup:true`); completed -> replays result directly (`ack.dedup:true`), **never executes twice**. The dedupe table lasts 10 minutes in memory only (lost on relay restart).
- Frontend policy (`commands.ts`):
  - No `command_accepted` within 10s -> resend once on the same connection with the same `id` and `dedupeKey`.
  - After `command_accepted`, wait `timeoutMs + 5s`.
  - Hold commands up to 20s while disconnected. On reconnect, if `boot` is unchanged resend to retrieve the result; if `boot` changed resend only read-only commands (`get_*` / `list_*`) and report "outcome unknown" for side-effecting commands so the user can confirm.
  - With `dedupeKey`, retrying `regenerate` / `compact` is safe too.
- Rate-limited frames receive only `{type:"error", code:"rate_limited"}` (without `id`), so commands receive no acceptance receipt and recover via the acceptance timeout retry above.

**5. Event payload projection (extension-side, bandwidth savings)**: no events are dropped or reordered; only fields unused by the UI that grow with session length are replaced:

| Event | Wire shape |
|---|---|
| `message_update` | `partial` stripped; consecutive `text_delta` / `thinking_delta` / `toolcall_delta` with same type and `contentIndex` coalesced within 25ms (concatenation is character-for-character identical) |
| `tool_execution_update` | Coalesced per `toolCallId` within 120ms; `partialResult` keeps only the last 32K chars of text (`truncatedHead:true` when truncated); authoritative full output arrives in `tool_execution_end` |
| `tool_result` | Retains only `toolCallId` / `toolName` / `isError` (content arrives in the following toolResult `message_end`) |
| `turn_end` | Keeps `message` / `toolResults`; `context` replaced with count summary `{omitted:true, ...}` |
| `agent_end` | `messages` replaced with `messageCount` |
| `agent_before_settle` | `context` replaced with count summary |
| `context` / `context_with_system` | Retains only `messageCount` |
| `before_agent_start` | `systemPrompt` replaced with `systemPromptChars`; `systemPromptOptions` keeps counts only |
| `provider_stream_event` | **Not forwarded** by default (enabled only with local `PI_REMOTE_FORWARD_RAW=1`) |
| `message_start/end` for system messages | Retains only `{role:"system", timestamp, chars, omitted:true}` |
| All other events | Verbatim; any single field exceeding 16KB serialized is replaced with `{omitted:true, kind, length?, chars}` |

Use `get_projection` for full context and `get_system_prompt` for the system prompt.

**6. Image placeholders**: any `ImageContent` whose base64 exceeds 128KB (enforced on both extension and relay) is replaced with `{type:"image", mimeType, data:"", omitted:true, omittedBytes}` (`omittedBytes` is original byte size). Consistent across snapshots, events, and command results. UI should display an "Image too large to transfer" placeholder rather than treating it as broken.

**7. Backpressure**
- relay -> viewer: when send buffer exceeds 1MB, droppable frames only (`message_update` / `tool_execution_update` / `bash_execution_update` / `provider_stream_event`) are skipped while snapshots, `message_end`, and acks continue; exceeding 64MB disconnects as stalled.
- extension -> relay: same drop-only behavior above 4MB send buffer.
- Skipped deltas are healed by the subsequent authoritative `message_end`; frontends need no special handling.

**8. Extension <-> relay alignment (transparent to UI; for troubleshooting)**
- On every (re)connect, the extension sends `room_register`; the relay replies `room_registered{rev, seq, msgCount, firstHash, lastHash, tailHashes}`. `tailHashes` holds hashes of up to the 8 most recent messages in hot cache (old -> new).
- The extension checks first/last hashes plus the full `tailHashes` slice to decide whether the relay holds a prefix of the local branch: yes -> append tail only (`snapshot{mode:"append", base:{count, hash}}`); no -> send full snapshot. Comparing only head/tail risks misidentifying identical custom/summary entries. If the anchor mismatches, the relay requests a full snapshot via `snapshot_request`.
- Relay restarts, network blips, and pi restarts backfill only downtime messages while keeping `rev` unchanged so viewer `since` cursors stay valid. Storage resets only when `epoch` changes on the **same extension instance** (branch switch; see §4.11.6).

**9. Command contract changes**
- `get_messages {limit?}` returns `{messages, total, truncated, busy}`.
- `get_entries {since?, limit?}` returns `{entries, leafId, total, truncated}`.
- `get_tree` returns lightweight nodes by default (`{id, parentId, type, timestamp, role?, customType?, preview?}`); pass `{full:true}` for full entries.
- `list_sessions` defaults to 30 entries, max 200.
- `bash`: commands over 16,000 chars are rejected outright (never truncated and run); returned `output` keeps the tail 1MB (`truncated:true` if clipped); the copy written into model context keeps the tail 100KB.

**10. Deprecated claims** (updated in body text)
- "Reconnect always sends full snapshot", "`buffer_replay`" (no longer sent by relay)
- "Commands auto-retry once after 16s without ack; `regenerate` / `compact` cannot be retried", "relay waits 90s for compact/regenerate" (now 120s; see timeout table in §4.11.1)
- "Snapshot safety valve is 8MB" (now 10,000 entries / 24MB)
- "`compact` rotates generation and resets storage" (now appends a single `compactionSummary`)
- "Events forwarded 1:1 verbatim with no coalescing or throttling" (see item 5)
- "`bash` `truncated` is always false", "`message.text` cap is 8000 chars" (no separate cap beyond the 256KiB frame limit)

### v2.3 (Zero-Confirmation Session Operations - 2026-10-08)
- **`new_session` / `switch_session` / `fork` / `navigate_tree` execute directly, removing local confirmation (Ctrl+Alt+S)**: remote commands are now strictly equivalent to terminal commands
  - Return value change: session operations now return `{ok:true, kind, sessionFile}`, **no longer** `status:"pending_host"`; frontends may keep fallback branches for `pending_host` though they will never trigger
  - Non-idempotent session operations still do not auto-retry on timeout
  - Details in §4.11.3

### v2.8 (Interface Enrichment Batch 1: 19 New Interfaces + True `set_model` Fix - 2026-10-08)
- **11 new commands** (all wired directly to in-process pi APIs, verified by probes): `get_all_tools` (tool registry with JSON Schema), `get_provider_auth` (per-provider auth status, **never returns secrets**), `get_mcp_servers` (allowlisted projection), `get_system_prompt` (active system prompt, 32KB cap), `get_entry` (fetch by id after snapshot truncation), `get_labels` (bookmarks), `get_children` (session tree pagination), `get_scoped_models`, `get_flags` (values only for extension-registered flags), `export_session` (official `serializeConversation` plain-text export, compensating for unavailable `export_html`), `get_routing` (virtual model routing state); plus `delete_session` (path jail + forbid deleting active session + **permanent deletion**)
- **6 command contract completions**: `get_state` adds `mode/hasUI/projectTrusted/steeringMode/followUpMode/autoCompactionEnabled`; `compact` passes through the 6 official fields (on success); `new_session` accepts official optional `parentSession`; `list_sessions` switches to official `SessionManager.list` (accurate `messageCount`) + `query/namedOnly/matched/source`; `get_available_models` adds `available` (authenticated & usable) list; `get_tree` adds `path` (root->leaf active path) and node `onPath` flag
- **3 new events**: `model_select` (the only pi model-state change lacking a wire event; read-only hook passthrough), `session_tree` (local branch jump), `session_compact_failed`. Total forwarded pi events: **37 + 2 extension-level**
- **True `set_model` fix (important)**: the two-arg form `pi.setModel(provider, modelId)` is a no-op and `setModel` is **async** — the old implementation never actually switched models. Now follows the official `await pi.setModel(modelObject)` pattern (resolving via `modelRegistry.find`). E2E asserts returned model matches request (single authenticated model locally; roundtrip skipped per probe finding)
- **`toolResult.details` explicitly optional**: undefined in 38 of 39 sampled cases; bash `details.truncation` (10 keys) and `fullOutputPath` appeared in only 1/33, read/write lacked `details` entirely — frontends must not assume presence
- Full E2E pass (including live `set_model` roundtrip and `model_select` forwarding — verified after adding `step-3.7-flash`)

### v2.9 (Interface Enrichment Batch 2: Final Footer Gap + Model Projection + Pre-Compact Event + Subscription Auth - 2026-10-08)
- **2 new commands** (all wired directly to in-process pi APIs, source-verified):
  - `get_git_branch`: the `branch` half of terminal footer `cwd (branch)` — **the last footer element previously visible in terminal yet blind remotely**. Same algorithm reading `.git/HEAD` (`ref: refs/heads/X` -> X; short SHA/detached -> `detached:true`; no repo -> `branch:null`) without spawning git; walks upward if not found at cwd (extension enhancement; pi checks cwd only)
  - `get_projection`: **what the model actually sees** (`ctx.sessionManager.buildSessionProjection`) — messages + entry<->message mapping under compaction boundaries, applied `context_edit`s, and active branch. `get_entries` is the raw log; this command is the authoritative view of current model context. Large sessions keep tail 2,000 entries + `truncated` flag
- **1 new event** `session_before_compact` (pre-compaction, emitted for both auto and manual compaction): `preparation.settings` = **effective compaction thresholds** (`{enabled, reserveTokens, keepRecentTokens}` — exact values from terminal `/compact`, previously unreadable remotely), plus `firstKeptEntryId`/`isSplitTurn`/`tokensBefore`/`fileOps` counts. Allowlist-trimmed (`signal`/`branchEntries`/`messagesToSummarize` dropped). Total forwarded pi events: **38 + 2 extension-level**
- **`get_provider_auth` adds `usingSubscription`** (`modelRegistry.isUsingSubscription`): matches footer `(sub)` subscription-billing indicator so users can distinguish subscription quota vs. paid usage
- **Source-verified `toolResult.details` shape table** (§6.3): replaces the v2.8 "0-sample unknown" block — `edit` diff/patch/firstChangedLine, `read` truncation info, `grep`/`find`/`ls` `limitReached`, etc., all verified against source; `structuredContent` (bash `exit_code`/`wall_time_seconds`) added to contract
- **Two real P0 frontend fixes** (details in `frontend-review.md` v2.9 addendum): `compact` auto-retry after 16s ran compaction twice (raised to 95s + no retry); `draftRef` fell out of sync with `draft`, **breaking all remote sends** (updated state without ref so `sendText` read empty string and silently returned). Both verified live in browser
- Full E2E pass (**72 tests**, including `get_git_branch` / `get_projection` / subscription)

### v2.7 (Terminal Footer Data Interface: Live Usage / Cost / Cache / Context - 2026-10-08)
- **New `usage_state` downlink frame** (§4.7.1): pi TUI footer data ("context usage + cumulative tokens and cost") now **pushes live** to the UI — after each assistant message ends, compaction ends, turn settles, and session binds (skipped when payload unchanged); sent alongside snapshot on `subscribe`, so status bars **require no polling**
  - Contents: `tokens{input,output,cacheRead,cacheWrite,total}` (incl. cache read/write), `cost`, `usageByKind` (non-message usage grouped by kind, e.g. `cache_warm`), `costByModel` (per `provider/model`, matching terminal `/session`), `contextUsage` (official `ctx.getContextUsage()`)
- **`get_session_stats` accounting aligned with official pi** (previously undercounted three sources): any message carrying usage such as `toolResult` (nested tool calls), `compaction` / `branch_summary` entry usage (summary generation cost), and `usage` entries (previously counted without kind breakdown)
- **`get_context_usage` shape confirmed**: `{tokens, contextWindow, percent}` (`percent` is a 0-1 fraction; `tokens`/`percent` may briefly be `null` right after compaction — official semantics)
- 49/49 E2E passed (incl. live `usage_state` pushes and `get_session_stats` breakdowns)

### v2.6 (bash Defect Fix: Output Enters Model Context - 2026-10-08)
- **bash output now enters model context** (aligned with official RPC bash semantics): command output is appended as a custom message (`customType:"remote-bash"`) formatted as "Ran `<cmd>`" + code block, **visible to the model on the next prompt**; pass `excludeFromContext:true` to execute without recording
  - Uses official `pi.sendMessage()` (custom message = persisted + enters context + does not trigger turn), no ad-hoc injection
- **Added `abort_bash` command** (upgraded from unsupported): `AbortController` cancels running remote bash (probe verified `pi.exec` honors `signal` and returns `killed:true`); returns `{ok:true, aborted:n}`
- **Default 30s timeout** (`args.timeout` overrides, hard cap 120s): hung commands no longer block the command channel forever
- Two honestly preserved boundaries: `truncated` always false (`pi.exec` returns full output at once with no RPC bash truncation/spill-to-disk); **no streaming** (in-process `pi.exec` lacks incremental callbacks; RPC `bash_execution_update` streaming exists only in RPC mode)
- `bash` args add `timeout?` / `excludeFromContext?`; "unsupported in this mode" drops from 10 to 9
- 51/51 E2E passed (incl. real bash execution, context persistence, `excludeFromContext`, `abort_bash`)

### v2.5 (Command Surface Aligned with Official pi RPC - 2026-10-08)
- **Remote command surface aligned with official pi RPC (`docs/rpc-commands.md`, 33 commands)**:
  - **Renames (old names kept as aliases for smooth migration)**: `get_models` -> `get_available_models`; `get_thinking_levels` -> `get_available_thinking_levels`
  - **5 new official commands**: `prompt` / `steer` / `follow_up` (official send channels; `deliverAs` matches `streamingBehavior`), `abort` (interrupt and wait for idle), `clone` (duplicate active branch into a new session)
  - **Return shapes aligned with official**: `get_state` adds `isStreaming/isCompacting/messageCount/pendingMessageCount`; `set_model`/`get_available_models` return full `Model` objects (+`modelId` alias); `bash` returns `{output, exitCode, cancelled, truncated}`; session ops add `cancelled:false`, `fork` adds `text`; `get_entries` accepts `since` cursor and returns `leafId`; `get_commands` adds `sourceInfo`
  - **10 commands explicitly marked "unsupported in this mode"**: `cycle_model` / `cycle_thinking_level` / `set_steering_mode` / `set_follow_up_mode` / `set_auto_compaction` / `set_auto_retry` / `abort_retry` / `abort_bash` / `clear_queue` / `export_html` — these exist only on the RPC server side, not in the in-process extension API; **errors explicitly instead of partial hacks**; frontends should display and never retry
  - Plus 7 extension-owned commands unchanged (absent from RPC, backed by real extension APIs): `get_settings` / `get_active_tools` / `set_active_tools` / `get_context_usage` / `regenerate` / `list_sessions` / `navigate_tree`
  - Full table in §4.11.2; 47/47 E2E passed (incl. live `follow_up` enqueueing and `clone`)

### v2.4 (Full 1:1 Event Table Forwarding - Official APIs First - 2026-10-08)
- **Forwarding list switched from custom allowlist (23) to full official pi event table (34)**: previously omitted events (`before_agent_start`, `provider_stream_event`, `tool_call`, `tool_result`, `context`, `context_with_system`, `cache_warming_decision`, `mcp_servers_change`, etc.) now **pass through 1:1** — contract is "whatever appears in the local terminal arrives on the server simultaneously", unfiltered, unmerged, unthrottled (only transform remains stripping `message_update.assistantMessageEvent.partial` to match official JSON wire)
  - Newly added events are **read-only observations** (handler returns `undefined` to pass through untouched, matching official example `debug-provider.ts`); UI may ignore unknown events
  - `user_bash` now also appears in the stream (read-only observation); §15 item 2 updated accordingly
- **`get_models` switched to official API**: `ctx.modelRegistry.getAll()` -> `getAvailable()` (probe confirmed `getAvailableModels` does not exist on `modelRegistry`), falling back to reading `models.json` only when nothing is available
- **`get_thinking_levels` prefers official data**: reads `thinkingLevels` on the current model object (incl. model-specific levels like `xhigh`/`max`), falling back to basic enum only if absent
- **`bash` call signature fixed**: calls official `pi.exec(file, args[], options)` (earlier code passed the entire command string as `file`, failing to run); return shape unified to `{result:{stdout, stderr, code}}`

### v2.2 (Round 4 Wrap-up)
Resolved every issue from the first three reviews (including partial fixes), plus two defects found during integration testing:
1. `subscribe` self-loop draining rate-limit tokens (unconditional client resubscribe + relay broadcasting `room_list` on every subscribe)
2. Fixed 15s timeout on `regenerate` misreporting successful runs as failures

### v2.1 (Round 3 Integration Fixes)
- Added `truncated` flag to `snapshot`: surfaces safety-valve hits (10,000 entries / 8MB scan cap) to UI
- Session ops switched to returning `pending_host` **immediately** (no longer waiting 12s or blocking the command channel); only one pending op per kind
- Added §4.11.6: session generation `epoch` semantics (resetting relay store after `compact` / `navigate_tree` / session switch to prevent union of old & new branches)
- Confirmed forwarding of five events: `summarization_retry_scheduled` / `summarization_retry_attempt_start` / `summarization_retry_finished` / `extension_error` / `entry_appended` (previously promised in docs but omitted in code; fixed)
- Close code correction: oversized frame is **1009** (ws library semantics); 4002 applies only to binary frames
- Added error code `no_room` (subscribing to nonexistent room): UI should clear selection and resubscribe to an online room
- `message` / `command` acks **bypass room filtering**: after session rotation, acks carry the old room id, so UI must match by `id`
- `message` send policy clarified as **16s + one auto-retry** (aligned with `runCommand`)
- `regenerate` / `compact` invoke the model for real: relay wait relaxed to **90s** (old 15s misreported success as timeout)
- Relay rate-limit exemption inverted to **deny-list**: never drop anything except the three streaming delta events `message_update`/`tool_execution_update`/`bash_execution_update` (old allowlist silently dropped `queue_update`/`session_info_changed`/`summarization_retry_*`/`extension_error`, etc.)
- Store mirror check upgraded to **history-line compatibility**: `compact` (history rewrite), `navigate_tree` to an earlier node (shorter branch), and switching back to an older session all reset and re-seed to prevent unions; reconnect merges only appended tails
- Duplicate `subscribe` to the same room no longer broadcasts `room_list` (stops client self-loops)

Major changes in that batch. For frontends built against older versions, these 6 items are **behavioral differences** (everything else is backward-compatible):

1. **Command interface expanded to 25 commands** (§4.11): 5 read-only (`list_sessions` / `get_commands` / `get_fork_messages` / `get_tree` / `get_session_stats`) + 4 **real session ops** (`new_session` / `switch_session` / `fork` / `navigate_tree`). Old guided `request_new_session` / `request_resume` / `request_fork` **removed** — migrate to the new commands
2. **Remote session switch = room replacement**: after the three generation-changing ops, the local session rotates — the old room emits `room_offline` in `room_list` and a new room appears under the same `cwd`. **UI must treat room disappearance as normal switching, not disconnect** (§4.2)
3. **Room label semantics changed**: prefers session name (set via `/name`), falling back to local label (e.g., "My PC") only when unnamed
4. **`get_state` adds `sessionName` / `entryCount`**
5. **Session ops execute immediately without local confirmation** (since v2.3): remote triggers switch session/branch immediately, identical to `/new`, `/resume`, `/fork` in terminal; returns `{ok:true, kind, sessionFile}`, **no** `status:"pending_host"`. Confirm success by **appearance of the new room**, not by polling command state
6. **Command acks can be dropped**: cloud VPS occasionally experiences event-loop stalls (~1/80 chance a command drops). ~~Auto-retry once after 16s without ack~~ Since v3, track acceptance via `command_accepted` and retry with `dedupeKey` (§4.11.1)

7. **Injection echo completed**: failed remote message injections emit `remote_message_failed` (§5.3); UI must mark the bubble "Failed to send"; `ack.ok=true` does not mean injection succeeded — events are authoritative
8. **`history` pagination deprecated**: relay returns an explicit error; mirror semantics use full snapshots — **no pagination and no "load more"** (§4.5)
9. **Security/safety hardening**: `get_settings` recursively redacts sensitive keys (`apiKey`/`token`/`secret`/`password`/`credential`...); `regenerate`/`compact` reject immediately when busy (never silently steer-appending a hidden model call)
## 1. Architecture & Three Carrier Layers

```
pi in local terminal --(in-process extension)--> relay:7001 --> relay:7002 --> Web/mobile UI
      |                                          local channel   viewer channel
      |                                          (local ext only)(UI connects here)
      +-- local terminal renders normally; UI is a "mirror window" onto the same session
```

Starting in v3.1, the local channel also carries a **connection window** (`pi-remote attach`) as a separate socket from the pi extension. A new `device_register` for the same `deviceId` replaces only the old window socket, never that device's pi extension socket (§4.12.1). Common rules: local->relay uses 7001 (`role=local` + `localToken`), viewer frames use 7002 (`role=viewer` + `viewerToken`); account is fixed to `admin` in this release; `room.id === sessionId` always holds; timestamps are epoch ms, with manifest `updatedAt` generated locally and compared monotonically by the relay. Per-frame caps remain viewer 256KiB and local 16MiB (§3, §11).

All envelopes consumed by the UI are JSON text frames (see §3):

| Carrier | Meaning | Details |
|---|---|---|
| `room_event` | One **live** session event (pushed as pi emits it; persisted events carry `seq`/`rev`) | §5 (full 38-event set) |
| `snapshot` | `{room, busy, rev, seq, truncated, messages, delta?, baseSeq?}` | Authoritative history. Full (no `delta`) = complete rebuild; `delta:true` = records after `baseSeq` only, appended to existing content (§4.5). `truncated:true` signals safety valve hit (10,000 entries or 24MB per room) — mirror is incomplete and UI should warn visibly |
| `room_state` / `room_list` / `room_offline` | Room metadata (busy/idle, online, room add/remove) | §4 |
| `usage_state` | Live terminal footer data (cumulative tokens/cost/cache/context, split by kind and model) | §4.7.1 |
| `command_accepted` / `ack` | Command acceptance receipt (with authoritative timeout) and return value (model switch, thinking level, regenerate, settings...) | §4.9 / §4.11 |
| `session_list` | Device session index, available even if attach is offline | §4.2.1 |
| `session_matches` | Temporary title, workspace and plaintext preview search results | [Personal data API](../DOC/personal-data-api.md#searching-the-session-index) |
| `room_delta` | Negotiated roster patch with a required base revision | §4.2 |
| `session_preview_status` / `session_archive` | On-demand file preview progress, failure or contents | [Personal data API](../DOC/personal-data-api.md) |

Local->relay frames `device_register` and `session_manifest`, relay->local `resend_snapshot`, and unimplemented `device_detach` are not UI envelopes; see §4.12.

**Core rendering rule**: event streams handle "motion" (streaming deltas, state transitions); snapshots handle "completeness" (history rebuild).
At any moment the UI trusts only two things: the latest full `snapshot` plus subsequent delta snapshots (chained by `baseSeq`), followed by subsequent `room_event` frames. Deduplicate sequenced events by `seq`, and resubscribe with `since` on gaps (§0 v3 item 2).

---

## 2. Quick Start: What Happens After Connecting

```jsonc
// (1) UI -> relay (must send within 10s of connect or socket closes)
{"type":"auth","role":"viewer","token":"<viewerToken>"}

// (2) relay -> UI (auth success, returns relay instance id and current room list = open local pi sessions)
{"type":"auth_result","ok":true,"boot":"dda1a120b0d0","rooms":[{"id":"01a115ef-...","label":"My Project","cwd":"D:\\code","online":true,"busy":true,"viewers":2}]}

// (3) UI -> relay (select a room). **Subscribe only on room change or reconnect**: relay subscribe broadcasts room_list,
//     so unconditional resubscribes create a socket-speed loop that drains rate-limit tokens and drops commands.
//     Relay is also hardened: duplicate subscribe to the same room (unchanged viewer count) no longer broadcasts room_list.
{"type":"subscribe","room":"01a115ef-..."}
//     On reconnect, pass last seen rev and max seq to receive deltas only:
{"type":"subscribe","room":"01a115ef-...","since":{"rev":"9f3c2a1b7e40","seq":562}}

// (4) relay -> UI (subscription confirmation + snapshot + current usage)
{"type":"subscribed","room":"01a115ef-...","online":true,"busy":true}
{"type":"snapshot","room":"01a115ef-...","busy":true,"rev":"9f3c2a1b7e40","seq":562,"truncated":false,"messages":[ ...full messages... ]}
//     Or (when `since` provided with matching rev) delta:
{"type":"snapshot","room":"01a115ef-...","busy":false,"rev":"9f3c2a1b7e40","seq":564,"truncated":false,"delta":true,"baseSeq":562,"messages":[ ...2 messages... ]}
{"type":"usage_state","room":"01a115ef-...","usage":{...}}

// (5) Each pi event thereafter is a room_event; persisted events (message_end / remote_message) carry seq and rev
{"type":"room_event","room":"01a115ef-...","event":{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello, "}}}
{"type":"room_event","room":"01a115ef-...","seq":565,"rev":"9f3c2a1b7e40","event":{"type":"message_end","message":{...}}}

// (6) UI sends message (official prompt command; send steer when busy) / abort: receives acceptance receipt, then ack
{"type":"command","room":"01a115ef-...","id":"c1_k3f9","command":"prompt","args":{"message":"Help me check this bug"},"dedupeKey":"c1_k3f9"}
   ->  {"type":"command_accepted","id":"c1_k3f9","room":"...","timeoutMs":15000}
   ->  {"type":"ack","id":"c1_k3f9","room":"...","ok":true,"data":{"disposition":"started"}}
{"type":"command","room":"01a115ef-...","id":"c2_k3f9","command":"abort","args":{},"dedupeKey":"c2_k3f9"}   ->  same as above
{"type":"ping"}                                                    ->  {"type":"pong"}
{"type":"list_rooms"}                                              ->  {"type":"room_list","rooms":[...]}
// v3.1: same room_list also carries devices[], and room items carry accountId/deviceId (old UI reads rooms only)
{"type":"get_sessions","id":"c9","deviceId":"<deviceId>"}          ->  {"type":"session_list","id":"c9","deviceId":"<deviceId>","sessions":[...],"truncated":false}
//     Legacy shortcut frames remain usable (relay acks directly; no dedupe, do not retry):
{"type":"message","room":"01a115ef-...","text":"...","id":"r1"}    ->  {"type":"ack","id":"r1","room":"...","ok":true}
{"type":"abort","room":"01a115ef-...","id":"r2"}                   ->  {"type":"ack","id":"r2","room":"...","ok":true}
```

(Takes real effect and executes directly, equivalent to terminal; see §4.11.3.)

**Sessions can be controlled directly remotely** (switch model, change thinking level, rename session, regenerate, compact context, read settings...): use the `{type:"command"}` channel; results return synchronously in `ack.data`. Full list in §4.11.

---

## 3. Transport Layer Rules

| Item | Rule |
|---|---|
| Protocol | WebSocket, **JSON text frames only**. Binary frames close the connection (code 4002) |
| Oversized frame | Disconnected directly by the `ws` library with close code **1009** (Message Too Big); **not** 4002 (4002 is binary-only) |
| Path | Any (relay does not check `path`) |
| Frame size cap | Viewer channel 256 KiB (262,144 bytes), disconnects on exceed (code 1009); local channel 16 MiB |
| Rate limit | 20 msg/s per connection (burst 60). Excess returns `{"type":"error","code":"rate_limited"}` without closing |
| Rate limit | Viewer and unauthenticated connections: 20 msg/s (burst 60); returns `error{code:"rate_limited", id:<original request id>}` so frontend fails the query/command immediately instead of waiting for timeout |
| Auth timeout | No `auth` within 10s of connect -> closes (code 4001) |
| Heartbeat | Relay sends WS ping every 30s; UI should also send `{"type":"ping"}` on long idle connections (replies `pong`) |
| Disconnect | UI reconnects with exponential backoff (recommended 1s->20s); **must re-auth + re-subscribe after reconnect**. Send `since:{rev, seq}` for delta snapshot; omit or changed `rev` yields full snapshot rebuild |
| Compression | Viewer channel enables `permessage-deflate` (frames ≥1KB, level 1); handled transparently by browsers |
| Backpressure | When a viewer's send buffer exceeds 1MB, relay skips droppable streaming frames (deltas / intermediate tool output) while preserving key frames; disconnects above 64MB |
| Multi-client | Up to 20 concurrent viewers per room. All viewers observe sends through the same event stream — **no optimistic echo needed** (event is truth; optional local echo may be removed upon authoritative `message_end`) |

Relay error envelope: `{"type":"error","code":"...","message":"..."}`, with `code` in:
`auth_timeout` / `binary_not_allowed` / `payload_too_large` / `rate_limited` / `bad_json` / `no_room` / `room_full` / `unknown_type` / `server_error`.
(`no_room`: subscribed room does not exist. UI should clear current room and subscribe to an online room so the composer isn't stuck disabled.)

**v3.1 additions** (titled `ack.error` / `error` frame in doc 50: the codes below do not share one uniform envelope; existing code meanings are unchanged). `manifest_stale` is logged only, never user-facing, and excluded from the `type:"error"` list above.

| code | Trigger | Suggested human-readable text |
|---|---|---|
| `no_device` | `get_sessions` / device-level command targets a never-registered device | This device has never connected |
| `device_offline` | Device is registered but its window is not running | Device offline: run `pi-remote attach` on the computer |
| `device_no_active_session` | Device-level command on a device with no active session | No running session on this device; enable or create one first |
| `session_not_found` | `harness_start` `sessionId` is absent from the device's non-deleted manifest | Session not found on this device |
| `cwd_not_allowed` | Directory is outside the device's `projects` allowlist | Directory is not in this device's allowlist |
| `spawn_failed` | Local pi launch failed | Local launch failed: `<reason>` |
| `manifest_stale` | Manifest `updatedAt` is older and dropped | Log only; not user-facing |

Follow the exact wire shape for each case rather than normalizing them into one:

- `get_sessions` targeting a never-registered device: `error` frame with `code: "no_device"`, no `session_list` returned.
- Device-level command with no active session: `ack{ok:false, error:"device_no_active_session"}`; suggested copy: "No running session on this device; open one with Enable/New first".
- Command outside the device-level allowlist: `ack{ok:false, error:"This command must specify a room"}` (message text, not a code from the table above).
- Example `harness_start` when device is offline: `{ok:false, error:"Device offline (run pi-remote attach on the computer)", code:"device_offline"}`.

---

## 4. Relay Downlink Messages (13 Envelopes Consumed Directly by UI)

### 4.1 `auth_result`
```jsonc
{"type":"auth_result","ok":true,"boot":"dda1a120b0d0","rooms":[RoomInfo]}
{"type":"auth_result","ok":false,"error":"Invalid token"}   // connection closes afterward (4003); UI should clear local token and re-prompt
```
- `boot`: relay process instance id (random per start). A value differing from the last connection means the relay restarted and the command dedupe table was lost (§4.11.1)
`RoomInfo` = `{ id: string, label: string|null, cwd: string|null, online: boolean, busy: boolean, viewers: number }`
- `id`: pi session ID (equals local session identity)
- `label`: display name (`/name` if set locally, otherwise usually `null` or last segment of `cwd`)
- `online`: whether local pi is connected; **messages cannot send when false** (`ack.ok=false`)
- `busy`: whether the model is currently outputting

### 4.2 `room_list` (pushed on room-set changes, or pulled via `list_rooms`)
```jsonc
{"type":"room_list","rooms":[RoomInfo]}
```
**Remote session switching** (takes effect immediately)
**Room = one local pi session** (not "one computer"): after remote `/resume`, `/new`, or `/fork`, the old room emits `room_offline` and a new room immediately appears under the same `cwd` (`label` = session name, or local label like "My PC" if unnamed). UI should group rooms by `cwd`, highlight the online room, and collapse old rooms (kept viewable via server persistence; same-id room recovers automatically if it reconnects).


**v3.1 full shape** (above is shorthand for `rooms`; old UIs read only `rooms`):

```jsonc
{ "type": "room_list",
  "devices": [ { "id": "<deviceId>", "accountId": "admin", "name": "Windows",
                 "platform": "windows", "online": true,
                 "projects": ["D:\\pi-myself"], "lastAttachAt": 1791437613000, "windowExpiresAt": 1791437613000 } ],
  "rooms": [ { "id": "<sessionId>", "accountId": "admin", "deviceId": "<deviceId>",
               "label": "...", "cwd": "...", "online": true, "busy": false, "viewers": 1,
               "lastActivity": 1791437613000 } ] }
```

- `rooms[]` keeps all `RoomInfo` fields and adds `accountId`, `deviceId`, `lastActivity`. `id` remains session id with **`room.id === sessionId`**. `label` / `cwd` / `online` / `busy` / `viewers` meanings are unchanged. `lastActivity` is the relay's in-memory last-activity timestamp (used to pick the newest when multiple online rooms share a `cwd`; `0` on old relays).
- **Bind addresses**: local channel (7001) defaults to `127.0.0.1` only; `viewer` channel (7002) defaults to all interfaces. Override via `PI_REMOTE_LOCAL_HOST` / `PI_REMOTE_VIEWER_HOST` (`localHost` / `viewerHost` in `relay/config.json`). Opening 7001 publicly requires explicit configuration; see `deploy/README.md` §1.1.
- **Offline rooms remain in `rooms[]`**: while not yet evicted (offline < 6h or still has viewers), they emit with `online:false` for "Ended N" collapse/review; evicted rooms drop out. Treat room disappearance as normal eviction, not disconnect.
- `devices[]` is the full roster (incl. currently disconnected devices). Here `online` means **connection window running**, distinct from room `online`. Unregistered rooms map to a synthetic unregistered-device entry (`{id:"unregistered-device", online:false}`; note: current relay uses the sentinel string `"Unregistered device"`).
- `devices[].latencyMs` (v4 additive field): smoothed device<->relay latency in integer ms, derived from relay keepalive `ping`/`pong` RTT on the device window socket (EMA, new sample weight 0.3, every 30s). **Numeric only when online with at least one pong received**; `null` when offline or before first sample — render as dash, never `0ms`. Same source and shape in `auth_result.devices` and `room_list.devices`; absent on older relays (treat as unavailable).
- `room_list` without `devices` (old relay): use `rooms` only.
- `list_rooms` always requests a full roster. With `room.delta` an unsolicited `room_delta` can replace individual devices, rooms or inbox entries. Validate `baseRev` against the last `rosterRev` before applying the changes.

### 4.2.1 `get_sessions` / `session_list` (viewer query; readable while disconnected)

```jsonc
// Request (viewer -> relay)
{ "type": "get_sessions", "id": "c9", "deviceId": "<deviceId>" }
// Response (id echoed verbatim; unknown device -> error with code no_device, no session_list sent)
{ "type": "session_list", "id": "c9", "deviceId": "<deviceId>",
  "sessions": [ { "id": "<sessionId>", "name": "...", "cwd": "...",
                  "messageCount": 128, "sizeBytes": 86016,
                  "updatedAt": 2, "active": false,
                  "online": false, "deleted": false } ],
  "truncated": false }
```

- The relay reads its index directly. Match the authenticated socket, request ID, reply type and target device. The web client bounds the wait for a query reply.
- `online` is true for a matching live room. A registered device can still have live Pi rooms after its attach window closes.
- Tombstones and pending removals are excluded before sorting by `updatedAt` descending and ID ascending. Legacy viewers receive one capped response. With `session.pages`, follow `nextCursor` until null. Conditional versions can omit `sessions` for `unchanged:true` or `changes`. See [the response variants](../DOC/personal-data-api.md).
- With both `session.search` and `session.pages`, `search_sessions` can start at the first unread row of a device. Keep its `session_matches` cursor separate from the ordinary list.
- Rows include `deleted` (`false` for live rows); deleted IDs never appear in `sessions`.
- The device-level `command` allowlist also lists a same-named `get_sessions` (§4.11.1). Doc 50 omitted args/response for `{type:"command", command:"get_sessions"}`, so this spec neither invents those fields nor assigns precedence between the two.

### 4.3 `subscribed`
```jsonc
{"type":"subscribed","room":"...","online":true,"busy":false}
```

### 4.4 `buffer_replay` (Removed)
Legacy frame no longer sent by the relay. Old frontend handlers may be deleted; ignore if ever received.

### 4.5 `snapshot` - Session Snapshot (Server-Store Backed)
```jsonc
// Full
{"type":"snapshot","room":"...","busy":true,"rev":"9f3c2a1b7e40","seq":562,"truncated":false,"messages":[AgentMessage, ...]}
// Delta (subscribe with since + matching rev; or proactive push on tail backfill / compact summary append)
{"type":"snapshot","room":"...","busy":false,"rev":"9f3c2a1b7e40","seq":564,"truncated":false,"delta":true,"baseSeq":562,"messages":[AgentMessage, AgentMessage]}
```
- `rev`: room storage generation (rotates on storage reset; `null` when room is new/empty). `seq`: highest persisted record seq
- `messages`: when full, the **entire message list** of the session (old->new); when delta, only records after `baseSeq`. Full schema in §6. **Excludes `system` messages** (not persisted, not rendered by UI)
- **Full-mirror semantics**: server persists all messages on the local session's **active branch** (older sessions loaded via `/resume` ingest the entire branch on resume); **no pagination**. Rendering only the tail for performance is a UI choice; the data itself is complete. Since v3.1, an empty RAM cache no longer defaults to loading from disk — see `resend_snapshot` below
- Assembly is transparent to UI. Rooms exceeding 10,000 entries or 24MB deliver the tail with `truncated:true` (extension single-frame cap is 12MB, also dropping oldest from head and flagging). Existing in-memory hot cache is served directly. **v3.1**: when cache is empty, disk assembly is no longer the default (see next bullet).
- Special shape: remote messages synthesize in history as `{role:"user", remote:true, content:[{type:"text",text}], timestamp}` — render as a user bubble with a "Remote" badge (matching live `remote_message` rules in §5.3); echoes superseded by a matching user message or failed injections are filtered on read. Messages where pi appended `\n\n` plus `[Image ...]` resize/transcode lines after the original text count as the same message
- **Snapshots remain readable while local is offline** (when server holds persistence); subsequent `room_offline` disables sending
- **v3.1 `resend_snapshot`**: `PI_REMOTE_PERSIST_TRANSCRIPTS` defaults off, so disk assembly is no longer default. When a viewer subscribes to an `online=true` room whose RAM cache (`room.snap`) is empty or expired, the relay sends `{type:"resend_snapshot"}` to local and the extension sends back a regular `snapshot` (broadcast to room viewers). If unanswered after 3s (`resendSnapshotWaitMs`), the relay replies with an empty-`messages` `snapshot` carrying `snapshotPending:true` (UI shows "Fetching session from computer..." and replaces it when the real snapshot arrives). No other snapshot fields are added; `rev` / `seq` / `busy` / `truncated` follow existing rules. Triggers and fallback in §4.12.5. The offline-readable claim above holds only when the server actually retains a snapshot for that room.
- Semantics: full = `clear -> render in order -> scroll to bottom`; delta = chain per §0 v3 item 2 (append only when `baseSeq === current seq`, else resubscribe). `busy` reflects snapshot time; rely on subsequent events afterward

### 4.6 `room_event` - Live Event Stream
```jsonc
{"type":"room_event","room":"...","event":SessionEvent}
{"type":"room_event","room":"...","seq":565,"rev":"9f3c2a1b7e40","event":{"type":"message_end",...}}   // persisted event
```
Full `event` types in §5. **Primary driver of UI updates.**
- Only relay-persisted events (`message_end` non-system messages, `remote_message`) carry `seq` / `rev`; they share the snapshot sequence space for deduplication and gap detection (§0 v3 item 2)
- Streaming frames (`message_update`, etc.) carry no sequence number; under backpressure they may be dropped and healed by the authoritative `message_end`

### 4.7 `room_state`
```jsonc
{"type":"room_state","room":"...","busy":true}
```
Sent only when busy/idle **flips**. Drives bottom "generating" bar, composer placeholder (while running = steer append), and send button label.

### 4.7.1 `usage_state` (Live Terminal Footer Data)

```jsonc
{"type":"usage_state","room":"...","usage":{
  "tokens":{"input":892,"output":9,"cacheRead":1024,"cacheWrite":0,"total":1925},
  "cost":0.0021,
  "usageByKind":{"cache_warm":{"count":1,"tokens":{"input":0,"output":0,"cacheRead":50000,"cacheWrite":0,"total":50000},"cost":0.015}},
  "costByModel":{"stepfun/step-5-preview":0.0021},
  "contextUsage":{"tokens":977,"contextWindow":1024000,"percent":0.000954}
}}
```

The pi TUI footer shows "cwd, session, model, context usage, cumulative tokens and cost"; this frame carries the **usage portion** live from the server (cwd/session/model live in `get_state`).

- **Triggers**: pushed after each assistant reply (`message_end`), compaction end (`compaction_end`), turn settle (`agent_settled`), and session bind; **suppressed when payload is identical** to the last push
- **Sent on subscribe**: delivered immediately after `snapshot` on `subscribe`, no extra fetch needed
- `tokens` includes cache read/write (`cacheRead`/`cacheWrite`) directly
- `usageByKind` splits **non-message usage** by kind (e.g., `cache_warm`; unknown kinds still roll into totals and render verbatim — UI must not reject them)
- `costByModel` splits cost by `provider/model`: when a virtual model routes to physical models, each physical model's spend is visible (matching terminal `/session`)
- `contextUsage` = official `ctx.getContextUsage()` (same estimate used by compaction threshold and footer); `percent` is 0-1 fraction; `tokens`/`percent` may briefly be `null` after compaction until the first post-compaction reply reports usage
- Pull equivalents: `get_session_stats` (same data + message counts), `get_context_usage` (`contextUsage` only)

### 4.8 `room_offline`
```jsonc
{"type":"room_offline","room":"..."}
```
Local pi disconnected. UI should display an offline banner, stop busy animations, and keep the last view (history readable, sends disabled).
No `room_online` frame is sent on reconnect — rely on `online:true` in `room_list` or the next successful `ack`.

### 4.9 `ack`
```jsonc
{"type":"ack","id":"r7","ok":true}                       // message/abort accepted
{"type":"ack","id":"r7","ok":false,"error":"Local host disconnected; message could not be delivered"}
// Command invocations (§4.11) include data on success:
{"type":"ack","id":"c1","ok":true,"room":"01a1...","data":{"ok":true,"level":"high"}}
```
`id` echoes the UI's optional request `id`. For shortcut `message` / `abort` frames, **`ack.ok=true` means only "delivered to local extension"** — model processing is observed via subsequent events; command acks carry final execution results (§4.11.1).
- `dedup:true`: hit dedupe table via `dedupeKey`; replay of first result without re-executing
- v3.1: fields and `id` matching unchanged. `harness_start` reuses the same matching and timeout. Doc 50 shows device-offline failure with `code`: `{ok:false, error:"Device offline (run pi-remote attach on the computer)", code:"device_offline"}`. `get_sessions` targeting an unregistered device emits an `error` frame (`code:"no_device"`), not this ack.

### 4.9.1 `command_accepted` (Command Acceptance Receipt)
```jsonc
{"type":"command_accepted","id":"c1_k3f9","room":"01a1...","timeoutMs":15000}
{"type":"command_accepted","id":"c1_k3f9","room":"01a1...","timeoutMs":15000,"dedup":true}   // coalesced onto in-flight same-key request
```
Relay forwarded the command to local and started the clock. `timeoutMs` is the authoritative relay timeout; on expiry relay synthesizes a failure ack. Frontends reset their own timer to `timeoutMs` + margin. Not emitted when the room does not exist or local is offline (relay replies directly with failure ack). Device-level failure ack shapes are in §3 and §4.11.1. Doc 50 did not alter this frame's fields or specify whether device-level `command_accepted` still carries `room`.

### 4.10 `error` / `pong`
See §3. `pong` answers UI `ping`.

### 4.11 Command Interface (Remote Invocation of pi Capabilities)

The UI can **control** the local session as well as view it: switch model, change thinking level, rename session, regenerate, compact context, read settings/state... all over one unified command channel executed for real inside the local pi extension.

#### 4.11.1 Channel Model & Envelopes

```text
viewer --{type:"command",room,id,command,args,dedupeKey}--> relay --{command_accepted}--> viewer
                                                            relay --> local extension --> {type:"command_result",...} --> relay --> {type:"ack",...} --> viewer
```

```jsonc
// Request (viewer -> relay)
{"type":"command","room":"01a1...","id":"c1_k3f9","command":"get_state","args":{},"dedupeKey":"c1_k3f9"}
// Device-level (v3.1): use deviceId instead of room. Commands without deviceId still route strictly by room as above.
{"type":"command","id":"c10","deviceId":"<deviceId>","command":"switch_session","args":{"sessionPath":"C:/.../<sessionId>.jsonl"}}
{"type":"command","id":"c11","deviceId":"<deviceId>","command":"harness_start","args":{"cwd":"D:\\pi-myself"}}
{"type":"command","id":"c12","deviceId":"<deviceId>","command":"harness_start","args":{"sessionId":"<sessionId>"}}
// Acceptance receipt (relay forwarded; timeoutMs = authoritative timeout)
{"type":"command_accepted","id":"c1_k3f9","room":"01a1...","timeoutMs":15000}
// Success -> ack (data holds command return value)
{"type":"ack","id":"c1_k3f9","ok":true,"room":"01a1...","data":{"sessionId":"...","model":{"provider":"stepfun","modelId":"step-5-preview"}}}
// Failure -> ack (error holds human-readable reason)
{"type":"ack","id":"c1_k3f9","ok":false,"room":"01a1...","error":"Unknown command: xxx (see readyUI/data-interface.md for available commands)"}
```

- **Timeout owned by relay** (`command_accepted.timeoutMs`); on expiry relay replies `{"ok":false,"error":"Local execution timed out (Ns)"}`. Extension finishes 1.5s earlier to supply a more specific message:

  | Command | Relay timeout |
  |---|---|
  | `compact` / `regenerate` | 120s |
  | `bash` | `args.timeout` (default 30s, cap 120s) + 15s |
  | Session ops (`new_session` / `switch_session` / `fork` / `clone` / `navigate_tree` / `delete_session`) | 30s |
  | Slow reads (`export_session` / `list_sessions` / `get_entries` / `get_projection` / `get_tree` / `get_session_stats`) | 30s |
  | `abort` | 20s |
| Device-level commands (with `deviceId`, excl. `harness_start`) | Tiered by command name (session ops 30s, slow reads 30s, others 15s; no separate 16s tier). Frontend waits 35s total (>= relay tiers to avoid premature "outcome unknown" prompting duplicate runs), no auto-retry |
  | `harness_start` | 10s (waits for "spawned" only; session online tracked via `room_list` with a separate 60s frontend watch window) |
  | Others | 15s |

- **Execution order**: read-only commands and `abort` / `abort_bash` execute immediately; all others queue serially on the local host (queue time counts toward timeout)
- **Retry & deduplication**: pass `dedupeKey` (unchanged across retries of the same logical request; `id` may be reused). Relay coalesces in-flight calls and replays completed results (`ack.dedup:true`) for 10 minutes per `(room, dedupeKey)`, so retrying `room`-routed commands never double-executes. Recommended policy (`ui/src/relay/commands.ts`, room-level commands):
  - No `command_accepted` after 10s -> resend once on same socket with same `id` and `dedupeKey`
  - Wait `timeoutMs + 5s` after `command_accepted`
  - Hold up to 20s while disconnected; on reconnect, unchanged `auth_result.boot` resends to retrieve result; changed `boot` (relay restarted, dedupe table lost) resends read-only commands only and reports "outcome unknown" for others
  - Requests without `dedupeKey` expire on timeout; late results are dropped by the relay
- **Local offline**: replies immediately with `{"ok":false,"error":"Local host disconnected; cannot execute"}` without waiting; disconnect mid-execution -> immediately replies `Local connection lost; command outcome unknown`
- **Device-level addressing (v3.1)**: request carries `deviceId` without `room`, routed to that device's **current active room** local socket. No active room -> `ack{ok:false, error:"device_no_active_session"}` (suggested text: "No running session on this device; open one with Enable/New first").
  - Allowlist only: `switch_session` / `new_session` / `fork` / `clone` / `get_state` / `get_sessions` / `harness_start`. All others -> `ack{ok:false, error:"This command must specify a room"}`.
  - Frontends **do not auto-retry** device-level commands (same tier as session ops, per doc 40; not copied here). Relay tiers them by command name (session ops 30s, `get_state`/`get_sessions` 15s), `harness_start` 10s; frontend waits 10s for `harness_start` and 35s for other device-level commands (see §4.11.1 and `DEVICE_COMMAND_TIMEOUT_MS` in `ui/src/relay/devices.ts`).
  - Commands without `deviceId` behave identically to v3 (`room` routing + `dedupeKey` retry).
- `id` is generated by the UI (recommended: `c` + counter + per-page random suffix, e.g., `c7_k3f9`). Relay rewrites to a globally unique `wireId` internally so **multiple tabs/devices never collide**; `ack.id` echoes the UI's original value
- **`ack.ok=true` differs from message injection**: commands reply only after execution, and `data` is the final result
- Results exceeding the 12MB extension single-frame cap fail with a hint to narrow scope (e.g., `limit` on `get_entries`); results over 256KB skip the dedupe table and re-execute on retry (only read-only commands grow that large)

#### 4.11.2 Complete Command Set (24 aligned official pi RPC + 21 extension-owned + 1 window command `harness_start` + 2 aliases; 9 official explicitly unsupported)

**A. Official pi RPC commands (`docs/rpc-commands.md`; real in-process APIs wired directly)**

| Command | args | `data` return | Notes |
|---|---|---|---|
| `prompt` | `{message, images?, streamingBehavior?}` | `{disposition:"started"\|"queued"}` | Official send channel: starts immediately when idle (`started`); **must specify** `streamingBehavior` (`steer`/`followUp`) when busy or errors. Also emits `remote_message` echo (§5.3) |
| `steer` | `{message, images?}` | `{disposition:"queued"}` | Inserts after current turn's tool calls and before the next LLM call |
| `follow_up` | `{message, images?}` | `{disposition:"queued"}` | Delivers only after the session becomes completely idle |
| `abort` | – | `{ok:true}` | Interrupts current run and waits for idle (max 10s). Relay also exposes shortcut `{type:"abort"}` (§4.9) |
| `abort_bash` | – | `{ok:true, aborted:n}` | Cancels active remote bash locally (signal abort; `n` = cancelled count; official returns only success) |
| `get_state` | – | `{sessionId, sessionName, entryCount, sessionFile, cwd, model, thinkingLevel, isIdle, busy, online, isStreaming, isCompacting, messageCount, pendingMessageCount, mode, hasUI, projectTrusted, steeringMode, followUpMode, autoCompactionEnabled}` | Session overview. `mode` ∈ tui/rpc/print; `steeringMode`/`followUpMode` default `"one-at-a-time"`, `autoCompactionEnabled` defaults `true` (doc defaults when unmaterialized); `model` is full `Model` object or `null` |
| `get_messages` | `{limit?}` | `{messages: AgentMessage[], total, truncated, busy}` | Active-branch messages (same source as `snapshot`, usable without subscribing; fields in §6). `limit` returns last N; `total` is branch total |
| `get_entries` | `{since?, limit?}` | `{entries:[...], leafId, total, truncated}` | Raw session entries (incl. non-message & abandoned branches). `since` = entry id returns entries **after** it (official cursor semantics); unknown id errors. `limit` returns last N (recommended on large sessions to fit frame limit) |
| `get_available_models` | – | `{models:[Model], available:[Model]}` | `models` = all configured (`modelRegistry.getAll`); `available` = **authenticated & usable** (`getAvailable`, probe saw 1 locally). Switch only among `available` — `pi.setModel` returns false for unauthenticated models |
| `set_model` | `{provider, modelId}` | `{ok:true, model: Model}` | Switches model immediately; returns full `Model` object |
| `get_available_thinking_levels` | – | `{levels:[...]}` | Levels supported by current model (`model.thinkingLevels`, may include `xhigh`/`max`); `["off"]` when unsupported |
| `set_thinking_level` | `{level}` | `{ok:true, level}` | Switches thinking level immediately |
| `compact` | `{customInstructions?}` (alias `instructions`) | `{ok:true, summary?, firstKeptEntryId?, tokensBefore?, estimatedTokensAfter?, usage?, details?}` | Manual context compaction. **Rejected when busy**. Passes through all 6 official `ctx.compact()` fields on success (`rpc-commands.md` §compact); `{ok:true}` if nothing to compact |
| `bash` | `{command, cwd?, timeout?, excludeFromContext?}` | `{result:{output, exitCode, cancelled, truncated}}` | Remote shell (official `pi.exec`; `cmd /d /s /c` on Windows, `bash -c` elsewhere). **Off by default** (see §4.11.3). Commands > 16,000 chars rejected. **Output enters model context by default**: custom message "Ran `<cmd>`" + code block (tail 100KB); `excludeFromContext:true` skips recording. Default 30s timeout (`timeout` override, cap 120s). Returned `output` keeps tail 1MB (`truncated:true` if clipped). **No streaming** (`pi.exec` lacks incremental callbacks; `bash_execution_update` is RPC-only) |
| `get_session_stats` | – | `{sessionFile, sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages, tokens:{input,output,cacheRead,cacheWrite,total}, cost, usageByKind, costByModel, contextUsage?}` | Session statistics. **Accounting matches official pi** (`session-format.md`): all messages with usage (assistant + nested `toolResult` usage) + `usage` entries (`cache_warm`, etc., broken out in `usageByKind`) + `compaction`/`branch_summary` entry usage; `costByModel` splits by `provider/model` |
| `new_session` | `{parentSession?}` | `{ok:true, cancelled:false, kind, sessionFile}` | Real new session (executes directly, equals `/new`); `parentSession` is optional official lineage path |
| `switch_session` | `{sessionPath or sessionId}` | `{ok:true, cancelled:false, kind, sessionFile}` | **Real session switch** (= `/resume`): pass `path` from `list_sessions` as `sessionPath` |
| `fork` | `{entryId?}` | `{ok:true, cancelled:false, kind, sessionFile, text?}` | **Real fork**: branches a new session from the specified user message (default last); `text` = forked message text (official field) |
| `clone` | – | `{ok:true, cancelled:false, kind, sessionFile}` | **Real clone** (official command): copies active branch verbatim into a new session -> replaces room like `fork` |
| `get_fork_messages` | – | `{messages:[{entryId, text}]}` | Forkable user message points |
| `get_tree` | `{full?}` | `{tree:[{entry, children, label?, labelTimestamp?, onPath}], leafId, path}` | Session entry tree. Default `entry` is lightweight `{id, parentId, type, timestamp, role?, customType?, preview?}` (`preview` = first 120 chars); pass `full:true` for full entries (may be large). `path` = root->leaf active entry-id chain with `onPath` set on nodes |
| `get_last_assistant_text` | – | `{text:string}` | Plain text of the last assistant message (empty string if none) |
| `set_session_name` | `{name}` | `{ok:true}` | Rename active session |
| `get_commands` | – | `{commands:[{name, description, source, sourceInfo}]}` | Available commands (extension commands / prompt templates / skills; `sourceInfo` is official metadata) |

**B. Extension-owned commands (absent from pi RPC; backed by real extension APIs)**

| Command | args | `data` return | Notes |
|---|---|---|---|
| `get_settings` | – | `{settings:{...}}` | pi settings; **all sensitive keys (`apiKey`/`authorization`/`token`/`secret`/`password`/`credential`..., matched recursively) redacted to `***`** for safe display |
| `settings_set` | `{settings:{...}}` (accepts `patch` / flat) | `{ok:true, applied:{dottedKeys}, restartRequired:true, restartReason, reloadHint}` | **Settings write bridge (additive)**: accepts only 14 allowlisted keys (steering/followUp/compaction x3/hideThinkingBlock/defaultProjectTrust/installTelemetry/skillCommands/images x2/defaultThinkingLevel/defaultModel+defaultProvider); unknown/invalid/unpaired keys return `bad_args` untouched. Atomically writes global `~/.pi/agent/settings.json` (mode 0600, never project-local); never echoes paths, full settings, or secrets. **Running pi does not hot-reload**: `restartRequired:true`; `/reload` applies only a subset, restart guarantees all. See `DOC/76-settings-write-bridge.md` |
| `get_active_tools` | – | `{tools:string[]}` | Currently enabled tools |
| `set_active_tools` | `{tools:string[]}` | `{ok:true, tools}` | Replace enabled tool set |
| `get_context_usage` | – | Context usage object or `null` | Token occupancy, etc. |
| `regenerate` | `{fromIndex?}` | `{ok:true, resent, mode}` | **Resends the Nth (default last) user message for a fresh model answer**. Rejects immediately when busy |
| `list_sessions` | `{limit?, query?, namedOnly?}` | `{sessions:[{id, path, name, firstMessage, created, modified, size, messageCount, truncated, current}], total, matched, sessionDir, source}` | Local session list (`limit` default 30, cap 200). Uses **official** `SessionManager.list` (accurate `messageCount`/`firstMessage`, `source:"SessionManager.list"`), falling back to fs scan if unavailable. `query` matches `name`/`firstMessage`/`id`; `namedOnly` filters named; `truncated` always false (official list) |
| `navigate_tree` | `{targetId}` | `{ok:true, cancelled:false, kind, sessionFile}` | In-session branch jump (keeps same session, pushes new snapshot) |
| `get_all_tools` | – | `{tools:[{name, description, parameters, promptGuidelines[], exposure, sourceInfo}]}` | pi tool registry (`pi.getAllTools`, probe saw 10 locally). `parameters` is full JSON Schema; `exposure` = direct/callable/codemode, etc. |
| `get_provider_auth` | – | `{providers:[{id, registered, models, displayName?, configured?, authSource?, status?, usingOAuth?, usingSubscription?}]}` | Per-provider auth status (`modelRegistry.getProviderAuthStatus` authoritative; probe saw stepfun `{configured:true, source:"models_json_key"}`). **Status only, never secrets** (apiKey/headers methods forbidden) |
| `get_mcp_servers` | – | `{servers:[{keys, name?, transport?, exposure?, enabled?, connected?, status?, toolCount?, error?}]}` | MCP server list (`pi.getMcpServers`, returns array). **Allowlisted projection**: config may hold env/headers/command; `keys` lists actual field names (element details pending live MCP server test) |
| `get_system_prompt` | – | `{prompt, chars, truncated, supported, options?}` | Active system prompt (`ctx.getSystemPrompt`, available on event ctx). 32KB cap + `truncated`; `options` included only when `ctx.getSystemPromptOptions` exists (typically absent on event ctx) |
| `get_entry` | `{entryId}` | `{entry}` | Full single entry (`sm.getEntry`/`byId`) — gap-fill by id after 12MB snapshot truncation; errors if absent |
| `get_labels` | – | `{labels:[{targetId, label, at}]}` | Bookmarks (`sm.labelsById`/`labelTimestampsById`, both `Map`) |
| `get_children` | `{parentId?}` | `{children, leafId, parentId}` | Paginated session tree exploration (`sm.getChildren`). Omitting `parentId` = root level (exact semantics per pi) |
| `get_scoped_models` | – | `{scoped, models:[Model]}` | Model scope (`ctx.scopedModels`, set by `--models`/`/scoped-models`). `scoped:false` = unscoped (all available) |
| `get_flags` | `{names[]}` | `{flags:{name:value|null}}` | Reads extension-registered CLI flags (`pi.getFlag(name)`). Only flags registered via `registerFlag` have values; unregistered names (incl. built-in pi flags) return `null` |
| `export_session` | `{maxChars?}` | `{format:"text", chars, truncated, text}` | Exports plain text via official `serializeConversation(convertToLlm(messages))` (`[User]: ...\n\n[Assistant]: ...`). **Not written to disk**; default 100KB, hard cap 500KB |
| `get_routing` | – | `{selected, lastDispatched, current}` | Virtual model routing state derived from entries: `selected` = last `model_change`; `lastDispatched` = actual physical model on last assistant message; `current` = active selection |
| `delete_session` | `{sessionPath}` | `{ok:true, deleted}` | **Permanently deletes** a session file (path jail + forbid active session). UI must require double confirmation — no trash bin |
| `get_git_branch` | – | `{branch, repoRoot, detached}` | Git branch of cwd (same source as terminal footer). `branch:null` = not in repo; `detached:true` gives short SHA |
 | `get_projection` | – | `{supported, counts:{entries, messages}, entries:[{sourceEntry, messages[]}], messages:AgentMessage[], truncated?, kept?, leafId?}` | What the model actually sees (`buildSessionProjection`): compaction summary boundary, applied `context_edit`s, branch-relative. `supported:false` returns `error`. Tail-truncation matches snapshots (`truncated:true`) |

**C. Legacy aliases (equivalent to official names since v2.5)**

| Legacy name | = Official name |
|---|---|
| `get_models` | `get_available_models` |
| `get_thinking_levels` | `get_available_thinking_levels` |

**D. Unsupported in this mode (present in pi RPC, absent in in-process extension API; returns `{ok:false, error:"Unsupported in this mode: xxx (<reason>)"}` — display directly, do not retry)**

| Command | Reason |
|---|---|
| `cycle_model` / `cycle_thinking_level` | Cycling logic lives in `AgentSession` (RPC server forwards to it); extension surface lacks `cycleModel`/`cycleThinkingLevel`. **Frontend can cycle itself** with `get_available_models.available` + `set_model` and `get_available_thinking_levels` + `set_thinking_level` |
| `set_steering_mode` / `set_follow_up_mode` | Delivery modes are pi settings; extension exposes read-only `getSettings` only |
| `set_auto_compaction` / `set_auto_retry` | Switches are pi settings; no setter on extension surface |
| `abort_retry` | No API to abort retry on extension surface |
| `clear_queue` | No API to clear steer/followUp queues (contents readable via `queue_update`) |
| `export_html` | No HTML export API on extension surface (RPC-mode only) |

**E. Connection-window command (v3.1; same `command` channel, addressed by `deviceId`)**

| Command | args | `data` return | Notes |
|---|---|---|---|
| `harness_start` | `{cwd}` or `{sessionId}` (mutually exclusive; neither -> bad args) | `{ok:true, status:"started"}` or `{ok:true, status:"already_running", roomId}`. Failures in §3 | Remote enable/new inside window. `started` = spawned locally (session may not be online yet). `already_running` = online session already exists for `cwd`. Relay timeout 10s. Do not auto-retry. `cwd` must be inside device `projects` (`cwd_not_allowed`); `sessionId` must exist undeleted in manifest (`session_not_found`); spawn failure -> `spawn_failed` + reason. Details in §4.11.3 |

| (unknown command) | – | – | `{"ok":false,"error":"Unknown command: xxx (see readyUI/data-interface.md for available commands)"}` |

#### 4.11.3 Required Semantics

- **`set_*` genuinely mutates the session** and triggers the corresponding pi events (`thinking_level_changed` / `session_info_changed`, etc., §5) — UI learns from events without polling
- **`regenerate` consumes a model call**: show "Regenerating" until `agent_settled` / `get_state.isIdle`; guard against double-clicks
- **`bash` is off by default**: enable locally via `PI_REMOTE_ALLOW_BASH=1` and restart pi; when disabled, fails fast (`bash interface disabled...`) without running anything
  - **Output enters model context by default** (matches official RPC bash): written as custom message (`customType:"remote-bash"`) with "Ran `<cmd>`" + code block, **visible to next prompt**; `excludeFromContext:true` skips recording
  - Default 30s timeout (`args.timeout` override, hard cap 120s); timeout/abort sets `cancelled:true`
  - **No streaming output**: in-process `pi.exec` lacks incremental callbacks and returns once at completion (`bash_execution_update` is RPC-only); UI displays running state + final output
  - `abort_bash` cancels active remote bash -> `{ok:true, aborted:n}`
- **Session ops (`new_session` / `switch_session` / `fork` / `navigate_tree`): identical to terminal, immediate execution, no local confirmation**
  - Remote command switches session/branch immediately, matching `/new`, `/resume`, `/fork`. **No queuing, no shortcut, no `pending_host`**
  - Returns the real outcome directly: `{ok:true, kind:"new_session", sessionFile:"/path/xxx.jsonl"}` (`sessionFile` is the **new active** file; `navigate_tree` keeps the same file and switches branch)
  - Implementation calls `newSession()` / `setSessionFile()` / `createBranchedSession(leafId)` / `branch(targetId)` on `ctx.sessionManager`. Calling these from WebSocket callbacks (outside pi lifecycle hooks) does not deadlock ("command-only" in pi docs refers to lifecycle handlers); verified switching live
  - **How UI confirms switch**: session switch = new room. A new `online:true` room appears in `room_list` under the same `cwd` (`get_state.sessionFile` confirms target); old room emits `room_offline`
  - `navigate_tree` keeps the same room: emits a fresh **`snapshot`** for the new branch; rebuild normally
  - Failures return `{ok:false, error:"..."}` (e.g., path out of bounds, session not found); display error directly, old room remains intact
  - Local `/pi-remote` command remains for manual terminal use: `/pi-remote [new | switch <path> | fork [entryId] | goto <entryId>]`, calling the same function
- **Model-invoking commands**: `prompt` / `steer` / `follow_up` / `regenerate` (`follow_up`/`steer` really enqueue and trigger turns). Display sending/generating state until `agent_settled` / `get_state.isIdle`
- **`prompt` busy semantics match official**: errors if busy without `streamingBehavior` (never silently defaults to `steer`); when busy, UI send button should switch to `steer` or `follow_up`
- **`abort` = stop current turn**: `{ok:true}` means abort initiated and waited for idle (cap 10s). Wired to UI "Stop" button; any remaining steer/followUp items still run afterward (official semantics)
- **`clone` vs `fork`**: `fork` branches from a specific user message (truncating later history); `clone` copies the **entire active branch** into a new session unchanged. Both replace the room (old room `room_offline`)
- **Usage / cost / context (terminal footer data)**:
  - Live updates via `usage_state` (§4.7.1) after reply/compaction/settle — **no polling needed**
  - On-demand pulls: `get_session_stats` (same data + message counts) / `get_context_usage` (context only) — shared code path guarantees identical values
  - Cache (`cacheRead`/`cacheWrite`) lives inside `tokens`; `usageByKind` isolates non-message spend like `cache_warm`
  - `contextUsage` drives compaction thresholds: use it for "context nearly full" warnings (auto-compaction emits `compaction_*` + new snapshot near 100%)
- **`get_all_tools` / `get_provider_auth` / `get_mcp_servers`**: three local capability diagnostics powering tool management, auth onboarding, and MCP status panels. Unauthenticated providers omit models from `get_available_models.available`; guide users to run `/login` locally
- **Full terminal footer parity**: `cwd` / model / thinking level / tokens / cost / context% / cache read+write are all in `usage_state` + `get_state`; branch comes from `get_git_branch` (final gap). Cache-hit % can be computed directly from the last assistant message: `cacheRead/(input+cacheRead+cacheWrite)*100`
- **"What the model sees right now"**: use `get_projection` (post-compaction / post-`context_edit` context + entry<->message map); more accurate than raw `get_entries` for debugging responses
- **Command timeouts (frontend)**: follow `command_accepted.timeoutMs` instead of guessing (`compact`/`regenerate` 120s, `harness_start` 10s; table in §4.11.1). Room-level retries reuse the same `dedupeKey` for at-most-once execution. Device-level commands addressed by `deviceId` **never auto-retry** (§4.11.1)
- **`harness_start` (v3.1, remote enable/new inside window)**:
  - `args`: either `{cwd}` or `{sessionId}` (neither -> bad args).
  - Success: `{ok:true, status:"started"}` (spawned locally, session may not be online yet) or `{ok:true, status:"already_running", roomId}` (online session already exists for `cwd`).
  - Registered device without live window: `{ok:false, error:"Device offline (run pi-remote attach on the computer)", code:"device_offline"}`.
  - Relay waits only for "spawned" ack (**10s**, `harnessStartTimeoutMs`). Online arrival tracked via `room_list` with a **60s** frontend watch window (`sessionOnlineWatchMs`).
  - **Never auto-retry**. Idempotency relies on attach serialization plus `already_running` detection.
  - `cwd` must reside in device `projects` (`cwd_not_allowed`); `sessionId` must exist undeleted in manifest (`session_not_found`); local spawn failure -> `spawn_failed` with readable reason.
  - Matching online arrival: after `started`, `{sessionId}` waits for `room.id === sessionId`; `{cwd}` waits for the newest room matching `deviceId` + `cwd`.
- **Compaction thresholds readable**: `session_before_compact.preparation.settings` = effective `{enabled, reserveTokens, keepRecentTokens}` (same source as `/compact`); `get_state.autoCompactionEnabled` exposes only the master switch
- **`delete_session` is destructive**: path-jailed to `.jsonl` inside `sessionDir` + forbids active session; **permanent delete, no trash** — UI must require double confirmation
- **`set_model` accepts `available` models only**: pi returns `false` for unauthenticated providers (and excludes them from `/model`)
- **3 new events** (`model_select` / `session_tree` / `session_compact_failed`): read-only notification hooks filling pi's wire-event gaps; `model_select` payload is **probe-verified** (`{type, model:Model, previousModel:Model, source}`, `source="set"` on programmatic calls; E2E roundtrip verified with `step-3.7-flash`); `session_tree`/`session_compact_failed` match doc specs
- **All commands execute inside the local process** (`prompt`/`steer`/`follow_up`/`regenerate` invoke the model; others read/write session state only)
- Relation to message shortcut: `{type:"message"}` + ack (§2/§4.9) uses a separate `id` space from commands

#### 4.11.4 TypeScript (Copy-Paste Ready for readyUI)

```ts
export interface CommandRequest {
  type: "command";
  room?: string; // Required when deviceId is omitted; identical to v3
  deviceId?: string; // v3.1 device-level examples set deviceId without room; passing both is undefined in delta doc
  id?: string; // Recommended: "c" + counter + random suffix to correlate ack
  command: string;
  args?: Record<string, any>;
  dedupeKey?: string; // <=128 chars; keep identical on retry -> relay executes once
}
export interface CommandAccepted {
  type: "command_accepted";
  id?: string;
  room: string; // Present when routed by room in v3; doc 50 leaves device-level presence unspecified
  timeoutMs: number; // Authoritative relay timeout
  dedup?: true; // Coalesced onto in-flight same-key request
}
export interface CommandAck {
  type: "ack";
  id?: string;
  ok: boolean;
  room?: string;
  data?: any; // ok=true: command return value (see table in 4.11.2)
  error?: string; // ok=false: readable reason
  code?: string; // Seen in doc 50's device_offline example; not present on every failure
  dedup?: true; // Replayed from dedupe table
}
/** Timeout / offline / mid-run disconnect all surface as ok=false + error; retry rules in 4.11.1, ref impl in ui/src/relay/commands.ts */

/** Union of command names (1:1 with table in 4.11.2) */
export type RemoteCommand =
  // -- Official pi RPC commands (docs/rpc-commands.md; backed by in-process APIs) --
  | "prompt" | "steer" | "follow_up" | "abort"
  | "get_state" | "get_messages" | "get_entries"
  | "get_available_models" | "set_model"
  | "get_available_thinking_levels" | "set_thinking_level"
  | "compact" | "bash" | "abort_bash" | "get_session_stats"
  | "new_session" | "switch_session" | "fork" | "clone"
  | "get_fork_messages" | "get_tree" | "get_last_assistant_text"
  | "set_session_name" | "get_commands"
  // -- Extension-owned commands (absent in pi RPC; backed by real extension APIs) --
  | "get_settings" | "get_active_tools" | "set_active_tools" | "get_context_usage"
  | "get_all_tools" | "get_provider_auth" | "get_mcp_servers" | "get_system_prompt"
  | "get_entry" | "get_labels" | "get_children" | "get_scoped_models" | "get_flags"
  | "export_session" | "get_routing" | "delete_session"
  | "harness_start" // v3.1 connection window; address by deviceId, never auto-retry
  | "regenerate" | "list_sessions" | "navigate_tree"
  // -- Legacy aliases (equivalent to official names since v2.5) --
  | "get_models" | "get_thinking_levels"
  // -- Present in pi RPC but unsupported here (errors explicitly; do not retry) --
  | "cycle_model" | "cycle_thinking_level" | "set_steering_mode" | "set_follow_up_mode"
  | "set_auto_compaction" | "set_auto_retry" | "abort_retry"
  | "clear_queue" | "export_html";
export function sendCommand(ws: WebSocket, room: string, command: string, args?: Record<string, any>, id?: string, deviceId?: string) {
  const reqId = id ?? "c" + Math.random().toString(36).slice(2, 8);
  const req: CommandRequest = { type: "command", id: reqId, command, args: args ?? {}, dedupeKey: reqId };
  // With deviceId: device-level, omit room, do not auto-retry. Without: set room only (same as v3).
  if (deviceId) req.deviceId = deviceId;
  else req.room = room;
  ws.send(JSON.stringify(req));
  return req.id!;
}
```

#### 4.11.5 Frontend Integration Checklist (Typical Flows)

**A. Switch model** (no local confirmation, synchronous return)

1. `get_models` -> render picker (`provider` + `modelId`)
2. `set_model {provider, modelId}` -> `{ok:true, model}`; subsequent turns use the new model. Confirm via `get_state` or `session_info_changed`

**B. Remote resume (= `/resume`)**

1. `list_sessions` -> render session picker (`name` / `firstMessage` / `modified`; `current` marks active, counts approximate when `truncated`)
2. `switch_session {sessionPath}` (also accepts `sessionId`) -> `{ok:true, cancelled:false, kind, sessionFile}` (**immediate, no confirmation step**)
3. Wait for `room_list`: new room under same `cwd` comes online -> auto-`subscribe` -> receive full `snapshot`; old room emits `room_offline`

**C. Fork new branch**

1. `get_fork_messages` -> pick a user message (`entryId`)
2. `fork {entryId}` (omit = last) -> same room replacement flow as B (immediate)

**D. Regenerate last answer**

1. `regenerate` (optional `fromIndex`) -> runs the model for real (**consumes tokens**); enter generating state
2. Finish on `agent_settled` (or `get_state.isIdle === true`)
3. Packet-loss retries must reuse the same `dedupeKey` (relay executes once); **never auto-retry with a new key** or the model runs twice. On timeout / "outcome unknown", ask user before retrying manually

**E. Enable or create on a target device (`harness_start`)**

1. Window offline: disable action; manifest still readable via `get_sessions` (§4.2.1). Enable only when window is connected.
2. New: `harness_start {cwd}` (`cwd` must be in `projects`). Existing: `harness_start {sessionId}`.
3. Wait up to 10s for ack. After `started`, watch `room_list` up to 60s: `{sessionId}` waits for `room.id === sessionId`; `{cwd}` waits for newest room with `deviceId` + `cwd`. On `already_running`, jump straight to returned `roomId`.
4. **Never auto-retry**. Render failure acks per `code` / text in §3.

---

#### 4.11.6 Session Rotation & `epoch` (Relay Storage Reset)

In `room_register`'s `room` object, the extension includes `epoch` (branch generation) and `instance` (random extension instance id).
Since v3.1, `room` may also carry `accountId`, `deviceId`, `deviceName`, `platform` (defaults & unregistered device in §4.12.3). `epoch` / `instance` rotation rules are unchanged.

- **Branch switch** (remote `navigate_tree`, local `/tree`): room id unchanged; extension increments `epoch` and re-registers. On **epoch change from the same `instance`**, relay runs `store.reset(room)` (new `rev`, `seq` reset to 0), extension pushes full snapshot to re-seed, and viewers receive a full snapshot with the new `rev`.
- **Session switch** (`new_session` / `switch_session` / `fork` / `clone`): new room id with independent storage; old room emits `room_offline`.
- **Compaction** (`compact`, threshold/overflow auto-compaction): pi appends a compaction entry without rotating generation. Extension appends `compactionSummary`; viewers receive a delta snapshot (`delta:true`).
- **pi restart / extension reload**: `instance` changes and `epoch` restarts at 1 (not a branch switch). Relay keeps storage intact; extension checks head/tail hashes from `room_registered` and appends tail only (sending full snapshot only on mismatch).

This preserves "mirror == active branch": messages from abandoned branches never remain to form a union.
**UI impact**: rebuild completely on any full snapshot whose `rev` changed; discard cached `since` (different `rev` always returns full).


### 4.12 Devices, Connection Windows & Session Manifests (v3.1)

This section covers the new local-channel frames, manifest persistence, snapshot resending, both state machines, and version compatibility combinations. Viewer-facing `room_list` / `session_list` are in §4.2 / §4.2.1; device-level `command` and `harness_start` are in §4.11; error codes in §3; defaults in §11.

#### 4.12.0 Common Rules

1. **Additive**: new fields/frames only. Legacy extensions omitting new fields map rooms to "unregistered device"; legacy UIs ignore unknown fields.
2. **`room.id === sessionId`** always holds. Start-result correlation, deduplication, and index rows all key on it.
3. All local->relay frames use port 7001 (`role=local` + `localToken`). All viewer frames use port 7002 (`role=viewer` + `viewerToken`). Account is fixed to `admin` in this release.
4. Timestamps use Unix epoch ms. `updatedAt` is generated **locally** and compared monotonically by the relay.
5. Per-frame caps remain viewer ≤256KiB and local ≤16MiB (§3, §11). Manifest counts truncate at `maxManifestBatch` / `maxSessionsListed` (both default 200, §11).

#### 4.12.1 `device_register` (Connection Command, Window Start)

local -> relay.

```jsonc
{ "type": "device_register", "accountId": "admin",
  "device": { "id": "<deviceId>", "name": "Windows", "platform": "windows",
              "projects": ["D:\\pi-myself", "D:\\work\\app"],
              "windowExpiresAt": 1791437613000 } }
```

| Field | Rule |
|---|---|
| `accountId` | Fixed to `admin` in this release |
| `device.id` | `PI_REMOTE_DEVICE_ID` from local `.env` (UUID; changes only on reinstall) |
| `name` / `platform` | Display name (≤64 chars, truncated by relay) / `windows` · `macos` · `linux` (relay normalizes `win32`/`darwin` to the first two; path case sensitivity follows platform: insensitive on windows/macos, sensitive on linux) |
| `projects` | Directory allowlist for creating/starting sessions. Array of strings on the wire; sourced from `;`-separated directories in `.env` |
| `windowExpiresAt` | Expiry computed from local `--max-hours` (default `windowMaxHours`). **Informational only** — relay does not kick based on it (true offline is socket close) |

**Replacement rule**: a new `device_register` with the same `deviceId` replaces only the previous window connection (closes old ws, broadcasts `room_offline` without touching its rooms). It must never displace that device's pi extension connection.

**Roster persistence**: each register upserts one line into `data/accounts/<accountId>/devices.jsonl`. Disconnecting flips only in-memory `online=false` and **never deletes the file row**. `room_list.devices[].online` reflects that in-memory flag.

`devices.jsonl` row:

```jsonc
{ "kind": "device", "id": "<deviceId>", "name": "Windows", "platform": "windows",
  "projects": ["D:\\pi-myself"], "lastAttachAt": 1791437613000, "updatedAt": 1791437613000 }
```

`accounts/index.jsonl`: `{ "kind": "account", "id": "admin", "firstSeenAt": 1, "lastSeenAt": 2 }`.

#### 4.12.2 `device_detach` (Reserved, Unimplemented)

local -> relay. Intended to explicitly close a connection window.

**Not implemented in this release**: not sent, not handled, no payload, no success response, and no state transition. Only the frame name and direction are reserved to prevent future collisions. Window end continues to be detected by socket close (in-memory `online=false`, roster row retained; §4.12.1).

#### 4.12.3 Additional Fields on `room_register` (In-Window)

Existing `epoch` / `instance` and §4.11.6 rotation rules are unchanged. Additions:

```jsonc
{ "type": "room_register", "room": {
  "id": "<sessionId>", "label": "<session name>", "cwd": "<project dir>",
  "accountId": "admin", "deviceId": "<deviceId>",
  "deviceName": "Windows", "platform": "windows" } }
```

- Missing / legacy extension: missing `accountId` / `deviceId` -> server fills the unregistered-device placeholder (`unregistered-device`, synthetic display entry; note: current relay emits `"Unregistered device"`) without error.
- Missing `accountId` defaults to `admin` (fixed in this release); only missing `deviceId` triggers the unregistered fallback.
- Unregistered rooms appear in `room_list.devices` as `{id:"unregistered-device", online:false}` (synthetic entry matching §4.2; current relay emits `"Unregistered device"`).

#### 4.12.4 `session_manifest` (extension -> relay, In-Window Only)

```jsonc
{ "type": "session_manifest", "accountId": "admin", "deviceId": "<deviceId>",
  "full": true, "updatedAt": 1791437613000,
  "sessions": [ { "id": "<sessionId>", "path": "C:/.../<sessionId>.jsonl",
                  "name": "Refactor relay store", "cwd": "D:\\pi-myself",
                  "firstMessage": "Let's refactor...", "messageCount": 128,
                  "sizeBytes": 86016, "createdAt": 1, "updatedAt": 2,
                  "active": true } ],
  "removed": ["<deleted sessionId>"] }
```

| Rule | Description |
|---|---|
| `full` | `true` = **authoritative full set** for the device (relay reconciles: upserts listed items, clears `active` on absent items, writes tombstones for `removed`); `false` = incremental |
| Incremental | Changed rows only (active switch / rename / throttled turn end / deletion tombstone). Turn-end pushes throttle at `manifestThrottleMs` (default 60000, §11) |
| `active` | `true` for the locally active session, `false` otherwise (full snapshots clear old active flags) |
| Monotonic `updatedAt` | Each entry carries local clock; relay drops **older** upserts (prevents stale reconnect frames from overwriting newer state). Logged only (`manifest_stale`, never user-facing) |
| Truncation | The original extension reports the newest 200 sessions and keeps the active entry. With `session.batch` the bridge can send more upserts. Only a complete verified attach scan may infer removals. See the [personal data API](../DOC/personal-data-api.md). |
| Deletion | IDs in `removed[]` write tombstone rows (`deleted:true`) rather than physically deleting lines |

**Persistence**: `data/accounts/<accountId>/sessions/<deviceId>.jsonl`, one upsert per line (later rows overwrite earlier rows), tombstones retained.

Persisted row:

```jsonc
{ "kind": "session", "id": "<sessionId>", "path": "...", "name": "...", "cwd": "...",
  "firstMessage": "...", "messageCount": 128, "sizeBytes": 86016,
  "createdAt": 1, "updatedAt": 2, "active": false, "deleted": false }
```

Viewers read via `get_sessions` / `session_list` (§4.2.1), never directly from this file.

#### 4.12.5 `resend_snapshot` (relay -> local)

- Trigger: viewer subscribes to an `online=true` room while relay RAM cache (`room.snap`) is empty or TTL-expired.
- Behavior: relay sends `{type:"resend_snapshot"}` to that room's local socket; extension replies with a standard `snapshot` (broadcast to room viewers). Delta doc specifies only `type`.
- Fallback: after 3s unanswered (`resendSnapshotWaitMs`), relay replies with an empty-`messages` `snapshot` carrying `snapshotPending:true`. UI displays "Fetching session from computer..." and replaces it when the subsequent `snapshot` arrives. All other snapshot semantics (`rev` / `seq` / `delta` / safety valve) are unchanged.
- `PI_REMOTE_PERSIST_TRANSCRIPTS` defaults off in this release: disk assembly is no longer the default, replaced by this frame. UI notes in §4.5.

#### 4.12.6 State Machines

**Device (3 states)**

```
Disconnected --attach--> Connected (window) --exit/expiry/drop--> Disconnected
   |                          |
   |                          +-- active session online (room.online) -> mirror/send/command enabled
   +-- retained in roster (index): last manifest readable, all actions disabled
```

**Session (3 states, in-window)**

```
Manifest-only --harness_start{sessionId}--> Active (room.id===sessionId) --pi exit--> Manifest-only
   |                                              |
   +-- disconnected device: stays manifest-only   +-- subscribe/mirror/send/command (unchanged)
New: harness_start{cwd} --> new sessionId room online (deviceId+cwd correlation)
```

Busy/idle, queue, and offline signals inside a subscribed room remain governed by §10, not these two state machines.

#### 4.12.7 Compatibility Matrix

| Combination | Behavior |
|---|---|
| Old extension + new relay | Room grouped under unregistered device; no manifest; `harness_start` unavailable (no window) |
| New extension + old relay | New frames rejected with `unknown_type` (extension logs and degrades to legacy behavior); **long-term coexistence unsupported** |
| Old UI + new relay | Reads `rooms` only; device panel hidden (everything else works) |
| New UI + old relay | Device/manifest requests get `unknown_type` / timeout -> UI degrades to room list only |

## 5. Complete Session Event Stream (`room_event.event`: 24 canonical pi wire events + 14 extension hooks + 2 extension-level events)

> Matches the official pi JSON/RPC event stream (verified individually against shipped code): **nothing missing, order preserved**. Payloads are projected per §0 v3 item 5 (fields unused by UI that grow with session length become count summaries; `provider_stream_event` off by default).
> Unless noted, all events are notifications. Common fields are not repeated per section.
> **Wire slimming convention**: `message_update` carries only `{type, usage, assistantMessageEvent}` on the wire — both the SDK's cumulative `message` snapshot and `assistantMessageEvent.partial` are stripped when forwarding (matching the official JSON stream so size stays linear). Any implementation delivering a `message` field inside `message_update` is buggy. Consecutive same-kind deltas are merged into one frame (`delta` is concatenated); UI simply appends as usual.

### 5.0 Summary Table

| Event | Fields | UI usage |
|---|---|---|
| `before_agent_start` | Prompt and `systemPromptOptions` (read-only passthrough) | A run is about to begin; UI may ignore (authoritative start is `agent_start`) |
| `agent_start` | — | Run starts -> show busy indicator |
| `agent_end` | `messageCount: number` (original `messages` replaced by count), `willRetry: boolean` | Underlying run ended; keep busy spinner while `willRetry=true` |
| `agent_before_settle` | — (extension use) | May ignore |
| `agent_settled` | — | **pi will take no more automatic actions** -> authoritative signal to hide busy indicator |
| `turn_start` | — | An assistant turn starts |
| `turn_end` | `message: AssistantMessage`, `toolResults: ToolResultMessage[]` (`context`, if present, replaced by count summary) | One turn (reply + tool calls) finished |
| `message_start` | `message: AgentMessage` | Message starts (assistant has `stopReason:"pending"`) |
| `message_update` | `usage: Usage`, `assistantMessageEvent: AssistantMessageEvent` | **Streaming delta** driving typewriter effect |
| `message_end` | `message: AgentMessage` | **Authoritative final message**; replace live message wholesale |
| `tool_execution_start` | `toolCallId`, `toolName`, `args` | Tool card: running |
| `tool_execution_update` | `toolCallId`, `toolName`, `args`, `partialResult` | Intermediate tool output (e.g., bash chunks). `partialResult` is **cumulative**, trimmed to tail 32K chars (`truncatedHead:true` when trimmed), throttled to latest frame per 120ms per tool |
| `tool_execution_end` | `toolCallId`, `toolName`, `result`, `isError` | Tool card: finished / errored |
| `compaction_start` | `reason: "manual"\|"threshold"\|"overflow"` | "Compacting context..." notice |
| `compaction_end` | `reason`, `result?`, `aborted`, `willRetry?`, `errorMessage?` | Compaction succeeded / failed notice |
| `session_before_compact` | `{reason, willRetry, customInstructions?, preparation:{firstKeptEntryId, isSplitTurn, tokensBefore, settings:{enabled, reserveTokens, keepRecentTokens}, fileOps:{readFiles, modifiedFiles}}, messagesToSummarize(n), branchEntries(n)}` (`signal`/`messagesToSummarize`/`branchEntries` raw data trimmed to counts) | **Pre-compaction**: "Compacting..." preview + **effective compaction thresholds**; emitted for both auto (`threshold`/`overflow`) and manual |
| `auto_retry_start` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` | "Network blip, retrying in Ns (attempt/max)" |
| `auto_retry_end` | `success`, `attempt`, `finalError?` | Retry succeeded / finally failed |
| `summarization_retry_scheduled` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` | Compaction summary retry queued |
| `summarization_retry_attempt_start` | `source: "compaction"\|"branchSummary"`, `reason?` | Summary retry started |
| `summarization_retry_finished` | — | Summary retry finished |
| `queue_update` | `steering: AgentMessage[]`, `followUp: AgentMessage[]` | **Pending queue** rendering (`steer` = after current turn, `followUp` = when idle) |
| `session_info_changed` | `name: string\|undefined` | Session renamed; `undefined` = cleared |
| `thinking_level_changed` | `level: string` | Thinking depth changed (locally) |
| `entry_appended` | `entry: SessionEntry` | Persistent entry appended by extension (normally not rendered; see §9.3) |
| `bash_execution_update` | `id?`, `delta: string` | Triggered only for RPC direct bash; rarely seen here; if seen, bash output chunk |
| `extension_error` | `extensionPath`, `event`, `error` | Extension internal error (diagnostics) |
| `provider_stream_event` | `provider`, `api`, `model`, `data` | Raw provider stream event. **Not forwarded by default** (only with local `PI_REMOTE_FORWARD_RAW=1`; high frequency, UI ignores) |
| `tool_call` | `toolName`, `input`, etc. | Tool call hook, **read-only passthrough**; authoritative lifecycle is `tool_execution_start/update/end` |
| `tool_result` | `toolCallId`, `toolName`, `isError` (result body dropped, duplicated in following toolResult message) | **Read-only passthrough**; UI may ignore (use `tool_execution_end` / toolResult `message_end`) |
| `context` | `messageCount` (original messages replaced by count) | Context transform hook, **read-only passthrough** (extension returns `undefined`, zero local impact) |
| `context_with_system` | `messageCount` | Same as above (request-level transform including system message) |
| `cache_warming_decision` | `{warmCost, missCost, continuationProbability, action}` ([source]) | Prompt-cache warming cost-model decision; **read-only passthrough** |
| `mcp_servers_change` | `{servers}` ([source]: updated MCP server set) | MCP server connection set changed; UI may ignore or refresh panel via `get_mcp_servers` |
| `model_select` | `{type:"model_select", model:Model, previousModel:Model, source:string}` (**[probe-verified]**: full `Model` objects; `source:"set"` on programmatic `setModel`, `/model` / Ctrl+P cycle / `restore` locally) | Model-switch notice (fills pi's missing wire event since v2.8); update model badge immediately without waiting for next assistant message |
| `session_tree` | `{newLeafId, oldLeafId, summaryEntry?, fromExtension?}` ([source]) | Local `/tree` branch jump; expect a new `snapshot` for the same room |
| `session_compact_failed` | `{reason, errorMessage?, aborted, willRetry, fromExtension}` ([source]) | Compaction failed (complements failure branch of `compaction_end`) |
| `remote_message` | `text: string`, `at: number` | **Extension-level event** (non-native): echo after successful remote injection; render as user bubble (see §5.3) |
| `remote_message_failed` | `text: string`, `error: string`, `at: number` | **Extension-level event**: emitted on remote injection **failure** (host unready / stale ref / steer failed too). Mark matching bubble failed & retryable (see §5.3) |
| `user_bash` | — (input-side hook) | **Read-only** in stream: extension never intercepts user input (returns `undefined` to pass straight to local execution). UI may ignore |

### 5.1 Complete `assistantMessageEvent` Set (nested in `message_update`, 12 variants)

The **single source of truth** for streaming reconstruction. `contentIndex` identifies which content block (0-based) within the current assistant message receives the delta.

| `type` | Delta fields | Authoritative fields | UI action |
|---|---|---|---|
| `start` | — | — | Provider stream started (may ignore) |
| `text_start` | `contentIndex` | — | Create a text block bubble |
| `text_delta` | `contentIndex`, `delta` | — | Append to matching text block (typewriter) |
| `text_end` | `contentIndex` | `content: string` | Replace block with authoritative text |
| `thinking_start` | `contentIndex` | — | Create collapsible "Thinking" block |
| `thinking_delta` | `contentIndex`, `delta` | — | Append thinking text |
| `thinking_end` | `contentIndex` | `content: string` | Replace with authoritative content |
| `toolcall_start` | `contentIndex`, `id`, `toolName` | — | Insert tool card (running) |
| `toolcall_delta` | `contentIndex`, `delta` | — | Append argument JSON text |
| `toolcall_end` | `contentIndex` | `toolCall: ToolCall` | Finalize card arguments |
| `done` | `reason` | `message` | Provider stream ended normally |
| `error` | `reason`, `error` | — | Stream error (notify UI) |

> `partial` snapshot fields are **stripped** during forwarding to save bandwidth; UI accumulates text per `contentIndex`.
> `message_update.usage` holds latest cumulative usage and may be 0 (when providers omit mid-stream updates); `message_end.message.usage` is authoritative.

### 5.2 Key Event Payload Details

```jsonc
// agent_end (messages replaced by count)
{"type":"agent_end","messageCount":6,"willRetry":false}

// turn_end -- message is AssistantMessage; toolResults are tool outputs from this turn
{"type":"turn_end","message":{...AssistantMessage...},"toolResults":[...ToolResultMessage...]}

// message_start -- initial shape of assistant message
{"type":"message_start","message":{"role":"assistant","content":[],"api":"...","provider":"stepfun","model":"step-5-preview","usage":{...},"stopReason":"pending","timestamp":1791368801000}}

// message_end -- authoritative final version (stopReason becomes stop/toolUse/length/error/aborted...)
{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"OK"}],"stopReason":"stop","usage":{...}}}

// tool_execution_start / update / end
{"type":"tool_execution_start","toolCallId":"call_abc","toolName":"bash","args":{"command":"ls -la"}}
{"type":"tool_execution_update","toolCallId":"call_abc","toolName":"bash","args":{...},"partialResult":{"content":[{"type":"text","text":"partial output"}]}}
{"type":"tool_execution_end","toolCallId":"call_abc","toolName":"bash","result":{"content":[{"type":"text","text":"complete output"}],"details":{}},"isError":false}

// compaction_start / compaction_end
{"type":"compaction_start","reason":"threshold"}
{"type":"compaction_end","reason":"threshold","result":{"summary":"...","firstKeptEntryId":"abc","tokensBefore":150000,"estimatedTokensAfter":32000,"usage":{...},"details":{}},"aborted":false,"willRetry":false}
{"type":"compaction_end","reason":"threshold","aborted":false,"errorMessage":"summarization failed"}   // failure shape: no result

// retry
{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"529 overloaded"}
{"type":"auto_retry_end","success":true,"attempt":2}
{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"provider unavailable"}
{"type":"summarization_retry_scheduled","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"terminated"}
{"type":"summarization_retry_attempt_start","source":"compaction","reason":"threshold"}   // source may also be "branchSummary" (omits reason)
{"type":"summarization_retry_finished"}

// queue_update -- both arrays represent full current queues (AgentMessage items, usually user)
{"type":"queue_update","steering":[...],"followUp":[...]}

// session
{"type":"session_info_changed","name":"Fix login bug"}     // absent/undefined name = clear name
{"type":"thinking_level_changed","level":"high"}
{"type":"entry_appended","entry":{ ...SessionEntry, see §9.3... }}
{"type":"extension_error","extensionPath":"/path/ext.ts","event":"tool_call","error":"boom"}
{"type":"bash_execution_update","id":"req-1","delta":"total 48\n"}
```

---

### 5.3 Remote Message Echo Contract (Important, UI Must-Read)

Observed behavior (verified in RPC/interactive modes):
- After injecting a remote message via `sendUserMessage(text, deliverAs)`, two outcomes occur:
  - **Idle injection**: pi emits normal `message_start/message_end` (`role=user`) -> **duplicates** `remote_message`
  - **Busy steer folded into current turn**: pi emits **no** user message event and does not trigger `queue_update`
- Therefore, the extension emits `remote_message` after every successful injection — the sole mechanism guaranteeing all viewers see who sent what.

UI rules:
1. On `remote_message` -> render a user bubble immediately (optional "Remote" badge) without waiting for the model
2. Deduplicate: if a subsequent `message_end` (`role=user`) matches the last `remote_message` bubble text, **remove that remote bubble** and keep the authoritative message
3. Messages typed locally emit normal `message_start/message_end` (`user`), never conflicting with `remote_message`
4. **Failure reporting**: on `remote_message_failed` -> mark the matching remote bubble "Failed to send" (dimmed + retry button); `error` holds a readable reason
5. Sender local state: show optimistic echo only after `ack.ok=true`; on `ack.ok=false` (local offline) show failure. Remember `ack.ok=true` means only "reached extension" — **injection outcome is decided by `remote_message` / `remote_message_failed`**

```jsonc
{"type":"room_event","room":"R","event":{"type":"remote_message","text":"Help me check this bug","at":1791369000000}}
```

---
## 6. Complete Message Types (`AgentMessage`, 8 Roles)

Both `snapshot.messages[]` and `message_start/message_end.message` use these types.
Timestamps are **Unix milliseconds** (distinct from ISO strings on session entries).

### 6.1 `user`
```jsonc
{"role":"user","content":"Hello" | [TextContent|ImageContent],"timestamp":1733234401000}
```

### 6.2 `assistant`
```jsonc
{
  "role":"assistant",
  "content":[TextContent | ThinkingContent | ToolCall],
  "api":"openai-completions",            // provider API format
  "provider":"stepfun",
  "model":"step-5-preview",
  "responseModel":"step-5-preview",      // actual responding model when differing from requested
  "responseId":"...",                    // provider-side ID
  "providerThinkingLevel":"high",
  "usage":Usage,
  "stopReason":"pending|stop|length|toolUse|error|aborted|deferred",
  "errorMessage":"...",                  // when stopReason=error
  "endTurn":true,
  "timestamp":1733234402000
}
```
During streaming, `stopReason="pending"`; final state arrives in `message_end`. **`aborted` = interrupted** (render "Stopped" / "Aborted").

### 6.3 `toolResult`
```jsonc
{"role":"toolResult","toolCallId":"call_abc","toolName":"bash","content":[TextContent|ImageContent],"details":{...tool-specific...},"usage":Usage?,"isError":false,"timestamp":...}
```
`details` varies by tool (e.g., bash exit code, edit diff, read line numbers). For generic rendering use `content`; for tool-specific cards (diff, etc.), branch on `toolName` and parse `details`.
> **`details` contract (v2.9: finalized from source + verified against samples)**:
> - `details` **must still be treated as optional**: undefined in 68 of 69 sampled cases; shapes are now documented from shipped pi built-in tool `execute` return values
> - **bash** (33 samples): `{truncation?:TruncationInfo, fullOutputPath?:string}`; undefined when untruncated. `TruncationInfo` = `{content?, truncated, truncatedBy?:"lines"|"bytes", totalLines?, totalBytes?, outputLines?, outputBytes?, lastLinePartial?, firstLineExceedsLimit?, maxLines?, maxBytes?}` (all optional except `truncated`). **`structuredContent`** (on the corresponding `tool_execution_end` object) is always present: `{output, truncated, full_output_path?, exit_code, wall_time_seconds}` — use it for exit code and duration
> - **powershell**: identical factory/shape to bash (0 samples, [source])
> - **edit**: `{diff:string, patch:string, firstChangedLine:number}` **always present** (`generateDiffString`/`generateUnifiedPatch` output) — render diff cards directly
> - **grep**: `{matchLimitReached?:number, truncation?:TruncationInfo, linesTruncated?:true}`; undefined on zero hits / no truncation
> - **find**: `{resultLimitReached?:number, truncation?:TruncationInfo}`; undefined on zero matches
> - **ls**: `{entryLimitReached?:number, truncation?:TruncationInfo}`; undefined on empty directory
> - **read**: `{truncation?:TruncationInfo}` (present only when truncated; defaults `maxLines` 2000 / `maxBytes` 51200)
> - **write**: **always undefined** (`execute` explicitly returns `details: void 0`)
> - **codemode**: `{calls:[{id, name, args, status, durationMs, error?}], fullOutputPath?, usage?}`
> - **tool_search**: `{loaded:string[]}` (activated tool names)
> - **MCP tools** (incl. `list`/`read_mcp_resource`): `{server, tool, fullOutputPath?}`
> - **`toolResult.usage`**: own + nested call total; `nestedCalls={calls:[...], complete:boolean}` (`args` > 8KiB omitted, ≤256 items)
> - `isError` is orthogonal to `details`: error text lives in `content[].text` (bash ends with "Command exited with code N"); **`tool_execution_end.isError`/`result` share the same source as `toolResult` — trust one, do not duplicate**

### 6.4 `system`
```jsonc
{"role":"system","content":"","sections":{"preamble":"You are...","tools":"<tools>...","cwd":"...","skills":"..."},"toolsAdded":[{"name":"read","description":"...","parameters":{...}}],"toolsRemoved":[{"name":"write"}],"replace":true,"timestamp":...}
```
**Declaration stream** for system prompt and tool list: replaying `system` messages in order yields the active prompt and tools (`sections` adds/removes by key, `null` deletes; `replace:true` resets baseline). **UI hides it, but do not discard as junk** — it explains why the model acted a certain way.

### 6.5 `bashExecution` (Direct Local Shell, Not a Model Tool)
```jsonc
{"role":"bashExecution","command":"ls -la","output":"...","exitCode":0,"cancelled":false,"truncated":false,"fullOutputPath":"...","excludeFromContext":false,"timestamp":...}
```

### 6.6 `custom` (Extension-Injected Context Message)
```jsonc
{"role":"custom","customType":"my-ext","content":"...","display":true,"details":{...},"timestamp":...}
```
Hidden in local TUI when `display=false`; UI should hide it too.

### 6.7 `branchSummary` / 6.8 `compactionSummary` (Branch / Compaction Summaries)
```jsonc
{"role":"branchSummary","summary":"Branch explored approach A...","fromId":"f6g7h8i9","timestamp":...}
{"role":"compactionSummary","summary":"User discussed X, Y, Z...","tokensBefore":50000,"timestamp":...}
```
Context-folding outputs. Render as a "Collapsed earlier conversation (summary)" divider card, **not regular chat**.

---

## 7. Content Blocks & Usage

```jsonc
TextContent    {"type":"text","text":"...","textSignature?":"opaque"}
ThinkingContent{"type":"thinking","thinking":"...","thinkingSignature?":"opaque","redacted?":false}
ToolCall       {"type":"toolCall","id":"call_abc","name":"bash","arguments":{"command":"ls"},"namespace?":"..."}
ImageContent   {"type":"image","data":"<base64>","mimeType":"image/png"}
               {"type":"image","data":"","mimeType":"image/png","omitted":true,"omittedBytes":230760}   // oversized image placeholder
```
- `textSignature` / `thinkingSignature` are opaque provider data: **pass through verbatim, never parse or display**
- `redacted:true` thinking blocks may have no visible text; retain signature only
- `ImageContent.data` ≤ 128KB (base64 char count) transfers inline; larger images become placeholders (`data:""`, `omitted:true`, `omittedBytes` = original byte size) on both extension and relay. Render "Image too large to transfer (xx KB); view on computer". Consistent across snapshots, events, and command results

```jsonc
Usage {"input":100,"output":512,"cacheRead":0,"cacheWrite":0,"cacheWrite1h?":0,"reasoning?":0,"totalTokens":612,
       "cost":{"input":0.001,"output":0.01,"cacheRead":0,"cacheWrite":0,"total":0.011}}
```
`reasoning` is already included inside `output` — **do not double-count**. Suggested placement: assistant message footer or turn end.

---

## 8. Streaming Reconstruction Algorithm (UI Must-Read)

For each `room_event`, track the "current live assistant message":

```
message_start(msg)          -> when msg.role==="assistant", create live bubble (stopReason=pending)
message_update(evt)         -> dispatch on evt.assistantMessageEvent:
    text_delta[t]           -> blocks[contentIndex=t].text += delta
    thinking_delta[t]       -> blocks[t].thinking  += delta
    toolcall_start(t,id,nm) -> blocks[t] = tool card (running), index id -> card
    toolcall_delta(t)       -> append argument text to last tool card
    toolcall_end(t,tc)      -> finalize card with tc.arguments / tc.name
    text_end/thinking_end   -> overwrite block with authoritative content
message_end(msg)            -> replace live bubble wholesale with msg (authoritative)
agent_settled               -> clear live (discard incomplete bubble lacking message_end)
tool_execution_start/end(id)-> locate card by toolCallId: running -> done/error (isError)
                               if missing (e.g., non-model direct bash) -> render standalone card
```

Key points:
1. **`message_end` is authoritative**: always replace accumulated output wholesale; never merge
2. `contentIndex` is 0-based **within one assistant message** and resets per message
3. Dual-channel tool cards: correlate `toolcall_*` (inside assistant content blocks) and `tool_execution_*` (lifecycle events) by `toolCallId` / `data-tool-id`
4. User messages also arrive over events (both remote injections and local input emit `message_start/message_end`): **avoid optimistic-echo duplication** — tag local echoes and remove them upon matching authoritative `message_end`
5. `turn_end.toolResults` duplicates `toolResult` messages already in the message stream; render one source, never both
6. Merged `text_delta` / `thinking_delta` / `toolcall_delta` contain concatenated chunks — append as usual; skipped frames under backpressure are healed by `message_end`
7. Run sequence checks first on sequenced events (§0 v3 item 2): drop duplicates, resubscribe with `since` on gaps instead of applying blindly
8. Long sessions: full snapshots deliver all messages; UI may mount only the tail window (reference impl: 300 at a time with "Load earlier"), keeping snapshot reducer O(n)

---

## 9. Snapshots & Session Entries

### 9.1 Composition of `snapshot.messages[]`
= `message` field of every message-class entry along the **active branch** (`system`/`user`/`assistant`/`toolResult`/`custom`/`branchSummary`/`compactionSummary`/`bashExecution`).
Order = context order. After compaction, a `compactionSummary` appears followed by retained recent messages — **exactly what the model sees**.

### 9.2 Handling `system` messages
Hidden by default; optionally show `sections` and `toolsAdded`/`toolsRemoved` evolution inside Debug/Details views.

### 9.3 `entry_appended` & Entry Types
`entry` is a persistent pi tree entry (`{type,id,parentId,timestamp}`). Beyond message entries, types include:
`model_change`, `thinking_level_change`, `usage`, `compaction`, `context_edit`, `branch_summary`, `custom`, `custom_message`, `label`, `session_info`.
**These do not enter the message stream or `snapshot.messages`** (not messages); `entry_appended` usually needs no rendering. Exception: `session_info` renames also emit `session_info_changed` (listen to that).

---

## 10. UI Semantics for Busy/Idle, Queues & Abort

| State | Signal source | UI |
|---|---|---|
| Running | `room_state.busy=true`, `agent_start`, `turn_start` | Busy bar + spinner; composer placeholder -> "Running; send will steer" |
| Idle | `agent_settled`, `room_state.busy=false` | Hide busy bar |
| Composer button | Toggles by local busy state: Send / Steer | Toggles by local busy state |
| Pending queue | `queue_update.steering / followUp` | Render queued messages above composer (`steer` after current turn, `followUp` after run finishes) |
| Abort | Send `{"type":"abort","room":...}` | Hide busy bar immediately; followed by `agent_end{willRetry:false}`, `agent_settled`, and assistant `stopReason:"aborted"` |
| Retrying | `auto_retry_start/end`, `summarization_retry_*` | Amber notice; **keep busy bar visible** (driven by `agent_end.willRetry=true`) |
| Compacting | `compaction_start/end` | "Compacting context..." notice; continues running if `willRetry:true` |
| Offline | `room_offline` / `room_list.online=false` | Red top bar; send button disabled; keep last rendered view |

Device and session 3-state machines in v3.1 live in §4.12.6. The table above covers busy/idle, queues, and offline state inside a **subscribed room** with unchanged signal sources. When device is disconnected: manifest remains readable (§4.2.1); enable/new/command disabled.

---

## 11. Limits & Quotas

- Single WS frame viewer -> relay ≤ 256KiB (disconnects with 1009 on exceed); relay -> viewer has no such cap (snapshots may reach several MB, compressed with `permessage-deflate`)
- Local extension -> relay (local channel) single frame ≤ 16MiB; extension budgets frames at 12MB, dropping oldest messages from head (`truncated`), clipping oversized single-message strings, or failing oversized command results
- Viewer rate limit: 20 msg/s per connection (burst 60); excess receives `rate_limited` (without `id`; dropped commands recover via acceptance-timeout retry); max 20 viewers per room
- **Storage & cache** (server-side):
  - **Full snapshot = full active branch** (no pagination): delivers tail with `truncated:true` beyond 10,000 entries or 24MB. Hot cache served directly. Starting v3.1, empty cache uses `resend_snapshot` instead of default disk load (§4.5, §4.12.5)
  - Per-room RAM hot cache holds latest 500 records ≤16MB; remainder stored on disk (`data/rooms/<room>.jsonl` append-only JSONL, line 1 stores `rev`)
  - Disk flushes batched every 200ms (max loss: one flush window); **history, `rev`, and `seq` survive relay restarts** so extensions backfill downtime messages only
  - Room files retained 30 days (auto-swept); rooms go offline when local closes and recover on reconnect of the same session
  - v3.1: `retentionDays` still defaults to 30 and applies only to legacy transcript files
  - Command dedupe table is in-memory only, 10-minute TTL (lost on relay restart, indicated by changed `auth_result.boot`)
- No separate cap on `message.text` / `prompt.message` beyond the 256KiB frame limit; `bash` command ≤ 16,000 chars

**v3.1 parameters (defaults collected here)**

| Parameter | Default | Location |
|---|---|---|
| `windowMaxHours` | 12 | attach CLI (`--max-hours`); converted to `device_register.device.windowExpiresAt`, relay does not kick |
| `harnessStartTimeoutMs` | 10000 | relay (`harness_start` waits for spawn only) |
| `sessionOnlineWatchMs` | 60000 | frontend (`room_list` watch window after `started`) |
| `maxSessionsListed` | 200 | relay (`session_list` cap) |
| `maxManifestBatch` | 200 | extension (`session_manifest` cap) |
| `manifestThrottleMs` | 60000 | extension (turn-end manifest throttle) |
| `resendSnapshotWaitMs` | 3000 | relay (`resend_snapshot` fallback) |
| `retentionDays` | 30 | relay (legacy transcript files only) |

---

## 12. Full Sequence Example (One Real Turn)

```jsonc
// -- User sends "List current directory" from UI --
> {"type":"command","room":"R","id":"c1_k3f9","command":"prompt","args":{"message":"List current directory"},"dedupeKey":"c1_k3f9"}
< {"type":"command_accepted","id":"c1_k3f9","room":"R","timeoutMs":15000}
< {"type":"room_event","room":"R","seq":41,"rev":"9f3c2a1b7e40","event":{"type":"remote_message","text":"List current directory","at":1791369000000}}
< {"type":"ack","id":"c1_k3f9","room":"R","ok":true,"data":{"disposition":"started"}}
< {"type":"room_state","room":"R","busy":true}
< {"type":"room_event","room":"R","event":{"type":"agent_start"}}
< {"type":"room_event","room":"R","event":{"type":"turn_start"}}
< {"type":"room_event","room":"R","event":{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"List current directory"}],"timestamp":1791369000000}}}
< {"type":"room_event","room":"R","seq":42,"rev":"9f3c2a1b7e40","event":{"type":"message_end","message":{"role":"user",...}}}   // replaces remote echo above
< {"type":"room_event","room":"R","event":{"type":"message_start","message":{"role":"assistant","content":[],"stopReason":"pending",...}}}
< {"type":"room_event","room":"R","event":{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"thinking_start","contentIndex":0}}}
< ... thinking_delta x N ...
< {"type":"room_event","room":"R","event":{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"text_start","contentIndex":1}}}
< ... text_delta x N ("Sure, let me list...") ...
< {"type":"room_event","room":"R","event":{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":2,"id":"call_1","toolName":"bash"}}}
< {"type":"room_event","room":"R","event":{"type":"message_update","usage":{...},"assistantMessageEvent":{"type":"toolcall_delta","contentIndex":2,"delta":"{\"command\":"}}}
< ... toolcall_end (arguments finalized) ...
< {"type":"room_event","room":"R","seq":43,"rev":"9f3c2a1b7e40","event":{"type":"message_end","message":{"role":"assistant","content":[thinking,text,toolCall],"stopReason":"toolUse",...}}}
< {"type":"room_event","room":"R","event":{"type":"tool_execution_start","toolCallId":"call_1","toolName":"bash","args":{"command":"ls"}}}
< {"type":"room_event","room":"R","event":{"type":"tool_execution_update","toolCallId":"call_1","toolName":"bash","args":{...},"partialResult":{"content":[{"type":"text","text":"..."}]}}}
< {"type":"room_event","room":"R","event":{"type":"tool_execution_end","toolCallId":"call_1","toolName":"bash","result":{"content":[...],"details":{...}},"isError":false}}}
< {"type":"room_event","room":"R","event":{"type":"message_start","message":{"role":"toolResult","toolCallId":"call_1","toolName":"bash","content":[...],"isError":false,...}}}
< {"type":"room_event","room":"R","seq":44,"rev":"9f3c2a1b7e40","event":{"type":"message_end","message":{"role":"toolResult",...}}}
< ... second assistant turn (message_start -> deltas -> message_end, no tool calls) ...
< {"type":"room_event","room":"R","event":{"type":"turn_end","message":{...},"toolResults":[...]}}}
< {"type":"room_event","room":"R","event":{"type":"agent_end","messageCount":5,"willRetry":false}}}
< {"type":"room_event","room":"R","event":{"type":"agent_settled"}}}
< {"type":"room_state","room":"R","busy":false}
```

---

## 13. TypeScript Types (Copy-Paste Ready for readyUI)

export type RoomInfo = { id: string; label: string | null; cwd: string | null; online: boolean; busy: boolean; viewers: number; lastActivity: number };
/** v3.1 room_list.rooms: existing fields unchanged plus account, device, and lastActivity (defaults to 0 on older frames). */
export type RoomListEntry = RoomInfo & { accountId?: string; deviceId?: string };
/** v3.1 room_list.devices. online = whether the connection window is running. Roster fields per doc 50 example. */
export type DeviceRosterEntry = {
  id: string; accountId: string; name: string; platform: string;
  online: boolean; projects: string[]; lastAttachAt: number;
  /** Window expiry time (ms); null when offline or omitted by older relay. UI displays countdown and early warning. */
  windowExpiresAt?: number | null;
};
/** Synthetic device entry for unregistered rooms; omits all other roster fields (current relay emits a localized sentinel string). */
export type UnregisteredDeviceEntry = { id: "unregistered-device"; online: false };
export type DeviceInfo = DeviceRosterEntry | UnregisteredDeviceEntry;
/** v3.1 session_list.sessions. Tombstone rows never appear in this array. */
export type SessionListEntry = {
  id: string; name: string; cwd: string; messageCount: number; sizeBytes: number;
  updatedAt: number; active: boolean; online: boolean; deleted: boolean;
};

export type SyncPoint = { rev: string; seq: number };

export type ServerMessage =
  | { type: "auth_result"; ok: boolean; boot?: string; rooms?: RoomInfo[]; error?: string }
  | { type: "room_list"; devices?: DeviceInfo[]; rooms: RoomListEntry[] }
  | { type: "session_list"; id: string; deviceId: string; sessions: SessionListEntry[]; truncated: boolean }
  | { type: "subscribed"; room: string; online: boolean; busy: boolean }
  | {
      type: "snapshot"; room: string; busy: boolean;
      rev: string | null; seq: number; truncated: boolean; messages: AgentMessage[];
      delta?: true; baseSeq?: number; // Delta: messages contains only records after baseSeq
      snapshotPending?: true; // v3.1: empty snapshot after resend timeout; UI shows fetching state
    }
  | { type: "room_event"; room: string; seq?: number; rev?: string; event: SessionEvent } // seq/rev only on persisted events
  | { type: "room_state"; room: string; busy: boolean }
  | { type: "usage_state"; room: string; usage: Record<string, unknown> }
  | { type: "room_offline"; room: string }
  | { type: "command_accepted"; id?: string; room: string; timeoutMs: number; dedup?: true } // room always set for v3 room routing; unspecified for device-level in doc 50
  | { type: "ack"; id?: string; room?: string; ok: boolean; data?: unknown; error?: string; code?: string; dedup?: true }
  | { type: "pong" }
  | { type: "error"; code: string; message: string; room?: string };

export type ClientMessage =
  | { type: "auth"; role: "viewer"; token: string }
  | { type: "list_rooms"; id?: string }
  | { type: "get_sessions"; id: string; deviceId: string }
  | { type: "subscribe"; room: string; since?: SyncPoint; id?: string }
  | { type: "unsubscribe"; id?: string }
  | { type: "command"; room?: string; deviceId?: string; id?: string; command: string; args?: Record<string, unknown>; dedupeKey?: string }
  | { type: "message"; room: string; text: string; id?: string } // Shortcut frame: no dedupe, do not retry
  | { type: "abort"; room: string; id?: string }
  | { type: "ping"; id?: string };

/** Local-channel frames (not sent by readyUI). device_detach is unimplemented and has no payload, so omitted. */
export type LocalChannelMessage =
  | { type: "device_register"; accountId: string; device: { id: string; name: string; platform: string; projects: string[]; windowExpiresAt: number } }
  | { type: "room_register"; room: { id: string; label?: string | null; cwd?: string | null; epoch?: number; instance?: string; accountId?: string; deviceId?: string; deviceName?: string; platform?: string } }
  | {
      type: "session_manifest"; accountId: string; deviceId: string; full: boolean; updatedAt: number;
      sessions: Array<{ id: string; path: string; name: string; cwd: string; firstMessage: string; messageCount: number; sizeBytes: number; createdAt: number; updatedAt: number; active: boolean }>;
      removed?: string[]; truncated?: boolean; // Full split noted as part:i/n in delta doc without JSON type; unsplit in current release
    }
  | { type: "resend_snapshot" };

// ===== Content blocks =====
export type TextContent = { type: "text"; text: string; textSignature?: string };
export type ThinkingContent = { type: "thinking"; thinking: string; thinkingSignature?: string; redacted?: boolean };
export type ToolCall = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown>; namespace?: string };
export type ImageContent = { type: "image"; data: string; mimeType: string; omitted?: true; omittedBytes?: number }; // omitted=oversized placeholder, empty data
export type ContentBlock = TextContent | ThinkingContent | ToolCall | ImageContent;

// ===== Usage =====
export type Usage = {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  cacheWrite1h?: number; reasoning?: number; totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

// ===== Messages (same shape in snapshot / message_start / message_end) =====
export type SystemMessage = { role: "system"; content: string | TextContent[]; sections?: Record<string, string | null>; toolsAdded?: unknown[]; toolsRemoved?: unknown[]; replace?: boolean; timestamp: number };
export type UserMessage = { role: "user"; remote?: boolean; content: string | (TextContent | ImageContent)[]; timestamp: number };
export type AssistantMessage = {
  role: "assistant"; content: (TextContent | ThinkingContent | ToolCall)[];
  api: string; provider: string; model: string;
  responseModel?: string; responseId?: string; providerThinkingLevel?: string;
  usage: Usage;
  stopReason: "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";
  errorMessage?: string; endTurn?: boolean; timestamp: number;
};
export type ToolResultMessage = { role: "toolResult"; toolCallId: string; toolName: string; content: (TextContent | ImageContent)[]; details?: unknown; usage?: Usage; isError: boolean; timestamp: number };
export type BashExecutionMessage = { role: "bashExecution"; command: string; output: string; exitCode: number | undefined; cancelled: boolean; truncated: boolean; fullOutputPath?: string; excludeFromContext?: boolean; timestamp: number };
export type CustomMessage = { role: "custom"; customType: string; content: string | (TextContent | ImageContent)[]; display: boolean; details?: unknown; timestamp: number };
export type BranchSummaryMessage = { role: "branchSummary"; summary: string; fromId: string | null; timestamp: number };
export type CompactionSummaryMessage = { role: "compactionSummary"; summary: string; tokensBefore: number; timestamp: number };
export type AgentMessage = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage | BashExecutionMessage | CustomMessage | BranchSummaryMessage | CompactionSummaryMessage | { role: string; timestamp: number; [k: string]: unknown }; // Last branch: tolerate extension custom roles

// ===== Streaming deltas =====
export type AssistantMessageEvent =
  | { type: "start" }
  | { type: "text_start"; contentIndex: number }
  | { type: "text_delta"; contentIndex: number; delta: string }
  | { type: "text_end"; contentIndex: number; content: string }
  | { type: "thinking_start"; contentIndex: number }
  | { type: "thinking_delta"; contentIndex: number; delta: string }
  | { type: "thinking_end"; contentIndex: number; content: string }
  | { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
  | { type: "toolcall_delta"; contentIndex: number; delta: string }
  | { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall }
  | { type: "done"; reason: string; message: AssistantMessage }
  | { type: "error"; reason: string; error: string };

// ===== Session events (room_event.event) =====
export type SessionEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messageCount: number; willRetry: boolean }
  | { type: "agent_before_settle" }
  | { type: "agent_settled" }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AssistantMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; usage: Usage; assistantMessageEvent: AssistantMessageEvent }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean }
  | { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
  | { type: "compaction_end"; reason: "manual" | "threshold" | "overflow"; result?: { summary: string; firstKeptEntryId: string; tokensBefore: number; estimatedTokensAfter: number; usage?: Usage; details?: unknown }; aborted: boolean; willRetry?: boolean; errorMessage?: string }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
  | { type: "summarization_retry_scheduled"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "summarization_retry_attempt_start"; source: "compaction" | "branchSummary"; reason?: "manual" | "threshold" | "overflow" }
  | { type: "summarization_retry_finished" }
  | { type: "queue_update"; steering: AgentMessage[]; followUp: AgentMessage[] }
  | { type: "session_info_changed"; name?: string }
  | { type: "thinking_level_changed"; level: string }
  | { type: "entry_appended"; entry: { type: string; id: string; parentId: string | null; timestamp: string; [k: string]: unknown } }
  | { type: "bash_execution_update"; id?: string; delta: string }
  | { type: "extension_error"; extensionPath: string; event: string; error: string }
  | { type: "remote_message"; text: string; at: number } // Extension-level: remote injection echo (see §5.3)
  | { type: "remote_message_failed"; text: string; error: string; at: number }
  | { type: string; [k: string]: unknown }; // Remaining events (§5.0 table): ignore unknown types
```

---

## 14. Component Mapping (Against `references.md`)

| Component | Data source |
|---|---|
| Prompt Input / Composer | `room_state`/`agent_settled` toggles "Send / Steer"; `send -> ack` |
| Streaming Response / Typewriter | `text_delta` from `message_update.assistantMessageEvent` (§5.1) |
| Reasoning / Thinking Bar | `thinking_start/delta/end` (collapsible); show "Thinking" only when `redacted` |
| Chain of Thought | Block order `thinking -> text -> toolCall` within one assistant message (by `contentIndex`) |
| Tool Card / Tool Call | `toolcall_*` (in-block) + `tool_execution_start/update/end` (lifecycle, `isError`, `partialResult`) |
| Task Row / Queue | `queue_update.steering/followUp` |
| Loader / Busy | `room_state.busy`, `agent_start`, `agent_settled` |
| Approval Card | **Not wired here yet**: extension confirm dialogs use a separate RPC subprotocol (`extension_ui_request`), not forwarded on this channel (see §15) |
| Code Block / Diff | `toolResult.content` + `details` (edit/write tools supply diff data; parse by `toolName`) |
| Message Scroller | `snapshot` + appended events; reconnect with `since` for delta, rebuild on changed `rev` |
| Source / Session Title | `RoomInfo.label` + `session_info_changed` |
| Device Roster / Session Manifest | `room_list.devices` and `get_sessions` -> `session_list` (§4.2, §4.2.1). Read-only manifest while window is offline (§4.12.6) |

---

## 15. Boundaries & Uncovered Areas (Explicitly Stated to Avoid Mistakes)

1. **Extension UI subprotocol is not on this channel**: pi extension dialogs/confirms/notifications (`ctx.ui.confirm`, etc.) use the RPC Extension UI subprotocol, not forwarded here. Interactive approval flows belong in a later iteration.
2. **`user_bash` is an input-side hook**: forwarded read-only (observed without affecting local execution); UI may ignore.
3. **`bash_execution_update` rarely fires**: only for direct RPC bash commands; model-invoked bash tools emit `tool_execution_*`.
4. **Custom message roles**: extensions may register new roles; fall back to generic message rendering for unrecognized `role` values (allowed by the trailing branch of the union type).
5. **Images**: images ≤ 128KB (base64) transfer verbatim; larger ones become `omitted:true` placeholders (§7), invisible remotely.
6. **Multiple branches**: snapshots carry only the active branch. Remote `navigate_tree` pushes a fresh **`snapshot`** to the same room (no `room_closed`); local `/tree` replaces the room. Always trust the latest `snapshot`.
8. **No remote session writes**: `pi.sendMessage()`/`pi.appendEntry()` are never callable remotely (would allow injecting arbitrary context and burning tokens). Adding bash output to context is **local extension logic** (official semantics), accepting no remote override.
9. **No remote secret access**: `modelRegistry.getApiKeyAndHeaders`/`getApiKeyForProvider`, etc. are off-limits; auth exposes status only (`get_provider_auth`).
10. **`get_mcp_servers` is an allowlisted projection**: MCP config may contain env/headers/command; only safe fields return. Unknown keys listed in `keys` are expected (element details pending live test).
11. **v3.1 device windows & session manifests**: see §4.2, §4.11, §4.12, §11. `device_detach` reserves the frame name only and is unimplemented.
12. **Version compatibility combinations**: see §4.12.7. Legacy UIs read `room_list.rooms` only.
All **execute directly with no local confirmation** (since v2.3, equivalent to terminal commands);

---

## Appendix: Authoritative Sources

- Event and message fields: local `D:\pi\docs\json.md`, `message-types.md`, `session-format.md` (cross-checked against shipped code in `D:\Pi-desktop\resources\agent-runtime`)
- Upstream source (GitHub): `earendil-works/pi` -> `packages/coding-agent/src/modes/json-event.ts` (event conversion), `packages/ai/src/types.ts` (content blocks), `packages/agent/src/types.ts` (message union), `packages/coding-agent/src/core/messages.ts` (coding-agent message roles), `src/core/session-manager.ts` (entries)
(Full official event table forwarded without adding/dropping; payload projection per §0 v3 item 5)
- This repo's implementation: `relay/server.js`, `relay/store.js` (relay & store), `extension/pi-remote-sync.ts` (extension), `ui/src/relay/{sync,commands,transcript}.ts` (frontend reference implementations); protocol regression tests in `test/` (`npm test`, `npm run test:e2e`)
