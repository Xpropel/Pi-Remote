/**
 * pi-remote-sync -- multi-client sync extension running inside the local pi process.
 *
 * Responsibilities:
 *   1. Read: forward lifecycle and message events from the active session to the relay (-> mobile / other browsers)
 *   2. Write: inject remote messages from the relay into the active session via pi.sendUserMessage()
 *      (falls back to steer when busy, matching TUI behavior; processed as a regular user message)
 *   3. Snapshot: send full getBranch() messages when a new subscriber joins
 *   4. Control: remote command surface aligned with official pi RPC (docs/rpc-commands.md) -- state/model/thinking/
 *      compaction/queue/session operations; uses in-process APIs directly and explicitly reports unsupported ones
 *
 * Configuration (environment variables):
 *   PI_REMOTE_RELAY           relay WebSocket URL, e.g. ws://127.0.0.1:7001
 *   PI_REMOTE_TOKEN           shared token for the local channel (matches relay localToken)
 *   PI_REMOTE_LABEL           no longer read: device label is not used as session title (room label = session name, or workspace dir name)
 *   PI_REMOTE_ACCOUNT         account ID, defaults to admin
 *   PI_REMOTE_DEVICE_ID       local device UUID (written by attach --init); when missing, rooms appear unregistered
 *                             and cannot match the attach window, so the extension will not connect
 *   PI_REMOTE_DEVICE_TOKEN    paired device token (written by attach --pair); pairs with DEVICE_ID to connect
 *                             even without the shared TOKEN
 *   PI_REMOTE_DEVICE_NAME     device display name; defaults by platform: Windows / Mac / Linux
 *   PI_REMOTE_DEVICE_KEY_FILE optional path to device key file (written by attach; key material stays in the file).
 *     Uses challenge-signature auth (encryption Phase 1) when valid; falls back to token auth with a log warning when missing/corrupted
 *   PI_REMOTE_PROJECTS        semicolon-separated project directories
 *   PI_REMOTE_SESSION_ACCESS  all or projects (exact working directories only)
 *   PI_REMOTE_ATTACH_FILE     optional path to attach window state file (default ~/.pi/agent/remote-attach.json)
 *   PI_REMOTE_ALWAYS_ONLINE   when set to 1, bypasses attach window gating and always connects (transitional only)
 *
 * Security boundary: outbound-only connection to RELAY; no inbound listener and no file transfer server.
 * Exceptions are logged and never thrown so pi cannot crash.
 */
/** Default points to local relay; empty token means do not connect (logged once).
 *  Note: setting PI_REMOTE_RELAY / PI_REMOTE_TOKEN alone does not enable sync. Connection is gated by the attach window:
 *   - Run deploy/attach.cjs (Windows: deploy\attach.cmd; macOS / Linux: deploy/attach.sh) to open a window;
 *     it writes ~/.pi/agent/remote-attach.json as {pid, deviceId, expiresAt, ...}. The extension connects only while
 *     the window is open, deviceId matches PI_REMOTE_DEVICE_ID, and the window PID is alive. Closing/expiring/deleting
 *     the file disconnects immediately without reconnecting (re-evaluated via fs.watch/timers).
 *   - Device identity comes from .env: attach --init writes PI_REMOTE_DEVICE_ID; attach --pair <code> exchanges for
 *     PI_REMOTE_DEVICE_TOKEN and writes it to .env (both chmod .env to 0600). The extension does not run pairing itself.
 *   - Legacy configs with only PI_REMOTE_RELAY/PI_REMOTE_TOKEN and no PI_REMOTE_DEVICE_ID cannot match a window and do
 *     not connect by default; PI_REMOTE_ALWAYS_ONLINE=1 bypasses gating temporarily (not recommended long-term).
 *  Launch scripts only load .env into the pi process environment: deploy\start-pi.cmd (Windows) or deploy/start-pi.sh (macOS / Linux). */
const DEFAULT_RELAY = "ws://127.0.0.1:7001";

const DEFAULT_TOKEN = "";

export const RELAY_URL = process.env.PI_REMOTE_RELAY || DEFAULT_RELAY;

export const TOKEN = process.env.PI_REMOTE_TOKEN || DEFAULT_TOKEN;

/** Paired device token (v5). Allows connecting without the shared TOKEN. */
export const HAS_DEVICE_TOKEN = !!(String(process.env.PI_REMOTE_DEVICE_TOKEN || "").trim() && String(process.env.PI_REMOTE_DEVICE_ID || "").trim());

/** Dynamic env getters: pick up values hydrated from ~/.pi/agent/pi-remote.json or .env after module import. */
export function relayUrlOf(env: any = process.env): string {
  const raw = env && typeof env.PI_REMOTE_RELAY === "string" ? env.PI_REMOTE_RELAY.trim() : "";
  return raw || DEFAULT_RELAY;
}

export function tokenOf(env: any = process.env): string {
  const raw = env && typeof env.PI_REMOTE_TOKEN === "string" ? env.PI_REMOTE_TOKEN.trim() : "";
  return raw || DEFAULT_TOKEN;
}

export function hasDeviceTokenOf(env: any = process.env): boolean {
  if (!env) return false;
  return !!(String(env.PI_REMOTE_DEVICE_TOKEN || "").trim() && String(env.PI_REMOTE_DEVICE_ID || "").trim());
}

/** Debug flag: forward raw provider_stream_event chunks (one frame per chunk; unused by UI, off by default). */
export const FORWARD_RAW = process.env.PI_REMOTE_FORWARD_RAW === "1";

