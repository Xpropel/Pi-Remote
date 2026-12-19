# pi Data Interface Census Ledger

> 2026-10-08 - Based on static audit + runtime probe verification of the event stream, command surface, data model, and UI surface.
> Evidence tags: **[doc]** = explicitly stated in official pi docs; **[example]** = real usage in official pi examples; **[probe]** = verified by runtime probe; **[inferred]** = reasoned, requires runtime verification.
> This document catalogs "what pi provides, how much the frontend can use, and what is still missing" as an inventory record of interface capabilities. `data-interface.md` is authoritative for the interface contract.

---

## 0. Overview: Current State of the Three Interface Surfaces

| Surface | Full pi set | Already usable by frontend | Gaps |
|---|---|---|---|
| **Event stream** | **24** wire events (json.md canonical table) + **10** extension hooks (extensions.md, observable via `pi.on()`) | **34 forwarded 1:1** + 2 extension-level synthetic events (`remote_message`/`_failed`) + 1 real-time frame (`usage_state`) | **3 unforwarded hooks** (`model_select` / `session_tree` / `session_compact_failed`) + several under-documented payloads |
| **Commands** | **33** official RPC commands (rpc-commands.md) | **24 aligned + 7 extension-owned + 2 aliases = 33 usable names** (9 official commands explicitly "unsupported in this mode") | **~14 have in-process APIs but are not yet exposed** (see §3) |
| **Data structures** | message **8 roles** + **4 blocks** + full usage fields; session entry **12 types** | Full type coverage (contract §6/§7/§13); snapshots carry only message-class items | Gaps are in **rendering semantics and metadata** (see §4) |

**Two count corrections** (previously inconsistent; standardized from this document forward):
1. "Official aligned commands" is **24** (not 26): 33 official = 24 implemented + 9 explicitly unsupported.
2. The forwarded "34 events" = **24 wire + 10 hooks**. Hooks are not in the json.md wire table (observable and forwarded by an in-process extension); do not loosely describe them as "34 official wire events".

---

## 1. Complete Event Stream Table

### 1.1 The 34 Already Forwarded (24 wire + 10 hooks)

**24 wire events** (json.md): agent_start / agent_end / agent_settled / turn_start / turn_end / message_start / message_update / message_end / tool_execution_start / tool_execution_update / tool_execution_end / queue_update / entry_appended / session_info_changed / thinking_level_changed / compaction_start / compaction_end / auto_retry_start / auto_retry_end / summarization_retry_scheduled / summarization_retry_attempt_start / summarization_retry_finished / bash_execution_update / extension_error.

**10 hooks** (extensions.md): before_agent_start / agent_before_settle / tool_call / tool_result / provider_stream_event / context / context_with_system / user_bash / cache_warming_decision / mcp_servers_change.

### 1.2 Payload Addenda (to add to contract §5.0; all sourced)

| Event | Payload facts to add | Source |
|---|---|---|
| `before_agent_start` | Fields are the **current system prompt string** `systemPrompt` + `systemPromptOptions` (including `.sections`), **not** the "user prompt" (current contract wording is misleading) | [example] preset.ts:389, prompt-customizer.ts:42-46 |
| `tool_execution_*` | For nested calls (`ctx.executeTool`), all three **carry `parentToolCallId`** and `toolCallId` is assigned `<parent>/n`; these IDs do not enter the transcript and are recorded on the result message under `nestedCalls` (name/args/status/duration/error, **excluding results**) | [doc] extensions.md:148 |
| `user_bash` | Return contract: returning `{operations}`/`{result}` **blocks** local execution; only returning `undefined` passes through; throwing from the handler = block (fail-safe) | [doc] extensions.md:127 |
| `tool_call` | Has `annotations` (readOnly/destructive/idempotent/openWorld); returning `{block:true, reason}` blocks execution | [doc] extensions.md:166-178 |
| `context` / `context_with_system` | Field name `messages` (AgentMessage[]); the former omits system, the latter includes system at index 0 | [example] plan-mode:181 |
| `message_end` | Has **replace capability** (replace final message while preserving role, transform); read-only passthrough is unaffected | [doc] extensions.md:105 |
| `agent_before_settle` / `turn_end` | Both are **actionable boundaries**: may propose custom/custom_message/context_edit/compaction entries and `continue:true` to trigger the next request; not used during read-only forwarding | [doc] extensions.md:66,117 |
| `cache_warming_decision` / `mcp_servers_change` | **Payload undocumented** (no field descriptions in pi docs or examples) -> contract should state "payload undocumented, UI ignores" instead of implying usability | [inferred] |
| `entry_appended` | Triggered only by `pi.appendEntry()`; **internal entries** such as model_change/usage/compaction/branch_summary/context_edit do not trigger it | [doc] json.md:122 |
| Doc bug | data-interface.md §1 (L95) and §4.6 (L207) still say "26 events", contradicting §5 ("34") -> should update to 34 | — |

### 1.3 Unforwarded Hook Evaluation (candidates to add)

| Priority | Hook | Payload | Why worth forwarding | Risk / prerequisite |
|---|---|---|---|---|
| **P0** | `model_select` | `{model, previousModel, source}` (source=/model, Ctrl+P, restore) | The **only state change in pi without a wire event** (thinking level has an event, model does not — major asymmetry). The frontend currently can only infer it from the next assistant message, with no immediate "model switched" signal | Notification hook; examples only call notify/setStatus and return undefined with no side effects [example]; **"returning undefined does not alter pi behavior" is not explicitly stated in docs [inferred] — needs one runtime test first** |
| **P1** | `session_tree` | Notification (after `/tree` branch jump, with ctx) | Frontend gets no immediate event on local branch jumps and must wait for a snapshot | Notification, [inferred] same as P0 — needs runtime test |
| **P2** | `session_compact_failed` | `{reason, errorMessage?, aborted, willRetry, fromExtension}` | Overlaps with the failure branch of `compaction_end`; low value | Notification |
| P2 | `session_before_compact` | Rich pre-hook (firstKeptEntryId/tokensBefore/...) | Useful for compaction debugging UIs, not required for mirroring | Contains signal; read-only passthrough |

**Explicitly excluded**: `input` (transform hook with no notification form — raw input is not what the terminal ultimately renders, so forwarding it breaks 1:1 fidelity); `session_before_switch`/`session_before_fork`/`session_before_tree` (cancellable guards; forwarding without cancellation authority overreaches and misleads); `resources_discover` (one-time load-phase event); `session_start`/`session_shutdown`/`project_trust` (local lifecycle/security decisions).

### 1.4 Non-event "State Change Notification" Gaps (recorded only)

Model switching (only `model_select` hook) / branch jumps (only `session_tree`) / settings changes / model catalog refreshes / provider auth changes / external edits to session files / extension reloads — **none have wire events**; the frontend can only poll commands or rely on connection rebuilds. Single exception: MCP connection changes emit `mcp_servers_change` (already forwarded; payload undocumented).

---

## 2. Command Surface: Official 33 Audit

**Aligned (24)**: prompt, steer, follow_up, abort, abort_bash, get_state, get_messages, set_model, get_available_models, set_thinking_level, get_available_thinking_levels, compact, bash, get_session_stats, new_session, switch_session, fork, clone, get_fork_messages, get_entries, get_tree, get_last_assistant_text, set_session_name, get_commands.

**Explicitly unsupported (9)** (truly absent from the in-process extension API, declared in the contract): cycle_model / cycle_thinking_level (cycling rules live on the RPC server side) / set_steering_mode / set_follow_up_mode / set_auto_compaction / set_auto_retry (settings are read-only) / abort_retry / clear_queue (queue is readable but cannot be cleared) / export_html.

**Exposed but contract-incomplete**:
- `get_state` is missing 3 official fields: `steeringMode`/`followUpMode`/`autoCompactionEnabled` (available from `pi.getSettings()`)
- `compact` trims the 6 official return fields (summary/firstKeptEntryId/tokensBefore/estimatedTokensAfter/usage/details) down to `{ok:true}` (`ctx.compact()` already returns this data)
- `new_session` does not pass through the official optional parameter `parentSession`
- `get_available_models` uses `getAll()` (all configured) rather than `getAvailable()` (authenticated and usable) — the frontend cannot distinguish "configured but missing key"; supplement with `get_provider_auth` from §3

---

## 3. Command Surface: Unexposed Opportunities (not yet usable by frontend)

> "Call safety": **Direct** = safe inside WS callbacks/event ctx; **Caution** = command-only or has stale-ctx pitfalls; **Do not expose** = must never be reachable remotely.
> **Important premise**: `probe-out.json`'s method surface was sampled from a **command context**, whereas extension WS callbacks hold an **event context** (extensions.md:214-215 states reload/shutdown/waitForIdle/session replacement are command-only) — this is why the extension calls `sm.*` instead of `ctx.newSession()`. probe10 verified the cases below on `session_start` (an event ctx).

### 3.1 Read-only queries (all directly callable, low risk)