// @@PROTOCOL_BEGIN (generated by protocol/sync.cjs, do not edit manually)
const PROTOCOL = {
  "proto": 5,
  "minProto": 5,
  "messageDelivery": "All new prompt, steer and follow_up commands require a string request id and a cid (1 to 64 ASCII letters, digits, _ or -). Plain frames use args.message and args.cid. Encrypted frames bind the same cid inside and outside the envelope. A missing identifier, unknown field or invalid image rejects the entire send. Bare message, history and abort frames are not recognized. All remote message echoes and final events require a cid. A correlated user message_end has the same cid at event level. In an encrypted room the event also includes delivery {enc:1,ct} sealing {type:message.delivery,room,cid,bodyHash}, where bodyHash is the lowercase hex SHA-256 digest of message.ct in ASCII. A local message_end has neither field. Snapshot finalFrames carry one of delivered, failed, canceled or unknown. Unknown means that the computer could not verify the injection. Keep the echo for manual review, stop any affected timer and never retry automatically. A later definite receipt can replace unknown once. If receipt storage becomes readable after subscription, the relay sends delivery_receipts{room,finalFrames} with newly recovered metadata to all subscribed viewers. While previous outcomes cannot be read, a message with no known result is refused with result_unknown. Before forwarding a viewer message, the relay saves a short-lived digest of its scoped cid to detect replays after restarts. An uncertain handoff never proves delivery. Repetition returns result_unknown unless the original command result can be replayed. Failure to reserve an unseen message returns busy without forwarding.",
  "approvalPolicy": "get_approval_policy takes an empty object and returns the current room's {revision,scope,allowlist}. Only an explicit edit may call set_approval_policy with {expectedRevision,scope,allowlist}. Return {ok:true,revision,scope,allowlist} or revision_conflict. A revision identifies one policy on one live bridge. Both commands and their results use room encryption in sealed rooms.",
  "caps": {
    "err.v5": "All failures carry a code: ack.code / error.code / command_result.code are required",
    "command.lookup": "An authenticated viewer may set lookupOnly:true on command retries. Return a cached result or join a matching pending command, fail with result_unknown on a miss and never forward a new command to the host.",
    "msg.receipts": "Local channel. For a remote_message_delivered, remote_message_failed, remote_message_unknown or remote_message_canceled event with a valid cid, the relay replies message_receipt{room,cid,eventType} after saving the terminal receipt. A temporary write failure postpones acknowledgement. Until acknowledged, the extension retains only terminal metadata (up to 200 for 10 minutes). After authentication and same-room registration it can resend these metadata-only events with receiptReplay:true. Known finals are acknowledged without another live event. Prompts and commands are never replayed by this mechanism.",
    "device.token": "Device token: pairing code exchanges for a deviceToken; local channel authenticates per device",
    "device.pair-status": "For viewers declaring this capability pair_create returns a random pairRef independent of the secret code. Regenerating with replacePairRef retires the matching unused manual code only. The device roster includes pairRef for an active pairing so dialogs can correlate their own request across reconnects. paired includes unrevoked device keys and device tokens. An online key connection has auth=key.",
    "device.qr-link": "QR device linking (device-initiated, phone-approved): pre-auth frame pair_request{device:{id?,name,platform},deviceToken?} on the local channel generates a pairing code in the same table and TTL as pair_create and binds the entry to the requesting connection (entry extended with pending{ws,device,deviceToken?}; disconnecting deletes the code), replying pair_request_result{ok,code,expiresAt,checkDigits} (failure codes: bad_args/rate_limited); pair_lookup{code} on the viewer channel returns pair_lookup_result{name,platform,expiresAt,checkDigits,keyFp?,boxPub?} only for pending entries, returning error{code:pair_invalid|pair_expired} for missing/expired/non-pending codes while counting failures toward source-based pairing rate limits; pair_approve{code,adminToken} passes the admin gate first (same gate as pair_create) and issues via the exact same path as the pair frame (stores token hash only, upsertDevice, deletes code, kicks old token connections, broadcasts roster), sending pair_result{ok,accountId,deviceId,deviceToken} along the pending connection and closing it, and replying ack{ok,data:{deviceId,name}} to the approver; if issuance is rejected (e.g., re-pairing with a pending legacy deviceToken failing checkDeviceToken), replies device_mismatch, sends pair_result{ok:false} to the waiting connection, and deletes the code; if the waiting connection is already closed, replies ack failure code:offline and deletes the code. checkDigits is a 2-digit string deterministically derived by the relay via sha256 over the bare code (pairing.pairCheckDigits) and shown on both terminal and confirmation page for human verification against mis-approval (display clients only render, never compute); on successful pair_lookup, the relay sends pair_claimed along the pending connection to notify the waiting end that it is being processed (sent once per entry; the waiting end does not rely on it for the main flow)",
    "room.delta": "Every v5 viewer receives an authenticated, revisioned roster. A roster update is a complete snapshot or changes relative to baseRev. Request roster.get if the base is unavailable.",
    "room.label": "local channel supports lightweight room_label rename frames",
    "room.attention": "Attention recovery channel (R3-1): relay tracks per-room turn summary lastTurnEnd{kind:done|error,at} (outcome normalization shares the same source as the out-of-page notifier: settles on agent_settled using the last terminal assistant message before settlement; aborted is not recorded; cleared when a new turn activity signal arrives); room_list entries include lastTurnEnd (null when there is no unread settlement); on summary change, broadcasts room_attention{room,lastTurnEnd|null} to device-level viewer connections (whitelisted fields only: room and kind/at, never message text or titles); clients with inbox.read clear the exact visible result, legacy viewers clear on subscribe. Reading on one client marks the turn read on all. UI RoomTurnTracker remains the real-time edge engine; this channel only seeds recovery across refreshes/reconnects and merges with existing tracker records per room (first-seen wins)",
    "prefs.sync": "Cross-device preference sync (R4-1): syncs mobileNav and the five legacy shared appearance fields {theme, chrome, font, size, mono} (faces/color are internal skin details; completionSound/queueSend are per-device behavior and excluded). Frames: prefs_set{subset, baseRev} (viewer->relay) / prefs_saved{rev, updatedAt, persisted?:false} (relay->sender receipt, persisted:false indicates a pending disk retry) / prefs_changed{subset, rev, updatedAt} (relay->other viewers on the same account, not echoed to sender); auth_result adds snapshot field prefs{subset, rev, updatedAt} | null. Conflict rule is LWW: relay maintains a per-account monotonic rev and resolves by arrival order (client clocks are ignored); a stale baseRev is not rejected, but the sender must align locally to the returned rev. Per-account relay storage (in-memory plus small file persistence, retrying the latest in-memory revision after temporary disk failures). Viewers that do not declare prefs.sync never receive prefs_changed and auth_result omits prefs (only new surface is stripped)",
    "prefs.confirm": "With prefs.sync, include id (1-64 ASCII letters, digits, _ or -) in prefs_set. Its prefs_saved receipt echoes id and the current subset. Receipts, snapshots and changes include navRev (revision of the last mobileNav change, 0 when absent) and optional navEdit (correlation id of that change). On an offline retry of mobileNav alone, expectedNavRev requires that revision. A mismatch returns the current snapshot with conflict:true without writing or broadcasting. Ordinary writes retain arrival order. No snapshot during temporary read failure. Recovery emits prefs_changed, including an empty snapshot if the file is absent.",
    "sync.v3": "Local channel supports room_registered / sync / snapshot{mode:append} alignment. A room_registered with historyIncomplete:true requests a fresh full snapshot for the in-memory view even when end anchors match. Each append uses base {rev,count,hash} from its last registration. A missing or stale revision refuses the page without requesting a replacement. Optional sync.requestId is 32 lowercase hex digits and is echoed by room_registered only to the requesting writer. Compare the returned generation, count and anchors before sending another page. A truncated snapshot can seed a nonempty tail on a new room or extend a verified overlap. A missing range, an empty partial response, or a partial append fails with history_conflict and never changes history. A migration cannot contain a truncated history or fewer messages than the current mirror.",
    "health": "viewer port exposes GET /healthz",
    "dialog.respond": "Dialog response (O2, takeover semantics): takeover engages when dialogRemoteAnswer is on AND at least one viewer is online in the room (if either is false, falls back to O1 passthrough on the host dialog, fail-open). Frames: dialog_open{...,answerable:true} (present on takeover) / dialog_answer{dialogId,action:allow|submit|deny,value?,values?,note?} (viewer->relay->bridge, first answer wins: first arrival resolves, late arrivals get dialog_gone; values is only for kind=multiselect and mutually exclusive with value, see dialog.multiselect) / dialog_close{dialogId,outcome,reason:answered|denied|timeout|aborted,note?} (broadcast to all clients after resolution to dismiss) / dialog_gate{hasViewers} (relay->bridge: pushed when room viewer count toggles 0<-> >0, resent on bridge reconnect) / dialog_answer_switch{enabled} (UI->relay->bridge: switch update held in bridge memory only, defaults to off on restart, re-sent by relay on bridge reconnect from stored value) / dialog_answer_result{aid,dialogId,ok,code?} (bridge->relay->answering viewer receipt channel) / dialog_claim{dialogId} (optional intent hint: lets other clients show answering state without conferring answer authority; flow not implemented in phase 1). Deny reason is broadcast on the frame for UI display only and is not returned to the model (outside the resolve value domain). Co-routed switch frames (UI->relay->bridge: relay stores current value and re-sends on bridge reconnect; bridge holds in memory only and resets to default on restart): ask_user_switch{enabled} (G1 ask_user tool toggle) / approval_gate_switch{enabled,tier?,tools?} (G2 tool execution approval gate: tier in high-risk|all-non-readonly|list, tools is an allowlist array of tool names, adopted by the bridge only when valid).",
    "dialog.multiselect": "Multiselect dialog (G3, additive to dialog.respond): dialog_open.kind adds multiselect with options (reusing dialogOptionsMax/dialogOptionChars limits) and minSelect?/maxSelect? (defaulting to minSelect=1 and maxSelect=options length, clamped when framed by the bridge); answers reuse dialog_answer with values?: string[] (mutually exclusive with value), where the bridge strips forged values against the options table, deduplicates, and checks min/maxSelect, returning bad_args without settling the dialog on failure (card stays open for correction and resubmission). answerable is sent only to viewers declaring both dialog.respond and dialog.multiselect: clients without this cap receive a read-only card with answerable stripped (A-6 gating across live, replay, and waiting summary surfaces), and their dialog_answer for multiselect slots always returns dialog_gone. Bridge producer is the ask_user tool directly (not ctx.ui, since pi has no multiselect dialog); when gating fails or control returns to the host, falls back to sequential confirm prompts using the existing dialog kinds. Older bridges never emit multiselect frames and remain compatible. No new limits added (reuses dialog* entries)",
    "dialog.observe": "Dialog observation frames (O1): dialog_open{dialogId,kind,title,options,message,placeholder,prefill,timeout,startedAt} / dialog_close{dialogId,outcome}; extension UI state frames ext_status{statuses,widgets,title,working,tap,switches} and ext_notify{message,level}. switches carries the device's authoritative switch state {dialogRemoteAnswer, approvalGate{enabled,tier}, askUserEnabled}: switches are owned by the device, so viewers do not push local saved values on connect/join and instead adopt switches first, sending updates only on explicit user changes (dialog_answer_switch / approval_gate_switch / ask_user_switch); the bridge resends a full snapshot on switch changes and after room registration (post room_registered), and the relay preserves it during cache replay; when relay cache is empty and the room is online, the relay may send ext_status_request{room} to the bridge (throttled per room; legacy bridges ignore unknown frames with no behavior change). Truncation follows the dialog*/extNotify*/widget*/status* entries in limits. Sealed form (enc room with device declaring crypto.dialog): dialog_open text fields are carried in textEnc/titleEnc envelopes (plaintext fields omitted), ext_notify message is carried in messageEnc, and ui_prompt_start / ui_prompt_end title is carried in titleEnc; see crypto.dialog",
    "room.activity": "Recent room event summary (design D section 2.3): relay tracks lastEvent{type,toolName?,at} per room alongside the local event exit (recording only whitelisted types turn_start/agent_start/message_update/tool_execution_start/compaction_start; toolName keeps only tool name metadata with no body or arguments; cleared when agent_settled fires); room_list entries include lastEvent (null when none) only for connections declaring this cap, stripped by roomsViewFor for legacy clients; no new broadcast frame is introduced, as lastEvent piggybacks on room_list (refreshed on busy/roster broadcasts). The UI derives busy status phrases from it, separate from lastTurnEnd (room.attention): lastEvent tracks in-progress activity, lastTurnEnd tracks unread settlement",
    "room.dialogs": "Room waiting summary (P9 A): room_list entries (including auth_result.rooms and list_rooms replies) include waiting[] and waitingPrompt for connections declaring this cap; waiting holds only dialogId/kind/title/startedAt/timeout/answerable (no options/message/prefill) and is always empty for offline rooms; waitingPrompt is the legacy single-slot ui_prompt fallback meaningful only when waiting is empty; on summary change, broadcasts room_waiting{room,waiting,waitingPrompt} to device-level viewer connections (full state per frame, not filtered by subscription, same audience as room_attention)",
    "inbox.read": "Clients with room.inbox, inbox.dismiss and inbox.read keep unread results across subscriptions. After showing the current turn, inbox_dismiss with seenIn equal to the subscribed room ID acknowledges only the exact turn key and timestamp. A background reconnect, home screen, or request for a different room does not mark the turn read. Older clients retain mark-on-subscribe.",
    "inbox.dismiss": "Alongside room.inbox, clients with this capability send inbox_dismiss with id, key and expectedAt matching the reminder. The relay acknowledges after saving removal or if the item is already absent. A newer reminder stays visible (queue_conflict), waiting items require answers (queue_locked), and failed writes keep the item available for retry (server_error).",
    "room.inbox": "Global pending inbox ledger (design D section 1): relay maintains a per-account ledger storing metadata only (key/roomId/deviceId/kind/subkind/dialogKind/title<=120/answerable/at, never options/message/prefill bodies; persisted to data/accounts/<safeKey>/inbox.json so unread items survive relay restarts); sources include dialog lifecycle, ui_prompt fallback, questions, schedule alerts and turn settlements. User-only, empty and aborted turns do not count as completed; frames: auth_result and room_list attach inbox: InboxEntry[] (full pending snapshot) for connections declaring this cap, ledger changes broadcast inbox_update{upserts, removed} to device-level viewer connections (same audience as room_waiting, not subscription-filtered), and inbox_dismiss{key} (viewer->relay local command) clears only done/error entries while rejecting waiting entries; undeclared clients never receive new fields or frames (zero change to existing surface). During recovery, waiting entries not reconfirmed by room replay transition to gone(stale), while unread turn entries survive restarts",
    "schedule.stop": "Viewers declaring schedule.stop can stop future intervals during dispatch. A repeated schedule_cancel for a retained canceled timer returns its stored status. The current run can remain deliveryPending and must be canceled separately in the host queue. A dispatched one-shot cannot be withdrawn with schedule_cancel. Schedule entries expose dispatching while the host has not acknowledged, and lastDelivery delivered or canceled after a terminal receipt.",
    "schedule.createKey": "The relay accepts an optional creationKey (1-64 ASCII letters, digits, _ or -) on schedule_create. While the schedule is retained, an identical retry on the same account, device and room returns its current status, even after relay restart or cancellation. Different targets or settings for the same account and key are rejected. The key is persisted with the schedule and omitted from all viewer responses.",
    "room.storage": "Viewers requesting this capability receive writePending:true on room list entries when a transcript append or file sync needs a retry. A writePending entry may also carry writeConflict:true when an active transcript was removed or replaced. Never send a local path as the reason. Successful recovery clears both flags. A room with unreadable history has historyIncomplete:true in the roster and snapshot. Existing transcript files are preserved, new content is kept only in memory, and incremental history requests receive a truncated full view. Existing dropped and fileCapped fields still describe lost records and capacity limits. The optional receiptState is pending while delivery receipts need a write retry and unavailable while stored receipts cannot be verified. It clears after recovery and is independent of transcript storage.",
    "room.schedule": "Scheduled/heartbeat prompts (design D section 3): schedule table is owned by the relay (persisted per-account to data/accounts/<safeKey>/schedules.json via tmp+fsync+rename, 0600; on restart, relay restores all armed entries and computes nextAt, scanning on a coarse 5-second tick); frames: schedule_create{roomId,creationKey?,text,segment:steer|follow_up,kind:once|every,at?|intervalMs?,maxFires?,expireAt?} / schedule_cancel{scheduleId} / schedule_list{roomId} (all three are viewer->relay local commands answered via ack, never forwarded to the bridge; scheduleId is its own field rather than occupying the frame id receipt slot); room_list entries include schedules: ScheduleEntry[] (all armed plus retired/failed within 24h) for connections declaring this cap, and changes broadcast schedule_update{room,schedules} (full replacement per room, same audience rule as room_waiting); ScheduleEntry={id:sch_<rand>,accountId,roomId,deviceId,textPreview,hasText,segment,kind,at?/intervalMs?,nextAt,firedCount,maxFires?,expireAt,state:armed|retired|failed,retireReason?:canceled|session_ended|expired|max_fires|missed|delivery_failed|confirmed_late,createdAt,stateAt,lastFiredAt?,lastError?,deliveryPending?:true,deliveryUnknown?:true}. A failed create or cancel write returns server_error. A failed cancellation pauses dispatch locally while the relay retries persistence. A queued or started prompt may set deliveryPending until injection is confirmed. While armed, no additional copies are dispatched. If a tick was missed while pending, the interval restarts one interval after confirmation or explicit cancellation of the queued run. A retired timer never restarts. Stopping the timer does not withdraw a prompt already in the host queue. A matching remote_message_delivered clears the flag and a matching remote_message_failed marks the entry failed. A prompt still awaiting a receipt after 10 minutes stops the timer and reports deliveryUnknown. A later matching confirmation corrects its count and clears the alert without restarting stopped intervals. A firing interrupted before its outcome is saved is not automatically repeated. Firing dispatches a normal prompt{message,streamingBehavior:steer|followUp,cid:sch_<id>_<tick>} over the existing command channel (always specifies a lane, queues without interrupting; queue entries carry cid so queue cards can label the source tick); stop conditions: manual cancel / explicit session end or branch reset (a temporary disconnect, idle sweep or relay restart does not end a device-bound schedule) / delivery failure (command ack failure, remote_message_failed matched by cid, or full queue busy -- both once and every stop and record an error entry sched:<id> in the inbox ledger) / maxFires / expireAt (API default createdAt+24h. The UI sets an explicit one-time deadline one millisecond past the grace interval. The earlier of the missed window or explicit expiry determines the result after a long outage); offline rules: once gets a 15-minute grace window from original at before expiring (missed + inbox alert), while every skips missed ticks and resumes at recovery time + intervalMs; every advances on schedule as nextAt=max(now,prevTick)+intervalMs without catching up; phase 1 supports plain text only (creating with images is rejected with bad_args); limits are defined in the schedule* entries under limits",
    "mcp.settings": "Read one global or registered project scope with mcp.servers and a current accessRevision. Write one entry with mcp.update using ifRevision and an idempotency key. Commands, addresses, arguments and credentials are write-only in a bound content-key envelope. Reports describe configuration, never inferred connection state. Runtime tool namespaces are available on request from live rooms.",
    "profile.settings": "Read device defaults or one registered project with profile.read. Save one scope with profile.update, ifRevision and a fresh idempotencyKey. Settings never depend on selecting a Pi room. A profile update invalidates other open settings pages.",
    "session.content": "sessions.searchContent explicitly requests a bounded page of user and assistant text matches from an attached computer. Both directions use sealed content when required. The relay stores neither queries nor results.",
    "session.batch": "Only the registered computer publishes its session catalog. Each receipt confirms one generation, sequence and batch ID. A complete scan with at least 256 records may revalidate an exact acknowledged baseline. A session_catalog_patch replaces up to 64 existing records atomically. A missing proof requires a full upload at the same sequence. A partial scan never proves removal. A larger complete observation can use ordered inventory pages. Each independent transaction is full and truncated with batch count 1. Only the final confirmed page can return an inventory digest. Bind its subsequent checks and patches to presence:true, retaining the normal frame and transaction limits.",
    "session.changes": "sessions.list with ifRevision and loaded may return the bounded positional changes to a known raw window. An unknown base returns a page. A client validates positions and identities before publishing the window.",
    "session.search": "sessions.search scans literal terms in titles, canonical working directories and unsealed first-message previews. A cursor starts at the first unread raw row. Continue a sparse search with its own cursor, independent from list paging.",
    "session.pages": "sessions.list starts or continues a revisioned page, or revalidates a known revision. The kind is page, changes or unchanged. A stale_cursor requires starting over. A busy connection can recommend the nextReadAfterMs before reading another page.",
    "session.resync": "An attach rescan asks the sole catalog writer to re-observe current files. The sender waits for every commit receipt before changing its observation baseline.",
    "session.launch": "On a new directory launch the device may return a temporary launchId with the start result. A matching Pi extension echoes it on its first session registration and reconnects. Online room entries carry this ID in memory only. Match device, directory, launchId and any reported room ID before sending a first message. A start result can also include tmuxSession for the user to inspect a prompt on the host. Validate the name before showing a local attach command. The name alone never confirms readiness.",
    "session.preview-status": "sessions.preview sends an initial result followed by correlated updates for the selected session. The states are loading, unavailable and ready. Cancel by request ID and operation.",
    "session.preview": "A single selected file preview is read on demand without launching Pi. The host echoes the selected fileRevision and previewId. The relay sets requireSealed on every request. Both endpoints check their permission to read before exposing any content. Viewers share a host read until the final cancellation.",
    "session.cleanup": "sessions.check queries up to 200 owned session IDs and always completes with removed, restored and pending arrays or a typed error. Absence is not confirmation of deletion.",
    "session.purge": "Post-delete server copy purge (P9 B): once the device confirms deletion succeeded, the relay removes all copies of that session (offline room in roster, in-memory and on-disk transcripts, session store content, leaving only a minimal tombstone in the index) and broadcasts session_removed{deviceId,ids} to all online viewers declaring this cap",
    "session.files": "Device-level session file commands (P9 B, declared by attach): attach can execute delete_session by sessionId across the device's entire session root directory, returning data{status:deleted|already_deleted,method:trash|unlink|null} on success",
    "session.file_ops": "Device-level unloaded session file ops (declared by attach): rename_session_file / export_session_file / fork_session_file can reach the device connection directly when no extension room is active or no room for the target project is online",
    "fs.browse": "Device folder browsing (P9 C, declared by attach): attach can execute list_dirs{path?,showHidden?,after?}, returning directory names inside allowed roots with data{root,path,parent,entries,truncated,nextAfter?}. Each page is capped at dirListMax. When nextAfter is present, request the same path and showHidden value with after set to that last name. Earlier clients and devices retain first-page behavior.",
    "device.ops": "On devices advertising device.ops, get_pi_update_info and get_operation_status are read-only. harness_restart, update_pi, restart_host and update_components are addressed to deviceId and return acceptance only. When operationStatusById is true, pass the returned operationId to get_operation_status and match both ID and kind. operationUnavailable means the outcome is unknown. For update_pi send expectedVersion to confirm a specific release. A change is refused with update_version_changed. A completed installation can report installedVersion and result {restarted, failed} separately from the overall status. Use supervised and launchedPiCount from the update-info reply when a room supplies the diagnostic reply.",
    "agent.state": "agent_state full-snapshot event capability bit (reserved for subagent pill: protocol and channel ready ahead of any producer)",
    "usage.cancel": "The final cancelled usage.get request withdraws the active scan. A cancelled or late response cannot populate the aggregate cache.",
    "usage.activity.v1": "usage.get returns validated aggregate counters and snapshotId. A matching ifSnapshotId permits unchanged:true after checking access. Forced reads return a full report when available. No message bodies, paths, titles, provider keys or prices are allowed.",
    "viewer.live-replay": "After skipped streaming updates, repair the current visible reply without fetching history. In an encrypted room, the relay also requests one bounded preview on an active subscription, including delta subscriptions. The host responds to live_preview_request{room,requestId} with live_preview_result{room,requestId,ok,message?,partial?}. A successful reply contains a sealed pending assistant message at the last published character. Only still-subscribed waiters receive room_event.live_preview{resume:true,message,partial?}. A final event, generation change or disconnect invalidates pending previews. No ciphertext stream is concatenated or persisted.",
    "viewer.controllers": "Online remote controller roster and deployment access origins (v2.2.2): relay tracks all authenticated remote controller connections for the current account (Web / Phone / Tablet, native Android/iOS App or browser, platform/browser summary, connected time, current session, and self flag, excluding IPs and tokens), and aggregates reachable deployment origins (publicUrl / live temporary tunnel URL / LAN IPs, filtering out fake 198.18.0.0/15 IPs); viewers fetch the full snapshot controllers_state{controllers,counts,access} via controllers_get, and connections declaring this cap receive live controllers_update pushes when controllers connect/disconnect or tunnel origins change, powering the Pi remote controller list and Add Controller QR code on web/App Devices pages",
    "crypto.auth": "Device/viewer identity (encryption foundation, design A section 3; both phase 1 device-side and phase 2 viewer-side implemented): once declared, pair/pair_request may carry keys{signPub, boxPub, pop} to register device public keys (device signing key DIK is Ed25519, box key is P-256; length caps in limits signPubKeyBytes/boxPubKeyBytes; pop signs the bare pairing code), and QR check digits bind the handshake transcript (SAS v2); local channel auth with keyFp+clientNonce runs challenge-signature: relay sends auth_challenge{nonce, expiresAt} (nonce length in authNonceBytes), peer replies auth_response{sig} (signing input concatenates domain string pi-remote-auth-v1, identity id, and both nonces; signature cap in signatureMaxBytes), reusing auth_failed/device_revoked/device_mismatch without new error codes; viewer identity (phase 2): both VIK and VBK are P-256 (spki cap uses boxPubKeyBytes; signPubKeyBytes=44 is Ed25519 spki length and does not apply to viewers); new frame viewer_register{viewerId, name?, signPub, boxPub (or keys{signPub, boxPub}), admin?} passes the admin gate to register viewer public keys in viewers.jsonl (re-keying an active unrevoked viewerId is rejected until viewer_revoke runs; a revoked signing key may not be re-registered under the same viewerId), returning ack data {viewerId, keyFp, admin}; viewer channel auth with viewerId+keyFp+clientNonce uses the same challenge-signature flow (identity id is viewerId, VIK verified with ECDSA P-256/SHA-256 in IEEE P1363 encoding), adding auth:\"key\", viewerId and the current viewerAdmin boolean to auth_result. A saved role change sends an update with op viewer.access only to the active connections of that account and viewer; viewers without roster keys may still sign in with viewerToken (auth:\"token\", existing auth_result surface byte-identical), though token auth never grants admin privileges; admin frames (pair_create/pair_approve/device_revoke/viewer_revoke/list_viewers) pass a dual-track admin gate: either adminToken or adminSig. adminSig is produced by an active, unrevoked, admin:true VIK signing utf8(\"pi-remote-admin-v1\") || utf8(frame type) || utf8(canonical JSON), where canonical JSON serializes the frame minus adminSig/adminToken/type/id with recursively sorted object keys, preserved array order, and no whitespace (id is a transport correlation handle stamped after signing and excluded from management intent); signature is ECDSA P-256/SHA-256, IEEE P1363 (r||s), base64; a signed request requires adminBy equal to the authenticated viewer ID, adminTs within five minutes of relay time, and a new adminNonce of 8 to 128 characters. A management request cannot combine a token and a signature; invalid signatures fail like missing adminToken with ack code=admin_required; new frame list_viewers (admin gate) replies viewer_list{viewers:[{viewerId, name, keyFp, admin, createdAt, revokedAt, online}]}; viewer_revoke{viewerId} (admin gate) records revokedAt on the roster row and disconnects all key connections for that viewer, returning ack data {closed, ackRotationRequired:true, hint} -- revocation cuts off access only, since the revoked viewer still holds an ACK copy, so cryptographic removal requires rotating and redistributing the ACK to retained clients; auth_result on key connections adds ackFp (the account's agreed content key fingerprint, contentKeyFpChars hex chars, or null when unknown/diverged) for client reconciliation; new frame ack_report{ackFp} lets keyed clients report their ACK fingerprint after auth (relay stores fingerprints only in memory and never touches the ACK itself), sending error code=key_mismatch with conflicting ackFps whenever reported fingerprints diverge and clearing automatically once they agree; new frames content_key_request/content_key_grant route wrapped ACK delivery by fingerprint (passthrough only, never persisted, wrapped cap in wrappedKeyMaxBytes): keyed viewers and devices act as mutual peers, and relay forcibly stamps from (sender keyFp) and fromBoxPub (sender roster box public key) on forward while ignoring sender-supplied values; new frame key_update rotates registration signed by the old DIK; device roster rows may carry keys{sign{alg,pub,addedAt,revokedAt?}, box{alg,pub}} and prevKeyFps[], while viewer rows live in viewers.jsonl (public keys only); key-mode pair_result includes keyRegistered:true and hasKeyHolder (boolean indicating whether another device on this account already had an active registered public key prior to this registration, acting as a proxy signal for an existing key holder since relay never holds the ACK itself; devices use this to avoid generating a conflicting ACK and instead fetch via content_key_request once online; token-mode pair_result omits hasKeyHolder); pair_approve may carry contentKeyGrant, shape-checked and forwarded verbatim into pair_result without parsing or persistence",
    "crypto.content": "All authenticated v5 rosters indicate enc:0|1. A key-authenticated host first reports its account key fingerprint. A room_register without key metadata reserves a writer and returns a room_registered anchor with keyPending:true, msgCount, enc and existing keyInfo{ackFp,rckWrap} when encrypted. No viewer writes or host events are allowed until activation. Confirm exactly the stored key pointer after opening the room key, or declare a fresh pointer on a verified empty room. Existing plaintext history changes only by verified snapshot migration. Echoing an incorrect wrap is refused even with the same account fingerprint. An incomplete history is never a fresh room. Only crypto.content peers may send or receive sealed content. In an encrypted room, message bodies use {enc:1, role, h, ct} with h the HMAC-SHA256 of the canonical message and ct the base64 nonce, AES-256-GCM ciphertext and tag under the room key. Commands listed in sealedRoomCommands use {enc:1,binding,ct,cid?} to protect all arguments and successful results with the room key, including images and queue edits. Request payloads bind type=room.command, command, room, dedupeKey, binding, expected session fields and args. Result payloads bind type=room.result, command, room, binding and data. Only a protocol error code crosses on failure. The relay stores no content keys. A keyed writer migrating an existing plaintext history receives room_registered.migrationSource {rev,seq,count,nonce,hints} or migrationBlocked:true. Both ends independently hash the UTF-8 string pi-remote-migration-source-v1 followed by LF, room, LF, rev, LF, nonce, LF, and then canonical JSON plus LF for each original message in order. The writer supplies the lowercase SHA-256 hex sourceDigest in the migration trailer. A single frame uses {msgCount,lastHash,sourceDigest}. A paged writer sends snapshot.migration {id,baseRev,index,from,total,lastHash,final,sourceDigest} with a fixed key declaration and one nonempty page of sealed messages. Pages start at index and from zero and advance only on migration_progress {room,id,index,landed,lastHash}. No page replaces history until the final migration_result {room,id,ok,msgCount?,lastHash?,reason?}. A cancellation via migration_cancel {room,id}, ownership change, stale source, invalid sequence, idle expiry or storage limit discards uncommitted changes.",
    "crypto.dialog": "Interactive text encryption ((b+); depends on crypto.content): in enc rooms, devices declaring this cap seal dialog_open text fields (title/options/message/placeholder/prefill) into textEnc (RCK envelope {enc:1,ct}) and title separately into titleEnc (ACK envelope {enc:1,ct}), seal ui_prompt_start and ui_prompt_end titles into titleEnc (ACK envelope; both frames carry title symmetrically), and seal ext_notify message into messageEnc (RCK envelope {enc:1,ct}); structural fields (dialogId/kind/startedAt/timeout/minSelect/maxSelect/optionsTotal/answerable) remain plaintext on the frame; relay checks only envelope shape and length (limits dialogTextEncMax/dialogTitleEncMax/extNotifyEncMax), storing/forwarding/replaying verbatim while dropping any co-occurring plaintext text fields on sealed frames (without rejecting the dialog itself); waiting summaries (room_waiting and room_list waiting/waitingPrompt) and inbox ledger entries carry only titleEnc's ct string (limit inboxTitleEncMax) with no plaintext title, and inbox ask subkind entries (entry point ready, no producer yet) reserve titleEnc the same way; answer text self-negotiates with the prompt form: dialog_answer for sealed slots accepts only valueEnc/valuesEnc/noteEnc (ct strings decrypted by the bridge under the room's RCK before normal resolution), while any *Enc field on a plaintext slot or any plaintext value/values/note on a sealed slot returns bad_args without forwarding; dialog_close noteEnc is passed through verbatim from the answer noteEnc with relay checking only shape and length (replacing plaintext sanitization); viewers without this cap receive a degraded read-only card for sealed dialogs (textEnc/titleEnc and answerable stripped, structural fields only), with titleEnc and sealed answerable stripped from waiting summaries and inbox entries; plaintext rooms, legacy devices, and legacy relays behave identically byte-for-byte; ext_status text is outside this cap ((b++) candidate)",
    "shell.input": "An interactive session issues a fresh inputId per shell_open, including reuse. Each shell_input and its acknowledgement carry the same shellId, inputId and positive seq starting at 1. Only the next sequence may reach stdin. An encrypted session carries a room-key AES-GCM ct of {type:'shell.input',room,shellId,inputId,seq,data}. An initial bufferEnc wraps {type:'shell.buffer',room,shellId,inputId,seq,data}, including the empty buffer. Encrypted shell_output ct wraps {type:'shell.output',room,shellId,seq,data}. The output sequence and the input sequence are independent."
  },
  "errors": {
    "auth_failed": {
      "message": "Authentication failed",
      "retryable": false
    },
    "auth_timeout": {
      "message": "Authentication timed out",
      "retryable": true
    },
    "bad_json": {
      "message": "Not valid JSON",
      "retryable": false
    },
    "bad_args": {
      "message": "Invalid arguments",
      "retryable": false
    },
    "binary_not_allowed": {
      "message": "Only JSON text frames are accepted",
      "retryable": false
    },
    "payload_too_large": {
      "message": "Frame is too large",
      "retryable": false
    },
    "rate_limited": {
      "message": "Too many requests. Please try again later.",
      "retryable": true
    },
    "unknown_type": {
      "message": "Unrecognized frame type",
      "retryable": false
    },
    "unknown_command": {
      "message": "Unrecognized command",
      "retryable": false
    },
    "unsupported": {
      "message": "This operation is not supported in the current version",
      "retryable": false
    },
    "no_room": {
      "message": "Session not found",
      "retryable": false
    },
    "room_full": {
      "message": "This session has reached the maximum number of viewers",
      "retryable": true
    },
    "room_offline": {
      "message": "Local pi is not connected",
      "retryable": true
    },
    "session_switched": {
      "message": "Target session changed; operation was not executed",
      "retryable": false
    },
    "busy": {
      "message": "Session is busy",
      "retryable": true
    },
    "compacting": {
      "message": "pi is compacting context",
      "retryable": true
    },
    "no_model": {
      "message": "No model selected in pi",
      "retryable": false
    },
    "not_ready": {
      "message": "Host is not ready yet",
      "retryable": true
    },
    "queue_timeout": {
      "message": "Queue timed out; command was not executed",
      "retryable": true
    },
    "queue_locked": {
      "message": "This message has already been injected into pi and cannot be edited or canceled",
      "retryable": false
    },
    "queue_conflict": {
      "message": "This pending message has been modified by another client. Reload the full text before editing.",
      "retryable": true
    },
    "dialog_claimed": {
      "message": "Dialog has already been handled; this response was ignored",
      "retryable": false
    },
    "dialog_gone": {
      "message": "Dialog closed or timed out",
      "retryable": false
    },
    "timeout": {
      "message": "Timed out",
      "retryable": true
    },
    "not_found": {
      "message": "Target not found",
      "retryable": false
    },
    "stale_cursor": {
      "message": "The session list changed. Refresh it before loading older sessions.",
      "retryable": true
    },
    "no_device": {
      "message": "This device has never connected",
      "retryable": false
    },
    "device_offline": {
      "message": "Device not connected: open the attach window on your computer first",
      "retryable": true
    },
    "device_no_active_session": {
      "message": "This device has no running sessions. Start or create one first.",
      "retryable": false
    },
    "cleanup_pending": {
      "message": "The session was removed on the host. Relay cleanup is pending and will retry automatically.",
      "retryable": false
    },
    "session_not_found": {
      "message": "This session does not exist on this device",
      "retryable": false
    },
    "cwd_not_allowed": {
      "message": "This directory isn't on this device's allowlist",
      "retryable": false
    },
    "spawn_failed": {
      "message": "Failed to start local device",
      "retryable": true
    },
    "harness_busy": {
      "message": "Another session is starting. Please wait.",
      "retryable": true
    },
    "pair_invalid": {
      "message": "Invalid pairing code",
      "retryable": false
    },
    "pair_expired": {
      "message": "Pairing code expired. Please generate a new one",
      "retryable": false
    },
    "device_revoked": {
      "message": "This device has been revoked. Please pair again.",
      "retryable": false
    },
    "profile_mismatch": {
      "message": "This device belongs to a different personal profile. Check the relay account on this computer.",
      "retryable": false
    },
    "device_mismatch": {
      "message": "Device identity does not match token",
      "retryable": false
    },
    "offline": {
      "message": "Connection disconnected",
      "retryable": true
    },
    "result_unknown": {
      "message": "Connection interrupted; command result is unknown. Please verify before retrying.",
      "retryable": false
    },
    "session_running": {
      "message": "Session is running and can’t be deleted",
      "retryable": false
    },
    "session_outside_root": {
      "message": "This session is outside the folders shared by this computer.",
      "retryable": false
    },
    "device_update_required": {
      "message": "The attach window for this device needs updating",
      "retryable": false
    },
    "fs_outside_root": {
      "message": "Outside the allowed browsing area",
      "retryable": false
    },
    "fs_not_found": {
      "message": "Folder doesn't exist",
      "retryable": false
    },
    "fs_not_dir": {
      "message": "This is not a folder",
      "retryable": false
    },
    "fs_denied": {
      "message": "No permission to read this folder",
      "retryable": false
    },
    "browse_disabled": {
      "message": "Folder browsing is not enabled on this device",
      "retryable": false
    },
    "crypto_required": {
      "message": "This room is encrypted and requires a client with encryption support",
      "retryable": false
    },
    "key_mismatch": {
      "message": "Content key fingerprints do not match across clients on this account",
      "retryable": true
    },
    "internal": {
      "message": "Internal error",
      "retryable": true
    },
    "server_error": {
      "message": "Server error",
      "retryable": true
    },
    "unsupported_protocol": {
      "message": "Update all Pi Remote components to protocol 5 before connecting.",
      "retryable": false
    },
    "unknown_operation": {
      "message": "Unknown data operation.",
      "retryable": false
    },
    "admin_required": {
      "message": "Administrator access is required for this operation.",
      "retryable": false
    },
    "history_conflict": {
      "message": "History was kept. A partial snapshot cannot replace existing messages. Check the current branch before syncing again.",
      "retryable": false
    },
    "revision_conflict": {
      "message": "The selected version changed. Reload it and review your changes before continuing.",
      "retryable": false
    },
    "idempotency_conflict": {
      "message": "The same operation key was already used for a different change.",
      "retryable": false
    },
    "trash_unavailable": {
      "message": "The trash is unavailable. No file was deleted.",
      "retryable": false
    },
    "already_applied": {
      "message": "This change was saved. Reload the current settings.",
      "retryable": false
    },
    "invalid_response": {
      "message": "The computer returned incomplete or invalid data.",
      "retryable": false
    },
    "catalog_unavailable": {
      "message": "The session index needs attention on the relay. Check storage and run the catalog check.",
      "retryable": false
    },
    "duplicate_request": {
      "message": "This request ID is already in use on this connection.",
      "retryable": false
    },
    "stale_generation": {
      "message": "The device connection has been replaced.",
      "retryable": false
    },
    "out_of_order": {
      "message": "The catalog sequence does not match the last committed change.",
      "retryable": true
    },
    "invalid_manifest": {
      "message": "The computer sent an invalid session catalog transaction.",
      "retryable": false
    },
    "credential_locked": {
      "message": "This credential must be managed on the computer.",
      "retryable": false
    },
    "model_in_use": {
      "message": "Select a different default model before editing this one.",
      "retryable": false
    },
    "provider_unavailable": {
      "message": "The provider could not return a usable model list.",
      "retryable": true
    },
    "provider_denied": {
      "message": "The model provider rejected the saved credentials.",
      "retryable": false
    },
    "upload_required": {
      "message": "Send the complete session catalog to confirm this change.",
      "retryable": false
    },
    "name_conflict": {
      "message": "A server already uses this name or tool namespace. Choose another name.",
      "retryable": false
    },
    "invalid_session_access": {
      "message": "Select all sessions or a valid list of exact project folders on the computer.",
      "retryable": false
    },
    "access_changed": {
      "message": "The shared projects changed. Refresh the computer and review the selected session.",
      "retryable": false
    }
  },
  "limits": {
    "sessionPageMax": 200,
    "sessionSearchChars": 100,
    "sessionMatchesMax": 40,
    "sessionScanMax": 8192,
    "sessionScanChars": 4194304,
    "sessionChangesMax": 100,
    "sessionWindowMax": 16384,
    "sessionPreviewWaitMs": 10000,
    "manifestPageBytes": 786432,
    "manifestBatchBytes": 8388608,
    "manifestBatchRows": 16384,
    "manifestBatchParts": 128,
    "inventoryRows": 262144,
    "inventoryParts": 16384,
    "cidMax": 64,
    "deviceNameMax": 64,
    "projectsMax": 64,
    "projectPathMax": 1024,
    "pairCodeLength": 8,
    "pairCodeAlphabet": "23456789ABCDEFGHJKLMNPQRSTUVWXYZ",
    "pairCodeTtlMs": 600000,
    "deviceTokenBytes": 32,
    "dialogOptionsMax": 20,
    "dialogOptionChars": 80,
    "dialogTextMax": 500,
    "dialogTitleMax": 120,
    "dialogSlotsMax": 8,
    "dialogNoteMax": 500,
    "dialogAnswerTimeoutMs": 120000,
    "dialogTextEncMax": 12288,
    "dialogTitleEncMax": 1024,
    "extNotifyMax": 2000,
    "extNotifyEncMax": 12288,
    "inboxTitleEncMax": 1024,
    "widgetLinesMax": 50,
    "widgetLineChars": 200,
    "statusTextMax": 200,
    "prefsSubsetMaxBytes": 2048,
    "scheduleMinIntervalMs": 60000,
    "scheduleTickMs": 5000,
    "scheduleOnceGraceMs": 900000,
    "scheduleDefaultExpireMs": 86400000,
    "scheduleRoomArmedMax": 10,
    "scheduleAccountArmedMax": 30,
    "scheduleTextMaxBytes": 1048576,
    "scheduleRetainMs": 86400000,
    "bodySearchQueryMin": 2,
    "bodySearchQueryMax": 100,
    "bodySearchFilesMax": 200,
    "bodySearchBytesMax": 67108864,
    "bodySearchDeadlineMs": 20000,
    "bodySearchEntryTextMax": 32768,
    "bodySearchMatchesPerSession": 50,
    "bodySearchSnippetsPerSession": 3,
    "bodySearchSnippetChars": 160,
    "bodySearchResultsMax": 20,
    "bodySearchLineMaxBytes": 4194304,
    "dirListMax": 500,
    "dirNameMax": 255,
    "browseRootsMax": 8,
    "usageDaysMax": 400,
    "usageModelsMax": 8,
    "usageSnapshotMaxBytes": 262144,
    "usageRequestTimeoutMs": 8000,
    "signPubKeyBytes": 44,
    "boxPubKeyBytes": 128,
    "signatureMaxBytes": 128,
    "wrappedKeyMaxBytes": 512,
    "authNonceBytes": 32,
    "contentKeyFpChars": 16,
    "modelPageMax": 100,
    "modelImportMax": 200,
    "modelDataBytes": 262144,
    "catalogReplacements": 64,
    "catalogPatchBytes": 98304,
    "catalogMinCheck": 256,
    "roomCommandBytes": 8388608,
    "roomCommandCtMax": 11534336,
    "sealedQueueCtMax": 262144,
    "livePreviewCtMax": 262144,
    "messageDeliveryCtMax": 2048,
    "messageDeliveryBytes": 1024,
    "migrationHintBytes": 262144,
    "migrationMaxPages": 4096,
    "migrationMaxMessages": 200000,
    "migrationMaxBytes": 268435456,
    "migrationPageBytes": 12582912,
    "migrationIdleMs": 90000,
    "migrationSourceMs": 75000,
    "shellInputChars": 65536,
    "shellPacketCtMax": 1048576
  },
  "commands": {
    "room": {
      "read": [
        "export_session",
        "get_active_tools",
        "get_all_tools",
        "get_approval_policy",
        "get_available_models",
        "get_available_thinking_levels",
        "get_children",
        "get_commands",
        "get_context_usage",
        "get_entries",
        "get_entry",
        "get_file",
        "get_flags",
        "get_fork_messages",
        "get_git_branch",
        "get_host_diag",
        "get_image",
        "get_labels",
        "get_last_assistant_text",
        "get_mcp_runtime",
        "get_messages",
        "get_projection",
        "get_routing",
        "get_scoped_models",
        "get_session_stats",
        "get_state",
        "get_system_prompt",
        "get_tree",
        "queue_get"
      ],
      "write": [
        "abort",
        "abort_bash",
        "bash",
        "clone",
        "compact",
        "follow_up",
        "fork",
        "navigate_tree",
        "new_session",
        "prompt",
        "queue_cancel",
        "queue_edit",
        "queue_send",
        "regenerate",
        "set_active_tools",
        "set_approval_policy",
        "set_model",
        "set_session_name",
        "set_thinking_level",
        "shell_close",
        "shell_input",
        "shell_open",
        "shell_resize",
        "steer",
        "switch_session"
      ],
      "admin": [
        "set_active_tools",
        "set_approval_policy"
      ]
    },
    "device": {
      "read": [
        "get_file",
        "get_host_diag",
        "get_operation_status",
        "get_pi_update_info",
        "get_prevent_sleep",
        "list_dirs"
      ],
      "write": [
        "harness_start"
      ],
      "admin": [
        "harness_restart",
        "restart_host",
        "set_prevent_sleep",
        "update_components",
        "update_pi"
      ]
    }
  },
  "sealedRoomCommands": [
    "bash",
    "clone",
    "compact",
    "export_session",
    "follow_up",
    "fork",
    "get_active_tools",
    "get_all_tools",
    "get_approval_policy",
    "get_children",
    "get_entries",
    "get_entry",
    "get_fork_messages",
    "get_host_diag",
    "get_labels",
    "get_last_assistant_text",
    "get_messages",
    "get_projection",
    "get_system_prompt",
    "get_tree",
    "navigate_tree",
    "prompt",
    "queue_edit",
    "queue_get",
    "queue_send",
    "regenerate",
    "set_active_tools",
    "set_approval_policy",
    "steer"
  ]
} as const;
// @@PROTOCOL_END
export { PROTOCOL };

export const EXT_VERSION = "5.0.0";

/** Capabilities declared by this extension (keys of protocol/v5.json caps).
 *  dialog.observe: declared only because O1 observation frames (dialog_open/close, ext_status, ext_notify) are live;
 *  dialog.respond: declared only because O2 takeover (beginDialog/noteDialogAnswer) is implemented. */
export const CLIENT_CAPS = ["err.v5", "msg.receipts", "device.token", "room.label", "sync.v3", "dialog.observe", "dialog.respond", "crypto.content", "crypto.dialog", "shell.input"];

/** Failure of a remote command or injection: code comes from PROTOCOL.errors (unknown codes become internal). */
export class RemoteError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    const known = Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code);
    super(message || (known ? (PROTOCOL.errors as any)[code].message : code));
    this.code = known ? code : "internal";
  }
}

export function remoteErrorCode(e: any): string {
  const code = e && typeof e.code === "string" ? e.code : "";
  return code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code) ? code : "internal";
}

/** A valid client-generated id is mandatory on every incoming message command. */
export function validCid(v: any): string | undefined {
  return typeof v === "string" && v.length <= PROTOCOL.limits.cidMax && /^[A-Za-z0-9_-]+$/.test(v) ? v : undefined;
}

/** Select exactly one credential for the local connection. */
export function authFrame(env: any = process.env, platform: string = process.platform, keyAuth: any = null) {
  const frame: any = {
    type: "auth",
    role: "local",
    proto: PROTOCOL.proto,
    caps: CLIENT_CAPS,
    client: { kind: "extension", version: EXT_VERSION, platform: platformId(platform) },
  };
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  const deviceToken = String((env && env.PI_REMOTE_DEVICE_TOKEN) || "").trim();
  if (keyAuth) {
    frame.caps = [...CLIENT_CAPS, "crypto.auth"];
    frame.deviceId = keyAuth.deviceId;
    frame.keyFp = keyAuth.keyFp;
    frame.clientNonce = keyAuth.clientNonce;
  } else if (deviceId && deviceToken) {
    frame.deviceId = deviceId;
    frame.deviceToken = deviceToken;
  }
  const token = String((env && env.PI_REMOTE_TOKEN) || "").trim();
  if (!keyAuth && !frame.deviceToken && token) frame.token = token;
  return frame;
}