| Proposed command | pi basis | Return shape | Evidence |
|---|---|---|---|
| **`get_all_tools`** | `pi.getAllTools()` | `{tools:[{name, description, parameters(JSON Schema), promptGuidelines[], exposure, sourceInfo}]}` | **[probe]** probe10: 10 local tools with the fields above (note: built-in `read` tool has **no** `annotations`/`namespace` fields — do not invent them from extensions.md:164) |
| **`get_provider_auth`** | `modelRegistry.getProviderAuthStatus(provider)` / `hasConfiguredAuth(model)` / `isUsingOAuth(model)` / `getProviderDisplayName(provider)` / `getRegisteredProviderIds()` | `{providers:[{id, displayName, status, usingOAuth, registered}]}` | **[probe]** probe10: `getProviderAuthStatus()` -> `{configured:false}`; `getRegisteredProviderIds()` -> `["llama.cpp"]`. **Hard rule: never fetch secrets via `getApiKeyAndHeaders`/`getApiKeyForProvider`** |
| **`get_mcp_servers`** | `pi.getMcpServers()` | `{servers:[{name, transport, exposure, enabled, connected, toolCount, error?}]}` (**allowlisted projection**) | **[probe]** probe10: returns array (empty locally); config may contain env/headers/command — never return the raw object [doc] mcp.md |
| **`get_system_prompt`** | `ctx.getSystemPrompt()` | `{prompt, chars, truncated?}` (32KB truncation) | **[probe]** probe10: available on `session_start` ctx, 2604 chars locally. **[probe] `ctx.getSystemPromptOptions()` is not a function on event ctx** (present on command ctx in probe-out.json) -> make optional: return if present, omit otherwise |
| **`get_scoped_models`** | `ctx.scopedModels` | `{models:[...]|null}` | **[probe]** probe10: array on event ctx (empty locally) |
| **`get_entry {entryId}`** | `sm.getEntry(id)`/`byId(id)` | Full single-entry fields | **[probe]** probe10: entries shaped like `{type,id,parentId,timestamp,...}`. Value: **on-demand gap fill** after 12MB snapshot truncation |
| **`get_labels`** | `sm.getLabel(id)`/`labelsById`/`labelTimestampsById` | `{labels:[{targetId,label,at?}]}` | **[doc]** session-format.md:189-198; **[probe]** probe10: `getLabel()` with no args returns undefined (must pass targetId) |
| **`get_children {parentId?}`** | `sm.getChildren(id?)` | `{children:[...], leafId}` | **[probe]** probe10: `getChildren(leafId)` -> array (empty locally). Value: paginated exploration of large session trees |
| **`get_flags {names[]}`** | `pi.getFlag(name)` | `{flags:{name:value}}` | **[probe]** probe10: `pi.getFlag()` with no args returns **undefined** — lookup by name only; pi has no "list all flags" API, so the frontend can only query known names (--ssh/--preset/--no-sandbox, etc.) |
| **`export_session {format, maxChars?}`** | package export `serializeConversation()` | `{text}` (returned directly, not written to disk) | **[doc]** sdk.md + [example] handoff.ts:110; **[probe]** earlier probe-out.json verified in-process `import("@earendil-works/pi-coding-agent")` works (156 exports). Value: **compensates for `export_html` being unavailable** |

### 3.2 Write operations (require gating / caution)

| Proposed command | pi basis | Risk | Conclusion |
|---|---|---|---|
| `delete_session {sessionPath}` | No pi API; delete `.jsonl` (session-format.md:16-20) | Path jail + prefer trash + **forbid deleting active session** | Recommended (final missing piece of session management lifecycle) |
| `set_label {entryId,label}` / `clear_label` | `pi.setLabel(entryId, label|undefined)` -> writes LabelEntry | Mutates session tree (does not enter model context); needs same epoch+snapshot semantics as compact/fork | Candidate; allowing remote session-structure writes needs a product decision on default on/off |
| `reload_runtime` | `ctx.reload()` (**command-only**) | Reload invalidates old ctx, rebuilds WS bridge, and guarantees remote command failures during the window | Candidate; first verify whether `reload` exists on event ctx (in probe-out.json it came from command ctx) |

### 3.3 Explicitly rejected (recorded in contract §15 to prevent misuse)