/** Preview cap for firstMessage in file operation results (SessionManager.list returns full text). */
export const FIRST_MESSAGE_MAX = 200;

/** Store the active Bridge on globalThis so module re-evaluation after session switch does not leak sockets. */
export const BRIDGE_KEY = Symbol.for("pi-remote-sync.bridge");

const SESSION_OPS = new Set(["new_session", "switch_session", "fork", "navigate_tree", "clone"]);

export const NAME_SCAN_FILES = 20;

// Maximum recent session files scanned by resolveSession name fallback (bounded read to protect TUI responsiveness).
/** Droppable events (streaming deltas / partial tool output): safe to drop under backpressure because message_end /
 *  tool_execution_end deliver authoritative state. Everything else is essential. */
export const DROPPABLE_FORWARD = new Set(["message_update", "tool_execution_update", "bash_execution_update", "provider_stream_event"]);

/** Event types that carry body content (Phase 3): when the relay rejects
 *  enc writes (crypto_required), or the room is key_stale / relay-encrypted
 *  without a usable key, these stop instead of falling back to plaintext;
 *  metadata-only frames keep flowing. */
export const BODY_EVENT_TYPES = new Set([
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "tool_call",
  "bash_execution_update",
  "user_bash",
  "before_agent_start",
  "turn_end",
  "entry_appended",
  "queue_update",
  "task_list_state",
  "remote_queue_state",
  "compaction_end",
  "session_compact",
  "provider_stream_event",
  "remote_message",
  "shell_output",
]);

/** Read-only commands: bypass the serial queue and execute immediately (so reads do not stall behind a 30s bash command).
 *  abort / abort_bash and interactive PTY terminal I/O (shell_*) must also bypass so compact/bash/regenerate cannot lock the terminal. */
export const IMMEDIATE_COMMANDS = new Set([
  "get_state", "get_messages", "get_entries", "get_all_tools", "get_available_models",
  "get_available_thinking_levels", "get_active_tools",
  "get_mcp_runtime", "get_system_prompt", "get_entry", "get_labels", "get_children", "get_routing", "get_flags",
  "export_session", "get_scoped_models", "get_last_assistant_text", "get_context_usage",
  "get_commands", "get_fork_messages", "get_tree", "get_git_branch", "get_projection", "get_session_stats",
  "get_file", "get_image", "get_host_diag", "queue_get", "queue_edit", "queue_cancel", "queue_send",
  "shell_open", "shell_input", "shell_resize", "shell_close",
  "abort", "abort_bash",
]);

/** Per-frame cap: relay local channel limit is 16 MB; leave 4 MB headroom to avoid disconnect loops. */
export const FRAME_MAX_BYTES = 12 * 1024 * 1024;

/** In-extension coalescing char cap for streaming text/thinking deltas (message_end carries authoritative text). */
export const STREAM_DELTA_MAX_CHARS = 256 * 1024;