Remote invocation of `pi.sendMessage()`/`pi.appendEntry()` (writes session / injects arbitrary content into model context); `sm.append*/persist/_rewriteFile` (bypasses pi validation to mutate jsonl); `modelRegistry.stream/streamSimple/complete/classify/generateImages` (remotely burns tokens directly); all secret-access methods (`getApiKeyAndHeaders`/`getApiKeyForProvider`/readStoredCredential); `ctx.shutdown()` (remotely kills the user's terminal); all `register*/unregister*` (remote code/tool injection surface); forwarding `ctx.ui.confirm/select/input/editor/custom` (remote modal spam + RPC Extension UI subprotocol is not on this channel); loosening `pi.exec` (keep `PI_REMOTE_ALLOW_BASH` gate).

---

## 4. Data Structure Surface

### 4.1 Message types (8 roles + 4 blocks) — **full type coverage; gaps are in rendering semantics**

| Gap | Notes | Source |
|---|---|---|
| **No per-tool schema for `toolResult.details`** | Contract only says "parse by toolName" without defining shapes (bash exit code / edit diff / read line numbers); diff cards must be built by the frontend | [doc] message-types.md:164-173 |
| **Dual `string`<->`array` content forms for user/custom** | §8 reconstruction assumes array; bare-string local user messages fail fallback | [doc] message-types.md:110-117 |
| **`system` absent from snapshots** (by design: §4.5 does not persist) | No frontend source for `sections`/`toolsAdded`/`toolsRemoved` ("why the model did this") -> `get_system_prompt` supplies the final output; section evolution requires system messages (currently no source) | [doc] message-types.md:97-105 |
| No specialized cards for custom/branchSummary/compactionSummary; toolCall's `thoughtSignature`/`namespace` can be ignored | — | [doc] message-types.md |
| `message_update` delta-only convention (12 `assistantMessageEvent` types, strip `partial`) | Contract §5.1/§8 **already fully covered**, no gap | [doc] json.md:70-95 |

### 4.2 Session entries (12 types) — snapshots carry only message-class items; others are half-visible

`session / message / model_change / thinking_level_change / usage / compaction / context_edit / branch_summary / custom / custom_message / label / session_info`.

Half-visible mappings: model/thinking -> `get_state`; usage -> `usage_state.usageByKind`; compaction -> `compaction_end` + summary card; session_info -> `session_info_changed`.
**Mostly invisible**:
- **`context_edit`** (replacement: null = removed from model view / non-null = content replaced / latest-on-branch wins / branch-relative) — frontend cannot tell when a message was rewritten/deleted, risking tree/export drift
- **`custom`** renderer output goes through a separate `registerEntryRenderer` protocol; frontend only receives raw `data`
- **`label`** appears only as `label?`/`labelTimestamp?` attached to `get_tree` nodes

### 4.3 Terminal display surface (shown in terminal, absent in frontend) — footer fully integrated after v2.7

Remaining: startup header instructions/resources list (supplemented by `get_system_prompt`); extension status/widget/notify (see §4.4); rich tool/entry renderer output (TUI/HTML only, no data passthrough); local terminal toggles (Ctrl+O/Ctrl+T, low cross-device sync value).

### 4.4 Extension-UI subprotocol evaluation

pi's `ctx.ui` materializes into `extension_ui_request`/`extension_ui_response` (stdout/stdin, correlated by id) only in **RPC mode**. We are an in-process TUI extension and **do not have** this wire bridge — that is why §15.1 does not forward it. Key fact: **each extension has its own ctx, and the 34-event stream has no report of "some extension called ui"** [inferred] -> the mirror extension cannot see **other** extensions' notify/dialog calls.
**Low-risk forwardable subset (mirror extension's own UI only)**: notify / setStatus / setWidget (fire-and-forget, non-blocking). Dialogs require a full bidirectional channel and would only cover our own extension; deferred.

---

## 5. Priority Roadmap (frontend value x implementation cost)

> **Progress (2026-10-08 evening)**: All P0 complete, all P1 complete, most P2 complete (`context_edit` exposure landed as contract documentation; `notify` forwarding evaluated as covered by `remote_message` events, no separate work needed). Implementation details in `data-interface.md` v2.8 and `frontend-review.md` v2.8 notes; 60/60 E2E tests passed. Remaining candidates: `reload_runtime` (needs runtime check for `reload` on event ctx), `wait_idle`, per-tool `toolResult.details` sampling (0 local samples for edit/grep/find/ls).

> **Progress (2026-10-08 night - round 4)**: Three parallel review tracks completed (pi shipped-bundle source census / frontend contract audit / UI review). Newly landed: `get_git_branch` (final footer gap), `get_projection` (what the model actually sees, `buildSessionProjection`), trimmed `session_before_compact` forwarding (including effective compaction thresholds), `get_provider_auth.usingSubscription`, source-verified `toolResult.details` shape table in contract v2.9; frontend fixed 2 real P0 bugs (`compact` double-send, `draftRef` breaking all remote sends) + 12 P1 items + UI polish (ARIA/performance/safe area/ErrorBoundary). **72/72** E2E tests passed, live browser verification passed. Details in `data-interface.md` v2.9 and `frontend-review.md` v2.9 notes.
>
> **Remaining explicit non-goals (source-level conclusions; stop listing for re-evaluation)**: cross-extension notify/setStatus/setWidget forwarding (structurally unobservable — independent ctx per extension, nothing emitted outside dialog); `before_provider_request` / `before_provider_headers` (= full request body/secrets, hard line); `session_before_switch`/`fork`/`tree` (cancellable guards, forwarding = overreach); `input` (breaks 1:1 mirror semantics); `wait_idle` (hits 60s command timeout and `abort` already waits for idle); `cycle_*` (absent on extension surface; frontend cycles using `available` + `set_model`); `export_html` (RPC-mode only); `reload_runtime` (path feasible but low product value, needs product decision). Next cache-warming decision (`CacheWarmer.status` unreachable) and `retryAttempt` (unreachable) — already covered by events/`usage_state`.

### P0 (do next batch; low cost, high value)
1. **Add 3 official fields to `get_state`** (`steeringMode`/`followUpMode`/`autoCompactionEnabled` <- `getSettings`) + `mode`/`hasUI`/`projectTrusted`
2. **Return full official `compact` result** (6 fields)
3. **`get_all_tools`** (`pi.getAllTools`, pure read-only; shape proven in probe10)
4. **`get_provider_auth`** (auth status; hard rules clear)
5. **Forward `model_select` event** (prerequisite: one runtime check that returning undefined has no side effects)
6. **user string<->array content fallback** (frontend rendering fix + new contract section)
7. Add the 10 payload addenda to `data-interface.md` §5.0 (including fixing the "26 events" bug)

### P1 (immediately after)
8. **`get_mcp_servers`** (allowlisted projection)
9. **`get_system_prompt`** (+ optional options)
10. **`get_entry` / `get_labels` / `get_children`** (snapshot truncation gap-fill + bookmarks + tree pagination)
11. **Forward `session_tree` event** (needs runtime check like P0)
12. **`delete_session`** (path jail + forbid active session)
13. **`get_scoped_models`**

### P2 (valuable or has prerequisites)
14. **`export_session`** (`serializeConversation` -> text return; import path verified)
15. **`context_edit` semantics exposure** (keep tree/export faithful)
16. **`get_tree` active-path marker** (`isOnActivePath`, move from frontend inference to server computation)
17. **Per-tool `toolResult.details` schema investigation** (run each built-in tool once to capture details shape)
18. **`new_session` `parentSession` passthrough**; **`list_sessions` `query`/`namedOnly`**; **`get_flags`**; **`get_routing`** (virtual model routing state derived from entries)
19. **Mirror extension's own notify/status/widget forwarding** (low-risk Extension-UI subset)

---

## Appendix: Probe Evidence Used in This Ledger (probe8/9/10, local runtime)

| Probe | Findings |
|---|---|
| probe8 | `ctx.executeTool`/`ctx.tools` **do not exist** on command ctx (only tool ctx) -> using `pi.exec` for remote bash is correct; `pi.exec` returns `{stdout,stderr,code,killed}`, honors signal (`killed:true` after abort), **no `onUpdate` streaming**; `pi.sendMessage` writes a `custom_message` entry |
| probe9 | `ctx.getContextUsage()` = `{tokens, contextWindow, percent}` (`percent` is a 0-1 fraction) |
| probe10 | `getAllTools()` -> 10 items `{name,description,parameters,promptGuidelines,exposure,sourceInfo}`; `getMcpServers()` -> array (empty); `getFlag()` with no args -> undefined; `getSettings()` keys=[lastChangelogVersion,defaultProvider,defaultModel,defaultThinkingLevel]; `scopedModels` -> array (empty); `getSystemPrompt()` works (2604 chars); **`getSystemPromptOptions` is not a function on event ctx**; `modelRegistry` auth method family exists (`getProviderAuthStatus` -> `{configured:false}`, `getRegisteredProviderIds` -> `["llama.cpp"]`); `sm.getHeader()` -> `{type,version:3,id,timestamp,cwd}`; `sm.getLeafEntry()` -> `{type,id,parentId,timestamp,...}`; `sm.getChildren(leafId)` -> array |

Three full sub-reports (with field-by-field tables): `<scratch>/events-census-report.md`, `<scratch>/pi-capability-census.md`, `<scratch>/pi-interface-survey.md`.