/** Image omission threshold: base64 > 128 KB becomes {type:"image", mimeType, data:"", omitted:true, omittedBytes}. */
export const IMAGE_MAX_CHARS = 128 * 1024;

/** Single-frame cap for get_image base64 chars; larger images degrade to a compressed placeholder. Leaves 4 MB for JSON framing. */
export const IMAGE_RETURN_MAX_CHARS = FRAME_MAX_BYTES - 4 * 1024 * 1024;

/** Event projection: non-message top-level fields serialized above this size are summarized (e.g. turn_end.context). */
export const HEAVY_FIELD_CHARS = 16 * 1024;

/** Cumulative partial tool output forwards only this trailing slice; full output arrives in tool_execution_end. */
export const PARTIAL_TAIL_CHARS = 32 * 1024;

/** Coalescing windows for streaming deltas and partial tool updates. */
export const DELTA_COALESCE_MS = 25;

export const TOOL_UPDATE_COALESCE_MS = 120;

/**
 * Full list of pi events forwarded to the remote relay (contract: mirror local terminal 1:1 without dropping events).
 *
 * Sources:
 *   - Seven official event tables in docs/json.md (Agent and turn / Message / Tool execution / Queue and state /
 *     Compaction / Retry / RPC-only)
 *   - Lifecycle additions in docs/extensions.md: before_agent_start, agent_before_settle, provider_stream_event,
 *     context, context_with_system, user_bash, cache_warming_decision, mcp_servers_change, tool_call, tool_result
 *
 * Discipline: forward every event in order with payload projection (projectEvent):
 *   - message_update strips partial (matches official JSON/RPC wire output) and coalesces adjacent deltas over 25ms
 *   - Heavy O(session) fields (turn_end.context, context.messages, before_agent_start.systemPrompt) become summaries;
 *     use get_projection / get_system_prompt for full payloads
 *   - tool_execution_update partialResult coalesces by toolCallId (120ms) and keeps only the tail
 *   - Images > 128 KB become placeholders; system messages send metadata only
 *   - provider_stream_event is skipped unless PI_REMOTE_FORWARD_RAW=1
 * Backpressure protection in send(): drop droppable frames past 4 MB buffered; disconnect/reconnect past 16 MB total.
 * Observational handlers return undefined to pass through cleanly.
 */
export const FORWARD_EVENTS = [
  // -- Agent and turn lifecycle (docs/json.md + docs/extensions.md) --
  "before_agent_start",
  "agent_start", "agent_end", "agent_before_settle", "agent_settled",
  "turn_start", "turn_end",
  // -- Messages (message_update is delta, message_end is authoritative) --
  "message_start", "message_update", "message_end",
  // -- Tools (execution events + tool_call / tool_result hooks) --
  "tool_execution_start", "tool_execution_update", "tool_execution_end",
  "tool_call", "tool_result",
  // -- Provider raw stream / prompt and context transforms (read-only passthrough) --
  "provider_stream_event",
  "context", "context_with_system",
  "user_bash",
  "cache_warming_decision",
  // `input` is excluded here because it can mutate user text; raw input (with images) is handled separately.
  // -- Queue and state --
  "queue_update", "entry_appended", "session_info_changed", "thinking_level_changed",
  "mcp_servers_change",
  // -- Compaction (including threshold/overflow auto-compaction) --
  "compaction_start", "compaction_end",
  "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished",
  // -- Retries --
  "auto_retry_start", "auto_retry_end",
  // -- RPC / extension-level --
  "bash_execution_update", "extension_error",
  // -- Notification hooks (pi emits no wire event for model switches or tree jumps; read-only passthrough) --
  "model_select", "session_tree", "session_compact_failed",
  // pi 1.0.2: compaction_start / compaction_end stay on the session bus; extension runtime receives these two
  // and translates them to the frames the web UI listens for (returning undefined preserves compaction behavior).
  "session_before_compact", "session_compact",
  // -- Additional notification hooks --
  // thinking_level_select: fires alongside thinking_level_changed with previousLevel
  "thinking_level_select",
  // ui_prompt_start/end: observable cross-extension signal when any extension opens a dialog (kind/title only)
  "ui_prompt_start", "ui_prompt_end",
  // after_provider_response: provider health/rate-limit diagnostics with allowlisted headers
  "after_provider_response",
];

/**
 * Local lifecycle events handled only by the extension (never forwarded; payloads hold live ctx/config objects).
 */
export const INTERNAL_EVENTS = new Set(["session_start", "session_shutdown", "project_trust"]);

/**
 * Official pi RPC commands with no in-process extension equivalent: explicitly report unsupported.
 * profile.update changes the saved configuration on the target computer.
 */
export const RPC_UNSUPPORTED: Record<string, string> = {
  clear_queue: "pi provides no in-process API to clear the steer/followUp queues (read queue contents from queue_update events)",
  cycle_model: "No cycleModel API in the in-process extension surface (logic lives in AgentSession); cycle using get_available_models.available + set_model",
  cycle_thinking_level: "No cycleThinkingLevel API in the in-process extension surface; cycle using get_available_thinking_levels + set_thinking_level",
  set_steering_mode: "No live setter in the in-process extension surface; use profile.update to write steeringMode (takes effect after restart/reload)",
  set_follow_up_mode: "No live setter in the in-process extension surface; use profile.update to write followUpMode (takes effect after restart/reload)",
  set_auto_compaction: "No setter in the in-process extension surface; use profile.update to write compaction.enabled (takes effect after restart/reload)",
  set_auto_retry: "Auto-retry is a pi setting with no extension setter; profile.update does not expose retry.enabled",
  abort_retry: "No API in the extension surface to abort a retry",
  export_html: "No HTML export API in the extension surface (RPC mode only)",
};

export const BUSY_ON = new Set(["agent_start", "turn_start", "message_start"]);

export const RECONNECT_MIN = 1000;

export const RECONNECT_MAX = 20000;

/** Sleep/wake or Wi-Fi changes can leave a half-open socket without emitting close (global WebSocket lacks ping):
 *  reconnect immediately if a timer arrives > WAKE_GAP_MS late; send sync after IDLE_PROBE_MS idle and treat
 *  silence for PROBE_DEAD_MS as a dead connection. */
export const LIVENESS_TICK_MS = 10000;

export const WAKE_GAP_MS = 30000;

export const IDLE_PROBE_MS = 60000;

export const PROBE_DEAD_MS = 20000;

/** Deadline waiting for auth_result after connect so hung relays/blackholes do not stall unauthenticated sockets forever. */
export const AUTH_RESULT_TIMEOUT_MS = 15000;

/** Device platform identifier (room_register.platform, matching attach device_register): win32->windows, darwin->macos. */
export function platformId(platform: string = process.platform): string {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return String(platform || "unknown");
}
