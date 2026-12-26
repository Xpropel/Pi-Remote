// AUTO-GENERATED from extension/src/*.ts by scripts/build-extension.mjs — DO NOT EDIT DIRECTLY.
// Pi-Remote supports session.launch

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";

// ================ [source: extension/src/constants.ts] ================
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
 *   PI_REMOTE_PROJECTS        semicolon-separated project directories to scan for the session manifest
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

/** Paired device token (v4). Allows connecting without the shared TOKEN. */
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
  "proto": 4,
  "minProto": 3,
  "caps": {
    "err.v4": "All failures carry a code: ack.code / error.code / command_result.code are required",
    "command.lookup": "An authenticated viewer may set lookupOnly:true on command retries. Return a cached result or join a matching pending command, fail with result_unknown on a miss and never forward a new command to the host.",
    "msg.receipts": "Local channel. For a terminal remote_message_delivered, remote_message_failed or remote_message_canceled event with a valid cid, the relay replies message_receipt{room,cid,eventType} after saving the terminal receipt. A temporary write failure postpones acknowledgement. Until acknowledged, the extension retains only terminal metadata (up to 200 for 10 minutes). After authentication and same-room registration it can resend these metadata-only events with receiptReplay:true. Known finals are acknowledged without another live event. Prompts and commands are never replayed by this mechanism.",
    "msg.cid": "Remote messages carry a client id (cid): echo, delivery, failure and explicit queue cancellation (remote_message_canceled) correlate by cid. Snapshot finalFrames also accept disposition canceled. If receipt storage becomes readable after subscription, the relay sends delivery_receipts{room,finalFrames} with newly recovered metadata to subscribed msg.cid viewers. While previous outcomes cannot be read, a message with cid and no known result is refused with result_unknown. Before forwarding a viewer message, the relay saves a short-lived digest of its scoped cid to detect replays after restarts. An uncertain handoff never proves delivery. Repetition returns result_unknown unless the original command result can be replayed. Failure to reserve an unseen message returns busy without forwarding.",
    "device.token": "Device token: pairing code exchanges for a deviceToken; local channel authenticates per device",
    "device.pair-status": "For viewers declaring this capability pair_create returns a random pairRef independent of the secret code. Regenerating with replacePairRef retires the matching unused manual code only. The device roster includes pairRef for an active pairing so dialogs can correlate their own request across reconnects. paired includes unrevoked device keys and device tokens. An online key connection has auth=key.",
    "device.qr-link": "QR device linking (device-initiated, phone-approved): pre-auth frame pair_request{device:{id?,name,platform},deviceToken?} on the local channel generates a pairing code in the same table and TTL as pair_create and binds the entry to the requesting connection (entry extended with pending{ws,device,deviceToken?}; disconnecting deletes the code), replying pair_request_result{ok,code,expiresAt,checkDigits} (failure codes: bad_args/rate_limited); pair_lookup{code} on the viewer channel returns pair_lookup_result{name,platform,expiresAt,checkDigits,keyFp?,boxPub?} only for pending entries, returning error{code:pair_invalid|pair_expired} for missing/expired/non-pending codes while counting failures toward source-based pairing rate limits; pair_approve{code,adminToken} passes the admin gate first (same gate as pair_create) and issues via the exact same path as the pair frame (stores token hash only, upsertDevice, deletes code, kicks old token connections, broadcasts roster), sending pair_result{ok,accountId,deviceId,deviceToken} along the pending connection and closing it, and replying ack{ok,data:{deviceId,name}} to the approver; if issuance is rejected (e.g., re-pairing with a pending legacy deviceToken failing checkDeviceToken), replies device_mismatch, sends pair_result{ok:false} to the waiting connection, and deletes the code; if the waiting connection is already closed, replies ack failure code:offline and deletes the code. checkDigits is a 2-digit string deterministically derived by the relay via sha256 over the bare code (pairing.pairCheckDigits) and shown on both terminal and confirmation page for human verification against mis-approval (display clients only render, never compute); on successful pair_lookup, the relay sends pair_claimed along the pending connection to notify the waiting end that it is being processed (sent once per entry; the waiting end does not rely on it for the main flow)",
    "room.delta": "Viewer roster snapshots in auth_result and room_list may carry rosterRev. A room_delta with a matching baseRev advances rosterRev and replaces individual rows by id (inbox by key). Each changed collection carries upsert, removed and, when needed, order. A gap or invalid delta requires list_rooms for a full snapshot. The relay echoes list_rooms.id (up to 128 characters) and returns retryAfterMs on a temporary rate limit. A full roster without a revision disables deltas until a new baseline. Only send changes after pruning by account and negotiated capabilities.",
    "room.label": "local channel supports lightweight room_label rename frames",
    "room.attention": "Attention recovery channel (R3-1): relay tracks per-room turn summary lastTurnEnd{kind:done|error,at} (outcome normalization shares the same source as the out-of-page notifier: settles on agent_settled using the last terminal assistant message before settlement; aborted is not recorded; cleared when a new turn activity signal arrives); room_list entries include lastTurnEnd (null when there is no unread settlement); on summary change, broadcasts room_attention{room,lastTurnEnd|null} to device-level viewer connections (whitelisted fields only: room and kind/at, never message text or titles); clients with inbox.read clear the exact visible result, legacy viewers clear on subscribe. Reading on one client marks the turn read on all. UI RoomTurnTracker remains the real-time edge engine; this channel only seeds recovery across refreshes/reconnects and merges with existing tracker records per room (first-seen wins)",
    "prefs.sync": "Cross-device preference sync (R4-1): syncs mobileNav and the five legacy shared appearance fields {theme, chrome, font, size, mono} (faces/color are internal skin details; completionSound/queueSend are per-device behavior and excluded). Frames: prefs_set{subset, baseRev} (viewer->relay) / prefs_saved{rev, updatedAt, persisted?:false} (relay->sender receipt, persisted:false indicates a pending disk retry) / prefs_changed{subset, rev, updatedAt} (relay->other viewers on the same account, not echoed to sender); auth_result adds snapshot field prefs{subset, rev, updatedAt} | null. Conflict rule is LWW: relay maintains a per-account monotonic rev and resolves by arrival order (client clocks are ignored); a stale baseRev is not rejected, but the sender must align locally to the returned rev. Per-account relay storage (in-memory plus small file persistence, retrying the latest in-memory revision after temporary disk failures). Viewers that do not declare prefs.sync never receive prefs_changed and auth_result omits prefs (only new surface is stripped)",
    "prefs.confirm": "With prefs.sync, include id (1-64 ASCII letters, digits, _ or -) in prefs_set. Its prefs_saved receipt echoes id and the current subset. Receipts, snapshots and changes include navRev (revision of the last mobileNav change, 0 when absent) and optional navEdit (correlation id of that change). On an offline retry of mobileNav alone, expectedNavRev requires that revision. A mismatch returns the current snapshot with conflict:true without writing or broadcasting. Ordinary writes retain arrival order. No snapshot during temporary read failure. Recovery emits prefs_changed, including an empty snapshot if the file is absent.",
    "sync.v3": "Local channel supports room_registered / sync / snapshot{mode:append} alignment. A room_registered with historyIncomplete:true requests a fresh full snapshot for the in-memory view even when end anchors match.",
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
    "room.schedule": "Scheduled/heartbeat prompts (design D section 3): schedule table is owned by the relay (persisted per-account to data/accounts/<safeKey>/schedules.json via tmp+fsync+rename, 0600; on restart, relay restores all armed entries and computes nextAt, scanning on a coarse 5-second tick); frames: schedule_create{roomId,creationKey?,text,segment:steer|follow_up,kind:once|every,at?|intervalMs?,maxFires?,expireAt?} / schedule_cancel{scheduleId} / schedule_list{roomId} (all three are viewer->relay local commands answered via ack, never forwarded to the bridge; scheduleId is its own field rather than occupying the frame id receipt slot); room_list entries include schedules: ScheduleEntry[] (all armed plus retired/failed within 24h) for connections declaring this cap, and changes broadcast schedule_update{room,schedules} (full replacement per room, same audience rule as room_waiting); ScheduleEntry={id:sch_<rand>,accountId,roomId,deviceId,textPreview,hasText,segment,kind,at?/intervalMs?,nextAt,firedCount,maxFires?,expireAt,state:armed|retired|failed,retireReason?:canceled|session_ended|expired|max_fires|missed|delivery_failed|confirmed_late,createdAt,stateAt,lastFiredAt?,lastError?,deliveryPending?:true,deliveryUnknown?:true}. A failed create or cancel write returns server_error. A failed cancellation pauses dispatch locally while the relay retries persistence. A queued or started prompt may set deliveryPending until injection is confirmed. While armed, no additional copies are dispatched. If a tick was missed while pending, the interval restarts one interval after confirmation or explicit cancellation of the queued run. A retired timer never restarts. Stopping the timer does not withdraw a prompt already in the host queue. A matching remote_message_delivered clears the flag and a matching remote_message_failed marks the entry failed. A prompt still awaiting a receipt after 10 minutes stops the timer and reports deliveryUnknown. A later matching confirmation corrects its count and clears the alert without restarting stopped intervals. A firing interrupted before its outcome is saved is not automatically repeated. Firing dispatches a normal prompt{text,streamingBehavior:steer|followUp,cid:sch_<id>_<tick>} over the existing command channel (always specifies a lane, queues without interrupting; queue entries carry cid so queue cards can label the source tick); stop conditions: manual cancel / explicit session end or branch reset (a temporary disconnect, idle sweep or relay restart does not end a device-bound schedule) / delivery failure (command ack failure, remote_message_failed matched by cid, or full queue busy -- both once and every stop and record an error entry sched:<id> in the inbox ledger) / maxFires / expireAt (API default createdAt+24h. The UI sets an explicit one-time deadline one millisecond past the grace interval. The earlier of the missed window or explicit expiry determines the result after a long outage); offline rules: once gets a 15-minute grace window from original at before expiring (missed + inbox alert), while every skips missed ticks and resumes at recovery time + intervalMs; every advances on schedule as nextAt=max(now,prevTick)+intervalMs without catching up; phase 1 supports plain text only (creating with images is rejected with bad_args); limits are defined in the schedule* entries under limits",
    "session.batch": "Local channel. A negotiated manifestBatch policy in auth_result limits the size of each page and a complete scan. An attach window may send a complete scoped library as contiguous session_manifest frames with full:true, truncated:true and batch:{id,index,count,total}. Index is zero-based. Only a verified last part can reconcile missing files under that root. The coverage field selects tree (one project subdirectory), flat (direct files), both or listed (no implicit removals). The relay confirms the committed batch with session_manifest_applied{deviceId,batchId}. A missing tail triggers the existing fresh-scan recovery. Separate removals require a new observation after confirmation. A verified projectFile row can restore a previously removed file under the registered project during discovery or a complete scan. Aborted, invalid, superseded and partial scans never imply deletion. A bridge can send additional upsert-only truncated pages to cover sessions beyond the legacy first 200.",
    "session.changes": "Viewer additive to session.pages. An initial get_sessions with ifRevision and loaded (the original number of cached rows) may receive a session_list with changes:{baseRevision,baseCount,removed,upsert} instead of sessions. Discard removed IDs and all upsert IDs from the base, then insert each upsert {index,session} at its final zero-based position. Unchanged rows keep their order. A complete window stays complete, otherwise preserve the smaller of the old depth and new total. nextCursor follows the resulting window. An unavailable or oversized diff returns a regular first page. Reject a mismatched base and reread without a condition.",
    "session.search": "Viewer additive to session.pages. search_sessions{id,deviceId,query,cursor?,limit?} matches a literal case-insensitive string on title, working directory and unsealed first-message preview. An ordinary page cursor can start a search after already loaded rows. Continue with the same query and the next cursor from session_matches{id,deviceId,revision,sessions,truncated,nextCursor}. The cursor advances by rows scanned, including on an empty page. A stale_cursor requires a new search. This read never opens a transcript, starts Pi or changes the ordinary page window.",
    "session.pages": "get_sessions accepts limit (1 to 200), and either cursor or ifRevision. session_list includes revision, total, truncated and nextCursor (null at the end). The first page with a matching ifRevision omits sessions and carries unchanged:true. A stale_cursor error requires a clean first page. Near the socket rate limit, nextReadAfterMs gives the recommended delay for another page read. On rate_limited the relay may include retryAfterMs, in milliseconds, before a declined read can be retried. Continuations cover only the authenticated account and device, ordered by decreasing updatedAt then id. Rows may include lastModel and lastThinkingLevel. No change to legacy session_list.",
    "session.resync": "Local channel. On a session index read or write failure, the relay asks the authenticated source to refresh with session_resync{deviceId,resyncId}. The host observes current metadata and echoes the 32 character lowercase hexadecimal resyncId on the final session_manifest page with full:true. Any failed page invalidates that request. Normal truncation and removal rules still apply. The relay coalesces failures and backs off until a matching complete report or disconnection.",
    "session.launch": "On a new directory launch the device may return a temporary launchId with the start result. A matching Pi extension echoes it on its first session registration and reconnects. Online room entries carry this ID in memory only. Match device, directory, launchId and any reported room ID before sending a first message. A start result can also include tmuxSession for the user to inspect a prompt on the host. Validate the name before showing a local attach command. The name alone never confirms readiness.",
    "session.preview-status": "Additive to session.preview. Watch with session_preview{id,deviceId,sessionId}. Cancel only that watch with session_preview{id}. A viewer receives session_preview_status{id,deviceId,sessionId,state:loading|unavailable,code?} or session_archive{id,deviceId,session}. Shared device reads use a separate previewId. Hosts can return session_preview_result{previewId,deviceId,sessionId,ok:false,code:not_found|server_error} and accept session_preview_cancel when the last reader leaves. No prompts, commands or launches.",
    "session.preview": "Preview one unloaded session by deviceId and sessionId without launching Pi. A new selection replaces the previous one. The device resolves only paths from its own scanned library. The existing session_archive frame carries the result.",
    "session.cleanup": "Viewers may check up to 200 identifiers on one device with session_check after reconnect. A confirmed removal returns session_removed to that viewer. A restored session carries a relay-owned clearedAt generation in session_generations, room headers and directory rows. Queued commands bind expectedClearedAt before replay. Pending cleanup never implies success. The relay announces verified restorations with session_restored.",
    "session.purge": "Post-delete server copy purge (P9 B): once the device confirms deletion succeeded, the relay removes all copies of that session (offline room in roster, in-memory and on-disk transcripts, session store content, leaving only a minimal tombstone in the index) and broadcasts session_removed{deviceId,ids} to all online viewers declaring this cap",
    "session.files": "Device-level session file commands (P9 B, declared by attach): attach can execute delete_session by sessionId across the device's entire session root directory, returning data{status:deleted|already_deleted,method:trash|unlink|null} on success",
    "session.file_ops": "Device-level unloaded session file ops (declared by attach): rename_session_file / export_session_file / fork_session_file can reach the device connection directly when no extension room is active or no room for the target project is online",
    "fs.browse": "Device folder browsing (P9 C, declared by attach): attach can execute list_dirs{path?,showHidden?,after?}, returning directory names inside allowed roots with data{root,path,parent,entries,truncated,nextAfter?}. Each page is capped at dirListMax. When nextAfter is present, request the same path and showHidden value with after set to that last name. Earlier clients and devices retain first-page behavior.",
    "device.ops": "On devices advertising device.ops, get_pi_update_info and get_operation_status are read-only. harness_restart, update_pi, restart_host and update_components are addressed to deviceId and return acceptance only. When operationStatusById is true, pass the returned operationId to get_operation_status and match both ID and kind. operationUnavailable means the outcome is unknown. For update_pi send expectedVersion to confirm a specific release. A change is refused with update_version_changed. A completed installation can report installedVersion and result {restarted, failed} separately from the overall status. Use supervised and launchedPiCount from the update-info reply when a room supplies the diagnostic reply.",
    "agent.state": "agent_state full-snapshot event capability bit (reserved for subagent pill: protocol and channel ready ahead of any producer)",
    "usage.cancel": "An authenticated viewer can withdraw its usage_get with usage_cancel{deviceId,requestId}. Only that socket's matching reader is removed. The relay cancels the extension's usage_refresh using its own device-scoped requestId only after the last reader leaves or the read expires. Cancelled scans never replace the cache or emit a snapshot. No command, prompt, or model run is affected.",
    "usage.activity.v1": "Usage activity aggregation (P10): extension reads local pi session jsonl read-only, aggregates daily tokens/messages/sessions, model distribution, active/streak days, and peaks (local-timezone day buckets, role=user basis, excluding cost), and reports usage_snapshot{deviceId,requestId,snapshot} over the local channel; relay validates and caches per account+device, serving viewer usage_get{deviceId,requestId,force} -> usage_snapshot{available,reason?,snapshot?,receivedAt?,stale?}; snapshots carry aggregate counts only (no bodies, titles, cwds, or costs). Legacy compatibility: relays without this cap return unknown_type for usage_get (UI empty state), legacy extensions ignore or return unknown_type for usage_refresh (relay degrades to unsupported/timeout), and new relays never proactively send usage frames to viewers without this cap",
    "viewer.live-replay": "After skipping streaming updates for a slow viewer, send a bounded room_event.live_preview to replace only the current live assistant content and replay cached tool progress. Existing full and incremental snapshots are unchanged. A partial flag marks an incomplete preview. Oversized snapshots omit older whole records and set transportLimited and truncated. A limited snapshot always replaces the transcript. An oversized command response reports result_unknown when the device may have completed the operation.",
    "viewer.controllers": "Online remote controller roster and deployment access origins (v2.2.2): relay tracks all authenticated remote controller connections for the current account (Web / Phone / Tablet, native Android/iOS App or browser, platform/browser summary, connected time, current session, and self flag, excluding IPs and tokens), and aggregates reachable deployment origins (publicUrl / live temporary tunnel URL / LAN IPs, filtering out fake 198.18.0.0/15 IPs); viewers fetch the full snapshot controllers_state{controllers,counts,access} via controllers_get, and connections declaring this cap receive live controllers_update pushes when controllers connect/disconnect or tunnel origins change, powering the Pi remote controller list and Add Controller QR code on web/App Devices pages",
    "crypto.auth": "Device/viewer identity (encryption foundation, design A section 3; both phase 1 device-side and phase 2 viewer-side implemented): once declared, pair/pair_request may carry keys{signPub, boxPub, pop} to register device public keys (device signing key DIK is Ed25519, box key is P-256; length caps in limits signPubKeyBytes/boxPubKeyBytes; pop signs the bare pairing code), and QR check digits bind the handshake transcript (SAS v2); local channel auth with keyFp+clientNonce runs challenge-signature: relay sends auth_challenge{nonce, expiresAt} (nonce length in authNonceBytes), peer replies auth_response{sig} (signing input concatenates domain string pi-remote-auth-v1, identity id, and both nonces; signature cap in signatureMaxBytes), reusing auth_failed/device_revoked/device_mismatch without new error codes; viewer identity (phase 2): both VIK and VBK are P-256 (spki cap uses boxPubKeyBytes; signPubKeyBytes=44 is Ed25519 spki length and does not apply to viewers); new frame viewer_register{viewerId, name?, signPub, boxPub (or keys{signPub, boxPub}), admin?} passes the admin gate to register viewer public keys in viewers.jsonl (re-keying an active unrevoked viewerId is rejected until viewer_revoke runs; a revoked signing key may not be re-registered under the same viewerId), returning ack data {viewerId, keyFp, admin}; viewer channel auth with viewerId+keyFp+clientNonce uses the same challenge-signature flow (identity id is viewerId, VIK verified with ECDSA P-256/SHA-256 in IEEE P1363 encoding), adding auth:\"key\" and viewerId to auth_result; viewers without roster keys may still sign in with viewerToken (auth:\"token\", existing auth_result surface byte-identical), though token auth never grants admin privileges; admin frames (pair_create/pair_approve/device_revoke/viewer_revoke/list_viewers) pass a dual-track admin gate: either adminToken or adminSig. adminSig is produced by an active, unrevoked, admin:true VIK signing utf8(\"pi-remote-admin-v1\") || utf8(frame type) || utf8(canonical JSON), where canonical JSON serializes the frame minus adminSig/adminToken/type/id with recursively sorted object keys, preserved array order, and no whitespace (id is a transport correlation handle stamped after signing and excluded from management intent); signature is ECDSA P-256/SHA-256, IEEE P1363 (r||s), base64; signer is named by adminBy (defaults to the connection's bound viewerId; viewer_revoke's viewerId is the revocation target, not the signer), and a key-bound connection may only sign as itself; invalid signatures fail like missing adminToken with ack code=admin_required; new frame list_viewers (admin gate) replies viewer_list{viewers:[{viewerId, name, keyFp, admin, createdAt, revokedAt, online}]}; viewer_revoke{viewerId} (admin gate) records revokedAt on the roster row and disconnects all key connections for that viewer, returning ack data {closed, ackRotationRequired:true, hint} -- revocation cuts off access only, since the revoked viewer still holds an ACK copy, so cryptographic removal requires rotating and redistributing the ACK to retained clients; auth_result on key connections adds ackFp (the account's agreed content key fingerprint, contentKeyFpChars hex chars, or null when unknown/diverged) for client reconciliation; new frame ack_report{ackFp} lets keyed clients report their ACK fingerprint after auth (relay stores fingerprints only in memory and never touches the ACK itself), sending error code=key_mismatch with conflicting ackFps whenever reported fingerprints diverge and clearing automatically once they agree; new frames content_key_request/content_key_grant route wrapped ACK delivery by fingerprint (passthrough only, never persisted, wrapped cap in wrappedKeyMaxBytes): keyed viewers and devices act as mutual peers, and relay forcibly stamps from (sender keyFp) and fromBoxPub (sender roster box public key) on forward while ignoring sender-supplied values; new frame key_update rotates registration signed by the old DIK; device roster rows may carry keys{sign{alg,pub,addedAt,revokedAt?}, box{alg,pub}} and prevKeyFps[], while viewer rows live in viewers.jsonl (public keys only); key-mode pair_result includes keyRegistered:true and hasKeyHolder (boolean indicating whether another device on this account already had an active registered public key prior to this registration, acting as a proxy signal for an existing key holder since relay never holds the ACK itself; devices use this to avoid generating a conflicting ACK and instead fetch via content_key_request once online; token-mode pair_result omits hasKeyHolder); pair_approve may carry contentKeyGrant, shape-checked and forwarded verbatim into pair_result without parsing or persistence",
    "crypto.content": "End-to-end content encryption (encryption foundation, design A section 4.1 middle tier b; phase 3 implemented across relay storage/gating/migration; depends on crypto.auth): message bodies and remote echoes in enc rooms use envelopes -- message envelope {enc:1, role, h, ct} (AES-256-GCM under a per-room RCK, ct=base64(nonce12||ciphertext||tag16); RCK is wrapped by account master key ACK, rckWrap ships with room meta and snapshot keyInfo and is stored as an opaque blob up to wrappedKeyMaxBytes), where h is 64-char lowercase hex HMAC-SHA256(RCK, canonical body) used by the relay without keys for anchor checks (firstHash/lastHash/tailHashes) and remote replacement (same h supersedes earlier FIFO entry); on-disk records: msg row {k:\"msg\", seq, enc:1, role, h, ct} (coexisting with plaintext {k:\"msg\", seq, m}, discriminated per row), remote row {k:\"remote\", seq, enc:1, at, cid?, h, ct}, viewer->device message frame {type:\"message\", room, enc:1, ct, h, cid?} (cid still gated by msg.cid), device->relay remote event flat form {type:\"remote_message\", enc:1, h, ct, cid?, at?}; room meta carries enc/ackFp/rckWrap (ackFp is the first 8 bytes of ACK SHA-256 in hex, length contentKeyFpChars), and reset preserves enc so rooms cannot be washed back to plaintext; checkpoints/manifests carry encMeta{enc,ackFp,rckWrap} and enc pending{seq, enc:1, h, ct, cid?} (plaintext pending remains {seq, text, cid?}), and index.json top level carries enc/ackFp/rckWrap; snapshot frames include enc:1 and keyInfo{ackFp, rckWrap} only for connections declaring this cap (snapshot messages are envelope JSON strings); room_list/auth_result.rooms include enc:0|1 only for declaring connections, and room_registered includes enc:0|1; version gate: viewers without this cap subscribing to an enc room receive error code=crypto_required (retryable:false) with no snapshot, extension writes without this cap and plaintext writes from capable connections (non-envelope message_end / remote_message / plaintext snapshot) are each rejected with crypto_required without hitting disk, and existing incapable viewers are evicted on the same frame when a room becomes encrypted (by register declaration or migration); sending an enc envelope message into a plaintext room returns bad_args; body search (search_session_bodies) hitting an enc room fails ack with code=unsupported and data{unsupported:true, reason:\"room_encrypted\", roomId} instead of silently omitting it; migration (design section 5): device sends {type:\"snapshot\", room, migration:{msgCount, lastHash}, messages:[envelopes...]} declaring enc on the same frame (flat enc:1/ackFp/rckWrap or nested enc object, both accepted; same for room_register), and relay validates the trailer in memory (candidate count and last h) before touching disk: mismatch replies migration_result{ok:false, reason:\"trailer_mismatch\"} preserving both generations for retry; another live writer (busy or different local socket) replies reason:\"live_writer\"; only after passing verification does relay drop the plaintext generation (reset subset: truncate active file, remove sealed segments/manifest/checkpoint) and seed the envelope generation, replying migration_result{ok:true, msgCount, lastHash}; relay config cryptoPlaintextRooms (config.json, default \"allow\"): \"readonly\" rejects new plaintext room writes (event records and snapshot seeds, returning code=unsupported), \"deny\" rejects both reads and writes in plaintext rooms (subscriptions return unsupported); enc rooms are unaffected; relay sees only metadata such as seq/role/timestamps/byte sizes/toolmeta; dialog prompts and ext_notify remain plaintext in this tier until crypto.dialog seals them in enc rooms; image budget rewriting is automatically skipped for enc records (no readable image inside ct, and rewriting would break h anchors); relay never holds ACK/RCK",
    "crypto.dialog": "Interactive text encryption ((b+); depends on crypto.content): in enc rooms, devices declaring this cap seal dialog_open text fields (title/options/message/placeholder/prefill) into textEnc (RCK envelope {enc:1,ct}) and title separately into titleEnc (ACK envelope {enc:1,ct}), seal ui_prompt_start and ui_prompt_end titles into titleEnc (ACK envelope; both frames carry title symmetrically), and seal ext_notify message into messageEnc (RCK envelope {enc:1,ct}); structural fields (dialogId/kind/startedAt/timeout/minSelect/maxSelect/optionsTotal/answerable) remain plaintext on the frame; relay checks only envelope shape and length (limits dialogTextEncMax/dialogTitleEncMax/extNotifyEncMax), storing/forwarding/replaying verbatim while dropping any co-occurring plaintext text fields on sealed frames (without rejecting the dialog itself); waiting summaries (room_waiting and room_list waiting/waitingPrompt) and inbox ledger entries carry only titleEnc's ct string (limit inboxTitleEncMax) with no plaintext title, and inbox ask subkind entries (entry point ready, no producer yet) reserve titleEnc the same way; answer text self-negotiates with the prompt form: dialog_answer for sealed slots accepts only valueEnc/valuesEnc/noteEnc (ct strings decrypted by the bridge under the room's RCK before normal resolution), while any *Enc field on a plaintext slot or any plaintext value/values/note on a sealed slot returns bad_args without forwarding; dialog_close noteEnc is passed through verbatim from the answer noteEnc with relay checking only shape and length (replacing plaintext sanitization); viewers without this cap receive a degraded read-only card for sealed dialogs (textEnc/titleEnc and answerable stripped, structural fields only), with titleEnc and sealed answerable stripped from waiting summaries and inbox entries; plaintext rooms, legacy devices, and legacy relays behave identically byte-for-byte; ext_status text is outside this cap ((b++) candidate)"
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
      "message": "This session is not in the device's session directory. Please delete it in pi.",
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
    "contentKeyFpChars": 16
  }
} as const;
// @@PROTOCOL_END
export { PROTOCOL };

export const EXT_VERSION = "4.0.0";

/** Capabilities declared by this extension (keys of protocol/v4.json caps).
 *  dialog.observe: declared only because O1 observation frames (dialog_open/close, ext_status, ext_notify) are live;
 *  dialog.respond: declared only because O2 takeover (beginDialog/noteDialogAnswer) is implemented. */
export const CLIENT_CAPS = ["err.v4", "msg.cid", "msg.receipts", "session.resync", "session.batch", "device.token", "room.label", "sync.v3", "dialog.observe", "dialog.respond", "usage.cancel", "usage.activity.v1", "crypto.content", "crypto.dialog"];

/** Failure of a remote command or injection: code comes from PROTOCOL.errors (unknown codes become internal). */
export class RemoteError extends Error {
  code: string;
  /** Already reported to viewers via remote_message_failed; callers must not report again. */
  reported = false;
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

/** Client-generated message id: treat invalid IDs as absent and fall back to text matching. */
export function validCid(v: any): string | undefined {
  return typeof v === "string" && v.length <= PROTOCOL.limits.cidMax && /^[A-Za-z0-9_-]+$/.test(v) ? v : undefined;
}

/** Build the local channel auth frame: includes deviceToken when paired; still includes shared token for older relays.
 *  In key mode (keyAuth non-null, Phase 1 §3.3): adds crypto.auth cap and deviceId/keyFp/clientNonce,
 *  omitting deviceToken (presence of keyFp selects challenge-signature auth). Unchanged when keyAuth is null. */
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
  if (token) frame.token = token;
  return frame;
}

/** Max manifest entries per frame (sorted by updatedAt desc), and minimum interval between turn-end manifest pushes. */
export const MAX_MANIFEST_BATCH = 200;

/** Preview cap for firstMessage in manifest rows (SessionManager.list returns full text). */
export const FIRST_MESSAGE_MAX = 200;

export const MANIFEST_THROTTLE_MS = 60000;

export const MANIFEST_COALESCE_MS = 40;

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
  "get_state", "get_messages", "get_entries", "get_all_tools", "get_available_models", "get_models",
  "get_available_thinking_levels", "get_thinking_levels", "get_provider_auth", "get_models_config", "fetch_provider_models", "get_settings", "get_active_tools",
  "get_mcp_servers", "get_system_prompt", "get_entry", "get_labels", "get_children", "get_routing", "get_flags",
  "export_session", "get_scoped_models", "get_last_assistant_text", "get_context_usage", "list_sessions",
  "search_session_bodies",
  "get_commands", "get_fork_messages", "get_tree", "get_git_branch", "get_projection", "get_session_stats",
  "get_file", "get_image", "get_host_diag", "queue_get", "queue_edit", "queue_cancel", "queue_send",
  "rename_session_file", "export_session_file", "fork_session_file",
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
 * Official pi RPC command aliases (docs/rpc-commands.md): legacy name -> official name.
 */
export const RPC_ALIAS: Record<string, string> = {
  get_models: "get_available_models",
  get_thinking_levels: "get_available_thinking_levels",
};

/**
 * Official pi RPC commands with no in-process extension equivalent: explicitly report unsupported.
 * settings_set provides allowlisted writes to settings.json (effective after restart/reload) without hot-reloading.
 */
export const RPC_UNSUPPORTED: Record<string, string> = {
  clear_queue: "pi provides no in-process API to clear the steer/followUp queues (read queue contents from queue_update events)",
  cycle_model: "No cycleModel API in the in-process extension surface (logic lives in AgentSession); cycle using get_available_models.available + set_model",
  cycle_thinking_level: "No cycleThinkingLevel API in the in-process extension surface; cycle using get_available_thinking_levels + set_thinking_level",
  set_steering_mode: "No live setter in the in-process extension surface; use settings_set to write steeringMode (takes effect after restart/reload)",
  set_follow_up_mode: "No live setter in the in-process extension surface; use settings_set to write followUpMode (takes effect after restart/reload)",
  set_auto_compaction: "No setter in the in-process extension surface; use settings_set to write compaction.enabled (takes effect after restart/reload)",
  set_auto_retry: "Auto-retry is a pi setting with no extension setter; settings_set does not currently expose retry.enabled",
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

// ================ [source: extension/src/diagnostic-log.ts] ================
// Shared by the standalone Pi extension and the background attach process.
// Keep this file valid JavaScript for the dependency-free CLI build.
export const LOCAL_LOG_FLAGS = (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

export function regularPrivateLog(file = "") {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return !st || (st.isFile() && st.nlink === 1);
}

/** Open for append and restrict access before deciding whether to rotate.
 * Recheck the observed file identity at rotation time. Another Pi instance
 * may have renamed it already. Never truncate or reopen a linked file. */
export function appendPrivateLog(file = "", line = "", limit = 0) {
  for (let pass = 0; pass < 2; pass++) {
    if (!regularPrivateLog(file)) return;
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | LOCAL_LOG_FLAGS;
    const fd = fs.openSync(file, flags, 0o600);
    let st;
    try {
      st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return;
      if (process.platform !== "win32" && (st.mode & 0o077)) fs.fchmodSync(fd, 0o600);
      if (st.size + Buffer.byteLength(line) <= limit) {
        fs.writeFileSync(fd, line, "utf8");
        return;
      }
    } finally { fs.closeSync(fd); }
    if (pass || !regularPrivateLog(file + ".old")) return;
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!current || current.dev !== st.dev || current.ino !== st.ino) continue;
    if (!current.isFile() || current.nlink !== 1) return;
    fs.renameSync(file, file + ".old");
  }
}

// ================ [source: extension/src/diagnostic-text.ts] ================
/** Plain-text diagnostics only. Exporters separately allowlist non-secret
 * values, so a malformed entry or unrecognized token is never shared.
 * Keep this dependency-free and valid JavaScript. The build publishes this
 * pure function for the standalone web and attach installations. */
export function redactDiagnosticText(input = "", mask = "***", values = [""]) {
  if (!input) return "";
  if (input.length > 64 * 1024) return "[oversized diagnostic entry omitted]";
  let text = input;
  for (const secret of values) {
    if (secret.length >= 4) text = text.split(secret).join(mask);
  }
  // Remove full links with embedded authentication, including nested app
  // links and escaped query strings. Ordinary URLs and host:port survive.
  text = text.replace(/(?:https?|wss?|pi-remote):\/\/[^\s<>"']+/gi, raw => {
    if (!/[?#@%]/.test(raw)) return raw;
    if (/^pi-remote:/i.test(raw)) return mask;
    try {
      const url = new URL(raw);
      return url.origin + (url.pathname === "/" ? "/" : "/…");
    } catch { return mask; }
  });
  // A cookie header can contain multiple fields with unrecognized names.
  // Do not try to split on semicolons or commas inside a header value.
  text = text.replace(/\b((?:set-)?cookie["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi, (_all, name) => name + mask);
  text = text.replace(/\b((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*)("[^\r\n]*|'[^\r\n]*)/gi, (_all, name) => name + mask);
  // Match authorization before assignments. Masking just the word
  // "Bearer" would expose the credential that immediately follows it.
  text = text.replace(/\b((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:bearer|basic|token)[ \t]+)?)[^\s,"';]+/gi, (_all, header) => header + mask);
  text = text.replace(/\b((?:bearer|basic)[ \t]+)[A-Za-z0-9._~+/=-]{6,}/gi, (_all, scheme) => scheme + mask);
  // Quoted values may contain whitespace and escaped characters. If a
  // value runs off the end of the line discard the rest of that line.
  text = text.replace(
    /\b((?:[a-z0-9_-]{1,64}[_-])?(?:token|secret|password|passwd|passphrase|api[_-]?(?:key|secret)|authorization[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?key|(?:auth|device|local|admin|relay|viewer|refresh|access|id)[_-]?token|pair(?:ing)?[_-]?code|cookie|set-cookie|jwt|priv|content[_-]?key)["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s"',;&]+)/gi,
    (_all, name, value) => {
      const quote = /^["']/.test(value) ? value[0] : "";
      return name + quote + mask + quote;
    },
  );
  return text
    .replace(/([?#&](?:t|token|pair|key|access[_-]?token)=)[^&\s#]+/gi, (_all, prefix) => prefix + mask)
    .replace(/(--pair(?:=|[ \t]+))(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[a-z0-9]{4}[ \t]+[a-z0-9]{4}\b|\S+)/gi, (_all, prefix) => prefix + mask)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, mask)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9._-]{8,}/gi, mask);
}

// ================ [source: extension/src/diag.ts] ================
/** Write logs to a file instead of stdout: console.log corrupts the TUI, and stdout is the protocol channel in rpc/json mode
 *  where a stray log line breaks client parsing. Also mirrors to stderr when PI_REMOTE_DEBUG=1. */
export const LOG_FILE = process.env.PI_REMOTE_LOG || path.join(settingsAgentDir(), "pi-remote-sync.log");

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

export const LOG_CHECK_EVERY = 200;

const LOG_TAIL_JSON_BYTES = 48 * 1024;
const LOG_LINE_BYTES = 8 * 1024;

/* ---------------- Diagnostics (get_host_diag): recent error ring + redacted log tail ---------------- */
/** Maximum recent errors returned by get_host_diag; kept in memory only, never written to disk. */
export const DIAG_ERROR_MAX = 20;

/** Maximum lines returned by get_host_diag.logTail; reads only this extension's log (including rotated .old). */
export const LOG_TAIL_LINES = 100;

/** Read at most this many bytes from the end of the log before splitting lines, avoiding loading large logs into memory. */
const LOG_TAIL_MAX_BYTES = 256 * 1024;

/** In-process ring buffer of recent errors, fed by error log entries and failed command results. */
export const diagRecentErrors: Array<{ at: number; message: string; code?: string }> = [];

/**
 * Redact log text for get_host_diag. Never expose relay/device/admin tokens to the web UI;
 * also masks key=value pairs and Bearer/JWT/sk- patterns. Prefer over-redacting over leaking secrets.
 */
export function redactDiagText(input: any): string {
  const values = [
    process.env.PI_REMOTE_TOKEN, process.env.PI_REMOTE_DEVICE_TOKEN, process.env.PI_REMOTE_ADMIN_TOKEN,
    process.env.PI_REMOTE_VIEWER_TOKEN, process.env.PI_REMOTE_LOCAL_TOKEN,
  ].map(v => String(v || "")).filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
  return redactDiagnosticText(String(input ?? ""), "***", values);
}

/** Record a diagnostic error (redacted, then truncated); code is optional (protocol code for command failures). */
export function recordDiagError(message: any, code?: string): void {
  try {
    const text = redactDiagText(message).slice(0, 500);
    if (!text) return;
    const entry: { at: number; message: string; code?: string } = { at: Date.now(), message: text };
    if (code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code)) entry.code = String(code);
    diagRecentErrors.push(entry);
    if (diagRecentErrors.length > DIAG_ERROR_MAX) diagRecentErrors.splice(0, diagRecentErrors.length - DIAG_ERROR_MAX);
  } catch {}
}

/** Automatically capture logs indicating failures/errors/timeouts into the recent error ring.
 *  Classification only; command failures record their protocol code via sendResult separately. */
const DIAG_ERROR_RE = /(?:error|fail(?:ed|ure)?|exception|timeout|timed?\s*out|denied|refused|forbidden|unauthorized|out\s+of\s+bounds|crash(?:ed)?|unavailable)/i;

export function log(...args: any[]) {
  try {
    const raw = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a))).join(" ");
    const safe = redactDiagText(raw);
    const text = Buffer.byteLength(safe) > LOG_LINE_BYTES ? "[oversized diagnostic entry omitted]" : safe;
    // Record into the diagnostic ring before appending so disk/permission write errors are still observable.
    if (DIAG_ERROR_RE.test(text)) {
      let code: string | undefined;
      for (const a of args) {
        if (a && typeof a === "object" && typeof (a as any).code === "string" && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, (a as any).code)) {
          code = (a as any).code;
          break;
        }
      }
      recordDiagError(text, code);
    }
    const line = `${new Date().toISOString()} [pi-remote] ${text}\n`;
    if (process.env.PI_REMOTE_DEBUG === "1") process.stderr.write(line);
    appendPrivateLog(LOG_FILE, line, LOG_ROTATE_BYTES);
  } catch {}
}

/** Read only this extension's own log (defaults to LOG_FILE; callers may pass .old). Returns [] on any error. */
function tailLogFile(file: string, limit: number): string[] {
  try {
    if (!regularPrivateLog(file)) return [];
    const fd = fs.openSync(file, fs.constants.O_RDONLY | LOCAL_LOG_FLAGS);
    let buf: Buffer;
    let start = 0;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0) return [];
      const len = Math.min(st.size, LOG_TAIL_MAX_BYTES);
      start = st.size - len;
      let off = 0;
      const raw = Buffer.alloc(len);
      while (off < len) {
        const n = fs.readSync(fd, raw, off, len - off, start + off);
        if (!n) break;
        off += n;
      }
      buf = off === len ? raw : raw.subarray(0, off);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    let text = buf.toString("utf8");
    // When reading from mid-file, drop the potentially truncated first partial line.
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-Math.max(0, limit)).map((line) => redactDiagText(line).slice(0, 2000));
  } catch {
    return [];
  }
}

/** Log tail: fills remaining lines from .old if the current log has fewer than limit lines. */
export function readLogTail(file: string = LOG_FILE, limit: number = LOG_TAIL_LINES): string[] {
  const cap = Math.max(0, Math.min(1000, Number(limit) || 0));
  if (!cap) return [];
  const current = tailLogFile(file, cap);
  const lines = current.length >= cap ? current : tailLogFile(file + ".old", cap - current.length).concat(current);
  // Budget serialized bytes, including escapes and multibyte characters.
  let used = 2;
  let index = lines.length;
  while (index > 0) {
    const bytes = Buffer.byteLength(JSON.stringify(lines[index - 1])) + 1;
    if (used + bytes > LOG_TAIL_JSON_BYTES) break;
    used += bytes;
    index--;
  }
  return lines.slice(index);
}

/** Windows and macOS (default APFS) paths are case-insensitive; Linux is case-sensitive. */
export function caseInsensitivePaths(platform: string = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

export function defaultDeviceName(platform: string = process.platform): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "Mac";
  if (platform === "linux") return "Linux";
  return platformId(platform);
}

function pathApiFor(platform: string = process.platform): any {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Resolve absolute path; on local POSIX also resolve symlinks (pi gets cwd from getcwd(), and /tmp on macOS is /private/tmp). */
export function realDir(p: any, platform: string = process.platform): string {
  let resolved = pathApiFor(platform).resolve(String(p));
  if (platform === process.platform) {
    try { resolved = fs.realpathSync.native(resolved); } catch {}
  }
  return resolved;
}

export function samePath(a: any, b: any, platform: string = process.platform): boolean {
  const x = String(a == null ? "" : a).replace(/\\/g, "/");
  const y = String(b == null ? "" : b).replace(/\\/g, "/");
  if (!x || !y) return false;
  return caseInsensitivePaths(platform) ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Canonical cwd format reported to the relay (room registration and manifest rows; matches relay/devices.js canonicalCwd):
 * Windows drive/UNC paths use backslashes, uppercase drive letters, and no trailing separators (drive root keeps "D:\");
 * macOS/Linux only trim trailing "/". Formatting only, no filesystem resolution.
 */
export function canonicalCwd(p: any, platform: string = process.platform): string {
  const text = p == null ? "" : String(p);
  if (!text) return "";
  if (platform === "win32" && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(text)) {
    const windows = text.replace(/\//g, "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase()).replace(/\\+$/, "");
    return /^[A-Z]:$/.test(windows) ? windows + "\\" : windows;
  }
  return text.replace(/\/+$/, "") || "/";
}

/** Full path to the first executable `trash` in PATH (also checks trash.exe / trash.cmd / trash.bat on Windows); returns "" if missing. */
function findTrashCommand(platform: string = process.platform, environ: any = process.env): string {
  const raw = String((environ && (environ.PATH || environ.Path || environ.path)) || "");
  if (!raw) return "";
  const dirs = raw.split(platform === "win32" ? ";" : path.delimiter);
  const names = platform === "win32" ? ["trash.exe", "trash.cmd", "trash.bat", "trash"] : ["trash"];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = pathApiFor(platform).join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return "";
}

/** Same logic as deploy/attach.cjs: Windows trash.cmd shims must run through cmd.exe with the target in an env var to avoid % expansion. */
export function hasTrashCommand(platform: string = process.platform, environ: any = process.env): boolean {
  return findTrashCommand(platform, environ) !== "";
}

function runTrash(trash: string, target: string, platform: string, environ: any): any {
  const args = target.startsWith("-") ? ["--", target] : [target];
  const opts: any = { encoding: "utf8", timeout: 10000, env: environ, windowsHide: true };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(trash)) return spawnSync(trash, args, opts);
  const env = { ...(environ || process.env), PI_REMOTE_TRASH_TARGET: target };
  const comspec = String((environ && environ.ComSpec) || process.env.ComSpec || "cmd.exe");
  const quote = (s: any) => '"' + String(s).replace(/"/g, '""') + '"';
  const line = quote(trash) + (target.startsWith("-") ? " --" : "") + ' "%PI_REMOTE_TRASH_TARGET%"';
  return spawnSync(comspec, ["/d", "/s", "/c", `"${line}"`], { ...opts, env, windowsVerbatimArguments: true });
}

/**
 * Delete a session file the same way pi does (P9 §4.2; mirrored in deploy/attach.cjs):
 * Do not fall back to a permanent deletion after a failed Trash move.
 */
export function deleteLikePi(
  file: string,
  platform: string = process.platform,
  environ: any = process.env,
  requireTrash = false,
): { ok: boolean; method?: "trash" | "unlink"; error?: string } {
  const target = String(file || "");
  const trash = findTrashCommand(platform, environ);
  if (trash) {
    let moved = false;
    try {
      const result = runTrash(trash, target, platform, environ);
      moved = result?.status === 0 && !result.error;
    } catch {}
    // Some command shims report success even when the move failed.
    // Only ENOENT confirms absence. A permission error does not.
    try { fs.lstatSync(target); }
    catch (error: any) {
      if (error.code === "ENOENT" && moved) return { ok: true, method: "trash" };
    }
  }
  if (trash || requireTrash) return {
    ok: false, error: "Could not confirm the move to Trash. Check the file on the device.",
  };
  try {
    fs.unlinkSync(target);
    return { ok: true, method: "unlink" };
  } catch (e: any) {
    const code = e && e.code;
    return {
      ok: false,
      error: code === "EACCES" || code === "EPERM" ? "You don't have permission to delete this file" : "Delete failed: " + (e && e.message ? e.message : e),
    };
  }
}

/** Device identity. account defaults to "admin"; when deviceId is empty, room_register omits it (server treats as unregistered). */
export function deviceIdentity(env: any = process.env, platform: string = process.platform) {
  const accountId = String((env && env.PI_REMOTE_ACCOUNT) || "admin").trim() || "admin";
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  const fallbackName = defaultDeviceName(platform);
  const deviceName = String((env && env.PI_REMOTE_DEVICE_NAME) || fallbackName).trim() || fallbackName;
  return { accountId, deviceId, deviceName, platform: platformId(platform) };
}

export function attachStatePath(env: any = process.env) {
  const override = env && env.PI_REMOTE_ATTACH_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(settingsAgentDir(env), "remote-attach.json");
}

/**
 * Whether the attach window allows connecting. raw is the state file contents; null/empty means missing.
 * Always allowed when PI_REMOTE_ALWAYS_ONLINE=1. Valid indefinitely if expiresAt is absent;
 * denied if expiresAt is expired, JSON is invalid, or deviceId does not match .env.
 */
/** Linux process start ticks distinguish a reused PID and a zombie. */
export function piProcessIdentity(pid: number) {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
    return { stopped: /^[ZX]$/.test(fields[0]), birth: /^\d+$/.test(fields[19]) ? fields[19] : "" };
  } catch { return null; }
}

export function pidAlive(pid: number, birth?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (e: any) { if (e?.code !== "EPERM") return false; }
  const info = piProcessIdentity(pid);
  return !info?.stopped && !(birth && info?.birth && info.birth !== birth);
}

export function evaluateAttachWindow(raw: any, env: any, now: number, alive: (pid: number, birth?: string) => boolean = pidAlive) {
  const environ = env || process.env;
  if (String(environ.PI_REMOTE_ALWAYS_ONLINE || "") === "1") return { ok: true, reason: "always" };
  if (raw == null || raw === "") return { ok: false, reason: "missing" };
  let state: any;
  try {
    state = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, reason: "parse" };
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) return { ok: false, reason: "parse" };
  const hasExp = state.expiresAt != null && state.expiresAt !== "";
  if (hasExp) {
    const exp = Number(state.expiresAt);
    if (!Number.isFinite(exp) || exp < now) return { ok: false, reason: "expired" };
  }
  const want = String(environ.PI_REMOTE_DEVICE_ID || "").trim();
  const got = String(state.deviceId || "").trim();
  if (!want || got !== want) return { ok: false, reason: "device" };
  if (state.windowId && (environ.PI_REMOTE_RELAY && environ.PI_REMOTE_RELAY !== state.relay ||
      environ.PI_REMOTE_ACCOUNT && environ.PI_REMOTE_ACCOUNT !== state.accountId)) return { ok: false, reason: "profile" };
  // If the attach window process was force-killed (Task Manager / power loss) without deleting the state file,
  // treat the window as closed once pid is gone instead of staying open until expiresAt. Legacy files without pid keep old behavior.
  if (state.pid != null && state.pid !== "" && !alive(Number(state.pid), state.birth)) return { ok: false, reason: "dead" };
  return { ok: true, reason: "open", state };
}

export function clipFirstMessage(value: any) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (!text) return null;
  if (text.length <= FIRST_MESSAGE_MAX) return text;
  // A substring can retain the original prompt in the local index for
  // the lifetime of the Pi process. Copy only a complete Unicode prefix.
  let end = FIRST_MESSAGE_MAX;
  if (/[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return Buffer.from(text.slice(0, end), "utf8").toString("utf8");
}

// Same record as deploy/lib/window-control.cjs, available in the standalone
// extension without importing code from a user-configured checkout.
export function readWindowControl(file: string, env: any, fsImpl: any = fs) {
  try {
    const record = JSON.parse(fsImpl.readFileSync(file + ".control.json", "utf8"));
    if (record?.v !== 1 || !["closed", "paused", "open"].includes(record.mode) || !Number.isSafeInteger(record.at)) {
      return { mode: "invalid" };
    }
    if (record.deviceId && record.deviceId !== env.PI_REMOTE_DEVICE_ID) return null;
    return record;
  } catch (error: any) {
    return error?.code === "ENOENT" ? null : { mode: "invalid" };
  }
}

export function readAttachWindow(file: string, env: any, now: number) {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    raw = null;
  }
  const verdict = evaluateAttachWindow(raw, env, now);
  if (!verdict.ok || !verdict.state?.windowId) return verdict;
  const intent = readWindowControl(file, env || process.env);
  if (intent && intent.mode !== "open") {
    return { ok: false, reason: "paused", state: verdict.state };
  }
  return verdict;
}

export function attachWindowOpen(file: string, env: any, now: number) {
  return readAttachWindow(file, env, now).ok;
}

/**
 * attach section for get_host_diag: uses the same evaluateAttachWindow logic,
 * but includes readable expiresAt / deviceId even when expired or mismatched to aid diagnostics.
 * Reads only the attach state file itself.
 */
export function attachDiagState(env: any = process.env, now: number = Date.now()) {
  const file = attachStatePath(env);
  let state: any = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
  } catch {}
  let active = false;
  try { active = readAttachWindow(file, env, now).ok; } catch {}
  const out: any = { active };
  if (state) {
    const hasExp = state.expiresAt != null && state.expiresAt !== "";
    const exp = hasExp ? Number(state.expiresAt) : NaN;
    if (Number.isFinite(exp) && exp > 0) out.expiresAt = exp;
    const deviceId = String(state.deviceId || "").trim();
    if (deviceId) out.deviceId = deviceId;
  }
  return out;
}

/* ---------------- get_file: read-only files inside the current session cwd ---------------- */
/** Per-file cap 5 MB: text may be truncated, images are not (truncated base64 is invalid). */
export const FILE_MAX_BYTES = 5 * 1024 * 1024;

const FILE_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const FILE_TEXT_MIME: Record<string, string> = {
  txt: "text/plain", text: "text/plain", log: "text/plain", ini: "text/plain", conf: "text/plain", cfg: "text/plain", toml: "text/plain",
  md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
  json: "application/json", jsonc: "application/json", json5: "application/json", jsonl: "application/x-ndjson", ndjson: "application/x-ndjson",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript", jsx: "text/plain",
  ts: "text/plain", tsx: "text/plain", mts: "text/plain", cts: "text/plain",
  css: "text/css", scss: "text/plain", less: "text/plain", html: "text/html", htm: "text/html",
  vue: "text/plain", svelte: "text/plain", xml: "application/xml", svg: "image/svg+xml",
  yml: "application/yaml", yaml: "application/yaml", csv: "text/csv", tsv: "text/tab-separated-values",
  sh: "text/x-shellscript", bash: "text/x-shellscript", zsh: "text/x-shellscript", ps1: "text/plain", bat: "text/plain", cmd: "text/plain",
  py: "text/x-python", rb: "text/plain", php: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", kt: "text/plain", swift: "text/plain", dart: "text/plain", lua: "text/plain",
  c: "text/plain", h: "text/plain", cpp: "text/plain", hpp: "text/plain", cs: "text/plain",
  sql: "text/plain", env: "text/plain", diff: "text/x-diff", patch: "text/x-diff",
};

const FILE_SUFFIX_SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target",
  "vendor", "__pycache__", ".next", ".nuxt", ".venv", "venv", ".cache",
  ".turbo", ".gradle", ".idea", "Pods",
]);
const FILE_SUFFIX_MAX_DEPTH = 6;
const FILE_SUFFIX_MAX_ENTRIES = 2500;
const FILE_SUFFIX_MAX_MS = 60;

/** Classify by extension: png/jpeg/gif/webp as base64, others as UTF-8 text (unknown extensions are sniffed for binary). */
export function mimeForFile(name: any): { kind: "image" | "text"; mimeType: string } {
  const base = String(name || "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(FILE_IMAGE_MIME, ext)) return { kind: "image", mimeType: FILE_IMAGE_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(FILE_TEXT_MIME, ext)) return { kind: "text", mimeType: FILE_TEXT_MIME[ext] };
  return { kind: "text", mimeType: "text/plain" };
}

/** Whether target is within root (including root itself); path.relative handles both `..` and absolute path escapes. */
function cleanWinPath(value: string, platform: string): string {
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root: string, target: string, platform: string = process.platform): boolean {
  const pa = pathApiFor(platform);
  // Windows long-path realpath may include a \\?\ prefix; strip on both sides so identical directories match.
  const rel = pa.relative(cleanWinPath(root, platform), cleanWinPath(target, platform));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(".." + pa.sep) && !pa.isAbsolute(rel);
}

/**
 * When a direct relative path lookup returns ENOENT, run a bounded BFS suffix search inside rootReal
 * (so short names like `bridge.ts` or `src/bridge.ts` resolve). Rejects `..` and symlinks escaping rootReal;
 * skips heavy directories like node_modules/.git and enforces depth/entry/time caps.
 */
function findFileBySuffixInRoot(rootReal: string, requested: string, platform: string): string | null {
  const norm = String(requested || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!norm || norm.startsWith("/")) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "..")) return null;
  const needle = parts.join("/");
  const needleLower = needle.toLowerCase();
  const pa = pathApiFor(platform);
  const deadline = Date.now() + FILE_SUFFIX_MAX_MS;
  let visited = 0;
  let ciHit: string | null = null;
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [{ dir: rootReal, relPrefix: "", depth: 0 }];

  const verifyFile = (full: string): string | null => {
    try {
      const real = fs.realpathSync(full);
      if (!pathWithin(rootReal, real, platform)) return null;
      if (!fs.statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  };

  while (queue.length > 0 && visited < FILE_SUFFIX_MAX_ENTRIES && Date.now() <= deadline) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > FILE_SUFFIX_MAX_ENTRIES || Date.now() > deadline) break;
      const name = String(entry.name || "");
      if (!name) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${name}` : name;
      const full = pa.join(cur.dir, name);
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (rel === needle || rel.endsWith("/" + needle)) {
          const verified = verifyFile(full);
          if (verified) return verified;
        } else if (!ciHit) {
          const relLower = rel.toLowerCase();
          if (relLower === needleLower || relLower.endsWith("/" + needleLower)) {
            const verified = verifyFile(full);
            if (verified) ciHit = verified;
          }
        }
      }
      if (entry.isDirectory() && cur.depth < FILE_SUFFIX_MAX_DEPTH && !FILE_SUFFIX_SKIP_DIRS.has(name)) {
        queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
      }
    }
  }
  return ciHit;
}

function fileAccessError(e: any): RemoteError {
  const c = e && e.code;
  if (c === "ENOENT" || c === "ENOTDIR") return new RemoteError("not_found", "File not found");
  if (c === "EACCES" || c === "EPERM") return new RemoteError("unsupported", "Permission denied when reading this file");
  if (c === "ELOOP") return new RemoteError("unsupported", "Symlink loop; unable to read this file");
  return new RemoteError("internal", "Failed to read file: " + String((e && e.message) || e));
}

/**
 * Path jail: relative paths resolve against root (current session cwd), and absolute paths must also stay within root.
 * Checks lexical containment first on failure, then realpath to block symlink escapes; falls back to bounded suffix lookup on ENOENT.
 */
export function resolveFileInRoot(root: any, requested: any, platform: string = process.platform): string {
  if (typeof requested !== "string" || !requested.trim()) throw new RemoteError("bad_args", "get_file requires path");
  if (requested.indexOf("\0") >= 0) throw new RemoteError("bad_args", "path contains invalid characters");
  if (requested.length > 4096) throw new RemoteError("bad_args", "path is too long");
  const wantRoot = String(root || "");
  if (!wantRoot.trim()) throw new RemoteError("not_ready", "Current session has no cwd; cannot restrict file scope");
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(wantRoot);
  } catch {
    rootReal = realDir(wantRoot, platform);
  }
  const pa = pathApiFor(platform);
  const candidate = pa.isAbsolute(requested) ? pa.resolve(requested) : pa.resolve(rootReal, requested);
  // Lexical containment is only used when realpath fails to distinguish out-of-bounds vs missing
  // (on macOS /tmp and /var are symlinks, so comparing raw paths would falsely flag them out-of-bounds).
  const lexicalInside = pathWithin(rootReal, candidate, platform);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (e: any) {
    if (!lexicalInside) throw new RemoteError("cwd_not_allowed", "Path out of bounds: only files inside the current session directory can be read");
    if (e && e.code === "ENOENT" && !pa.isAbsolute(requested)) {
      const found = findFileBySuffixInRoot(rootReal, requested, platform);
      if (found) return found;
    }
    throw fileAccessError(e);
  }
  if (!pathWithin(rootReal, real, platform)) throw new RemoteError("cwd_not_allowed", "Path out of bounds: symlink points outside the current session directory");
  return real;
}

/** Read at most max bytes from fd without loading huge files into memory. */
export function readFdBytes(fd: number, max: number): Buffer {
  const len = Math.max(0, Math.min(Number(max) || 0, FILE_MAX_BYTES));
  const buf = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, off);
    if (!n) break;
    off += n;
  }
  return off === len ? buf : buf.subarray(0, off);
}

/** Strict UTF-8 decoding; when truncated, allows trimming up to 3 trailing incomplete bytes. */
function decodeUtf8Prefix(buf: Buffer, cutTail: boolean): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    if (!cutTail) return null;
    for (let cut = 1; cut <= 3 && cut < buf.length; cut++) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - cut));
      } catch {}
    }
    return null;
  }
}

/**
 * Read a regular file inside root and return the get_file contract:
 *   { name, mimeType, size, encoding:"utf8"|"base64", data, truncated }
 * Security boundary: regular files only (no directories/pipes/devices); paths and symlinks cannot escape root.
 * Text over 5 MB returns the first 5 MB with truncated:true; images over 5 MB are rejected (partial base64 cannot render).
 */
export function readFileInRoot(root: any, requested: any, platform: string = process.platform) {
  const real = resolveFileInRoot(root, requested, platform);
  let resolvedPath: string | undefined;
  const pa = pathApiFor(platform);
  if (typeof requested === "string" && !pa.isAbsolute(requested)) {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(String(root || ""));
    } catch {
      rootReal = realDir(String(root || ""), platform);
    }
    const relPosix = pa.relative(cleanWinPath(rootReal, platform), cleanWinPath(real, platform)).replace(/\\/g, "/");
    const reqNorm = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (relPosix && relPosix !== reqNorm && (platform !== "win32" || relPosix.toLowerCase() !== reqNorm.toLowerCase())) {
      resolvedPath = relPosix;
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(real, "r");
  } catch (e: any) {
    throw fileAccessError(e);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new RemoteError("unsupported", "Only regular files can be read (directories, pipes, and device files are not supported)");
    const size = Number(st.size);
    if (!Number.isFinite(size) || size < 0) throw new RemoteError("internal", "Unable to determine file size");
    const name = path.basename(real);
    const info = mimeForFile(name);
    if (info.kind === "image") {
      if (size > FILE_MAX_BYTES) {
        throw new RemoteError("payload_too_large", `Image is too large (${size} bytes, limit ${FILE_MAX_BYTES} bytes); refusing to return a truncated image`);
      }
      const buf = readFdBytes(fd, size);
      return {
        name,
        mimeType: info.mimeType,
        size: buf.length,
        encoding: "base64",
        data: buf.toString("base64"),
        truncated: false,
        ...(resolvedPath ? { resolvedPath } : {}),
      };
    }
    const buf = readFdBytes(fd, Math.min(size, FILE_MAX_BYTES));
    // Binary sniff: reject NUL bytes or invalid UTF-8 rather than returning garbled text.
    if (buf.includes(0)) throw new RemoteError("unsupported", "Binary files cannot be previewed (only UTF-8 text and png/jpeg/gif/webp images are supported)");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new RemoteError("unsupported", "Not a UTF-8 text file; binary preview is not supported");
    return {
      name,
      mimeType: info.mimeType,
      size,
      encoding: "utf8",
      data,
      truncated,
      ...(resolvedPath ? { resolvedPath } : {}),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/* ---------------- get_host_diag: read-only pi version ---------------- */
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/**
 * Read pi's version from its own package.json (no external commands, no PATH dependency).
 * Search starts: explicit arg -> process.argv[1] (pi cli.js) -> executable directory -> require.main;
 * walks upward looking for package.json with name === "@earendil-works/pi-coding-agent". Returns null if not found.
 * For single-file compiled pi (Windows pi.exe), argv[1] is a virtual path and package.json sits beside the exe.
 */
export function readPiVersion(start?: any, execPath: any = process.execPath): string | null {
  const starts: string[] = [];
  const seen = new Set<string>();
  const push = (value: any) => {
    const raw = String(value == null ? "" : value).trim();
    if (!raw) return;
    let real = raw;
    try { real = fs.realpathSync(raw); } catch {}
    if (seen.has(real)) return;
    seen.add(real);
    starts.push(real);
  };
  push(start);
  push(process.argv[1]);
  push(execPath);
  try { push(require.main && require.main.filename); } catch {}
  try { push(require.resolve(PI_PACKAGE_NAME)); } catch {}
  for (const startPath of starts) {
    let dir = startPath;
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
    } catch {
      dir = path.dirname(dir);
    }
    for (let depth = 0; depth < 12 && dir; depth++) {
      const pkgFile = path.join(dir, "package.json");
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        if (pkg && pkg.name === PI_PACKAGE_NAME && typeof pkg.version === "string" && pkg.version.trim()) {
          return pkg.version.trim();
        }
      } catch {}
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

let piVersionMemo: { value: string | null } | null = null;

/** pi version for this process (shared by registration frame and get_host_diag): scans disk only once. */
export function currentPiVersion(): string | null {
  if (!piVersionMemo) piVersionMemo = { value: readPiVersion(process.argv[1]) };
  return piVersionMemo.value;
}

/** Prominent warning when the attach window is closed, especially for legacy configs that only set
 *  PI_REMOTE_RELAY/PI_REMOTE_TOKEN without PI_REMOTE_DEVICE_ID (so the window file can never match).
 *  Returns warning text only without changing gate behavior (PI_REMOTE_ALWAYS_ONLINE=1 still bypasses). */
export function attachGateHint(verdict: any, env: any, file: string) {
  const reason = verdict && verdict.reason;
  const windowFile = String(file || "");
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (reason === "missing") {
    return "Warning: attach window file not found (" + windowFile + "); relay is disconnected. "
      + (deviceId ? "" : "PI_REMOTE_DEVICE_ID is not set, so legacy PI_REMOTE_RELAY/PI_REMOTE_TOKEN config will not connect. ")
      + "Open the attach window in the web UI (and ensure PI_REMOTE_DEVICE_ID is configured), or temporarily set PI_REMOTE_ALWAYS_ONLINE=1.";
  }
  if (reason === "device") {
    return deviceId
      ? "Warning: attach window deviceId does not match local PI_REMOTE_DEVICE_ID (" + deviceId + ") (" + windowFile + "); relay is disconnected. Reopen the attach window."
      : "Warning: missing PI_REMOTE_DEVICE_ID, so attach window (" + windowFile + ") cannot match and relay will not connect. Configure a device ID and reopen the attach window, or temporarily set PI_REMOTE_ALWAYS_ONLINE=1.";
  }
  if (reason === "parse") return "Warning: attach window file is corrupted (" + windowFile + "); relay is disconnected. Reopen the attach window.";
  if (reason === "dead") return "Warning: attach window process has exited (" + windowFile + "); relay is disconnected. Reopen the attach window.";
  return null; // expired is normal rotation; do not spam logs.
}

/** Warning for public ws:// relay URLs: still connects (avoids breaking existing setups), while logging plaintext risk. */
export function insecureRelayWarning(relayUrl: any) {
  let u: URL;
  try {
    u = new URL(String(relayUrl || ""));
  } catch {
    return null;
  }
  if (u.protocol !== "ws:") return null;
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host);
  if (loopback) return null;
  return "Warning: relay URL " + relayUrl + " uses plaintext ws:// on a non-loopback host; tokens and messages travel unencrypted. Consider switching to wss:// or an SSH tunnel.";
}

// ================ [source: extension/src/auto-online.ts] ================
export const AUTO_PROFILE_FILE_NAME = "pi-remote.json";
export const STANDALONE_ENV_FILE_NAME = "pi-remote.env";
export const AUTO_ATTACH_LOCK_SUFFIX = ".autostart.lock";
export const AUTO_ATTACH_LOCK_STALE_MS = 15_000;
export const AUTO_ATTACH_COOLDOWN_MS = 20_000;
const DEVICE_KEY_FILE_NAME = "pi-remote-device.key.json";

export interface AutoOnlineProfile {
  hydrated: boolean;
  source: string | null;
  profilePath: string;
  rootDir: string | null;
  envFile: string | null;
  attachScript: string | null;
  autoAttach: boolean;
}

export function agentDirOf(env: any = process.env, home: string = os.homedir()): string {
  return settingsAgentDir(env, home);
}

export function autoProfilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(agentDirOf(env, home), AUTO_PROFILE_FILE_NAME);
}

function unquoteEnvValue(raw: string): string {
  let v = String(raw ?? "").trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

/** Parse a `.env` file with the same rules as deploy/lib/attach-env.cjs (no shell evaluation). */
export function parseSimpleEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    if (!key || /\s/.test(key)) continue;
    out[key] = unquoteEnvValue(s.slice(eq + 1));
  }
  return out;
}

function isFalsyFlag(value: unknown): boolean {
  return /^(0|false|off|no)$/i.test(String(value ?? "").trim());
}

function isTruthyFlag(value: unknown): boolean {
  return /^(1|true|on|yes)$/i.test(String(value ?? "").trim());
}

function resolveNodeExecutable(execPath: string = process.execPath): string {
  const p = String(execPath || "").trim();
  if (p && /^node(?:\.exe)?$/i.test(path.basename(p))) return p;
  return "node";
}

export function readAutoProfileFile(
  env: any = process.env,
  opts: { home?: string; fsImpl?: any } = {},
): { path: string; data: Record<string, any> | null } {
  const fsImpl = opts.fsImpl || fs;
  const home = opts.home || os.homedir();
  const file = autoProfilePath(env, home);
  try {
    const raw = fsImpl.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { path: file, data: parsed };
    }
  } catch {}
  return { path: file, data: null };
}

/**
 * Hydrate missing `PI_REMOTE_*` env vars from the user's profile (`~/.pi/agent/pi-remote.json`
 * or `~/.pi/agent/pi-remote.env`) so simply running `pi` in any terminal works without a wrapper script.
 *
 * Isolation & precedence guarantees:
 * - Explicit `process.env` keys ALWAYS win and are never overwritten.
 * - `PI_REMOTE_NO_AUTO_ENV=1` completely disables profile discovery.
 * - If an explicit `PI_REMOTE_ATTACH_FILE` is already present in `env` and `PI_REMOTE_AUTO_ATTACH`
 *   is not explicitly truthy, skips reading `~/.pi/agent/pi-remote.json` so isolated tests and
 *   custom attach instances never pick up the user's global profile.
 */
export function hydrateAutoEnv(
  env: any = process.env,
  opts: { home?: string; fsImpl?: any } = {},
): AutoOnlineProfile {
  const fsImpl = opts.fsImpl || fs;
  const home = opts.home || os.homedir();
  const profileFile = autoProfilePath(env, home);
  const empty: AutoOnlineProfile = {
    hydrated: false,
    source: null,
    profilePath: profileFile,
    rootDir: null,
    envFile: null,
    attachScript: null,
    autoAttach: false,
  };
  if (!env || typeof env !== "object") return empty;
  if (String(env.PI_REMOTE_NO_AUTO_ENV || "").trim() === "1") return empty;

  const explicitAttachFile = typeof env.PI_REMOTE_ATTACH_FILE === "string" && env.PI_REMOTE_ATTACH_FILE.trim() !== "";
  const explicitAutoAttachOn = isTruthyFlag(env.PI_REMOTE_AUTO_ATTACH);
  if (explicitAttachFile && !explicitAutoAttachOn) {
    return empty;
  }

  const profileRes = readAutoProfileFile(env, { home, fsImpl });
  const profile = profileRes.data;
  const rootDir =
    profile && typeof profile.rootDir === "string" && profile.rootDir.trim()
      ? path.resolve(profile.rootDir.trim())
      : null;

  let attachScript: string | null = null;
  if (profile && typeof profile.attachScript === "string" && profile.attachScript.trim()) {
    attachScript = path.resolve(profile.attachScript.trim());
  } else if (rootDir) {
    attachScript = path.join(rootDir, "deploy", "attach.cjs");
  }

  // Candidate .env precedence: PI_REMOTE_PI_ENV_FILE > PI_REMOTE_ENV > ~/.pi/agent/pi-remote.env > profile.envFile > <rootDir>/.env
  const candidates: Array<{ file: string; source: string }> = [];
  const pushCandidate = (rawPath: unknown, source: string) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolved = path.resolve(rawPath.trim());
    if (!candidates.some((c) => c.file === resolved)) candidates.push({ file: resolved, source });
  };
  pushCandidate(env.PI_REMOTE_PI_ENV_FILE, "PI_REMOTE_PI_ENV_FILE");
  pushCandidate(env.PI_REMOTE_ENV, "PI_REMOTE_ENV");
  pushCandidate(path.join(agentDirOf(env, home), STANDALONE_ENV_FILE_NAME), STANDALONE_ENV_FILE_NAME);
  if (profile && typeof profile.envFile === "string") pushCandidate(profile.envFile, AUTO_PROFILE_FILE_NAME);
  if (rootDir) pushCandidate(path.join(rootDir, ".env"), "rootDir");

  let envFile: string | null = null;
  let source: string | null = null;
  for (const c of candidates) {
    try {
      if (fsImpl.existsSync(c.file) && fsImpl.statSync(c.file).isFile()) {
        envFile = c.file;
        source = c.source;
        break;
      }
    } catch {}
  }

  let hydrated = false;
  if (envFile) {
    try {
      const vars = parseSimpleEnv(fsImpl.readFileSync(envFile, "utf8"));
      const envDir = path.dirname(envFile);
      for (const [key, val] of Object.entries(vars)) {
        if (["PI_REMOTE_LAUNCH_ID", "PI_REMOTE_LAUNCH_VALUES", "PI_REMOTE_PROFILE_BOUND", "PI_REMOTE_PID_FILE", "PI_REMOTE_EXIT_FILE", "PI_REMOTE_HIDDEN_SESSION"].includes(key)) continue;
        if (!key.startsWith("PI_REMOTE_")) continue;
        if (!val) continue;
        if (key === "PI_REMOTE_PROJECTS" && (!env[key]?.trim() || env[key] === val)) {
          env[key] = profileDirectories(val, process.platform, home, envDir).join(";");
          hydrated = true;
          continue;
        }
        if (typeof env[key] === "string" && env[key].trim() !== "") continue;
        if (key === "PI_REMOTE_DEVICE_KEY_FILE" || key === "PI_REMOTE_ATTACH_FILE") {
          env[key] = path.resolve(envDir, val);
        } else {
          env[key] = val;
        }
        hydrated = true;
      }
      // Key-paired installs may place pi-remote-device.key.json right next to .env without setting PI_REMOTE_DEVICE_KEY_FILE.
      if (!(typeof env.PI_REMOTE_DEVICE_KEY_FILE === "string" && env.PI_REMOTE_DEVICE_KEY_FILE.trim())) {
        const siblingKey = path.join(envDir, DEVICE_KEY_FILE_NAME);
        try {
          if (fsImpl.existsSync(siblingKey) && fsImpl.statSync(siblingKey).isFile()) {
            env.PI_REMOTE_DEVICE_KEY_FILE = siblingKey;
            hydrated = true;
          }
        } catch {}
      }
    } catch (e: any) {
      log("Failed to read auto-config file:", envFile, e?.message || String(e));
    }
  }

  let attachExists = false;
  if (attachScript) {
    try {
      attachExists = fsImpl.existsSync(attachScript) && fsImpl.statSync(attachScript).isFile();
    } catch {
      attachExists = false;
    }
  }

  const disabledByEnv =
    isFalsyFlag(env.PI_REMOTE_AUTO_ATTACH) ||
    isTruthyFlag(env.PI_REMOTE_NO_AUTO_ATTACH) ||
    isTruthyFlag(env.PI_REMOTE_REQUIRE_ATTACH);
  const disabledByProfile = profile && profile.autoAttach === false && !explicitAutoAttachOn;
  const autoAttach = !disabledByEnv && !disabledByProfile && attachExists && !!envFile;

  return {
    hydrated,
    source,
    profilePath: profileFile,
    rootDir,
    envFile,
    attachScript: attachExists ? attachScript : null,
    autoAttach,
  };
}

/**
 * If `.env` initially lacked `PI_REMOTE_DEVICE_ID` and background attach auto-initialized it,
 * pick it up into `env` without requiring the user to restart `pi`.
 */
export function refreshDeviceIdFromEnvFile(
  env: any = process.env,
  envFile: string | null | undefined,
  fsImpl: any = fs,
): string {
  const existing = env && typeof env.PI_REMOTE_DEVICE_ID === "string" ? env.PI_REMOTE_DEVICE_ID.trim() : "";
  if (existing) return existing;
  if (!envFile) return "";
  try {
    const vars = parseSimpleEnv(fsImpl.readFileSync(envFile, "utf8"));
    const fresh = typeof vars.PI_REMOTE_DEVICE_ID === "string" ? vars.PI_REMOTE_DEVICE_ID.trim() : "";
    if (fresh) {
      env.PI_REMOTE_DEVICE_ID = fresh;
      return fresh;
    }
  } catch {}
  return "";
}

function tryAcquireAutoAttachLock(
  lockFile: string,
  now: number,
  id: string,
  fsImpl: any = fs,
  alive: (pid: number, birth?: string) => boolean = pidAlive,
): boolean {
  try {
    fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch {}
  const tryCreateAt = (target: string, token: string): string => {
    const birth = piProcessIdentity(process.pid)?.birth;
    const payload = JSON.stringify({ pid: process.pid, at: now, id: token, ...(birth ? { birth } : {}) });
    const tmp = target + "." + token + ".tmp";
    try {
      fsImpl.writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
      fsImpl.linkSync(tmp, target);
    } finally { try { fsImpl.unlinkSync(tmp); } catch {} }
    return payload;
  };
  const releaseIfOwned = (target: string, expectedRaw: string) => {
    try {
      if (fsImpl.readFileSync(target, "utf8") === expectedRaw) fsImpl.unlinkSync(target);
    } catch {}
  };
  const statOf = (target: string) => (fsImpl.lstatSync ? fsImpl.lstatSync(target) : fsImpl.statSync(target));
  type EntryState = { stale: boolean; raw: string | null; missing?: boolean; dev?: any; ino?: any; ctimeMs?: number; mtimeMs?: number };
  const isStale = (target: string): EntryState => {
    let st: any = null;
    try {
      st = statOf(target);
    } catch (statErr: any) {
      if (statErr?.code === "ENOENT") return { stale: true, raw: null, missing: true };
    }
    const idFields = st ? { dev: st.dev, ino: st.ino, ctimeMs: st.ctimeMs, mtimeMs: st.mtimeMs } : {};
    try {
      const raw = fsImpl.readFileSync(target, "utf8");
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
      const at = Number(parsed && parsed.at);
      const ownerPid = Number(parsed && parsed.pid);
      const birth = typeof parsed?.birth === "string" && /^\d{1,24}$/.test(parsed.birth) ? parsed.birth : undefined;
      const staleByTime = !Number.isFinite(at) || now - at > AUTO_ATTACH_LOCK_STALE_MS;
      const staleByPid = Number.isInteger(ownerPid) && ownerPid > 0 && !alive(ownerPid, birth);
      if (!staleByTime && !staleByPid && at <= now + AUTO_ATTACH_LOCK_STALE_MS) return { stale: false, raw, ...idFields };
      return { stale: true, raw, ...idFields };
    } catch (e: any) {
      if (e?.code === "ENOENT") return { stale: true, raw: null, missing: true };
      if (st && now - st.mtimeMs > AUTO_ATTACH_LOCK_STALE_MS) {
        return { stale: true, raw: null, ...idFields };
      }
      return { stale: false, raw: null, ...idFields };
    }
  };
  const sameIdentity = (a: EntryState, b: EntryState): boolean => {
    if (a.missing || b.missing) return false;
    if (a.raw !== null ? b.raw !== a.raw : b.raw !== null) return false;
    return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
  };
  const MAX_RECOVER_DEPTH = 6;
  const claimAt = (target: string, token: string, depth: number): string | null => {
    try {
      return tryCreateAt(target, token);
    } catch (e: any) {
      if (!e || e.code !== "EEXIST") return null;
    }
    const initial = isStale(target);
    if (!initial.stale) return null;
    if (initial.missing) {
      try { return tryCreateAt(target, token); } catch { return null; }
    }
    if (depth >= MAX_RECOVER_DEPTH) return null;
    // Serialize stale recovery recursively (matching relay/dirLock.js) so two
    // processes cannot race to unlink the same stale lock or .recover guard
    // and remove another live process's fresh entry.
    const guard = target + ".recover";
    const guardToken = token + "-r" + (depth + 1);
    const guardRaw = claimAt(guard, guardToken, depth + 1);
    if (guardRaw === null) return null;
    try {
      const current = isStale(target);
      if (!current.stale) return null;
      if (current.missing) return tryCreateAt(target, token);
      if (!sameIdentity(initial, current)) return null;
      try { fsImpl.unlinkSync(target); } catch (unlinkErr: any) {
        if (unlinkErr?.code !== "ENOENT") return null;
      }
      return tryCreateAt(target, token);
    } catch {
      return null;
    } finally {
      releaseIfOwned(guard, guardRaw);
    }
  };
  return claimAt(lockFile, id, 0) !== null;
}

export interface AutoAttachSpawnResult {
  spawned: boolean;
  reason: string;
  pid?: number;
}

/**
 * Silently spawn `deploy/attach.cjs --auto-background` when plain `pi` starts without an active
 * attach window. Uses an atomic lockfile so concurrent `pi` terminals only spawn a single daemon.
 */
export function maybeSpawnAutoAttach(opts: {
  profile: AutoOnlineProfile | null | undefined;
  env?: any;
  cwd?: string | null;
  now?: number;
  fsImpl?: any;
  spawnImpl?: any;
  alive?: (pid: number) => boolean;
  execPath?: string;
}): AutoAttachSpawnResult {
  const env = opts.env || process.env;
  const fsImpl = opts.fsImpl || fs;
  const spawnImpl = opts.spawnImpl || spawn;
  const alive = opts.alive || pidAlive;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const profile = opts.profile;

  if (!profile || !profile.autoAttach || !profile.attachScript || !profile.envFile) {
    return { spawned: false, reason: "disabled" };
  }
  if (String(env.PI_REMOTE_ALWAYS_ONLINE || "").trim() === "1") {
    return { spawned: false, reason: "always_online" };
  }
  const attachFile = attachStatePath(env);
  if (attachWindowOpen(attachFile, env, now)) {
    return { spawned: false, reason: "already_open" };
  }

  const begun = Math.round(Date.now() - process.uptime() * 1000);
  const intent = readWindowControl(attachFile, env, fsImpl);
  if (intent && intent.mode !== "open" && !(intent.mode === "closed" && begun > intent.at)) {
    return { spawned: false, reason: "paused" };
  }
  try {
    const owner = JSON.parse(fsImpl.readFileSync(attachFile + ".owner", "utf8"));
    if (owner && pidAlive(Number(owner.pid), owner.birth)) return { spawned: false, reason: "locked" };
  } catch {}
  const id = crypto.randomUUID();
  const lockFile = attachFile + AUTO_ATTACH_LOCK_SUFFIX;
  if (!tryAcquireAutoAttachLock(lockFile, now, id, fsImpl, alive)) {
    return { spawned: false, reason: "locked" };
  }

  const release = () => {
    try {
      if (JSON.parse(fsImpl.readFileSync(lockFile, "utf8")).id === id) fsImpl.unlinkSync(lockFile);
    } catch {}
  };
  try {
    // Re-check after acquiring lock in case another process just wrote remote-attach.json.
    if (attachWindowOpen(attachFile, env, now)) {
      release();
      return { spawned: false, reason: "already_open" };
    }
    const args = [profile.attachScript, "--env", profile.envFile, "--allow-remote", "--auto-background"];
    if (opts.cwd && typeof opts.cwd === "string" && opts.cwd.trim()) {
      args.push("--project", opts.cwd.trim());
    }
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) continue;
      if (["PI_REMOTE_PID_FILE", "PI_REMOTE_EXIT_FILE", "PI_REMOTE_SUPERVISED", "PI_REMOTE_WINDOW_VALUES", "PI_REMOTE_LAUNCH_VALUES",
        "PI_REMOTE_HIDDEN_SESSION", "PI_REMOTE_HIDDEN_LOG_FILE", "PI_REMOTE_CLOSE_ON_EXIT", "PI_REMOTE_LAUNCH_ID"].includes(k)) continue;
      childEnv[k] = String(v);
    }
    if (childEnv.PI_CODING_AGENT_DIR) childEnv.PI_CODING_AGENT_DIR = agentDirOf(env);
    if (childEnv.PI_CODING_AGENT_SESSION_DIR) {
      childEnv.PI_CODING_AGENT_SESSION_DIR = settingsAgentDir({ PI_CODING_AGENT_DIR: childEnv.PI_CODING_AGENT_SESSION_DIR });
    }
    childEnv.PI_REMOTE_AUTOSTART_ID = id;
    childEnv.PI_REMOTE_AUTOSTART_AT = String(begun);
    const nodeBin = resolveNodeExecutable(opts.execPath);
    const child = spawnImpl(nodeBin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv,
    });
    if (child && typeof child.once === "function") {
      child.once("error", () => { release(); log("Background attach could not be started. Check the Node executable."); });
      child.once("exit", release);
    }
    if (child && typeof child.unref === "function") child.unref();
    const pid = child && typeof child.pid === "number" ? child.pid : undefined;
    log("No active attach window detected; silently started background attach" + (pid ? ` (pid=${pid})` : ""));
    return { spawned: true, reason: "spawned", pid };
  } catch (e: any) {
    release();
    log("Failed to auto-start background attach:", e?.message || String(e));
    return { spawned: false, reason: "spawn_error" };
  }
}

/** Local-only user intent. The owning launcher acknowledges through its
 * watcher and performs graceful shutdown. Never signal an unverified PID. */
export function setWindowControl(env: any, mode: "paused" | "open", fsImpl: any = fs) {
  const file = attachStatePath(env);
  const deviceId = String(env.PI_REMOTE_DEVICE_ID || "").trim();
  if (!deviceId) return false;
  const control = readWindowControl(file, env, fsImpl);
  if (control?.mode === "invalid") return false;
  try {
    const state = JSON.parse(fsImpl.readFileSync(file, "utf8"));
    if (state.deviceId !== deviceId || (env.PI_REMOTE_RELAY && env.PI_REMOTE_RELAY !== state.relay)) return false;
    if (mode === "paused" && !state.windowId && pidAlive(Number(state.pid))) return false;
  } catch (error: any) { if (error?.code !== "ENOENT") return false; }
  const id = crypto.randomUUID();
  const tmp = file + "." + id + ".tmp";
  try {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(tmp, JSON.stringify({ v: 1, id, mode, deviceId, at: Date.now() }), { flag: "wx", mode: 0o600, flush: true });
    fsImpl.renameSync(tmp, file + ".control.json");
    return true;
  } catch { return false; }
  finally { try { fsImpl.unlinkSync(tmp); } catch {} }
}

export function stopAttachWindow(env: any = process.env, opts: { fsImpl?: any } = {}): { stopped: boolean; reason: string; pid?: number } {
  const paused = setWindowControl(env, "paused", opts.fsImpl || fs);
  return { stopped: paused, reason: paused ? "paused" : "not_verified" };
}

// ================ [source: extension/src/file-prefetch.ts] ================
/**
 * Automatic prefetching of files referenced in model replies (file_cache_put) and write invalidation (file_cache_invalidate).
 *
 * Transport and safety rules:
 *   - Triggered asynchronously only when an assistant message finishes (message_end), staggered at 25ms, never blocking live conversation events;
 *   - At most 8 files prefetched per reply, max 512 KB per file (larger files are fetched on demand via get_file, up to 5 MB);
 *   - Strictly goes through the resolveFileInRoot / readFileInRoot path jail; only uploads regular UTF-8 text or small images inside cwd, skipping out-of-bounds or binary files;
 *   - Never prefetches plaintext to the relay for encrypted rooms (contentReady / roomKeyCache);
 *   - Deduplicates locally by (roomId, realPath, mtimeMs, size) for 4 minutes to avoid re-uploading unchanged files;
 *   - Sends file_cache_invalidate immediately after write/edit tools finish so stale content is not served within the 5-minute TTL.
 */


export const PREFETCH_MAX_FILES_PER_MSG = 8;
export const PREFETCH_MAX_BYTES = 512 * 1024;
export const PREFETCH_DEDUPE_MS = 4 * 60 * 1000;
const PREFETCH_STAGGER_MS = 25;
const PREFETCH_LOCAL_CACHE_MAX = 128;

const PREFETCH_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "json", "jsonc", "json5", "jsonl", "ndjson",
  "md", "mdx", "markdown", "rst", "org", "tex", "bib",
  "css", "scss", "sass", "less", "styl", "html", "htm", "vue", "svelte", "astro",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd",
  "py", "pyi", "ipynb", "rb", "go", "rs", "java", "kt", "kts", "scala", "swift",
  "c", "cc", "cpp", "cxx", "h", "hpp", "hh", "cs", "csproj", "sln", "fs", "fsx",
  "lua", "pl", "pm", "php", "r", "ex", "exs", "erl", "clj", "dart", "zig", "sol", "nix",
  "proto", "graphql", "gql", "prisma", "sql", "xml", "plist", "svg", "csv", "tsv",
  "txt", "text", "log", "lock", "diff", "patch", "gradle", "cmake", "mk", "tf", "tfvars", "hcl",
  "service", "socket", "timer", "desktop",
  "png", "jpg", "jpeg", "gif", "webp",
]);

const PREFETCH_FILENAMES = new Set([
  "makefile", "gnumakefile", "dockerfile", "containerfile", "procfile",
  "gemfile", "rakefile", "brewfile", "vagrantfile", "caddyfile", "justfile",
  "taskfile", "jenkinsfile", "codeowners", "go.mod", "go.sum", "go.work",
  "license", "licence", "readme", "changelog", "changes", "contributing", "authors", "notice",
]);

const PREFETCH_DOTFILES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".npmrc", ".nvmrc", ".yarnrc",
  ".prettierrc", ".prettierignore", ".eslintrc", ".eslintignore", ".editorconfig",
  ".dockerignore", ".bashrc", ".zshrc", ".profile", ".env",
]);

const MUTATING_FILE_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "str_replace", "create_file"]);
const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const URL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript|vbscript|blob|about):)/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_RE = /^[a-z]:[/\\]/i;
const SHELL_META_RE = /[|&;<>$`*?{}\[\]()=!\u0000-\u001f]/;
const DOMAIN_SEG_RE = /^[a-z0-9-]+\.(?:com|net|org|io|dev|app|ai|cn|edu|gov|co|me|xyz|tv|gg)$/i;

function decodeFileUriLocal(raw: string): string | null {
  const noHash = raw.split("#")[0].split("?")[0];
  const m = /^file:\/\/([^/?#]*)(\/[^?#]*)/i.exec(noHash);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (host && host !== "localhost") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (/^\/[a-z]:\//i.test(decoded)) return decoded.slice(1);
  return decoded;
}

function cleanRefCandidate(raw: string, allowSpaces: boolean): string | null {
  let text = String(raw || "").trim();
  if (!text || text.length > 240) return null;
  if (text.length > 1 && ((text[0] === '"' && text.endsWith('"')) || (text[0] === "'" && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  if (/^file:/i.test(text)) {
    const decoded = decodeFileUriLocal(text);
    if (!decoded) return null;
    text = decoded;
  } else {
    if (text.startsWith("#") || text.startsWith("//") || /^www\./i.test(text) || URL_SCHEME_RE.test(text)) return null;
    const hashIdx = text.indexOf("#");
    if (hashIdx >= 0) text = text.slice(0, hashIdx);
    const queryIdx = text.indexOf("?");
    if (queryIdx >= 0) text = text.slice(0, queryIdx);
    if (allowSpaces && text.includes("%")) {
      try { text = decodeURIComponent(text); } catch { return null; }
    }
  }
  text = text.replace(LINE_SUFFIX_RE, "").trim();
  if (SCHEME_RE.test(text) && !WIN_DRIVE_RE.test(text)) return null;
  if (!text || text.length > 240 || /[\r\n\u0000]/.test(text)) return null;
  if (!allowSpaces && /\s/.test(text)) return null;
  if (SHELL_META_RE.test(text) || text.startsWith("-")) return null;
  const norm = text.replace(/\\/g, "/");
  const slash = norm.indexOf("/");
  if (slash > 0 && DOMAIN_SEG_RE.test(norm.slice(0, slash))) return null;
  const base = norm.split("/").pop() || "";
  if (!base || base === "." || base === "..") return null;
  const lower = base.toLowerCase();
  if (PREFETCH_FILENAMES.has(lower) || PREFETCH_DOTFILES.has(lower) || /^\.env(?:\..+)?$/i.test(base)) return text;
  const extMatch = /\.([A-Za-z0-9]+)$/.exec(base);
  if (!extMatch || !PREFETCH_EXTENSIONS.has(extMatch[1].toLowerCase())) return null;
  if (/^\d+(?:\.\d+)+$/.test(base)) return null;
  return text;
}

/** Strip fenced code blocks (```...``` / ~~~...~~~) so only file references in reply prose are scanned. */
function stripFencedCodeBlocks(markdown: string): string {
  const lines = String(markdown || "").split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fenceChar) {
      if (m) {
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        continue;
      }
      out.push(line);
    } else if (m && m[1][0] === fenceChar && m[1].length >= fenceLen && /^\s*$/.test(line.slice(m[0].length))) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return out.join("\n");
}

/** Extract referenced file paths from assistant reply Markdown (Markdown links, inline code, bare prose paths). */
export function extractFileRefsFromText(markdown: string, limit: number = PREFETCH_MAX_FILES_PER_MSG): string[] {
  const body = stripFencedCodeBlocks(markdown);
  if (!body.trim()) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null) => {
    if (!candidate || results.length >= limit) return;
    const key = candidate.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!key || seen.has(key)) return;
    seen.add(key);
    results.push(candidate);
  };

  // 1. Markdown links [label](href)
  const linkRe = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(body)) !== null && results.length < limit) {
    if (m[0].startsWith("!")) continue;
    const rawHref = m[1].trim().replace(/^<|>$/g, "").split(/\s+/)[0];
    push(cleanRefCandidate(rawHref, true));
  }

  // 2. Inline code `path/to/file.ts:10-20`
  const codeRe = /`([^`\r\n]{1,240})`/g;
  while ((m = codeRe.exec(body)) !== null && results.length < limit) {
    push(cleanRefCandidate(m[1], false));
  }

  // 3. Bare paths in prose (must contain `/`, `\`, or `file://`; skips text already covered by links and inline code)
  const plain = body.replace(linkRe, " ").replace(codeRe, " ");
  if (plain.includes("/") || plain.includes("\\")) {
    const bareRe =
      /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|file:\/\/[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|(?:[A-Za-z]:[\\/]|~\/|\.\.?[\\/]|\/|[A-Za-z0-9._-]+[\\/])[A-Za-z0-9._\\/#:@+-]+/gi;
    while ((m = bareRe.exec(plain)) !== null && results.length < limit) {
      const raw = m[0];
      if (/^(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)/i.test(raw)) continue;
      const start = m.index;
      if (start > 0 && /[A-Za-z0-9_@]/.test(plain[start - 1])) continue;
      if (start >= 3 && plain.slice(start - 3, start) === "://") continue;
      const trimmed = raw.replace(/[.,;:!?]+$/, "");
      if (!trimmed || /^[^/\\]+@/.test(trimmed)) continue;
      if (!/^file:/i.test(trimmed) && !trimmed.includes("/") && !trimmed.includes("\\")) continue;
      push(cleanRefCandidate(trimmed, false));
    }
  }

  return results;
}

function extractToolPathsFromArgs(args: any): string[] {
  if (!args || typeof args !== "object") return [];
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  }
  return out;
}

function resolveRefWithToolHints(refPath: string, toolPaths: string[]): string {
  const normReq = refPath.replace(/\\/g, "/");
  if (normReq.startsWith("/") || WIN_DRIVE_RE.test(normReq) || normReq.startsWith("./") || normReq.startsWith("../")) {
    return refPath;
  }
  const suffix = "/" + normReq;
  for (const cand of toolPaths) {
    const normCand = cand.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (normCand === normReq || normCand.endsWith(suffix)) return cand;
  }
  const suffixLower = suffix.toLowerCase();
  const reqLower = normReq.toLowerCase();
  for (const cand of toolPaths) {
    const normCand = cand.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase();
    if (normCand === reqLower || normCand.endsWith(suffixLower)) return cand;
  }
  return refPath;
}

function isRoomEncryptedOnBridge(bridge: any): boolean {
  if (!bridge) return true;
  if (typeof bridge.contentReady === "function" && bridge.contentReady()) return true;
  if (bridge.roomId && bridge.roomKeyCache && bridge.roomKeyCache.has(bridge.roomId)) return true;
  return false;
}

function extractAssistantTextAndToolPaths(message: any): { text: string; toolPaths: string[] } {
  if (!message || typeof message !== "object") return { text: "", toolPaths: [] };
  if (typeof message.content === "string") return { text: message.content, toolPaths: [] };
  if (!Array.isArray(message.content)) return { text: "", toolPaths: [] };
  const textParts: string[] = [];
  const toolPaths: string[] = [];
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text);
    } else if ((block.type === "toolCall" || block.type === "tool_use") && block.arguments) {
      for (const p of extractToolPathsFromArgs(block.arguments)) toolPaths.push(p);
    } else if ((block.type === "toolCall" || block.type === "tool_use") && block.input) {
      for (const p of extractToolPathsFromArgs(block.input)) toolPaths.push(p);
    }
  }
  return { text: textParts.join("\n\n"), toolPaths: toolPaths.reverse() };
}

/**
 * When an assistant message finishes, asynchronously prefetch referenced files into the relay's 5-minute in-memory cache.
 */
export function bridgePrefetchMessageFiles(bridge: any, message: any) {
  if (!bridge || bridge.noFileCache) return;
  if (!bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!message || message.role !== "assistant") return;
  if (isRoomEncryptedOnBridge(bridge)) return;

  const { text, toolPaths } = extractAssistantTextAndToolPaths(message);
  if (!text) return;
  const refs = extractFileRefsFromText(text, PREFETCH_MAX_FILES_PER_MSG);
  if (!refs.length) return;

  const roomId = String(bridge.roomId);
  const cwd = String(bridge.cwd);
  const platform = bridge.platform || process.platform;
  const dedupeMap: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> =
    bridge.prefetchedFiles || (bridge.prefetchedFiles = new Map());

  refs.forEach((rawRef, idx) => {
    const timer = setTimeout(() => {
      if (!bridge.authed || bridge.noFileCache || bridge.roomId !== roomId || bridge.cwd !== cwd) return;
      if (isRoomEncryptedOnBridge(bridge)) return;
      const targetRef = resolveRefWithToolHints(rawRef, toolPaths);
      let real: string;
      let st: fs.Stats;
      try {
        real = resolveFileInRoot(cwd, targetRef, platform);
        st = fs.statSync(real);
      } catch {
        return;
      }
      if (!st.isFile() || st.size > PREFETCH_MAX_BYTES) return;
      const cacheKey = `${roomId}\0${real}`;
      const now = Date.now();
      const prev = dedupeMap.get(cacheKey);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && now - prev.uploadedAt < PREFETCH_DEDUPE_MS) {
        return;
      }
      let file: any;
      try {
        file = readFileInRoot(cwd, targetRef, platform);
      } catch {
        return;
      }
      // Re-check connection state after reading from disk.
      if (!bridge.authed || bridge.noFileCache || bridge.roomId !== roomId) return;
      bridge.send({
        type: "file_cache_put",
        room: roomId,
        cwd,
        path: targetRef,
        ...(file && file.resolvedPath ? { resolvedPath: file.resolvedPath } : {}),
        file,
      });
      if (dedupeMap.size >= PREFETCH_LOCAL_CACHE_MAX) {
        const oldestKey = dedupeMap.keys().next().value;
        if (oldestKey !== undefined) dedupeMap.delete(oldestKey);
      }
      dedupeMap.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, uploadedAt: now });
    }, idx * PREFETCH_STAGGER_MS);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
  });
}

/**
 * Immediately notify the relay to invalidate the 5-minute temporary cache for files modified by local write/edit tools.
 */
export function bridgeInvalidateFileCacheForTool(bridge: any, event: any) {
  if (!bridge || bridge.noFileCache || !bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!event || event.isError) return;
  const toolName = String(event.toolName || event.name || "").trim().toLowerCase();
  if (!MUTATING_FILE_TOOLS.has(toolName)) return;
  const paths = [
    ...extractToolPathsFromArgs(event.args),
    ...extractToolPathsFromArgs(event.input),
  ];
  if (!paths.length) return;
  const dedupeMap: Map<string, any> | undefined = bridge.prefetchedFiles;
  if (dedupeMap && dedupeMap.size > 0) {
    const platform = bridge.platform || process.platform;
    for (const p of paths) {
      try {
        const real = resolveFileInRoot(bridge.cwd, p, platform);
        dedupeMap.delete(`${bridge.roomId}\0${real}`);
      } catch {}
    }
  }
  bridge.send({
    type: "file_cache_invalidate",
    room: bridge.roomId,
    cwd: bridge.cwd,
    paths,
  });
}

// ================ [source: extension/src/dialog-approval.ts] ================
/* ---------------- Dialog observation (O1: dialog_open/close, ext_status, ext_notify) ----------------
 * Mechanism (verified in pi source, TUI review §3 N2): all extensions share the same uiContext object,
 * ctx.ui is a getter returning it, and methods are resolved by property lookup at call time. Wrapping
 * dialog and fire-and-forget methods on that object (capture args -> pass through) allows passive observation.
 * Because this relies on pi internals rather than documented APIs, three rules are mandatory:
 *  1) Self-check: if ui_prompt_start arrives without a tap capture, mark tap degraded and fall back to signal
 *     mode (UI shows only the ui_prompt waiting bar); expose tap status in host diagnostics.
 *  2) Fail-open: all capture logic is wrapped in try/catch and never affects calls, return values, or throws.
 *  3) Zero local impact: no delay, no altered return values, no changes to local rendering.
 * Wrap once and mark with TAP_TAG: on module reload or session switch, the new Bridge takes over via tapSink
 * without double-wrapping. If the host swaps the ui object, self-check reinstalls the tap.
 * All truncation limits come from PROTOCOL.limits rather than hardcoded numbers. */

/** Tap sink: always points to the currently active Bridge. Wrapped method closures never pin old instances. */
export const tapSink: { bridge: any } = { bridge: null };

export const TAP_TAG = "__piRemoteTapV1";

export const DIALOG_KINDS = new Set(["select", "confirm", "input", "editor"]);

export function dialogText(value: any, max: number): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

/** Cap select options: at most dialogOptionsMax items, each dialogOptionChars chars; includes optionsTotal when truncated. */
export function capDialogOptions(value: any): { options: string[]; optionsTotal?: number } {
  if (!Array.isArray(value)) return { options: [] };
  const all = value.map((v) => String(v ?? "").slice(0, PROTOCOL.limits.dialogOptionChars));
  const out: { options: string[]; optionsTotal?: number } = { options: all.slice(0, PROTOCOL.limits.dialogOptionsMax) };
  if (all.length > out.options.length) out.optionsTotal = all.length;
  return out;
}

/** Convert dialog args -> dialog_open frame (observation form). Field rules: protocol/v4.json dialog.observe. */
export function buildDialogOpen(kind: string, args: any[], dialogId: string, startedAt: number): any {
  const ev: any = { type: "dialog_open", dialogId, kind, startedAt };
  const title = dialogText(args[0], PROTOCOL.limits.dialogTitleMax);
  if (title !== undefined) ev.title = title;
  if (kind !== "editor") {
    const opts = args[2];
    const timeout = opts && typeof opts === "object" ? opts.timeout : undefined;
    if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) ev.timeout = timeout;
  }
  if (kind === "select" || kind === "multiselect") Object.assign(ev, capDialogOptions(args[1]));
  // Approval-gate selects carry the full command after a newline in the
  // prompt (see checkToolCallApproval): split it into title + message so
  // the card renders the complete command in its body instead of losing
  // everything past the 120-char title cap. Only the gate's own option
  // triple marks a select as an approval; other selects keep the prompt
  // verbatim in the title, exactly as before.
  if (kind === "select" && typeof args[0] === "string" && args[0].includes("\n")) {
    const opts = (ev as any).options as string[] | undefined;
    if (opts && opts.length === 3 && opts[0] === APPROVAL_CHOICE_ONCE && opts[1] === APPROVAL_CHOICE_SESSION && opts[2] === APPROVAL_CHOICE_DENY) {
      const nl = args[0].indexOf("\n");
      const rest = args[0].slice(nl + 1).trim();
      if (rest) {
        ev.title = args[0].slice(0, nl).slice(0, PROTOCOL.limits.dialogTitleMax);
        ev.message = rest.slice(0, PROTOCOL.limits.dialogTextMax);
      }
    }
  }
  if (kind === "multiselect") {
    // Send the selection count range on the frame (used for UI counter and confirm button state),
    // clamped identically to bridge-side validation (dialogAnswerValue) so clients need not guess defaults.
    const range = multiSelectRange(Array.isArray(args[1]) ? args[1].length : 0, args[2]?.minSelect, args[2]?.maxSelect);
    ev.minSelect = range.min;
    ev.maxSelect = range.max;
  } else if (kind === "confirm") {
    const message = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (message !== undefined) ev.message = message;
  } else if (kind === "input") {
    const placeholder = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (placeholder !== undefined) ev.placeholder = placeholder;
  } else if (kind === "editor") {
    const prefill = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (prefill !== undefined) ev.prefill = prefill;
  }
  return ev;
}

/* ---------------- G1 ask_user tool / G2 tool approval gate (design-ask-cards.md §3/§4) ----------------
 * Both produce dialogs by calling the four native ctx.ui methods, so traffic flows through the existing tap
 * pipeline (O1 observe / O2 takeover / fail-open) with no extra protocol frames.
 * G3 multi-select (§5 route B) is the single exception: pi has no native multi-select dialog, so ask_user's
 * multi mode registers a held kind=multiselect dialog directly on the bridge (protocol addition: dialog.multiselect
 * cap + dialog_answer.values); local fallback composes sequential confirm prompts.
 * Switch defaults: ask_user ON (2026-10-30 ruling; PI_REMOTE_ASK_USER=0 opts
 * out), approval gate OFF (PI_REMOTE_APPROVAL_GATE=1 opts in). State lives in
 * bridge memory only (same discipline as dialogRemoteAnswer; a restart
 * returns to these defaults) and changes at runtime via ask_user_switch /
 * approval_gate_switch frames.
 * The approval gate is the only fail-closed point here: if approval cannot be obtained
 * (timeout/cancel/deny/no UI), block the call (§7). Other paths remain fail-open. */

export const ASK_USER_TOOL_NAME = "ask_user";

export const ASK_FREE_TEXT_SENTINEL = "Other (type your own)...";

export const ASK_UNANSWERED_TEXT = "The user did not answer (cancelled or timed out). Make a reasonable assumption to continue and state that assumption in your reply.";

// Pure English wire protocol IDs (no legacy Chinese compatibility).
export const APPROVAL_CHOICE_ONCE = "Allow once";

export const APPROVAL_CHOICE_SESSION = "Allow for this session";

export const APPROVAL_CHOICE_DENY = "Deny";

export const APPROVAL_GATE_TIERS = ["high-risk", "all-non-readonly", "list"];

export const APPROVAL_SCOPES = ["read-only", "workspace", "full"] as const;

export type ApprovalPolicyScope = (typeof APPROVAL_SCOPES)[number];

export const APPROVAL_READONLY_TOOLS = new Set(["read", "read_file", "grep", "search_files", "ls", "find", "list_files", "tool_search", "searchTools", "search_tools"]);

export const APPROVAL_WORKSPACE_WRITE_TOOLS = new Set(["edit", "edit_file", "write", "write_file"]);

const APPROVAL_COMPOUND_SHELL_RE = /(?:&&|\|\||[;|`<>]|\$\(|&)/;

/** JSON Schema for ask_user parameters (handwritten to stay zero-dependency; pi validates against TypeBox shape). */
export const ASK_USER_PARAMETERS: any = {
  type: "object",
  properties: {
    question: { type: "string", description: "The question to ask the user (single sentence, ideally <= 120 chars; shown verbatim as the dialog title)" },
    options: { type: "array", items: { type: "string" }, description: "Selectable options (2-20 items, each <= 80 chars). Provide options for choice questions; omit for free-text input" },
    recommended: { type: "number", description: "0-based index of the recommended option. Adds the \" (Recommended)\" suffix without pre-selecting" },
    allowFreeText: { type: "boolean", description: "For single-select, append \"Other (type your own)...\" for custom input (default true)" },
    multi: { type: "boolean", description: "When true, options render as a multi-select question (pick multiple items and submit together). Mutually exclusive with kind:\"confirm\"; free-text option is not supported in multi-select" },
    minSelect: { type: "number", description: "Minimum selections required in multi-select (default 1; pass 0 to allow selecting none)" },
    maxSelect: { type: "number", description: "Maximum selections allowed in multi-select (default: number of options)" },
    kind: { type: "string", enum: ["confirm"], description: "Pass \"confirm\" for a binary confirmation prompt (ignores options); detail serves as the description" },
    detail: { type: "string", description: "Description text for kind:\"confirm\" prompts" },
    placeholder: { type: "string", description: "Placeholder text for free-text input" },
    timeoutSec: { type: "number", description: "Response timeout in seconds (10-600). Use longer values for complex questions; defaults to 120 seconds" },
  },
  required: ["question"],
};

/** timeoutSec -> dialog opts.timeout (ms): clamped to 10-600s; invalid/omitted returns undefined (uses protocol default). */
export function askTimeoutMs(timeoutSec: any): number | undefined {
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec)) return undefined;
  return Math.min(600, Math.max(10, Math.round(timeoutSec))) * 1000;
}

/** Validate options (§3.1): reject out-of-range inputs so the model rephrases instead of silently truncating semantics. */
export function validateAskOptions(options: any): { ok: true; options: string[] } | { ok: false; error: string } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  if (!Array.isArray(options)) return { ok: false, error: "ask_user options must be an array of strings. Please ask again." };
  if (options.length < 2) return { ok: false, error: `ask_user options require at least 2 items (got ${options.length}). Add more options or omit options for free-text input.` };
  if (options.length > max) return { ok: false, error: `ask_user options allow at most ${max} items (got ${options.length}). Trim the options and ask again.` };
  const out: string[] = [];
  for (const o of options) {
    if (typeof o !== "string" || !o) return { ok: false, error: "ask_user options must be an array of non-empty strings. Please ask again." };
    if (o.length > chars) return { ok: false, error: `ask_user option "${o.slice(0, 20)}..." exceeds the ${chars}-char limit. Shorten the option text and ask again.` };
    out.push(o);
  }
  return { ok: true, options: out };
}

/** Build display options: append " (Recommended)" to the recommended item (marked only, never pre-selected) and optionally
 *  append the free-text sentinel. Total length must not exceed dialogOptionChars (truncate base text before appending marker
 *  so remote frames do not mismatch dialogAnswerValue). Do not append the sentinel when options are already at dialogOptionsMax. */
export function prepareAskOptions(options: string[], recommended: number, allowFreeText: boolean): { display: string[]; recAt: number; sentinelAt: number } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  const display = options.slice();
  let recAt = -1;
  if (Number.isInteger(recommended) && recommended >= 0 && recommended < display.length) {
    recAt = recommended;
    const marker = " (Recommended)";
    const base = display[recAt];
    display[recAt] = (base.length + marker.length > chars ? base.slice(0, Math.max(0, chars - marker.length)) : base) + marker;
  }
  let sentinelAt = -1;
  if (allowFreeText && display.length < max && !display.includes(ASK_FREE_TEXT_SENTINEL)) {
    display.push(ASK_FREE_TEXT_SENTINEL);
    sentinelAt = display.length - 1;
  }
  return { display, recAt, sentinelAt };
}

/* ---------------- A-1: safe local (terminal) select for ask_user ----------------
 * pi's own ctx.ui.select selector owns the keyboard while it is open: it
 * handles only up/down/confirm/cancel, silently drops every printable
 * character, and resolves ANY Enter as "confirm the highlighted option"
 * (index 0 at first). A user who types a follow-up message at the
 * terminal while a question is pending therefore loses the message (the
 * editor is displaced, the keystrokes go nowhere) and unintentionally
 * answers the question with option 1. The renderer below restores the
 * web card's semantics at the terminal: selection is explicit (arrow
 * keys, then Enter with an empty input buffer); typed text accumulates
 * in a buffer instead, and Enter with a non-empty buffer resolves as
 * the free-text answer when the question allows one, or is ignored
 * (selector stays open) when it does not. The key handling is a pure
 * state machine so it can be unit-tested without a TUI; the component
 * built on top of it is a thin shell. */

export interface AskSelectState { selectedIndex: number; typed: string }

export type AskSelectKey =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "confirm" }
  | { kind: "cancel" }
  | { kind: "backspace" }
  | { kind: "chars"; text: string };

export type AskSelectOutcome =
  | { type: "continue" }
  | { type: "pick"; value: string }
  | { type: "text"; value: string }
  | { type: "cancel" };

/** Marker object a settled local select returns for a typed free-text
 *  answer, so the caller can tell it apart from a picked display option
 *  (a picked option is always one of the display strings). */
export interface AskLocalFreeText { __askLocalFreeText: string }

export function isAskLocalFreeText(value: any): value is AskLocalFreeText {
  return !!value && typeof value === "object" && typeof value.__askLocalFreeText === "string";
}

export function createAskSelectState(): AskSelectState {
  return { selectedIndex: 0, typed: "" };
}

/** Normalize one raw terminal input chunk into semantic keys. A chunk is
 *  usually a single key event, but a paste (or a batched send) can carry
 *  many characters at once, so this returns a list. Inside a multi-char
 *  chunk CR/LF count as spaces (a pasted multi-line message must not
 *  fire confirm mid-paste); a chunk that is only CR/LF is the Enter key.
 *  `kb` is the host keybindings manager when available (its select
 *  bindings win over the raw-sequence fallbacks). */
export function normalizeAskSelectKeys(data: string, kb?: any): AskSelectKey[] {
  if (typeof data !== "string" || data === "") return [];
  const matches = (action: string): boolean => {
    try { return !!(kb && typeof kb.matches === "function" && kb.matches(data, action)); } catch { return false; }
  };
  if (matches("tui.select.cancel") || data === "\x03") return [{ kind: "cancel" }];
  if (matches("tui.select.up") || data === "\x1b[A" || data === "\x1bOA") return [{ kind: "up" }];
  if (matches("tui.select.down") || data === "\x1b[B" || data === "\x1bOB") return [{ kind: "down" }];
  if (matches("tui.select.confirm")) return [{ kind: "confirm" }];
  if (data === "\x1b") return [{ kind: "cancel" }];
  if (data === "\r" || data === "\n") return [{ kind: "confirm" }];
  if (data === "\x7f" || data === "\b") return [{ kind: "backspace" }];
  // Bracketed paste: unwrap it and treat the payload as typed text.
  let text = data;
  const paste = text.match(/^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/);
  if (paste) text = paste[1];
  if (text.startsWith("\x1b")) return []; // any other escape sequence (mouse, function keys): ignore
  // A batched chunk can end with the Enter key (send-keys style): split a
  // trailing CR/LF off so it still confirms after the text has landed.
  let trailingConfirm = false;
  if (text.length > 1 && /[\r\n]$/.test(text)) {
    trailingConfirm = true;
    text = text.replace(/[\r\n]+$/, "");
  }
  const clean = text.replace(/[\r\n]+/g, " ").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const out: AskSelectKey[] = [];
  if (clean) out.push({ kind: "chars", text: clean });
  if (trailingConfirm) out.push({ kind: "confirm" });
  return out;
}

/** Advance the local-select state machine by one semantic key. Note what
 *  is deliberately NOT here: j/k are ordinary typed characters (a
 *  message may start with them), and digits never select an option (a
 *  message may start with a digit). Only the arrow keys move the
 *  highlight, and only Enter on an empty buffer confirms it. */
export function askSelectApplyKey(state: AskSelectState, display: string[], key: AskSelectKey, allowFreeText: boolean): AskSelectOutcome {
  switch (key.kind) {
    case "up":
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      return { type: "continue" };
    case "down":
      state.selectedIndex = Math.min(Math.max(0, display.length - 1), state.selectedIndex + 1);
      return { type: "continue" };
    case "backspace":
      state.typed = Array.from(state.typed).slice(0, -1).join("");
      return { type: "continue" };
    case "chars":
      state.typed += key.text;
      return { type: "continue" };
    case "cancel":
      return { type: "cancel" };
    case "confirm": {
      if (!state.typed.trim()) {
        const value = display[state.selectedIndex];
        return value === undefined ? { type: "continue" } : { type: "pick", value };
      }
      // Text was typed: it must never silently turn into "option 1".
      // With a free-text slot the text IS the answer; without one the
      // Enter is ignored and the selector stays open (text stays
      // editable, Esc still cancels the question).
      if (!allowFreeText) return { type: "continue" };
      return { type: "text", value: state.typed };
    }
  }
  return { type: "continue" };
}

/** The ctx.ui.custom() component factory for the safe local select: a
 *  thin shell over normalizeAskSelectKeys + askSelectApplyKey. Settles
 *  exactly once -- a picked display string, an AskLocalFreeText marker,
 *  or undefined for cancel / timeout / abort (pi's select cancel value,
 *  so the caller normalizes it to "unanswered" as before). Rendering is
 *  plain text on purpose: no theme or width-helper dependency. */
export function askSelectComponentFactory(title: string, display: string[], opts: any, allowFreeText: boolean): (tui: any, theme: any, kb: any, done: (result: any) => void) => any {
  return (tui: any, _theme: any, kb: any, done: (result: any) => void) => {
    const state = createAskSelectState();
    let settled = false;
    let timer: any = null;
    let tick: any = null;
    let onAbort: (() => void) | null = null;
    const signal = opts && typeof opts === "object" ? opts.signal : null;
    const timeoutMs = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? opts.timeout : 0;
    const deadline = timeoutMs ? Date.now() + timeoutMs : 0;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (tick) { clearInterval(tick); tick = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
        onAbort = null;
      }
    };
    const settle = (result: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      done(result);
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        // Settle on the next tick so the host finishes mounting first.
        setTimeout(() => settle(undefined), 0);
      } else {
        onAbort = () => settle(undefined);
        try { signal.addEventListener("abort", onAbort, { once: true }); } catch { onAbort = null; }
      }
    }
    if (timeoutMs) {
      timer = setTimeout(() => settle(undefined), timeoutMs);
      // Do not unref: the timeout must settle the host dialog; unref would let the process exit before it fires.
      // The countdown tick only triggers redraws and can remain unref'd.
      // Keep the countdown in the title roughly current.
      tick = setInterval(() => { try { if (tui && typeof tui.requestRender === "function") tui.requestRender(); } catch {} }, 1000);
      if (tick && typeof tick.unref === "function") tick.unref();
    }
    const clip = (line: string, width: number): string => {
      if (!width || width <= 0) return line;
      const chars = Array.from(line);
      return chars.length > width ? chars.slice(0, width).join("") : line;
    };
    return {
      render(width: number): string[] {
        const lines: string[] = [];
        let heading = title;
        if (deadline) heading = `${title} (${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s)`;
        lines.push(heading, "");
        for (let i = 0; i < display.length; i++) {
          lines.push((i === state.selectedIndex ? "→ " : "  ") + display[i]);
        }
        lines.push("");
        if (state.typed) {
          lines.push(`Typing: ${state.typed}`);
          lines.push(allowFreeText
            ? "Enter = submit this text · Backspace to edit · Esc to cancel"
            : "Choose an option: clear typed text with Backspace, then use ↑↓ + Enter · Esc to cancel");
        } else {
          lines.push(allowFreeText
            ? "↑↓ to choose · Enter to confirm · Type a custom answer"
            : "↑↓ to choose · Enter to confirm");
        }
        return lines.map((l) => clip(l, width));
      },
      handleInput(data: string) {
        if (settled) return;
        for (const key of normalizeAskSelectKeys(data, kb)) {
          const out = askSelectApplyKey(state, display, key, allowFreeText);
          if (out.type === "pick") { settle(out.value); return; }
          if (out.type === "text") { settle({ __askLocalFreeText: out.value }); return; }
          if (out.type === "cancel") { settle(undefined); return; }
        }
        try { if (tui && typeof tui.requestRender === "function") tui.requestRender(); } catch {}
      },
      dispose() { cleanup(); },
    };
  };
}

/** Multi-select selection count range (§5): minSelect defaults to 1, maxSelect defaults to optionCount;
 *  both clamp into [0, optionCount] with min <= max. Shared by buildDialogOpen, bridge validation, and local fallback. */
export function multiSelectRange(optionCount: number, minSelect?: any, maxSelect?: any): { min: number; max: number } {
  const total = Number.isFinite(optionCount) && optionCount > 0 ? Math.floor(optionCount) : 0;
  let min = Number.isInteger(minSelect) ? minSelect : 1;
  let max = Number.isInteger(maxSelect) ? maxSelect : total;
  min = Math.min(Math.max(0, min), total);
  max = Math.min(Math.max(min, max), total);
  return { min, max };
}

/** Validate multi-select response (§5): values must be a string array; unknown entries are dropped and duplicates
 *  deduplicated (preserving submission order). Returns { ok: false } if the filtered count is outside [min, max],
 *  causing the bridge to reply bad_args without settling the dialog. */
export function validateMultiValues(options: string[], values: any, min: number, max: number): { ok: true; values: string[] } | { ok: false } {
  if (!Array.isArray(values)) return { ok: false };
  const allowed = new Set(options);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string" || !allowed.has(v) || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  if (out.length < min || out.length > max) return { ok: false };
  return { ok: true, values: out };
}

export function askResultOk(answer: string, kind: string): any {
  return { content: [{ type: "text", text: `User answered: ${answer}` }], details: { answer, cancelled: false, kind } };
}

/** Canonical multi-select result (§3.3): content joins answers with ", "; details carries both
 *  answers (array) and answer (joined string, matching single-value results for shared renderers). */
export function askResultMultiOk(answers: string[]): any {
  const joined = answers.join(", ");
  return {
    content: [{ type: "text", text: answers.length ? `User answered: ${joined}` : "User answered: (no options selected)" }],
    details: { answer: joined, answers, cancelled: false, kind: "multiselect" },
  };
}

export function askResultUnanswered(reason?: string): any {
  const details: any = { cancelled: true };
  if (reason) details.reason = reason;
  return { content: [{ type: "text", text: ASK_UNANSWERED_TEXT }], details };
}

export function askResultError(message: string): any {
  return { content: [{ type: "text", text: message }], details: { cancelled: false, error: true }, isError: true };
}

/** Check whether a single bash command matches the auto-allow list. Commands with newlines or compound/redirection/subshell metacharacters are rejected. */
export function approvalCommandMatchesAllowlist(command: string, allowlist: readonly string[]): boolean {
  if (typeof command !== "string" || !Array.isArray(allowlist) || allowlist.length === 0) return false;
  const trimmedEnd = command.replace(/[\r\n]+$/, "");
  if (!trimmedEnd.trim() || /[\r\n]/.test(trimmedEnd)) return false;
  const normalized = trimmedEnd.trim();
  if (APPROVAL_COMPOUND_SHELL_RE.test(normalized)) return false;
  for (const rawPattern of allowlist) {
    if (typeof rawPattern !== "string") continue;
    const pattern = rawPattern.trim();
    if (!pattern || /[\u0000-\u001f\u007f]/.test(pattern)) continue;
    if (pattern.indexOf("*") < 0) {
      if (normalized === pattern) return true;
      continue;
    }
    const regexSource = "^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
    try {
      if (new RegExp(regexSource).test(normalized)) return true;
    } catch {}
  }
  return false;
}

/** Resolve a real path (including non-existent child segments and dangling symlinks): walk up to the nearest existing
 *  ancestor and expand symlinks so workspace symlinks pointing at /etc or ~/.ssh cannot bypass boundary checks.
 *  Returns null on symlink loops (fail-closed). */
function resolveRealOrAncestor(p: string, maxLinks = 40): string | null {
  let cur = path.resolve(p);
  let remaining = maxLinks;
  while (remaining-- > 0) {
    try {
      return fs.realpathSync(cur);
    } catch {}
    const suffix: string[] = [];
    let walk = cur;
    let followedLink = false;
    for (;;) {
      try {
        const lst = fs.lstatSync(walk);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(walk);
          const resolvedLink = path.resolve(path.dirname(walk), linkTarget);
          cur = suffix.length ? path.join(resolvedLink, ...suffix) : resolvedLink;
          followedLink = true;
          break;
        }
      } catch {}
      const parent = path.dirname(walk);
      if (parent === walk) return cur;
      suffix.unshift(path.basename(walk));
      walk = parent;
      try {
        const realAncestor = fs.realpathSync(walk);
        return path.join(realAncestor, ...suffix);
      } catch {}
    }
    if (!followedLink) return cur;
  }
  return null;
}

/** Check whether targetPath stays inside rootDir (expands ~ and resolves symlinks to catch out-of-bounds writes). */
export function approvalPathWithinRoot(targetPath: string, rootDir: string): boolean {
  if (typeof targetPath !== "string" || typeof rootDir !== "string") return false;
  const raw = targetPath.trim();
  const rootRaw = rootDir.trim();
  if (!raw || !rootRaw || raw.includes("\0") || rootRaw.includes("\0")) return false;
  let expanded = raw;
  if (raw === "~") expanded = os.homedir();
  else if (/^~[\\/]/.test(raw)) expanded = path.join(os.homedir(), raw.slice(2));
  const resolvedRoot = path.resolve(rootRaw);
  const resolvedTarget = path.resolve(resolvedRoot, expanded);
  const realRoot = resolveRealOrAncestor(resolvedRoot);
  const realTarget = resolveRealOrAncestor(resolvedTarget);
  if (!realRoot || !realTarget) return false;
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Approval gate policy (§4.2): returns true if confirmation is required.
 *  high-risk (default): prompt on destructive or unknown hints; allow readOnly.
 *  all-non-readonly: prompt on everything except readOnly. list: prompt only for names in list (ignores hints). */
export function approvalGateDecision(tier: string, toolName: string, annotations: any, list: string[]): boolean {
  if (tier === "list") return Array.isArray(list) && list.includes(toolName);
  const readOnly = !!annotations && annotations.readOnlyHint === true;
  const destructive = !!annotations && annotations.destructiveHint === true;
  if (tier === "all-non-readonly") return !readOnly;
  if (destructive) return true;
  if (readOnly) return false;
  return true;
}

/** Summary of tool input for the approval card (§4.3, human-facing only): bash/powershell command, write/edit path, or truncated JSON. */
export function approvalSummary(toolName: string, input: any): string {
  const max = PROTOCOL.limits.dialogTextMax;
  try {
    const inp = input && typeof input === "object" ? input : {};
    if ((toolName === "bash" || toolName === "powershell") && typeof inp.command === "string") {
      // Full command, not just the first line: the approval card shows this
      // as its message body (buildDialogOpen splits it out of the prompt),
      // and approving a command you cannot fully read is the failure mode
      // the gate exists to prevent. Capped at dialogTextMax like every
      // other dialog text field.
      return inp.command.slice(0, max);
    }
    if ((toolName === "write" || toolName === "edit") && typeof inp.path === "string") {
      return inp.path.slice(0, max);
    }
    const s = JSON.stringify(input ?? {});
    return (typeof s === "string" ? s : "").slice(0, max);
  } catch { return ""; }
}

/** Block-reason text for an approval prompt that did not approve (§4):
 *  the model (and anyone reading the transcript) must be able to tell WHY
 *  the call did not run. Only an explicit refusal -- the local pick of the
 *  deny option, or a remote dialog_answer with action "deny" (settle
 *  reason "denied") -- may be reported as the user rejecting the call. A
 *  bridge-side timeout means nobody answered; any other unresolved
 *  outcome (terminal Esc, abort, session teardown) means the confirmation
 *  never completed. Neither may borrow the rejection wording. */
export function approvalBlockReason(picked: any, settleReason: string): string {
  if (picked === APPROVAL_CHOICE_DENY || settleReason === "denied") return "The user denied this tool call.";
  if (settleReason === "timeout") return "Pi-Remote approval gate: confirmation timed out; nobody responded. This tool call was blocked.";
  return "Pi-Remote approval gate: confirmation was not completed (cancelled or interrupted). This tool call was blocked.";
}

/** Wrap a dialog method: check O2 takeover first (hold promise awaiting remote decision); otherwise run O1 observation
 *  (capture -> pass through -> emit dialog_close on settle, returning the original promise unchanged).
 *  Takeover checks are wrapped in try/catch and fall back to pass-through (fail-open). */
export function makeDialogMethod(ui: any, orig: any, kind: string): any {
  const wrapped: any = function (...args: any[]) {
    const bridge = tapSink.bridge;
    if (bridge) {
      try {
        const held = bridge.beginDialog(kind, args, () => orig.apply(ui, args));
        if (held) return held;
      } catch {}
    }
    let dialogId: string | null = null;
    try { dialogId = tapSink.bridge ? tapSink.bridge.noteDialogCapture(kind, args) : null; } catch {}
    let result: any;
    try {
      result = orig.apply(ui, args);
    } catch (e) {
      try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "error"); } catch {}
      throw e;
    }
    try {
      if (result && typeof result.then === "function") {
        result.then(
          () => { try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "resolved"); } catch {} },
          () => { try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "rejected"); } catch {} },
        );
      } else if (dialogId && tapSink.bridge) {
        tapSink.bridge.noteDialogClosed(dialogId, "resolved");
      }
    } catch {}
    return result;
  };
  wrapped[TAP_TAG] = kind;
  return wrapped;
}

/** Wrap a fire-and-forget UI method: capture args first, then pass through unchanged. */
export function makeObserveMethod(ui: any, orig: any, name: string): any {
  const wrapped: any = function (...args: any[]) {
    try { if (tapSink.bridge) tapSink.bridge.noteUiObserve(name, args); } catch {}
    return orig.apply(ui, args);
  };
  wrapped[TAP_TAG] = name;
  return wrapped;
}

// ================ [source: extension/src/event-projection.ts] ================
/** Never forward credentials attached to model endpoints. The runtime
 * keeps the original value. Model metadata is display-only. */
export function displayModelEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || /[?#@]/.test(value)) return undefined;
  return value;
}

/** Official wire shape of a pi Model object (rpc-commands.md §Model object) plus modelId alias
 *  (existing contract is {provider, modelId, name}; the alias supports both conventions). */
export function toModel(m: any): any {
  if (!m) return null;
  const out: any = {
    id: m.id,
    name: m.name,
    api: m.api,
    provider: m.provider,
    baseUrl: displayModelEndpoint(m.baseUrl),
    reasoning: m.reasoning,
    input: m.input,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: m.cost,
    type: m.type,
    modelId: m.modelId || m.id,
  };
  if (typeof m.fast === "boolean") out.fast = m.fast;
  if (typeof m.serviceTier === "string" && m.serviceTier) out.serviceTier = m.serviceTier;
  return out;
}

/** Fallback baseline thinking levels when no model is selected (excludes opt-in xhigh/max). */
const BASE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

/** Full list of pi thinking levels. xhigh/max are kept only when thinkingLevelMap defines a non-undefined entry. */
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Available thinking levels for the current model.
 *  Non-empty thinkingLevels are returned as-is; without a model, returns the five base levels.
 *  With a model but no array: reasoning===false yields ["off"]; otherwise filters by thinkingLevelMap
 *  (null entries dropped; xhigh/max require the key to not be undefined). */
export function availableThinkingLevels(model: any): string[] {
  if (model && Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) return model.thinkingLevels;
  if (!model) return BASE_THINKING_LEVELS.slice();
  if (model.reasoning === false) return ["off"];
  const map = model.thinkingLevelMap;
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * Slim message_update: SDK events carry a cumulative message snapshot and assistantMessageEvent.partial;
 * keep only {type, usage, assistantMessageEvent(without partial)} on the wire (matches the official JSON stream).
 */
/** Allowlisted projection for notification hooks (used by _forwardNow): passes only safe fields. */
const SAFE_RESP_HEADERS = /^(x-ratelimit|x-rate-limit|retry-after|x-request-id|x-should-retry|anthropic-ratelimit|openai-processing|cf-ray|server-timing)/i;

export const NOTIFY_PROJECTED = new Set(["after_provider_response", "session_before_compact", "ui_prompt_start", "ui_prompt_end"]);

export function projectNotifyEvent(event: any): any {
  try {
    if (event.type === "after_provider_response") {
      const out: any = { type: event.type, status: event.status ?? null };
      const h = event.headers;
      if (h && typeof h === "object") {
        const keep: any = {};
        for (const [k, v] of Object.entries(h)) {
          if (SAFE_RESP_HEADERS.test(k)) keep[k] = typeof v === "string" ? v.slice(0, 200) : v;
        }
        if (Object.keys(keep).length) out.headers = keep;
      }
      return out;
    }
    if (event.type === "session_before_compact") {
      // Exclude signal, branchEntries, and full preparation (non-serializable / large / sensitive).
      // Keep only counts and effective thresholds (settings match the terminal /compact panel).
      const p: any = event.preparation || {};
      const out: any = { type: event.type, reason: event.reason ?? null, willRetry: !!event.willRetry };
      if (p.firstKeptEntryId) out.firstKeptEntryId = String(p.firstKeptEntryId);
      if (typeof p.isSplitTurn === "boolean") out.isSplitTurn = p.isSplitTurn;
      if (typeof p.tokensBefore === "number") out.tokensBefore = p.tokensBefore;
      if (p.settings && typeof p.settings === "object") {
        out.settings = { enabled: p.settings.enabled ?? null, reserveTokens: p.settings.reserveTokens ?? null, keepRecentTokens: p.settings.keepRecentTokens ?? null };
      }
      if (p.fileOps && typeof p.fileOps === "object") {
        out.fileOps = { readFiles: Array.isArray(p.fileOps.readFiles) ? p.fileOps.readFiles.length : 0, modifiedFiles: Array.isArray(p.fileOps.modifiedFiles) ? p.fileOps.modifiedFiles.length : 0 };
      }
      if (Array.isArray(p.messagesToSummarize)) out.messagesToSummarize = p.messagesToSummarize.length;
      if (event.customInstructions) out.customInstructions = String(event.customInstructions).slice(0, 500);
      return out;
    }
    if (event.type === "ui_prompt_start" || event.type === "ui_prompt_end") {
      return { type: event.type, reason: event.reason ?? "ui_prompt", kind: event.kind ?? null, title: dialogText(event.title, PROTOCOL.limits.dialogTitleMax) };
    }
  } catch {}
  return null;
}

function stripPartial(event: any): any {
  if (!event || event.type !== "message_update" || !event.assistantMessageEvent) return event;
  const ame = event.assistantMessageEvent;
  const cleanAme: any = {};
  for (const k of Object.keys(ame)) {
    if (k !== "partial") cleanAme[k] = ame[k];
  }
  return { type: "message_update", usage: event.usage, assistantMessageEvent: cleanAme };
}

/** Extract messages from getBranch() entries (shaped as {type:"message", message:AgentMessage}). */
export function extractMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && typeof e.message.role === "string") out.push(e.message);
    else if (typeof e.role === "string") out.push(e); // Fallback: some paths supply the message directly.
  }
  return out;
}

function entryTime(t: any): number {
  const n = typeof t === "number" ? t : new Date(t).getTime();
  return Number.isFinite(n) ? n : 0;
}

/** Mirrored message sequence = all entries along the current branch, converted like pi's sessionEntryToContextMessages:
 *  message as-is; custom_message -> role:"custom"; branch_summary -> branchSummary; compaction -> compactionSummary.
 *  Taking only type:"message" drops custom messages (remote bash output) and summaries that still arrive live via message_end,
 *  causing relay count mismatches and full resets on reconnect. system messages are excluded. */
export function mirrorMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message") {
      const m = e.message;
      if (m && typeof m.role === "string" && m.role !== "system") out.push(addressMirroredMessage(m, e));
    } else if (e.type === "custom_message") {
      const m = { role: "custom", customType: e.customType, content: e.content ?? [], display: e.display, details: e.details, timestamp: entryTime(e.timestamp) };
      out.push(addressMirroredMessage(m, e));
    } else if (e.type === "branch_summary" && e.summary) {
      out.push({ role: "branchSummary", summary: e.summary, fromId: e.fromId, timestamp: entryTime(e.timestamp) });
    } else if (e.type === "compaction") {
      out.push({ role: "compactionSummary", summary: e.summary, tokensBefore: e.tokensBefore, timestamp: entryTime(e.timestamp) });
    } else if (!e.type && typeof e.role === "string" && e.role !== "system") {
      out.push(addressMirroredMessage(e, e));
    }
  }
  return out;
}

/* ---------------- Task list (task_list_state) ----------------
 * Event contract (shared with web UI; do not add/remove fields):
 *   { type:"task_list_state", tasks:[{ id, content, status:"pending"|"in_progress"|"completed", activeForm? }],
 *     source?:"todo"|"plan", at? }
 * Exactly two sources: todo tool result details, and plan-mode custom entries. Normalize only;
 * return null if unrecognized (caller skips emitting). An empty array is a valid clear. */
type TaskStatus = "pending" | "in_progress" | "completed";

export type TaskSource = "todo" | "plan";

export interface TaskItem {
  id: string;
  content: string;
  status: TaskStatus;
  activeForm?: string;
}

/** pi's sample todo extension is named "todo"; accept common aliases without fuzzy matching to avoid false positives. */
const TODO_TOOL_NAMES = new Set(["todo", "todos", "todowrite", "todo_write"]);

export function isTodoToolName(name: any): boolean {
  return typeof name === "string" && TODO_TOOL_NAMES.has(name.trim().toLowerCase());
}

function normalizeTaskStatus(value: any): TaskStatus | null {
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "in_progress" || s === "inprogress" || s === "running" || s === "active") return "in_progress";
  if (s === "completed" || s === "complete" || s === "done") return "completed";
  if (s === "pending" || s === "todo" || s === "open" || s === "not_started") return "pending";
  return null;
}

function normalizeTaskItem(raw: any, index: number): TaskItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const content =
    typeof raw.content === "string" ? raw.content
    : typeof raw.text === "string" ? raw.text
    : typeof raw.title === "string" ? raw.title
    : "";
  if (!content.trim()) return null;
  let id = "";
  if (typeof raw.id === "string" && raw.id) id = raw.id;
  else if (typeof raw.id === "number" && Number.isFinite(raw.id)) id = String(raw.id);
  else if (typeof raw.step === "number" && Number.isFinite(raw.step)) id = String(raw.step);
  if (!id) id = String(index + 1);
  let status = normalizeTaskStatus(raw.status);
  if (!status) {
    if (typeof raw.done === "boolean") status = raw.done ? "completed" : "pending";
    else if (typeof raw.completed === "boolean") status = raw.completed ? "completed" : "pending";
    else status = "pending";
  }
  const item: TaskItem = { id, content, status };
  if (typeof raw.activeForm === "string" && raw.activeForm.trim()) item.activeForm = raw.activeForm;
  return item;
}

/** Keep empty arrays empty (clear); return null if a non-empty array yields zero valid items so bad frames do not wipe the UI list. */
function normalizeTaskItems(list: any): TaskItem[] | null {
  if (!Array.isArray(list)) return null;
  const out: TaskItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = normalizeTaskItem(list[i], i);
    if (item) out.push(item);
  }
  return list.length && !out.length ? null : out;
}

/** Details from todo tool results: prefer tasks (Claude style), then todos (pi todo sample). */
export function taskListFromDetails(details: any): TaskItem[] | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  if (Array.isArray(details.tasks)) return normalizeTaskItems(details.tasks);
  if (Array.isArray(details.todos)) return normalizeTaskItems(details.todos);
  return null;
}

function isPlanModeType(value: any): boolean {
  return typeof value === "string" && value.trim().toLowerCase().replace(/_/g, "-") === "plan-mode";
}

/** plan-mode extension appendEntry("plan-mode", { enabled, executing, todos:[{step,text,completed}] }). */
export function taskListFromPlanEntry(entry: any): { tasks: TaskItem[]; at?: number } | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type !== "custom" && entry.type !== "custom_message") return null;
  if (!isPlanModeType(entry.customType)) return null;
  const data = entry.data && typeof entry.data === "object" ? entry.data : entry.details;
  if (!data || typeof data !== "object" || !Array.isArray(data.todos)) return null;
  const tasks = normalizeTaskItems(data.todos);
  if (!tasks) return null;
  const out: { tasks: TaskItem[]; at?: number } = { tasks };
  const at = entryTime(entry.timestamp);
  if (at) out.at = at;
  return out;
}

/** Last todo tool result or plan-mode entry on the current branch (later entries override earlier ones).
 *  Returns null if neither is present (caller skips sending an empty frame). */
export function taskListFromBranch(branch: any[]): any | null {
  if (!Array.isArray(branch)) return null;
  let found: any = null;
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && e.message.role === "toolResult" && isTodoToolName(e.message.toolName)) {
      const tasks = taskListFromDetails(e.message.details);
      if (!tasks) continue;
      found = { type: "task_list_state", tasks, source: "todo" as TaskSource };
      const at = entryTime(e.message.timestamp);
      if (at) found.at = at;
    } else if (e.customType) {
      const plan = taskListFromPlanEntry(e);
      if (!plan) continue;
      found = { type: "task_list_state", tasks: plan.tasks, source: "plan" as TaskSource };
      if (plan.at) found.at = plan.at;
    }
  }
  return found;
}

/** Matches relay/store.js contentText/hashOf verbatim: append mode relies on it to detect prefix agreement. */
function contentTextForHash(m: any): string {
  const c = m && m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b && b.type === "text" ? b.text || "" : b && b.type === "toolCall" ? `[tool:${b.name}]` : "")).join("");
  if (m && typeof m.summary === "string") return m.summary;
  if (m && typeof m.output === "string") return `${m.command || ""}\n${m.output}`;
  return "";
}

/** Only these roles keep the same timestamp in live message_end and stored entries;
 *  custom_message and summary timestamps are assigned on write, so hashing them would never align. */
const STAMPED_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution"]);

/** Hash only the first 2048 text chars so oversize truncation (which preserves the head) does not change hashOf. */
export function hashOf(m: any): string {
  if (!m || typeof m !== "object") return "";
  const ts = STAMPED_ROLES.has(m.role) ? m.timestamp || "" : "";
  const raw = `${m.role}|${ts}|${contentTextForHash(m).slice(0, 2048)}`;
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/** Immutably downgrade oversized images: returns input by reference when unchanged; otherwise clones only along changed paths.
 *  Must remain immutable because inputs are live session objects (mutating base64 would corrupt future requests and disk state). */
export function shrinkDeep(v: any, depth = 0): any {
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) {
    let out: any[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = v[i];
      const y = shrinkDeep(x, depth + 1);
      if (y !== x) {
        if (!out) out = v.slice();
        out[i] = y;
      }
    }
    return out || v;
  }
  if (v.type === "image" && typeof v.data === "string" && v.data.length > IMAGE_MAX_CHARS) {
    return { ...v, data: "", omitted: true, omittedBytes: Math.floor((v.data.length * 3) / 4) };
  }
  let out: any = null;
  for (const k of Object.keys(v)) {
    const x = v[k];
    if (!x || typeof x !== "object") continue;
    const y = shrinkDeep(x, depth + 1);
    if (y !== x) {
      if (!out) out = { ...v };
      out[k] = y;
    }
  }
  return out || v;
}

/** Content block array addressable by get_image via blockIndex; matches cmdGetImage's entryContentBlocks.
 *  Returns null if absent so callers never fabricate addressing fields. */
export function entryAddressableBlocks(entry: any): any[] | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) return entry.message.content;
  if (Array.isArray(entry.content)) return entry.content;
  return null;
}

/** Attach entryId/blockIndex to image blocks without mutating the source array/blocks. blockIndex must be the index
 *  in the entry's original content array so get_image fetches the right original image. */
function addressImageBlocks(blocks: any[], entryId: string): any[] {
  let out: any[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object" || block.type !== "image") continue;
    // Image blocks with empty data have no original to fetch (get_image returns not_found); do not attach fake addresses.
    if (typeof block.data !== "string" || !block.data) continue;
    if (block.entryId === entryId && block.blockIndex === i) continue;
    if (!out) out = blocks.slice();
    out[i] = { ...block, entryId, blockIndex: i };
  }
  return out || blocks;
}

/** Attach addressing fields to top-level image blocks. Caller must guarantee message.content aligns with the original entry content. */
export function addressMessageImages(message: any, entryId: string): any {
  if (!message || typeof message !== "object" || !entryId) return message;
  if (!Array.isArray(message.content)) return message;
  const content = addressImageBlocks(message.content, entryId);
  return content === message.content ? message : { ...message, content };
}

/** Copy a session entry with image addressing fields when entry.id is a string and content is addressable. */
export function addressEntryImages(entry: any): any {
  if (!entry || typeof entry !== "object") return entry;
  const entryId = typeof entry.id === "string" ? entry.id : "";
  if (!entryId) return entry;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) {
    const message = addressMessageImages(entry.message, entryId);
    return message === entry.message ? entry : { ...entry, message };
  }
  if (Array.isArray(entry.content)) {
    const content = addressImageBlocks(entry.content, entryId);
    return content === entry.content ? entry : { ...entry, content };
  }
  return entry;
}

/** Mirrored message: add addresses only when message.content is the exact original entry content array
 *  (context_edit / synthetic messages build new arrays whose indices do not match get_image). */
function addressMirroredMessage(message: any, entry: any): any {
  const entryId = entry && typeof entry.id === "string" ? entry.id : "";
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  const raw = entryAddressableBlocks(entry);
  if (!raw || message.content !== raw) return message;
  return addressMessageImages(message, entryId);
}

/** Whether a projected message contains any image block replaced with an omitted placeholder. */
export function projectedHasOmittedImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && b.omitted === true);
}

/** Whether a raw message contains any image block with fetchable base64 data. */
export function rawHasAddressableImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && typeof b.data === "string" && b.data.length > 0);
}

/** Write raw content indices onto projected image blocks (message_end projection runs before persistence).
 *  shrinkDeep maps arrays 1:1, so length and block types must match completely; bail out on any mismatch. */
function addressProjectedMessage(message: any, rawContent: any[], entryId: string): any {
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  if (!Array.isArray(rawContent) || rawContent.length !== message.content.length) return message;
  let out: any[] | null = null;
  for (let i = 0; i < message.content.length; i += 1) {
    const shown = message.content[i];
    const raw = rawContent[i];
    if (!shown || typeof shown !== "object" || shown.type !== "image") {
      // Projection replaces blocks in place; if this slot is non-image, the raw slot must also be non-image.
      if (raw && typeof raw === "object" && raw.type === "image") return message;
      continue;
    }
    if (!raw || typeof raw !== "object" || raw.type !== "image") return message;
    if (typeof raw.data !== "string" || !raw.data) continue;
    if (shown.entryId === entryId && shown.blockIndex === i) continue;
    out ??= message.content.slice() as any[];
    out[i] = { ...shown, entryId, blockIndex: i };
  }
  return out ? { ...message, content: out } : message;
}

/** Attach image addresses to a message_end frame. */
export function addressProjectedFrame(frame: any, rawContent: any[], entryId: string): any {
  if (!frame || frame.type !== "message_end" || !frame.message) return frame;
  const message = addressProjectedMessage(frame.message, rawContent, entryId);
  return message === frame.message ? frame : { ...frame, message };
}

/** Raw entry: add addressing fields before image shrinking (shrinkDeep spread preserves them). */
export function shrinkEntryDeep(entry: any): any {
  return shrinkDeep(addressEntryImages(entry));
}

/** Heavy field summary: {omitted:true, kind, length?, chars}. */
function summarizeField(v: any, chars: number): any {
  return { omitted: true, kind: Array.isArray(v) ? "array" : typeof v, length: Array.isArray(v) ? v.length : undefined, chars };
}

function safeLen(v: any): number {
  try {
    const s = JSON.stringify(v);
    return s ? s.length : 0;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Suffixes in bash / powershell output indicating timeout or abort (written to termStatus only when matching at end). */
const TERM_TIMEOUT_SUFFIX = /Command timed out after \d+(?:\.\d+)? seconds\s*$/;

const TERM_ABORTED_SUFFIX = /Command aborted\s*$/;

/** Extract text from tool_execution_end result.content (joins text blocks; accepts legacy string form). */
function toolResultText(result: any): string {
  if (typeof result === "string") return result;
  const content = result && typeof result === "object" ? result.content : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text;
}

/** structuredContent lives on bash tool results (tool_execution_end.result.structuredContent),
 *  also checking top-level event for forward compatibility. Returns null if absent. */
function toolStructuredContent(event: any): any {
  const result = event && typeof event === "object" ? event.result : null;
  if (result && typeof result === "object" && result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) {
    return result.structuredContent;
  }
  if (event && event.structuredContent && typeof event.structuredContent === "object" && !Array.isArray(event.structuredContent)) {
    return event.structuredContent;
  }
  return null;
}

/** Extra fields for tool_execution_end: exit_code/wall_time_seconds from structuredContent, timeout/abort enum from suffix.
 *  pi does not persist structuredContent in toolResult history, so the end frame is the only chance to carry them. */
function toolEndFields(event: any): any {
  const extra: any = {};
  const structured = toolStructuredContent(event);
  if (structured) {
    if (typeof structured.exit_code === "number" && Number.isFinite(structured.exit_code)) extra.exit_code = structured.exit_code;
    if (typeof structured.wall_time_seconds === "number" && Number.isFinite(structured.wall_time_seconds)) {
      extra.wall_time_seconds = structured.wall_time_seconds;
    }
  }
  const text = toolResultText(event && event.result);
  // Check suffixes only on failed ends: a successful command may legitimately print "Command aborted"
  // and must not be misclassified as cancelled (UI gives termStatus precedence).
  if (event && event.isError === true) {
    if (TERM_TIMEOUT_SUFFIX.test(text)) extra.termStatus = "timeout";
    else if (TERM_ABORTED_SUFFIX.test(text)) extra.termStatus = "aborted";
  }
  return extra;
}

/** Keep only the tail of text blocks (partial tool output is cumulative; live previews only need the tail). */
function tailContent(content: any, max: number): { content: any; cut: boolean } {
  if (!Array.isArray(content)) return { content, cut: false };
  let cut = false;
  const out = content.map((b: any) => {
    if (b && b.type === "text" && typeof b.text === "string" && b.text.length > max) {
      cut = true;
      return { ...b, text: b.text.slice(-max) };
    }
    return b;
  });
  return { content: out, cut };
}

/**
 * Event payload projection (see FORWARD_EVENTS comments). Returns null to skip forwarding.
 * Replaces only fields unused by the UI that grow linearly with session length; never drops events.
 */
/** Terminal events that receive a stopped marker after user cancellation. */
export function stoppedMarkable(ev: any): boolean {
  const t = ev && ev.type;
  if (t === "message_end" || t === "turn_end" || t === "agent_end" || t === "agent_settled") return true;
  return t === "message_update" && !!ev.assistantMessageEvent && ev.assistantMessageEvent.type === "error";
}

export function projectEvent(event: any): any {
  if (!event || typeof event !== "object") return event;
  const t = event.type;
  switch (t) {
    case "model_select":
      // Registry objects can carry live headers and provider credentials.
      return { type: t, model: toModel(event.model), previousModel: toModel(event.previousModel), source: event.source };
    case "message_update":
      return stripPartial(event);
    case "message_start":
    case "message_end": {
      const m = event.message;
      if (m && m.role === "system") {
        const chars = typeof m.content === "string" ? m.content.length : safeLen(m.content);
        return { type: t, message: { role: "system", timestamp: m.timestamp, chars, omitted: true } };
      }
      const sm = shrinkDeep(m);
      return sm === m ? event : { ...event, message: sm };
    }
    case "entry_appended": {
      // This event carries an entry id: attach entryId/blockIndex before shrinking images.
      const entry = event.entry ? addressEntryImages(event.entry) : event.entry;
      const out = entry === event.entry ? event : { ...event, entry };
      return capHeavyFields(shrinkDeep(out), []);
    }
    case "turn_end": {
      const out: any = { type: t };
      for (const k of Object.keys(event)) {
        if (k === "type") continue;
        const v = event[k];
        if (k === "context") out.context = summarizeContext(v);
        else if (k === "entries" && Array.isArray(v)) out.entries = { omitted: true, kind: "array", length: v.length };
        else if (k === "message" || k === "toolResults") out[k] = shrinkDeep(v);
        else out[k] = v;
      }
      return capHeavyFields(out, ["message", "toolResults"]);
    }
    case "agent_before_settle": {
      const out: any = { ...event };
      if ("context" in out) out.context = summarizeContext(out.context);
      if (Array.isArray(out.entries)) out.entries = { omitted: true, kind: "array", length: out.entries.length };
      return capHeavyFields(out, []);
    }
    case "agent_end": {
      const out: any = { ...event };
      if (Array.isArray(out.messages)) {
        out.messageCount = out.messages.length;
        delete out.messages;
      }
      return capHeavyFields(out, []);
    }
    case "context":
    case "context_with_system":
      return { type: t, messageCount: Array.isArray(event.messages) ? event.messages.length : 0 };
    case "before_agent_start": {
      const out: any = { type: t };
      if (typeof event.prompt === "string") out.prompt = event.prompt;
      if (Array.isArray(event.images)) out.images = shrinkDeep(event.images);
      if (typeof event.systemPrompt === "string") out.systemPromptChars = event.systemPrompt.length;
      const o = event.systemPromptOptions;
      if (o && typeof o === "object") {
        out.systemPromptOptions = {
          selectedTools: Array.isArray(o.selectedTools) ? o.selectedTools : undefined,
          contextFiles: Array.isArray(o.contextFiles) ? o.contextFiles.length : undefined,
          skills: Array.isArray(o.skills) ? o.skills.length : undefined,
        };
      }
      return out;
    }
    case "tool_execution_update": {
      const pr = event.partialResult;
      if (pr && typeof pr === "object" && Array.isArray(pr.content)) {
        const { content, cut } = tailContent(pr.content, PARTIAL_TAIL_CHARS);
        const npr: any = { ...pr, content: shrinkDeep(content) };
        if (cut) npr.truncatedHead = true;
        if ("details" in npr && safeLen(npr.details) > HEAVY_FIELD_CHARS) npr.details = summarizeField(npr.details, safeLen(npr.details));
        return { ...event, partialResult: npr };
      }
      return capHeavyFields(event, []);
    }
    case "tool_execution_end": {
      const out = capHeavyFields(shrinkDeep(event), ["result", "args"]);
      const extra = toolEndFields(event);
      // Clone only when adding fields: never mutate pi's live event object.
      return Object.keys(extra).length ? { ...out, ...extra } : out;
    }
    case "tool_execution_start":
      return capHeavyFields(shrinkDeep(event), ["result", "args"]);
    case "tool_result": {
      // Duplicates the following toolResult message_end: keep only identity and error flag.
      const out: any = { type: t };
      for (const k of ["toolCallId", "toolName", "isError"]) if (k in event) out[k] = event[k];
      return out;
    }
    case "provider_stream_event":
      if (!FORWARD_RAW) return null;
      return capHeavyFields(event, []);
    case "queue_update":
      // Locally tracked pending queue: keep both lanes verbatim (text under 8000 chars goes to web UI).
      return {
        type: "queue_update",
        steering: Array.isArray(event.steering) ? event.steering : [],
        followUp: Array.isArray(event.followUp) ? event.followUp : [],
      };
    case "remote_queue_state":
      // Extension-managed pending buffer: items are already projected before publish (text clipped, images metadata-only).
      return {
        type: "remote_queue_state",
        rev: Number.isFinite(event.rev) && event.rev >= 0 ? Math.floor(event.rev) : 0,
        items: Array.isArray(event.items) ? event.items.slice(0, 120) : [],
      };
    default:
      return capHeavyFields(shrinkDeep(event), []);
  }
}

function summarizeContext(c: any): any {
  if (!c || typeof c !== "object") return c;
  const out: any = { omitted: true };
  for (const k of Object.keys(c)) {
    const v = c[k];
    if (Array.isArray(v)) out[k] = v.length;
    else if (typeof v === "boolean" || typeof v === "number" || v === null) out[k] = v;
  }
  return out;
}

/** Fallback: replace any top-level field outside keep exceeding HEAVY_FIELD_CHARS with a summary. */
function capHeavyFields(ev: any, keep: string[]): any {
  if (!ev || typeof ev !== "object") return ev;
  let out: any = null;
  for (const k of Object.keys(ev)) {
    if (k === "type" || keep.includes(k)) continue;
    const v = ev[k];
    if (!v || typeof v !== "object") {
      if (typeof v === "string" && v.length > HEAVY_FIELD_CHARS) {
        if (!out) out = { ...ev };
        out[k] = v.slice(0, HEAVY_FIELD_CHARS);
        out[k + "Truncated"] = v.length;
      }
      continue;
    }
    const n = safeLen(v);
    if (n > HEAVY_FIELD_CHARS) {
      if (!out) out = { ...ev };
      out[k] = summarizeField(v, n);
    }
  }
  return out || ev;
}

/** Mergeable streaming deltas: same type and contentIndex, containing only type/contentIndex/delta. */
const MERGEABLE_DELTAS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

export function mergeableDelta(ev: any): boolean {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || !MERGEABLE_DELTAS.has(a.type) || typeof a.delta !== "string") return false;
  for (const k of Object.keys(a)) if (k !== "type" && k !== "contentIndex" && k !== "delta") return false;
  return true;
}

/** Per-message wire cap: keep the head + truncation marker (preserving the head keeps hashOf unchanged). */
export const OVERSIZE_STRING_KEEP = 256 * 1024;

export function truncateStringsDeep(v: any, max: number, depth = 0): any {
  if (typeof v === "string") return v.length > max ? v.slice(0, max) + `\n...[remote mirror truncated ${v.length - max} chars]` : v;
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) return v.map((x) => truncateStringsDeep(x, max, depth + 1));
  const o: any = {};
  for (const k of Object.keys(v)) o[k] = truncateStringsDeep(v[k], max, depth + 1);
  return o;
}

/** Fallback frame when exceeding the per-frame limit: truncate long message strings, error command results, or keep event type only. */
export function oversizeFallback(obj: any, bytes: number): any {
  if (!obj || typeof obj !== "object") return null;
  const mb = (bytes / 1048576).toFixed(1);
  if (obj.type === "command_result") {
    return { type: "command_result", room: obj.room, id: obj.id, ok: false, code: "payload_too_large", error: `Result is too large (${mb} MB, exceeding the ${FRAME_MAX_BYTES / 1048576} MB frame limit). Narrow the scope and retry (e.g. lower limit in get_entries).` };
  }
  if (obj.type === "event" && obj.event && typeof obj.event === "object") {
    const ev = obj.event;
    if (ev.message) return { ...obj, event: { ...ev, message: { ...truncateStringsDeep(ev.message, OVERSIZE_STRING_KEEP), truncated: true } } };
    // Keep tool card identity fields (without toolCallId the card stays stuck on "running")
    // and small terminal exit/status metadata.
    const keep: any = { type: ev.type, omitted: true, bytes };
    for (const k of ["toolCallId", "toolName", "isError", "exit_code", "wall_time_seconds", "termStatus"]) if (k in ev) keep[k] = ev[k];
    return { ...obj, event: keep };
  }
  return null;
}

/** Body cap for queue_update sent to web UI. The mirror retains full text and clips to 8000 chars on wire. */
const QUEUE_BODY_MAX = 8000;

/** Queue placeholder for image-only messages (pi 1.0.2 does not remove empty-text entries from pending arrays). */
export const IMAGE_QUEUE_BODY = " (image attached)";

/** Pending mirror body: keep full text when present so cancellation reconciles with the composer;
 *  use IMAGE_QUEUE_BODY for image-only entries; otherwise null. Wire frames clip separately to QUEUE_BODY_MAX. */
export function queueBody(text: any, images: any): string | null {
  if (typeof text === "string" && text.length > 0) return text;
  if (Array.isArray(images) && images.length > 0) return IMAGE_QUEUE_BODY;
  return null;
}

/** Clip one queue_update body entry without mutating the full mirrored text. */
export function clipQueueBody(body: string): string {
  return body.length > QUEUE_BODY_MAX ? body.slice(0, QUEUE_BODY_MAX) : body;
}

/* ---------- Extension-managed remote pending buffer (P1 §6) ----------
 * Buffers only remote messages, separate from pi's native steer/followUp queues (still mirrored via queue_update).
 * State machine: pending -> injected (handed to pi, terminal, immutable) / failed (terminal).
 * Edit/cancel apply only to pending; array position is stable across edits.
 */
export type RemoteQueueSegment = "steer" | "follow_up";

type RemoteQueueStatus = "pending" | "injected" | "failed";

export type RemoteQueueItem = {
  id: string;
  segment: RemoteQueueSegment;
  source: string;
  text: string;
  /** pi image blocks (full base64); wire projection exposes only mimeType/bytes. */
  images: any[];
  status: RemoteQueueStatus;
  cid: string | null;
  at: number;
  updatedAt?: number;
  injectedAt?: number;
  error?: string;
  code?: string;
  /** The user's choice must still hold when a queued turn reaches Pi.
   * Never copied into remote_queue_state. */
  expectedSelection?: unknown;
  /** Internal cancellation flag: already removed from queue, but cmdQueueSend may still hold this reference
   *  while awaiting abort and must never inject a canceled message. */
  canceled?: boolean;
};

/** Max concurrent pending remote messages per room to bound TUI memory use. */
export const REMOTE_QUEUE_PENDING_MAX = 20;

/** Keep only this many recent terminal items (injected/failed) for UI badges; pending items are never evicted. */
export const REMOTE_QUEUE_TERMINAL_MAX = 10;

export const REMOTE_QUEUE_SOURCE = "web";

/** Character preview cap. The relay may shorten replay previews further to fit its byte budget.
 *  Injection and memory retain full text; truncation carries truncated/textLen so UI fetches full text before editing. */
const REMOTE_QUEUE_WIRE_TEXT_MAX = 4000;

/** Single-item full-text fetch cap (queue_get with {id, full:true}): must fit within the 12 MB frame limit.
 *  1 MB exceeds normal composer input; reject larger entries with payload_too_large instead of truncating. */
export const REMOTE_QUEUE_FULL_TEXT_MAX_BYTES = 1024 * 1024;

export function newRemoteQueueId(): string {
  return "rq_" + crypto.randomBytes(6).toString("hex");
}

/** Report image metadata only so 128 KB+ base64 payloads are not resent every frame. */
function remoteQueueImageMeta(images: any[]): { mimeType: string; bytes: number }[] {
  const out: { mimeType: string; bytes: number }[] = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (!img || typeof img !== "object" || typeof img.data !== "string") continue;
    const mimeType = typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/png";
    out.push({ mimeType, bytes: Math.floor((img.data.length * 3) / 4) });
  }
  return out;
}

/** FNV-1a 32-bit version hash over the full pending text: baseline for optimistic concurrency in queue_edit.
 *  Always hashed over full text (never truncated previews); mismatch returns queue_conflict. */
export function remoteQueueTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Wire/command projection for one remote queue item. Clips text to REMOTE_QUEUE_WIRE_TEXT_MAX and omits image bodies.
 *  Includes truncated:true + textLen when clipped; always includes textHash of the full text. */
export function projectRemoteQueueItem(item: RemoteQueueItem): any {
  const truncated = item.text.length > REMOTE_QUEUE_WIRE_TEXT_MAX;
  const out: any = {
    id: item.id,
    segment: item.segment,
    source: item.source,
    text: truncated ? item.text.slice(0, REMOTE_QUEUE_WIRE_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, "") : item.text,
    textHash: remoteQueueTextHash(item.text),
    images: remoteQueueImageMeta(item.images),
    status: item.status,
    at: item.at,
  };
  if (truncated) {
    out.truncated = true;
    out.textLen = item.text.length;
  }
  if (item.cid) out.cid = item.cid;
  if (typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)) out.updatedAt = item.updatedAt;
  if (typeof item.injectedAt === "number" && Number.isFinite(item.injectedAt)) out.injectedAt = item.injectedAt;
  if (typeof item.error === "string" && item.error) out.error = item.error;
  if (typeof item.code === "string" && item.code) out.code = item.code;
  return out;
}

/** Compatibility helper for short previews only. Never settle a delivery using this truncated key. */
export function deliveryKey(s: string): string {
  return String(s || "").trim().replace(/\s+/g, " ").slice(0, 500);
}

/** Check if normalized fingerprints match. pi appends "\n\n[Image ...]" after text, which normalizes to " [Image".
 *  Avoid bare startsWith so "ok" does not falsely match "ok, I'll handle it". */
export function deliveryMatches(pendingKey: string, seenKey: string): boolean {
  if (!pendingKey || !seenKey) return false;
  if (seenKey === pendingKey) return true;
  const prefix = pendingKey + " ";
  if (!seenKey.startsWith(prefix)) return false;
  return seenKey.slice(prefix.length).startsWith("[Image");
}

/** Delivery confirmation window when pi is idle before failing a pending message. */
export const DELIVERY_TIMEOUT_MS = 15000;

/** Max wait after going idle before failing delivery. While busy, wait indefinitely (queued messages may wait behind long tools). */
export const DELIVERY_MAX_WAIT_MS = 10 * 60 * 1000;

/** Remote bash caps: command length / output tail returned / output tail added to model context. */
export const BASH_COMMAND_MAX_CHARS = 16000;

export const BASH_RESULT_MAX_CHARS = 1024 * 1024;

export const BASH_CONTEXT_MAX_CHARS = 100 * 1024;

export function normalizeImages(list: any): any[] {
  if (!Array.isArray(list)) return [];
  const out: any[] = [];
  for (const x of list) {
    if (!x || typeof x !== "object" || typeof x.data !== "string" || !x.data) continue;
    out.push({ type: "image", data: x.data, mimeType: typeof x.mimeType === "string" && x.mimeType ? x.mimeType : "image/png" });
  }
  return out;
}

/** Extract plain text from a message (string content or text blocks). */
export function msgText(m: any): string {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
  return "";
}

/** Whether message content contains an image block (image-only user message_start has empty text). */
export function contentHasImage(message: any): boolean {
  const c = message && message.content;
  if (!Array.isArray(c)) return false;
  for (const block of c) {
    if (block && block.type === "image") return true;
  }
  return false;
}

/** Redact sensitive keys recursively (used by get_settings).
 *  Matches any value type (not just strings). Uses `token$` rather than `token` so count fields
 *  like maxTokens / reserveTokens / keepRecentTokens remain visible while accessToken / github_token / token are masked. */
const SENSITIVE_KEY = /api[-_]?key|access[-_]?key|signing[-_]?key|private[-_]?key|session[-_]?key|client[-_]?secret|refresh[-_]?token|auth[-_]?token|jwt|passphrase|authorization|secret|password|passwd|credential|bearer|cookie|token$/i;

export function redactDeep(v: any): any {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, val] of Object.entries(v)) {
      // Mask only the matched key's value and continue; never return early or the whole settings object disappears.
      if (SENSITIVE_KEY.test(k) && val !== null && val !== undefined) {
        o[k] = "***";
        continue;
      }
      o[k] = redactDeep(val);
    }
    return o;
  }
  return v;
}

// ================ [source: extension/src/crypto.ts] ================
/* ---------------- Device keys & challenge-signature auth (encryption Phase 1, design A §3.1/§3.2/§3.3) ----------------
 * Key mode is an opt-in branch: enabled only when the key file pointed to by PI_REMOTE_DEVICE_KEY_FILE
 * (generated by attach; referenced only by path in .env so key material never enters .env) exists and passes
 * validation. If missing or corrupted, always fall back to legacy token auth and log a loud warning
 * (never silently fall back). Key file shape (§3.1):
 *   {v:1, deviceId, createdAt, sign:{alg:"ed25519", pub, priv}, box:{alg:"p256", pub, priv},
 *    contentKeys?: {<accountId>: <ACK base64>},
 *    contentKeysPrev?: {<accountId>: <ACK base64>}}
 *  contentKeysPrev is the dual-key transition slot (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3): the single previous ACK per account,
 *  kept so wraps sealed under it still open during a rotation window. It
 *  is a sibling field on purpose -- parseDeviceKeyData validates
 *  contentKeys values as plain strings, so the current slot's shape must
 *  not change.
 * Both public and private keys are pkcs8/spki DER base64. All helpers in this section are used only in
 * key mode; the legacy path is untouched.
 * Signature input is pinned (§3.3): utf8("pi-remote-auth-v1") || utf8(deviceId) || relayNonce(raw bytes)
 * || clientNonce(raw bytes). The domain separator must never be reused elsewhere.
 * ACK wrapping (§3.2, matching the granter side and verified by tests): ECDH(box priv, granter box pub) ->
 * HKDF-SHA256(ikm=shared secret, salt=utf8(accountId + ":" + granterFp + ":" + ownFp),
 * info=utf8("pi-remote-ack-wrap-v1"), 32B) -> AES-256-GCM(nonce 12B, ct = ciphertext || tag 16B). */

export const DEVICE_KEY_FILE_ENV = "PI_REMOTE_DEVICE_KEY_FILE";

export const AUTH_SIGN_DOMAIN = "pi-remote-auth-v1";

export const ACK_WRAP_INFO = "pi-remote-ack-wrap-v1";

/** auth frame clientNonce length (§3.3: 16B; relay nonce length uses protocol limit authNonceBytes=32). */
export const CLIENT_NONCE_BYTES = 16;

/** Public key fingerprint: matches relay/util.js keyFingerprint (first 8 bytes of SHA-256(pub) as hex,
 *  length governed by protocol limit contentKeyFpChars). Cross-checked by tests. */
export function keyFingerprintHex(pub: any): string {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

/** ACK fingerprint: same digest over raw ACK bytes (used for auth_result.ackFp reconciliation and status display, 16 hex chars). */
export function contentKeyFingerprint(ack: Buffer): string {
  return crypto.createHash("sha256").update(ack).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

function b64ToBuffer(v: any): Buffer | null {
  if (typeof v !== "string" || !v) return null;
  try {
    const b = Buffer.from(v, "base64");
    return b.length ? b : null;
  } catch {
    return null;
  }
}

/** Key file contents -> key state. Any mismatch returns {error} (caller falls back to token auth and logs loudly).
 *  Beyond shape/algorithm/length, also verifies key pair match: the public key derived from priv must equal pub byte-for-byte. */
export function parseDeviceKeyData(data: any, filePath: string): { key: any } | { error: string } {
  const fail = (error: string) => ({ error });
  if (!data || typeof data !== "object") return fail("Key file is not a JSON object");
  if (data.v !== 1) return fail("Unsupported key file version (v=" + String(data.v) + ")");
  const deviceId = typeof data.deviceId === "string" ? data.deviceId.trim() : "";
  if (!deviceId) return fail("Key file is missing deviceId");
  const sign = data.sign;
  const box = data.box;
  if (!sign || sign.alg !== "ed25519") return fail("sign section is missing or algorithm is not ed25519");
  if (!box || box.alg !== "p256") return fail("box section is missing or algorithm is not p256");
  const signPubDer = b64ToBuffer(sign.pub);
  const signPrivDer = b64ToBuffer(sign.priv);
  const boxPubDer = b64ToBuffer(box.pub);
  const boxPrivDer = b64ToBuffer(box.priv);
  if (!signPubDer || !signPrivDer || !boxPubDer || !boxPrivDer) return fail("Public/private key fields are missing or not base64");
  if (signPubDer.length > PROTOCOL.limits.signPubKeyBytes) return fail("Signing public key length exceeds protocol limit");
  if (boxPubDer.length > PROTOCOL.limits.boxPubKeyBytes) return fail("Box public key length exceeds protocol limit");
  let signPriv: any, signPub: any, boxPriv: any, boxPub: any;
  try {
    signPriv = crypto.createPrivateKey({ key: signPrivDer, format: "der", type: "pkcs8" });
    signPub = crypto.createPublicKey({ key: signPubDer, format: "der", type: "spki" });
    boxPriv = crypto.createPrivateKey({ key: boxPrivDer, format: "der", type: "pkcs8" });
    boxPub = crypto.createPublicKey({ key: boxPubDer, format: "der", type: "spki" });
  } catch (e: any) {
    return fail("Unable to import key material: " + (e?.message || String(e)));
  }
  if (signPriv.asymmetricKeyType !== "ed25519" || signPub.asymmetricKeyType !== "ed25519") return fail("Signing key is not Ed25519");
  const curveOf = (k: any) => (k.asymmetricKeyDetails && k.asymmetricKeyDetails.namedCurve) || "";
  if (boxPriv.asymmetricKeyType !== "ec" || boxPub.asymmetricKeyType !== "ec" || curveOf(boxPriv) !== "prime256v1" || curveOf(boxPub) !== "prime256v1") {
    return fail("Box key is not P-256");
  }
  try {
    const derivedSign = crypto.createPublicKey(signPriv).export({ format: "der", type: "spki" }) as Buffer;
    if (!derivedSign.equals(signPubDer)) return fail("Signing key pair does not match (key file corrupted)");
    const derivedBox = crypto.createPublicKey(boxPriv).export({ format: "der", type: "spki" }) as Buffer;
    if (!derivedBox.equals(boxPubDer)) return fail("Box key pair does not match (key file corrupted)");
  } catch (e: any) {
    return fail("Key pair verification failed: " + (e?.message || String(e)));
  }
  const contentKeys: Record<string, string> = {};
  if (data.contentKeys && typeof data.contentKeys === "object") {
    for (const acc of Object.keys(data.contentKeys)) {
      const v = data.contentKeys[acc];
      if (typeof v === "string" && v) contentKeys[acc] = v;
    }
  }
  // Previous-ACK slot (Phase 4 slice R-1): same string-value discipline
  // as contentKeys; unknown or malformed entries are dropped, never fatal.
  const contentKeysPrev: Record<string, string> = {};
  if (data.contentKeysPrev && typeof data.contentKeysPrev === "object") {
    for (const acc of Object.keys(data.contentKeysPrev)) {
      const v = data.contentKeysPrev[acc];
      if (typeof v === "string" && v) contentKeysPrev[acc] = v;
    }
  }
  // Phase 3: per-room key wraps (roomId -> rckWrap base64). Only the
  // ACK-wrapped RCK is ever stored; the RCK itself never touches disk.
  const roomKeys: Record<string, string> = {};
  if (data.roomKeys && typeof data.roomKeys === "object") {
    for (const rid of Object.keys(data.roomKeys)) {
      const v = data.roomKeys[rid];
      if (typeof v === "string" && v) roomKeys[rid] = v;
    }
  }
  // D-5: validate content-key entries at load time. An entry that does
  // not decode to exactly 32 bytes can never seal or open anything (the
  // use sites already treat it as "no key held"); before D-5 that state
  // was invisible and only ever showed up as per-message seal failures
  // in a log nobody watches. Record metadata only -- account, slot and
  // decoded byte length, never the value -- so start() can raise one
  // loud, persistent diagnostic. Malformed entries stay non-fatal: the
  // sign/box identity above is what authentication depends on.
  const invalidContentKeys: { account: string; slot: string; bytes: number }[] = [];
  const auditContentKeys = (map: Record<string, string>, slot: string) => {
    for (const account of Object.keys(map)) {
      const buf = b64ToBuffer(map[account]);
      if (!buf || buf.length !== 32) {
        invalidContentKeys.push({ account, slot, bytes: buf ? buf.length : -1 });
      }
    }
  };
  auditContentKeys(contentKeys, "current");
  auditContentKeys(contentKeysPrev, "prev");
  return {
    key: {
      filePath,
      deviceId,
      invalidContentKeys,
      keyFp: keyFingerprintHex(signPubDer),
      signPriv,
      signPub,
      signPubB64: String(sign.pub),
      boxPriv,
      boxPub,
      boxPubB64: String(box.pub),
      contentKeys,
      contentKeysPrev,
      roomKeys,
    },
  };
}

/** Load device key at bridge startup. Returns {status:"none"} (env var unset, normal token mode),
 *  {status:"ok", key}, or {status:"fallback", warning} (configured key is missing/corrupted/mismatched with
 *  PI_REMOTE_DEVICE_ID: fall back to token auth and log the warning loudly, never silently). */
export function loadDeviceKey(env: any = process.env, fsImpl: any = fs): { status: string; key?: any; warning?: string } {
  const file = String((env && env[DEVICE_KEY_FILE_ENV]) || "").trim();
  if (!file) return { status: "none" };
  let raw: string;
  try {
    raw = fsImpl.readFileSync(file, "utf8");
  } catch (e: any) {
    return { status: "fallback", warning: "Device key file could not be read (" + file + ": " + (e?.message || String(e)) + "); falling back to token authentication. Check " + DEVICE_KEY_FILE_ENV + " if unintended." };
  }
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return { status: "fallback", warning: "Device key file is not valid JSON (" + file + "); falling back to token authentication." };
  }
  const parsed: any = parseDeviceKeyData(data, file);
  if (parsed.error) {
    return { status: "fallback", warning: "Device key file is unusable (" + file + ": " + parsed.error + "); falling back to token authentication." };
  }
  const envId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (envId && envId !== parsed.key.deviceId) {
    return { status: "fallback", warning: "Device key file deviceId (" + parsed.key.deviceId + ") does not match PI_REMOTE_DEVICE_ID (" + envId + ") in .env; falling back to token authentication." };
  }
  return { status: "ok", key: parsed.key };
}

/** Current ACK held locally for an account (only counts when contentKeys decodes to exactly 32 bytes). */
export function heldContentKey(key: any, accountId: string): Buffer | null {
  if (!key || !key.contentKeys) return null;
  const buf = b64ToBuffer(key.contentKeys[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** The previous-slot ACK for an account (Phase 4 slice R-1 dual-key
 *  transition storage): the key the current slot displaced most recently.
 *  Same validity bar as heldContentKey -- only exactly 32 bytes counts. */
export function heldPrevContentKey(key: any, accountId: string): Buffer | null {
  if (!key || !key.contentKeysPrev) return null;
  const buf = b64ToBuffer(key.contentKeysPrev[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** Ordered ACK candidates for opening a wrap (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3): selection is by fingerprint -- the
 *  candidate whose fp equals ackFpHint (the fp a room's meta/keyInfo
 *  names) goes first; with no matching hint the current slot leads and
 *  the previous slot follows. Each slot contributes at most one
 *  candidate, and both slots holding the same key collapse to one. */
export function contentKeyCandidates(key: any, accountId: string, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  const out: { ack: Buffer; fp: string; prev: boolean }[] = [];
  const cur = heldContentKey(key, accountId);
  if (cur) out.push({ ack: cur, fp: contentKeyFingerprint(cur), prev: false });
  const prev = heldPrevContentKey(key, accountId);
  if (prev) {
    const fp = contentKeyFingerprint(prev);
    if (!out.some((c) => c.fp === fp)) out.push({ ack: prev, fp, prev: true });
  }
  if (ackFpHint) {
    const i = out.findIndex((c) => c.fp === ackFpHint);
    if (i > 0) out.unshift(out.splice(i, 1)[0]);
  }
  return out;
}

/** Deterministic install plan for an incoming ACK (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3). Outcomes:
 *    "current" -- the new key takes the current slot; a displaced current
 *                 key with a different fingerprint is demoted into the
 *                 previous slot instead of vanishing.
 *    "noop"    -- the incoming key IS the held key (same fingerprint):
 *                 nothing changes, for legacy and rotation grants alike.
 *    "stash"   -- a rotation grant whose supersedes does not name the
 *                 locally held key (or names nothing usable): the
 *                 current slot is NOT switched; the new key is only
 *                 parked in the previous slot and the divergence is
 *                 surfaced for manual resolution.
 *  Legacy grants (no purpose) always take "current", subject to "noop".
 *  A rotation grant arriving while NO key is held also takes "current":
 *  there is no local key whose claim needs protecting. */
export function planContentKeyInstall(currentFp: string | null, newFp: string, opts?: { purpose?: string | null; supersedes?: string | null }): "current" | "noop" | "stash" {
  if (currentFp && currentFp === newFp) return "noop";
  if (opts && opts.purpose === "rotation" && currentFp) {
    const supersedes = typeof opts.supersedes === "string" ? opts.supersedes : "";
    if (supersedes !== currentFp) return "stash";
  }
  return "current";
}

/** Challenge signature (§3.3): Ed25519 sign utf8(domain) || utf8(deviceId) || relayNonce || clientNonce.
 *  Returns null if nonce lengths are invalid (caller does not answer or downgrade; connection closes at auth timeout). */
export function signAuthChallenge(key: any, relayNonceB64: any, clientNonceB64: any): string | null {
  const relayNonce = b64ToBuffer(relayNonceB64);
  const clientNonce = b64ToBuffer(clientNonceB64);
  if (!relayNonce || relayNonce.length !== PROTOCOL.limits.authNonceBytes) return null;
  if (!clientNonce || clientNonce.length !== CLIENT_NONCE_BYTES) return null;
  const data = Buffer.concat([Buffer.from(AUTH_SIGN_DOMAIN, "utf8"), Buffer.from(String(key.deviceId), "utf8"), relayNonce, clientNonce]);
  try {
    return crypto.sign(null, data, key.signPriv).toString("base64");
  } catch {
    return null;
  }
}

/** Signature verification (same logic used by relay; kept here for self-tests and reuse): spki base64 + same signed payload. */
export function verifyAuthSignature(signPubB64: any, deviceId: string, relayNonceB64: any, clientNonceB64: any, sigB64: any): boolean {
  const signPubDer = b64ToBuffer(signPubB64);
  const relayNonce = b64ToBuffer(relayNonceB64);
  const clientNonce = b64ToBuffer(clientNonceB64);
  const sig = b64ToBuffer(sigB64);
  if (!signPubDer || !relayNonce || !clientNonce || !sig) return false;
  if (sig.length > PROTOCOL.limits.signatureMaxBytes) return false;
  try {
    const pub = crypto.createPublicKey({ key: signPubDer, format: "der", type: "spki" });
    const data = Buffer.concat([Buffer.from(AUTH_SIGN_DOMAIN, "utf8"), Buffer.from(String(deviceId), "utf8"), relayNonce, clientNonce]);
    return crypto.verify(null, data, pub, sig);
  } catch {
    return false;
  }
}

/** Unwrap an ACK grant (§3.2 wrapping format): blob = {nonce, ct}, ct = AES-256-GCM ciphertext || tag.
 *  Returns null if context mismatches (account/fingerprints/peer box pub) or ciphertext is tampered. */
export function unwrapAckGrant(key: any, accountId: string, grant: any, granterFp: string, granterBoxPubB64: any): Buffer | null {
  const nonce = b64ToBuffer(grant && grant.nonce);
  const ct = b64ToBuffer(grant && grant.ct);
  if (!nonce || nonce.length !== 12 || !ct || ct.length <= 16) return null;
  const granterBoxPubDer = b64ToBuffer(granterBoxPubB64);
  if (!granterBoxPubDer) return null;
  let shared: Buffer;
  try {
    const pub = crypto.createPublicKey({ key: granterBoxPubDer, format: "der", type: "spki" });
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(granterFp || "") + ":" + String(key.keyFp), "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", wrapKey, nonce);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const ack = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    return ack.length === 32 ? ack : null;
  } catch {
    return null;
  }
}

/** Wrap the account ACK for a requester (Phase 2: this bridge as grant deliverer).
 *  Exact mirror of unwrapAckGrant: ECDH(own box private key, requester box public
 *  key) -> HKDF-SHA256(ikm = shared secret, salt = utf8(accountId + ":" + own
 *  fingerprint + ":" + requester fingerprint), info = "pi-remote-ack-wrap-v1",
 *  32B) -> AES-256-GCM with a fresh 12B nonce, blob ct = ciphertext || tag (16B).
 *  Returns the {to, nonce, ct} grant fields (base64) or null on any bad input:
 *  the requester fingerprint must be the 16-hex roster shape and the requester
 *  box public key must import as P-256 (a viewer's VBK and a device's DBK are
 *  both P-256 SPKI, byte-identical in shape). */
export function wrapAckGrant(key: any, accountId: string, ack: any, recipientFp: any, recipientBoxPubB64: any): { to: string; nonce: string; ct: string } | null {
  if (!Buffer.isBuffer(ack) || ack.length !== 32) return null;
  if (typeof recipientFp !== "string" || !/^[0-9a-f]{16}$/.test(recipientFp)) return null;
  const recipientBoxPubDer = b64ToBuffer(recipientBoxPubB64);
  if (!recipientBoxPubDer) return null;
  let shared: Buffer;
  try {
    const pub = crypto.createPublicKey({ key: recipientBoxPubDer, format: "der", type: "spki" });
    const details: any = pub.asymmetricKeyDetails || {};
    if (pub.asymmetricKeyType !== "ec" || details.namedCurve !== "prime256v1") return null;
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(key.keyFp) + ":" + recipientFp, "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", wrapKey, nonce);
    const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()]);
    return { to: recipientFp, nonce: nonce.toString("base64"), ct: ct.toString("base64") };
  } catch {
    return null;
  }
}

/** Persist ACK back into the key file: read-modify-write (re-read disk, modify only contentKeys, keep all other fields),
 *  using atomic tmp + 0600 + chmod + rename like attach writes .env. Updates in-memory state on success;
 *  returns false on failure (caller keeps in-memory state and warns). */
export function storeAckInKeyFile(key: any, accountId: string, ack: Buffer, fsImpl: any = fs): boolean {
  let data: any;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const existing = data.contentKeys && typeof data.contentKeys === "object" ? data.contentKeys : {};
  data.contentKeys = { ...existing, [accountId]: ack.toString("base64") };
  const tmp = `${key.filePath}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, key.filePath);
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
  key.contentKeys[accountId] = ack.toString("base64");
  return true;
}

/** Install an incoming ACK under the R-1 dual-key rules (see
 *  planContentKeyInstall) and persist it. Persistence follows the
 *  storeAckInKeyFile discipline (read-modify-write of the on-disk JSON,
 *  atomic tmp+rename at 0600) and touches only this account's entries in
 *  contentKeys / contentKeysPrev -- every other field and account passes
 *  through verbatim. The slot values themselves are computed from the
 *  in-memory key object, which every writer in this module keeps in sync
 *  with the file. The in-memory object is updated for every non-noop
 *  outcome, including a failed write: a multi-slot update cannot be
 *  half-applied by the caller the way storeAckInKeyFile's single field
 *  could, so a failed write reports saved:false and the caller warns
 *  that the keys live in memory only. Returns the plan outcome, the
 *  write status, the incoming key's fingerprint, and the fingerprint of
 *  a demoted key when one was displaced into the previous slot. */
export function installContentKeyInKeyFile(
  key: any,
  accountId: string,
  ack: Buffer,
  opts?: { purpose?: string | null; supersedes?: string | null },
  fsImpl: any = fs,
): { action: "current" | "noop" | "stash"; saved: boolean; fp: string; demotedFp: string | null } {
  const fp = contentKeyFingerprint(ack);
  const current = heldContentKey(key, accountId);
  const currentFp = current ? contentKeyFingerprint(current) : null;
  const action = planContentKeyInstall(currentFp, fp, opts);
  if (action === "noop") return { action, saved: true, fp, demotedFp: null };
  const ackB64 = ack.toString("base64");
  const demotedFp = action === "current" && current && currentFp !== fp ? currentFp : null;

  let saved = false;
  let data: any = null;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    data = null;
  }
  if (data && typeof data === "object") {
    const cur = data.contentKeys && typeof data.contentKeys === "object" ? { ...data.contentKeys } : {};
    const prev = data.contentKeysPrev && typeof data.contentKeysPrev === "object" ? { ...data.contentKeysPrev } : {};
    if (action === "current") {
      if (demotedFp && current) prev[accountId] = current.toString("base64");
      cur[accountId] = ackB64;
      data.contentKeys = cur;
      if (demotedFp) data.contentKeysPrev = prev;
    } else {
      prev[accountId] = ackB64;
      data.contentKeysPrev = prev;
    }
    const tmp = `${key.filePath}.${process.pid}.tmp`;
    try {
      fsImpl.rmSync(tmp, { force: true });
      fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      fsImpl.chmodSync(tmp, 0o600);
      fsImpl.renameSync(tmp, key.filePath);
      saved = true;
    } catch {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
      saved = false;
    }
  }

  if (!key.contentKeys || typeof key.contentKeys !== "object") key.contentKeys = {};
  if (!key.contentKeysPrev || typeof key.contentKeysPrev !== "object") key.contentKeysPrev = {};
  if (action === "current") {
    if (demotedFp && current) key.contentKeysPrev[accountId] = current.toString("base64");
    key.contentKeys[accountId] = ackB64;
  } else {
    key.contentKeysPrev[accountId] = ackB64;
  }
  return { action, saved, fp, demotedFp };
}

/** Persist one room key wrap into the device key file (read-modify-write,
 *  atomic tmp+rename at 0600, same discipline as storeAckInKeyFile). Only
 *  the ACK-wrapped RCK (rckWrap) is stored -- never the RCK itself. */
export function storeRoomKeyInKeyFile(key: any, roomId: string, rckWrap: string | null, fsImpl: any = fs): boolean {
  let data: any;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const existing = data.roomKeys && typeof data.roomKeys === "object" ? data.roomKeys : {};
  data.roomKeys = { ...existing, [roomId]: rckWrap };
  const tmp = `${key.filePath}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, key.filePath);
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
  if (!key.roomKeys || typeof key.roomKeys !== "object") key.roomKeys = {};
  key.roomKeys[roomId] = rckWrap;
  return true;
}

/* ---------------- Phase 3: content encryption (design section 4.1, tier b) ----------------
 * Pinned constructions (identical on extension / relay / web; cross-checked
 * by the stage-3 acceptance harness):
 *   envelope = { enc: 1, role, h, ct }
 *   ct       = base64( nonce(12) || AES-256-GCM(RCK, utf8(canonicalJson(m))) || tag(16) )
 *   h        = HMAC-SHA256(RCK, utf8(canonicalJson(m))) as hex -- over the
 *              exact bytes ct encrypts, so resealing a body (fresh nonce)
 *              keeps the same h anchor while ct changes.
 *   rckWrap  = base64( nonce(12) || AES-256-GCM(ACK, RCK) || tag(16) )
 * canonicalJson is the codebase's signed-payload canonical form (object keys
 * sorted recursively, arrays in order, no whitespace; relay/pairing.js
 * canonicalJson semantics). String envelopes (streaming delta text, remote
 * echo text) reuse the same ct construction over the raw string. */

/** Canonical JSON serialization (pairing.js canonicalJson semantics). */
export function canonicalJsonOf(value: any): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonOf).join(",") + "]";
  const parts: string[] = [];
  for (const k of Object.keys(value).sort()) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ":" + canonicalJsonOf(value[k]));
  }
  return "{" + parts.join(",") + "}";
}

/** AES-256-GCM seal: base64( nonce(12) || ciphertext || tag(16) ). */
function gcmSeal(key: Buffer, plain: Buffer): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64");
}

/** Inverse of gcmSeal; null on any failure (wrong key, tampered, malformed). */
function gcmOpen(key: Buffer, b64: any): Buffer | null {
  const buf = b64ToBuffer(b64);
  if (!buf || buf.length < 12 + 16) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]);
  } catch {
    return null;
  }
}

/** The content hash of a message body under a room key (envelope field h). */
export function contentHashOf(rck: Buffer, m: any): string {
  return crypto.createHmac("sha256", rck).update(canonicalJsonOf(m), "utf8").digest("hex");
}

/** Seal a message body into its wire/store envelope (design section 4.1). */
export function sealBody(rck: Buffer, m: any): any {
  const norm = canonicalJsonOf(m);
  return {
    enc: 1,
    role: m && typeof m.role === "string" ? m.role : "",
    h: crypto.createHmac("sha256", rck).update(norm, "utf8").digest("hex"),
    ct: gcmSeal(rck, Buffer.from(norm, "utf8")),
  };
}

export const encryptMessageBody = sealBody;

/** Inverse of sealBody; null when the envelope is malformed, the key is
 *  wrong, or the ciphertext was tampered with. Also verifies h against the
 *  decrypted body so a swapped envelope cannot pass silently. */
export function openBody(rck: Buffer, env: any): any {
  if (!env || env.enc !== 1 || typeof env.ct !== "string") return null;
  const plain = gcmOpen(rck, env.ct);
  if (!plain) return null;
  let body: any;
  try {
    body = JSON.parse(plain.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof env.h === "string" && env.h && contentHashOf(rck, body) !== env.h) return null;
  return body;
}

export const decryptMessageBody = openBody;

/** The h of a remote echo under a room key: HMAC-SHA256(RCK, utf8(text)).
 *  The superseding user message carries this value as echoH so the relay
 *  can retire the remote record by plain h equality (design section 4.1). */
export function remoteHashOf(rck: Buffer, text: string): string {
  return crypto.createHmac("sha256", rck).update(String(text ?? ""), "utf8").digest("hex");
}

/** Seal a raw string under a key (streaming deltas, remote echo text). */
export function encryptTextCt(key: Buffer, text: string): string {
  return gcmSeal(key, Buffer.from(String(text ?? ""), "utf8"));
}

/** Inverse of encryptTextCt; null on failure. */
export function decryptTextCt(key: Buffer, ct: any): string | null {
  const plain = gcmOpen(key, ct);
  return plain ? plain.toString("utf8") : null;
}

/** Wrap a room key under the account ACK (room meta rckWrap, design 5).
 *  Both keys must be exactly 32 bytes; anything else is refused (null)
 *  rather than wrapped into a grant no peer could ever use. */
export function wrapRoomKey(ack: Buffer, rck: Buffer): string | null {
  try {
    if (!ack || ack.length !== 32 || !rck || rck.length !== 32) return null;
    return gcmSeal(ack, rck);
  } catch { return null; }
}

/** Inverse of wrapRoomKey; only a 32-byte result counts as a room key. */
export function unwrapRoomKey(ack: Buffer, wrap: any): Buffer | null {
  const plain = gcmOpen(ack, wrap);
  return plain && plain.length === 32 ? plain : null;
}

/** ACK-level envelope for short body slices (session firstMessage previews,
 *  design section 4.1): { enc: 1, ct } sealed with the ACK directly. */
export function encryptAckText(ack: Buffer, text: string): any {
  return { enc: 1, ct: encryptTextCt(ack, text) };
}

/** Inverse of encryptAckText; null on failure. */
export function decryptAckText(ack: Buffer, env: any): string | null {
  if (!env || env.enc !== 1) return null;
  return decryptTextCt(ack, env.ct);
}

/** Mirror of relay/store.js remoteEchoMatches (same source, same behavior):
 *  exact equality, or the user text only appends pi's image-hint lines. */
export function remoteEchoMatchesText(remoteText: any, userText: any): boolean {
  if (typeof remoteText !== "string" || typeof userText !== "string") return false;
  if (userText === remoteText) return true;
  if (!remoteText || !userText.startsWith(remoteText)) return false;
  const rest = userText.slice(remoteText.length);
  if (!rest.startsWith("\n\n")) return false;
  const lines = rest.slice(2).split("\n");
  return lines.length > 0 && lines.every((line) => line.startsWith("[Image"));
}

/** One batch's total image budget (base64 chars), mirroring relay/rooms.js
 *  IMAGE_TOTAL_MAX_CHARS. The per-image cap is IMAGE_MAX_CHARS above. */
export const IMAGE_TOTAL_MAX_CHARS = 192 * 1024;

/** Apply the relay's image budget (relay/rooms.js shrinkImagesDeep +
 *  omitImageIfNeeded) with identical decisions: an image is replaced by the
 *  standard placeholder when it exceeds the per-image cap or would push the
 *  batch total over IMAGE_TOTAL_MAX_CHARS; traversal is pre-order in
 *  document order (first come, first served). For plaintext rooms the relay
 *  applies this itself before record(); for enc rooms it only sees
 *  ciphertext, so the extension must apply the SAME budget before sealing
 *  (design section 4.1). Immutable: pi's live objects are never rewritten
 *  in place (see shrinkDeep) -- an unchanged input returns by reference. */
export function shrinkImagesWithBudget(root: any): any {
  if (!root || typeof root !== "object") return root;
  // Pass 1: decide omissions in relay's exact traversal order.
  const omitted = new WeakSet<any>();
  const seen = new WeakSet<any>();
  const state = { total: 0 };
  const stack: any[] = [root];
  let hits = 0;
  while (stack.length) {
    const v = stack.pop();
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const x = v[i];
        if (x && typeof x === "object") stack.push(x);
      }
      continue;
    }
    if (v.type === "image" && typeof v.data === "string") {
      const chars = v.data.length;
      if (chars <= IMAGE_MAX_CHARS && state.total + chars <= IMAGE_TOTAL_MAX_CHARS) {
        state.total += chars;
      } else {
        omitted.add(v);
        hits++;
      }
      continue;
    }
    const keys = Object.keys(v);
    for (let i = keys.length - 1; i >= 0; i--) {
      const x = v[keys[i]];
      if (x && typeof x === "object") stack.push(x);
    }
  }
  if (!hits) return root;
  // Pass 2: rebuild with omitted nodes swapped for the standard placeholder.
  const memo = new WeakMap<any, any>();
  const rebuild = (v: any): any => {
    if (!v || typeof v !== "object") return v;
    if (memo.has(v)) return memo.get(v);
    if (omitted.has(v)) {
      const out = { ...v, data: "", omitted: true, omittedBytes: Math.floor((v.data.length * 3) / 4) };
      memo.set(v, out);
      return out;
    }
    if (Array.isArray(v)) {
      const out: any[] = new Array(v.length);
      memo.set(v, out);
      let changed = false;
      for (let i = 0; i < v.length; i++) {
        const y = rebuild(v[i]);
        out[i] = y;
        if (y !== v[i]) changed = true;
      }
      if (!changed) {
        memo.set(v, v);
        return v;
      }
      return out;
    }
    const out: any = {};
    memo.set(v, out);
    let changed = false;
    for (const k of Object.keys(v)) {
      const y = rebuild(v[k]);
      out[k] = y;
      if (y !== v[k]) changed = true;
    }
    if (!changed) {
      memo.set(v, v);
      return v;
    }
    return out;
  };
  return rebuild(root);
}

/** Seal every { type: "text", text } block inside a tool result structure
 *  (tool_execution_update partialResult / tool_execution_end result): each
 *  text becomes a string envelope under the room key and gains enc: 1.
 *  Non-text blocks (images) pass through untouched -- the relay still
 *  applies its image budget to these events since they are not enveloped
 *  whole. Depth-bounded; returns the input by reference when nothing hit. */
export function encryptTextBlocksDeep(rck: Buffer, root: any, depth = 0): any {
  if (!root || typeof root !== "object" || depth > 12) return root;
  if (Array.isArray(root)) {
    let out: any[] | null = null;
    for (let i = 0; i < root.length; i++) {
      const y = encryptTextBlocksDeep(rck, root[i], depth + 1);
      if (y !== root[i]) {
        if (!out) out = root.slice();
        out[i] = y;
      }
    }
    return out || root;
  }
  if (root.type === "text" && typeof root.text === "string") {
    return { ...root, text: encryptTextCt(rck, root.text), enc: 1 };
  }
  let out: any = null;
  for (const k of Object.keys(root)) {
    const x = root[k];
    if (!x || typeof x !== "object") continue;
    const y = encryptTextBlocksDeep(rck, x, depth + 1);
    if (y !== root[k]) {
      if (!out) out = { ...root };
      out[k] = y;
    }
  }
  return out || root;
}

// ================ [source: extension/src/session-files.ts] ================
function toEpoch(v: any): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  // SessionManager.list returns Date objects for created/modified, not strings:
  // previously only number/string were handled, leaving updatedAt as 0 and breaking sorting / recent sessions.
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    if (Number.isFinite(n)) return n;
    const asNum = Number(v);
    if (Number.isFinite(asNum)) return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
  }
  return 0;
}

/** Current cwd plus PI_REMOTE_PROJECTS, deduplicated. The manifest reflects SessionManager.list for these directories. */
export function manifestProjectDirs(cwd: any, env: any = process.env, platform: string = process.platform) {
  const parts = String((env && env.PI_REMOTE_PROJECTS) || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (cwd) parts.push(String(cwd));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    let resolved = p;
    try {
      // Resolve symlinks: pi names session directories by real path, so an allowlisted symlink misses in SessionManager.list.
      resolved = realDir(p, platform);
    } catch {}
    const key = caseInsensitivePaths(platform) ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

// A single explicit directory replaces Pi's encoded project directories.
// Treat a project setting as local to that workspace, never as permission
// to index an arbitrary path from a checkout.
export function piSessionSources(bridge: any, env: any = process.env) {
  const platform = bridge.platform || process.platform;
  const root = path.join(settingsAgentDir(env), "sessions");
  const forced = String(env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  const global = forced || settingsReadFile(settingsFilePath(env)).settings.sessionDir;
  if (global != null && typeof global !== "string") throw new Error("Invalid Pi session directory");
  const projects: { cwd: string; dir?: string }[] = [];
  const flat = new Map<string, Set<string> | null>();
  const excluded = new Set<string>();
  let incomplete = false;
  const dirs = manifestProjectDirs(bridge.cwd, env, platform);
  const canonical = (dir: string) => caseInsensitivePaths(platform) ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const inside = (dir: string, cwd: string) => {
    const relative = path.relative(canonical(cwd), canonical(dir));
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  };
  for (const cwd of dirs) {
    try {
      const local = path.join(cwd, ".pi", "settings.json");
      const standard = path.join(root, "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
      let value = global;
      if (!forced && fs.existsSync(local)) {
        if (!inside(fs.realpathSync.native(local), cwd)) { incomplete = true; continue; }
        value = settingsReadFile(local).settings.sessionDir ?? global;
      }
      if (value != null && typeof value !== "string") throw new Error("Invalid Pi session directory");
      const absolute = value && (path.isAbsolute(value) || /^~(?:[\\/]|$)|^file:\/\//i.test(value));
      let dir = value ? absolute ? settingsAgentDir({ PI_CODING_AGENT_DIR: value }) : path.resolve(cwd, value) : undefined;
      const current = bridge.cwd && canonical(cwd) === canonical(bridge.cwd);
      const actual = current ? bridge.ctx?.sessionManager?.getSessionDir?.() : undefined;
      if (actual) dir = path.resolve(actual);
      if (dir && canonical(dir) !== canonical(standard)) {
        excluded.add(canonical(standard));
        const shared = absolute && value === global && canonical(dir) === canonical(settingsAgentDir({ PI_CODING_AGENT_DIR: value }));
        if (!shared && (!inside(dir, cwd) || (fs.existsSync(dir) && !inside(fs.realpathSync.native(dir), cwd)))) {
          // The selected live Pi can still list its own files on request.
          // Do not publish this external directory in the device library.
          incomplete = true;
          continue;
        }
        if (shared) flat.set(dir, null);
        else {
          if (!flat.has(dir)) flat.set(dir, new Set());
          flat.get(dir)?.add(canonical(cwd));
        }
      }
      projects.push({ cwd, dir });
    } catch { incomplete = true; }
  }
  return { projects, flat, excluded, tree: global ? null : root, incomplete };
}

/** Normalize parent session path: SessionInfo uses parentSessionPath while headers/manifest rows use parentSession. */
export function sessionParentPathOf(raw: any): string | null {
  const value = raw && (raw.parentSession ?? raw.parentSessionPath);
  return typeof value === "string" && value ? value.replace(/\\/g, "/") : null;
}

function cleanLastModel(raw: any): { provider?: string; modelId: string; name?: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : typeof raw.id === "string" ? raw.id.trim() : "";
  if (!modelId) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  };
}

export function normalizeSessionEntry(raw: any, cwd: any, platform: string = process.platform) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const filePath = raw.path ? String(raw.path) : "";
  let sizeBytes = Number(raw.sizeBytes ?? raw.size);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    sizeBytes = 0;
    if (filePath) {
      try {
        sizeBytes = fs.statSync(filePath).size;
      } catch {}
    }
  }
  const messageCount = Number(raw.messageCount);
  const lastModel = cleanLastModel(raw.lastModel);
  const lastThinkingLevel = typeof raw.lastThinkingLevel === "string" && raw.lastThinkingLevel.trim() ? raw.lastThinkingLevel.trim() : "";
  return {
    id,
    path: filePath.replace(/\\/g, "/"),
    name: raw.name ? String(raw.name) : null,
    // Match the canonical format used by room_register and attach (D:\x); switching to forward slashes creates duplicate D:/x entries in the roster.
    cwd: canonicalCwd(raw.cwd || cwd || "", platform),
    firstMessage: clipFirstMessage(raw.firstMessage),
    messageCount: Number.isFinite(messageCount) ? messageCount : 0,
    sizeBytes,
    createdAt: toEpoch(raw.createdAt ?? raw.created),
    updatedAt: toEpoch(raw.updatedAt ?? raw.modified ?? raw.updated),
    // Fork lineage (R3-3 item 3): parent session file path. Both pi's SessionHeader.parentSession
    // and SessionManager.list's SessionInfo.parentSessionPath carry the same parent path written on fork.
    parentSession: sessionParentPathOf(raw),
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  };
}

/** Full or incremental manifest frame. When exceeding maxBatch, keeps the newest entries by updatedAt and marks truncated. */
export function buildSessionManifest(opts: any) {
  const now = Number(opts && opts.now) || Date.now();
  const activeId = opts && opts.activeId != null ? String(opts.activeId) : "";
  const maxBatch = Number(opts && opts.maxBatch) > 0 ? Number(opts.maxBatch) : MAX_MANIFEST_BATCH;
  const rows = (opts && Array.isArray(opts.sessions) ? opts.sessions : []).map((s: any) => {
    const lastModel = cleanLastModel(s.lastModel);
    const lastThinkingLevel = typeof s.lastThinkingLevel === "string" && s.lastThinkingLevel.trim() ? s.lastThinkingLevel.trim() : "";
    return {
      id: String(s.id),
      path: s.path ? String(s.path) : "",
      name: s.name ? String(s.name) : null,
      cwd: s.cwd ? String(s.cwd) : "",
      firstMessage: clipFirstMessage(s.firstMessage),
      messageCount: Number(s.messageCount) || 0,
      sizeBytes: Number(s.sizeBytes) || 0,
      createdAt: Number(s.createdAt) || 0,
      updatedAt: Number(s.updatedAt) || 0,
      parentSession: sessionParentPathOf(s),
      ...(lastModel ? { lastModel } : {}),
      ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
      active: !!activeId && String(s.id) === activeId,
    };
  });
  rows.sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id)));
  let sessions = rows;
  let truncated = false;
  if (rows.length > maxBatch) {
    sessions = rows.slice(0, maxBatch);
    truncated = true;
    // Preserve the active session row even when truncated: otherwise with >200 sessions the full frame could lack an active entry
    // and lose the "currently open" marker on mobile (replace the tail slot to keep updatedAt descending order).
    const active = activeId ? rows.find((r: any) => r.id === activeId) : null;
    if (active && !sessions.some((r: any) => r.id === active.id)) {
      sessions = [...sessions.slice(0, Math.max(0, maxBatch - 1)), active];
    }
  }
  const frame: any = {
    type: "session_manifest",
    accountId: (opts && opts.accountId) || "admin",
    deviceId: (opts && opts.deviceId) || "",
    full: !!(opts && opts.full),
    updatedAt: now,
    sessions,
    removed: opts && Array.isArray(opts.removed) ? opts.removed.map((id: any) => String(id)).filter(Boolean) : [],
  };
  if (!frame.deviceId) delete frame.deviceId;
  if (truncated) frame.truncated = true;
  return frame;
}

export function sessionIdFromPath(p: any) {
  const base = path.basename(String(p || "")).replace(/\.jsonl$/i, "");
  return base.replace(/^(?:\d+|\d{4}-\d{2}-\d{2}(?:T[\d:.-]+Z?)?)_/, "");
}

/** Read only the first header line of a session file to extract the session id. Falls back to the filename on failure. */
export function sessionIdFromFile(p: string) {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    const line = buf.slice(0, n).toString("utf8").split(/\r?\n/, 1)[0];
    const header = JSON.parse(line);
    if (header && header.type === "session" && header.id) return String(header.id);
  } catch {
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return sessionIdFromPath(p);
}

export async function defaultSessionLister(cwd: string, directory?: string) {
  const pkg: any = await import("@earendil-works/pi-coding-agent");
  const SM = pkg && (pkg.SessionManager || (pkg.default && pkg.default.SessionManager));
  if (!SM || typeof SM.list !== "function") return [];
  return (await SM.list(cwd, directory)) || [];
}

/** ================= File-level operations on unloaded sessions (no active room required) =================
 *  Rename, export, and cold fork touch only the target .jsonl: the path passes jailSessionPath first, then is parsed directly.
 *  Rename and cold fork are pure file implementations with no pi package dependency; large files are streamed in chunks
 *  so memory is bounded by a single line rather than the whole file. Corrupted lines, out-of-bounds paths, and permission errors still fail explicitly. */
export const SESSION_FILE_EXPORT_DEFAULT_BYTES = 512 * 1024;

export const SESSION_FILE_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

export const SESSION_FILE_TEXT_READ_MAX_BYTES = 8 * 1024 * 1024;

const SESSION_FILE_SCAN_CHUNK = 256 * 1024;

/** Single-line cap: a line may contain a base64 image, so allow well over 8 MB without being unbounded. */
const SESSION_FILE_LINE_MAX_BYTES = 64 * 1024 * 1024;

export const SESSION_INFO_NAME_MAX = 200;

export function formatBytes(n: number): string {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return Math.round(v / 1024) + " KB";
  return v + " B";
}

/** Convert fs errors to RemoteError with the real cause. Permission errors must not masquerade as "file not found". */
export function sessionFileError(e: any, action: string): RemoteError {
  if (e instanceof RemoteError) return e;
  const code = e && typeof e.code === "string" ? e.code : "";
  const detail = String((e && e.message) || e || "Unknown error");
  if (code === "ENOENT") return new RemoteError("not_found", action + " failed: file not found (" + detail + ")");
  if (code === "EACCES" || code === "EPERM") return new RemoteError("internal", action + " failed: permission denied (" + detail + ")");
  if (code === "EISDIR") return new RemoteError("bad_args", action + " failed: target is a directory");
  return new RemoteError("internal", action + " failed: " + detail);
}

/** Strictly read a session file: every non-empty line must be a JSON object, starting with a valid session header.
 *  Unlike pi's lenient loader, rename/cold fork must not copy corrupted lines into the new file, so fail explicitly here. */
export function readSessionFileStrict(p: string, action: string): { text: string; header: any; entries: any[] } {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + " failed: not a regular file");
  let text = "";
  try { text = fs.readFileSync(p, "utf8"); } catch (e: any) { throw sessionFileError(e, action); }
  const lines = text.split(/\r?\n/);
  const parsed: any[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let entry: any;
    try { entry = JSON.parse(lines[i]); } catch { throw new RemoteError("internal", action + " failed: line " + (i + 1) + " of the session file is not valid JSON (file may be corrupted)"); }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + " failed: line " + (i + 1) + " of the session file is not a pi session entry (file may be corrupted)");
    }
    parsed.push(entry);
  }
  // The first non-empty line of a pi session file must be the session header; later "session" entries are rejected as corruption.
  const header = parsed.length ? parsed[0] : null;
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw new RemoteError("internal", action + " failed: not a valid pi session file (missing session header)");
  }
  return { text, header, entries: parsed.slice(1) };
}

/** Entry metadata gathered by streaming scan. Keeps only offsets and chain links without caching bodies, so memory does not scale with message size. */
export type SessionEntryMeta = {
  id: string;
  parentId: string | null;
  type: string;
  role: string;
  offset: number;
  length: number;
  firstKeptEntryId?: string;
};

export type SessionFileScan = {
  stat: fs.Stats;
  header: any;
  size: number;
  entryCount: number;
  messageCount: number;
  lastId: string | null;
  latestSessionName: string;
  endsWithNewline: boolean;
  byId: Map<string, SessionEntryMeta> | null;
  labels: Map<string, { label: string; timestamp?: string }> | null;
};

/** Strictly scan a session file as a stream: reads chunks and parses JSON line by line without loading the whole file.
 *  - Every non-empty line must be a JSON object; the first line must be a valid session header; later session headers are treated as corruption.
 *  - When entries=true, also builds the id -> metadata index and label map (for cold fork), still without retaining body text.
 *  - Corrupted/oversized lines and IO errors throw explicitly so callers never write partial output. */
export function scanSessionFile(p: string, action: string, opts: { entries?: boolean } = {}): SessionFileScan {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + " failed: not a regular file");
  const byId = opts.entries ? new Map<string, SessionEntryMeta>() : null;
  const labels = opts.entries ? new Map<string, { label: string; timestamp?: string }>() : null;
  let header: any = null;
  let entryCount = 0;
  let messageCount = 0;
  let lastId: string | null = null;
  let latestSessionName = "";
  let lineNo = 0;

  const lineTooLarge = (n: number) => new RemoteError(
    "internal",
    action + " failed: line " + n + " of the session file exceeds the single-line limit of " + formatBytes(SESSION_FILE_LINE_MAX_BYTES) + " (file may be corrupted)",
  );
  const handleLine = (buf: Buffer, offset: number, length: number) => {
    lineNo += 1;
    if (length > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo);
    let text = buf.toString("utf8");
    if (lineNo === 1) text = text.replace(/^\uFEFF/, "");
    if (!text.trim()) return; // Blank lines do not affect line numbers or header validation.
    let entry: any;
    try { entry = JSON.parse(text); } catch {
      throw new RemoteError("internal", action + " failed: line " + lineNo + " of the session file is not valid JSON (file may be corrupted)");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + " failed: line " + lineNo + " of the session file is not a pi session entry (file may be corrupted)");
    }
    if (!header) {
      if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) {
        throw new RemoteError("internal", action + " failed: not a valid pi session file (missing session header)");
      }
      header = entry;
      return;
    }
    if (entry.type === "session") {
      throw new RemoteError("internal", action + " failed: duplicate session header on line " + lineNo + " of the session file (file may be corrupted)");
    }
    entryCount += 1;
    if (entry.type === "message") messageCount += 1;
    else if (entry.type === "session_info") latestSessionName = entry.name == null ? "" : String(entry.name).trim();
    else if (entry.type === "label" && labels && typeof entry.targetId === "string") {
      if (entry.label == null || entry.label === "") labels.delete(entry.targetId);
      else labels.set(entry.targetId, {
        label: String(entry.label),
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
      });
    }
    const id = typeof entry.id === "string" ? entry.id : "";
    if (id) lastId = id;
    else lastId = null;
    if (byId) {
      if (id) {
        const meta: SessionEntryMeta = {
          id,
          parentId: typeof entry.parentId === "string" ? entry.parentId : null,
          type: typeof entry.type === "string" ? entry.type : "",
          role: entry.type === "message" && entry.message ? String(entry.message.role || "") : "",
          offset,
          length,
        };
        if (entry.type === "compaction" && typeof entry.firstKeptEntryId === "string") meta.firstKeptEntryId = entry.firstKeptEntryId;
        byId.set(id, meta);
      }
    }
  };

  let fd: any = null;
  let lastByte = -1;
  try {
    try { fd = fs.openSync(p, "r"); } catch (e: any) { throw sessionFileError(e, action); }
    const chunk = Buffer.allocUnsafe(SESSION_FILE_SCAN_CHUNK);
    let readPos = 0;
    let carry: Buffer[] = [];
    let carryLen = 0;
    let carryOffset = 0;
    for (;;) {
      let n = 0;
      try { n = fs.readSync(fd, chunk, 0, chunk.length, null); } catch (e: any) { throw sessionFileError(e, action); }
      if (!n) break;
      lastByte = chunk[n - 1];
      let start = 0;
      for (let i = 0; i < n; i += 1) {
        if (chunk[i] !== 0x0a) continue;
        const part = chunk.subarray(start, i);
        const lineOffset = carry.length ? carryOffset : readPos + start;
        let lineBuf: Buffer;
        let lineLength = part.length;
        if (carry.length) {
          carry.push(part);
          lineLength += carryLen;
          lineBuf = Buffer.concat(carry, lineLength);
          carry = [];
          carryLen = 0;
        } else {
          lineBuf = part;
        }
        handleLine(lineBuf, lineOffset, lineLength);
        start = i + 1;
      }
      if (start < n) {
        const rest = Buffer.from(chunk.subarray(start, n));
        if (!carry.length) carryOffset = readPos + start;
        carry.push(rest);
        carryLen += rest.length;
        if (carryLen > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo + 1);
      }
      readPos += n;
    }
    if (carry.length) {
      const lineBuf = Buffer.concat(carry, carryLen);
      handleLine(lineBuf, carryOffset, carryLen);
    }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
  if (!header) throw new RemoteError("internal", action + " failed: not a valid pi session file (missing session header)");
  return {
    header,
    stat: st,
    size: st.size,
    entryCount,
    messageCount,
    lastId,
    latestSessionName,
    endsWithNewline: st.size > 0 && lastByte === 0x0a,
    byId,
    labels,
  };
}

function verifyAndTruncateAppended(handle: any, stat: fs.Stats, data: Buffer, written: number): boolean {
  const current = fs.fstatSync(handle);
  if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size + written) return false;
  const suffix = Buffer.alloc(written);
  if (fs.readSync(handle, suffix, 0, written, stat.size) !== written ||
      !suffix.equals(data.subarray(0, written)) || fs.fstatSync(handle).size !== stat.size + written) {
    return false;
  }
  fs.ftruncateSync(handle, stat.size);
  fs.fsyncSync(handle);
  return true;
}

// Append just one small rename entry. Opening without O_CREAT avoids
// recreating a file removed by Pi between validation and the write.
export function appendSessionInfo(file: string, stat: fs.Stats, line: string) {
  const data = Buffer.from(line, "utf8");
  let fd: number | null = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0));
  let written = 0;
  try {
    const live = fs.fstatSync(fd);
    if (live.dev !== stat.dev || live.ino !== stat.ino || live.size !== stat.size ||
        live.mtimeMs !== stat.mtimeMs || live.ctimeMs !== stat.ctimeMs) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    written = fs.writeSync(fd, data, 0, data.length);
    if (written !== data.length) throw new Error("Incomplete session name write");
    fs.fsyncSync(fd);
  } catch (error) {
    // On a short write or sync error undo only a verifiable suffix from
    // this operation. Never truncate through another writer's append.
    if (written > 0) {
      try {
        verifyAndTruncateAppended(fd, stat, data, written);
      } catch {
        // On Windows, ftruncateSync (or positioned read) on an O_APPEND handle can fail.
        // Close it and retry on a non-append read/write ("r+") handle after re-verifying identity and bytes.
        fs.closeSync(fd);
        fd = null;
        let truncFd: number | null = null;
        try {
          truncFd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          verifyAndTruncateAppended(truncFd, stat, data, written);
        } finally {
          if (truncFd !== null) { try { fs.closeSync(truncFd); } catch {} }
        }
      }
    }
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Write helper for large files: Node's writeSync may perform short writes, so loop until complete using a UTF-8 Buffer to avoid re-encoding. */
export function writeAllSync(fd: any, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!n) throw new Error("Write returned 0 bytes");
    off += n;
  }
}

/** Read a full line by offset; returns null if the source file was truncated mid-read so the caller can report it as changed. */
export function readAllSync(fd: any, length: number, position: number): Buffer | null {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const n = fs.readSync(fd, buf, off, length - off, position + off);
    if (!n) return null;
    off += n;
  }
  return buf;
}

/** Read only the first line (session header) to validate a newly written fork without reading the entire file. */
export function readSessionHeaderLine(p: string, action: string): any {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (!n) throw new RemoteError("internal", action + " failed: new session file is empty");
    const nl = buf.subarray(0, n).indexOf(0x0a);
    const line = buf.subarray(0, nl >= 0 ? nl : n).toString("utf8").replace(/^\uFEFF/, "");
    let header: any;
    try { header = JSON.parse(line); } catch {
      throw new RemoteError("internal", action + " failed: new session file header is not valid JSON");
    }
    if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
      throw new RemoteError("internal", action + " failed: new session file is missing session header");
    }
    return header;
  } catch (e: any) {
    throw sessionFileError(e, action);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** Path in the streaming index to the specified node (default: active leaf) from root -> target; broken parent chains keep only the reachable portion. */
export function pathFromScan(scan: SessionFileScan, leafId?: string | null): SessionEntryMeta[] {
  const byId = scan.byId;
  const startId = leafId !== undefined ? leafId : scan.lastId;
  if (!byId || !startId) return [];
  let cur: string | null = startId;
  const out: SessionEntryMeta[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const meta = byId.get(cur);
    if (!meta) break;
    out.push(meta);
    cur = meta.parentId;
  }
  return out.reverse();
}

/** Active leaf path in the streaming index (root -> leaf); broken parent chains keep only the reachable portion. */
export function activeSessionPathFromScan(scan: SessionFileScan): SessionEntryMeta[] {
  return pathFromScan(scan, scan.lastId);
}

/** Current active leaf path (root -> leaf); broken parent chains keep only the reachable portion. */
function activeSessionPath(entries: any[]): any[] {
  const byId = new Map<string, any>();
  for (const e of entries) if (e && typeof e.id === "string") byId.set(e.id, e);
  let cur: any = entries.length ? entries[entries.length - 1] : null;
  const out: any[] = [];
  const seen = new Set<string>();
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(String(cur.parentId)) : null;
  }
  return out.reverse();
}

function contentTextOf(message: any): string {
  const c = message && message.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
}

/** Fallback text export when the pi package is unavailable: approximates pi's serializeConversation for legacy environments/tests. */
export function fallbackConversationText(entries: any[]): string {
  const parts: string[] = [];
  for (const entry of activeSessionPath(entries)) {
    if (entry.type === "message" && entry.message) {
      const message = entry.message;
      const role = message.role;
      if (role === "user") {
        const text = contentTextOf(message);
        if (text) parts.push("[User]: " + text);
      } else if (role === "assistant") {
        const text = contentTextOf(message);
        if (text) parts.push("[Assistant]: " + text);
        const calls = Array.isArray(message.content)
          ? message.content.filter((b: any) => b && b.type === "toolCall").map((b: any) => {
            const args = b.arguments && typeof b.arguments === "object"
              ? Object.entries(b.arguments).map(([k, v]) => k + "=" + JSON.stringify(v)).join(", ")
              : "";
            return String(b.name || "tool") + "(" + args + ")";
          })
          : [];
        if (calls.length) parts.push("[Assistant tool calls]: " + calls.join("; "));
      } else if (role === "toolResult") {
        const text = contentTextOf(message);
        if (text) parts.push("[Tool result]: " + text);
      }
    } else if (entry.type === "branch_summary" && entry.summary) {
      parts.push("[Branch summary]: " + String(entry.summary));
    } else if (entry.type === "compaction" && entry.summary) {
      parts.push("[Compaction summary]: " + String(entry.summary));
    }
  }
  return parts.join("\n\n");
}

// ================ [source: extension/src/config-providers.ts] ================
/** Provider access shared by the generated extension and attach kit.
 * This module stays valid JavaScript for the standalone Node build. */
function profileDictionary(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

export function checkProfileShape(data, label, ErrorType) {
  const key = label === "models.json" ? "providers" : label === "mcp.json" ? "mcpServers" : "";
  if (!key || data[key] === undefined) return;
  const entries = data[key];
  const invalid = () => new ErrorType("internal", "Unexpected configuration format. Check the file on the computer before editing.");
  if (!profileDictionary(entries)) throw invalid();
  for (const name of Object.keys(entries)) {
    const entry = entries[name];
    if (!profileDictionary(entry)) throw invalid();
    if (key !== "providers" || entry.models === undefined) continue;
    if (!Array.isArray(entry.models)) throw invalid();
    const ids = new Set();
    for (const model of entry.models) {
      if (!profileDictionary(model) || typeof model.id !== "string" || !model.id || ids.has(model.id)) throw invalid();
      ids.add(model.id);
    }
  }
}

export function checkProfileRename(exists, taken, ErrorType) {
  if (!exists) throw new ErrorType("not_found", "The item has changed or was deleted. Reload the list and try again.");
  if (taken) throw new ErrorType("bad_args", "This name or ID is already in use. Choose a different one.");
}

/** Stored credentials take priority in Pi. A command belongs to the local
 * operator and is never executed by model discovery or created remotely. */
export function profileKeyInfo(cfg, auth, mask) {
  if (auth?.type === "oauth") return { hasApiKey: true, apiKeyHint: "OAuth", apiKeySource: "auth.json" };
  if (auth?.type === "api_key") return mask(auth.key, "auth.json");
  return mask(cfg.apiKey, "models.json");
}

function profileOrigin(value) {
  if (!value) return "";
  try { return new URL(value).origin; } catch { return ""; }
}

export function saveProfileProvider(options) {
  const { tx, id, args, modelsPath, authPath, validateUrl, validateId, builtin, ErrorType } = options;
  const models = tx.read(modelsPath, "models.json").data;
  const auth = tx.read(authPath, "auth.json").data;
  const providers = { ...models.providers };
  const existing = Object.hasOwn(providers, id) ? providers[id] : null;
  const credential = Object.hasOwn(auth, id) ? auth[id] : null;
  const entry = { ...existing };
  const clear = args.clearApiKey === true;
  const key = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  const invalid = message => new ErrorType("bad_args", message);
  if ((args.apiKey != null && typeof args.apiKey !== "string") || key.length > 2000 || /[\u0000-\u001f\u007f]/.test(key) || (key && clear)) {
    throw invalid("Invalid API Key format");
  }
  if (key.startsWith("!")) throw invalid("Configure command-based keys directly on the computer.");
  if ((key || clear) && credential && credential.type !== "api_key") {
    throw invalid("Manage this sign-in in Pi on the computer. API key changes cannot replace it.");
  }
  const has = field => Object.hasOwn(args, field);
  for (const field of ["name", "baseUrl", "api"]) {
    if (!has(field)) continue;
    if (typeof args[field] !== "string" && args[field] !== null) throw invalid("Invalid provider configuration format");
    const value = args[field]?.trim();
    if (!value) delete entry[field];
    else if (field === "baseUrl") entry[field] = validateUrl(value, "baseUrl");
    else if (field === "api") entry[field] = validateId(value, "API protocol", 80);
    else entry[field] = validateId(value, "Provider name", 120);
  }
  if (has("authHeader")) {
    if (typeof args.authHeader === "boolean") entry.authHeader = args.authHeader;
    else if (args.authHeader === null) delete entry.authHeader;
    else throw invalid("Invalid provider configuration format");
  }
  const priorOrigin = profileOrigin(existing?.baseUrl || builtin?.baseUrl);
  const newOrigin = profileOrigin(entry.baseUrl || builtin?.baseUrl);
  if (has("baseUrl") && priorOrigin !== newOrigin) {
    const headers = Object.keys(entry.headers || {}).length || entry.models?.some(model => Object.keys(model.headers || {}).length);
    if (headers || (!(key || clear) && (entry.apiKey || credential))) {
      throw invalid("The provider address changed. Use a new provider or review its credentials and headers on the computer.");
    }
  }

  // Key-only changes to a built-in provider go to auth.json. For an existing
  // stored key, update that entry and remove a shadowed models.json copy.
  const inModels = !!(existing || entry.baseUrl || entry.api || entry.name || has("authHeader") || args.storage === "models");
  const inAuth = !!credential || !inModels;
  if (!inModels && !key && !clear) throw invalid("Please provide a Base URL or API Key");
  if (inModels) {
    if (clear || (key && inAuth)) delete entry.apiKey;
    else if (key) entry.apiKey = key;
    if (!existing || JSON.stringify(existing) !== JSON.stringify(entry)) {
      tx.write(modelsPath, { ...models, providers: { ...providers, [id]: entry } });
    }
  }
  if (inAuth && (key || clear)) {
    const updated = { ...auth };
    if (clear) delete updated[id];
    else updated[id] = { ...credential, type: "api_key", key };
    tx.write(authPath, updated);
  }
  return { ok: true, id };
}

/** Pi supports $NAME, braced variables and escaped $ / ! characters.
 * Resolution here is confined to the supplied environment. Never run a
 * configured command or quietly switch to an unrelated fallback key. */
function profileSettingValue(raw, env, ErrorType) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const text = raw.trim();
  const fail = () => new ErrorType("bad_args", "A configured key or header could not be resolved. Check the environment on the computer.");
  if (text.startsWith("!")) throw new ErrorType("bad_args", "Model discovery cannot run a command. Add models manually or use an environment variable.");
  const value = text.replace(/\$(?:([$!])|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, literal, braced, bare) => {
    if (literal) return literal;
    const name = braced ?? bare;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return match;
    const replacement = env && Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof replacement !== "string" || !replacement.trim()) throw fail();
    return replacement;
  });
  if (/[\u0000-\u001f\u007f]/.test(value)) throw fail();
  return value.trim();
}

export function profileDiscoveryAccess({ cfg, authEntry, args, builtin, baseUrl, env, ErrorType }) {
  const configured = profileOrigin(cfg.baseUrl || builtin?.baseUrl);
  const origin = profileOrigin(baseUrl);
  const moved = origin !== configured && (configured || authEntry || cfg.apiKey || cfg.headers);
  if (moved) throw new ErrorType("bad_args", "The provider address changed. Use a new provider or review its credentials and headers on the computer.");
  const override = typeof args.apiKey === "string" && args.apiKey.trim();
  let apiKey = "";
  if (override) apiKey = profileSettingValue(override, env, ErrorType);
  else if (authEntry?.type === "api_key") {
    // Credential-local environment values take precedence for this key.
    const vars = profileDictionary(authEntry.env) ? { ...env, ...authEntry.env } : env;
    apiKey = profileSettingValue(authEntry.key, vars, ErrorType);
    if (!apiKey) throw new ErrorType("bad_args", "A configured key or header could not be resolved. Check the environment on the computer.");
  } else if (authEntry?.type === "oauth") {
    if (!authEntry.access || (Number.isFinite(authEntry.expires) && authEntry.expires <= Date.now())) {
      throw new ErrorType("auth_failed", "Sign in again in Pi on the computer, then retry.");
    }
    apiKey = authEntry.access;
  } else if (cfg.apiKey) apiKey = profileSettingValue(cfg.apiKey, env, ErrorType);
  else if (builtin?.envVars && origin === profileOrigin(builtin.baseUrl)) {
    for (const name of builtin.envVars) {
      if (typeof env?.[name] === "string" && env[name].trim()) { apiKey = env[name].trim(); break; }
    }
  }
  const customHeaders = {};
  if (profileDictionary(cfg.headers)) {
    for (const [key, raw] of Object.entries(cfg.headers)) {
      if (["__proto__", "constructor", "prototype"].includes(key) || typeof raw !== "string") continue;
      const value = profileSettingValue(raw, env, ErrorType);
      if (value) customHeaders[key] = value;
    }
  }
  return { apiKey, customHeaders };
}

export async function fetchProfileList(fetcher, candidate, signal, ErrorType) {
  const configured = new URL(candidate.url);
  let endpoint = configured;
  for (let redirect = 0; redirect <= 3; redirect++) {
    const res = await fetcher(endpoint.href, { method: "GET", headers: candidate.headers, signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    try { await res.body?.cancel(); } catch { /* finished */ }
    const location = res.headers?.get?.("location");
    if (!location) break;
    endpoint = new URL(location, endpoint);
    if (endpoint.origin !== configured.origin || endpoint.username || endpoint.password) break;
  }
  throw new ErrorType("bad_args", "Model list redirected to a different address or too many times. Check the provider URL.");
}

// ================ [source: extension/src/config-io.ts] ================
/**
 * Shared by the Pi extension and the standalone attach kit. Keep this file
 * valid JavaScript. build-extension.mjs generates deploy/lib/config-io.cjs.
 * All operations are synchronous. The caller must not run any asynchronous
 * work, providers, commands or network calls while holding a profile lock.
 */

const PROFILE_FILE_LIMIT = 1024 * 1024;

function profileIoError(ErrorType, message, error = { code: "" }) {
  const code = error && typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "";
  return new ErrorType("internal", message + (code ? " (" + code + ")" : ""));
}

function profileBytes(file, label, io, ErrorType) {
  let st;
  try {
    st = io.lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  }
  if (st.isSymbolicLink()) throw profileIoError(ErrorType, label + " is a symlink; write bridge skipped writing to avoid replacing the link (convert to a regular file or edit manually)");
  if (!st.isFile()) throw profileIoError(ErrorType, label + " is not a regular file; write bridge skipped writing");
  if (st.size > PROFILE_FILE_LIMIT) throw profileIoError(ErrorType, label + " is too large (" + st.size + " bytes); write bridge skipped writing");
  let bytes;
  try {
    bytes = io.readFileSync(file);
  } catch (e) {
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  }
  if (bytes.length > PROFILE_FILE_LIMIT) throw profileIoError(ErrorType, label + " is too large (" + bytes.length + " bytes); write bridge skipped writing");
  return bytes;
}

function profileDocument(bytes, label, ErrorType) {
  if (bytes === null) return { data: {}, existed: false };
  let data;
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
    data = body.trim() ? JSON.parse(body) : {};
  } catch {
    throw profileIoError(ErrorType, "Existing " + label + " is not valid JSON; skipped writing to avoid corrupting the original file");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw profileIoError(ErrorType, "Top-level value of existing " + label + " is not an object; skipped writing to avoid corrupting the original file");
  }
  return { data, existed: true };
}

export function readProfileDocument(file, label, io, ErrorType) {
  const bytes = profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType);
  return profileDocument(bytes, label, ErrorType);
}

// Pi uses proper-lockfile's directory convention for settings.json and
// auth.json. Use the same primitive without shipping another dependency.
// Empty directories only. A replaced lock never belongs to this writer.
function ownsProfileLock(lock, io) {
  try {
    const st = io.lstatSync(lock.name);
    return st.isDirectory() && st.ino === lock.ino && st.dev === lock.dev &&
      st.birthtimeMs === lock.birthtimeMs && st.mtimeMs === lock.mtimeMs;
  } catch { return false; }
}

function acquireProfileLock(file, io, ErrorType, start) {
  const name = file + ".lock";
  const busy = () => profileIoError(ErrorType, "Pi configuration is being edited. Try saving again.");
  try {
    io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch (e) { throw profileIoError(ErrorType, "Failed to create settings directory", e); }
  const timer = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      io.mkdirSync(name, { mode: 0o700 });
      const st = io.lstatSync(name);
      if (!st.isDirectory()) throw busy();
      return { name, ino: st.ino, dev: st.dev, birthtimeMs: st.birthtimeMs, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (e?.code !== "EEXIST") throw profileIoError(ErrorType, "Could not lock the Pi configuration", e);
      // Use the longest stale period used by Pi's own auth writer. Always
      // recheck identity. Never follow a link or recursively remove content.
      if (performance.now() - start >= 300) throw busy();
      try {
        const st = io.lstatSync(name);
        if (!st.isDirectory()) throw busy();
        if (st.mtimeMs < Date.now() - 30000 && ownsProfileLock({ name, ...st }, io)) {
          io.rmdirSync(name);
          continue;
        }
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw busy();
      }
      Atomics.wait(timer, 0, 0, 4 + (process.pid % 5));
    }
  }
}

function stageProfileFile(file, bytes, io, ErrorType) {
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + ".tmp-" + process.pid + "-" + crypto.randomBytes(8).toString("hex"));
  let fd = null;
  let created = false;
  try {
    fd = io.openSync(tmp, "wx", 0o600);
    created = true;
    io.writeFileSync(fd, bytes);
    if (io.fstatSync(fd).size !== bytes.length) throw new Error("Short write");
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    io.chmodSync(tmp, 0o600);
    return tmp;
  } catch (e) {
    if (fd !== null) { try { io.closeSync(fd); } catch {} }
    if (created) { try { io.unlinkSync(tmp); } catch {} }
    throw profileIoError(ErrorType, "Failed to write settings; original file was not modified", e);
  }
}

function syncProfileDirectory(file, io) {
  let fd;
  try {
    fd = io.openSync(path.dirname(file), "r");
    io.fsyncSync(fd);
  } catch (e) {
    if (!["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(e?.code) &&
        !(process.platform === "win32" && ["EPERM", "EACCES"].includes(e?.code))) throw e;
  } finally { if (fd !== undefined) io.closeSync(fd); }
}

function publishProfileFiles(originals, updates, locks, io, ErrorType) {
  const staged = new Map();
  const published = Array(0);
  const verify = (file, expected) => {
    if (!ownsProfileLock(locks.get(file), io)) throw profileIoError(ErrorType, "Pi configuration is being edited. Try saving again.");
    const bytes = profileBytes(file, "configuration file", io, ErrorType);
    if (bytes === null ? expected !== null : !expected || !bytes.equals(expected)) {
      throw profileIoError(ErrorType, "Configuration changed during this edit. Reload it and try again.");
    }
  };
  try {
    for (const [file, bytes] of updates) staged.set(file, stageProfileFile(file, bytes, io, ErrorType));
    for (const [file, bytes] of originals) verify(file, bytes);
    for (const [file, tmp] of staged) {
      if (published.length) verify(file, originals.get(file));
      io.renameSync(tmp, file);
      staged.delete(file);
      published.push(file);
    }
    for (const file of published) verify(file, updates.get(file));
  } catch (err) {
    // Two-file provider edits can fail on the second rename. Restore only
    // bytes that are still ours. Never undo another program's later edit.
    let restored = true;
    for (const file of published.reverse()) {
      try {
        verify(file, updates.get(file));
        const prior = originals.get(file);
        if (prior === null) io.unlinkSync(file);
        else {
          const tmp = stageProfileFile(file, prior, io, ErrorType);
          staged.set(file, tmp);
          verify(file, updates.get(file));
          io.renameSync(tmp, file);
          staged.delete(file);
        }
        syncProfileDirectory(file, io);
      } catch { restored = false; }
    }
    if (!restored) throw new ErrorType("result_unknown", "Configuration may be partially saved. Check the files on the computer before retrying.");
    if (err instanceof ErrorType) throw err;
    throw profileIoError(ErrorType, "Failed to write settings; original file was not modified", err);
  } finally {
    for (const tmp of staged.values()) { try { io.unlinkSync(tmp); } catch {} }
  }
  if (published.length) {
    try { syncProfileDirectory(published[0], io); }
    catch { throw new ErrorType("result_unknown", "Configuration saved. Disk synchronization could not be confirmed."); }
  }
}

/** Lock before reading, in one order for all callers. Stage every output
 * before publishing any. Paths and raw bytes must stay inside the host. */
export function editProfileFiles(files, io, ErrorType, change) {
  const locks = new Map();
  const originals = new Map();
  const updates = new Map();
  try {
    const start = performance.now();
    for (const file of [...new Set(files)].sort()) locks.set(file, acquireProfileLock(file, io, ErrorType, start));
    const read = (file, label) => {
      if (!locks.has(file)) throw profileIoError(ErrorType, "Configuration file is not locked");
      if (!originals.has(file)) originals.set(file, profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType));
      const doc = profileDocument(originals.get(file), label, ErrorType);
      checkProfileShape(doc.data, label, ErrorType);
      return doc;
    };
    const write = (file, data) => {
      if (!originals.has(file)) read(file, "configuration file");
      const bytes = Buffer.from(JSON.stringify(data, null, 2) + "\n");
      if (bytes.length > PROFILE_FILE_LIMIT) throw profileIoError(ErrorType, "Configuration would exceed the 1 MiB file limit.");
      updates.set(file, bytes);
      return { bytes: bytes.length };
    };
    const result = change({ read, write });
    if (result && typeof result.then === "function") throw profileIoError(ErrorType, "Configuration change must be synchronous");
    if (updates.size) publishProfileFiles(originals, updates, locks, io, ErrorType);
    return result;
  } finally {
    for (const lock of [...locks.values()].reverse()) {
      if (ownsProfileLock(lock, io)) { try { io.rmdirSync(lock.name); } catch {} }
    }
  }
}

/** Share the environment rules between a running extension and attach. */
export function profileRuntimeOverrides(env) {
  const value = String(env?.PI_REMOTE_IDLE_TIMEOUT_MINUTES ?? "").trim();
  const minutes = value ? Number(value) : NaN;
  const launcher = String(env?.PI_REMOTE_LAUNCHER || "").trim().toLowerCase();
  return {
    idleTimeoutMinutes: Number.isSafeInteger(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : undefined,
    launcher: ["hidden", "terminal", "console", "tmux"].includes(launcher) ? launcher : undefined,
  };
}

export function checkRuntimePatch(flat, env, ErrorType) {
  const override = profileRuntimeOverrides(env);
  if ((override.launcher && Object.hasOwn(flat, "piRemote.launcher")) ||
      (override.idleTimeoutMinutes !== undefined && Object.hasOwn(flat, "piRemote.idleTimeoutMinutes"))) {
    throw new ErrorType("bad_args", "The computer environment controls this setting. Change the override on the computer first.");
  }
}

/** A file-defined project path is relative to that file, independent of
 * which project the user's terminal was in when it started Pi. */
export function profileDirectories(raw, platform, home, base) {
  const api = platform === "win32" ? path.win32 : path.posix;
  const directories = new Map();
  for (const part of String(raw || "").split(";")) {
    const item = part.trim();
    if (!item || /[\x00-\x1f\x7f]/.test(item)) continue;
    const relativeHome = item.startsWith("~/") || (platform === "win32" && item.startsWith("~\\"));
    const absolute = item === "~" ? home : relativeHome ? api.join(home, item.slice(2)) : api.resolve(base, item);
    // The project list crosses process boundaries as a semicolon-separated
    // value. Never turn a literal semicolon in the base into two roots.
    if (!absolute || absolute.includes(";")) continue;
    const key = platform === "win32" || platform === "darwin" ? absolute.toLowerCase() : absolute;
    if (!directories.has(key)) directories.set(key, absolute);
  }
  return [...directories.values()];
}

// ================ [source: extension/src/config-bridge.ts] ================
/* ================= Settings write bridge (settings_set) =================
 *
 * pi 1.3's extension API exposes only read-only `pi.getSettings()`; the running SettingsManager caches settings in memory,
 * without a setter or event-ctx reload. Importing SettingsManager via jiti alias only creates a separate instance.
 * So this write bridge does two things:
 *   1. Merge **allowlisted fields** into `~/.pi/agent/settings.json` (or agentDir from PI_CODING_AGENT_DIR);
 *   2. Honestly return restartRequired — the running process does not hot-reload.
 * See DOC/76-settings-write-bridge.md for details.
 *
 * Rules: write global agentDir only (never project-local `.pi/settings.json`); never return paths, full settings, or secrets;
 * reject unknown fields with bad_args; refuse to overwrite invalid JSON or non-object containers.
 * Atomic write: same-dir .tmp -> fsync -> chmod 0600 -> rename. */
export const SETTINGS_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const SETTINGS_DEFAULT_PROJECT_TRUST = ["ask", "always", "never"];

const SETTINGS_DELIVERY_MODES = ["one-at-a-time", "all"];

const SETTINGS_TOP_LEVEL_FIELDS = new Set([
  "steeringMode", "followUpMode", "hideThinkingBlock", "defaultProjectTrust",
  "enableInstallTelemetry", "enableSkillCommands", "defaultThinkingLevel", "defaultModel", "defaultProvider",
  "enabledModels", "modelThinkingLevels", "defaultTools",
  "skills", "prompts", "extensions", "packages",
]);

const PI_REMOTE_LAUNCHERS = ["hidden", "tmux", "terminal", "console"];

const SETTINGS_NESTED_FIELDS: Record<string, Set<string>> = {
  compaction: new Set(["enabled", "reserveTokens", "keepRecentTokens"]),
  images: new Set(["blockImages", "autoResize"]),
  piRemote: new Set(["idleTimeoutMinutes", "launcher"]),
};

const SETTINGS_PATCH_MAX_FIELDS = 32;


const SETTINGS_STRING_MAX = 200;

const SETTINGS_RESOURCE_STRING_MAX = 500;

const SETTINGS_NULLABLE_TOP_LEVEL_FIELDS = new Set([
  "enabledModels", "modelThinkingLevels", "defaultTools", "defaultThinkingLevel",
  "skills", "prompts", "extensions", "packages",
]);

const PACKAGE_FILTER_KEYS = ["extensions", "skills", "prompts", "themes"] as const;

const SETTINGS_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MCP_VALID_EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);

const MCP_VALID_TRANSPORTS = new Set(["stdio", "http", "sse"]);

function settingsIsObject(v: any): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Resolve agentDir: PI_CODING_AGENT_DIR takes precedence, otherwise ~/.pi/agent. Never return absolute paths remotely. */
export function settingsAgentDir(env: any = process.env, home: string = os.homedir()): string {
  const raw = String((env && env.PI_CODING_AGENT_DIR) || "").trim();
  let dir: string;
  try {
    if (!raw) dir = path.join(home, ".pi", "agent");
    else if (raw === "~") dir = home;
    else if (/^~[\\/]/.test(raw)) dir = path.join(home, raw.slice(2));
    else if (/^file:\/\//i.test(raw)) dir = fileURLToPath(raw);
    else dir = path.resolve(raw);
  } catch {
    // Do not echo the path/URL from env back to the caller
    throw new RemoteError("internal", "Unable to resolve settings directory (check PI_CODING_AGENT_DIR)");
  }
  return dir;
}

/** Global settings file path (matches pi's getAgentDir()). Injectable home for tests; never reads project-local settings. */
export function settingsFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "settings.json");
}

export function modelsFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "models.json");
}

export function authFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "auth.json");
}

export function mcpFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "mcp.json");
}

function settingsBadArg(field: string, detail: string): never {
  throw new RemoteError("bad_args", "Setting " + field + " " + detail);
}

function validateStringList(field: string, value: any, limit: number, maxLen: number): string[] {
  if (!Array.isArray(value)) settingsBadArg(field, "must be a string array or null");
  if (value.length > limit) settingsBadArg(field, "too many entries (limit: " + limit + ")");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") settingsBadArg(field, "array items must be strings");
    const text = item.trim();
    if (!text) settingsBadArg(field, "array items cannot be empty");
    if (text.length > maxLen) settingsBadArg(field, "array item is too long (limit: " + maxLen + " chars)");
    if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "array items cannot contain control characters");
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/** Type/range validation for a single allowlisted field, matching pi's settings schema. */
function validateSettingValue(field: string, value: any): any {
  switch (field) {
    case "steeringMode":
    case "followUpMode":
      if (typeof value !== "string" || SETTINGS_DELIVERY_MODES.indexOf(value) < 0) {
        settingsBadArg(field, "must be one-at-a-time or all");
      }
      return value;
    case "compaction.enabled":
    case "hideThinkingBlock":
    case "enableInstallTelemetry":
    case "enableSkillCommands":
    case "images.blockImages":
    case "images.autoResize":
      if (typeof value !== "boolean") settingsBadArg(field, "must be a boolean");
      return value;
    case "compaction.reserveTokens":
    case "compaction.keepRecentTokens":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        settingsBadArg(field, "must be a non-negative safe integer");
      }
      return value;
    case "piRemote.idleTimeoutMinutes":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1440) {
        settingsBadArg(field, "must be a safe integer between 0 and 1440");
      }
      return value;
    case "piRemote.launcher":
      if (typeof value !== "string" || PI_REMOTE_LAUNCHERS.indexOf(value) < 0) {
        settingsBadArg(field, "must be one of: " + PI_REMOTE_LAUNCHERS.join(", "));
      }
      return value;
    case "defaultProjectTrust":
      if (typeof value !== "string" || SETTINGS_DEFAULT_PROJECT_TRUST.indexOf(value) < 0) {
        settingsBadArg(field, "must be ask, always, or never");
      }
      return value;
    case "defaultThinkingLevel":
      if (value === null) return null;
      if (typeof value !== "string" || SETTINGS_THINKING_LEVELS.indexOf(value) < 0) {
        settingsBadArg(field, "is not a valid pi level (" + SETTINGS_THINKING_LEVELS.join("/") + ")");
      }
      return value;
    case "defaultModel":
    case "defaultProvider": {
      if (typeof value !== "string") settingsBadArg(field, "must be a string");
      const text = value.trim();
      if (!text) settingsBadArg(field, "cannot be empty");
      if (text.length > SETTINGS_STRING_MAX) settingsBadArg(field, "is too long (limit: " + SETTINGS_STRING_MAX + " chars)");
      if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "cannot contain control characters");
      return text;
    }
    case "enabledModels":
    case "defaultTools": {
      if (value === null) return null;
      return validateStringList(field, value, field === "enabledModels" ? 200 : 100, SETTINGS_STRING_MAX);
    }
    case "skills":
    case "prompts":
    case "extensions": {
      if (value === null) return null;
      return validateStringList(field, value, 200, SETTINGS_RESOURCE_STRING_MAX);
    }
    case "packages": {
      if (value === null) return null;
      if (!Array.isArray(value)) settingsBadArg(field, "must be an array or null");
      if (value.length > 200) settingsBadArg(field, "too many entries (limit: 200)");
      const seenSources = new Set<string>();
      const out: any[] = [];
      for (const item of value) {
        if (typeof item === "string") {
          const text = item.trim();
          if (!text) settingsBadArg(field, "package source cannot be empty");
          if (text.length > SETTINGS_RESOURCE_STRING_MAX) settingsBadArg(field, "package source is too long (limit: " + SETTINGS_RESOURCE_STRING_MAX + " chars)");
          if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "package source cannot contain control characters");
          if (!seenSources.has(text)) {
            seenSources.add(text);
            out.push(text);
          }
          continue;
        }
        if (!settingsIsObject(item)) settingsBadArg(field, "array items must be strings or objects");
        for (const k of Object.keys(item)) {
          if (SETTINGS_FORBIDDEN_KEYS.has(k)) settingsBadArg(field, "contains a forbidden key");
        }
        if (typeof item.source !== "string") settingsBadArg(field, "object items must include a string source");
        const src = item.source.trim();
        if (!src) settingsBadArg(field, "package source cannot be empty");
        if (src.length > SETTINGS_RESOURCE_STRING_MAX) settingsBadArg(field, "package source is too long (limit: " + SETTINGS_RESOURCE_STRING_MAX + " chars)");
        if (/[\u0000-\u001f\u007f]/.test(src)) settingsBadArg(field, "package source cannot contain control characters");
        const normalizedObj: Record<string, any> = { source: src };
        for (const fk of PACKAGE_FILTER_KEYS) {
          if (item[fk] !== undefined) {
            normalizedObj[fk] = validateStringList(`packages.${fk}`, item[fk], 200, SETTINGS_RESOURCE_STRING_MAX);
          }
        }
        if (!seenSources.has(src)) {
          seenSources.add(src);
          out.push(normalizedObj);
        }
      }
      return out;
    }
    case "modelThinkingLevels": {
      if (value === null) return null;
      if (!settingsIsObject(value)) settingsBadArg(field, "must be an object or null");
      const keys = Object.keys(value);
      if (keys.length > 200) settingsBadArg(field, "too many entries (limit: 200)");
      const out: Record<string, string> = {};
      for (const rawKey of keys) {
        if (SETTINGS_FORBIDDEN_KEYS.has(rawKey)) settingsBadArg(field, "contains a forbidden key");
        const k = String(rawKey).trim();
        if (!k || k.length > SETTINGS_STRING_MAX || /[\u0000-\u001f\u007f]/.test(k)) {
          settingsBadArg(field, "invalid model key");
        }
        const lvl = value[rawKey];
        if (lvl === null || lvl === undefined) continue;
        if (typeof lvl !== "string" || SETTINGS_THINKING_LEVELS.indexOf(lvl) < 0) {
          settingsBadArg(field, "invalid thinking level (" + SETTINGS_THINKING_LEVELS.join("/") + ")");
        }
        out[k] = lvl;
      }
      return out;
    }
    default:
      return settingsBadArg(field, "is not in the write bridge allowlist");
  }
}

/** Validate patch and flatten to dotted keys. Accepts nested (compaction/images) and dotted forms;
 *  rejects unknown/duplicate keys, empty patches, and unpaired defaultModel/defaultProvider with bad_args. */
export function validateSettingsPatch(patch: any): Record<string, any> {
  if (!settingsIsObject(patch)) throw new RemoteError("bad_args", "settings_set requires a settings object");
  const keys = Object.keys(patch);
  if (!keys.length) throw new RemoteError("bad_args", "settings_set requires at least one setting");
  if (keys.length > SETTINGS_PATCH_MAX_FIELDS) {
    throw new RemoteError("bad_args", "settings_set accepts up to " + SETTINGS_PATCH_MAX_FIELDS + " settings at a time");
  }
  const out: Record<string, any> = Object.create(null);
  const add = (field: string, value: any) => {
    if (Object.prototype.hasOwnProperty.call(out, field)) settingsBadArg(field, "is duplicated");
    out[field] = validateSettingValue(field, value);
  };
  for (const key of keys) {
    if (SETTINGS_FORBIDDEN_KEYS.has(key)) settingsBadArg(key, "is not an allowed setting name");
    if (Object.prototype.hasOwnProperty.call(SETTINGS_NESTED_FIELDS, key)) {
      const nested = patch[key];
      if (!settingsIsObject(nested)) settingsBadArg(key, "must be an object");
      const subKeys = Object.keys(nested);
      if (!subKeys.length) settingsBadArg(key, "cannot be an empty object");
      for (const sub of subKeys) {
        if (SETTINGS_FORBIDDEN_KEYS.has(sub) || !SETTINGS_NESTED_FIELDS[key].has(sub)) {
          settingsBadArg(key + "." + sub, "is not in the write bridge allowlist");
        }
        add(key + "." + sub, nested[sub]);
      }
      continue;
    }
    if (key.indexOf(".") >= 0) {
      const parts = key.split(".");
      if (parts.length !== 2 || !Object.prototype.hasOwnProperty.call(SETTINGS_NESTED_FIELDS, parts[0]) ||
          !SETTINGS_NESTED_FIELDS[parts[0]].has(parts[1])) {
        settingsBadArg(key, "is not in the write bridge allowlist");
      }
      add(key, patch[key]);
      continue;
    }
    if (!SETTINGS_TOP_LEVEL_FIELDS.has(key)) settingsBadArg(key, "is not in the write bridge allowlist");
    add(key, patch[key]);
  }
  const hasModel = Object.prototype.hasOwnProperty.call(out, "defaultModel");
  const hasProvider = Object.prototype.hasOwnProperty.call(out, "defaultProvider");
  if (hasModel !== hasProvider) {
    throw new RemoteError("bad_args", "defaultModel and defaultProvider must be provided together (changing only one leaves a mismatched default model)");
  }
  return out;
}

/** Extract patch from command args: prefer args.settings, accept args.patch or flat args; reject passing both wrappers. */
export function settingsPatchFromArgs(args: any): any {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "settings_set requires a settings object");
  const hasSettings = Object.prototype.hasOwnProperty.call(args, "settings");
  const hasPatch = Object.prototype.hasOwnProperty.call(args, "patch");
  if (hasSettings && hasPatch) throw new RemoteError("bad_args", "settings_set cannot include both settings and patch");
  if (hasSettings) {
    if (!settingsIsObject(args.settings)) throw new RemoteError("bad_args", "settings_set settings must be an object");
    return args.settings;
  }
  if (hasPatch) {
    if (!settingsIsObject(args.patch)) throw new RemoteError("bad_args", "settings_set patch must be an object");
    return args.patch;
  }
  return args;
}

export function safeReadJsonObjectFile(filePath: string, fileLabel: string = "settings.json", fsImpl: any = fs): { data: any; existed: boolean } {
  return readProfileDocument(filePath, fileLabel, fsImpl, RemoteError);
}

/** Read existing global settings (missing or empty -> {}). Rejects invalid JSON, non-objects, symlinks, and special files. */
export function settingsReadFile(filePath: string, fsImpl: any = fs): { settings: any; existed: boolean } {
  const res = safeReadJsonObjectFile(filePath, "settings.json", fsImpl);
  return { settings: res.data, existed: res.existed };
}

/** Merge flattened patch into existing settings, preserving unrelated keys and unknown nested keys (e.g. modelOverrides). */
export function settingsApplyPatch(base: any, patch: Record<string, any>): any {
  const next: any = { ...(settingsIsObject(base) ? base : {}) };
  for (const field of Object.keys(patch)) {
    const value = patch[field];
    const dot = field.indexOf(".");
    if (dot < 0) {
      if (value === null && SETTINGS_NULLABLE_TOP_LEVEL_FIELDS.has(field)) {
        delete next[field];
      } else {
        next[field] = value;
      }
      continue;
    }
    const parent = field.slice(0, dot);
    const child = field.slice(dot + 1);
    const current = next[parent];
    if (current === undefined) next[parent] = { [child]: value };
    else if (settingsIsObject(current)) next[parent] = { ...current, [child]: value };
    else throw new RemoteError("internal", "Existing settings.json field " + parent + " is not an object; skipped writing to avoid corrupting the original file");
  }
  return next;
}

/** Standalone replace. Read-modify-write commands use one lock around the whole edit. */
export function settingsAtomicWrite(filePath: string, settings: any, fsImpl: any = fs): { bytes: number } {
  return editProfileFiles([filePath], fsImpl, RemoteError, tx => tx.write(filePath, settings));
}

/** Read -> validate -> merge -> atomic write. Returns flattened applied map without paths or full settings. */
export function settingsWritePatch(filePath: string, rawPatch: any, options: { fs?: any } = {}): { applied: Record<string, any>; existed: boolean; bytes: number } {
  const fsImpl = options.fs || fs;
  const patch = validateSettingsPatch(rawPatch);
  checkRuntimePatch(patch, process.env, RemoteError);
  return editProfileFiles([filePath], fsImpl, RemoteError, tx => {
    const current = tx.read(filePath, "settings.json");
    const next = settingsApplyPatch(current.data, patch);
    const info = tx.write(filePath, next);
    const applied: Record<string, any> = {};
    for (const key of Object.keys(patch)) applied[key] = patch[key];
    return { applied, existed: current.existed, bytes: info.bytes };
  });
}

/* ================= Model/Provider and MCP config read/write (models.json / auth.json / mcp.json) ================= */
function safeConfigId(raw: any, label: string, maxLen: number = 120): string {
  if (typeof raw !== "string") throw new RemoteError("bad_args", label + " must be a string");
  const text = raw.trim();
  if (!text) throw new RemoteError("bad_args", label + " cannot be empty");
  if (text.length > maxLen) throw new RemoteError("bad_args", label + " is too long (limit: " + maxLen + " chars)");
  if (/[\u0000-\u001f\u007f]/.test(text) || SETTINGS_FORBIDDEN_KEYS.has(text)) {
    throw new RemoteError("bad_args", label + " contains invalid characters");
  }
  return text;
}

function safeHttpUrl(raw: any, label: string): string {
  if (typeof raw !== "string") throw new RemoteError("bad_args", label + " must be a string");
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new RemoteError("bad_args", label + " has an invalid format");
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new RemoteError("bad_args", label + " is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RemoteError("bad_args", label + " only supports http/https");
  }
  return text;
}

function redactSafeUrl(raw: any): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u.origin + (u.pathname && u.pathname !== "/" ? u.pathname : "");
  } catch {
    return undefined;
  }
}

function maskApiKeyInfo(raw: any, sourceIfSet: "models.json" | "auth.json"): { hasApiKey: boolean; apiKeyHint?: string; apiKeySource: "models.json" | "auth.json" | "env" | "none" } {
  if (typeof raw !== "string" || !raw.trim()) return { hasApiKey: false, apiKeySource: "none" };
  const text = raw.trim();
  if (text.startsWith("$") && text.length <= 80 && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    return { hasApiKey: true, apiKeyHint: text, apiKeySource: "env" };
  }
  if (text.startsWith("!")) {
    return { hasApiKey: true, apiKeyHint: "Resolved via command", apiKeySource: sourceIfSet };
  }
  const tail = text.length >= 8 ? text.slice(-4) : "";
  return {
    hasApiKey: true,
    apiKeyHint: tail ? "Configured (****" + tail + ")" : "Configured",
    apiKeySource: sourceIfSet,
  };
}

function redactModelConfigEntry(m: any): any {
  const out: any = { id: String(m.id || "") };
  if (typeof m.name === "string" && m.name) out.name = m.name;
  if (typeof m.api === "string" && m.api) out.api = m.api;
  if (typeof m.baseUrl === "string" && m.baseUrl && !/[?#@]/.test(m.baseUrl)) out.baseUrl = m.baseUrl;
  if (typeof m.reasoning === "boolean") out.reasoning = m.reasoning;
  if (Array.isArray(m.input)) out.input = m.input.filter((x: any) => typeof x === "string");
  if (typeof m.contextWindow === "number") out.contextWindow = m.contextWindow;
  if (typeof m.maxTokens === "number") out.maxTokens = m.maxTokens;
  if (settingsIsObject(m.headers)) out.headerKeys = Object.keys(m.headers);
  return out;
}

/** Safely read redacted projections of models.json and auth.json; never returns plaintext keys or header values. */
export function modelsReadConfig(env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { providers: any[] } {
  const modelsData = safeReadJsonObjectFile(modelsFilePath(env, home), "models.json", fsImpl).data;
  const authData = safeReadJsonObjectFile(authFilePath(env, home), "auth.json", fsImpl).data;
  const rawProviders = settingsIsObject(modelsData.providers) ? modelsData.providers : {};
  const ids = new Set<string>([...Object.keys(rawProviders), ...Object.keys(authData)]);
  const providers: any[] = [];
  for (const id of [...ids].sort()) {
    if (SETTINGS_FORBIDDEN_KEYS.has(id)) continue;
    const cfg = settingsIsObject(rawProviders[id]) ? rawProviders[id] : {};
    const authEntry = settingsIsObject(authData[id]) ? authData[id] : null;
    const keyInfo = profileKeyInfo(cfg, authEntry, maskApiKeyInfo);
    const row: any = {
      id,
      inModelsJson: Object.prototype.hasOwnProperty.call(rawProviders, id),
      inAuthJson: !!authEntry,
      hasApiKey: keyInfo.hasApiKey,
      apiKeySource: keyInfo.apiKeySource,
      ...(keyInfo.apiKeyHint ? { apiKeyHint: keyInfo.apiKeyHint } : {}),
      models: Array.isArray(cfg.models) ? cfg.models.filter((m: any) => settingsIsObject(m) && typeof m.id === "string").map(redactModelConfigEntry) : [],
    };
    if (typeof cfg.name === "string" && cfg.name) row.name = cfg.name;
    if (typeof cfg.baseUrl === "string" && cfg.baseUrl && !/[?#@]/.test(cfg.baseUrl)) row.baseUrl = cfg.baseUrl;
    if (typeof cfg.api === "string" && cfg.api) row.api = cfg.api;
    if (typeof cfg.authHeader === "boolean") row.authHeader = cfg.authHeader;
    if (settingsIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    providers.push(row);
  }
  return { providers };
}

export function upsertModelProviderConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; id: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_model_provider requires an object argument");
  const id = safeConfigId(args.id, "Provider ID", 120);
  const modelsPath = modelsFilePath(env, home);
  const authPath = authFilePath(env, home);
  return editProfileFiles([modelsPath, authPath], fsImpl, RemoteError, tx => saveProfileProvider({
    tx, id, args, modelsPath, authPath, validateUrl: safeHttpUrl, validateId: safeConfigId,
    builtin: BUILTIN_PROVIDER_DEFAULTS[id.toLowerCase()], ErrorType: RemoteError,
  }));
}

export function deleteModelProviderConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; id: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_model_provider requires an object argument");
  const id = safeConfigId(args.id, "Provider ID", 120);
  const modelsPath = modelsFilePath(env, home);
  const authPath = authFilePath(env, home);
  return editProfileFiles([modelsPath, authPath], fsImpl, RemoteError, tx => {
    const modelsRead = tx.read(modelsPath, "models.json");
    const authRead = tx.read(authPath, "auth.json");
    let deleted = false;
    if (settingsIsObject(modelsRead.data.providers) && Object.prototype.hasOwnProperty.call(modelsRead.data.providers, id)) {
      const nextProviders = { ...modelsRead.data.providers };
      delete nextProviders[id];
      tx.write(modelsPath, { ...modelsRead.data, providers: nextProviders });
      deleted = true;
    }
    if (Object.prototype.hasOwnProperty.call(authRead.data, id)) {
      const nextAuth = { ...authRead.data };
      delete nextAuth[id];
      tx.write(authPath, nextAuth);
      deleted = true;
    }
    return { ok: true, id, deleted };
  });
}

function validateModelDefinitionInput(raw: any): any {
  if (!settingsIsObject(raw)) throw new RemoteError("bad_args", "model must be an object");
  const id = safeConfigId(raw.id, "Model ID", 160);
  const out: any = { id };
  if (typeof raw.name === "string" && raw.name.trim()) out.name = safeConfigId(raw.name, "Model name", 160);
  if (typeof raw.api === "string" && raw.api.trim()) out.api = safeConfigId(raw.api, "Model API", 80);
  if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) out.baseUrl = safeHttpUrl(raw.baseUrl, "Model baseUrl");
  if (typeof raw.reasoning === "boolean") out.reasoning = raw.reasoning;
  if (raw.contextWindow !== undefined && raw.contextWindow !== null) {
    const cw = Number(raw.contextWindow);
    if (!Number.isSafeInteger(cw) || cw <= 0 || cw > 10_000_000) throw new RemoteError("bad_args", "contextWindow must be a positive integer");
    out.contextWindow = cw;
  }
  if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
    const mt = Number(raw.maxTokens);
    if (!Number.isSafeInteger(mt) || mt <= 0 || mt > 2_000_000) throw new RemoteError("bad_args", "maxTokens must be a positive integer");
    out.maxTokens = mt;
  }
  if (Array.isArray(raw.input)) {
    const modalities = raw.input.filter((x: any) => x === "text" || x === "image");
    if (modalities.length) out.input = [...new Set(modalities)];
  }
  return out;
}

export function upsertProviderModelConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; modelId: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_provider_model requires an object argument");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const model = validateModelDefinitionInput(args.model);
  const originalId = typeof args.originalId === "string" && args.originalId.trim() ? safeConfigId(args.originalId, "Original model ID", 160) : model.id;

  const modelsPath = modelsFilePath(env, home);
  return editProfileFiles([modelsPath], fsImpl, RemoteError, tx => {
    const modelsRead = tx.read(modelsPath, "models.json");
    const modelsData: any = { ...modelsRead.data };
    const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
    const existingProvider = settingsIsObject(providers[provider]) ? { ...providers[provider] } : {};
    const list: any[] = Array.isArray(existingProvider.models) ? existingProvider.models.map((m: any) => ({ ...m })) : [];

    const idx = list.findIndex((m: any) => m && m.id === originalId);
    if (originalId !== model.id) {
      checkProfileRename(idx >= 0, list.some((m: any) => m.id === model.id), RemoteError);
    }
    if (idx >= 0) {
      const rawM = settingsIsObject(args.model) ? args.model : {};
      const merged: any = { ...list[idx], ...model };
      if (Object.prototype.hasOwnProperty.call(rawM, "name") && !model.name) delete merged.name;
      if (Object.prototype.hasOwnProperty.call(rawM, "api") && !model.api) delete merged.api;
      if (Object.prototype.hasOwnProperty.call(rawM, "baseUrl") && !model.baseUrl) delete merged.baseUrl;
      if (Object.prototype.hasOwnProperty.call(rawM, "input") && !model.input) delete merged.input;
      if (Object.prototype.hasOwnProperty.call(rawM, "contextWindow") && (rawM.contextWindow === null || rawM.contextWindow === "")) {
        delete merged.contextWindow;
      }
      if (Object.prototype.hasOwnProperty.call(rawM, "maxTokens") && (rawM.maxTokens === null || rawM.maxTokens === "")) {
        delete merged.maxTokens;
      }
      list[idx] = merged;
    } else {
      list.push(model);
    }
    existingProvider.models = list;
    providers[provider] = existingProvider;
    modelsData.providers = providers;
    tx.write(modelsPath, modelsData);
    return { ok: true, provider, modelId: model.id };
  });
}

export function upsertProviderModelsConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; added: number; existing: number; total: number } {
  if (!settingsIsObject(args) || !Array.isArray(args.models) || args.models.length === 0) {
    throw new RemoteError("bad_args", "upsert_provider_models requires provider and a non-empty models array");
  }
  if (args.models.length > 200) throw new RemoteError("bad_args", "You can batch-import up to 200 models at a time");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const incoming: any[] = [];
  const seenIds = new Set<string>();
  for (const rawM of args.models) {
    const validated = validateModelDefinitionInput(rawM);
    if (seenIds.has(validated.id)) continue;
    seenIds.add(validated.id);
    incoming.push(validated);
  }
  const modelsPath = modelsFilePath(env, home);
  return editProfileFiles([modelsPath], fsImpl, RemoteError, tx => {
    const modelsRead = tx.read(modelsPath, "models.json");
    const modelsData: any = { ...modelsRead.data };
    const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
    const existingProvider = settingsIsObject(providers[provider]) ? { ...providers[provider] } : {};
    const list: any[] = Array.isArray(existingProvider.models) ? existingProvider.models.map((m: any) => ({ ...m })) : [];
    const indexById = new Map<string, number>();
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] && typeof list[i].id === "string") indexById.set(list[i].id, i);
    }
    let added = 0;
    let existing = 0;
    for (const model of incoming) {
      const idx = indexById.get(model.id);
      if (idx !== undefined) {
        existing += 1;
        const cur: any = { ...list[idx] };
        if (!cur.name && model.name) cur.name = model.name;
        if (cur.contextWindow === undefined && model.contextWindow !== undefined) cur.contextWindow = model.contextWindow;
        if (cur.maxTokens === undefined && model.maxTokens !== undefined) cur.maxTokens = model.maxTokens;
        if (cur.reasoning === undefined && model.reasoning !== undefined) cur.reasoning = model.reasoning;
        if (!cur.input && model.input) cur.input = model.input;
        list[idx] = cur;
      } else {
        indexById.set(model.id, list.length);
        list.push(model);
        added += 1;
      }
    }
    existingProvider.models = list;
    providers[provider] = existingProvider;
    modelsData.providers = providers;
    tx.write(modelsPath, modelsData);
    return { ok: true, provider, added, existing, total: list.length };
  });
}

export const BUILTIN_PROVIDER_DEFAULTS: Record<string, { baseUrl: string; api: string; envVars: string[] }> = {
  openai: { baseUrl: "https://api.openai.com/v1", api: "openai-completions", envVars: ["OPENAI_API_KEY"] },
  anthropic: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages", envVars: ["ANTHROPIC_API_KEY"] },
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google-generative-ai", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", api: "openai-completions", envVars: ["DEEPSEEK_API_KEY"] },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions", envVars: ["OPENROUTER_API_KEY"] },
  groq: { baseUrl: "https://api.groq.com/openai/v1", api: "openai-completions", envVars: ["GROQ_API_KEY"] },
  xai: { baseUrl: "https://api.x.ai/v1", api: "openai-completions", envVars: ["XAI_API_KEY"] },
  mistral: { baseUrl: "https://api.mistral.ai/v1", api: "openai-completions", envVars: ["MISTRAL_API_KEY"] },
  together: { baseUrl: "https://api.together.xyz/v1", api: "openai-completions", envVars: ["TOGETHER_API_KEY"] },
  fireworks: { baseUrl: "https://api.fireworks.ai/inference/v1", api: "openai-completions", envVars: ["FIREWORKS_API_KEY"] },
  siliconflow: { baseUrl: "https://api.siliconflow.cn/v1", api: "openai-completions", envVars: ["SILICONFLOW_API_KEY"] },
  moonshot: { baseUrl: "https://api.moonshot.cn/v1", api: "openai-completions", envVars: ["MOONSHOT_API_KEY"] },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", envVars: [] },
};

const EXT_FETCH_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const EXT_FETCH_MODELS_MAX_ITEMS = 500;
const EXT_FETCH_MODELS_TIMEOUT_MS = 12000;

function positiveSafeInt(value: any, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) return undefined;
  return value;
}

function parseFetchedProviderModels(payload: any, protocol: string): { models: any[]; totalFound: number; truncated: boolean } | null {
  let rawItems: any[] = [];
  if (Array.isArray(payload)) rawItems = payload;
  else if (settingsIsObject(payload)) {
    if (Array.isArray(payload.data)) rawItems = payload.data;
    else if (Array.isArray(payload.models)) rawItems = payload.models;
    else return null;
  } else {
    return null;
  }
  const seen = new Set<string>();
  const out: any[] = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      const id = item.trim().replace(/^models\//, "");
      if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/.test(id) || SETTINGS_FORBIDDEN_KEYS.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      continue;
    }
    if (!settingsIsObject(item)) continue;
    let rawId = typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.model === "string" && item.model.trim()
          ? item.model.trim()
          : "";
    if (!rawId) continue;
    if (protocol === "google-generative-ai" || rawId.startsWith("models/")) {
      rawId = rawId.replace(/^models\//, "");
    }
    if (!rawId || rawId.length > 160 || /[\u0000-\u001f\u007f]/.test(rawId) || SETTINGS_FORBIDDEN_KEYS.has(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const entry: any = { id: rawId };
    const displayRaw = typeof item.display_name === "string" ? item.display_name
      : typeof item.displayName === "string" ? item.displayName
        : typeof item.name === "string" && item.name.trim() !== rawId && !item.name.startsWith("models/") ? item.name : "";
    const display = displayRaw.trim();
    if (display && display !== rawId && display.length <= 160 && !/[\u0000-\u001f\u007f]/.test(display)) {
      entry.name = display;
    }
    const cw = positiveSafeInt(
      item.context_window ?? item.context_length ?? item.contextWindow ?? item.inputTokenLimit ?? (settingsIsObject(item.top_provider) ? item.top_provider.context_length : undefined),
      10_000_000,
    );
    if (cw !== undefined) entry.contextWindow = cw;
    const mt = positiveSafeInt(
      item.max_output_tokens ?? item.max_tokens ?? item.maxTokens ?? item.outputTokenLimit ?? (settingsIsObject(item.top_provider) ? item.top_provider.max_completion_tokens : undefined),
      2_000_000,
    );
    if (mt !== undefined) entry.maxTokens = mt;
    if (typeof item.reasoning === "boolean") entry.reasoning = item.reasoning;
    else if (typeof item.thinking === "boolean") entry.reasoning = item.thinking;
    else if (settingsIsObject(item.capabilities) && typeof item.capabilities.reasoning === "boolean") entry.reasoning = item.capabilities.reasoning;
    const rawMods = Array.isArray(item.input) ? item.input
      : settingsIsObject(item.architecture) && Array.isArray(item.architecture.input_modalities) ? item.architecture.input_modalities
        : settingsIsObject(item.capabilities) && item.capabilities.vision === true ? ["text", "image"] : null;
    if (rawMods) {
      const mods = [...new Set(rawMods.filter((x: any) => x === "text" || x === "image"))];
      if (mods.length) entry.input = mods;
    }
    out.push(entry);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  const totalFound = out.length;
  const truncated = totalFound > EXT_FETCH_MODELS_MAX_ITEMS;
  return { models: truncated ? out.slice(0, EXT_FETCH_MODELS_MAX_ITEMS) : out, totalFound, truncated };
}

async function readResponseTextCapped(res: any, maxBytes: number): Promise<string> {
  if (res && res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new RemoteError("internal", "Upstream model list response is too large (exceeds 4 MB)");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RemoteError("internal", "Upstream model list response is too large (exceeds 4 MB)");
  }
  return text;
}

export async function fetchProviderModelsConfig(
  args: any,
  env: any = process.env,
  home: string = os.homedir(),
  fsImpl: any = fs,
  opts: { fetch?: any; timeoutMs?: number } = {},
): Promise<{ ok: true; provider: string; endpoint: string; protocol: string; models: any[]; totalFound: number; truncated: boolean; existingIds: string[] }> {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "fetch_provider_models requires an object argument");
  const provider = safeConfigId(args.provider ?? args.id, "Provider ID", 120);
  const fetchImpl = opts.fetch || (globalThis as any).fetch;
  if (typeof fetchImpl !== "function") {
    throw new RemoteError("internal", "The current Node runtime does not support fetch");
  }
  const modelsData = safeReadJsonObjectFile(modelsFilePath(env, home), "models.json", fsImpl).data;
  const authData = safeReadJsonObjectFile(authFilePath(env, home), "auth.json", fsImpl).data;
  const providersMap = settingsIsObject(modelsData.providers) ? modelsData.providers : {};
  const cfg = settingsIsObject(providersMap[provider]) ? providersMap[provider] : {};
  const authEntry = settingsIsObject(authData[provider]) ? authData[provider] : null;
  const builtin = BUILTIN_PROVIDER_DEFAULTS[provider.toLowerCase()] || null;

  const baseUrlRaw = typeof args.baseUrl === "string" && args.baseUrl.trim()
    ? args.baseUrl.trim()
    : typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : builtin ? builtin.baseUrl : "";
  if (!baseUrlRaw) {
    throw new RemoteError("bad_args", "This provider has no Base URL configured. Configure the Base URL before fetching models.");
  }
  const baseUrl = safeHttpUrl(baseUrlRaw, "baseUrl").replace(/\/+$/, "");

  const apiRaw = typeof args.api === "string" && args.api.trim()
    ? args.api.trim()
    : typeof cfg.api === "string" && cfg.api.trim()
      ? cfg.api.trim()
      : builtin ? builtin.api : "";
  const protocol = apiRaw === "google-generative-ai" || (!apiRaw && /generativelanguage\.googleapis\.com/i.test(baseUrl))
    ? "google-generative-ai"
    : apiRaw === "anthropic-messages"
      ? "anthropic-messages"
      : "openai-compatible";

  const { apiKey, customHeaders } = profileDiscoveryAccess({
    cfg, authEntry, args, builtin, baseUrl, env, ErrorType: RemoteError,
  });

  const useAuthHeader = typeof args.authHeader === "boolean"
    ? args.authHeader
    : typeof cfg.authHeader === "boolean"
      ? cfg.authHeader
      : true;

  const candidates: Array<{ url: string; headers: Record<string, string>; protocol: string; retryOnAuthError?: boolean }> = [];
  if (protocol === "google-generative-ai") {
    const h: Record<string, string> = { Accept: "application/json", ...customHeaders };
    if (apiKey && !h["x-goog-api-key"]) h["x-goog-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1(beta)?(\/|$)/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1beta/models`, headers: h, protocol });
    }
  } else if (protocol === "anthropic-messages") {
    const hKey: Record<string, string> = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders };
    if (apiKey && !hKey["x-api-key"]) hKey["x-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl)
      ? baseUrl
      : /\/v1$/i.test(baseUrl)
        ? `${baseUrl}/models`
        : `${baseUrl}/v1/models`;
    candidates.push({ url: primary, headers: hKey, protocol });
    if (apiKey && useAuthHeader) {
      const hBearer: Record<string, string> = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders, Authorization: `Bearer ${apiKey}` };
      candidates.push({ url: primary, headers: hBearer, protocol, retryOnAuthError: true });
    }
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/models`, headers: hKey, protocol });
    }
  } else {
    const h: Record<string, string> = { Accept: "application/json", ...customHeaders };
    if (apiKey && useAuthHeader && !h.Authorization && !h.authorization) {
      h.Authorization = `Bearer ${apiKey}`;
    }
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1/models`, headers: h, protocol });
    }
    try {
      const u = new URL(baseUrl);
      if (provider.toLowerCase() === "ollama" || u.port === "11434" || /^(127\.0\.0\.1|localhost|::1)$/i.test(u.hostname)) {
        candidates.push({ url: `${u.origin}/api/tags`, headers: { Accept: "application/json", ...customHeaders }, protocol: "ollama" });
      }
    } catch {}
  }

  let lastStatus = 0;
  let lastErrorMsg = "";
  let gotNonJson = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand.retryOnAuthError && lastStatus !== 401 && lastStatus !== 403) continue;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || EXT_FETCH_MODELS_TIMEOUT_MS);
    let res: any;
    try {
      res = await fetchProfileList(fetchImpl, cand, ac.signal, RemoteError);
    } catch (e: any) {
      clearTimeout(timer);
      if (e instanceof RemoteError) throw e;
      const isAbort = e && (e.name === "AbortError" || e.code === "ABORT_ERR");
      lastErrorMsg = isAbort
        ? "Request for provider model list timed out. Check host network connectivity or the Base URL."
        : "Unable to connect to the provider endpoint. Check host network connectivity and the Base URL.";
      continue;
    }
    try {
      lastStatus = Number(res.status) || 0;
      if (lastStatus === 404 || lastStatus === 405) {
        lastErrorMsg = `This provider endpoint does not expose a model list endpoint (HTTP ${lastStatus}). Use "Add model" to enter models manually.`;
        continue;
      }
      if (lastStatus === 401 || lastStatus === 403) {
        lastErrorMsg = `Provider authentication failed (HTTP ${lastStatus}). Check your API Key or authentication method.`;
        continue;
      }
      if (!res.ok) {
        lastErrorMsg = `Provider returned an error (HTTP ${lastStatus}); unable to fetch model list`;
        break;
      }
      const text = await readResponseTextCapped(res, EXT_FETCH_MODELS_MAX_BYTES);
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        gotNonJson = true;
        lastErrorMsg = "Provider returned a non-JSON response. Check whether the Base URL points to the API root.";
        continue;
      }
      const parsed = parseFetchedProviderModels(json, cand.protocol);
      if (!parsed) {
        lastErrorMsg = "Provider returned an unrecognized model list format";
        continue;
      }
      const existingIds = Array.isArray(cfg.models)
        ? cfg.models.filter((m: any) => settingsIsObject(m) && typeof m.id === "string").map((m: any) => String(m.id))
        : [];
      return {
        ok: true,
        provider,
        endpoint: redactSafeUrl(cand.url) || redactSafeUrl(baseUrl) || "",
        protocol: cand.protocol,
        models: parsed.models,
        totalFound: parsed.totalFound,
        truncated: parsed.truncated,
        existingIds,
      };
    } finally {
      clearTimeout(timer);
      if (res?.body && !res.bodyUsed) {
        try { await res.body.cancel(); } catch { /* response was already closed */ }
      }
    }
  }
  if (lastStatus === 401 || lastStatus === 403) {
    throw new RemoteError("auth_failed", lastErrorMsg);
  }
  if (lastStatus === 404 || lastStatus === 405) {
    throw new RemoteError("unsupported", lastErrorMsg);
  }
  throw new RemoteError(gotNonJson ? "bad_args" : "internal", lastErrorMsg || "Failed to fetch provider models");
}

export function deleteProviderModelConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; modelId: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_provider_model requires an object argument");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const modelId = safeConfigId(args.modelId, "Model ID", 160);
  const modelsPath = modelsFilePath(env, home);
  return editProfileFiles([modelsPath], fsImpl, RemoteError, tx => {
    const modelsRead = tx.read(modelsPath, "models.json");
    const providers = settingsIsObject(modelsRead.data.providers) ? modelsRead.data.providers : null;
    if (!providers || !settingsIsObject(providers[provider]) || !Array.isArray(providers[provider].models)) {
      return { ok: true, provider, modelId, deleted: false };
    }
    const before = providers[provider].models;
    const after = before.filter((m: any) => !m || m.id !== modelId);
    if (after.length === before.length) return { ok: true, provider, modelId, deleted: false };
    const nextProviders = { ...providers, [provider]: { ...providers[provider], models: after } };
    tx.write(modelsPath, { ...modelsRead.data, providers: nextProviders });
    return { ok: true, provider, modelId, deleted: true };
  });
}

function validateStringMap(raw: any, label: string): Record<string, string> {
  if (!settingsIsObject(raw)) throw new RemoteError("bad_args", label + " must be a key-value object");
  const keys = Object.keys(raw);
  if (keys.length > 64) throw new RemoteError("bad_args", label + " has too many keys");
  const out: Record<string, string> = {};
  for (const k of keys) {
    const key = safeConfigId(k, label + " key name", 120);
    const val = raw[k];
    if (typeof val !== "string" || val.length > 2000 || /[\u0000-\u001f\u007f]/.test(val)) {
      throw new RemoteError("bad_args", label + " has an invalid value");
    }
    out[key] = val;
  }
  return out;
}

export function mcpReadConfigList(env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): any[] {
  const mcpData = safeReadJsonObjectFile(mcpFilePath(env, home), "mcp.json", fsImpl).data;
  const servers = settingsIsObject(mcpData.mcpServers) ? mcpData.mcpServers : {};
  const list: any[] = [];
  for (const name of Object.keys(servers).sort()) {
    if (SETTINGS_FORBIDDEN_KEYS.has(name)) continue;
    const cfg = servers[name];
    if (!settingsIsObject(cfg)) continue;
    const transport = typeof cfg.transport === "string" && cfg.transport
      ? cfg.transport
      : typeof cfg.url === "string" && cfg.url
        ? "http"
        : "stdio";
    const row: any = {
      name,
      id: name,
      transport,
      enabled: cfg.enabled !== false,
      exposure: typeof cfg.exposure === "string" && cfg.exposure ? cfg.exposure : "codemode",
      source: "config",
      editable: true,
    };
    if (typeof cfg.command === "string" && cfg.command) row.command = cfg.command;
    if (Array.isArray(cfg.args)) row.args = cfg.args.filter((a: any) => typeof a === "string").slice(0, 64);
    const safeUrl = redactSafeUrl(cfg.url);
    if (safeUrl) {
      row.url = safeUrl;
      try {
        if (new URL(String(cfg.url)).search) row.hasUrlQuery = true;
      } catch {}
    }
    if (typeof cfg.description === "string" && cfg.description) row.description = cfg.description;
    if (typeof cfg.timeout === "number") row.timeout = cfg.timeout;
    if (settingsIsObject(cfg.env)) row.envKeys = Object.keys(cfg.env);
    if (settingsIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    list.push(row);
  }
  return list;
}

export function upsertMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_mcp_server requires an object argument");
  const name = safeConfigId(args.name, "MCP name", 120);
  const originalName = typeof args.originalName === "string" && args.originalName.trim()
    ? safeConfigId(args.originalName, "Original MCP name", 120)
    : name;
  const mcpPath = mcpFilePath(env, home);
  return editProfileFiles([mcpPath], fsImpl, RemoteError, tx => {
    const read = tx.read(mcpPath, "mcp.json");
    const root: any = { ...read.data };
    const servers: any = settingsIsObject(root.mcpServers) ? { ...root.mcpServers } : {};
    if (originalName !== name) {
      checkProfileRename(Object.hasOwn(servers, originalName), Object.hasOwn(servers, name), RemoteError);
    }
    const existing = settingsIsObject(servers[originalName]) ? { ...servers[originalName] } : {};

    let transport = typeof args.transport === "string" ? args.transport.trim().toLowerCase() : "";
    if (!transport) transport = args.url ? "http" : args.command ? "stdio" : (existing.url ? "http" : "stdio");
    if (!MCP_VALID_TRANSPORTS.has(transport)) throw new RemoteError("bad_args", "MCP transport must be stdio, http, or sse");

    const nextEntry: any = { ...existing, transport };
    if (transport === "stdio") {
      const cmdRaw = Object.prototype.hasOwnProperty.call(args, "command") ? args.command : existing.command;
      if (typeof cmdRaw !== "string" || !cmdRaw.trim() || cmdRaw.trim().length > 500 || /[\u0000-\u001f\u007f]/.test(cmdRaw)) {
        throw new RemoteError("bad_args", "stdio MCP servers require a valid command");
      }
      nextEntry.command = cmdRaw.trim();
      if (Object.prototype.hasOwnProperty.call(args, "args")) {
        if (Array.isArray(args.args)) {
          nextEntry.args = args.args.slice(0, 64).map((a: any) => {
            if (typeof a !== "string" || a.length > 1000 || /[\u0000-\u001f\u007f]/.test(a)) {
              throw new RemoteError("bad_args", "Invalid MCP args entry");
            }
            return a;
          });
        } else if (args.args == null) {
          delete nextEntry.args;
        } else {
          throw new RemoteError("bad_args", "MCP args must be an array of strings");
        }
      }
      delete nextEntry.url;
    } else {
      const urlRaw = Object.prototype.hasOwnProperty.call(args, "url") ? args.url : existing.url;
      nextEntry.url = safeHttpUrl(urlRaw, "MCP URL");
      delete nextEntry.command;
      delete nextEntry.args;
    }

    if (Object.prototype.hasOwnProperty.call(args, "enabled")) {
      if (typeof args.enabled !== "boolean") throw new RemoteError("bad_args", "enabled must be a boolean");
      nextEntry.enabled = args.enabled;
    } else if (nextEntry.enabled === undefined) {
      nextEntry.enabled = true;
    }
    if (Object.prototype.hasOwnProperty.call(args, "exposure")) {
      const exp = String(args.exposure || "").trim();
      if (exp) {
        if (!MCP_VALID_EXPOSURES.has(exp)) throw new RemoteError("bad_args", "Invalid exposure");
        nextEntry.exposure = exp;
      } else {
        delete nextEntry.exposure;
      }
    }
    if (Object.prototype.hasOwnProperty.call(args, "description")) {
      const desc = typeof args.description === "string" ? args.description.trim() : "";
      if (desc) nextEntry.description = desc.slice(0, 500);
      else delete nextEntry.description;
    }
    if (Object.prototype.hasOwnProperty.call(args, "timeout")) {
      if (args.timeout === null || args.timeout === "") delete nextEntry.timeout;
      else {
        const t = Number(args.timeout);
        if (!Number.isSafeInteger(t) || t < 100 || t > 600000) throw new RemoteError("bad_args", "timeout must be an integer between 100 and 600000");
        nextEntry.timeout = t;
      }
    }
    if (args.clearEnv === true) delete nextEntry.env;
    else if (Object.prototype.hasOwnProperty.call(args, "env") && args.env != null) {
      nextEntry.env = validateStringMap(args.env, "MCP env");
    }
    if (args.clearHeaders === true) delete nextEntry.headers;
    else if (Object.prototype.hasOwnProperty.call(args, "headers") && args.headers != null) {
      nextEntry.headers = validateStringMap(args.headers, "MCP headers");
    }

    if (originalName !== name) delete servers[originalName];
    servers[name] = nextEntry;
    root.mcpServers = servers;
    tx.write(mcpPath, root);
    return { ok: true, name };
  });
}

export function toggleMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string; enabled: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "toggle_mcp_server requires an object argument");
  const name = safeConfigId(args.name, "MCP name", 120);
  if (typeof args.enabled !== "boolean") throw new RemoteError("bad_args", "enabled must be a boolean");
  const mcpPath = mcpFilePath(env, home);
  return editProfileFiles([mcpPath], fsImpl, RemoteError, tx => {
    const read = tx.read(mcpPath, "mcp.json");
    const servers = settingsIsObject(read.data.mcpServers) ? { ...read.data.mcpServers } : {};
    if (!settingsIsObject(servers[name])) {
      throw new RemoteError("not_found", "This MCP server does not exist in mcp.json");
    }
    servers[name] = { ...servers[name], enabled: args.enabled };
    tx.write(mcpPath, { ...read.data, mcpServers: servers });
    return { ok: true, name, enabled: args.enabled };
  });
}

export function deleteMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_mcp_server requires an object argument");
  const name = safeConfigId(args.name, "MCP name", 120);
  const mcpPath = mcpFilePath(env, home);
  return editProfileFiles([mcpPath], fsImpl, RemoteError, tx => {
    const read = tx.read(mcpPath, "mcp.json");
    if (!settingsIsObject(read.data.mcpServers) || !Object.prototype.hasOwnProperty.call(read.data.mcpServers, name)) {
      return { ok: true, name, deleted: false };
    }
    const servers = { ...read.data.mcpServers };
    delete servers[name];
    tx.write(mcpPath, { ...read.data, mcpServers: servers });
    return { ok: true, name, deleted: true };
  });
}

// ================ [source: extension/src/usage-scanner.ts] ================
/* ================================================================================================
 * P10 Usage Activity Aggregation (usage.activity.v1)
 *
 * Data source: local pi session logs at `PI_CODING_AGENT_DIR|~/.pi/agent` + `/sessions/<project>/<session>.jsonl`
 * or a configured, flat Pi session directory (one file per session).
 * Read-only, aggregate counts only: never reads/sends cost, body text, titles, or cwd.
 * The relay caches the aggregated snapshot (see p10-usage-data-plan.md).
 * Incremental cache: `<agentDir>/usage-days.json` (file identity, revision and timezone).
 * Single-file extension install -> types mirrored in ui/src/pi/usage/types.ts, guarded by test/usage-contract.test.mjs.
 * ============================================================================================== */

export const USAGE_ACTIVITY_VERSION = "usage.activity.v1";

export const USAGE_CACHE_VERSION = 2;

export const USAGE_DAYS_MAX = 400;

export const USAGE_MODELS_MAX = 8;

const USAGE_MODELS_WINDOW_DAYS = 30;

const USAGE_MAX_FILES = 5000;

const USAGE_MAX_FILE_BYTES = 256 * 1024 * 1024;

const USAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;

const USAGE_CACHE_MAX_FILES = 2000;

const USAGE_PARSE_YIELD_LINES = 3000;

type UsageTokensShape = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };

type UsageMessagesShape = { user: number; assistant: number };

type UsageDayShape = { date: string; tokens: UsageTokensShape; messages: UsageMessagesShape; sessions: number };

type UsageModelSliceShape = { provider: string; model: string; tokens: number };

type UsagePeakShape = { date: string; value: number } | null;

type UsageTimezoneShape = { id: string; offsetMinutes: number };

type UsageContribution = {
  days: Record<string, { tokens: UsageTokensShape; messages: UsageMessagesShape; sessions: number }>;
  /** date -> modelKey -> tokens (kept only for the last USAGE_DAYS_MAX days for 30-day breakdown merging) */
  models: Record<string, Record<string, number>>;
};

const usageNum = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

const usageEmptyTokens = (): UsageTokensShape => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const usageEmptyMessages = (): UsageMessagesShape => ({ user: 0, assistant: 0 });

export const usageDayKeyOf = (ms: number): string => {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const usageTodayKey = (now = Date.now()): string => usageDayKeyOf(now);

export const usageAddDays = (dayKey: string, delta: number): string => {
  const [y, m, d] = dayKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + delta * 86_400_000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
};

/** Local device timezone (IANA ID + sampled offset; days are bucketed in local timezone) */
export function usageTimezone(): UsageTimezoneShape {
  let id = "local";
  try { id = Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; } catch {}
  return { id, offsetMinutes: -new Date().getTimezoneOffset() };
}

export function usageModelKey(provider: any, model: any): string {
  const p = typeof provider === "string" && provider.trim() ? provider.trim() : "unknown";
  const m = typeof model === "string" && model.trim() ? model.trim() : "unknown";
  return `${p}/${m}`;
}

function usageModelParts(key: string): UsageModelSliceShape {
  const i = key.indexOf("/");
  return i < 0 ? { provider: "unknown", model: key, tokens: 0 } : { provider: key.slice(0, i), model: key.slice(i + 1), tokens: 0 };
}

const usageYield = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type UsageContributionResult = { contribution: UsageContribution; errors: number; sessions: number; firstDay: string | null };

/**
 * Incremental aggregator: accepts rows one by one without buffering all rows or file text in memory.
 * Rules: only message.role=user/assistant counts toward messages; assistant.usage counts tokens;
 * session header counts a session day; other entries (system/toolResult/model_change/compaction/branchSummary/custom...) are ignored.
 * Shared by usageContributionOfRows / usageContributionOfText / usageContributionOfFile.
 */
function usageAggregator(timezone: UsageTimezoneShape = usageTimezone()) {
  const contribution: UsageContribution = { days: {}, models: {} };
  let errors = 0;
  let sessions = 0;
  let firstDay: string | null = null;
  const ensureDay = (day: string) => {
    if (!contribution.days[day]) contribution.days[day] = { tokens: usageEmptyTokens(), messages: usageEmptyMessages(), sessions: 0 };
    if (!contribution.models[day]) contribution.models[day] = {};
    return contribution.days[day];
  };
  const addSession = (day: string) => {
    if (!day) return;
    sessions += 1;
    if (!firstDay || day < firstDay) firstDay = day;
    ensureDay(day).sessions += 1;
  };
  const push = (row: any): void => {
    if (!row || typeof row !== "object") { errors += 1; return; }
    if (row.type === "session") {
      const ts = Date.parse(typeof row.timestamp === "string" ? row.timestamp : "");
      const day = Number.isFinite(ts) ? usageDayKeyOf(ts) : "";
      if (day) addSession(day);
      return;
    }
    if (row.type !== "message") return;
    const m = (row as any).message;
    if (!m || typeof m !== "object") return;
    const role = m.role;
    if (role !== "user" && role !== "assistant") return;
    const tsRaw = typeof m.timestamp === "number" ? m.timestamp : (typeof m.timestamp === "string" ? Date.parse(m.timestamp) : Date.parse(typeof (row as any).timestamp === "string" ? (row as any).timestamp : ""));
    if (!Number.isFinite(tsRaw)) { errors += 1; return; }
    const day = usageDayKeyOf(tsRaw);
    if (!day) { errors += 1; return; }
    const bucket = ensureDay(day);
    if (!firstDay || day < firstDay) firstDay = day;
    if (role === "user") { bucket.messages.user += 1; return; }
    bucket.messages.assistant += 1;
    const u = m.usage && typeof m.usage === "object" ? m.usage : null;
    if (!u) return;
    const input = usageNum(u.input);
    const output = usageNum(u.output);
    const cacheRead = usageNum(u.cacheRead);
    const cacheWrite = usageNum(u.cacheWrite);
    const total = usageNum(u.totalTokens) || input + output + cacheRead + cacheWrite;
    bucket.tokens.total += total;
    bucket.tokens.input += input;
    bucket.tokens.output += output;
    bucket.tokens.cacheRead += cacheRead;
    bucket.tokens.cacheWrite += cacheWrite;
    if (total > 0) {
      const key = usageModelKey(m.provider, m.model);
      contribution.models[day][key] = (contribution.models[day][key] || 0) + total;
    }
  };
  const finish = (): UsageContributionResult => {
    // Legacy files without a session header: credit one session on the first message day to keep "one file = one session".
    if (sessions === 0) {
      const first = Object.keys(contribution.days).sort()[0];
      if (first) addSession(first);
    }
    return { contribution, errors, sessions, firstDay };
  };
  return { push, finish };
}

/** Aggregate contribution from parsed rows of a single session jsonl (called directly by tests). */
export function usageContributionOfRows(rows: readonly any[], timezone: UsageTimezoneShape = usageTimezone()): UsageContributionResult {
  const agg = usageAggregator(timezone);
  for (const row of rows) agg.push(row);
  return agg.finish();
}

/** Text entry point: identical semantics to usageContributionOfRows, yielding to the event loop periodically. */
export async function usageContributionOfText(text: string, timezone: UsageTimezoneShape = usageTimezone()): Promise<UsageContributionResult> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    try { agg.push(JSON.parse(line)); } catch { errors += 1; }
    if (i > 0 && i % USAGE_PARSE_YIELD_LINES === 0) await usageYield();
  }
  const parsed = agg.finish();
  return { ...parsed, errors: parsed.errors + errors };
}

/** File entry point (used by usage scan): streams chunks, splits lines, and aggregates incrementally without loading the whole file.
 *  Line-by-line semantics match usageContributionOfText (skips empty lines, passes \r straight to JSON.parse, handles last line without newline). */
async function usageContributionOfFile(file: string, timezone: UsageTimezoneShape, owners?: Set<string> | null, signal?: AbortSignal): Promise<UsageContributionResult | null> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  let lines = 0;
  let pending = "";
  // Do not assemble a multi-megabyte base64 image just to read the usage
  // fields after it. Drop only whole interior chunks of an unused JSON
  // string. Keep all quotes, escapes, control characters and line ends so
  // JSON.parse still checks the structure and numeric fields unchanged.
  let insidePayload = false;
  let tail = "";
  const continueLine = (part: string) => {
    if (insidePayload && !/["\\\u0000-\u001f]/.test(part)) return;
    const end = tail + part;
    insidePayload = /"(?:data|text|thinking|content)"\s*:\s*"[^"\\\u0000-\u001f]*$/.test(end);
    tail = end.slice(-128);
    pending += part;
  };
  // Preserve legacy headerless logs in Pi's private default directory.
  // In shared directories require the Pi header before reading any messages.
  let header = owners === undefined;
  const feed = (line: string): boolean => {
    if (!line.trim()) return true;
    try {
      const row = JSON.parse(line);
      if (!header) {
        if (row?.type !== "session" || typeof row.id !== "string" || !row.id ||
            typeof row.cwd !== "string" || !path.isAbsolute(row.cwd)) return false;
        if (owners && !owners.has(usageCanonical(row.cwd))) return false;
        header = true;
      }
      agg.push(row);
    } catch {
      if (!header) return false;
      errors += 1;
    }
    return true;
  };
  const stream = fs.createReadStream(file, { signal });
  const decoder = new StringDecoder("utf8");
  try {
    for await (const chunk of stream) {
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (nl < 0) { continueLine(rest); break; }
        if (!feed(pending + rest.slice(0, nl))) return null;
        pending = "";
        insidePayload = false;
        tail = "";
        rest = rest.slice(nl + 1);
        lines += 1;
        if (lines % USAGE_PARSE_YIELD_LINES === 0) { await usageYield(); signal?.throwIfAborted(); }
      }
    }
    // End of file: flush decoder remainder + final line with no trailing newline.
    pending += decoder.end();
    if (!feed(pending) || !header) return null;
  } finally {
    try { stream.destroy(); } catch {}
  }
  const parsed = agg.finish();
  return { ...parsed, errors: parsed.errors + errors };
}

const usageMergeContribution = (into: UsageContribution, from: UsageContribution): void => {
  for (const [day, bucket] of Object.entries(from.days)) {
    const target = into.days[day] || (into.days[day] = { tokens: usageEmptyTokens(), messages: usageEmptyMessages(), sessions: 0 });
    target.sessions += bucket.sessions;
    for (const k of ["total", "input", "output", "cacheRead", "cacheWrite"] as const) target.tokens[k] += bucket.tokens[k];
    target.messages.user += bucket.messages.user;
    target.messages.assistant += bucket.messages.assistant;
  }
  for (const [day, models] of Object.entries(from.models)) {
    const target = into.models[day] || (into.models[day] = {});
    for (const [key, tokens] of Object.entries(models)) target[key] = (target[key] || 0) + tokens;
  }
};

/** Sessions root directory (matches pi: overridable via PI_CODING_AGENT_DIR) */
export function usageSessionsRoot(env: any = process.env): string {
  const custom = String(env?.PI_CODING_AGENT_SESSION_DIR || "").trim();
  if (custom) return settingsAgentDir({ PI_CODING_AGENT_DIR: custom });
  return path.join(settingsAgentDir(env), "sessions");
}

export function usageCachePath(env: any = process.env): string {
  return path.join(settingsAgentDir(env), "usage-days.json");
}

type UsageSources = Pick<ReturnType<typeof piSessionSources>, "tree" | "flat" | "excluded" | "incomplete">;
type UsageFile = { path: string; stat: fs.Stats; owners?: Set<string> | null };
const usageCanonical = (file: string) => caseInsensitivePaths(process.platform) ? path.resolve(file).toLowerCase() : path.resolve(file);
const usageRevision = (st: fs.Stats) => [st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size].join("/");

// Directory order tends to put the oldest sessions first. Keep the latest
// files even after hitting the cap, with a bounded working set.
async function usageWalkJsonl(sources: UsageSources, limit: number, signal?: AbortSignal) {
  const files: UsageFile[] = [];
  const flat = new Set([...sources.flat.keys()].map(usageCanonical));
  let truncated = sources.incomplete;
  let skipped = 0;
  const trim = () => {
    if (files.length <= limit) return;
    truncated = true;
    files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.path.localeCompare(b.path));
    files.length = limit;
  };
  let slice = performance.now();
  const walk = async (dir: string, owners?: Set<string> | null): Promise<void> => {
    try {
      for await (const entry of await fs.promises.opendir(dir)) {
        if (performance.now() - slice >= 7) { await usageYield(); slice = performance.now(); }
        signal?.throwIfAborted();
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && owners === undefined) {
          const key = usageCanonical(file);
          if (!sources.excluded.has(key) && !flat.has(key)) await walk(file);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          try {
            const stat = fs.lstatSync(file);
            if (stat.isFile()) files.push({ path: file, stat, owners });
            else { truncated = true; skipped++; }
          } catch { truncated = true; skipped++; }
          if (files.length >= limit * 2) trim();
        }
      }
    } catch (error: any) {
      signal?.throwIfAborted();
      if (error?.code !== "ENOENT") { truncated = true; skipped++; }
    }
  };
  if (sources.tree && !flat.has(usageCanonical(sources.tree))) await walk(sources.tree);
  for (const [dir, owners] of sources.flat) await walk(dir, owners);
  trim();
  return { files, truncated, skipped };
}

type UsageCacheEntry = UsageContribution & { revision: string; size: number; errors: number };
type UsageCacheFileShape = {
  v: number;
  generatedAt: number;
  timezone: UsageTimezoneShape;
  files: Record<string, UsageCacheEntry>;
};

function validUsageEntry(record: UsageCacheEntry): boolean {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!record || !count(record.errors) || !record.days || !record.models ||
      typeof record.days !== "object" || typeof record.models !== "object") return false;
  for (const [day, row] of Object.entries(record.days)) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !row?.messages || !row.tokens ||
        ![row.sessions, row.messages.user, row.messages.assistant, row.tokens.total,
          row.tokens.input, row.tokens.output, row.tokens.cacheRead, row.tokens.cacheWrite].every(count)) return false;
  }
  for (const [day, totals] of Object.entries(record.models)) {
    if (!Object.hasOwn(record.days, day) || !totals || typeof totals !== "object" ||
        Object.entries(totals).some(([key, value]) => !key.includes("/") || !count(value))) return false;
  }
  return true;
}

function usageReadCache(cachePath: string, timezone: UsageTimezoneShape): UsageCacheFileShape | null {
  try {
    const stat = fs.lstatSync(cachePath);
    if (!stat.isFile() || stat.size > USAGE_CACHE_MAX_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!raw || raw.v !== USAGE_CACHE_VERSION) return null;
    if (!raw.timezone || raw.timezone.id !== timezone.id || Number(raw.timezone.offsetMinutes) !== timezone.offsetMinutes) return null;
    if (!raw.files || typeof raw.files !== "object" || Array.isArray(raw.files)) return null;
    if (Object.keys(raw.files).length > USAGE_CACHE_MAX_FILES) return null;
    return raw as UsageCacheFileShape;
  } catch { return null; }
}

// Keep expensive files first within both limits. An oversized entry
// should not evict the entire cache or make the next refresh reject it.
function usageWriteCache(cachePath: string, cache: UsageCacheFileShape): void {
  const tmp = cachePath + "." + crypto.randomUUID() + ".tmp";
  try {
    const files: UsageCacheFileShape["files"] = {};
    const output = { ...cache, files };
    let bytes = Buffer.byteLength(JSON.stringify(output));
    let count = 0;
    const entries = Object.entries(cache.files).sort((a, b) => b[1].size - a[1].size);
    for (const [key, record] of entries) {
      const length = Buffer.byteLength(JSON.stringify(record)) + key.length + 4;
      if (bytes + length > USAGE_CACHE_MAX_BYTES) continue;
      files[key] = record;
      bytes += length;
      if (++count === USAGE_CACHE_MAX_FILES) break;
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(output), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, cachePath);
  } catch (e: any) { try { log("usage cache write failed (ignored):", e?.code); } catch {} }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

/**
 * Whether a local day counts as active (any session / user message / assistant reply).
 * Must match summary.totals.activeDays and streaks: session headers only appear on the start day,
 * so subsequent days with messages and no new session still count as active (otherwise streaks break).
 */
function usageDayIsActive(bucket: { sessions: number; messages: { user: number; assistant: number } }): boolean {
  return bucket.sessions > 0 || bucket.messages.user > 0 || bucket.messages.assistant > 0;
}

/** Build a snapshot from merged daily contributions (30-day totals + all-time streak/peaks + 30-day model breakdown). */
export function usageSnapshotFromContributions(
  merged: UsageContribution,
  meta: { files: number; parsedFiles: number; cacheHitFiles: number; skippedFiles: number; errors: number; truncated: boolean; scanMs: number; cacheHit: boolean; generatedFrom: "incremental" | "full"; timezone: UsageTimezoneShape; deviceId?: string; now: number; daysCapped?: boolean },
): any {
  const allDates = Object.keys(merged.days).sort();
  let truncated = meta.truncated;
  let dates = allDates;
  if (dates.length > USAGE_DAYS_MAX) { dates = dates.slice(dates.length - USAGE_DAYS_MAX); truncated = true; }
  const today = usageTodayKey(meta.now);
  const windowStart = usageAddDays(today, -(USAGE_MODELS_WINDOW_DAYS - 1));
  const days: UsageDayShape[] = [];
  const totals = { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 };
  let allTimeActive = 0;
  const modelsWindow: Record<string, number> = {};
  for (const date of dates) {
    const bucket = merged.days[date];
    days.push({ date, tokens: { ...bucket.tokens }, messages: { ...bucket.messages }, sessions: bucket.sessions });
    if (date >= windowStart) {
      totals.tokens += bucket.tokens.total;
      totals.messagesUser += bucket.messages.user;
      totals.messagesAssistant += bucket.messages.assistant;
      totals.sessions += bucket.sessions;
      if (usageDayIsActive(bucket)) totals.activeDays += 1;
      for (const [key, tokens] of Object.entries(merged.models[date] || {})) modelsWindow[key] = (modelsWindow[key] || 0) + tokens;
    }
    if (bucket.sessions > 0) allTimeActive += 1;
  }
  // Streaks: longest across the full window; current counts backward from today (or yesterday if today has no activity).
  const activeSet = new Set(dates.filter((d) => usageDayIsActive(merged.days[d])));
  let longest = 0, run = 0, prev = "";
  for (const date of [...activeSet].sort()) {
    run = prev && usageAddDays(prev, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = date;
  }
  let current = 0;
  let cursor = activeSet.has(today) ? today : usageAddDays(today, -1);
  while (activeSet.has(cursor)) { current += 1; cursor = usageAddDays(cursor, -1); }
  // Peaks (within the snapshot window): tokens = daily totalTokens peak; messages = daily user message peak (excluding assistant).
  let peakTokens: UsagePeakShape = null, peakMessages: UsagePeakShape = null;
  for (const day of days) {
    if (!peakTokens || day.tokens.total > peakTokens.value) peakTokens = { date: day.date, value: day.tokens.total };
    if (!peakMessages || day.messages.user > peakMessages.value) peakMessages = { date: day.date, value: day.messages.user };
  }
  const models: UsageModelSliceShape[] = Object.entries(modelsWindow)
    .map(([key, tokens]) => ({ ...usageModelParts(key), tokens }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
    .slice(0, USAGE_MODELS_MAX);
  const snapshot = {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: meta.now,
    ...(meta.deviceId ? { deviceId: meta.deviceId } : null),
    timezone: meta.timezone,
    range: { firstDay: dates.length ? dates[0] : null, lastDay: dates.length ? dates[dates.length - 1] : null, days: days.length },
    days,
    summary: {
      totals,
      streaks: { current, longest },
      peaks: { tokens: peakTokens, messages: peakMessages },
      models,
      modelsWindowDays: USAGE_MODELS_WINDOW_DAYS,
    },
    coverage: {
      files: meta.files, parsedFiles: meta.parsedFiles, cacheHitFiles: meta.cacheHitFiles, skippedFiles: meta.skippedFiles,
      truncated, errors: meta.errors, scanMs: meta.scanMs, source: "pi-sessions",
    },
    cache: { hit: meta.cacheHit, generatedFrom: meta.generatedFrom },
  };
  return snapshot;
}

/**
 * Scan and aggregate (called when the extension receives usage_refresh, or directly by tests).
 * Returns a snapshot and diagnostics. An explicit abort rejects instead of publishing partial counts.
 */
export async function usageScanSnapshot(options: any = {}): Promise<any> {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  const root = String(options.sessionRoot || usageSessionsRoot());
  const cachePath = String(options.cachePath || usageCachePath());
  const maxFiles = Math.min(USAGE_MAX_FILES, Math.max(1, Math.floor(Number(options.maxFiles) || USAGE_MAX_FILES)));
  const maxFileBytes = Number(options.maxFileBytes) || USAGE_MAX_FILE_BYTES;
  const useCache = options.useCache !== false;
  const signal: AbortSignal | undefined = options.signal;
  signal?.throwIfAborted();
  const started = Date.now();
  const merged: UsageContribution = { days: {}, models: {} };
  const filesMeta: UsageCacheFileShape["files"] = {};
  let files = 0, parsedFiles = 0, cacheHitFiles = 0, skippedFiles = 0, errors = 0, truncated = false;
  try {
    const sources: UsageSources = options.sources || { tree: root, flat: new Map(), excluded: new Set(), incomplete: false };
    const walk = await usageWalkJsonl(sources, maxFiles, signal);
    signal?.throwIfAborted();
    truncated = walk.truncated;
    skippedFiles = walk.skipped;
    files = walk.files.length;
    const cache = useCache ? usageReadCache(cachePath, timezone) : null;
    const cacheHit = !!cache;
    let slice = performance.now();
    for (const { path: file, stat, owners } of walk.files) {
      if (performance.now() - slice >= 7) { await usageYield(); slice = performance.now(); }
      signal?.throwIfAborted();
      if (stat.size > maxFileBytes) { skippedFiles++; truncated = true; continue; }
      // The path and folder policy remain local. Changing a root or the
      // authorized projects must not reuse another directory's statistics.
      const key = crypto.createHash("sha256").update(JSON.stringify([file, owners ? [...owners].sort() : owners === null])).digest("hex");
      const revision = usageRevision(stat);
      const cached = cache?.files[key];
      if (cached && cached.revision === revision && validUsageEntry(cached)) {
        cacheHitFiles++;
        errors += cached.errors;
        usageMergeContribution(merged, cached);
        filesMeta[key] = cached;
        continue;
      }
      let parsed;
      try {
        parsed = await usageContributionOfFile(file, timezone, owners, signal);
        if (!parsed) { files--; continue; }
        if (usageRevision(fs.lstatSync(file)) !== revision) { skippedFiles++; truncated = true; continue; }
      } catch { signal?.throwIfAborted(); skippedFiles++; truncated = true; continue; }
      parsedFiles++;
      errors += parsed.errors;
      usageMergeContribution(merged, parsed.contribution);
      filesMeta[key] = { revision, size: stat.size, errors: parsed.errors, ...parsed.contribution };
    }
    signal?.throwIfAborted();
    if (useCache) {
      usageWriteCache(cachePath, { v: USAGE_CACHE_VERSION, generatedAt: now, timezone, files: filesMeta });
    }
    const snapshot = usageSnapshotFromContributions(merged, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors, truncated,
      scanMs: Date.now() - started, cacheHit, generatedFrom: cacheHit ? "incremental" : "full",
      timezone, deviceId: options.deviceId, now,
    });
    return { snapshot, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors, truncated, scanMs: Date.now() - started, cacheHit } };
  } catch (e: any) {
    signal?.throwIfAborted();
    try { log("usage scan failed (returning empty snapshot):", e?.message); } catch {}
    const empty = usageSnapshotFromContributions({ days: {}, models: {} }, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated,
      scanMs: Date.now() - started, cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
    });
    return { snapshot: empty, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated, scanMs: Date.now() - started, cacheHit: false } };
  }
}

/** Empty snapshot (same shape as shared piUsageEmptySnapshot; used for relay fallback / no data). */
export function usageEmptySnapshot(options: any = {}): any {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  return usageSnapshotFromContributions({ days: {}, models: {} }, {
    files: 0, parsedFiles: 0, cacheHitFiles: 0, skippedFiles: 0, errors: 0, truncated: false, scanMs: 0,
    cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
  });
}

// ================ [source: extension/src/pty-shell.ts] ================
export interface ActiveShellState {
  id: string;
  roomId: string;
  shell: string;
  cwd: string;
  pty: boolean;
  detachedGroup: boolean;
  encrypted: boolean;
  cols: number;
  rows: number;
  proc: any;
  buffer: string;
  outputSeq: number;
  closed: boolean;
  coalesceText: string;
  coalesceTimer: any;
  flush: () => void;
}

export const SHELL_BUFFER_MAX = 64 * 1024;
export const SHELL_INPUT_MAX_CHARS = 65536;

export const PY_PTY_SCRIPT = [
  "import os, sys, pty, fcntl, termios, struct, select, signal, time, subprocess",
  "cols = max(10, min(500, int(sys.argv[1])))",
  "rows = max(4, min(200, int(sys.argv[2])))",
  "shell = sys.argv[3]",
  "args = sys.argv[4:]",
  "master, slave = pty.openpty()",
  'fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  "pid = os.fork()",
  "if pid == 0:",
  "    try:",
  "        os.close(master)",
  "        try:",
  "            os.close(3)",
  "        except OSError:",
  "            pass",
  "        os.setsid()",
  "        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
  "        os.dup2(slave, 0)",
  "        os.dup2(slave, 1)",
  "        os.dup2(slave, 2)",
  "        if slave > 2:",
  "            os.close(slave)",
  "        os.execvp(shell, [shell] + args)",
  "    except Exception:",
  "        os._exit(127)",
  "os.close(slave)",
  "try:",
  "    fl = fcntl.fcntl(master, fcntl.F_GETFL)",
  "    fcntl.fcntl(master, fcntl.F_SETFL, fl | os.O_NONBLOCK)",
  "except OSError:",
  "    pass",
  "stop_requested = False",
  "def on_term(signum, frame):",
  "    global stop_requested",
  "    stop_requested = True",
  "signal.signal(signal.SIGTERM, on_term)",
  "signal.signal(signal.SIGHUP, on_term)",
  "ctl_open = True",
  "try:",
  "    os.fstat(3)",
  "except OSError:",
  "    ctl_open = False",
  "stdin_open = True",
  'ctl_buf = b""',
  "master_out_buf = bytearray()",
  "MAX_MASTER_OUT = 65536",
  "def write_all(fd, data):",
  "    view = memoryview(data)",
  "    while len(view) > 0:",
  "        try:",
  "            n = os.write(fd, view)",
  "            if n <= 0:",
  "                break",
  "            view = view[n:]",
  "        except InterruptedError:",
  "            continue",
  "        except OSError:",
  "            break",
  "def drain_master_out():",
  "    while master_out_buf:",
  "        try:",
  "            n = os.write(master, master_out_buf)",
  "            if n <= 0:",
  "                break",
  "            del master_out_buf[:n]",
  "        except BlockingIOError:",
  "            break",
  "        except InterruptedError:",
  "            continue",
  "        except OSError:",
  "            return False",
  "    return True",
  "def apply_resize(line):",
  "    parts = line.strip().split()",
  "    if len(parts) == 2:",
  "        try:",
  "            c = max(10, min(500, int(parts[0])))",
  "            r = max(4, min(200, int(parts[1])))",
  '            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
  "            os.killpg(pid, signal.SIGWINCH)",
  "        except Exception:",
  "            pass",
  "while not stop_requested:",
  "    watch = [master]",
  "    if stdin_open and len(master_out_buf) < MAX_MASTER_OUT:",
  "        watch.append(0)",
  "    if ctl_open:",
  "        watch.append(3)",
  "    wlist = [master] if master_out_buf else []",
  "    try:",
  "        rlist, ready_w, _ = select.select(watch, wlist, [], 0.25)",
  "    except InterruptedError:",
  "        continue",
  "    if stop_requested:",
  "        break",
  "    if master in rlist:",
  "        try:",
  "            data = os.read(master, 8192)",
  "        except BlockingIOError:",
  "            data = None",
  "        except OSError:",
  "            break",
  "        if data is not None:",
  "            if not data:",
  "                break",
  "            write_all(1, data)",
  "    if master in ready_w:",
  "        if not drain_master_out():",
  "            break",
  "    if 0 in rlist:",
  "        try:",
  "            data = os.read(0, 4096)",
  "        except OSError:",
  '            data = b""',
  "        if not data:",
  "            stdin_open = False",
  "            break",
  "        master_out_buf.extend(data)",
  "        if not drain_master_out():",
  "            break",
  "    if ctl_open and 3 in rlist:",
  "        try:",
  "            data = os.read(3, 1024)",
  "        except OSError:",
  '            data = b""',
  "        if not data:",
  "            ctl_open = False",
  "        else:",
  "            ctl_buf += data",
  '            while b"\\n" in ctl_buf:',
  '                line, ctl_buf = ctl_buf.split(b"\\n", 1)',
  '                apply_resize(line.decode("ascii", "ignore"))',
  "def collect_tree(root_pid):",
  "    pids = set()",
  "    pgids = {root_pid}",
  "    try:",
  "        fg = os.tcgetpgrp(master)",
  "        if fg > 0:",
  "            pgids.add(fg)",
  "    except OSError:",
  "        pass",
  "    try:",
  '        out = subprocess.check_output(["ps", "-ax", "-o", "pid=,ppid=,pgid="], stderr=subprocess.DEVNULL, timeout=1).decode("ascii", "ignore")',
  "        children = {}",
  "        pgid_of = {}",
  "        for raw in out.splitlines():",
  "            parts = raw.split()",
  "            if len(parts) != 3:",
  "                continue",
  "            try:",
  "                p, pp, pg = int(parts[0]), int(parts[1]), int(parts[2])",
  "            except ValueError:",
  "                continue",
  "            children.setdefault(pp, []).append(p)",
  "            pgid_of[p] = pg",
  "        stack = [root_pid]",
  "        seen = {root_pid}",
  "        while stack:",
  "            cur = stack.pop()",
  "            for ch in children.get(cur, ()):",
  "                if ch not in seen:",
  "                    seen.add(ch)",
  "                    pids.add(ch)",
  "                    pg = pgid_of.get(ch)",
  "                    if pg and pg > 0:",
  "                        pgids.add(pg)",
  "                    stack.append(ch)",
  "    except Exception:",
  "        pass",
  "    return pids, pgids",
  "tracked_pids = set()",
  "tracked_pgids = {pid}",
  "def kill_tree(sig):",
  "    for pg in list(tracked_pgids):",
  "        try:",
  "            os.killpg(pg, sig)",
  "        except OSError:",
  "            pass",
  "    for p in list(tracked_pids):",
  "        try:",
  "            os.kill(p, sig)",
  "        except OSError:",
  "            pass",
  "if stop_requested or not stdin_open:",
  "    tracked_pids, tracked_pgids = collect_tree(pid)",
  "try:",
  "    os.close(master)",
  "except OSError:",
  "    pass",
  "if stop_requested or not stdin_open:",
  "    kill_tree(signal.SIGHUP)",
  "    kill_tree(signal.SIGTERM)",
  "exit_code = 0",
  "deadline = time.monotonic() + 1.0",
  "while True:",
  "    try:",
  "        wpid, status = os.waitpid(pid, os.WNOHANG)",
  "    except ChildProcessError:",
  "        break",
  "    if wpid == pid:",
  "        if os.WIFEXITED(status):",
  "            exit_code = os.WEXITSTATUS(status)",
  "        elif os.WIFSIGNALED(status):",
  "            exit_code = 128 + os.WTERMSIG(status)",
  "        break",
  "    if time.monotonic() >= deadline:",
  "        kill_tree(signal.SIGKILL)",
  "        try:",
  "            _, status = os.waitpid(pid, 0)",
  "            if os.WIFEXITED(status):",
  "                exit_code = os.WEXITSTATUS(status)",
  "            elif os.WIFSIGNALED(status):",
  "                exit_code = 128 + os.WTERMSIG(status)",
  "        except ChildProcessError:",
  "            pass",
  "        break",
  "    time.sleep(0.02)",
  "if stop_requested or not stdin_open:",
  "    kill_tree(signal.SIGKILL)",
  "sys.exit(exit_code)",
].join("\n");

export function resolveInteractiveShell(platform: string = process.platform, env: Record<string, any> = process.env): string {
  if (platform === "win32") return "powershell.exe";
  const candidates = [
    env.SHELL ? String(env.SHELL).trim() : "",
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "/bin/sh";
}

export function buildShellEnv(sourceEnv: Record<string, any> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (
      k === "PI_REMOTE_TOKEN" ||
      k === "PI_REMOTE_DEVICE_TOKEN" ||
      k === "PI_REMOTE_VIEWER_TOKEN" ||
      k === "PI_REMOTE_ADMIN_TOKEN" ||
      k === "PI_REMOTE_LOCAL_TOKEN" ||
      k === "PI_REMOTE_PI_ENV_FILE" ||
      k === "PI_REMOTE_DEVICE_KEY_FILE" ||
      k === "PI_REMOTE_NOTIFY_WEBHOOK_URL"
    ) {
      continue;
    }
    env[k] = String(v);
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "Pi-Remote";
  if (!env.LANG) env.LANG = "en_US.UTF-8";
  return env;
}

export function clampShellSize(raw: any, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** ================= Interactive Shell (PTY + E2EE enc:1) ================= */
export function bridgeHasPythonPty(bridge: any): boolean {
  if (bridge.platform === "win32") return false;
  if (bridge._pyPtyAvailable !== null) return bridge._pyPtyAvailable;
  try {
    const r = spawnSync("python3", ["-c", "import pty, termios, fcntl, select, struct"], {
      stdio: "ignore",
      timeout: 2000,
      windowsHide: true,
    });
    bridge._pyPtyAvailable = r.status === 0;
  } catch {
    bridge._pyPtyAvailable = false;
  }
  return bridge._pyPtyAvailable;
}

export function bridgeResolveInteractiveShell(bridge: any): string {
  return resolveInteractiveShell(bridge.platform, process.env);
}

export function bridgeBuildShellEnv(_bridge: any): Record<string, string> {
  return buildShellEnv(process.env);
}

export function bridgeClampShellSize(_bridge: any, raw: any, min: number, max: number, fallback: number): number {
  return clampShellSize(raw, min, max, fallback);
}

export function bridgeResizeShellProc(_bridge: any, shellState: ActiveShellState, cols: number, rows: number) {
  shellState.cols = cols;
  shellState.rows = rows;
  if (!shellState.pty || shellState.closed) return;
  try {
    const ctl = shellState.proc && shellState.proc.stdio && shellState.proc.stdio[3];
    if (ctl && !ctl.destroyed && ctl.writable) ctl.write(`${cols} ${rows}\n`);
  } catch {}
}

export function bridgeCloseActiveShell(bridge: any, reason = "closed") {
  const s = bridge.activeShell;
  if (!s) return;
  bridge.activeShell = null;
  s.closed = true;
  if (s.coalesceTimer) {
    clearTimeout(s.coalesceTimer);
    s.coalesceTimer = null;
  }
  s.coalesceText = "";
  try {
    const ctl = s.proc && s.proc.stdio && s.proc.stdio[3];
    if (ctl && !ctl.destroyed) ctl.end();
  } catch {}
  try {
    if (s.proc && s.proc.stdin && !s.proc.stdin.destroyed) s.proc.stdin.end();
  } catch {}
  const killProc = (sig: NodeJS.Signals) => {
    if (!s.proc) return;
    if (bridge.platform === "win32" && Number.isInteger(s.proc.pid) && s.proc.pid > 0) {
      try {
        spawnSync("taskkill", ["/PID", String(s.proc.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 5000,
          windowsHide: true,
        });
      } catch {}
    }
    if (s.detachedGroup && Number.isInteger(s.proc.pid) && s.proc.pid > 0) {
      try {
        process.kill(-s.proc.pid, sig);
        return;
      } catch {}
    }
    try {
      if (typeof s.proc.kill === "function") s.proc.kill(sig);
    } catch {}
  };
  try {
    killProc("SIGTERM");
    const killer = setTimeout(() => {
      killProc("SIGKILL");
    }, 1500);
    if (typeof killer.unref === "function") killer.unref();
    if (s.proc && typeof s.proc.once === "function") {
      s.proc.once("close", () => clearTimeout(killer));
    }
  } catch {}
  log("Closing interactive shell:", s.id, reason);
}

export function bridgeCmdShellOpen(bridge: any, args: any) {
  if (!bridge.roomId) throw new RemoteError("not_ready", "No active session room");
  // Interactive PTY shell is enabled by default for convenience; disable with PI_REMOTE_ALLOW_SHELL=0/false/off/no or PI_REMOTE_DISABLE_SHELL=1
  const allowShellRaw = String(process.env.PI_REMOTE_ALLOW_SHELL || "").trim();
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1" || /^(0|false|off|no)$/i.test(allowShellRaw)) {
    throw new RemoteError("unsupported", "Interactive shell is disabled on this host (remove PI_REMOTE_ALLOW_SHELL=0 / PI_REMOTE_DISABLE_SHELL=1 and restart pi)");
  }
  const roomEncrypted = bridge.isRoomEncrypted(bridge.roomId);
  let enc: any = null;
  if (roomEncrypted) {
    enc = bridge.encEntry(bridge.roomId);
    if (!enc || args?.enc !== 1) {
      throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
    }
  }
  const cols = bridge.clampShellSize(args?.cols, 10, 500, 80);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, 24);
  const reset = !!args?.reset;
  const existing = bridge.activeShell;
  if (!reset && existing && !existing.closed && existing.roomId === bridge.roomId && !!existing.encrypted === roomEncrypted) {
    existing.flush();
    if (existing.cols !== cols || existing.rows !== rows) bridge.resizeShellProc(existing, cols, rows);
    if (roomEncrypted && enc) {
      return {
        shellId: existing.id,
        pty: existing.pty,
        shell: existing.shell,
        cwd: existing.cwd,
        cols: existing.cols,
        rows: existing.rows,
        buffer: "",
        enc: 1,
        bufferEnc: existing.buffer ? encryptTextCt(enc.rck, existing.buffer) : "",
        seq: existing.outputSeq,
        reused: true,
      };
    }
    return {
      shellId: existing.id,
      pty: existing.pty,
      shell: existing.shell,
      cwd: existing.cwd,
      cols: existing.cols,
      rows: existing.rows,
      buffer: existing.buffer,
      seq: existing.outputSeq,
      reused: true,
    };
  }
  bridge.closeActiveShell(reset ? "reset" : "replaced");

  const shell = bridge.resolveInteractiveShell();
  const cwd = (bridge.cwd && fs.existsSync(bridge.cwd) ? bridge.cwd : process.cwd());
  const env = bridge.buildShellEnv();
  const ptySupported = bridge.hasPythonPty();
  const detachedGroup = !ptySupported && bridge.platform !== "win32";
  const shellId = `sh_${crypto.randomBytes(6).toString("hex")}`;

  let proc: any;
  if (ptySupported) {
    proc = spawn("python3", ["-u", "-c", PY_PTY_SCRIPT, String(cols), String(rows), shell, "-i"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
  } else if (bridge.platform === "win32") {
    proc = spawn(shell, ["-NoLogo"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } else {
    proc = spawn(shell, ["-i"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  }

  const state: ActiveShellState = {
    id: shellId,
    roomId: bridge.roomId,
    shell,
    cwd,
    pty: ptySupported,
    detachedGroup,
    encrypted: roomEncrypted,
    cols,
    rows,
    proc,
    buffer: "",
    outputSeq: 0,
    closed: false,
    coalesceText: "",
    coalesceTimer: null,
    flush: () => {},
  };
  bridge.activeShell = state;

  const flush = () => {
    if (state.coalesceTimer) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = null;
    }
    if (!state.coalesceText) return;
    const chunk = state.coalesceText;
    state.coalesceText = "";
    const curRoomEnc = bridge.isRoomEncrypted(state.roomId);
    if (state.encrypted || curRoomEnc) {
      if (!state.encrypted) {
        if (bridge.activeShell === state) bridge.closeActiveShell("room_encrypted");
        return;
      }
      const curEnc = bridge.encEntry(state.roomId);
      if (!curEnc) {
        // Room has no usable RCK (e.g. key_stale): never emit plaintext.
        return;
      }
      if (bridge.roomId === state.roomId && !bridge.closing) {
        state.outputSeq += 1;
        bridge.send(
          {
            type: "event",
            room: state.roomId,
            event: {
              type: "shell_output",
              shellId: state.id,
              seq: state.outputSeq,
              enc: 1,
              ct: encryptTextCt(curEnc.rck, chunk),
            },
          },
          { essential: false },
        );
      }
      return;
    }
    if (bridge.roomId === state.roomId && !bridge.closing) {
      state.outputSeq += 1;
      bridge.send(
        { type: "event", room: state.roomId, event: { type: "shell_output", shellId: state.id, data: chunk, seq: state.outputSeq } },
        { essential: false },
      );
    }
  };
  state.flush = flush;
  const pushChunk = (text: string) => {
    if (!text || state.closed) return;
    if (!state.encrypted && bridge.isRoomEncrypted(state.roomId)) {
      if (bridge.activeShell === state) bridge.closeActiveShell("room_encrypted");
      return;
    }
    state.buffer += text;
    if (state.buffer.length > SHELL_BUFFER_MAX) {
      state.buffer = state.buffer.slice(-SHELL_BUFFER_MAX);
    }
    state.coalesceText += text;
    if (state.coalesceText.length >= 16384) flush();
    else if (!state.coalesceTimer) state.coalesceTimer = setTimeout(flush, 16);
  };

  const outDec = new StringDecoder("utf8");
  const errDec = new StringDecoder("utf8");
  proc.stdout?.on("data", (chunk: Buffer) => pushChunk(outDec.write(chunk)));
  proc.stderr?.on("data", (chunk: Buffer) => pushChunk(errDec.write(chunk)));
  const ctlPipe = proc.stdio && proc.stdio[3];
  if (ctlPipe && typeof ctlPipe.on === "function") ctlPipe.on("error", () => {});
  proc.stdin?.on("error", () => {});

  let finalized = false;
  const finalize = (code: number | null, signal: string | null) => {
    if (finalized) return;
    finalized = true;
    const curRoomEnc = bridge.isRoomEncrypted(state.roomId);
    if (!curRoomEnc || (state.encrypted && !!bridge.encEntry(state.roomId))) {
      pushChunk(outDec.end());
      pushChunk(errDec.end());
      flush();
    } else {
      if (state.coalesceTimer) {
        clearTimeout(state.coalesceTimer);
        state.coalesceTimer = null;
      }
      state.coalesceText = "";
    }
    const wasActive = bridge.activeShell === state;
    state.closed = true;
    if (wasActive) bridge.activeShell = null;
    if (bridge.roomId === state.roomId && !bridge.closing) {
      bridge.send(
        { type: "event", room: state.roomId, event: { type: "shell_exit", shellId: state.id, code, signal } },
        { essential: true },
      );
    }
  };
  proc.on("close", (code: number | null, signal: string | null) => finalize(typeof code === "number" ? code : null, signal || null));
  proc.on("error", (err: any) => {
    pushChunk(`\r\n[shell error: ${err?.message || err}]\r\n`);
    finalize(-1, null);
  });

  if (roomEncrypted) {
    return {
      shellId: state.id,
      pty: state.pty,
      shell: state.shell,
      cwd: state.cwd,
      cols: state.cols,
      rows: state.rows,
      buffer: "",
      enc: 1,
      bufferEnc: "",
      seq: state.outputSeq,
      reused: false,
    };
  }
  return {
    shellId: state.id,
    pty: state.pty,
    shell: state.shell,
    cwd: state.cwd,
    cols: state.cols,
    rows: state.rows,
    buffer: "",
    seq: state.outputSeq,
    reused: false,
  };
}

export function bridgeCmdShellInput(bridge: any, args: any) {
  const s = bridge.activeShell;
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (!s || s.closed || (sid && sid !== s.id)) {
    throw new RemoteError("not_found", "No active shell session");
  }
  const roomEnc = bridge.isRoomEncrypted(s.roomId) || bridge.isRoomEncrypted(bridge.roomId);
  let data: string;
  if (s.encrypted || roomEnc) {
    if (!s.encrypted) {
      bridge.closeActiveShell("room_encrypted");
      throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
    }
    const enc = bridge.encEntry(s.roomId);
    if (!enc || args?.enc !== 1 || typeof args?.ct !== "string") {
      throw new RemoteError("unsupported", "Encrypted shell requires encrypted input");
    }
    const plain = decryptTextCt(enc.rck, args.ct);
    if (plain === null) {
      throw new RemoteError("bad_args", "Failed to decrypt shell input");
    }
    data = plain;
  } else {
    data = typeof args?.data === "string" ? args.data : "";
  }
  if (!data) return { ok: true };
  if (data.length > SHELL_INPUT_MAX_CHARS) throw new RemoteError("bad_args", "Shell input exceeds maximum chunk size");
  if (!s.proc || !s.proc.stdin || s.proc.stdin.destroyed || !s.proc.stdin.writable) {
    throw new RemoteError("not_found", "Shell stdin is closed");
  }
  s.proc.stdin.write(data);
  return { ok: true };
}

export function bridgeCmdShellResize(bridge: any, args: any) {
  const s = bridge.activeShell;
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (!s || s.closed || (sid && sid !== s.id)) return { ok: false };
  const cols = bridge.clampShellSize(args?.cols, 10, 500, s.cols);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, s.rows);
  bridge.resizeShellProc(s, cols, rows);
  return { ok: true, cols: s.cols, rows: s.rows };
}

export function bridgeCmdShellClose(bridge: any, args: any) {
  const s = bridge.activeShell;
  if (!s) return { ok: true };
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (sid && sid !== s.id) return { ok: true, stale: true };
  bridge.closeActiveShell("client");
  return { ok: true };
}

// ================ [source: extension/src/bridge-dialog.ts] ================
/* ---------------- Dialog observation tap (O1): install / capture / self-check / restore ---------------- */

/** Called on session_start (end of bindSession) and self-heal paths: wraps the 4 dialog methods and the
 *  fire-and-forget observe family on ctx.ui. Methods already carrying TAP_TAG are taken over directly
 *  (wrapped once; closures locate the active Bridge via tapSink). Skipped when hasUI=false.
 *  If wrapping fails (e.g. non-writable property), tapState=failed and UI falls back to ui_prompt signal mode. */
export function bridgeInstallDialogTap(bridge: any) {
  try {
    const ctx: any = bridge.ctx;
    if (!ctx) return;
    try { if (ctx.hasUI === false) return; } catch { return; }
    let ui: any;
    try { ui = ctx.ui; } catch { return; }
    if (!ui || typeof ui !== "object") return;
    tapSink.bridge = bridge;
    const dialogMethods = ["select", "confirm", "input", "editor"];
    const observeMethods = ["notify", "setStatus", "setWidget", "setTitle", "setWorkingMessage", "setWorkingVisible", "setWorkingIndicator", "setHiddenThinkingLabel"];
    for (const name of dialogMethods) {
      const cur = ui[name];
      if (typeof cur !== "function" || (cur as any)[TAP_TAG]) continue;
      const wrapped = makeDialogMethod(ui, cur, name);
      try { ui[name] = wrapped; } catch { continue; }
      if (ui[name] === wrapped && !bridge.tapOriginals.has(name)) bridge.tapOriginals.set(name, cur);
    }
    for (const name of observeMethods) {
      const cur = ui[name];
      if (typeof cur !== "function" || (cur as any)[TAP_TAG]) continue;
      const wrapped = makeObserveMethod(ui, cur, name);
      try { ui[name] = wrapped; } catch { continue; }
      if (ui[name] === wrapped && !bridge.tapOriginals.has(name)) bridge.tapOriginals.set(name, cur);
    }
    bridge.tapUi = ui;
    // Compat mode (PI_REMOTE_ASK_USER=0): a host extension such as pi-ask-user
    // owns the ask_user tool. Its option prompts use ctx.ui.custom(), which the
    // dialog tap cannot observe; while a remote viewer can answer, return
    // undefined so the host takes its own dialog fallback (select/input/confirm)
    // that this tap can hold for the relay. Without a viewer the original custom
    // component runs unchanged.
    if (bridge.askUserRegistrationSkipped && typeof ui.custom === "function" && !(ui.custom as any)[TAP_TAG]) {
      const origCustom = ui.custom;
      const wrappedCustom: any = function (...args: any[]) {
        const b = tapSink.bridge;
        if (b && b.askUserRegistrationSkipped) {
          try {
            if (typeof b.canRemoteAnswerDirect === "function" && b.canRemoteAnswerDirect()) return Promise.resolve(undefined);
          } catch {}
        }
        return origCustom.apply(ui, args);
      };
      wrappedCustom[TAP_TAG] = "customFallback";
      try {
        ui.custom = wrappedCustom;
        if (ui.custom === wrappedCustom && !bridge.tapOriginals.has("custom")) bridge.tapOriginals.set("custom", origCustom);
      } catch {}
    }
    const ready = dialogMethods.every((name) => typeof ui[name] === "function" && !!(ui[name] as any)[TAP_TAG]);
    if (ready) {
      if (bridge.tapState !== "ok") {
        bridge.tapState = "ok";
        bridge.tapMissed = 0;
        log("dialog tap installed (observe mode: dialog contents visible)");
        bridge.emitExtStatus();
      }
    } else if (bridge.tapState === "ok") {
      bridge.tapState = "failed";
      log("dialog tap installation incomplete; fell back to signal mode");
      bridge.emitExtStatus();
    }
  } catch (e: any) {
    log("dialog tap installation failed (ignored; local UI unaffected):", e?.message);
  }
}

/** Restore wrapped methods on session close (only if still tapSink owner, to avoid stripping a newer Bridge's wrap). */
export function bridgeUninstallDialogTap(bridge: any) {
  // Cancel held dialogs first: session is tearing down, do not call original methods or leave dangling promises (runs regardless of ownership)
  try { bridge.releaseAllHeldDialogs("cancel"); } catch {}
  try { if (bridge.reclaimableLocalDialogs) bridge.reclaimableLocalDialogs.clear(); } catch {}
  bridge.localOpenDialogs.clear(); // Clear entries handed back to local along with session close (finding A-5)
  try {
    if (tapSink.bridge !== bridge) return;
    tapSink.bridge = null;
    const ui: any = bridge.tapUi;
    if (ui) {
      for (const [name, orig] of bridge.tapOriginals) {
        try { if ((ui[name] as any) && (ui[name] as any)[TAP_TAG]) ui[name] = orig; } catch {}
      }
    }
    bridge.tapOriginals.clear();
    bridge.tapOpenDialogs.clear();
    bridge.tapState = "off";
  } catch {}
}

/** Dialog method invoked (runs synchronously in wrap): build dialog_open frame and register in open map. Returns dialogId. */
export function bridgeNoteDialogCapture(bridge: any, kind: string, args: any[]): string | null {
  try {
    const id = `dlg-${++bridge.tapSeq}`;
    const startedAt = Date.now();
    bridge.tapOpenDialogs.set(id, startedAt);
    bridge.tapCaptures += 1;
    bridge.tapMissed = 0;
    bridge.tapLastCaptureAt = startedAt;
    if (bridge.tapState === "failed") bridge.tapState = "ok"; // Capture recovery = self-heal
    bridge.emitEvent(buildDialogOpen(kind, args, id, startedAt));
    return id;
  } catch {
    return null;
  }
}

/** Dialog promise settled (via then hook in wrap): emit dialog_close and clear tracking. */
export function bridgeNoteDialogClosed(bridge: any, dialogId: string, outcome: string) {
  try {
    bridge.localOpenDialogs.delete(dialogId); // Clear local-release tracking as well (finding A-5)
    if (!bridge.tapOpenDialogs.delete(dialogId)) return;
    bridge.emitEvent({ type: "dialog_close", dialogId, outcome, at: Date.now() });
  } catch {}
}

/* ---------------- Remote dialog answer takeover (O2): hold / decide / fall back ----------------
 * Design semantics (part 1 section 2): takeover is not a race — when the gate (switch AND viewer online) holds,
 * skip calling the local method and hold the promise for remote resolution; otherwise pass through like O1.
 * Fail-open invariant: tap self-check failure falls back to passthrough; disconnect hands held dialogs back to local;
 * no path may leave the caller's promise hanging forever or silently dropped. */

/** pi's native cancel return value: false for confirm, undefined for all others. */
export function bridgeDialogCancelValue(bridge: any, kind: string): any {
  return kind === "confirm" ? false : undefined;
}

/** Direct remote-answer gate (ask_user / approval gate): does not depend on ctx.ui tap wrapping; active when switch is on, viewers are online, and a room is registered. */
export function bridgeCanRemoteAnswerDirect(bridge: any): boolean {
  return !!(bridge.dialogAnswerEnabled && bridge.dialogGateHasViewers && bridge.roomId);
}

/** When the gate flips true (viewer returns, reconnects, or clicks "Enable web answering" on a read-only card),
 *  seamlessly promote waiting reclaimable local ask_user dialogs into remote answerable cards. */
export function bridgeReclaimLocalDialogs(bridge: any) {
  if (!bridge.canRemoteAnswerDirect()) return;
  if (!bridge.reclaimableLocalDialogs || !bridge.reclaimableLocalDialogs.size) return;
  for (const promote of [...bridge.reclaimableLocalDialogs]) {
    try { promote(); } catch {}
  }
}

/** Dialog entry point (runs synchronously inside wrap): returns a held promise when gated on, else null to fall through.
 *  Held dialogs queue in FIFO order with at most one active (matching single-focus local UI).
 *  Optional onSettle fires exactly once with the settle reason (answered / denied / timeout / aborted / local)
 *  so producers like the approval gate can distinguish explicit refusal from no response. */
export function bridgeBeginDialog(
  bridge: any,
  kind: string,
  args: any[],
  release: () => any,
  onSettle?: (reason: string) => void,
  beginOpts?: { directRemote?: boolean; allowFreeText?: boolean },
): Promise<any> | null {
  if (!bridge.dialogAnswerEnabled || !bridge.dialogGateHasViewers) return null;
  if (!beginOpts?.directRemote && bridge.tapState !== "ok") return null; // Failed self-check falls back to local for O2 tap; direct producers don't rely on tap
  if (!bridge.roomId) return null;
  const opts = kind !== "editor" && args[2] && typeof args[2] === "object" ? args[2] : null;
  const signal = opts ? opts.signal : null;
  if (signal && signal.aborted) return null; // Already-aborted call falls through to original method per pi semantics
  const id = `dlg-${++bridge.tapSeq}`;
  let resolveFn: (value: any) => void = () => {};
  let rejectFn: (err: any) => void = () => {};
  const promise = new Promise<any>((res, rej) => { resolveFn = res; rejectFn = rej; });
  const entry: any = {
    id, kind, args, release,
    resolve: resolveFn, reject: rejectFn,
    settled: false, active: false, startedAt: 0, timer: null,
    signal: signal && typeof signal.addEventListener === "function" ? signal : null,
    onAbort: null,
    onSettle: typeof onSettle === "function" ? onSettle : null,
    allowFreeText: beginOpts?.allowFreeText === true,
  };
  if (entry.signal) {
    entry.onAbort = () => {
      try {
        if (entry.active) bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "aborted");
        else bridge.dropQueuedDialog(entry);
      } catch {}
    };
    try { entry.signal.addEventListener("abort", entry.onAbort, { once: true }); } catch { entry.onAbort = null; }
  }
  bridge.dialogHeld.set(id, entry);
  if (bridge.dialogActiveId) bridge.dialogHeldQueue.push(id);
  else bridge.activateHeldDialog(entry);
  return promise;
}

/** Activate the head queued dialog as answerable: track it in tapOpenDialogs (same ledger as O1 captures for
 *  self-check freshness and Host diag open count), emit dialog_open with answerable:true, and start the timeout timer. */
export function bridgeActivateHeldDialog(bridge: any, entry: any) {
  entry.active = true;
  bridge.dialogActiveId = entry.id;
  entry.startedAt = Date.now();
  bridge.tapOpenDialogs.set(entry.id, entry.startedAt);
  bridge.tapCaptures += 1;
  bridge.tapMissed = 0;
  bridge.tapLastCaptureAt = entry.startedAt;
  const open = buildDialogOpen(entry.kind, entry.args, entry.id, entry.startedAt);
  open.answerable = true;
  // Timeout is enforced by the bridge: opts.timeout wins, otherwise use protocol's bridge cap;
  // write the fallback back onto the frame so viewer countdowns and reconnect remaining-time math share one source.
  const limit = (PROTOCOL.limits as any).dialogAnswerTimeoutMs;
  const ms = typeof open.timeout === "number" && open.timeout > 0
    ? open.timeout
    : (typeof limit === "number" && limit > 0 ? limit : 120000);
  if (typeof open.timeout !== "number") open.timeout = ms;
  bridge.emitEvent(open);
  entry.timer = setTimeout(() => {
    try { bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "timeout"); } catch {}
  }, ms);
  // Do NOT unref: this timer resolves the host's held promise and is required for correctness, not housekeeping.
  // Unref'ing it would let an otherwise idle process exit with a permanently unsettled dialog.
}

export function bridgeActivateNextHeldDialog(bridge: any) {
  if (bridge.dialogActiveId) return;
  while (bridge.dialogHeldQueue.length) {
    const id = bridge.dialogHeldQueue.shift() as string;
    const next = bridge.dialogHeld.get(id);
    if (!next || next.settled) continue;
    bridge.activateHeldDialog(next);
    return;
  }
}

/** Fire an entry's optional settle-reason hook exactly once (the entry's
 *  settled flag already guarantees a single settle path runs). Hook
 *  errors never disturb the settle itself. */
export function bridgeFireDialogSettle(bridge: any, entry: any, reason: string) {
  const hook = entry.onSettle;
  entry.onSettle = null;
  if (typeof hook === "function") {
    try { hook(reason); } catch {}
  }
}

/** Single settle exit for held dialogs: resolve + (if activated) emit dialog_close{reason,note?} + activate next.
 *  note rides only in the close frame for broadcast display, never in the resolved value. */
export function bridgeSettleHeldDialog(bridge: any, entry: any, value: any, reason: string, note?: string, noteEnc?: string) {
  if (entry.settled) return;
  entry.settled = true;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
  bridge.dialogHeld.delete(entry.id);
  const qi = bridge.dialogHeldQueue.indexOf(entry.id);
  if (qi >= 0) bridge.dialogHeldQueue.splice(qi, 1);
  const wasActive = bridge.dialogActiveId === entry.id;
  if (wasActive) bridge.dialogActiveId = null;
  if (entry.active) {
    bridge.tapOpenDialogs.delete(entry.id);
    const close: any = { type: "dialog_close", dialogId: entry.id, outcome: "resolved", reason, at: Date.now() };
    // (b+) a sealed answer's deny reason rides as noteEnc: the bare ct
    // string the answering viewer sent, passed through unopened (the
    // bridge never reads the note) instead of any plaintext note.
    if (typeof noteEnc === "string" && noteEnc) close.noteEnc = noteEnc;
    else if (typeof note === "string" && note) close.note = note.slice(0, (PROTOCOL.limits as any).dialogNoteMax || 500);
    bridge.emitEvent(close);
  }
  bridge.fireDialogSettle(entry, reason);
  entry.resolve(value);
  if (wasActive) bridge.activateNextHeldDialog();
}

/** Queued dialog aborted before activation: emit no frame and silently resolve with cancel value. */
export function bridgeDropQueuedDialog(bridge: any, entry: any) {
  if (entry.settled) return;
  entry.settled = true;
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
  bridge.dialogHeld.delete(entry.id);
  const qi = bridge.dialogHeldQueue.indexOf(entry.id);
  if (qi >= 0) bridge.dialogHeldQueue.splice(qi, 1);
  bridge.fireDialogSettle(entry, "aborted");
  entry.resolve(bridge.dialogCancelValue(entry.kind));
}

/** Map remote answer to resolve value matching pi semantics. Returns { ok:false } for invalid shapes. */
export function bridgeDialogAnswerValue(bridge: any, entry: any, msg: any): { ok: boolean; value?: any } {
  const action = typeof msg.action === "string" ? msg.action : "";
  if (action === "deny") return { ok: true, value: bridge.dialogCancelValue(entry.kind) };
  if (entry.kind === "confirm") {
    return action === "allow" ? { ok: true, value: true } : { ok: false };
  }
  if (entry.kind === "multiselect") {
    // Multiselect (G3): answer carries a values array (mutually exclusive with value); filter forged options, dedupe, and enforce min/maxSelect (bad_args leaves dialog unsettled).
    if (action !== "submit") return { ok: false };
    const options = Array.isArray(entry.args[1]) ? entry.args[1].map((v: any) => String(v ?? "")) : [];
    const mopts = entry.args[2] && typeof entry.args[2] === "object" ? entry.args[2] : {};
    const range = multiSelectRange(options.length, mopts.minSelect, mopts.maxSelect);
    const verdict = validateMultiValues(options, msg.values, range.min, range.max);
    return verdict.ok ? { ok: true, value: verdict.values } : { ok: false };
  }
  if (action !== "submit") return { ok: false };
  const value = msg.value;
  if (typeof value !== "string") return { ok: false };
  if (entry.kind === "select") {
    const options = Array.isArray(entry.args[1]) ? entry.args[1].map((v: any) => String(v ?? "")) : [];
    if (options.includes(value)) return { ok: true, value };
    // Free-text-enabled ask_user single select: allow web clients to submit custom answers directly without a second input dialog
    if (entry.allowFreeText && value.trim()) {
      return { ok: true, value: { __askLocalFreeText: value.trim() } };
    }
    return { ok: false };
  }
  return { ok: true, value };
}

/** (b+) interaction-text seal context (crypto.dialog): non-null only
 *  when this room is the confirmed encrypted room AND the relay declared
 *  crypto.dialog in auth_result. encEntry already gates on content
 *  readiness (key auth + relay crypto.content + held ACK); anything less
 *  and interaction frames go out byte-identical to before (b+). */
export function bridgeDialogSealContext(bridge: any): { entry: any; ack: Buffer } | null {
  if (!bridge.relayCaps || !bridge.relayCaps.has("crypto.dialog")) return null;
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !entry.rck) return null;
  const ack = bridge.accountAck();
  if (!ack) return null;
  return { entry, ack };
}

/** True while the loaded key file carries a content key that failed
 *  the load-time 32-byte validation (parseDeviceKeyData). Such a fault
 *  can only heal by fixing the file and reloading, never at runtime. */
export function bridgeSealKeyFileInvalid(bridge: any): boolean {
  return !!(bridge.deviceKey && Array.isArray(bridge.deviceKey.invalidContentKeys) && bridge.deviceKey.invalidContentKeys.length);
}

/** D-5: surface a malformed content key found at load time. One loud
 *  error-level log line plus a diagnostics-ring entry; the fault also
 *  stays readable in get_host_diag (seal block) for as long as the
 *  loaded key carries the bad entries. */
export function bridgeNoteSealKeyFileFault(bridge: any) {
  if (!bridge.sealKeyFileInvalid()) return;
  const bad = bridge.deviceKey.invalidContentKeys as { account: string; slot: string; bytes: number }[];
  const parts = bad.map((b) => "account " + b.account + " " + (b.slot === "prev" ? "previous" : "current") + " content key " + (b.bytes < 0 ? "cannot be base64-decoded" : "decoded to " + b.bytes + " bytes (expected 32 bytes)"));
  bridge.sealKeyFault = "Invalid content key in device key file: " + parts.join("; ");
  bridge.sealFaultAnnounced = true;
  log("Error: " + bridge.sealKeyFault + ". Dialog text for affected accounts cannot be sealed: dialogs in encrypted rooms will show structure only with no body (fail-closed; never sends plaintext). Re-pair or regenerate the device key file and restart the extension; see the seal section of get_host_diag.");
  try { recordDiagError(bridge.sealKeyFault); } catch {}
}

/** D-5: record a runtime seal/open failure. The first failure of an
 *  episode is announced loudly (error-level log + diagnostics ring);
 *  repeats only bump the counter -- before D-5 every failed message
 *  wrote its own log line (438 lines over three days on one rig) and
 *  the fault still went unnoticed. The frame fallback itself is
 *  unchanged: textless, fail-closed. */
export function bridgeNoteSealFailure(bridge: any, what: string, err?: any) {
  bridge.sealFailures += 1;
  const detail = err instanceof Error ? err.message : err ? String(err) : "";
  if (detail) bridge.sealLastError = detail;
  if (!bridge.sealKeyFault) {
    bridge.sealKeyFault = "Failed to seal dialog text (" + what + ")" + (detail ? ": " + detail : "");
  }
  if (!bridge.sealFaultAnnounced) {
    bridge.sealFaultAnnounced = true;
    log("Error: Failed to seal dialog text (" + what + "): " + (detail || "Unknown error") + ". Dialogs in encrypted rooms will show structure only with no body (fail-closed; never sends plaintext). Check content keys in the device key file, or re-pair/regenerate the device key and restart the extension. Subsequent failures only increment the counter; see the seal section of get_host_diag.");
    try { recordDiagError(bridge.sealKeyFault); } catch {}
  }
}

/** D-5: a successful seal/open ends a runtime fault episode. A fault
 *  sourced from the key file itself stands until reload (see
 *  sealKeyFileInvalid), so only runtime faults clear here. */
export function bridgeNoteSealSuccess(bridge: any) {
  if (bridge.sealFaultAnnounced && !bridge.sealKeyFileInvalid()) {
    log("Dialog text sealing recovered");
    bridge.sealKeyFault = null;
  }
  if (!bridge.sealKeyFileInvalid()) bridge.sealFaultAnnounced = false;
}

/** (b+) seal one outgoing interaction frame (crypto.dialog, design
 *  section 3.1). The single out-gate in emitEventNow covers every
 *  producer -- tap capture, held-dialog activation, ask_user, the
 *  approval gate, local-fallback republication -- because all of them
 *  emit through emitEvent. Only a copy is sealed: held entries and
 *  local dialogs keep their plaintext args untouched. Seal failure
 *  never falls back to plaintext: once the seal conditions hold, a
 *  frame whose seal throws goes out textless -- structure fields
 *  kept, every text field dropped, no sealed field attached -- and
 *  the failure is recorded through noteSealFailure (D-5: first
 *  failure of an episode is announced loudly, repeats only count).
 *  Plaintext only ever leaves when the seal conditions
 *  themselves do not hold (see dialogSealContext). */
export function bridgeSealInteractionEvent(bridge: any, ev: any): any {
  if (!ev || typeof ev !== "object") return ev;
  const type = ev.type;
  if (type !== "dialog_open" && type !== "ui_prompt_start" && type !== "ui_prompt_end" && type !== "ext_notify") return ev;
  const ctx = bridge.dialogSealContext();
  if (!ctx) return ev;
  try {
    if (type === "dialog_open") {
      // Pack order follows buildDialogOpen's own field order.
      const pack: any = {};
      for (const f of ["title", "options", "message", "placeholder", "prefill"]) {
        if (ev[f] !== undefined) pack[f] = ev[f];
      }
      if (!Object.keys(pack).length) return ev;
      const out: any = { ...ev };
      out.textEnc = { enc: 1, ct: encryptTextCt(ctx.entry.rck, JSON.stringify(pack)) };
      if (typeof ev.title === "string" && ev.title) out.titleEnc = encryptAckText(ctx.ack, ev.title);
      for (const f of ["title", "options", "message", "placeholder", "prefill"]) delete out[f];
      bridge.noteSealSuccess();
      return out;
    }
    if (type === "ext_notify") {
      if (typeof ev.message !== "string" || !ev.message) return ev;
      const out: any = { ...ev, messageEnc: { enc: 1, ct: encryptTextCt(ctx.entry.rck, ev.message) } };
      delete out.message;
      bridge.noteSealSuccess();
      return out;
    }
    // ui_prompt_start / ui_prompt_end: both frames carry the title
    // (INVENTORY 7.5), so both are sealed the same way.
    if (typeof ev.title !== "string" || !ev.title) return ev;
    const out: any = { ...ev, titleEnc: encryptAckText(ctx.ack, ev.title) };
    delete out.title;
    bridge.noteSealSuccess();
    return out;
  } catch (err) {
    // Seal conditions held but sealing threw: the encryption promise
    // must not be silently broken by one runtime error, so the frame
    // goes out textless (structure only, no text, no *Enc fields).
    bridge.noteSealFailure(type, err);
    const out: any = { ...ev };
    if (type === "dialog_open") {
      for (const f of ["title", "options", "message", "placeholder", "prefill"]) delete out[f];
    } else if (type === "ext_notify") {
      delete out.message;
    } else {
      delete out.title;
    }
    delete out.textEnc;
    delete out.titleEnc;
    delete out.messageEnc;
    return out;
  }
}

/** (b+) open a sealed answer frame (crypto.dialog, design section
 *  3.4): valueEnc/valuesEnc are opened with this room's RCK and
 *  rewritten to the plaintext shape dialogAnswerValue already
 *  adjudicates. Both wire spellings carry the same AES-256-GCM
 *  ciphertext and are accepted -- the {enc:1, ct} envelope and the
 *  bare ct string. noteEnc is deliberately NOT opened here: it passes
 *  through to dialog_close verbatim (design section 2.3). A frame
 *  whose sealed fields fail to open, or that mixes plaintext answer
 *  fields with sealed ones, is rejected whole: the caller replies
 *  bad_args and ciphertext never reaches pi as a value. */
export function bridgeOpenSealedAnswer(bridge: any, msg: any): { ok: boolean; msg?: any } {
  if (msg.valueEnc === undefined && msg.valuesEnc === undefined && msg.noteEnc === undefined) return { ok: true, msg };
  if (msg.value !== undefined || msg.values !== undefined || msg.note !== undefined) return { ok: false };
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !entry.rck) return { ok: false };
  const openField = (field: any): string | null => {
    const ct = typeof field === "string"
      ? field
      : field && typeof field === "object" && field.enc === 1 && typeof field.ct === "string" ? field.ct : null;
    return ct ? decryptTextCt(entry.rck, ct) : null;
  };
  const out: any = { ...msg };
  let openedAny = false;
  if (msg.valueEnc !== undefined) {
    const value = openField(msg.valueEnc);
    // D-5: a present sealed field that will not open is a key-side
    // fault (wrong/stale room key), distinct from a malformed frame;
    // count it on the seal-health surface. The rejection itself is
    // unchanged (bad_args, dialog stays answerable).
    if (value === null) { bridge.noteSealFailure("dialog_answer", "sealed answer field failed to open"); return { ok: false }; }
    out.value = value;
    delete out.valueEnc;
    openedAny = true;
  }
  if (msg.valuesEnc !== undefined) {
    const raw = openField(msg.valuesEnc);
    if (raw === null) { bridge.noteSealFailure("dialog_answer", "sealed answer field failed to open"); return { ok: false }; }
    let parsed: any = null;
    try { parsed = JSON.parse(raw); } catch { return { ok: false }; }
    if (!Array.isArray(parsed)) return { ok: false };
    out.values = parsed.map((v: any) => String(v ?? ""));
    delete out.valuesEnc;
    openedAny = true;
  }
  if (openedAny) bridge.noteSealSuccess();
  return { ok: true, msg: out };
}

/** Handle dialog_answer forwarded by relay (first answer wins): only the currently active dialog can be resolved;
 *  late / queued / unknown ids reply dialog_gone; invalid shapes reply bad_args (dialog remains answerable).
 *  Acknowledgements go out as dialog_answer_result frames matched by aid. */
export function bridgeNoteDialogAnswer(bridge: any, msg: any) {
  const aid = typeof msg.aid === "string" ? msg.aid : "";
  const dialogId = typeof msg.dialogId === "string" ? msg.dialogId : "";
  const reply = (ok: boolean, code?: string) => {
    if (!aid) return;
    const frame: any = { type: "dialog_answer_result", aid, dialogId, ok };
    if (!ok && code) frame.code = code;
    try { bridge.send(frame); } catch {}
  };
  try {
    const entry = dialogId ? bridge.dialogHeld.get(dialogId) : null;
    if (!entry || entry.settled || !entry.active || bridge.dialogActiveId !== dialogId) {
      reply(false, "dialog_gone");
      return;
    }
    // (b+) a sealed answer is opened with the room RCK before
    // adjudication; a failed open rejects as bad_args and the dialog
    // stays answerable (same posture as an out-of-range value).
    const opened = bridge.openSealedAnswer(msg);
    if (!opened.ok) {
      log("sealed dialog answer failed to open; rejected as bad_args:", dialogId);
      reply(false, "bad_args");
      return;
    }
    const answer = opened.msg;
    const verdict = bridge.dialogAnswerValue(entry, answer);
    if (!verdict.ok) {
      reply(false, "bad_args");
      return;
    }
    const isDeny = answer.action === "deny";
    // (b+) the deny reason follows the question's form: a sealed
    // answer's noteEnc is normalized to the bare ct string and passed
    // through to dialog_close unopened; a plaintext note keeps the
    // existing clamp-and-carry path, and only when no noteEnc exists.
    const rawNoteEnc = isDeny ? answer.noteEnc : undefined;
    const noteEnc = typeof rawNoteEnc === "string" && rawNoteEnc
      ? rawNoteEnc
      : rawNoteEnc && typeof rawNoteEnc === "object" && rawNoteEnc.enc === 1 && typeof rawNoteEnc.ct === "string" && rawNoteEnc.ct
        ? rawNoteEnc.ct
        : undefined;
    const note = !noteEnc && isDeny && typeof answer.note === "string" && answer.note
      ? answer.note.slice(0, (PROTOCOL.limits as any).dialogNoteMax || 500)
      : undefined;
    bridge.settleHeldDialog(entry, verdict.value, isDeny ? "denied" : "answered", note, noteEnc);
    reply(true);
  } catch {
    reply(false, "dialog_gone");
  }
}

/* ---------------- G1 ask_user: switch / activation / execution ---------------- */

/** Check whether another extension already registered an ask_user tool (e.g. pi-ask): if so, keep ours inactive (section 3.4).
 *  Decided only via sourceInfo.path; if missing, treat as ours to avoid false suppression. */
export function bridgeForeignAskUserPresent(bridge: any): boolean {
  try {
    const all = bridge.pi && typeof bridge.pi.getAllTools === "function" ? bridge.pi.getAllTools() : [];
    if (!Array.isArray(all)) return false;
    return all.some((t: any) => {
      if (!t || t.name !== ASK_USER_TOOL_NAME) return false;
      const p = t.sourceInfo && typeof t.sourceInfo.path === "string" ? t.sourceInfo.path : "";
      return p !== "" && !p.includes("pi-remote-sync");
    });
  } catch { return false; }
}

/** Sync ask_user into/out of active tools according to switch, conflict check, and registration status. Idempotent. */
export function bridgeSyncAskUserActivation(bridge: any) {
  const pi = bridge.pi;
  if (!pi || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  // Our own ask_user is absent from the registry (skipped via env or host rejected
  // registration). The name in the active set belongs to a foreign tool (if any),
  // so never touch its membership.
  if (bridge.askUserRegistrationSkipped || bridge.askUserRegisterFailed) return;
  let active: string[] = [];
  try { active = pi.getActiveTools() || []; } catch { return; }
  if (!Array.isArray(active)) return;
  const has = active.includes(ASK_USER_TOOL_NAME);
  const remove = () => { try { pi.setActiveTools(active.filter((t: string) => t !== ASK_USER_TOOL_NAME)); } catch {} };
  if (!bridge.askUserEnabled) {
    if (has) remove();
    return;
  }
  if (bridge.foreignAskUserPresent()) {
    if (!bridge._askConflictLogged) {
      bridge._askConflictLogged = true;
      log("Detected another extension registering ask_user: keeping this extension's ask_user inactive (disable the other extension to use ours)");
    }
    return;
  }
  if (!has) {
    try { pi.setActiveTools([...active, ASK_USER_TOOL_NAME]); } catch (e: any) { log("Failed to activate ask_user:", e?.message); }
  }
}

/** Apply ask_user switch (ask_user_switch frame): in-memory only, resets to env default on restart. */
export function bridgeSetAskUserEnabled(bridge: any, enabled: boolean) {
  if (bridge.askUserRegistrationSkipped || bridge.askUserRegisterFailed) {
    if (bridge.askUserEnabled) {
      bridge.askUserEnabled = false;
      try { bridge.emitExtStatus(); } catch {}
    }
    return;
  }
  const on = enabled === true;
  if (on !== bridge.askUserEnabled) {
    bridge.askUserEnabled = on;
    log("ask_user tool:", on ? "on" : "off");
    // The device truth changed: re-emit the snapshot so viewers align
    // their switch display with the device (same rule as setApprovalGate).
    try { bridge.emitExtStatus(); } catch {}
  }
  bridge.syncAskUserActivation();
}

const ASK_RECLAIM = Symbol("ask_reclaim");
const MAX_ASK_RECLAIMS = 20;

function remainingAskOpts(opts: any, deadline: number, reclaimCount: number): any | null {
  if (reclaimCount === 0) return opts;
  const next: any = opts && typeof opts === "object" ? { ...opts } : {};
  if (deadline > 0) {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    next.timeout = left;
  }
  return next;
}

/** Run a reclaimable local dialog: attach a child AbortController and register with bridge.reclaimableLocalDialogs.
 *  If a viewer returns or enables web answering during the wait, bridgeReclaimLocalDialogs aborts the local picker;
 *  returns ASK_RECLAIM only when canceled for promotion with no real answer so the outer loop seamlessly switches back to remote hold. */
async function runReclaimableLocal(
  bridge: any,
  curOpts: any,
  runLocal: (localOpts: any) => Promise<any>,
): Promise<any> {
  const callerSignal = curOpts && typeof curOpts === "object" ? curOpts.signal : null;
  if (callerSignal && callerSignal.aborted) return undefined;
  const promoteAc = typeof AbortController === "function" ? new AbortController() : null;
  let onCallerAbort: (() => void) | null = null;
  if (promoteAc && callerSignal && typeof callerSignal.addEventListener === "function") {
    onCallerAbort = () => { try { promoteAc.abort(); } catch {} };
    try { callerSignal.addEventListener("abort", onCallerAbort, { once: true }); } catch { onCallerAbort = null; }
  }
  let promoted = false;
  let settled = false;
  const promote = () => {
    if (settled || promoted || !promoteAc) return;
    if (!bridge.canRemoteAnswerDirect()) return;
    if (callerSignal && callerSignal.aborted) return;
    promoted = true;
    try { promoteAc.abort(); } catch {}
  };
  if (promoteAc && bridge.reclaimableLocalDialogs) {
    bridge.reclaimableLocalDialogs.add(promote);
  }
  const localOpts = promoteAc
    ? { ...(curOpts && typeof curOpts === "object" ? curOpts : {}), signal: promoteAc.signal }
    : curOpts;
  try {
    const result = await runLocal(localOpts);
    if (promoted && !(callerSignal && callerSignal.aborted) && result === undefined) {
      return ASK_RECLAIM;
    }
    return result;
  } finally {
    settled = true;
    if (bridge.reclaimableLocalDialogs) bridge.reclaimableLocalDialogs.delete(promote);
    if (callerSignal && onCallerAbort) {
      try { callerSignal.removeEventListener("abort", onCallerAbort); } catch {}
    }
  }
}

/** ask_user tool body (sections 3.2/3.3): routes all question types through direct remote hold + local fallback (including headless remote answering and hot reclaim).
 *  Cancel/timeout/error always normalize to an unanswered result and never throw (throwing makes models misdiagnose a tool failure and retry). */
export async function bridgeExecuteAskUser(bridge: any, params: any, ctx: any, signal?: any): Promise<any> {
  const p = params && typeof params === "object" ? params : {};
  const question = typeof p.question === "string" ? p.question.trim() : "";
  if (!question) return askResultError("ask_user requires a non-empty question parameter. Please ask again.");
  const hasUi = !!(ctx && ctx.hasUI !== false && ctx.ui);
  if (!hasUi && !bridge.canRemoteAnswerDirect()) return askResultUnanswered("no_ui");
  const ui = hasUi ? ctx.ui : null;
  const title = question.slice(0, PROTOCOL.limits.dialogTitleMax);
  const opts: any = {};
  const timeout = askTimeoutMs(p.timeoutSec);
  if (timeout) opts.timeout = timeout;
  if (signal) opts.signal = signal;
  try {
    if (p.kind === "confirm") {
      const ok = await bridge.askConfirmHeldOrLocal(ui, title, typeof p.detail === "string" ? p.detail : "", opts);
      return askResultOk(ok ? "Yes" : "No", "confirm");
    }
    if (Array.isArray(p.options) && p.options.length) {
      const v = validateAskOptions(p.options);
      if (!v.ok) return askResultError(v.error);
      if (p.multi === true) return await bridge.executeAskMulti(title, v.options, p, ui, opts);
      const { display, recAt, sentinelAt } = prepareAskOptions(v.options, typeof p.recommended === "number" ? p.recommended : -1, p.allowFreeText !== false);
      const picked = await bridge.askSelectHeldOrLocal(ui, ctx, title, display, opts, sentinelAt >= 0);
      if (picked === undefined) return askResultUnanswered();
      if (isAskLocalFreeText(picked)) return askResultOk(picked.__askLocalFreeText, "select+input");
      if (sentinelAt >= 0 && picked === display[sentinelAt]) {
        // Sentinel free-text option: follow with a second-stage input; cancel/blank cancels the whole question
        const text = await bridge.askInputHeldOrLocal(ui, title, typeof p.placeholder === "string" ? p.placeholder : undefined, opts);
        if (typeof text !== "string" || !text.trim()) return askResultUnanswered();
        return askResultOk(text, "select+input");
      }
      // Restore raw option text (strip "(Recommended)" marker) when the recommended option is picked
      return askResultOk(recAt >= 0 && picked === display[recAt] ? v.options[recAt] : picked, "select");
    }
    const text = await bridge.askInputHeldOrLocal(ui, title, typeof p.placeholder === "string" ? p.placeholder : undefined, opts);
    if (typeof text !== "string" || !text.trim()) return askResultUnanswered();
    return askResultOk(text, "input");
  } catch (e: any) {
    log("ask_user dialog error (treated as unanswered):", e?.message);
    return askResultUnanswered();
  }
}

/** Confirmation channel for ask_user: direct beginDialog (supports headless remote answering), falling back to original local confirm (avoids double capture). */
export async function bridgeAskConfirmHeldOrLocal(bridge: any, ui: any, title: string, detail: string, opts: any): Promise<boolean> {
  const localConfirm = () => {
    if (!ui) return Promise.resolve(false);
    const orig = bridge.tapOriginals.get("confirm");
    if (typeof orig === "function") return orig.apply(ui, [title, detail, opts]);
    return ui.confirm(title, detail, opts);
  };
  const held = bridge.beginDialog("confirm", [title, detail, opts], localConfirm, undefined, { directRemote: true });
  if (held) return (await held) === true;
  if (!ui) return false;
  const capId = bridge.noteDialogCapture("confirm", [title, detail, opts]);
  let outcome = "resolved";
  try {
    return (await localConfirm()) === true;
  } catch (e) {
    outcome = "error";
    throw e;
  } finally {
    if (capId) bridge.noteDialogClosed(capId, outcome);
  }
}

/** Free-text input channel for ask_user (shared by direct prompts and sentinel second stage): direct beginDialog + reclaimable local fallback. */
export async function bridgeAskInputHeldOrLocal(bridge: any, ui: any, title: string, placeholder: string | undefined, opts: any): Promise<any> {
  const deadline = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? Date.now() + opts.timeout : 0;
  for (let reclaims = 0; reclaims <= MAX_ASK_RECLAIMS; reclaims++) {
    const curOpts = remainingAskOpts(opts, deadline, reclaims);
    if (!curOpts) return undefined;
    const localInput = () => {
      if (!ui) return Promise.resolve(undefined);
      return runReclaimableLocal(bridge, curOpts, (localOpts) => {
        const orig = bridge.tapOriginals.get("input");
        if (typeof orig === "function") return Promise.resolve(orig.apply(ui, [title, placeholder, localOpts]));
        return Promise.resolve(ui.input(title, placeholder, localOpts));
      });
    };
    const held = bridge.beginDialog("input", [title, placeholder, curOpts], localInput, undefined, { directRemote: true });
    if (held) {
      const res = await held;
      if (res === ASK_RECLAIM) continue;
      return res;
    }
    if (!ui) return undefined;
    const capId = bridge.noteDialogCapture("input", [title, placeholder, curOpts]);
    let outcome = "resolved";
    try {
      const res = await localInput();
      if (res === ASK_RECLAIM) continue;
      return res;
    } catch (e) {
      outcome = "error";
      throw e;
    } finally {
      if (capId) bridge.noteDialogClosed(capId, outcome);
    }
  }
  return undefined;
}

/** Single-select channel for ask_user (A-1): mirrors multiselect — register held dialog first
 *  (when gated on, resolved remotely and sentinel still triggers second-stage input);
 *  otherwise render locally via askSelectLocal (with reclaimable AbortSignal) so returning viewers promote it seamlessly. */
export async function bridgeAskSelectHeldOrLocal(bridge: any, ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> {
  const deadline = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? Date.now() + opts.timeout : 0;
  for (let reclaims = 0; reclaims <= MAX_ASK_RECLAIMS; reclaims++) {
    const curOpts = remainingAskOpts(opts, deadline, reclaims);
    if (!curOpts) return undefined;
    const localSelect = () => {
      if (!ui) return Promise.resolve(undefined);
      return runReclaimableLocal(bridge, curOpts, (localOpts) =>
        bridge.askSelectLocal(ui, ctx, title, display, localOpts, allowFreeText));
    };
    const held = bridge.beginDialog("select", [title, display, curOpts], localSelect, undefined, { directRemote: true, allowFreeText });
    if (held) {
      const res = await held;
      if (res === ASK_RECLAIM) continue;
      return res;
    }
    if (!ui) return undefined;
    // Same bookkeeping the wrap does for a local dialog (its capture call
    // is also the tap self-check's heal path), so this stays unconditional.
    const capId = bridge.noteDialogCapture("select", [title, display, curOpts]);
    let outcome = "resolved";
    try {
      const res = await localSelect();
      if (res === ASK_RECLAIM) continue;
      return res;
    } catch (e) {
      outcome = "error";
      throw e;
    } finally {
      if (capId) bridge.noteDialogClosed(capId, outcome);
    }
  }
  return undefined;
}

/** Local terminal renderer for ask_user single-select (A-1): uses the safe custom picker when TUI + ui.custom are available —
 *  typing goes into a buffer and Enter confirms only when the buffer is empty, avoiding accidental selection of the first option.
 *  Falls back to the host's original select elsewhere (or if the host silently swallows ui.custom without settling). */
export async function bridgeAskSelectLocal(bridge: any, ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> {
  const canCustom = !!ctx && (ctx as any).mode === "tui" && !!ui && typeof ui.custom === "function";
  if (canCustom) {
    let doneCalled = false;
    try {
      const factory = askSelectComponentFactory(title, display, opts, allowFreeText);
      const result = await ui.custom((tui: any, theme: any, kb: any, done: (v: any) => void) =>
        factory(tui, theme, kb, (v: any) => { doneCalled = true; done(v); }));
      if (doneCalled) return result;
      log("ask_user custom local picker did not render (host skipped it); falling back to host select");
    } catch (e: any) {
      log("ask_user custom local picker threw; falling back to host select:", e?.message);
    }
  }
  const orig = bridge.tapOriginals.get("select");
  if (typeof orig === "function") return orig.apply(ui, [title, display, opts]);
  return ui.select(title, display, opts);
}

/** Multi-select mode for ask_user (section 5 route B): pi has no native multi-select dialog and custom() isn't transportable,
 *  so register a kind=multiselect held dialog (reusing hold/queue/timeout/settle with string[] resolve domain).
 *  Falls back to askMultiLocalFallback when ungated or released back to local; restores raw option labels from display strings.
 *  Cancel/timeout/below-minSelect always normalize to unanswered without throwing. */
export async function bridgeExecuteAskMulti(bridge: any, title: string, options: string[], p: any, ui: any, opts: any): Promise<any> {
  const { display, recAt } = prepareAskOptions(options, typeof p.recommended === "number" ? p.recommended : -1, false);
  const range = multiSelectRange(display.length, p.minSelect, p.maxSelect);
  const mopts: any = { minSelect: range.min, maxSelect: range.max };
  if (opts && typeof opts.timeout === "number") mopts.timeout = opts.timeout;
  if (opts && opts.signal) mopts.signal = opts.signal;
  const release = () => bridge.askMultiLocalFallback(ui, title, display, range.max, opts);
  let picked: any;
  try {
    const held = bridge.beginDialog("multiselect", [title, display, mopts], release, undefined, { directRemote: true });
    picked = held ? await held : await release();
  } catch (e: any) {
    log("ask_user multiselect dialog error (treated as unanswered):", e?.message);
    return askResultUnanswered();
  }
  if (!Array.isArray(picked)) return askResultUnanswered();
  const verdict = validateMultiValues(display, picked, range.min, range.max);
  if (!verdict.ok) return askResultUnanswered();
  const answers = verdict.values.map((v) => (recAt >= 0 && v === display[recAt] ? options[recAt] : v));
  return askResultMultiOk(answers);
}

/** Local fallback for multi-select (section 5): sequential confirm prompts asking `Select "<option>"?` until maxSelect is reached.
 *  Uses confirm instead of custom() so it works in both TUI and RPC modes and flows through tap; false cannot distinguish decline
 *  from cancel/timeout, so it treats false as skip and validates minSelect at the end. Returns display option strings. */
export async function bridgeAskMultiLocalFallback(bridge: any, ui: any, title: string, display: string[], max: number, opts: any): Promise<string[]> {
  if (!ui || typeof ui.confirm !== "function") return [];
  const picked: string[] = [];
  for (const option of display) {
    if (picked.length >= max) break;
    let yes = false;
    try { yes = (await ui.confirm(title, `Select "${option}"?`, opts)) === true; } catch { yes = false; }
    if (yes) picked.push(option);
  }
  return picked;
}

/* ---------------- G2 Tool approval gate: switch / decision ---------------- */

/** Apply approval gate switch (approval_gate_switch frame): in-memory only; update tier/tools only when valid. */
export function bridgeSetApprovalGate(bridge: any, cfg: any) {
  if (!cfg || typeof cfg !== "object") return;
  let changed = false;
  if (typeof cfg.enabled === "boolean" && cfg.enabled !== bridge.approvalGateEnabled) {
    bridge.approvalGateEnabled = cfg.enabled;
    changed = true;
  }
  if (typeof cfg.tier === "string" && (APPROVAL_GATE_TIERS as readonly string[]).includes(cfg.tier) && cfg.tier !== bridge.approvalGateTier) {
    bridge.approvalGateTier = cfg.tier;
    changed = true;
  }
  if (Array.isArray(cfg.tools)) {
    bridge.approvalGateList = cfg.tools.filter((t: any) => typeof t === "string" && !!t);
    changed = true;
  }
  if (changed) {
    log("Tool approval gate:", bridge.approvalGateEnabled ? `on (tier ${bridge.approvalGateTier})` : "off");
    // Device-side truth changed: re-emit ext_status so viewers align their toggles with the device
    try { bridge.emitExtStatus(); } catch {}
  }
}

/** Read or update extension-side approval policy for the current room (execution scope + bash allowlist). */
export function bridgeGetApprovalPolicy(bridge: any) {
  return { scope: bridge.approvalScope, allowlist: [...bridge.approvalCommandAllowlist] };
}

export function bridgeSetApprovalPolicy(bridge: any, args: any) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new RemoteError("bad_args", "set_approval_policy requires an object argument");
  }
  // Validate the entire change before publishing either field. A rejected
  // combined update must not relax a previously active restriction.
  let scope = bridge.approvalScope;
  let allowlist = bridge.approvalCommandAllowlist;
  if (args.scope !== undefined) {
    if (typeof args.scope !== "string" || !(APPROVAL_SCOPES as readonly string[]).includes(args.scope)) {
      throw new RemoteError("bad_args", "approval scope must be read-only, workspace, or full");
    }
    scope = args.scope as ApprovalPolicyScope;
  }
  if (args.allowlist !== undefined) {
    if (!Array.isArray(args.allowlist)) throw new RemoteError("bad_args", "allowlist must be an array of strings");
    if (args.allowlist.length > 64) throw new RemoteError("bad_args", "Too many allowlist entries (limit: 64)");
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawItem of args.allowlist) {
      if (typeof rawItem !== "string") throw new RemoteError("bad_args", "Each allowlist entry must be a string");
      const text = rawItem.trim();
      if (!text || text.length > 160 || /[\u0000-\u001f\u007f]/.test(text)) {
        throw new RemoteError("bad_args", "Invalid allowlist command (must be 1-160 characters with no control characters)");
      }
      if (!seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
    allowlist = out;
  }
  bridge.approvalScope = scope;
  bridge.approvalCommandAllowlist = allowlist;
  log("Approval policy:", `scope=${bridge.approvalScope}`, `allowlist=${bridge.approvalCommandAllowlist.length}`);
  return { ok: true, scope: bridge.approvalScope, allowlist: [...bridge.approvalCommandAllowlist] };
}

/** tool_call approval verdict (section 4): return undefined to allow, or { block:true, reason } to block.
 *  Does not swallow exceptions — dialog/host errors bubble up so pi fails safe (block).
 *  ask_user itself is exempt so prompting the user never triggers an approval prompt. */
export async function bridgeCheckToolCallApproval(bridge: any, event: any, ctx: any): Promise<any> {
  const toolName = event && typeof event.toolName === "string" ? event.toolName : "";
  if (!toolName || toolName === ASK_USER_TOOL_NAME) return undefined;
  let annotations: any = undefined;
  try {
    const all = bridge.pi && typeof bridge.pi.getAllTools === "function" ? bridge.pi.getAllTools() : [];
    const info = Array.isArray(all) ? all.find((t: any) => t && t.name === toolName) : null;
    annotations = info ? info.annotations : undefined;
  } catch {}
  const isReadOnlyTool = (!!annotations && annotations.readOnlyHint === true) || APPROVAL_READONLY_TOOLS.has(toolName);
  if (bridge.approvalScope === "read-only" && !isReadOnlyTool) {
    return { block: true, reason: "Pi-Remote approval scope is read-only. Tool calls that modify files or execute commands are blocked." };
  }
  const targetPath = typeof event?.input?.path === "string"
    ? event.input.path
    : typeof event?.input?.file_path === "string"
      ? event.input.file_path
      : "";
  const outsideWorkspace =
    bridge.approvalScope === "workspace" &&
    APPROVAL_WORKSPACE_WRITE_TOOLS.has(toolName) &&
    !!ctx?.cwd &&
    !!targetPath &&
    !approvalPathWithinRoot(targetPath, String(ctx.cwd));
  if (!outsideWorkspace) {
    if (!bridge.approvalGateEnabled) return undefined;
    if (bridge.approvalSessionAllow.has(toolName)) return undefined;
    if (!approvalGateDecision(bridge.approvalGateTier, toolName, annotations, bridge.approvalGateList)) return undefined;
    if ((toolName === "bash" || toolName === "run_command") &&
        approvalCommandMatchesAllowlist(String(event?.input?.command ?? ""), bridge.approvalCommandAllowlist)) {
      return undefined;
    }
  }
  if (!ctx || ctx.hasUI === false || !ctx.ui || typeof ctx.ui.select !== "function") {
    // Must ask, but no UI available: fail-closed (section 7 approval semantics), never silently allow
    log("Approval gate: no confirmation UI available; blocking tool call:", toolName);
    return {
      block: true,
      reason: outsideWorkspace
        ? "The write target is outside the workspace and no confirmation UI is available. This operation was blocked."
        : "Pi-Remote approval gate is enabled, but no confirmation UI is available. This tool call was blocked.",
    };
  }
  const summary = approvalSummary(toolName, event.input);
  const hint = summary ? summary.split(/\r?\n/)[0] : "";
  const composed = outsideWorkspace
    ? `Allow ${toolName} outside the workspace?${hint ? " " + hint : ""}`
    : `Allow ${toolName}?${hint ? " " + hint : ""}`;
  const titleLine = composed.slice(0, PROTOCOL.limits.dialogTitleMax);
  // When the summary is multi-line or the title line had to cut it, the
  // full summary rides after a newline; buildDialogOpen splits it back
  // into the frame's message field so the approval card can show the
  // complete command (the local prompt shows the same full text).
  const needsDetail = !!summary && (summary.includes("\n") || titleLine.length < composed.length);
  const title = needsDetail ? `${titleLine}\n${summary}` : titleLine;
  const { picked, settleReason } = await bridge.approvalSelectHeldOrLocal(ctx, title);
  if (picked === APPROVAL_CHOICE_ONCE) return undefined;
  if (picked === APPROVAL_CHOICE_SESSION) {
    if (!outsideWorkspace) bridge.approvalSessionAllow.add(toolName);
    return undefined;
  }
  // Not approved: still fail-closed, but the reason names the actual
  // outcome (explicit refusal vs timeout vs cancelled) instead of
  // always claiming the user rejected the call.
  return { block: true, reason: approvalBlockReason(picked, settleReason) };
}

/** Approval confirmation channel (same shape as ask_user single-select): register held dialog first —
 *  when gated on, resolved remotely (one of the three choices or undefined on deny/timeout);
 *  otherwise render locally using askSelectLocal's safe picker (allowFreeText=false so stray typing never approves "Allow once").
 *  Returns settleReason so approvalBlockReason distinguishes refusal/timeout/cancel ("local" when resolved locally). */
export async function bridgeApprovalSelectHeldOrLocal(bridge: any, ctx: any, title: string): Promise<{ picked: any; settleReason: string }> {
  const ui = ctx.ui;
  const choices = [APPROVAL_CHOICE_ONCE, APPROVAL_CHOICE_SESSION, APPROVAL_CHOICE_DENY];
  const labels = ["Allow once", "Allow for this session", "Deny"];
  const localSelect = async () => {
    const selected = await bridge.askSelectLocal(ui, ctx, title, labels, undefined, false);
    const index = labels.indexOf(selected);
    return index < 0 ? selected : choices[index];
  };
  let settleReason = "";
  const held = bridge.beginDialog("select", [title, choices], localSelect, (reason) => { settleReason = reason; }, { directRemote: true });
  if (held) {
    const picked = await held;
    return { picked, settleReason };
  }
  // Same O1 bookkeeping the tap wrap performs for a local dialog, so
  // viewers still see the terminal-side prompt as a read-only card.
  const capId = bridge.noteDialogCapture("select", [title, choices]);
  let outcome = "resolved";
  try {
    const picked = await localSelect();
    return { picked, settleReason: "local" };
  } catch (e) {
    outcome = "error";
    throw e;
  } finally {
    if (capId) bridge.noteDialogClosed(capId, outcome);
  }
}

/** Fail-open fallback to local: hand a held dialog back to its original local method.
 *  If it was active, emit an observe-only dialog_open (without answerable, turning the card read-only).
 *  Both active and queued entries register in localOpenDialogs and tapOpenDialogs so close pairs cleanly (finding A-5).
 *  onDone fires once the local prompt settles (for serial chaining, finding A-4), or immediately if already settled. */
export function bridgeReleaseHeldDialogToLocal(bridge: any, entry: any, onDone?: () => void) {
  const done = () => { if (onDone) { try { onDone(); } catch {} } };
  if (entry.settled) { done(); return; }
  entry.settled = true;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
  bridge.dialogHeld.delete(entry.id);
  const qi = bridge.dialogHeldQueue.indexOf(entry.id);
  if (qi >= 0) bridge.dialogHeldQueue.splice(qi, 1);
  if (bridge.dialogActiveId === entry.id) bridge.dialogActiveId = null;
  const wasActive = entry.active;
  // Track as handed back and still open locally: active entries retain original startedAt; queued entries start now.
  // Also ensure presence in tapOpenDialogs so close frames, self-checks, and host diagnostics share one ledger.
  const localStartedAt = wasActive && entry.startedAt ? entry.startedAt : Date.now();
  bridge.localOpenDialogs.set(entry.id, { kind: entry.kind, args: entry.args, startedAt: localStartedAt });
  if (!bridge.tapOpenDialogs.has(entry.id)) bridge.tapOpenDialogs.set(entry.id, localStartedAt);
  if (wasActive) {
    try { bridge.emitEvent(buildDialogOpen(entry.kind, entry.args, entry.id, entry.startedAt)); } catch {}
  }
  let result: any;
  try {
    result = entry.release();
  } catch (e) {
    bridge.noteDialogClosed(entry.id, "error");
    bridge.fireDialogSettle(entry, "local");
    entry.reject(e);
    done();
    return;
  }
  try {
    if (result && typeof result.then === "function") {
      result.then(
        (v: any) => { bridge.noteDialogClosed(entry.id, "resolved"); bridge.fireDialogSettle(entry, "local"); entry.resolve(v); done(); },
        (e: any) => { bridge.noteDialogClosed(entry.id, "rejected"); bridge.fireDialogSettle(entry, "local"); entry.reject(e); done(); },
      );
    } else {
      bridge.noteDialogClosed(entry.id, "resolved");
      bridge.fireDialogSettle(entry, "local");
      entry.resolve(result);
      done();
    }
  } catch { bridge.fireDialogSettle(entry, "local"); entry.resolve(result); done(); }
}

/** Serial pump for releasing dialogs to local (finding A-4): launch one original method at a time,
 *  advancing only after it settles locally (preserving single-focus semantics across disconnect / gate-off / switch-off). */
export function bridgePumpLocalReleases(bridge: any) {
  if (bridge.dialogLocalReleaseBusy) return;
  const entry = bridge.dialogLocalReleaseQueue.shift();
  if (!entry) return;
  bridge.dialogLocalReleaseBusy = true;
  try {
    bridge.releaseHeldDialogToLocal(entry, () => {
      bridge.dialogLocalReleaseBusy = false;
      bridge.pumpLocalReleases();
    });
  } catch {
    bridge.dialogLocalReleaseBusy = false;
    bridge.pumpLocalReleases();
  }
}

/** Finalize all held dialogs: mode="local" hands them back to local UI (on disconnect);
 *  mode="cancel" immediately resolves with the cancel value (on session close, without calling original methods). */
export function bridgeReleaseAllHeldDialogs(bridge: any, mode: "local" | "cancel") {
  if (mode === "cancel") {
    bridge.dialogLocalReleaseQueue = [];
    if (!bridge.dialogHeld.size) return;
    const entries = [...bridge.dialogHeld.values()];
    bridge.dialogHeldQueue = [];
    for (const entry of entries) {
      try { bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "aborted"); } catch {}
    }
    return;
  }
  if (!bridge.dialogHeld.size) return;
  const entries = [...bridge.dialogHeld.values()];
  entries.sort((a, b) => (a.active === b.active ? 0 : a.active ? -1 : 1));
  for (const entry of entries) bridge.dialogLocalReleaseQueue.push(entry);
  bridge.pumpLocalReleases();
}

/** After reconnect sync finishes, republish observe-only dialog_open frames for dialogs still open locally (finding A-5).
 *  Preserves original startedAt so remaining timeouts aren't reset; sent after snapshot sync so relay doesn't wipe them. */
export function bridgeRepublishLocalDialogs(bridge: any) {
  try {
    if (!bridge.localOpenDialogs.size) return;
    for (const [id, info] of [...bridge.localOpenDialogs]) {
      // No longer in tapOpenDialogs means it already settled locally (guard against missed close); skip ghost cards
      if (!bridge.tapOpenDialogs.has(id)) { bridge.localOpenDialogs.delete(id); continue; }
      try { bridge.emitEvent(buildDialogOpen(info.kind, info.args, id, info.startedAt)); } catch {}
    }
  } catch {}
}

/** Fire-and-forget method observed (runs synchronously in wrap): notify emits directly; status methods update local map then emit snapshot. */
export function bridgeNoteUiObserve(bridge: any, name: string, args: any[]) {
  try {
    if (name === "notify") {
      const raw = typeof args[0] === "string" ? args[0] : "";
      const message = raw.slice(0, PROTOCOL.limits.extNotifyMax);
      if (!message) return;
      // Local TUI hint for injected remote messages ("📱 Remote message...") should not be mirrored as a web toast.
      if (raw.startsWith("📱 Remote message")) return;
      const level = typeof args[1] === "string" ? args[1] : null;
      bridge.emitEvent({ type: "ext_notify", message, level, at: Date.now() });
      return;
    }
    if (name === "setStatus") {
      const key = typeof args[0] === "string" ? args[0] : "";
      if (!key) return;
      const text = typeof args[1] === "string" ? args[1].slice(0, PROTOCOL.limits.statusTextMax) : "";
      if (text) bridge.extStatusByKey.set(key, text);
      else bridge.extStatusByKey.delete(key);
    } else if (name === "setWidget") {
      const key = typeof args[0] === "string" ? args[0] : "";
      if (!key) return;
      const content = args[1];
      const placement = args[2] && typeof args[2] === "object" && typeof args[2].placement === "string" ? args[2].placement : undefined;
      if (content === undefined || content === null) {
        bridge.extWidgets.delete(key);
      } else if (Array.isArray(content)) {
        const widget: any = { key, lines: content.slice(0, PROTOCOL.limits.widgetLinesMax).map((line) => String(line ?? "").slice(0, PROTOCOL.limits.widgetLineChars)) };
        if (placement) widget.placement = placement;
        bridge.extWidgets.set(key, widget);
      } else {
        // Factory widgets aren't serializable: record only that one was set
        const widget: any = { key, factory: true };
        if (placement) widget.placement = placement;
        bridge.extWidgets.set(key, widget);
      }
    } else if (name === "setTitle") {
      bridge.extTitle = typeof args[0] === "string" ? args[0].slice(0, PROTOCOL.limits.dialogTitleMax) : null;
    } else if (name === "setWorkingMessage") {
      bridge.extWorking = { ...(bridge.extWorking || {}), message: typeof args[0] === "string" ? args[0].slice(0, PROTOCOL.limits.statusTextMax) : null };
    } else if (name === "setWorkingVisible") {
      bridge.extWorking = { ...(bridge.extWorking || {}), visible: !!args[0] };
    } else if (name === "setWorkingIndicator") {
      const frames = args[0] && Array.isArray(args[0].frames) ? args[0].frames.slice(0, 16).map((f: any) => String(f ?? "").slice(0, 32)) : null;
      bridge.extWorking = { ...(bridge.extWorking || {}), indicatorFrames: frames };
    } else if (name === "setHiddenThinkingLabel") {
      bridge.extWorking = { ...(bridge.extWorking || {}), hiddenThinkingLabel: typeof args[0] === "string" ? args[0].slice(0, PROTOCOL.limits.statusTextMax) : null };
    } else {
      return;
    }
    bridge.emitExtStatus();
  } catch {}
}

/** Full ext_status snapshot (same pattern as task_list_state: cached per room by relay for late subscribers).
 *  switches holds device-owned truth (remote dialog answer + approval gate): viewers align display on connect and
 *  send changes only on explicit user toggle. Re-emitted on setter/frame updates.
 *  askUserEnabled rides in the same block under the same device-ownership rule.
 *  Delivery is re-armed at two lifecycle points, because the relay cache
 *  is the only source a late subscriber ever sees: once when room
 *  registration completes (earlier emits may have raced the relay's
 *  ownership check and been dropped), and whenever the relay answers a
 *  cache miss with an ext_status_request frame. */
export function bridgeEmitExtStatus(bridge: any) {
  if (!bridge.roomId) return;
  const statuses: Record<string, string> = {};
  for (const [key, text] of bridge.extStatusByKey) statuses[key] = text;
  bridge.emitEvent({
    type: "ext_status",
    statuses,
    widgets: [...bridge.extWidgets.values()],
    title: bridge.extTitle,
    working: bridge.extWorking,
    tap: { state: bridge.tapState },
    switches: {
      dialogRemoteAnswer: bridge.dialogAnswerEnabled === true,
      approvalGate: { enabled: bridge.approvalGateEnabled === true, tier: bridge.approvalGateTier },
      askUserEnabled: bridge.askUserEnabled === true,
    },
    at: Date.now(),
  });
}

/** Self-check + self-heal (called by forward on ui_prompt_start/end with the raw event):
 *  - dialog-kind start arriving with no capture in the last 3s and no open dialog counts a miss; 2 consecutive misses mark tap failed.
 *  - host replacing context (new ui object) or tap off triggers a throttled reinstall.
 *  custom-kind starts are unserializable by design and do not count as misses. */
export function bridgeNoteUiPromptSignal(bridge: any, event: any) {
  try {
    if (!event || event.type !== "ui_prompt_start") return;
    const kind = typeof event.kind === "string" ? event.kind : "";
    if (DIALOG_KINDS.has(kind) && bridge.tapState === "ok") {
      const fresh = bridge.tapLastCaptureAt > 0 && Date.now() - bridge.tapLastCaptureAt < 3000;
      if (!fresh && bridge.tapOpenDialogs.size === 0) {
        bridge.tapMissed += 1;
        if (bridge.tapMissed >= 2) {
          bridge.tapMissed = 0;
          bridge.tapState = "failed";
          log("dialog tap self-check failed: ui_prompt_start was not captured; fell back to signal mode");
          try { recordDiagError("dialog tap self-check failed; fell back to signal mode (dialog contents hidden)"); } catch {}
          bridge.emitExtStatus();
        }
      }
    }
    const now = Date.now();
    if (now - bridge.tapLastInstallTryAt > 5000) {
      let ui: any = null;
      try { ui = bridge.ctx && bridge.ctx.ui; } catch {}
      if (ui) {
        // Self-heal only real breakages: replaced ui object, not yet installed, or wrap tags stripped by host.
        // Do not reinstall on the same object when self-check failed (would only flap state back to ok); wait for a real capture to recover.
        const untagged = ["select", "confirm", "input", "editor"].some(
          (name) => typeof ui[name] === "function" && !(ui[name] as any)[TAP_TAG],
        );
        if (ui !== bridge.tapUi || bridge.tapState === "off" || untagged) {
          bridge.tapLastInstallTryAt = now;
          bridge.installDialogTap();
        }
      }
    }
  } catch {}
}

// ================ [source: extension/src/bridge-crypto.ts] ================
export function bridgeApplyRelayCaps(bridge: any, msg: any) {
  bridge.manifestPageBytes = Number.isSafeInteger(msg.manifestBatch?.pageBytes) && msg.manifestBatch.pageBytes > 0
    ? msg.manifestBatch.pageBytes : undefined;
  if (!Array.isArray(msg.caps)) {
    bridge.relayCaps = null;
    bridge.relayAuth = null;
    return;
  }
  bridge.relayCaps = new Set(msg.caps.map((c: any) => String(c)));
  bridge.relayAuth = typeof msg.auth === "string" ? msg.auth : null;
  // Explicit caps remove the need to guess: sync.v3 -> use lightweight sync directly; without room.label, always rename with full room_register
  if (bridge.relayCaps.has("sync.v3")) bridge.relayV3 = true;
  bridge.noRoomLabel = !bridge.relayCaps.has("room.label");
  if (bridge.relayAuth === "legacy" && hasDeviceTokenOf(process.env)) log("relay did not accept the device token and logged in with the shared token instead (check PI_REMOTE_DEVICE_ID / PI_REMOTE_DEVICE_TOKEN)");
}

/** ACK self-custody reconciliation after key auth succeeds (encryption phase 1, section 3.2):
 *  if held -> record ackFp and compare with auth_result.ackFp (warn only on mismatch; formal key_mismatch frame belongs to relay);
 *  if missing -> send content_key_request at most once per connection and wait for an online key holder to grant it.
 *  In this phase the ACK is only held (body encryption is in phase 3), but custody state must be visible in logs. */
export function bridgeNoteKeyAuthed(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = heldContentKey(key, accountId);
  if (ack) {
    const fp = contentKeyFingerprint(ack);
    log("Key auth succeeded; account ACK is held (ackFp " + fp + ")");
    if (typeof msg.ackFp === "string" && msg.ackFp && msg.ackFp !== fp) {
      log("Warning: relay ackFp (" + msg.ackFp + ") does not match local ACK fingerprint (" + fp + "); clients' content keys may have diverged and require re-delivery or rotation");
    }
    bridge.reportAckFp();
    return;
  }
  if (bridge.ackRequestSent) return;
  bridge.ackRequestSent = true;
  log("Key auth succeeded; no ACK held for this account yet, sent content_key_request to wait for an online key holder");
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
}

/** Report the held ACK's fingerprint to the relay (ack_report frame, design
 *  section 3.5): the relay reconciles fingerprints across the account's keyed
 *  ends and warns every reporting end with key_mismatch on divergence, but
 *  never sees the ACK itself -- only the 16-hex fingerprint is sent.
 *  Emission rules: key-authed connections only (the relay drops reports from
 *  token connections), only while an ACK is actually held, and at most once
 *  per fingerprint per connection -- a mid-connection ACK change (a grant
 *  replacing the held key) reports the new fingerprint again. */
export function bridgeReportAckFp(bridge: any) {
  const key = bridge.deviceKey;
  if (!key || bridge.relayAuth !== "key") return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = heldContentKey(key, accountId);
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  if (bridge.ackReportedFp === fp) return;
  bridge.ackReportedFp = fp;
  bridge.send({ type: "ack_report", ackFp: fp }, { essential: true });
  log("Reported account ACK fingerprint to relay (ackFp " + fp + ") for cross-client reconciliation");
}

/** Handle incoming ACK grant (content_key_grant): accept only grants addressed to this device's fingerprint.
 *  The granter's fingerprint and box public key ride on the frame (from / fromBoxPub, stamped by relay on forward);
 *  if either is missing, unwrapping is impossible so drop and log. After unwrapping, persist into the key file per R-1
 *  dual-key rules (installContentKeyInKeyFile): legacy grants replace the current slot and demote the old key to prev;
 *  purpose:"rotation" grants switch only if supersedes matches the current local key, otherwise stash into prev and report mismatch.
 *  On write failure, keep the key in memory only and warn. */
export function bridgeAcceptContentKeyGrant(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  if (typeof msg.to === "string" && msg.to && msg.to !== key.keyFp) {
    log("Received content_key_grant addressed to another device (to " + msg.to + "); ignored");
    return;
  }
  const granterFp = typeof msg.from === "string" ? msg.from : "";
  const granterBoxPub = typeof msg.fromBoxPub === "string"
    ? msg.fromBoxPub
    : typeof msg.boxPub === "string"
      ? msg.boxPub
      : msg.from && typeof msg.from === "object" && typeof msg.from.boxPub === "string"
        ? msg.from.boxPub
        : "";
  if (!granterFp || !granterBoxPub) {
    log("content_key_grant is missing granter fingerprint or box public key; cannot unwrap, dropped");
    return;
  }
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = unwrapAckGrant(key, accountId, msg, granterFp, granterBoxPub);
  if (!ack) {
    log("Failed to unwrap content_key_grant (account/fingerprint context mismatch or tampered ciphertext); dropped");
    return;
  }
  const heldBefore = heldContentKey(key, accountId);
  const heldBeforeFp = heldBefore ? contentKeyFingerprint(heldBefore) : null;
  const install = installContentKeyInKeyFile(key, accountId, ack, {
    purpose: typeof msg.purpose === "string" ? msg.purpose : null,
    supersedes: typeof msg.supersedes === "string" ? msg.supersedes : null,
  });
  if (install.action === "stash") {
    // A rotation grant that does not supersede the locally held key:
    // the current slot stays untouched, the incoming key is parked in
    // the previous slot, and the divergence goes through the existing
    // key_mismatch presentation for manual resolution (design 1.3).
    bridge.noteKeyMismatch(
      "Received rotation grant (ackFp " + install.fp + ", supersedes " + (typeof msg.supersedes === "string" && msg.supersedes ? msg.supersedes : "(missing)") +
        ") does not match current local key (ackFp " + String(heldBeforeFp) + "): kept current key and stashed incoming key in previous slot" +
        (install.saved ? "" : "; key file write-back also failed, so it is held in memory only"),
    );
  } else if (install.action === "noop") {
    log("Received account ACK grant (ackFp " + install.fp + ") identical to current local key; no change needed");
  } else {
    log(
      "Received account ACK (ackFp " + install.fp + ")" +
        (install.demotedFp ? ", demoted previous key (ackFp " + install.demotedFp + ") to previous slot" : "") +
        (install.saved ? " and saved to key file" : "; warning: failed to save key file, ACK is held in memory only and will need re-delivery after restart"),
    );
  }
  // A grant is the one mid-connection event that can create or replace the
  // held ACK: (re)report its fingerprint so relay-side reconciliation tracks
  // this end's current copy. reportAckFp itself no-ops unless this
  // connection is key-authed, and dedupes an unchanged fingerprint.
  bridge.reportAckFp();
  // Phase 3: a freshly arrived ACK may be the last missing leg for
  // content encryption (re-wrap cached room keys under it, offer room
  // meta for an empty room, or kick off a deferred migration).
  try { bridge.maybeContentBecameReady(); } catch {}
}

/** Answer a content_key_request (Phase 2, design sections 3.2/7): when this
 *  device holds the account ACK, wrap it for the requester and return it as a
 *  content_key_grant via the relay. The relay stamps from/fromBoxPub from the
 *  roster when it forwards a request, so the frame already carries the
 *  requester's fingerprint and box public key (the requester may be another
 *  device or a viewer -- the handling is identical). Requests for a different
 *  account, malformed frames, self-requests, and requests we cannot serve
 *  because no ACK is held stay unanswered: silence on the wire, never a
 *  partial or wrong grant. */
export function bridgeAnswerContentKeyRequest(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  if (typeof msg.accountId !== "string" || msg.accountId !== accountId) {
    log("Received content_key_request with mismatched accountId (frame: " + String(msg.accountId || "") + ", local: " + accountId + "); ignored");
    return;
  }
  const requesterFp = typeof msg.from === "string" ? msg.from : "";
  const requesterBoxPub = typeof msg.fromBoxPub === "string" ? msg.fromBoxPub : "";
  if (!/^[0-9a-f]{16}$/.test(requesterFp) || !requesterBoxPub || requesterFp === key.keyFp) {
    log("content_key_request is missing a valid requester fingerprint/box public key (or targets this device); ignored");
    return;
  }
  const ack = heldContentKey(key, accountId);
  if (!ack) {
    log("Received content_key_request from " + requesterFp + ", but this device does not hold the account ACK (no reply)");
    return;
  }
  const ackFp = contentKeyFingerprint(ack);
  if (bridge.ackGrantsAnswered.get(requesterFp) === ackFp) return;
  const grant = wrapAckGrant(key, accountId, ack, requesterFp, requesterBoxPub);
  if (!grant) {
    log("Failed to wrap ACK for " + requesterFp + " (requester box public key unavailable); not delivered");
    return;
  }
  bridge.send({ type: "content_key_grant", to: grant.to, nonce: grant.nonce, ct: grant.ct }, { essential: true });
  bridge.ackGrantsAnswered.set(requesterFp, ackFp);
  log("Answered content_key_request from " + requesterFp + "; wrapped ACK delivered (ackFp " + ackFp + ")");
}

/** React to a key_mismatch warning (design section 3.5): the relay found this
 *  account's content-key fingerprints diverging across its ends. Surface it
 *  as a loud log warning and stop there -- this phase never rotates, replaces,
 *  or deletes keys on its own; recovery is a fresh grant delivery from a
 *  trusted end or a deliberate ACK rotation by the user. */
export function bridgeNoteKeyMismatch(bridge: any, detail: string) {
  log(
    "Warning key_mismatch: relay reports content key fingerprints differ across clients on this account" +
      (detail ? " (" + detail + ")" : "") +
      "; no keys were modified automatically. Re-deliver the ACK from a trusted client or perform a manual ACK rotation.",
  );
}

/* ---------------- Phase 3: room content keys + migration (design sections 4.1 / 5) ---------------- */

/** The ACK this bridge currently holds for its account (32 bytes) or null. */
export function bridgeAccountAck(bridge: any): Buffer | null {
  if (!bridge.deviceKey) return null;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  return heldContentKey(bridge.deviceKey, accountId);
}

/** Dual-key candidates for opening wraps (Phase 4 slice R-1): the
 *  account's held ACKs ordered for a room whose meta/keyInfo names
 *  ackFpHint (exact fingerprint first, then the current slot, then the
 *  previous slot). Empty when this bridge holds no usable ACK. */
export function bridgeAccountAckCandidates(bridge: any, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  if (!bridge.deviceKey) return [];
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  return contentKeyCandidates(bridge.deviceKey, accountId, ackFpHint);
}

/** Content encryption may only activate when all three legs stand:
 *  key-mode auth on this connection, the relay declared crypto.content
 *  back in auth_result, and an ACK is actually held. Anything less and
 *  every byte on the wire stays exactly as before Phase 3 (old relay,
 *  token mode, or no ACK delivered yet). */
export function bridgeContentReady(bridge: any): boolean {
  return (
    !!bridge.deviceKey &&
    bridge.relayAuth === "key" &&
    !!bridge.relayCaps &&
    bridge.relayCaps.has("crypto.content") &&
    !!bridge.accountAck()
  );
}

/** Get (or create) the content key entry for a room. Creation generates a
 *  fresh random RCK, wraps it under the held ACK, and persists the wrap
 *  in the device key file, so a restart recovers the same RCK. Recovery
 *  order: memory -> key file wrap -> (relay wrap, via adoptRoomWrap).
 *  Phase 4 gate A (ACK-rotation design section 1.2): the mint fallback is
 *  reserved for rooms with no wrap anywhere. When a wrap source exists
 *  (a key-file roomKeys entry, or a relay meta enc record for the room)
 *  but the held ACK opens none of them, minting is forbidden -- the room
 *  enters key_stale instead (see noteRoomKeyStale). */
export function bridgeEnsureRoomKey(bridge: any, roomId: string): any {
  if (!roomId) return null;
  const cached = bridge.roomKeyCache.get(roomId);
  if (cached) return cached;
  // Dual-key recovery (Phase 4 slice R-1): a wrap sealed under the
  // previous ACK still opens during a rotation window -- try the
  // current slot first, then the previous slot. Minting below stays
  // reserved for the current slot: a superseded key never seals new
  // room keys.
  const candidates = bridge.accountAckCandidates();
  if (!candidates.length) return null;
  const key = bridge.deviceKey;
  let rck: Buffer | null = null;
  let rckWrap: string | null = "";
  let rckFp = "";
  const stored = key && key.roomKeys ? key.roomKeys[roomId] : "";
  if (stored) {
    for (const cand of candidates) {
      rck = unwrapRoomKey(cand.ack, stored);
      if (rck) {
        rckWrap = stored;
        rckFp = cand.fp;
        break;
      }
    }
    if (!rck && !bridge.keyStaleRooms.has(roomId)) {
      log("Room", roomId, "local rckWrap could not be opened with current ACK (ACK may have rotated or been overwritten)");
    }
  }
  if (!rck) {
    if (stored || bridge.relayEncRooms.has(roomId)) {
      bridge.noteRoomKeyStale(roomId);
      return null;
    }
    const cur = candidates.find((c) => !c.prev);
    if (!cur) return null;
    rck = crypto.randomBytes(32);
    rckWrap = wrapRoomKey(cur.ack, rck);
    rckFp = cur.fp;
    if (key && key.filePath && !storeRoomKeyInKeyFile(key, roomId, rckWrap)) {
      log("Warning: failed to persist rckWrap for room", roomId, "to key file; RCK is held in memory only and must be recovered from relay room meta after restart");
    }
  }
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  bridge.clearRoomKeyStale(roomId);
  return entry;
}

/** Phase 4 gate A: put a room into key_stale state. The transition is
 *  logged loudly exactly once per episode; while stale, body sends for
 *  the room stop (sendEvent / pushSnapshot enforce it). The current
 *  content key is requested through the existing content_key_request
 *  path -- one request per room per connection -- because the self-heal
 *  for a stale room is a holder answering with the consensus ACK, after
 *  which the room's relay wrap opens again (adoptRoomWrap) and the room
 *  leaves this state via clearRoomKeyStale. */
export function bridgeNoteRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.has(roomId)) {
    bridge.keyStaleRooms.add(roomId);
    log("Error: room", roomId, "already has a content key wrap (local key file or relay room meta) that the current ACK cannot open; entered key_stale state: stopping body sends and refusing to mint a new room key (minting and rewriting meta would make encrypted history permanently unreadable). Requesting current content key from online holders.");
  }
  if (bridge.activeShell && bridge.activeShell.roomId === roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.deviceKey || !bridge.authed || bridge.staleKeyRequestsSent.has(roomId)) return;
  bridge.staleKeyRequestsSent.add(roomId);
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
  log("Room", roomId, "is in key_stale state; sent content_key_request to ask online key holders for the current content key");
}

/** A room leaves key_stale once real key material for it is in hand
 *  (key-file wrap recovered, or the relay wrap adopted). */
export function bridgeClearRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.delete(roomId)) return;
  bridge.staleKeyRequestsSent.delete(roomId);
  log("Room", roomId, "acquired a usable room key and exited key_stale state");
}

/** Adopt a relay-carried rckWrap for a room we hold no key for (room meta
 *  carries the wrap precisely so RCKs survive, design section 5). The
 *  adopted wrap is also persisted into the device key file. During a
 *  rotation window the wrap may still be sealed under the previous ACK:
 *  candidates are tried in fingerprint order (the meta/keyInfo ackFp
 *  first when the caller passes it, then current, then previous --
 *  Phase 4 slice R-1). */
export function bridgeAdoptRoomWrap(bridge: any, roomId: string, rckWrap: any, ackFpHint?: string | null): any {
  if (!roomId || typeof rckWrap !== "string" || !rckWrap) return null;
  const existing = bridge.roomKeyCache.get(roomId);
  if (existing) return existing;
  let rck: Buffer | null = null;
  let rckFp = "";
  for (const cand of bridge.accountAckCandidates(ackFpHint)) {
    rck = unwrapRoomKey(cand.ack, rckWrap);
    if (rck) {
      rckFp = cand.fp;
      break;
    }
  }
  if (!rck) return null;
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  // Adopting the relay wrap is the key_stale self-heal landing point
  // (Phase 4 gate A): the room has real key material again.
  bridge.clearRoomKeyStale(roomId);
  const key = bridge.deviceKey;
  if (key && key.filePath && (!key.roomKeys || key.roomKeys[roomId] !== rckWrap)) {
    storeRoomKeyInKeyFile(key, roomId, rckWrap);
  }
  return entry;
}

/** The room's live content key entry when bodies must be sealed for it:
 *  content ready, the room is the confirmed live room, and key material
 *  exists. Any other state sends plaintext exactly as before Phase 3. */
export function bridgeEncEntry(bridge: any, roomId: string | null): any {
  if (!roomId || bridge.confirmedRoom !== roomId || !bridge.contentReady()) return null;
  const cached = bridge.roomKeyCache.get(roomId);
  if (cached) return cached;
  // Create on demand: every caller of encEntry is a post-registration
  // send path, and a room with no known plaintext history must never
  // emit a plaintext body just because registration's roomPayload ran
  // before the ACK arrived. Rooms WITH known plaintext history are
  // excluded -- their key material is created by migration, not here.
  if (bridge.plainHistoryRooms.has(roomId)) return null;
  return bridge.ensureRoomKey(roomId);
}

/** A pending migration owns snapshot delivery until the relay verifies it.
 *  Returning true prevents regular seed/append from replacing the old history. */
export function bridgeNoteRoomCrypto(bridge: any, msg: any): boolean {
  const room = bridge.roomId;
  if (!room) return false;
  // Recover a relay-carried wrap first (room meta / snapshot keyInfo shapes).
  const wrap =
    typeof msg.rckWrap === "string"
      ? msg.rckWrap
      : msg.meta && typeof msg.meta.rckWrap === "string"
        ? msg.meta.rckWrap
        : msg.keyInfo && typeof msg.keyInfo.rckWrap === "string"
          ? msg.keyInfo.rckWrap
          : "";
  if (wrap && !bridge.roomKeyCache.has(room)) {
    // The ackFp the meta/keyInfo names orders the dual-key candidates
    // (Phase 4 slice R-1): the wrap's own key is tried first.
    const ackFpHint =
      msg.keyInfo && typeof msg.keyInfo.ackFp === "string"
        ? msg.keyInfo.ackFp
        : msg.meta && typeof msg.meta.ackFp === "string"
          ? msg.meta.ackFp
          : typeof msg.ackFp === "string"
            ? msg.ackFp
            : null;
    if (bridge.adoptRoomWrap(room, wrap, ackFpHint)) log("Recovered room RCK from relay room meta (ackFp", bridge.roomKeyCache.get(room).ackFp + ")");
  }
  const relayEnc =
    msg.enc === 1 || msg.enc === true || (msg.meta && (msg.meta.enc === 1 || msg.meta.enc === true)) || !!wrap;
  // Gate A bookkeeping: an enc record at the relay is one of the two
  // wrap sources that forbid minting a fresh RCK for this room.
  if (relayEnc) {
    bridge.relayEncRooms.add(room);
    if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
      bridge.closeActiveShell("room_encrypted");
    }
  }
  const pending = bridge.migrationPending?.roomId === room;
  if (relayEnc) {
    // If the reply was lost, reconnect can see the committed generation.
    // Reconcile its real anchors normally instead of migrating it again.
    bridge.plainHistoryRooms.delete(room);
    if (pending) {
      bridge.migrationPending = null;
      bridge.migrationTrailerSent = false;
    }
    return false;
  }
  if (!bridge.contentReady()) return pending;
  if (Number(msg.msgCount) > 0 || pending) {
    if (!pending) bridge.roomKeyCache.delete(room);
    bridge.plainHistoryRooms.add(room);
    return bridge.maybeMigrateRoom(room) || pending;
  }
  return false;
}

/** Offer the full local mirror as one verified replacement. No branch change
 *  occurs: a new epoch would reset the relay before the snapshot arrived.
 *  Defer during live writes and retry a failed offer on the next idle probe. */
export function bridgeMaybeMigrateRoom(bridge: any, room: string): boolean {
  if (room !== bridge.roomId) {
    // The relay binds one room per local socket, so a non-live room
    // cannot be seeded from this connection. It migrates when its own
    // session's pi next connects (design section 5 keeps it plaintext
    // and labelled until then).
    log("Room", room, "has plaintext history pending migration; it will migrate when that session's pi next connects");
    return false;
  }
  if (bridge.migrationPending?.roomId === room && bridge.migrationTrailerSent) return true;
  if (!bridge.contentReady()) {
    log("Room", room, "has plaintext history, but no ACK is held or relay did not declare crypto.content; skipping migration this round");
    return false;
  }
  if (bridge.busy || bridge.pendingDelta || bridge.pendingTools.size || bridge.pendingDeliveries.length) {
    log("Room", room, "has plaintext history pending migration, but live writes are in flight; skipping this round (idle registration/probe will retry)");
    return false;
  }
  const L = bridge.mirror();
  if (!L?.length) {
    log("Room", room, "migration deferred: no local history available");
    return true; // Never replace a nonempty generation with an empty mirror.
  }
  const entry = bridge.ensureRoomKey(room);
  if (!entry) {
    log("Room", room, "migration skipped: no ACK available to create room key");
    return false;
  }
  bridge.migrationPending = { roomId: room };
  bridge.migrationTrailerSent = false;
  if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  bridge.pushSnapshot("migration", L);
  return true;
}

/** An ACK arrived (or changed) mid-connection: refresh cached room key
 *  wraps under the current ACK for rooms not yet registered as encrypted
 *  on the relay (relay Gate B forbids changing an existing enc room's
 *  ackFp via a plain room_register), then give a still-plain live room its
 *  chance to turn enc (empty room: re-register with meta; room with
 *  relay-side plaintext history: try migration, idle-gated inside). */
export function bridgeMaybeContentBecameReady(bridge: any) {
  const ack = bridge.accountAck();
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  const key = bridge.deviceKey;
  for (const [roomId, entry] of bridge.roomKeyCache) {
    if (entry.ackFp !== fp) {
      if (bridge.relayEncRooms.has(roomId)) {
        log("Room", roomId, "is already registered as encrypted on relay (ackFp", entry.ackFp + "); keeping existing rckWrap without rewriting registration meta for new ACK");
        continue;
      }
      const wrapped = wrapRoomKey(ack, entry.rck);
      if (!wrapped) {
        log("Warning: failed to re-wrap rckWrap for room", roomId, "under new ACK; keeping existing wrap");
        continue;
      }
      entry.rckWrap = wrapped;
      entry.ackFp = fp;
      if (key && key.filePath) storeRoomKeyInKeyFile(key, roomId, wrapped);
      log("Re-wrapped rckWrap for room", roomId, "under new ACK (ackFp", fp + ")");
    }
  }
  if (bridge.roomId && bridge.isRoomEncrypted(bridge.roomId) && bridge.activeShell && bridge.activeShell.roomId === bridge.roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.roomId || bridge.confirmedRoom !== bridge.roomId || !bridge.contentReady()) return;
  if (bridge.plainHistoryRooms.has(bridge.roomId)) {
    bridge.maybeMigrateRoom(bridge.roomId);
    return;
  }
  if (!bridge.roomKeyCache.has(bridge.roomId)) bridge.requestSync("content-ready", true);
}

/** FIFO-match a superseding user message against echoes sent for this
 *  room and return the echo's h (for the envelope's echoH), consuming the
 *  echo entry. Mirrors the relay's plaintext rule exactly: earliest
 *  unmatched echo whose text remoteEchoMatches the user text. */
export function bridgeConsumeRemoteEcho(bridge: any, userMessage: any): string | null {
  if (!bridge.pendingRemoteEchoes.length) return null;
  const userText = msgText(userMessage);
  const i = bridge.pendingRemoteEchoes.findIndex((p) => remoteEchoMatchesText(p.text, userText));
  if (i < 0) return null;
  const hit = bridge.pendingRemoteEchoes.splice(i, 1)[0];
  return hit && typeof hit.h === "string" ? hit.h : null;
}

/** Seal or strip body-carrying outgoing events for the live enc room.
 *  Returns null to suppress events whose entire payload is plaintext body
 *  that has no enc wire representation. Metadata-only events (agent_start,
 *  agent_end, agent_settled, turn_start, dialog_open/dialog_close,
 *  ext_status, ext_notify, etc.) pass through by design (tier b / b+). */
export function bridgeEncryptEventForRoom(bridge: any, ev: any): any {
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !ev || typeof ev.type !== "string") return ev;
  const rck: Buffer = entry.rck;
  const sealObjEnvelope = (obj: any) => ({
    enc: 1,
    ct: encryptTextCt(rck, canonicalJsonOf(shrinkImagesWithBudget(obj))),
  });
  switch (ev.type) {
    case "message_start":
    case "message_end": {
      if (!ev.message || typeof ev.message !== "object") return ev;
      const shrunk = shrinkImagesWithBudget(ev.message);
      const env = sealBody(rck, shrunk);
      if (ev.type === "message_end" && shrunk && shrunk.role === "user") {
        const echoH = bridge.consumeRemoteEcho(shrunk);
        if (echoH) env.echoH = echoH;
      }
      return { ...ev, message: env };
    }
    case "message_update": {
      const a = ev.assistantMessageEvent;
      let out = ev;
      if (a && typeof a === "object") {
        const nextA: any = { ...a };
        delete nextA.partial;
        if ((a.type === "text_delta" || a.type === "thinking_delta") && typeof a.delta === "string") {
          nextA.delta = encryptTextCt(rck, a.delta);
          nextA.enc = 1;
        } else if ((a.type === "text_end" || a.type === "thinking_end") && typeof a.content === "string") {
          delete nextA.content;
          nextA.ct = encryptTextCt(rck, a.content);
          nextA.enc = 1;
        } else if (a.type === "toolcall_delta" && typeof a.delta === "string") {
          delete nextA.delta;
          nextA.ct = encryptTextCt(rck, a.delta);
          nextA.enc = 1;
        } else if (a.type === "toolcall_end" && a.toolCall && typeof a.toolCall === "object") {
          delete nextA.toolCall;
          nextA.ct = encryptTextCt(rck, JSON.stringify(a.toolCall));
          nextA.enc = 1;
        } else {
          if (typeof nextA.delta === "string") {
            nextA.ct = encryptTextCt(rck, nextA.delta);
            nextA.enc = 1;
            delete nextA.delta;
          } else if (typeof nextA.content === "string") {
            nextA.ct = encryptTextCt(rck, nextA.content);
            nextA.enc = 1;
            delete nextA.content;
          }
          if (nextA.toolCall !== undefined) delete nextA.toolCall;
        }
        out = { ...out, assistantMessageEvent: nextA };
      }
      if (out.message && typeof out.message === "object") {
        out = { ...out, message: sealBody(rck, shrinkImagesWithBudget(out.message)) };
      }
      return out;
    }
    case "tool_execution_start": {
      const out: any = { ...ev };
      if (out.args && typeof out.args === "object" && !Array.isArray(out.args)) {
        out.args = sealObjEnvelope(out.args);
      } else {
        delete out.args;
      }
      delete out.input;
      delete out.result;
      delete out.partialResult;
      return out;
    }
    case "tool_execution_update":
    case "tool_execution_end": {
      const field = ev.type === "tool_execution_update" ? "partialResult" : "result";
      let out: any = { ...ev };
      if (typeof out[field] === "string") {
        out[field] = encryptTextCt(rck, out[field]);
        out.enc = 1;
      } else if (out[field] && typeof out[field] === "object") {
        let sealed = encryptTextBlocksDeep(rck, out[field]);
        if ("details" in sealed) {
          sealed = { ...sealed };
          delete sealed.details;
        }
        out[field] = sealed;
      }
      if ("args" in out) {
        if (out.args && typeof out.args === "object" && !Array.isArray(out.args)) {
          out.args = sealObjEnvelope(out.args);
        } else {
          delete out.args;
        }
      }
      return out;
    }
    case "tool_call": {
      const out: any = { type: "tool_call" };
      if (ev.toolCallId !== undefined) out.toolCallId = ev.toolCallId;
      if (ev.toolName !== undefined) out.toolName = ev.toolName;
      return out;
    }
    case "bash_execution_update": {
      const out: any = { ...ev };
      delete out.command;
      if (typeof out.output === "string" && out.output) {
        out.output = encryptTextCt(rck, out.output);
        out.enc = 1;
      }
      return out;
    }
    case "user_bash":
      return { type: "user_bash", enc: 1 };
    case "before_agent_start": {
      const out: any = { type: "before_agent_start" };
      if (ev.systemPromptChars !== undefined) out.systemPromptChars = ev.systemPromptChars;
      if (ev.systemPromptOptions !== undefined) out.systemPromptOptions = ev.systemPromptOptions;
      return out;
    }
    case "turn_end": {
      const out: any = { ...ev };
      delete out.message;
      delete out.toolResults;
      if (Array.isArray(out.entries)) out.entries = { omitted: true, kind: "array", length: out.entries.length };
      return out;
    }
    case "entry_appended":
    case "queue_update":
    case "provider_stream_event":
      return null;
    case "shell_output":
      return ev.enc === 1 && typeof ev.ct === "string" && ev.data === undefined ? ev : null;
    case "task_list_state": {
      // Task titles, activeForm and tool-provided IDs may contain private
      // prompt content. Only expose ordinal numbers and coarse state.
      if (!Array.isArray(ev.tasks)) return null;
      const tasks = ev.tasks.map((task: any, index: number) => ({
        id: String(index + 1), content: `Task ${index + 1}`,
        status: task?.status === "completed" || task?.status === "in_progress" ? task.status : "pending",
      }));
      return { type: "task_list_state", tasks, redacted: true };
    }
    case "remote_queue_state": {
      const items = Array.isArray(ev.items)
        ? ev.items.map((it: any) => {
            if (!it || typeof it !== "object") return it;
            const copy: any = { ...it, text: "", images: [] };
            delete copy.preview;
            return copy;
          })
        : [];
      return { type: "remote_queue_state", rev: ev.rev ?? 0, items, enc: 1 };
    }
    case "compaction_end": {
      const out: any = { type: "compaction_end" };
      for (const k of ["aborted", "reason", "willRetry", "errorMessage", "tokensBefore", "estimatedTokensAfter"]) {
        if (ev[k] !== undefined) out[k] = ev[k];
      }
      if (ev.result && typeof ev.result === "object") {
        const safeRes: any = {};
        if (typeof ev.result.tokensBefore === "number" && Number.isFinite(ev.result.tokensBefore)) {
          safeRes.tokensBefore = ev.result.tokensBefore;
        }
        if (typeof ev.result.estimatedTokensAfter === "number" && Number.isFinite(ev.result.estimatedTokensAfter)) {
          safeRes.estimatedTokensAfter = ev.result.estimatedTokensAfter;
        }
        if (Object.keys(safeRes).length) out.result = safeRes;
      }
      return out;
    }
    case "session_compact": {
      const out: any = { type: "session_compact" };
      if (ev.fromExtension !== undefined) out.fromExtension = !!ev.fromExtension;
      if (ev.reason !== undefined) out.reason = ev.reason;
      return out;
    }
    case "remote_message": {
      if (ev.enc === 1) return ev;
      if (typeof ev.text === "string") {
        const out: any = { ...ev, enc: 1, ct: encryptTextCt(rck, ev.text), h: remoteHashOf(rck, ev.text) };
        delete out.text;
        return out;
      }
      return ev;
    }
    default:
      return ev;
  }
}

export function bridgeIsRoomEncrypted(bridge: any, roomId: string | null): boolean {
  if (!roomId) return false;
  return !!(bridge.encEntry(roomId) || bridge.relayEncRooms.has(roomId) || bridge.keyStaleRooms.has(roomId));
}

// ================ [source: extension/src/bridge-manifest.ts] ================
/** First bind after connect sends full manifest; subsequent session_start/switches send incremental updates. */
export function bridgeNoteSessionBound(bridge: any, changed: boolean, previousId: any) {
  if (!deviceIdentity().deviceId) return;
  if (!bridge.connected || !bridge.roomId) return;
  if (!bridge.manifestArmed) {
    bridge.manifestArmed = true;
    bridge.enqueueManifest({ full: true });
    return;
  }
  if (changed) bridge.enqueueManifest({ ids: [previousId, bridge.roomId].filter(Boolean) });
  else bridge.enqueueManifest({ ids: [bridge.roomId] });
}

/** agent_settled: report active session updatedAt/messageCount, throttled to at least 60s. */
export function bridgeNoteManifestActivity(bridge: any) {
  if (!deviceIdentity().deviceId || !bridge.connected || !bridge.roomId) return;
  const now = Date.now();
  if (bridge.lastActivityManifestAt && now - bridge.lastActivityManifestAt < MANIFEST_THROTTLE_MS) return;
  bridge.lastActivityManifestAt = now;
  bridge.enqueueManifest({ activity: true, ids: [bridge.roomId] });
}

export function bridgeEnqueueManifest(bridge: any, partial: any) {
  if (!deviceIdentity().deviceId) return;
  // The manifest is a business frame: enqueued before auth_result ok it
  // would flush (~40ms later) into a still-unauthenticated connection.
  // onAuthSuccess enqueues a full manifest, which supersedes any
  // partial accumulated here, so dropping the partial loses nothing.
  if (!bridge.connected || !bridge.authed || bridge.closing) return;
  const cur = bridge.pendingManifest || { full: false, ids: new Set<string>(), removed: new Set<string>(), activity: false, rows: [] as any[] };
  if (partial && partial.full) cur.full = true;
  if (partial?.full && partial.resyncId) cur.resyncId = partial.resyncId;
  if (partial && partial.activity) cur.activity = true;
  for (const id of (partial && partial.ids) || []) if (id) cur.ids.add(String(id));
  for (const id of (partial && partial.removed) || []) if (id) cur.removed.add(String(id));
  // File-level ops (rename/cold fork) may touch dirs SessionManager.list doesn't scan: include freshly written rows directly.
  for (const row of (partial && partial.rows) || []) if (row && row.id) cur.rows.push(row);
  bridge.pendingManifest = cur;
  if (bridge.manifestTimer) return;
  bridge.manifestTimer = setTimeout(() => {
    bridge.manifestTimer = null;
    void bridge.flushManifest();
  }, MANIFEST_COALESCE_MS);
  if (bridge.manifestTimer.unref) bridge.manifestTimer.unref();
}

export async function bridgeCollectSessions(bridge: any) {
  const { projects } = piSessionSources(bridge);
  if (!projects.length) return null;
  const lister = bridge.sessionLister || defaultSessionLister;
  const merged = new Map<string, any>();
  let ok = false;
  let incomplete = false;
  for (const { cwd, dir } of projects) {
    try {
      const list = await lister(cwd, dir);
      if (!Array.isArray(list)) { incomplete = true; continue; }
      ok = true;
      for (const raw of list) {
        if (!raw || raw.deleted) continue;
        const row = normalizeSessionEntry(raw, cwd, bridge.platform);
        if (!row || !row.id) continue;
        const prev = merged.get(row.id);
        if (!prev || (row.updatedAt || 0) >= (prev.updatedAt || 0)) merged.set(row.id, row);
      }
    } catch (e: any) {
      incomplete = true;
      log("SessionManager.list failed:", cwd, e?.message);
    }
  }
  if (!ok) return null;
  const rows = [...merged.values()];
  return incomplete ? Object.assign(rows, { incomplete: true }) : rows;
}

export function bridgeLiveMessageCount(bridge: any) {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getBranch === "function") return extractMessages(sm.getBranch() || []).length;
  } catch {}
  return null;
}

export function bridgeSyntheticSession(bridge: any, id: any) {
  const sid = String(id || "");
  if (!sid) return null;
  const cached = bridge.indexCache.get(sid);
  if (cached && sid !== String(bridge.roomId)) return cached;
  // Do not synthesize missing inactive sessions (avoid overwriting accurate relay rows with messageCount:0 / now).
  if (sid !== String(bridge.roomId)) return cached || null;
  let file = "";
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getSessionFile === "function") file = String(sm.getSessionFile() || "");
    if (file && !path.win32.isAbsolute(file) && !path.isAbsolute(file)) file = path.resolve(file);
  } catch {}
  return normalizeSessionEntry({
    id: sid,
    path: file,
    name: bridge.sessionName,
    cwd: bridge.cwd,
    messageCount: bridge.liveMessageCount() || 0,
    updatedAt: Date.now(),
  }, bridge.cwd || "", bridge.platform);
}

/** File mtime is the baseline. Advance updatedAt to now only when name, count, path, active flag, or cwd changed. */
export function bridgeStampSession(bridge: any, row: any) {
  const id = String(row.id);
  const fileAt = Number(row.updatedAt) || 0;
  const prev = bridge.sentStamp.get(id);
  // Determine active from roomId because row.active isn't stamped until buildSessionManifest runs.
  const active = !!row.active || String(id) === String(bridge.roomId);
  const changed = !prev || prev.name !== row.name || prev.messageCount !== row.messageCount || prev.path !== row.path || prev.active !== active || prev.cwd !== row.cwd;
  const updatedAt = changed ? Math.max(fileAt, prev ? prev.at + 1 : fileAt) : Math.max(fileAt, prev ? prev.at : 0);
  bridge.sentStamp.set(id, { at: updatedAt, name: row.name, messageCount: row.messageCount, path: row.path, active, cwd: row.cwd });
  return { ...row, updatedAt };
}

// Pi's list() streams every entry of every transcript. A settled turn
// already has its own in-memory entries. Use the same session header
// and count message entries, including branches, as Pi's listing does.
function liveManifestRow(bridge: any, id: string) {
  const sm = bridge.ctx?.sessionManager;
  if (String(bridge.roomId) !== id || !sm?.getEntries) return null;
  try {
    const header = sm.getHeader?.();
    if (header?.id !== id) return null;
    const file = sm.getSessionFile?.();
    const full = file ? path.resolve(file) : "";
    const stat = full ? fs.statSync(full, { throwIfNoEntry: false }) : undefined;
    let count = 0;
    let firstMessage = "";
    for (const entry of sm.getEntries()) {
      if (entry?.type !== "message") continue;
      count++;
      if (!firstMessage && entry.message?.role === "user") firstMessage = msgText(entry.message);
    }
    return normalizeSessionEntry({
      id, path: full, cwd: header.cwd || bridge.cwd, parentSession: header.parentSession,
      name: sm.getSessionName?.() ?? bridge.sessionName, firstMessage, messageCount: count,
      sizeBytes: stat?.size ?? 0, createdAt: header.timestamp,
      updatedAt: stat?.mtimeMs ?? bridge.indexCache.get(id)?.updatedAt ?? header.timestamp,
    }, bridge.cwd, bridge.platform);
  } catch { return null; }
}

// Only keep metadata for rooms a viewer could have received, plus a
// second page of recent changes. A deletion also drops its timestamp.
function rememberManifest(bridge: any, frame: any) {
  const current = new Set(frame.sessions.map((row: any) => row.id));
  const removed = new Set(frame.removed);
  for (const row of frame.sessions) {
    bridge.indexCache.delete(row.id);
    bridge.indexCache.set(row.id, { ...row });
  }
  for (const table of [bridge.indexCache, bridge.sentStamp]) {
    for (const id of table.keys()) {
      if (removed.has(id) || (frame.full && !current.has(id))) table.delete(id);
    }
    if (table.size <= 2 * MAX_MANIFEST_BATCH) continue;
    for (const id of table.keys()) {
      if (!current.has(id)) table.delete(id);
      if (table.size <= 2 * MAX_MANIFEST_BATCH) break;
    }
  }
}

export async function bridgeFlushManifest(bridge: any) {
  // A flush timer armed while authenticated can fire inside the next
  // connection's pre-auth window: hold the pending job (do not consume
  // it) and retry on the coalesce cadence until auth completes. While
  // fully disconnected there is no retry loop -- the job stays pending
  // and the post-auth enqueue in onAuthSuccess re-arms the flush.
  if (!bridge.authed || !bridge.connected) {
    if (bridge.connected && bridge.pendingManifest && !bridge.closing && !bridge.manifestTimer) {
      bridge.manifestTimer = setTimeout(() => {
        bridge.manifestTimer = null;
        void bridge.flushManifest();
      }, MANIFEST_COALESCE_MS);
      if (bridge.manifestTimer.unref) bridge.manifestTimer.unref();
    }
    return;
  }
  const active = bridge.manifestFlight;
  if (active && active.socket === bridge.ws && active.gen === bridge.gen) return active.promise;
  const flight = { socket: bridge.ws, gen: bridge.gen, promise: Promise.resolve() };
  bridge.manifestFlight = flight;
  flight.promise = (async () => {
    try {
      while (bridge.pendingManifest && bridge.manifestFlight === flight && bridge.ws === flight.socket &&
             bridge.gen === flight.gen && bridge.connected && bridge.authed && !bridge.closing) {
        await publishManifestJob(bridge);
      }
    } finally {
      if (bridge.manifestFlight === flight) bridge.manifestFlight = null;
    }
  })();
  return flight.promise;
}

async function publishManifestJob(bridge: any) {
  const job = bridge.pendingManifest;
  bridge.pendingManifest = null;
  if (!job || bridge.closing) return;
  const idn = deviceIdentity();
  if (!idn.deviceId) return;
  try {
    const socket = bridge.ws, generation = bridge.gen;
    const extra = new Map<string, any>();
    for (const raw of job.rows || []) {
      const row = normalizeSessionEntry(raw, bridge.cwd, bridge.platform);
      if (!row) continue;
      extra.set(row.id, row);
    }
    let needList = !!job.full;
    if (!needList) {
      for (const id of job.ids) {
        if (job.removed.has(id) || extra.has(id)) continue;
        const live = liveManifestRow(bridge, id);
        if (live) extra.set(id, live);
        else { needList = true; break; }
      }
    }
    const listed = needList ? await bridge.collectSessions() : [];
    if (!bridge.authed || !bridge.connected || bridge.closing || socket !== bridge.ws || generation !== bridge.gen) return;
    if (listed == null && job.full && !extra.size) {
      if (!bridge._manifestSkipLogged) {
        bridge._manifestSkipLogged = true;
        log("Failed to read session list; skipping full manifest report");
      }
      return;
    }
    // A slow list can finish after a later removal, rename or activity
    // update. Leave those IDs to the pending job. This partial view must
    // not be interpreted as a complete reconciliation.
    const next = bridge.pendingManifest;
    const superseded = new Set([...(next?.ids || []), ...(next?.removed || [])]);
    if (next && job.resyncId && superseded.size) {
      next.full = true;
      next.resyncId ??= job.resyncId;
    }
    const byId = new Map<string, any>();
    for (const row of listed || []) byId.set(row.id, row);
    for (const [id, row] of extra) byId.set(id, row);
    let sessions: any[] = [];
    for (const id of job.full ? byId.keys() : job.ids) {
      if (job.removed.has(id) || superseded.has(id)) continue;
      const row = byId.get(id) || bridge.indexCache.get(id) || bridge.syntheticSession(id);
      if (row) sessions.push({ ...row });
    }
    if (bridge.nameDirty && bridge.roomId && sessions.some(row => String(row.id) === String(bridge.roomId))) {
      const current = String(bridge.roomId);
      sessions = sessions.map((s) => (String(s.id) === current ? { ...s, name: bridge.sessionName } : s));
      bridge.nameDirty = false;
    }
    if (bridge.roomId) {
      const current = String(bridge.roomId);
      const curModel = bridge.ctx && bridge.ctx.model ? bridge.ctx.model : null;
      const curModelId = curModel ? String(curModel.modelId || curModel.id || "").trim() : "";
      const curProvider = curModel && typeof curModel.provider === "string" ? curModel.provider.trim() : "";
      const curName = curModel && typeof curModel.name === "string" ? curModel.name.trim() : "";
      const curThinking = bridge.pi && typeof bridge.pi.getThinkingLevel === "function"
        ? String(bridge.safeRead(() => bridge.pi.getThinkingLevel(), "") || "").trim()
        : "";
      if (curModelId || curThinking) {
        const lastModel = curModelId
          ? { ...(curProvider ? { provider: curProvider } : {}), modelId: curModelId, ...(curName ? { name: curName } : {}) }
          : undefined;
        sessions = sessions.map((s) =>
          String(s.id) === current
            ? { ...s, ...(lastModel ? { lastModel } : {}), ...(curThinking ? { lastThinkingLevel: curThinking } : {}) }
            : s,
        );
      }
    }
    sessions = sessions.map((s) => bridge.stampSession(s));
    const pages = bridge.relayCaps?.has("session.batch");
    const frame = buildSessionManifest({
      maxBatch: pages ? sessions.length : MAX_MANIFEST_BATCH,
      accountId: idn.accountId,
      deviceId: idn.deviceId,
      sessions,
      activeId: bridge.roomId,
      full: !!job.full,
      removed: [...job.removed],
      now: Date.now(),
    });
    if (job.full && (superseded.size || listed == null || listed.incomplete)) frame.truncated = true;
    else if (job.full && job.resyncId) frame.resyncId = job.resyncId;
    // Preserve the active row in the bounded local cache even when
    // an older file is outside the first page of a large project.
    if (pages && frame.sessions.length > MAX_MANIFEST_BATCH) {
      const active = frame.sessions.findIndex((row: any) => row.active);
      if (active >= MAX_MANIFEST_BATCH) {
        frame.sessions.splice(MAX_MANIFEST_BATCH - 1, 0, ...frame.sessions.splice(active, 1));
      }
    }
    rememberManifest(bridge, { ...frame, sessions: frame.sessions.slice(0, MAX_MANIFEST_BATCH) });
    const ack = bridge.contentReady() ? bridge.accountAck() : null;
    const seal = (row: any) => {
      if (ack && row && typeof row.firstMessage === "string" && row.firstMessage) {
        row.firstMessageEnc = encryptAckText(ack, row.firstMessage);
        row.firstMessage = null;
      }
    };
    if (!pages) {
      for (const row of frame.sessions) seal(row);
      bridge.send(frame, { essential: true });
      return;
    }
    await publishManifestPages(bridge, frame, seal, () => {
      if (!bridge.authed || !bridge.connected || bridge.closing || socket !== bridge.ws || generation !== bridge.gen) return false;
      const active = bridge.contentReady() ? bridge.accountAck() : null;
      if (active === ack || (active && ack && active.equals(ack))) return true;
      // A key may arrive between pages. Start again using the current
      // content mode instead of transmitting any more old projections.
      bridge.enqueueManifest({ full: true, resyncId: frame.resyncId });
      return false;
    });
  } catch (e: any) {
    log("Session manifest report failed:", e?.message);
  }
}

// A bridge only observes its own projects. Each extra page is an upsert,
// never evidence that another project's session disappeared. A repair
// receipt belongs on the last successfully transmitted page only.
async function publishManifestPages(bridge: any, frame: any, seal: (row: any) => void, current: () => boolean) {
  const { sessions, removed, resyncId, ...header } = frame;
  const maxBytes = Math.min(PROTOCOL.limits.manifestPageBytes, bridge.manifestPageBytes || Infinity);
  const envelope = Buffer.byteLength(JSON.stringify({ ...header, sessions: [], removed, truncated: true, resyncId }));
  const limit = maxBytes - envelope;
  if (limit < 1) { log("Session manifest header exceeds the relay page limit"); return; }
  let page: any[] = [];
  let size = 0;
  let first = true;
  let partial = false;
  const send = (last: boolean) => bridge.send({
    ...header, sessions: page, removed: first ? removed : [],
    ...(!last || !first || partial ? { truncated: true } : {}),
    ...(last && !partial && resyncId ? { resyncId } : {}),
  }, { essential: true });

  for (const row of sessions) {
    seal(row);
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > limit) { partial = true; continue; }
    if (page.length >= MAX_MANIFEST_BATCH || size + bytes > limit) {
      if (!send(false)) return;
      first = false;
      page = [];
      size = 0;
      // Do not block interactive events or queue a whole library on a
      // slow connection. Stop immediately if authentication changes.
      await new Promise<void>(resolve => setImmediate(resolve));
      while (current() && bridge.ws.bufferedAmount > bridge.constructor.SEND_BACKLOG_BYTES) {
        await new Promise<void>(resolve => setTimeout(resolve, 25));
      }
      if (!current()) return;
    }
    const pending = bridge.pendingManifest;
    if (pending?.removed.has(row.id) || pending?.ids.has(row.id)) {
      partial = true;
      if (resyncId) { pending.full = true; pending.resyncId ??= resyncId; }
      continue;
    }
    page.push(row);
    size += bytes;
  }
  send(true);
}

// ================ [source: extension/src/bridge-sync.ts] ================
export function bridgeRoomPayload(bridge: any) {
  const idn = deviceIdentity(process.env, bridge.platform);
  const room: any = {
    id: bridge.roomId,
    label: bridge.sessionName || (bridge.cwd ? bridge.cwd.replace(/\\/g, "/").split("/").filter(Boolean).pop() : null) || bridge.roomId,
    // When unnamed, label falls back to folder name; pass sessionName separately (null = unnamed) so relay sets room.name properly
    sessionName: bridge.sessionName || null,
    cwd: bridge.cwd ? canonicalCwd(bridge.cwd, bridge.platform) : bridge.cwd,
    epoch: bridge.gen,
    instance: bridge.instance,
    generation: bridge.generation,
    accountId: idn.accountId,
    deviceName: idn.deviceName,
    platform: idn.platform,
  };
  if (bridge.launchId && bridge.roomId) {
    bridge.launchRoomId ??= bridge.roomId;
    if (bridge.launchRoomId === bridge.roomId) room.launchId = bridge.launchId;
    else bridge.launchId = "";
  }
  if (idn.deviceId) room.deviceId = idn.deviceId;
  const piVersion = currentPiVersion();
  if (piVersion) room.piVersion = piVersion;
  // Phase 3 (tier b): room content meta rides the registration frame --
  // room.enc / room.ackFp / room.rckWrap, mirroring the store meta
  // record's fields (design section 5). Keep a migration's proposed
  // metadata out of registration, including retries after a lost reply.
  if (bridge.contentReady() && bridge.roomId && !bridge.plainHistoryRooms.has(bridge.roomId)) {
    const entry = bridge.ensureRoomKey(bridge.roomId);
    if (entry) {
      room.enc = 1;
      room.ackFp = entry.ackFp;
      room.rckWrap = entry.rckWrap;
    }
  }
  return room;
}

/** Branch epoch bump: increment epoch and re-register (relay resets store -> replies 0 items -> full seed).
 *  Must bump before syncing; pushing a snapshot first would merge old and new branches. */
export function bridgeBumpEpoch(bridge: any, reason: string) {
  bridge.gen += 1;
  log("Session epoch ->", bridge.gen, "(", reason, ")");
  bridge.requestSync(reason, true);
}

export function bridgeClearSessionContextDirty(bridge: any) {
  bridge.sessionContextDirty = false;
  bridge.preSwitchMessages = [];
  bridge.sessionSwitchAt = 0;
}

export function bridgeSnapshotPreSwitchContext(bridge: any, sm: any) {
  if (!bridge.sessionContextDirty) {
    const built = bridge.safeRead(() => (sm && typeof sm.buildSessionContext === "function" ? sm.buildSessionContext() : null), null);
    bridge.preSwitchMessages = Array.isArray(built?.messages)
      ? built.messages.filter((m: any) => m && m.role !== "system")
      : [];
  }
  bridge.sessionSwitchAt = Date.now();
}

export function bridgeMarkSessionContextDirty(bridge: any, commandCtx?: any) {
  bridge.sessionContextDirty = true;
  const roots = [commandCtx, bridge.ctx, bridge.pi];
  const targets = new Set<any>();
  for (const r of roots) {
    if (!r || typeof r !== "object") continue;
    targets.add(r);
    if (r.session && typeof r.session === "object") targets.add(r.session);
    if (r.agentSession && typeof r.agentSession === "object") targets.add(r.agentSession);
    if (r.owner && typeof r.owner === "object") {
      if (r.owner.session && typeof r.owner.session === "object") targets.add(r.owner.session);
      if (r.owner.agentSession && typeof r.owner.agentSession === "object") targets.add(r.owner.agentSession);
    }
  }
  for (const t of targets) {
    try { if (typeof t.clearQueue === "function") t.clearQueue(); } catch {}
    try { if (typeof t.refreshContext === "function") t.refreshContext(); } catch {}
  }
}

export function bridgeContextMsgKey(bridge: any, m: any): string {
  if (!m || typeof m !== "object") return "";
  try {
    return JSON.stringify([
      m.role || "",
      typeof m.timestamp === "number" ? m.timestamp : null,
      m.toolCallId ?? null,
      m.toolName ?? null,
      m.content ?? null,
    ]);
  } catch {
    return String(m.role || "") + ":" + String(m.timestamp ?? "");
  }
}

export function bridgeReconcileDirtyContext(bridge: any, canonical: any[], rawIncoming: any[]): any[] {
  const incoming = Array.isArray(rawIncoming) ? rawIncoming.filter((m: any) => m && m.role !== "system") : [];
  if (!incoming.length) return canonical;
  const canKeys = canonical.map((m) => bridge.contextMsgKey(m));
  const incKeys = incoming.map((m) => bridge.contextMsgKey(m));
  const preKeys = bridge.preSwitchMessages.map((m) => bridge.contextMsgKey(m));
  const startsWithKeys = (arr: string[], prefix: string[]) =>
    prefix.length > 0 && arr.length >= prefix.length && prefix.every((k, i) => arr[i] === k);

  let postSwitch: any[] = [];
  if (startsWithKeys(incKeys, preKeys) && !startsWithKeys(canKeys, preKeys)) {
    postSwitch = incoming.slice(preKeys.length);
  } else if (startsWithKeys(incKeys, canKeys)) {
    postSwitch = incoming.slice(canKeys.length);
  } else {
    const staleCounts = new Map<string, number>();
    for (const k of preKeys) staleCounts.set(k, (staleCounts.get(k) || 0) + 1);
    for (const k of canKeys) {
      const c = staleCounts.get(k) || 0;
      if (c > 0) staleCounts.set(k, c - 1);
    }
    let skippingPrefix = true;
    for (let i = 0; i < incoming.length; i++) {
      const m = incoming[i];
      if (bridge.sessionSwitchAt > 0 && typeof m.timestamp === "number") {
        if (m.timestamp < bridge.sessionSwitchAt) continue;
        postSwitch.push(m);
        continue;
      }
      if (skippingPrefix && preKeys.length > 0) {
        const k = incKeys[i];
        const sc = staleCounts.get(k) || 0;
        if (sc > 0 && (preKeys.length === 1 ? incoming.length > 1 : true)) {
          staleCounts.set(k, sc - 1);
          continue;
        }
        skippingPrefix = false;
      }
      postSwitch.push(m);
    }
  }

  const postKeys = postSwitch.map((m) => bridge.contextMsgKey(m));
  let overlap = 0;
  const maxOverlap = Math.min(canKeys.length, postKeys.length);
  for (let len = maxOverlap; len > 0; len--) {
    let match = true;
    for (let j = 0; j < len; j++) {
      if (canKeys[canKeys.length - len + j] !== postKeys[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      overlap = len;
      break;
    }
  }
  return overlap > 0 ? [...canonical, ...postSwitch.slice(overlap)] : [...canonical, ...postSwitch];
}

/** Called on session_start / after session switch: bind current session and align mirror. Swallow all exceptions —
 *  throwing here escapes into pi's event dispatch and breaks the extension runtime. */
export function bridgeBindSession(bridge: any, ctx: any, opts?: { preserveContextDirty?: boolean }) {
  try {
    bridge.ctx = ctx;
    const sm = ctx?.sessionManager;
    const id = sm?.sessionId || sm?.sessionFile || null;
    if (!id) {
      log("Could not obtain sessionId; skipping bind");
      return;
    }
    const previousId = bridge.roomId;
    const changed = id !== bridge.roomId;
    if (!opts?.preserveContextDirty && changed) {
      bridge.clearSessionContextDirty();
    }
    if (changed) {
      // Release omitted images and their queued events under the old
      // room ID. The incoming context will publish its own usage below.
      if (bridge.pendingImageAddress) {
        bridge.pendingImageAddress.afterUsage = false;
        bridge.finishImageAddress(null);
      }
      bridge.flushPending();
      // Pending deliveries belong to the old session; fail them so a longer prefix match in the new session can't falsely confirm them
      if (bridge.roomId) bridge.abandonDeliveries("Target session changed; message was not injected");
      // Remote pending queue does not cross sessions: fail old pending items and start empty
      if (bridge.roomId) bridge.resetRemoteQueueForSession("Target session changed; pending message was not injected", "session_switched", bridge.roomId);
      bridge.closeActiveShell("session_switched");
      bridge._lastUsagePayload = "";
      // "Allow for this session" approval entries live only within this session (section 4.3)
      bridge.approvalSessionAllow.clear();
      // Phase 3: remote echoes belong to the old room (its relay-side
      // pending records retire with that room), and a pending migration
      // only ever refers to the room it was started for.
      bridge.startedUserMessages.length = 0;
      bridge.pendingMessageReceipts.clear();
      bridge.pendingRemoteEchoes = [];
      if (bridge.migrationPending && bridge.migrationPending.roomId !== String(id)) bridge.migrationPending = null;
    }
    bridge.roomId = String(id);
    if (changed) {
      bridgeResetRetryState(bridge);
      bridge.lastReplyAt = 0;
      bridgeCancelIdleKill(bridge);
    }
    bridge.cwd = sm?.cwd || ctx?.cwd || null;
    const name = (sm && typeof sm.getSessionName === "function" ? sm.getSessionName() : null) || (bridge.pi && typeof bridge.pi.getSessionName === "function" ? bridge.pi.getSessionName() : null) || null;
    bridge.sessionName = name ? String(name) : null;
    bridge.nameDirty = true;
    log("Bound session:", bridge.roomId, bridge.sessionName ? `(${bridge.sessionName})` : "");
    bridge.requestSync(changed ? "session_switch" : "bind", true);
    bridge.pushUsage("bind");
    try { bridge.noteSessionBound(changed, previousId); } catch (err: any) { log("Manifest report scheduling failed:", err?.message); }
    // Install dialog tap after session_start (host has called setUIContext): observe layer, transparent locally
    try { bridge.installDialogTap(); } catch (err: any) { log("dialog tap install scheduling failed:", err?.message); }
    // ask_user active set is session-scoped: replay switch intent and conflict check on each session
    try { bridge.syncAskUserActivation(); } catch {}
  } catch (e: any) {
    // sessionManager getter throws directly when runtime is stale (assertActive)
    log("Failed to bind session (runtime may be stale; ignored):", e?.message);
  }
}

/** Mirror messages = current branch path (mirrorMessages); getter throws when runtime is stale */
export function bridgeMirror(bridge: any): any[] | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return null;
  return mirrorMessages(sm.getBranch() || []);
}

/** Request sync: register=true sends room_register (bind/epoch/reconnect), else lightweight sync.
 *  After relay replies room_registered {msgCount, firstHash, lastHash}, syncSnapshot decides what to send.
 *  Older relays that don't reply fall back to a full snapshot after timeout. */
export function bridgeRequestSync(bridge: any, reason: string, register = false) {
  // Pre-auth calls must not emit room_register/sync either: until
  // auth_result ok the relay has not accepted this connection (the
  // post-auth catch-up in onAuthSuccess re-registers the current room,
  // so nothing is lost by waiting).
  if (!bridge.roomId || !bridge.connected || !bridge.authed) return;
  bridge.flushPending();
  if (register || !bridge.relayV3) bridge.send({ type: "room_register", room: bridge.roomPayload() }, { essential: true });
  else bridge.send({ type: "sync", room: bridge.roomId }, { essential: true });
  if (bridge.syncTimer) clearTimeout(bridge.syncTimer);
  bridge.syncTimer = setTimeout(() => {
    bridge.syncTimer = null;
    log("relay did not reply room_registered; pushing full snapshot (", reason, ")");
    bridge.pushSnapshot(reason);
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
  }, bridge.relayV3 ? 5000 : 2500);
}

/** Debounced sync probe: terminal `!cmd` (bashExecution) and flushed pending messages skip message_end, so verify by hash afterward. */
export function bridgeScheduleProbe(bridge: any, ms: number) {
  if (!bridge.relayV3 || !bridge.roomId) return;
  if (bridge.probeTimer) clearTimeout(bridge.probeTimer);
  bridge.probeTimer = setTimeout(() => {
    bridge.probeTimer = null;
    bridge.requestSync("probe");
  }, ms);
}

/** Check whether relay's stored slice matches a contiguous range [j-n+1, j] of local mirror L.
 *  Both head and tail hashes must match, plus every hash in tailHashes when provided (prevents duplicate appends on repeated content).
 *  Usually j = n-1; truncated snapshots start further into L. */
export function bridgeAlignTail(bridge: any, L: any[], info: any, hashFn: (m: any) => string = hashOf): number {
  const n = Number(info.msgCount) || 0;
  if (n <= 0 || L.length < n || !info.lastHash || !info.firstHash) return -1;
  const tail = Array.isArray(info.tailHashes) ? info.tailHashes.filter((h: any) => typeof h === "string" && h) : [];
  const hashes: string[] = new Array(L.length);
  const hAt = (i: number) => (hashes[i] !== undefined ? hashes[i] : (hashes[i] = hashFn(L[i])));
  const fits = (j: number) => {
    if (j - n + 1 < 0 || hAt(j) !== info.lastHash || hAt(j - n + 1) !== info.firstHash) return false;
    if (tail.length && j - tail.length + 1 < 0) return false;
    for (let t = 0; t < tail.length; t++) if (hAt(j - tail.length + 1 + t) !== tail[t]) return false;
    return true;
  };
  if (fits(n - 1)) return n - 1;
  for (let j = L.length - 1; j > n - 1; j--) if (fits(j)) return j;
  return -1;
}

export function bridgeSyncSnapshot(bridge: any, info: any) {
  try {
    if (!bridge.roomId) return;
    const L = bridge.mirror();
    if (!L) return;
    // Phase 3: for an enc room the relay anchors on envelope h values,
    // not hashOf. Accept both field spellings (lastHash/firstHash with
    // hashOf values in plaintext mode; lastH/firstH/tailHs with h values
    // in enc mode) and align with the matching hash function.
    const enc = bridge.encEntry(bridge.roomId);
    const norm = {
      ...info,
      msgCount: Number(info.msgCount) || 0,
      lastHash: info.lastH ?? info.lastHash,
      firstHash: info.firstH ?? info.firstHash,
      tailHashes: info.tailHs ?? info.tailHashes,
    };
    const n = norm.msgCount;
    // Even matching end anchors cannot verify a damaged middle record.
    // A full replay restores the live view without replacing suspect files.
    if (n === 0 || info.historyIncomplete === true) {
      if (L.length) bridge.pushSnapshot("seed", L);
      return;
    }
    const j = bridge.alignTail(L, norm, enc ? (m: any) => contentHashOf(enc.rck, shrinkImagesWithBudget(m)) : undefined);
    if (j >= 0) {
      const tail = L.slice(j + 1);
      if (!tail.length) return;
      const payload = enc
        ? bridge.serializeSnapshot(
            tail.map((m) => sealBody(enc.rck, shrinkImagesWithBudget(m))),
            { mode: "append", base: { count: n, hash: norm.lastHash }, enc: 1 },
            false,
            undefined,
            true,
          )
        : bridge.serializeSnapshot(tail.map((m) => shrinkDeep(m)), { mode: "append", base: { count: n, hash: norm.lastHash } });
      if (payload) {
        bridge.sendRaw(payload.json, { essential: true }, "snapshot");
        log("Appended mirror tail:", tail.length, "items");
        return;
      }
    }
    log("Mirror not contiguous with relay (relay", n, "items, local", L.length, "items); pushing full snapshot");
    bridge.pushSnapshot("realign", L);
  } catch (e: any) {
    log("Mirror sync failed:", e?.message);
  } finally {
    // When sync is already aligned or only appends tail, no snapshot frame is sent; re-push task list and remote queue in case relay restarted.
    try { bridge.pushTaskList(); } catch {}
    try { bridge.publishRemoteQueue(); } catch {}
  }
}

/** Serialize messages once and pack from the tail up to the frame budget (O(n)).
 *  Strings in any single message exceeding 1/4 budget are truncated (keeping head so hash stays unchanged).
 *  When allowDrop=false (append), return null if it doesn't fit so caller falls back to full snapshot. */
export function bridgeSerializeSnapshot(bridge: any, msgs: any[], extra: any, allowDrop = false, roomId?: string, preEnveloped = false): { json: string; dropped: number } | null {
  const budget = FRAME_MAX_BYTES - 64 * 1024;
  const parts: string[] = new Array(msgs.length);
  const sizes: number[] = new Array(msgs.length);
  for (let i = 0; i < msgs.length; i++) {
    let s: string;
    try {
      s = JSON.stringify(msgs[i]);
    } catch {
      s = JSON.stringify({ role: msgs[i] && msgs[i].role, timestamp: msgs[i] && msgs[i].timestamp, content: [{ type: "text", text: "[message cannot be serialized]" }] });
    }
    // Pre-enveloped items (Phase 3) skip the oversize string truncation:
    // truncating a ciphertext string would corrupt the envelope. Size
    // budgeting below still applies at whole-envelope granularity.
    if (!preEnveloped && s.length * 3 > budget / 4 && Buffer.byteLength(s, "utf8") > budget / 4) {
      s = JSON.stringify({ ...truncateStringsDeep(msgs[i], OVERSIZE_STRING_KEEP), truncated: true });
    }
    parts[i] = s;
    sizes[i] = Buffer.byteLength(s, "utf8") + 1;
  }
  let start = msgs.length;
  let total = 0;
  while (start > 0 && total + sizes[start - 1] <= budget) total += sizes[--start];
  const dropped = start;
  if (dropped && !allowDrop) return null;
  const head: any = { type: "snapshot", room: roomId || bridge.roomId, busy: bridge.busy, ...extra };
  if (dropped) {
    head.truncated = true;
    head.dropped = dropped;
  }
  const h = JSON.stringify(head);
  const json = h.slice(0, -1) + `,"messages":[` + parts.slice(start).join(",") + `]}`;
  return { json, dropped };
}

/** Full snapshot: relay uses seedOrMerge to decide resume vs generation replace. Drops oldest messages when over budget.
 *  Defaults to current room; resend_snapshot passes the room from the frame. */
export function bridgePushSnapshot(bridge: any, reason: string, pre?: any[], roomId?: string) {
  try {
    const room = roomId || bridge.roomId;
    if (!room) return;
    // Snapshots are business frames too: they wait for auth_result ok.
    // Every caller is reachable post-auth (post room_registered, relay
    // snapshot requests, the -- auth-gated -- requestSync fallback).
    if (!bridge.authed) return;
    // Phase 4 gate A: a key_stale room has no key to seal a snapshot
    // with, and a plaintext snapshot must never be seeded into its
    // encrypted relay generation. Withhold it loudly -- the same stop
    // as the crypto_required snapshot refusal below.
    if (bridge.keyStaleRooms.has(room)) {
      log("Error: room", room, "is in key_stale (current ACK cannot open existing wrap); snapshot withheld (will not fall back to plaintext)");
      return;
    }
    const L = pre || bridge.mirror();
    if (!L) return;
    // Phase 3: for the live enc room the snapshot carries envelopes, not
    // bodies (seed/sync path, design sections 4.1/7). A pending migration
    // adds its verification trailer (msgCount + lastHash of the sealed
    // generation) so the relay can verify before deleting plaintext.
    const enc = room === bridge.roomId ? bridge.encEntry(room) : null;
    const migrating = bridge.migrationPending?.roomId === room;
    if (migrating && (!enc || bridge.migrationTrailerSent || !L.length)) return;
    if (enc) {
      if (bridge.encWriteRejected) {
        log("Error: relay rejected encrypted write for this room with crypto_required; snapshot withheld (will not fall back to plaintext)");
        return;
      }
      const envs = L.map((m) => sealBody(enc.rck, shrinkImagesWithBudget(m)));
      const extra: any = { enc: 1 };
      if (migrating) {
        extra.ackFp = enc.ackFp;
        extra.rckWrap = enc.rckWrap;
        extra.migration = { msgCount: envs.length, lastHash: envs[envs.length - 1].h };
        bridge.migrationPending = { roomId: room, ...extra.migration };
      }
      // Only ordinary snapshots may drop older items. Never submit an
      // incomplete generation as a verified replacement.
      const out = bridge.serializeSnapshot(envs, extra, !migrating, room, true);
      if (!out) {
        if (migrating) log("Migration exceeds snapshot budget; keeping previous history:", room);
        return;
      }
      if (out.dropped) log("Encrypted snapshot exceeded budget; dropped", out.dropped, "oldest items");
      const sent = bridge.sendRaw(out.json, { essential: true }, "snapshot");
      if (migrating) bridge.migrationTrailerSent = sent;
      if (!sent) return;
      log("Pushed full encrypted snapshot (", reason, "):", envs.length - out.dropped, "items");
      return;
    }
    const out = bridge.serializeSnapshot(L.map((m) => shrinkDeep(m)), {}, true, room);
    if (!out) return;
    if (out.dropped) log("Snapshot exceeded budget; dropped", out.dropped, "oldest items,", L.length - out.dropped, "remaining");
    bridge.sendRaw(out.json, { essential: true }, "snapshot");
    log("Pushed full snapshot (", reason, "):", L.length - out.dropped, "items");
  } catch (e: any) {
    // sessionManager getter throws directly when runtime is stale (assertActive)
    log("Snapshot failed:", e?.message);
  }
}

/**
 * Translate pi 1.0.2 extension hooks into compaction_start / compaction_end frames expected by web clients.
 * Returns true if handled. Raw session_before_compact carries branchEntries / signal / preparation and is never sent.
 * session_compact omits compactionEntry, so completion still syncs via requestSync("compaction") in forward.
 */
export function bridgeTranslateCompactionHook(bridge: any, event: any): boolean {
  const t = event.type;
  if (t === "session_before_compact") {
    bridge.forward({
      type: "compaction_start",
      reason: event.reason ?? null,
      willRetry: !!event.willRetry,
    }, false);
    return true;
  }
  if (t === "session_compact") {
    bridge.forward({
      type: "compaction_end",
      aborted: false,
      reason: event.reason ?? null,
      willRetry: !!event.willRetry,
    }, false);
    return true;
  }
  if (t === "session_compact_failed") {
    bridge.forward(event, false);
    bridge.forward({
      type: "compaction_end",
      aborted: !!event.aborted,
      errorMessage: event.errorMessage ?? null,
      reason: event.reason ?? null,
      willRetry: !!event.willRetry,
    }, false);
    return true;
  }
  return false;
}

// Mirrors pi-ai's retry classification so extension-only hosts still surface auto_retry_* progress.
const NON_RETRYABLE_ERROR_RE = /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached|is not available on the Google AI Ultra plan|context.?length|prompt is too long|too many tokens|maximum context/i;
const RETRYABLE_ERROR_RE = /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|admission ceiling|rate.?limit|too many requests|^throttling error:|rate increased too quickly|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|provider.?(?:is.?)?temporarily.?unavailable|server.?error|internal.?error|provider.?returned.?(?:an.?)?error|"type"\s*:\s*"api_error"|exceeded request buffer limit while retrying upstream|unable to forward upstream|upstream.?request.?failed|upstream_stream_read_error|stream was interrupted|http\/?2 stream failed|upstream.?sse.?stream.?failed|network.?error|connection.?error|connection.?refused|connection.?lost|connection.?closed|other side closed|fetch failed|request to \S+ failed, reason:|getaddrinfo|(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])|connection reset by peer|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|websocket.?connection.?limit.?reached|stream ended (?:without|before)/i;

function isRetryableErrorMessage(msg: string): boolean {
  const s = msg.trim();
  if (!s || NON_RETRYABLE_ERROR_RE.test(s)) return false;
  return RETRYABLE_ERROR_RE.test(s);
}

function readPiRetrySettings(cwd: string | null): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
  const defaults = { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 };
  const agentDir = settingsAgentDir();
  const files = [path.join(agentDir, "settings.json")];
  if (cwd) files.push(path.join(cwd, ".pi", "settings.json"));
  let out = { ...defaults };
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const r = parsed && typeof parsed === "object" ? parsed.retry : null;
      if (!r || typeof r !== "object") continue;
      if (typeof r.enabled === "boolean") out.enabled = r.enabled;
      if (typeof r.maxRetries === "number" && Number.isFinite(r.maxRetries) && r.maxRetries >= 0) out.maxRetries = Math.floor(r.maxRetries);
      if (typeof r.baseDelayMs === "number" && Number.isFinite(r.baseDelayMs) && r.baseDelayMs > 0) out.baseDelayMs = r.baseDelayMs;
      if (typeof r.maxAgentDelayMs === "number" && Number.isFinite(r.maxAgentDelayMs) && r.maxAgentDelayMs > 0) out.maxAgentDelayMs = r.maxAgentDelayMs;
    } catch {}
  }
  return out;
}

export const DEFAULT_IDLE_TIMEOUT_MINUTES = 0;
export const IDLE_TIMEOUT_MAX_MINUTES = 1440;

/** Effective pi-remote host settings from env override > global settings.json > defaults. */
export function effectivePiRemoteSettings(env: any = process.env, home: string = os.homedir()): { idleTimeoutMinutes: number; launcher: string; idleTimeoutLocked?: boolean; launcherLocked?: boolean } {
  let saved: any = {};
  try {
    const file = settingsFilePath(env, home);
    const data = settingsReadFile(file).settings;
    if (data && data.piRemote && typeof data.piRemote === "object" && !Array.isArray(data.piRemote)) saved = data.piRemote;
  } catch {}
  const override = profileRuntimeOverrides(env);
  const idleTimeoutMinutes = override.idleTimeoutMinutes ??
    (Number.isSafeInteger(saved.idleTimeoutMinutes) && saved.idleTimeoutMinutes >= 0 && saved.idleTimeoutMinutes <= IDLE_TIMEOUT_MAX_MINUTES
      ? saved.idleTimeoutMinutes : DEFAULT_IDLE_TIMEOUT_MINUTES);
  const savedLauncher = typeof saved.launcher === "string" ? saved.launcher.trim().toLowerCase() : "";
  const launcher = override.launcher ??
    (["hidden", "tmux", "terminal", "console"].includes(savedLauncher) ? savedLauncher : "hidden");
  return {
    idleTimeoutMinutes, launcher,
    ...(override.idleTimeoutMinutes !== undefined ? { idleTimeoutLocked: true } : {}),
    ...(override.launcher ? { launcherLocked: true } : {}),
  };
}

/** Auto-kill applies only to background/remote-launched sessions (or explicit PI_REMOTE_IDLE_AUTO_KILL=1 opt-in). */
export function isIdleKillManaged(bridge: any, env: any = process.env): boolean {
  if (!bridge) return false;
  if (env && (env.PI_REMOTE_HIDDEN_SESSION === "1" || env.PI_REMOTE_IDLE_AUTO_KILL === "1")) return true;
  return typeof bridge.pidFilePath === "string" && bridge.pidFilePath.trim().length > 0;
}

export function bridgeCancelIdleKill(bridge: any) {
  if (!bridge) return;
  if (bridge.idleKillTimer) {
    clearTimeout(bridge.idleKillTimer);
    bridge.idleKillTimer = null;
  }
  bridge.idleKillAt = null;
}

function bridgeHasIdleBlocker(bridge: any): boolean {
  if (!bridge || bridge.closing || bridge.busy || bridge.compacting) return true;
  if (bridge.syntheticRetryActive || bridge.pendingRetryError) return true;
  if (bridge.dialogHeld && bridge.dialogHeld.size > 0) return true;
  if (bridge.tapOpenDialogs && bridge.tapOpenDialogs.size > 0) return true;
  if (bridge.activeShell && !bridge.activeShell.closed) return true;
  return false;
}

function executeIdleKill(bridge: any, mins: number, opts: { exit?: (code: number) => void; exitDelayMs?: number } = {}) {
  if (!bridge || bridge.closing || bridge.pidStopping) return;
  bridgeCancelIdleKill(bridge);
  bridge.pidStopping = true;
  log(`Idle timeout reached (${mins}m after last reply); shutting down background session`);
  try { bridge.stop(); } catch {}
  try {
    if (bridge.ctx && typeof bridge.ctx.shutdown === "function") bridge.ctx.shutdown();
  } catch {}
  const exitFn = typeof opts.exit === "function" ? opts.exit : (code: number) => process.exit(code);
  const delayMs = Number.isFinite(opts.exitDelayMs) && (opts.exitDelayMs as number) >= 0 ? (opts.exitDelayMs as number) : 250;
  const t = setTimeout(() => { try { exitFn(0); } catch {} }, delayMs);
  if (t && typeof t.unref === "function") t.unref();
}

export function bridgeScheduleIdleKill(
  bridge: any,
  opts: { env?: any; home?: string; now?: number; exit?: (code: number) => void; exitDelayMs?: number; minDelayMs?: number } = {},
): number | null {
  bridgeCancelIdleKill(bridge);
  const env = opts.env || process.env;
  if (!isIdleKillManaged(bridge, env)) return null;
  if (!(bridge.lastReplyAt > 0) || bridgeHasIdleBlocker(bridge)) return null;
  const mins = effectivePiRemoteSettings(env, opts.home).idleTimeoutMinutes;
  if (!(mins > 0)) return null;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const targetAt = bridge.lastReplyAt + mins * 60_000;
  const minDelay = typeof opts.minDelayMs === "number" && opts.minDelayMs >= 0 ? opts.minDelayMs : 50;
  const waitMs = Math.max(minDelay, targetAt - now);
  bridge.idleKillAt = targetAt;
  bridge.idleKillTimer = setTimeout(() => {
    bridge.idleKillTimer = null;
    if (bridgeHasIdleBlocker(bridge) || !isIdleKillManaged(bridge, env)) {
      bridge.idleKillAt = null;
      return;
    }
    // Re-read settings.json right before killing in case the timeout was raised or disabled externally.
    const latestMins = effectivePiRemoteSettings(env, opts.home).idleTimeoutMinutes;
    if (!(latestMins > 0)) {
      bridge.idleKillAt = null;
      return;
    }
    const latestTarget = bridge.lastReplyAt + latestMins * 60_000;
    if (Date.now() < latestTarget) {
      bridgeScheduleIdleKill(bridge, opts);
      return;
    }
    executeIdleKill(bridge, latestMins, opts);
  }, waitMs);
  if (bridge.idleKillTimer && typeof bridge.idleKillTimer.unref === "function") bridge.idleKillTimer.unref();
  return targetAt;
}

export function bridgeApplyIdleTimeout(bridge: any, env: any = process.env, opts: { home?: string; exit?: (code: number) => void; exitDelayMs?: number } = {}) {
  return bridgeScheduleIdleKill(bridge, { env, ...opts, minDelayMs: 500 });
}

export function bridgeResetRetryState(bridge: any) {
  bridge.pendingRetryError = null;
  bridge.syntheticRetryAttempt = 0;
  bridge.syntheticRetryActive = false;
  bridge.lastRetryError = null;
}

function bridgeTrackSyntheticRetry(bridge: any, event: any) {
  const t = event.type;
  if (t === "auto_retry_start" || t === "auto_retry_end") {
    bridge.nativeRetrySeen = true;
    bridgeResetRetryState(bridge);
    return;
  }
  if (bridge.nativeRetrySeen) return;

  if (t === "message_end" && event.message && event.message.role === "assistant") {
    const stopReason = event.message.stopReason;
    const errText = typeof event.message.errorMessage === "string" ? event.message.errorMessage : "";
    if (stopReason === "error" && isRetryableErrorMessage(errText)) {
      bridge.pendingRetryError = errText || "Unknown error";
      bridge.lastRetryError = bridge.pendingRetryError;
    } else if (stopReason === "aborted") {
      bridge.pendingRetryError = null;
      if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
        const attempt = bridge.syntheticRetryAttempt;
        bridgeResetRetryState(bridge);
        bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" }, false);
      }
    } else if (stopReason !== "error") {
      bridge.pendingRetryError = null;
      if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
        const attempt = bridge.syntheticRetryAttempt;
        bridgeResetRetryState(bridge);
        bridge.forward({ type: "auto_retry_end", success: true, attempt }, false);
      }
    } else {
      bridge.pendingRetryError = null;
      if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
        const attempt = bridge.syntheticRetryAttempt;
        bridgeResetRetryState(bridge);
        bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError: errText || "Unknown error" }, false);
      }
    }
    return;
  }

  if (t === "agent_end") {
    if (event.willRetry || !bridge.pendingRetryError) return;
    const settings = readPiRetrySettings(bridge.cwd);
    const errText = bridge.pendingRetryError;
    bridge.pendingRetryError = null;
    if (settings.enabled && bridge.syntheticRetryAttempt < settings.maxRetries) {
      bridge.syntheticRetryAttempt += 1;
      bridge.syntheticRetryActive = true;
      bridge.lastRetryError = errText;
      const delayMs = Math.min(settings.baseDelayMs * Math.pow(2, bridge.syntheticRetryAttempt - 1), settings.maxAgentDelayMs);
      bridge.setBusy(true);
      bridge.forward({
        type: "auto_retry_start",
        attempt: bridge.syntheticRetryAttempt,
        maxAttempts: settings.maxRetries,
        delayMs,
        errorMessage: errText,
      }, false);
    } else if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
      const attempt = bridge.syntheticRetryAttempt;
      bridgeResetRetryState(bridge);
      bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError: errText }, false);
    }
    return;
  }

  if (t === "agent_settled") {
    if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
      const attempt = bridge.syntheticRetryAttempt;
      const finalError = bridge.lastRetryError || "Retry cancelled";
      bridgeResetRetryState(bridge);
      bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError }, false);
    } else {
      bridgeResetRetryState(bridge);
    }
  }
}

/** Event forwarding: preserves every event in order; payloads go through projectEvent and deltas coalesce via emitEvent.
 *  Never throws into pi's event loop. translate=false avoids recursion from session_compact_failed. */
export function bridgeForward(bridge: any, event: any, translate = true) {
  if (!event || !bridge.roomId) return;
  // Emit queue changes before this frame (matching pi's ordering). Skip queue_update to prevent recursion.
  if (event.type !== "queue_update") {
    try { bridge.syncOutboundQueue(event); } catch (e: any) { log("Outbound queue update failed:", event.type, e?.message); }
  }
  if (translate && bridge.translateCompactionHook(event)) return;
  const t = event.type;
  if (t === "agent_settled" && event.aborted === true) bridge.noteTurnStopped("local");
  if (t === "before_agent_start" || t === "agent_start") bridge.turnStopped = false;
  // dialog tap self-check/self-heal inspects raw event kind before projection
  if (t === "ui_prompt_start") { try { bridge.noteUiPromptSignal(event); } catch {} }
  // Official isCompacting flag for get_state (rpc-commands.md §get_state)
  if (t === "compaction_start") bridge.compacting = true;
  else if (t === "compaction_end") bridge.compacting = false;
  // Internal lifecycle events stay local and do not occupy wire traffic
  if (INTERNAL_EVENTS.has(t)) return;
  bridge.trackDelivery(event);
  let ev: any;
  try {
    // Notify hooks use allowlist projection to prevent leaking sensitive or non-serializable fields
    ev = NOTIFY_PROJECTED.has(t) ? projectNotifyEvent(event) : projectEvent(event);
  } catch (e: any) {
    log("Event projection failed (skipped):", t, e?.message);
    return;
  }
  if (ev && bridge.turnStopped && stoppedMarkable(ev)) ev = { ...ev, stopped: true };
  // Live message_end with omitted image lacks entryId until appendMessage finishes; pause frame and queue followers.
  const waitingAddress = !!ev && t === "message_end" && bridge.beginImageAddressWait(event, ev);
  if (ev && !waitingAddress) bridge.emitEvent(ev);
  // Local abort (e.g. terminal Esc): an aborted assistant message marks the turn stopped for trailing events.
  if (t === "message_end" && event.message && event.message.role === "assistant" && event.message.stopReason === "aborted") {
    bridge.noteTurnStopped("local");
  }
  // entry_appended carries the persisted entry: attach image address and release if matching.
  if (t === "entry_appended") bridge.tryResolveImageAddress(event.entry);
  // Task list is derived extension state: emit on tool completion and plan entry append
  if (t === "tool_execution_end") {
    bridge.pushTaskListFromTool(event);
    try { bridgeInvalidateFileCacheForTool(bridge, event); } catch {}
  }
  else if (t === "entry_appended") bridge.pushTaskListFromEntry(event.entry);
  else if (t === "turn_start") {
    // Pi 1.10 sends entry_appended to RPC listeners but not to extension
    // hooks. A plan appended in agent_start is already the leaf here.
    // Read only that leaf, never a whole history on each tool round.
    try {
      const sm = bridge.ctx?.sessionManager;
      if (typeof sm?.getLeafEntry === "function") bridge.pushTaskListFromEntry(sm.getLeafEntry());
    } catch { /* a switching session can invalidate the previous context */ }
  }
  // Asynchronously prefetch small files referenced in assistant replies to the relay's 5-min temporary cache
  if (t === "message_end" && event.message && event.message.role === "assistant") {
    try { bridgePrefetchMessageFiles(bridge, event.message); } catch {}
  }
  // Compaction only appends a compaction entry: sync tail without epoch bump
  if (t === "compaction_end" && !event.aborted) bridge.requestSync("compaction");
  // Terminal /tree switched the active branch: bump epoch to replace full contents
  else if (t === "session_tree") bridge.bumpEpoch("session_tree");
  // Terminal `!cmd` bashExecution skips message_end and persists on completion
  else if (t === "user_bash") bridge.scheduleProbe(2000);
  else if (t === "bash_execution_update") bridge.scheduleProbe(1500);
  // Update live usage totals after assistant message or compaction
  if (t === "compaction_end" || (t === "message_end" && event.message && event.message.role === "assistant")) bridge.pushUsage();
  if (t === "session_info_changed") {
    bridge.sessionName = event.name ? String(event.name) : null;
    bridge.nameDirty = true;
    // Rename only needs lightweight room_label rather than full room_register
    // Pre-auth the label send waits: the name rides the next room_register
    // payload anyway (onAuthSuccess re-registers with the current name).
    if (bridge.roomId && bridge.authed) {
      if (bridge.noRoomLabel) bridge.send({ type: "room_register", room: bridge.roomPayload() });
      else bridge.send({ type: "room_label", room: bridge.roomId, label: bridge.roomPayload().label, sessionName: bridge.sessionName || null });
    }
    if (bridge.roomId) bridge.enqueueManifest({ ids: [bridge.roomId] });
  }
  if (translate) {
    try { bridgeTrackSyntheticRetry(bridge, event); } catch (e: any) { log("Retry status tracking failed:", e?.message); }
  }
  // Idle auto-kill tracking: cancel on any activity or open wait; re-arm once idle after a reply.
  if (
    t === "before_agent_start" || t === "agent_start" || t === "turn_start" ||
    t === "compaction_start" || t === "auto_retry_start" || t === "ui_prompt_start" || t === "dialog_open" ||
    (t === "message_start" && event.message && event.message.role === "user")
  ) {
    bridgeCancelIdleKill(bridge);
  } else if (t === "message_end" && event.message && event.message.role === "assistant" && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
    bridge.lastReplyAt = Date.now();
  } else if (t === "agent_settled") {
    if (!bridge.syntheticRetryActive && !bridge.pendingRetryError) {
      bridge.lastReplyAt = Date.now();
      bridgeScheduleIdleKill(bridge);
    }
  } else if (t === "compaction_end" || t === "auto_retry_end" || t === "dialog_close" || t === "ui_prompt_end") {
    bridgeScheduleIdleKill(bridge);
  }
  // Remote queue turn boundaries: turn_end flushes steer; agent_settled also flushes follow_up.
  // Inject after emitting the boundary event so synchronous events from sendUserMessage stay ordered after it.
  if (t === "turn_end" || t === "agent_settled") {
    try {
      bridge.flushRemoteQueue(t === "turn_end" ? "turn_end" : "settled");
    } catch (e: any) {
      log("Remote queue injection failed:", e?.message);
    }
  }
}

export function bridgeSetBusy(bridge: any, b: boolean) {
  if (bridge.busy === b) return;
  bridge.busy = b;
  if (bridge.roomId) {
    bridge.flushPending();
    // The busy flag itself is kept current; only the wire send waits
    // for auth (onAuthSuccess re-sends the current value).
    if (bridge.authed) bridge.send({ type: "state", room: bridge.roomId, busy: b }, { essential: true });
  }
}

export function bridgeIsIdleNow(bridge: any): boolean {
  try {
    if (bridge.ctx && typeof bridge.ctx.isIdle === "function") return !!bridge.ctx.isIdle();
  } catch {}
  return !bridge.busy;
}

/** User stopped this turn: emit turn_stopped immediately before pi's trailing events, which forward marks stopped:true.
 *  Remote stop while idle is ignored (nothing running); local abort is already evidence of a stop. */
export function bridgeNoteTurnStopped(bridge: any, source: "remote" | "local") {
  if (bridge.turnStopped) return;
  if (source === "remote" && bridge.isIdleNow()) return;
  bridge.turnStopped = true;
  if (bridge.roomId) bridge.emitEvent({ type: "turn_stopped", source, at: Date.now() });
}

/** Retryable auth failure: close this socket and reconnect using current backoff.
 *  Only retry when explicitly marked retryable by relay/protocol table; revocation or bad tokens still halt permanently. */
export function bridgeRetryAuthLater(bridge: any, code: string, error: any) {
  const wait = bridge.backoff;
  log("Relay auth temporarily failed (retryable); reconnecting with backoff:", code || "(no code)", error || "", "in " + Math.round(wait / 1000) + "s");
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(4001, "auth retryable"); } catch {}
  }
  bridge.scheduleReconnect();
}

/** A cancelled refresh cannot publish a partial usage cache, respond on
 * another connection, or delay the next reader with queued work. */
export function bridgeRefreshUsage(bridge: any, msg: any): Promise<any> {
  const requestId = typeof msg?.requestId === "string" ? msg.requestId : "";
  const deviceId = String((process.env.PI_REMOTE_DEVICE_ID || "").trim());
  if (!bridge.authed || !bridge.connected || (msg?.deviceId && msg.deviceId !== deviceId)) return Promise.resolve();
  const socket = bridge.ws;
  const prior = bridge.usageReads.get(requestId);
  if (prior && prior.socket === socket && !prior.controller.signal.aborted) return bridge.usageQueue;
  prior?.controller.abort();
  const controller = new AbortController();
  const read = { deviceId, socket, controller };
  bridge.usageReads.set(requestId, read);
  const current = () => bridge.ws === socket && bridge.authed && bridge.connected &&
    !controller.signal.aborted && bridge.usageReads.get(requestId) === read;
  bridge.usageQueue = bridge.usageQueue.then(async () => {
    if (!current()) return;
    let snapshot: any = null;
    try {
      const result = await usageScanSnapshot({ deviceId: deviceId || undefined, sources: piSessionSources(bridge), signal: controller.signal });
      snapshot = result && result.snapshot;
    } catch (e: any) {
      if (!current()) return;
      log("Usage refresh failed (returning empty snapshot):", e?.message);
    }
    if (!current()) return;
    if (!snapshot) snapshot = usageEmptySnapshot({ deviceId: deviceId || undefined });
    bridge.send({ type: "usage_snapshot", deviceId, requestId, snapshot });
  }).catch((e: any) => { log("Usage refresh queue error:", e?.message); }).finally(() => {
    if (bridge.usageReads.get(requestId) === read) bridge.usageReads.delete(requestId);
  });
  return bridge.usageQueue;
}

/** Post-auth catch-up, run exactly once per connection from the
 *  auth_result ok branch: re-register the room and re-push busy state,
 *  usage and the session manifest. This block used to run in onopen,
 *  right behind the auth frame -- safe for token auth (the relay
 *  authenticates synchronously while reading the auth frame) but fatal
 *  for key auth, whose challenge round trip leaves the connection
 *  unauthenticated for a full RTT: the followers arrived pre-auth, the
 *  relay treated them as an auth failure, and this bridge latched
 *  authFailed on the strength of a frame that was never a credential
 *  check. It must go through room_register, not the lightweight sync:
 *  a fresh relay-side connection has no room binding yet (the relay may
 *  have restarted), so a bare sync would be ignored. */
export function bridgeOnAuthSuccess(bridge: any) {
  if (bridge.authReplayDone) return;
  bridge.authReplayDone = true;
  if (!bridge.roomId) return;
  bridge.requestSync("reconnect", true);
  bridge.send({ type: "state", room: bridge.roomId, busy: bridge.busy });
  bridge._lastUsagePayload = "";
  bridge.pushUsage("reconnect");
  bridge.manifestArmed = true;
  bridge.enqueueManifest({ full: true });
}

export function bridgeHandle(bridge: any, msg: any) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "auth_result") {
    bridge.clearAuthDeadline();
    bridge.authed = !!msg.ok;
    if (!msg.ok) {
      const code = typeof msg.code === "string" ? msg.code : "";
      const known = !!code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code);
      // Prefer explicit retryable flag from relay; fall back to protocol table for older relays.
      const retryable = typeof msg.retryable === "boolean"
        ? msg.retryable
        : !!(known && (PROTOCOL.errors as any)[code].retryable);
      if (retryable) {
        bridge.retryAuthLater(code, msg.error);
        return;
      }
      bridge.authFailed = true;
      if (msg.code === "profile_mismatch") {
        log("Check the configured personal relay account before restarting Pi.");
        try { bridge.ws?.close(4001, "profile mismatch"); } catch {}
        return;
      }
      const hint = msg.code === "device_revoked" || msg.code === "device_mismatch"
        ? "(stopped reconnecting: generate a pairing code on the web, run attach --pair on this host, then restart pi)"
        : "(stopped reconnecting: fix PI_REMOTE_TOKEN in .env or re-pair, then restart pi)";
      log("Relay auth failed:", msg.code || "", msg.error, hint);
      try { bridge.ws && bridge.ws.close(4001, "auth failed"); } catch {}
      return;
    }
    // Reset backoff only after auth succeeds (handshake alone doesn't prove peer health).
    bridge.authFailed = false;
    bridge.backoff = RECONNECT_MIN;
    bridge.applyRelayCaps(msg);
    // Encryption phase 1: enable ACK custody logic only when we hold a device key and relay accepted key auth (auth:"key").
    if (bridge.deviceKey) {
      if (bridge.relayAuth === "key") bridge.noteKeyAuthed(msg);
      else log("Device key is loaded, but relay did not use key auth (auth=" + (bridge.relayAuth || "null") + "); running as token connection without ACK logic");
    }
    bridge.onAuthSuccess();
    return;
  }
  if (msg.type === "auth_challenge") {
    // Encryption phase 1 (section 3.3): relay challenge for key auth. Sign domain-separated input with DIK within the existing 15s auth deadline.
    // Never fall back to token auth on signing failure; let the auth deadline close the socket.
    if (!bridge.deviceKey || !bridge.pendingClientNonce) {
      log("Received auth_challenge while not in key mode; ignored (no reply)");
      return;
    }
    const sig = signAuthChallenge(bridge.deviceKey, msg.nonce, bridge.pendingClientNonce);
    if (!sig) {
      log("Invalid auth_challenge material or signing failed; not replying (waiting for auth deadline)");
      return;
    }
    bridge.send({ type: "auth_response", sig }, { essential: true });
    return;
  }
  if (msg.type === "content_key_grant") {
    // Encryption phase 1 (section 3.2): ACK grant relayed from an online key holder; unwrap and save to key file.
    bridge.acceptContentKeyGrant(msg);
    return;
  }
  if (msg.type === "content_key_request") {
    // Phase 2 (design sections 3.2/7): a peer end of this account (device or
    // viewer) asks the online key holders for the ACK; answer only when this
    // device actually holds it (see answerContentKeyRequest).
    bridge.answerContentKeyRequest(msg);
    return;
  }
  if (msg.type === "migration_result") {
    // Phase 3 (design section 5): the relay verified the migrated
    // generation (msgCount + lastHash) and -- only on success -- deleted
    // the plaintext generation. On failure both generations stay put and
    // the migration may be re-entered; nothing is silently dropped here.
    const room = typeof msg.room === "string" ? msg.room : "";
    if (bridge.migrationPending && room === bridge.migrationPending.roomId) {
      bridge.migrationTrailerSent = false;
      if (msg.ok) {
        log("Room", room, "migration completed: relay verified msgCount/lastHash and deleted plaintext generation");
        bridge.plainHistoryRooms.delete(room);
        bridge.relayEncRooms.add(room);
        const needsSync = bridge.migrationPending.needsSync;
        bridge.migrationPending = null;
        if (needsSync) bridge.scheduleProbe(0);
        if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
          bridge.closeActiveShell("room_encrypted");
        }
      } else {
        log("Error: room", room, "migration verification failed (", msg.reason || msg.message || "no reason provided", "); relay kept both generations and can retry");
      }
    } else {
      log("Received migration_result (room", room + ", ok=" + !!msg.ok + "), no migration pending");
    }
    return;
  }
  if (msg.type === "error") {
    if (msg.code === "crypto_required") {
      // The relay refused an enc write (or an enc-room interaction from a
      // non-cap end). Never retry as plaintext: stop body sends for the
      // room on this connection and say so loudly (design section 4.1
      // version gate + section 7 error vocabulary).
      bridge.encWriteRejected = true;
      log("Error: relay rejected encrypted room operation with crypto_required (", msg.message || "", "); stopping body sends on this connection (no plaintext fallback)");
    }
    if (msg.code === "profile_mismatch") {
      bridge.authFailed = true;
      log("This device belongs to a different personal profile. Check the configured relay account before restarting Pi.");
      try { bridge.ws?.close(4001, "profile mismatch"); } catch {}
      return;
    }
    if (msg.code === "device_mismatch") log("Relay rejected frame mismatched with device token:", msg.message || "");
    // key_mismatch is a reconciliation warning (design section 3.5), not an
    // auth failure: warn loudly, never touch the held keys automatically.
    if (msg.code === "key_mismatch") bridge.noteKeyMismatch(msg.message || "");
    // Legacy relay doesn't recognize room_label: fall back to full room_register
    if (msg.code === "unknown_type" && /room_label/.test(String(msg.message || ""))) {
      bridge.noRoomLabel = true;
      if (bridge.roomId) bridge.send({ type: "room_register", room: bridge.roomPayload() });
    }
    if (msg.code === "unknown_type" && /file_cache_(?:put|invalidate)/.test(String(msg.message || ""))) {
      bridge.noFileCache = true;
    }
    if (msg.code === "unknown_type" && !bridge._unknownLogged) {
      bridge._unknownLogged = true;
      log("Relay does not support new frame; degrading manifest/window features:", msg.message || "");
    }
    return;
  }
  if (msg.type === "key_mismatch") {
    // Defensive: the warning is registered as an error code (handled in the
    // error branch above); if a relay ever sends it as a bare frame type,
    // react the same way instead of dropping it silently.
    bridge.noteKeyMismatch(typeof msg.message === "string" ? msg.message : "");
    return;
  }
  if (msg.type === "session_resync") {
    if (bridge.authed && bridge.relayCaps?.has("session.resync") && msg.deviceId === deviceIdentity().deviceId &&
        typeof msg.resyncId === "string" && /^[a-f0-9]{32}$/.test(msg.resyncId)) {
      bridge.enqueueManifest({ full: true, resyncId: msg.resyncId });
    }
    return;
  }
  if (msg.type === "message_receipt") {
    if (!bridge.authed || !bridge.relayCaps?.has("msg.receipts") || msg.room !== bridge.roomId) return;
    const cid = validCid(msg.cid);
    if (cid && bridge.pendingMessageReceipts.get(cid)?.type === msg.eventType) bridge.pendingMessageReceipts.delete(cid);
    return;
  }
  if (msg.type === "room_registered") {
    if (!bridge.roomId || String(msg.room) !== bridge.roomId) return;
    bridge.relayV3 = true;
    bridge.confirmedRoom = bridge.roomId;
    if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
    // A migration offer replaces regular alignment until the relay verifies it.
    if (!bridge.noteRoomCrypto(msg)) bridge.syncSnapshot(msg);
    replayMessageReceipts(bridge);
    // After sync completes, republish observe-only frames for dialogs handed back to local (finding A-5)
    // so they follow the snapshot frame and aren't wiped by relay alignment.
    bridge.republishLocalDialogs();
    // Re-report the full ext_status snapshot once registration has
    // completed. The relay caches it per room and serves it to late
    // subscribers, but any emit fired before registration completed is
    // dropped by the relay's room-ownership check, and an idle session
    // may never emit again -- without this, a viewer that joins later
    // waits forever for the device switch truth and its settings
    // switches stay stuck in the pending/disabled state.
    try { bridge.emitExtStatus(); } catch {}
    return;
  }
  if (msg.type === "snapshot_request") {
    if (!bridge.roomId || String(msg.room) !== bridge.roomId) return;
    log("Relay requested full snapshot:", msg.reason || "");
    bridge.pushSnapshot("snapshot_request");
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
    return;
  }
  if (msg.type === "resend_snapshot") {
    const room = msg.room != null && msg.room !== "" ? String(msg.room) : bridge.roomId;
    if (!room || (bridge.roomId && String(room) !== String(bridge.roomId))) {
      log("Ignoring resend_snapshot for other room:", room);
      return;
    }
    log("Relay requested snapshot resend");
    bridge.pushSnapshot("resend_snapshot", undefined, String(room));
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
    return;
  }
  if (msg.type === "ext_status_request") {
    const room = msg.room != null && msg.room !== "" ? String(msg.room) : bridge.roomId;
    if (!room || (bridge.roomId && String(room) !== String(bridge.roomId))) {
      log("Ignoring ext_status_request for other room:", room);
      return;
    }
    // The relay's per-room cache of this snapshot is empty (cleared on
    // re-registration, or never warmed) and a viewer is waiting on it:
    // re-send the full snapshot so the relay can cache it and the
    // viewer can adopt the device switch truth.
    try { bridge.emitExtStatus(); } catch {}
    return;
  }
  if (msg.type === "usage_cancel") {
    const read = bridge.usageReads.get(msg.requestId);
    if (bridge.authed && bridge.relayCaps?.has("usage.cancel") && read && read.socket === bridge.ws &&
        read.deviceId === msg.deviceId) read.controller.abort();
    return;
  }
  if (msg.type === "usage_refresh") {
    // P10: viewer opened settings -> relay forwards; scan incrementally and reply usage_snapshot
    bridge.refreshUsage(msg);
    return;
  }
  if (msg.type === "dialog_gate") {
    // Relay-pushed viewer presence gate (subscriber count 0 <-> >0, or re-sent on reconnect)
    const hasViewers = msg.hasViewers === true;
    const flippedOff = bridge.dialogGateHasViewers && !hasViewers;
    bridge.dialogGateHasViewers = hasViewers;
    if (flippedOff) {
      // All viewers left: release held dialogs back to local immediately instead of waiting for timeout (fail-open invariant)
      try { bridge.releaseAllHeldDialogs("local"); } catch {}
    } else if (hasViewers) {
      // Viewer joined/reconnected: promote any waiting reclaimable local ask_user dialog to a remote answerable card
      try { bridge.reclaimLocalDialogs(); } catch {}
    }
    return;
  }
  if (msg.type === "dialog_answer_switch") {
    // Switch update (UI -> relay -> bridge): in-memory only, defaults to on (env can opt out)
    const enabled = msg.enabled === true;
    if (enabled !== bridge.dialogAnswerEnabled) {
      bridge.dialogAnswerEnabled = enabled;
      log("Remote dialog answer takeover:", enabled ? "on (requires viewers online)" : "off");
      try { bridge.emitExtStatus(); } catch {}
      if (!enabled) {
        // Switch turned off: release held dialogs to local immediately (fail-open)
        try { bridge.releaseAllHeldDialogs("local"); } catch {}
      } else {
        // Switch turned on (including clicking "Enable web answering" on a read-only card): promote waiting local ask_user dialogs
        try { bridge.reclaimLocalDialogs(); } catch {}
      }
    }
    return;
  }
  if (msg.type === "ask_user_switch") {
    // G1 switch update (in-memory only, resets to env default on restart)
    bridge.setAskUserEnabled(msg.enabled === true);
    return;
  }
  if (msg.type === "approval_gate_switch") {
    // G2 switch update: enabled required; tier (high-risk|all-non-readonly|list) and tools optional
    bridge.setApprovalGate({ enabled: msg.enabled === true, tier: msg.tier, tools: msg.tools });
    return;
  }
  if (msg.type === "dialog_answer") {
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      // Answer targeting another session: reply dialog_gone so the caller withdraws it
      if (typeof msg.aid === "string" && msg.aid) {
        try { bridge.send({ type: "dialog_answer_result", aid: msg.aid, dialogId: typeof msg.dialogId === "string" ? msg.dialogId : "", ok: false, code: "dialog_gone" }); } catch {}
      }
      return;
    }
    bridge.noteDialogAnswer(msg);
    return;
  }
  if (msg.type === "message") {
    const cid = validCid(msg.cid);
    // Old room may still be online during session switch: report failure back to original room
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      log("Ignoring message injection for other session:", msg.room, "!=", bridge.roomId);
      bridge.failRemote(msg.enc === 1 ? "" : String(msg.text ?? ""), "Target session changed; message was not injected", String(msg.room), cid, "session_switched");
      return;
    }
    if (msg.enc === 1) {
      if (typeof msg.ct !== "string" || !msg.ct) {
        bridge.failRemote("", "Encrypted message is missing ciphertext; message was not injected", null, cid, "bad_args");
        return;
      }
      const enc = bridge.encEntry(bridge.roomId);
      if (!enc) {
        bridge.failRemote("", "Content key for the current room is not ready; message was not injected", null, cid, "crypto_required");
        return;
      }
      const text = decryptTextCt(enc.rck, msg.ct);
      if (text === null) {
        bridge.failRemote("", "Failed to decrypt encrypted message; message was not injected", null, cid, "bad_args");
        return;
      }
      if (typeof msg.h === "string" && msg.h) {
        const expectedH = remoteHashOf(enc.rck, text);
        const a = Buffer.from(expectedH, "utf8");
        const b = Buffer.from(msg.h, "utf8");
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          bridge.failRemote("", "Failed to verify encrypted message; message was not injected", null, cid, "bad_args");
          return;
        }
      }
      void bridge.inject(text, cid);
      return;
    }
    void bridge.inject(String(msg.text ?? ""), cid);
    return;
  }
  if (msg.type === "command") {
    bridge.runCommand(msg);
    return;
  }
  if (msg.type === "abort") {
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      log("Ignoring abort for other session:", msg.room, "!=", bridge.roomId);
      return;
    }
    // Share the queue barrier and session checks with command-based stops.
    void bridge.cmdAbort().catch((e: any) => log("abort failed:", e?.message));
    return;
  }
}

// ================ [source: extension/src/bridge-queue.ts] ================
/* ---------- Remote message injection ---------- */
const STOP_IN_PROGRESS = "A stop request is in progress. Wait for the host before sending another message.";
const ACCEPTED_CID_TTL_MS = 10 * 60 * 1000;
const ACCEPTED_CID_LIMIT = 256;

function rememberAcceptedCid(bridge: any, cid?: string | null) {
  if (!cid || !bridge.roomId) return;
  const seen: Map<string, number> = bridge.acceptedMessageCids;
  const key = bridge.roomId + "\0" + cid;
  seen.delete(key);
  seen.set(key, performance.now());
  if (seen.size > ACCEPTED_CID_LIMIT) seen.delete(seen.keys().next().value!);
}

const MESSAGE_FINAL_TYPES = new Set(["remote_message_delivered", "remote_message_failed", "remote_message_canceled"]);
const MESSAGE_FINAL_LIMIT = 200;

function receiptScope(bridge: any) {
  const { accountId, deviceId } = deviceIdentity();
  return JSON.stringify([accountId, deviceId, bridge.roomId, bridge.gen]);
}

/** Only terminal metadata is recoverable. In particular, never cache a failure's
 * free-form error, body text, attachment data or the original event object. */
export function rememberMessageReceipt(bridge: any, event: any): string | undefined {
  if (!MESSAGE_FINAL_TYPES.has(event?.type)) return;
  const cid = validCid(event.cid);
  if (!cid) return;
  const pending = bridge.pendingMessageReceipts;
  pending.delete(cid);
  // Elapsed time in this process is independent of wall-clock corrections.
  // Keep the calendar timestamp only for the outgoing event.
  pending.set(cid, { type: event.type, scope: receiptScope(bridge), at: Date.now(), observed: performance.now() });
  if (pending.size > MESSAGE_FINAL_LIMIT) pending.delete(pending.keys().next().value);
  return cid;
}

export function replayMessageReceipts(bridge: any) {
  const pending = bridge.pendingMessageReceipts;
  if (!bridge.authed || !pending.size) return;
  const scope = receiptScope(bridge);
  const now = performance.now();
  for (const [cid, receipt] of pending) {
    if (receipt.scope !== scope || now - receipt.observed >= ACCEPTED_CID_TTL_MS) {
      pending.delete(cid);
      continue;
    }
    const event = { type: receipt.type, cid, at: receipt.at };
    const sent = bridge.send({ type: "event", room: bridge.roomId, receiptReplay: true, event }, { essential: true });
    if (!sent) break;
    if (!bridge.relayCaps?.has("msg.receipts")) pending.delete(cid);
  }
}

function alreadyAcceptedCid(bridge: any, cid?: string) {
  if (!cid || !bridge.roomId) return false;
  // Both lists belong to the current session. A long turn can outlive the recent-ID window.
  if (bridge.remoteQueue.some((item) => item.cid === cid && item.status === "pending")) return true;
  if (bridge.pendingDeliveries.some((entry) => entry.room === bridge.roomId && entry.cid === cid)) return true;
  const at = bridge.acceptedMessageCids.get(bridge.roomId + "\0" + cid);
  return at !== undefined && performance.now() - at < ACCEPTED_CID_TTL_MS;
}

/** Catch cases pi cannot reject synchronously and only surfaces later (compacting and missing model always throw) */
export function bridgeCannotPrompt(bridge: any): RemoteError | null {
  if (bridge.pendingStop) return new RemoteError("busy", STOP_IN_PROGRESS);
  if (!bridge.pi) return new RemoteError("not_ready", "Extension is not ready");
  if (bridge.compacting) return new RemoteError("compacting", "pi is compacting context; message was not injected (resend after compaction finishes)");
  try {
    if (bridge.ctx && "model" in bridge.ctx && !bridge.ctx.model) return new RemoteError("no_model", "No model selected in pi; message was not injected");
  } catch {}
  return null;
}

/** get_commands catalog (pi extension API); returns null if unavailable (callers must not reject commands based on null). */
export function bridgeCommandCatalog(bridge: any): any[] | null {
  try {
    if (!bridge.pi || typeof bridge.pi.getCommands !== "function") return null;
    const list = bridge.pi.getCommands();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** When expanding on injection, check whether it's a registered extension command: extension commands run before compaction/model checks in pi. */
export function bridgeIsExtensionCommand(bridge: any, text: string): boolean {
  try {
    const name = String(text || "").replace(/^\//, "").split(/\s+/, 1)[0];
    const list = bridge.commandCatalog();
    if (!name || !list) return false;
    const hit = list.find((c: any) => c && String(c.name) === name);
    return !!hit && String(hit.source || "") === "extension";
  } catch {
    return false;
  }
}

/**
 * Inject a user message. pi's contract (agent-session prompt()):
 * - deliverAs only takes effect when pi is busy and is ignored when idle (starts a new turn) -> **always pass steer**,
 *   avoiding "check busy -> state flips -> already processing" races.
 * - pi.sendUserMessage is fire-and-forget: async errors only go to pi's own error channel, not back to the extension.
 *   So delivery must be observed: watchDelivery waits for the user message to actually appear (user message_start or an end-only fallback).
 * - expandPromptTemplates=true is only for commands explicitly picked from get_commands: pi expands templates/skills
 *   and dispatches extension commands directly. The resulting user message is expanded (extension commands emit none),
 *   so do not echo or watch the raw text (that would leave a ghost bubble or false timeout); rely on the event stream and command_result.
 */
export function bridgeDeliverText(bridge: any, text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) {
  const expand = options?.expandPromptTemplates === true;
  const queueId = options?.queueId;
  const blocked = bridge.cannotPrompt();
  // Extension commands bypass the model; templates/skills still require a model and must be rejected during compaction.
  if (blocked && !(expand && bridge.isExtensionCommand(text))) throw blocked;
  // Show in the TUI notification area first (doesn't occupy the input box or disappear on typing), then inject into session
  bridge.notifyRemote(text || " (image attached)");
  // Emit echo before injecting: ensures the relay stores the remote record before pi's user message_end so the latter supersedes it
  if (!expand) bridge.echoRemote(text, cid);
  // Image-only messages don't add an empty text block: content contains only image blocks (matching pi's native shape).
  const content = images && images.length ? (text ? [{ type: "text", text }, ...images] : [...images]) : text;
  // Register delivery watch before sending: sendUserMessage may trigger message_start synchronously.
  // Image-only messages lack a text identity, so skip watch
  // to avoid false timeouts; delivery appears on the event stream and the queue item is already marked injected by injectRemoteQueueItem.
  const watch = expand || !text ? null : bridge.watchDelivery(text, cid, queueId);
  // Queue segments use snake_case (follow_up); prompt paths may use camelCase (followUp).
  const deliverAs = behavior === "followUp" || behavior === "follow_up" ? "followUp" : "steer";
  const sendOptions: any = { deliverAs };
  if (expand) sendOptions.expandPromptTemplates = true;
  try {
    const r = bridge.pi.sendUserMessage(content, sendOptions);
    rememberAcceptedCid(bridge, cid);
    if (r && typeof r.catch === "function") {
      r.catch((e: any) => {
        bridge.markRemoteQueueFailed(queueId, String(e?.message || e), remoteErrorCode(e));
        if (watch && bridge.dropDeliveryEntry(watch)) bridge.failRemote(text, String(e?.message || e), null, cid, remoteErrorCode(e));
        // Expanded injections have no pending echo bubble, so failures can only be logged; sync errors still become command_result via the throw below.
        else if (expand) log("Expanded command injection failed:", String(e?.message || e));
      });
    }
  } catch (e: any) {
    if (watch) bridge.dropDeliveryEntry(watch);
    const m = String(e?.message || e);
    const err = /stale/i.test(m) ? new RemoteError("session_switched", "pi reference is stale (session switched or reloaded); message was not delivered") : new RemoteError(remoteErrorCode(e), m);
    // Echo was already emitted: mark it failed here so callers don't report it twice.
    // Expanded injections have no echo bubble, so command_result carries the error back to the web client.
    bridge.markRemoteQueueFailed(queueId, err.message, err.code);
    if (!expand) bridge.failRemote(text, err.message, null, cid, err.code);
    err.reported = true;
    throw err;
  }
}

/** Remove the exact entry returned by watchDelivery (avoids removing another in-flight message with identical text). */
export function bridgeDropDeliveryEntry(bridge: any, entry: any): boolean {
  const i = entry ? bridge.pendingDeliveries.indexOf(entry) : -1;
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export function bridgeDropDelivery(bridge: any, text: string): boolean {
  const i = bridge.pendingDeliveries.findIndex((p) => p.text === text);
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export async function bridgeInject(bridge: any, text: string, cid?: string) {
  if (!text || alreadyAcceptedCid(bridge, cid)) return;
  try {
    // Legacy message frame has no delivery mode: buffer as steer while busy and inject at the turn boundary.
    if (!bridge.isIdleNow() || bridge.remoteQueue.some((item) => item.status === "pending")) {
      const blocked = bridge.cannotPrompt();
      if (blocked) throw blocked;
      bridge.enqueueRemoteMessage("steer", text, [], cid);
      if (bridge.isIdleNow()) bridge.flushRemoteQueue("idle");
      return;
    }
    bridge.deliverText(text, "steer", undefined, cid);
  } catch (e: any) {
    if (!e?.reported) bridge.failRemote(text, String(e?.message || e), null, cid, remoteErrorCode(e));
  }
}

export function bridgeWatchDelivery(bridge: any, text: string, cid?: string, queueId?: string): any {
  const entry: any = { text, at: Date.now(), timer: null, room: bridge.roomId, cid: cid || null, queueId: queueId || null };
  const check = () => {
    if (!bridge.pendingDeliveries.includes(entry)) return;
    // Still busy: queued messages wait until the current tool/turn ends, so **keep waiting unconditionally**.
    // The old 10-minute wall-clock limit falsely failed messages during long turns and never reversed when later consumed, causing duplicate resends.
    if (!bridge.isIdleNow()) {
      entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
      return;
    }
    // Idle now: allow one queue-consumption window; fail only if the user message still hasn't appeared past the total wait cap.
    if (Date.now() - entry.at < DELIVERY_MAX_WAIT_MS) {
      entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
      return;
    }
    bridge.pendingDeliveries.splice(bridge.pendingDeliveries.indexOf(entry), 1);
    bridge.markRemoteQueueFailed(entry.queueId, "pi did not accept this message (it may be compacting, the model/auth may be unavailable, or another extension intercepted it)", "timeout");
    bridge.failRemote(text, "pi did not accept this message (it may be compacting, the model/auth may be unavailable, or another extension intercepted it)", entry.room, entry.cid, "timeout");
  };
  entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
  bridge.pendingDeliveries.push(entry);
  if (bridge.pendingDeliveries.length > 50) {
    const old = bridge.pendingDeliveries.shift();
    if (old) {
      clearTimeout(old.timer);
      bridge.markRemoteQueueFailed(old.queueId, "Too many messages awaiting delivery confirmation; this message was not confirmed", "busy");
      bridge.failRemote(old.text, "Too many messages awaiting delivery confirmation; this message was not confirmed", old.room, old.cid, "busy");
    }
  }
  return entry;
}

/** On session switch, fail all unconfirmed remote messages from the old session (so identical text in the new session cannot falsely confirm them). */
export function bridgeAbandonDeliveries(bridge: any, error: string) {
  const pending = bridge.pendingDeliveries.splice(0);
  for (const p of pending) {
    clearTimeout(p.timer);
    bridge.markRemoteQueueFailed(p.queueId, error, "session_switched");
    bridge.failRemote(p.text, error, p.room, p.cid, "session_switched");
  }
}

/** Use the full body, including significant internal whitespace. The relay
 * uses the same exact-match / appended-image rule when retiring an echo. */
function matchesDeliveryText(expected: string, seen: string) {
  return !!expected && !!seen && remoteEchoMatchesText(expected.trim(), seen.trim());
}

/** Only a user message confirms delivery. before_agent_start can still be aborted.
 * Pi emits a start and end for one user entry. Remember bounded start identities
 * so the end cannot acknowledge the next copy, even if another send intervenes. */
export function bridgeTrackDelivery(bridge: any, event: any) {
  const { type, message } = event;
  if ((type !== "message_start" && type !== "message_end") || message?.role !== "user") return;
  const seen = msgText(message);
  if (!seen) return;
  const now = Date.now();
  const starts = bridge.startedUserMessages;
  while (starts.length && now - starts[0].at > DELIVERY_TIMEOUT_MS) starts.shift();
  const stamp = Number.isFinite(message.timestamp) ? message.timestamp : null;
  const digest = crypto.createHash("sha256").update(seen).digest("hex");
  if (type === "message_start") {
    starts.push({ stamp, digest, at: now });
    if (starts.length > 50) starts.shift();
  } else {
    const index = starts.findIndex(start => start.digest === digest && (stamp == null || start.stamp == null || start.stamp === stamp));
    if (index >= 0) {
      starts.splice(index, 1);
      return;
    }
  }
  const i = bridge.pendingDeliveries.findIndex((p) => (p.room == null || p.room === bridge.roomId) && matchesDeliveryText(p.text, seen));
  if (i < 0) return;
  const hit = bridge.pendingDeliveries[i];
  clearTimeout(hit.timer);
  bridge.pendingDeliveries.splice(i, 1);
  if (hit.cid && bridge.roomId) {
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_delivered", cid: hit.cid, at: Date.now() }, true);
  }
}

/**
 * Busy input: record only when streamingBehavior is steer / followUp. Idle prompts omit this field.
 * Do not mutate event.text. Callers must return undefined so user input isn't treated as handled.
 */
export function bridgeNoteQueuedInput(bridge: any, event: any) {
  if (!event || typeof event !== "object") return;
  const behavior = event.streamingBehavior;
  if (behavior !== "steer" && behavior !== "followUp") return;
  const body = queueBody(event.text, event.images);
  if (body == null) return;
  (behavior === "steer" ? bridge.steeringQueue : bridge.followUpQueue).push(body);
  bridge.publishQueue();
}

/** Remove on matching user message_start (steering first, then followUp); not on message_end.
 *  After message_start and on agent_settled: if pi reports no pending messages, clear both queues (even mismatched entries).
 *  Image-only items can't rely on that: pi 1.0.2 leaves empty-body items in the pending array so hasPendingMessages() stays true. */
export function bridgeSyncOutboundQueue(bridge: any, event: any) {
  const t = event && event.type;
  if (t !== "message_start" && t !== "agent_settled") return;
  if (t === "message_start" && event.message && event.message.role === "user") {
    bridge.consumeQueuedUser(event.message);
  }
  bridge.clearQueueIfIdle();
  bridge.publishQueue();
}

/** For image-only messages (empty text, content has image), pop the placeholder head. Text messages compare against the full head.
 *  If the head is IMAGE_QUEUE_BODY, skip consecutive placeholders and remove the next matching text item. */
export function bridgeConsumeQueuedUser(bridge: any, message: any) {
  const seen = msgText(message);
  if (!seen && contentHasImage(message)) {
    if (bridge.shiftPlaceholderHead(bridge.steeringQueue)) return;
    bridge.shiftPlaceholderHead(bridge.followUpQueue);
    return;
  }
  if (bridge.shiftDeliveredText(bridge.steeringQueue, seen)) return;
  bridge.shiftDeliveredText(bridge.followUpQueue, seen);
}

/** Pop one IMAGE_QUEUE_BODY placeholder from the head; leave text heads for text matching. */
export function bridgeShiftPlaceholderHead(bridge: any, queue: string[]): boolean {
  if (queue[0] !== IMAGE_QUEUE_BODY) return false;
  queue.shift();
  return true;
}

/** Text items normally match only the head. If the head is IMAGE_QUEUE_BODY and doesn't match, skip consecutive placeholders and remove the next matching text item. */
export function bridgeShiftDeliveredText(bridge: any, queue: string[], seenKey: string): boolean {
  if (!seenKey || !queue.length) return false;
  if (matchesDeliveryText(queue[0], seenKey)) {
    queue.shift();
    return true;
  }
  if (queue[0] !== IMAGE_QUEUE_BODY) return false;
  let i = 1;
  while (i < queue.length && queue[i] === IMAGE_QUEUE_BODY) i++;
  if (i >= queue.length) return false;
  if (!matchesDeliveryText(queue[i], seenKey)) return false;
  queue.splice(i, 1);
  return true;
}

export function bridgeClearQueueIfIdle(bridge: any) {
  let pending = true;
  try {
    const fn = bridge.ctx && bridge.ctx.hasPendingMessages;
    if (typeof fn !== "function") return;
    pending = !!fn.call(bridge.ctx);
  } catch {
    return;
  }
  if (pending) return;
  bridge.steeringQueue.length = 0;
  bridge.followUpQueue.length = 0;
}

/** Send both sides as {role, content} arrays. Skip when unchanged; send empty arrays when drained.
 *  Mirror holds full text; this frame clips each content item to the first 8000 chars. */
export function bridgePublishQueue(bridge: any) {
  if (!bridge.roomId) return;
  const sig = JSON.stringify(bridge.steeringQueue) + "\n" + JSON.stringify(bridge.followUpQueue);
  if (sig === bridge.queueSig) return;
  bridge.queueSig = sig;
  const steering = bridge.steeringQueue.map((content) => ({ role: "user", content: clipQueueBody(content) }));
  const followUp = bridge.followUpQueue.map((content) => ({ role: "user", content: clipQueueBody(content) }));
  bridge.forward({ type: "queue_update", steering, followUp }, false);
}

/* ---------- Self-managed remote pending queue ---------- */

/** Shared snapshot shape for queue_get / remote_queue_state. */
export function bridgeRemoteQueueSnapshot(bridge: any): { rev: number; items: any[] } {
  return { rev: bridge.remoteQueueRev, items: bridge.remoteQueue.map(projectRemoteQueueItem) };
}

/** Broadcast full state (not incremental). Relay caches per room and replays to newly subscribed viewers. */
export function bridgePublishRemoteQueue(bridge: any) {
  if (!bridge.roomId) return;
  try {
    bridge.forward({ type: "remote_queue_state", rev: bridge.remoteQueueRev, items: bridge.remoteQueue.map(projectRemoteQueueItem) }, false);
  } catch (e: any) {
    log("Failed to broadcast remote queue state:", e?.message);
  }
}

/** Keep only the latest terminal entries: pending items are always kept; oldest injected/failed items are trimmed first. */
export function bridgeTrimRemoteQueue(bridge: any) {
  const terminal = bridge.remoteQueue.reduce((n, item) => n + (item.status === "pending" ? 0 : 1), 0);
  let excess = terminal - REMOTE_QUEUE_TERMINAL_MAX;
  if (excess <= 0) return;
  bridge.remoteQueue = bridge.remoteQueue.filter((item) => {
    if (excess > 0 && item.status !== "pending") {
      excess -= 1;
      return false;
    }
    return true;
  });
}

/** Bump revision and broadcast after changes. All state transitions go through here so web clients simply replace the snapshot. */
export function bridgeTouchRemoteQueue(bridge: any) {
  bridge.trimRemoteQueue();
  bridge.remoteQueueRev += 1;
  bridge.publishRemoteQueue();
}

const ASK_ONLY_TOOLS = new Set(["read", "grep", "ls", "find", "tool_search"]);

/** The host is the final decision point, including for a message that
 * another client edited or that waited while a different model was selected. */
function promptSelectionError(bridge: any, expected: any, images: any[]): RemoteError | null {
  const model = bridge.ctx?.model;
  if (expected != null) {
    if (typeof expected !== "object" || Array.isArray(expected)) return new RemoteError("bad_args");
    const requested = expected.model;
    if (requested && (!requested.provider || !requested.modelId || model?.provider !== requested.provider ||
        (model.modelId || model.id) !== requested.modelId)) {
      return new RemoteError("not_ready", "Pi did not confirm the selected model.");
    }
    if (expected.thinkingLevel && expected.thinkingLevel !== bridge.pi?.getThinkingLevel?.()) {
      return new RemoteError("not_ready", "Pi did not confirm the selected reasoning level.");
    }
    if (expected.askOnly) {
      const tools = bridge.pi?.getActiveTools?.();
      if (!Array.isArray(tools) || !tools.every((name: string) => ASK_ONLY_TOOLS.has(name))) {
        return new RemoteError("not_ready", "Pi could not confirm Ask only mode. Review the tools before sending.");
      }
    }
  }
  if (images?.length) {
    if (Array.isArray(model?.input) && !model.input.includes("image")) {
      return new RemoteError("unsupported", "The current model does not accept images. Choose a different model or remove the images.");
    }
    try {
      if (settingsReadFile(settingsFilePath()).settings?.images?.blockImages === true) {
        return new RemoteError("bad_args", "\"Disallow image sending\" is enabled in settings");
      }
    } catch {
      return new RemoteError("not_ready", "Could not verify image settings. Check settings.json before sending images.");
    }
  }
  return null;
}

/** Buffer a remote message while busy; returns the full item so command_result can include queueId. */
export function bridgeEnqueueRemoteMessage(bridge: any, segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null, expectedSelection?: unknown): RemoteQueueItem {
  const pending = bridge.remoteQueue.reduce((n, item) => n + (item.status === "pending" ? 1 : 0), 0);
  if (pending >= REMOTE_QUEUE_PENDING_MAX) {
    throw new RemoteError("busy", `There are already ${pending} remote pending messages; wait for earlier ones to be injected before retrying`);
  }
  const item: RemoteQueueItem = {
    id: newRemoteQueueId(),
    segment,
    source: REMOTE_QUEUE_SOURCE,
    text,
    images: Array.isArray(images) ? images.slice() : [],
    status: "pending",
    ...(expectedSelection ? { expectedSelection } : {}),
    cid: cid || null,
    at: Date.now(),
  };
  bridge.remoteQueue.push(item);
  rememberAcceptedCid(bridge, cid);
  bridge.touchRemoteQueue();
  return item;
}

export function bridgeFindRemoteQueueItem(bridge: any, id: string): RemoteQueueItem | undefined {
  return bridge.remoteQueue.find((item) => item.id === id);
}

/** Injection failure / cancel / session switch: transition pending/injected to failed (terminal); ignore already failed items. */
export function bridgeMarkRemoteQueueFailed(bridge: any, queueId: string | null | undefined, error: string, code?: string) {
  if (!queueId) return;
  const item = bridge.findRemoteQueueItem(queueId);
  if (!item || item.status === "failed") return;
  item.status = "failed";
  item.error = error;
  item.code = code || "internal";
  item.updatedAt = Date.now();
  bridge.touchRemoteQueue();
}

/** Fail all pending messages in the current room (stop/session switch). Emit failure frames for items with cid so optimistic bubbles update. */
export function bridgeFailAllPendingRemoteQueue(bridge: any, error: string, code: string, room?: string | null) {
  const pending = bridge.remoteQueue.filter((item) => item.status === "pending");
  if (!pending.length) return;
  const at = Date.now();
  for (const item of pending) {
    item.status = "failed";
    item.error = error;
    item.code = code;
    item.updatedAt = at;
  }
  bridge.touchRemoteQueue();
  for (const item of pending) {
    if (item.cid) bridge.failRemote(item.text, error, room || bridge.roomId, item.cid, code);
  }
}

/** Queue status (queue_get): no id -> full projected snapshot (text may carry truncated);
 *  with id -> single projected item; with id and full=true -> single item with full text (fetched on demand when editing
 *  truncated entries; sent only on the one-shot command_result, never in state frames or relay cache).
 *  Rejects with payload_too_large if full text exceeds REMOTE_QUEUE_FULL_TEXT_MAX_BYTES instead of truncating silently. */
export function bridgeCmdQueueGet(bridge: any, args?: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) return bridge.remoteQueueSnapshot();
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  const projected = projectRemoteQueueItem(item);
  if (args?.full !== true) return { ok: true, rev: bridge.remoteQueueRev, item: projected };
  const bytes = Buffer.byteLength(item.text, "utf8");
  if (bytes > REMOTE_QUEUE_FULL_TEXT_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "This pending message is about " + formatBytes(bytes) + ", exceeding the per-message fetch limit of " + formatBytes(REMOTE_QUEUE_FULL_TEXT_MAX_BYTES) + ". View the full text on the host.");
  }
  return { ok: true, rev: bridge.remoteQueueRev, item: { ...projected, text: item.text, truncated: false, textLen: item.text.length } };
}

/** queue_edit: edit only a pending item's text; id, segment, source, images, and queue position remain unchanged.
 *  Optimistic concurrency (C-8): args.baseHash is the full-text hash observed when editing started; if provided and
 *  stale, fail with queue_conflict so the UI prompts to reload instead of silently overwriting. Older clients omitting baseHash skip this check. */
export function bridgeCmdQueueEdit(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_edit requires id");
  const text = typeof args?.text === "string" ? args.text : "";
  if (!text.trim()) throw new RemoteError("bad_args", "queue_edit requires non-empty text");
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  if (item.status !== "pending") throw new RemoteError("queue_locked", "This message has already been injected into pi and cannot be edited or canceled");
  const baseHash = typeof args?.baseHash === "string" ? args.baseHash : "";
  if (baseHash && baseHash !== remoteQueueTextHash(item.text)) {
    throw new RemoteError("queue_conflict", "This pending message has been modified by another client. Reload the full text before editing.");
  }
  item.text = text;
  item.updatedAt = Date.now();
  bridge.touchRemoteQueue();
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** queue_cancel: remove only pending items; reject injected/failed instead of pretending success.
 *  Mark the object canceled before splicing: cmdQueueSend may hold the same reference while waiting for abort,
 *  and must observe cancellation instead of injecting it. */
export function bridgeCmdQueueCancel(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_cancel requires id");
  const index = bridge.remoteQueue.findIndex((item) => item.id === id);
  if (index < 0) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  const item = bridge.remoteQueue[index];
  if (item.status !== "pending") throw new RemoteError("queue_locked", "This message has already been injected into pi and cannot be edited or canceled");
  item.status = "failed";
  item.canceled = true;
  item.error = "This pending message has been canceled";
  item.code = "aborted";
  item.updatedAt = Date.now();
  // Consuming the queue entry is terminal for the outbox and the
  // corresponding scheduled run. A queue snapshot alone cannot say why
  // an item disappeared, especially to a viewer that is not subscribed.
  if (item.cid) bridge.sendEvent({ type: "remote_message_canceled", cid: item.cid, at: item.updatedAt }, true);
  bridge.remoteQueue.splice(index, 1);
  bridge.touchRemoteQueue();
  return { ok: true, rev: bridge.remoteQueueRev, id };
}

/** Hand a pending item to pi; mark injected before injecting so it can no longer be edited.
 *  Injection failures mark it failed via deliverText's sync/async paths by queueId. */
export function bridgeInjectRemoteQueueItem(bridge: any, item: RemoteQueueItem, forceSteer = false) {
  // Recheck before injecting: item must still be in queue and pending. An item canceled or cleared during abort wait
  // must never be injected even if the caller holds an old reference.
  if (item.status !== "pending" || item.canceled || !bridge.remoteQueue.includes(item)) return;
  const blocked = bridge.cannotPrompt() || promptSelectionError(bridge, item.expectedSelection, item.images);
  if (blocked) {
    bridge.markRemoteQueueFailed(item.id, blocked.message, blocked.code);
    // B-3: also emit the cid failure frame (same discipline as
    // failAllPendingRemoteQueue). Queue state alone leaves the sender's
    // outbox entry waiting for a delivery confirmation that will never
    // come, indistinguishable from a lost message.
    if (item.cid) bridge.failRemote(item.text, blocked.message, null, item.cid, blocked.code);
    return;
  }
  item.status = "injected";
  item.injectedAt = Date.now();
  item.updatedAt = item.injectedAt;
  bridge.touchRemoteQueue();
  try {
    bridge.deliverText(item.text, forceSteer ? "steer" : item.segment, item.images, item.cid || undefined, { queueId: item.id });
  } catch (e: any) {
    // Synchronous deliverText failure already emitted remote_message_failed; only update queue state here.
    bridge.markRemoteQueueFailed(item.id, String(e?.message || e), remoteErrorCode(e));
  }
}

/** queue_send: user explicitly clicked "Send now" — abort the current run first, then send this message as a new prompt.
 *  pi's steer only inserts after the current assistant turn's tools finish and does not interrupt running tools;
 *  truly immediate sending must abort and wait until idle. */
export async function bridgeCmdQueueSend(bridge: any, args: any) {
  if (bridge.pendingStop || bridge.remoteQueueInterrupting) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_send requires id");
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  if (item.status !== "pending") throw new RemoteError("queue_locked", "This message has already been injected into pi and cannot be edited or canceled");
  // Do not abort a running turn for an item we already know cannot run.
  const mismatch = promptSelectionError(bridge, item.expectedSelection, item.images);
  if (mismatch) throw mismatch;
  const interrupt = args?.interrupt !== false;
  if (interrupt && !bridge.isIdleNow()) {
    if (!bridge.ctx || typeof bridge.ctx.abort !== "function") {
      throw new RemoteError("unsupported", "Interrupt is not supported in the current context; cannot send immediately");
    }
    bridge.remoteQueueInterrupting = true;
    try {
      bridge.noteTurnStopped("remote");
      const r = bridge.ctx.abort();
      if (r && typeof r.then === "function") await r;
      const t0 = Date.now();
      let idle = false;
      while (Date.now() - t0 < 10000) {
        try { idle = typeof bridge.ctx.isIdle === "function" ? bridge.ctx.isIdle() : true; } catch { idle = true; }
        if (idle) break;
        await new Promise((res) => setTimeout(res, 150));
      }
      if (!idle) throw new RemoteError("busy", "Interrupting the current operation timed out; the message is still pending. Please try again later.");
    } finally {
      bridge.remoteQueueInterrupting = false;
    }
  }
  // During the abort wait, the item may have been canceled (queue_cancel jumps the queue) or failed by stop/session switch:
  // recheck before injecting so a canceled message is never sent.
  if (item.canceled || (item.status === "pending" && !bridge.remoteQueue.includes(item))) {
    // Cancellation is user intent, not send failure: return canceled:true instead of a misleading error.
    return { ok: true, canceled: true, rev: bridge.remoteQueueRev, id: item.id };
  }
  // Another concurrent queue_send already injected it: preserve legacy behavior and return success.
  if (item.status === "injected") return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
  if (item.status !== "pending") throw new RemoteError(item.code || "internal", item.error || "Injection failed");
  // Recheck passed: mark injected and send; failures mark it failed.
  bridge.injectRemoteQueueItem(item, true);
  if (item.status === "failed") throw new RemoteError(item.code || "internal", item.error || "Injection failed");
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** Flush at turn boundary: turn_end releases only steer; agent_settled/idle releases all in FIFO order.
 *  Stop at the first item whose segment isn't eligible yet so ordering is strictly preserved. */
export function bridgeFlushRemoteQueue(bridge: any, kind: "turn_end" | "settled" | "idle" = "idle") {
  if (bridge.pendingStop || bridge.remoteQueueFlushing || bridge.remoteQueueInterrupting || !bridge.roomId) return;
  const allowFollowUp = kind !== "turn_end";
  const batch: RemoteQueueItem[] = [];
  for (const item of bridge.remoteQueue) {
    if (item.status !== "pending") continue;
    if (item.segment === "follow_up" && !allowFollowUp) break;
    batch.push(item);
  }
  if (!batch.length) return;
  bridge.remoteQueueFlushing = true;
  try {
    for (const item of batch) {
      if (item.status !== "pending") continue;
      bridge.injectRemoteQueueItem(item);
    }
  } finally {
    bridge.remoteQueueFlushing = false;
  }
}

/** Session end/switch: buffers do not cross sessions. Fail old pending items and emit failure frames for those with cid. */
export function bridgeResetRemoteQueueForSession(bridge: any, error: string, code: string, room?: string | null) {
  bridge.pendingStop = null;
  bridge.failAllPendingRemoteQueue(error, code, room);
  if (bridge.remoteQueue.length) {
    bridge.remoteQueue = [];
    bridge.remoteQueueRev += 1;
  }
  bridge.publishRemoteQueue();
}

/** Report injection failure so UI marks the matching bubble failed (otherwise client and host silently diverge).
 *  If target room is no longer current (session-switch window), send as a top-level frame routed by relay to the original room. */
export function bridgeFailRemote(bridge: any, text: string, error: string, room?: string | null, cid?: string | null, code?: string) {
  log("Injection failed:", error);
  const target = room || bridge.roomId;
  if (!target) return;
  // Phase 3 (tier b): for an enc room the failure frame must not carry
  // the plaintext either -- the relay retires the pending echo by cid /
  // h, mirroring markRemoteFailed's cid-first discipline. The matched
  // echo entry is consumed so a later identical user message cannot
  // inherit its echoH.
  const encEntry = target === bridge.roomId ? bridge.encEntry(target) : null;
  if (encEntry) {
    let i = -1;
    if (cid) i = bridge.pendingRemoteEchoes.findIndex((p) => p.cid === cid);
    if (i < 0) {
      for (let j = bridge.pendingRemoteEchoes.length - 1; j >= 0; j--) {
        if (remoteEchoMatchesText(bridge.pendingRemoteEchoes[j].text, text)) { i = j; break; }
      }
    }
    const hit = i >= 0 ? bridge.pendingRemoteEchoes.splice(i, 1)[0] : null;
    const extra: any = { code: code || "internal", enc: 1, h: hit ? hit.h : remoteHashOf(encEntry.rck, text) };
    if (cid) extra.cid = cid;
    if (target !== bridge.roomId) {
      // Failure frames are business traffic too: local bookkeeping (the
      // echo consumption above) still happens pre-auth, the wire send
      // waits for auth_result ok.
      if (bridge.authed) bridge.send({ type: "remote_message_failed", room: target, error, ...extra }, { essential: true });
      return;
    }
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_failed", error, at: Date.now(), ...extra }, true);
    return;
  }
  const extra: any = { code: code || "internal" };
  if (cid) extra.cid = cid;
  if (target !== bridge.roomId) {
    // Same pre-auth wire gate as the enc branch above.
    if (bridge.authed) bridge.send({ type: "remote_message_failed", room: target, text, error, ...extra }, { essential: true });
    return;
  }
  bridge.flushPending();
  bridge.sendEvent({ type: "remote_message_failed", text, error, at: Date.now(), ...extra }, true);
}

/** Remote message echo: lets viewers besides the sender see what was sent immediately; superseded by pi's matching user message_end. */
export function bridgeEchoRemote(bridge: any, text: string, cid?: string) {
  if (!bridge.roomId) return;
  bridge.flushPending();
  // Phase 3 (tier b): in an enc room the echo text never crosses the wire
  // -- the frame carries the string envelope + h (design section 7:
  // remote_message text becomes { enc: 1, ct, h, cid }). The plaintext is
  // kept only in this process's FIFO so the superseding user message_end
  // can be matched locally and stamped with echoH.
  const entry = bridge.encEntry(bridge.roomId);
  if (entry) {
    const h = remoteHashOf(entry.rck, text);
    bridge.pendingRemoteEchoes.push({ text, h, cid: cid || null });
    if (bridge.pendingRemoteEchoes.length > 200) bridge.pendingRemoteEchoes.shift();
    const ev: any = { type: "remote_message", enc: 1, ct: encryptTextCt(entry.rck, text), h, at: Date.now() };
    if (cid) ev.cid = cid;
    bridge.sendEvent(ev, true);
    return;
  }
  const ev: any = { type: "remote_message", text, at: Date.now() };
  if (cid) ev.cid = cid;
  bridge.sendEvent(ev, true);
}

/** set_model: **must pass a model object** — verified via probe11 that `pi.setModel(provider, modelId)`
 *  returns false and is a no-op. Resolve provider+modelId to a modelRegistry object before calling setModel(obj). */
export async function bridgeCmdSetModel(bridge: any, args: any) {
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  let target: any = null;
  // Official lookup: modelRegistry.find(provider, modelId) (preset.ts:134);
  // fall back to linear scan over getAll() if find is unavailable.
  try {
    if (mr && typeof mr.find === "function") target = mr.find(String(args.provider), String(args.modelId));
  } catch {}
  if (!target) {
    try {
      for (const m of (mr && typeof mr.getAll === "function" ? mr.getAll() || [] : [])) {
        if (m && String(m.provider) === String(args.provider) && String(m.modelId || m.id) === String(args.modelId)) { target = m; break; }
      }
    } catch {}
  }
  if (!target) throw new RemoteError("not_found", "Model not found: " + args.provider + "/" + args.modelId + " (use get_available_models for available models)");
  // **Must await**: pi.setModel is async (preset.ts:136 `await pi.setModel(model)`) —
  // without await, ctx.model still shows the previous model and model_select has not fired yet.
  const ok = await bridge.pi.setModel(target);
  if (ok === false) throw new RemoteError("internal", "Model switch was rejected (pi.setModel returned false)");
  // Official set_model returns the full Model object (rpc-commands.md §set_model)
  const model = toModel(bridge.ctx?.model);
  if (!model || model.provider !== args.provider || model.modelId !== args.modelId) {
    throw new RemoteError("not_ready", "Pi did not confirm the selected model.");
  }
  return { ok: true, switched: true, model, thinkingLevel: bridge.pi.getThinkingLevel?.() };
}

/** Official pi RPC prompt / steer / follow_up (rpc-commands.md §Prompting):
 *  shared injection channel (pi.sendUserMessage), where deliverAs is streamingBehavior.
 *  Busy without a behavior follows official semantics (error so caller picks steer/followUp instead of guessing). */
export async function bridgeCmdSendLike(bridge: any, kind: string, args: any) {
  if (bridge.pendingStop) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const text = String((args && (args.message ?? args.text)) ?? "").trim();
  // pi.sendUserMessage takes images inside the content array ([{type:"text"}, {type:"image",data,mimeType}]), not options.images
  const images = normalizeImages(args && args.images);
  // P3-2: allow image-only messages (empty text with images); still reject empty text without images.
  if (!text && !images.length) throw new RemoteError("bad_args", kind + " requires message");
  // An outbox retry can carry a different command or dedupeKey after a reconnect.
  // Reuse a still-pending item, but never infer successful delivery from an old cid.
  const cid = validCid(args && args.cid);
  if (alreadyAcceptedCid(bridge, cid)) {
    const pending = bridge.remoteQueue.find((item) => item.cid === cid && item.status === "pending");
    if (pending) return { disposition: "queued", queueId: pending.id, queue: bridge.remoteQueueSnapshot() };
    throw new RemoteError("result_unknown");
  }
  const selectionError = promptSelectionError(bridge, args?.expectedSelection, images);
  if (selectionError) throw selectionError;
  let behavior = String((args && args.streamingBehavior) || "").trim();
  if (kind === "steer") behavior = "steer";
  if (kind === "follow_up") behavior = "followUp";
  // Only prompt may dispatch extension commands (rpc-commands.md §Prompting);
  // enable expansion only when web explicitly picks a command from get_commands, never for arbitrary text starting with /.
  const expandPromptTemplates = kind === "prompt" && !!args && args.expandPromptTemplates === true;
  if (expandPromptTemplates) {
    const catalog = bridge.commandCatalog();
    if (catalog) {
      const name = text.replace(/^\//, "").split(/\s+/, 1)[0];
      if (!name || !catalog.some((c: any) => c && String(c.name) === name)) {
        throw new RemoteError("not_found", "No executable command on this host: " + text.split(/\s+/, 1)[0] + " (use get_commands to refresh the list)");
      }
    }
  }
  const idle = bridge.isIdleNow();
  if (!idle && behavior !== "steer" && behavior !== "followUp") {
    throw new RemoteError("busy", "Session is busy: specify streamingBehavior (steer = insert after current turn / followUp = wait until finished)");
  }
  const hasPending = bridge.remoteQueue.some((item) => item.status === "pending");
  // Remote steer / follow_up while busy goes into the extension-managed buffer (editable, cancelable, replayable) instead of pi's native queue.
  // expandPromptTemplates dispatches commands/templates and skips the buffer.
  if (!idle && !expandPromptTemplates && (behavior === "steer" || behavior === "followUp")) {
    const blocked = bridge.cannotPrompt();
    if (blocked) throw blocked;
    const item = bridge.enqueueRemoteMessage(behavior === "followUp" ? "follow_up" : "steer", text, images, cid, args?.expectedSelection);
    return { disposition: "queued", queueId: item.id, queue: bridge.remoteQueueSnapshot() };
  }
  // Idle with pending items: flush them in order first so the new prompt doesn't cut ahead.
  if (idle && hasPending) bridge.flushRemoteQueue("idle");
  bridge.deliverText(text, behavior || "steer", images, cid, { expandPromptTemplates });
  return expandPromptTemplates ? { disposition: idle ? "started" : "queued", expanded: true } : { disposition: idle ? "started" : "queued" };
}

/** Whether there are pending messages before abort. Return null if unreadable to avoid spurious queue_update / remote_message_failed frames. */
export function bridgePendingMessagesNow(bridge: any): boolean | null {
  try {
    const fn = bridge.ctx && bridge.ctx.hasPendingMessages;
    if (typeof fn !== "function") return null;
    return !!fn.call(bridge.ctx);
  } catch {
    return null;
  }
}

/** Terminal editor text API. Return null when there is no UI or text cannot be read as a string; callers must not call setEditorText. */
export function bridgeEditorTextApi(bridge: any): { get: () => string | null; set: (text: string) => void } | null {
  const ctx = bridge.ctx;
  if (!ctx) return null;
  try {
    if (ctx.hasUI === false) return null;
  } catch {
    return null;
  }
  let ui: any;
  try { ui = ctx.ui; } catch { return null; }
  if (!ui || typeof ui.getEditorText !== "function" || typeof ui.setEditorText !== "function") return null;
  return {
    get: () => {
      try {
        const text = ui.getEditorText();
        return typeof text === "string" ? text : null;
      } catch {
        return null;
      }
    },
    set: (text: string) => { ui.setEditorText(text); },
  };
}

/** Matches pi TUI restoreQueuedMessagesToEditor: queued text first, existing draft after, dropping blank segments, separated by a blank line. */
export function bridgeTuiJoinedQueue(bridge: any, queued: string[], currentText: string): string {
  const queuedText = queued.join("\n\n");
  return [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
}

/** Snapshot queue copy and pre-abort editor draft because abort mutates both. */
export function bridgeCaptureAbortQueue(bridge: any): { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null } {
  const editor = bridge.editorTextApi();
  return {
    pending: bridge.pendingMessagesNow(),
    queued: bridge.steeringQueue.concat(bridge.followUpQueue),
    beforeText: editor ? editor.get() : null,
    editor,
  };
}

/** Each queued entry must map uniquely to one pending remote delivery; abort the whole batch if any fails to match. */
export function bridgeMatchQueueDeliveries(bridge: any, queued: string[]): any[] | null {
  const used = new Set<any>();
  const hits: any[] = [];
  for (const body of queued) {
    const hit = bridge.pendingDeliveries.find((p) => !used.has(p) && (p.room == null || p.room === bridge.roomId) && matchesDeliveryText(p.text, body));
    if (!hit) return null;
    used.add(hit);
    hits.push(hit);
  }
  return hits;
}

/**
 * After remote stop, TUI appends queued steer/followUp items into the terminal input box and clears pending messages.
 * Only when pending transitioned from true to false, every copy matches a remote delivery, and editor text equals the joined output:
 * restore the editor to its pre-abort draft, mark those deliveries stopped, and clear the queue mirror.
 * Copies hold full text (never compare against the 8000-char preview sent to web clients).
 * Leave the editor untouched if messages remain pending, there is no UI, or text doesn't match.
 */
export function bridgeHandBackAbortedQueue(bridge: any, snap: { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null }): void {
  try {
    if (snap.pending !== true) return;
    if (bridge.pendingMessagesNow() !== false) return;
    const editor = snap.editor;
    if (!editor || snap.beforeText === null) return;
    const hits = bridge.matchQueueDeliveries(snap.queued);
    if (!hits) return;
    const afterText = editor.get();
    if (afterText === null || afterText !== bridge.tuiJoinedQueue(snap.queued, snap.beforeText)) return;
    editor.set(snap.beforeText);
    for (const hit of hits) {
      bridge.dropDeliveryEntry(hit);
      bridge.failRemote(hit.text, "Stopped; this queued message was not delivered to the session", hit.room, hit.cid, "aborted");
    }
    bridge.steeringQueue.length = 0;
    bridge.followUpQueue.length = 0;
    bridge.publishQueue();
  } catch (e: any) {
    log("Failed to hand back aborted remote queue:", e?.message);
  }
}

/** Official pi RPC abort (rpc-commands.md §abort): abort and wait until idle.
 *  Runs outside the serial command queue (IMMEDIATE_COMMANDS) so it can interrupt a blocked command.
 *  Wait is capped at 10s (relay gives abort a 20s timeout).
 *  TUI abort restores queued items into the editor; remote queued items must be handed back after abort returns. */
export async function bridgeCmdAbort(bridge: any) {
  if (!bridge.ctx || typeof bridge.ctx.abort !== "function") throw new RemoteError("unsupported", "abort is not supported in the current context");
  if (bridge.pendingStop) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const room = bridge.roomId;
  const stop = Symbol();
  const deadline = Date.now() + 10000;
  const current = () => bridge.pendingStop === stop && bridge.roomId === room;
  bridge.pendingStop = stop;
  try {
    const snap = bridge.captureAbortQueue();
    // abort() can emit turn_end / agent_settled synchronously. Cancel the
    // extension-owned buffer first so neither boundary can start a new turn.
    // Messages from another session must never be touched by a late result.
    bridge.failAllPendingRemoteQueue("Stopped; pending message was not delivered to the session", "aborted");
    bridge.noteTurnStopped("remote");
    const r = bridge.ctx.abort();
    if (r && typeof r.then === "function") await bridge.withTimeout(r, 10000, "abort");
    if (!current()) throw new RemoteError("session_switched");
    bridge.handBackAbortedQueue(snap);
    while (current()) {
      if (typeof bridge.ctx?.isIdle !== "function" || bridge.isIdleNow()) return { ok: true };
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new RemoteError("timeout", "The host did not stop in time. Check the session before trying again.");
      await new Promise((resolve) => setTimeout(resolve, Math.min(150, remaining)));
    }
    throw new RemoteError("session_switched");
  } catch (error) {
    if (current() && !bridge.isIdleNow()) bridge.turnStopped = false;
    throw error;
  } finally {
    if (bridge.pendingStop === stop) bridge.pendingStop = null;
  }
}

// ================ [source: extension/src/bridge-commands.ts] ================
/* ---------- Remote commands: read-only run immediately, others serialize; timeout follows relay timeoutMs ---------- */
export function bridgeRunCommand(bridge: any, msg: any) {
  const id = msg.id;
  const room = msg.room ? String(msg.room) : bridge.roomId;
  const command = String(msg.command || "");
  const args = msg.args && typeof msg.args === "object" ? msg.args : {};
  // Command sent to an old room during a session switch window: running it on the new session would mutate the wrong target
  if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
    bridge.sendResult(room, id, false, null, "Target session changed (current session: " + bridge.roomId + "); command was not executed", "session_switched");
    return;
  }
  // Finish 1.5s before relay's waiter so the host reports a clear timeout reason instead of a generic relay timeout
  const budget = Number(msg.timeoutMs) > 0 ? Math.max(1000, Number(msg.timeoutMs) - 1500) : 60000;
  const deadline = Date.now() + budget;
  // Return two promises: reply races with timeout (for viewer result);
  // settled resolves when the underlying executeCommand truly finishes (timeout does not end execution).
  // They must stay separate: remote bash caps at 120s while the channel budget is ~58.5s, so advancing the serial queue
  // on reply would interleave subsequent write commands with a still-running command.
  const run = (queued: boolean): { reply: Promise<any>; settled: Promise<any> } => {
    const left = deadline - Date.now();
    // Never-executed branch: reply rejects normally; settled swallows rejection so one error never poisons the next queued command
    const rejectBoth = (e: RemoteError) => {
      const r = Promise.reject(e);
      return { reply: r, settled: r.then(() => undefined, () => undefined) };
    };
    if (left <= 0) {
      return rejectBoth(new RemoteError("queue_timeout", "Queue timed out: earlier commands took too long, so " + command + " was not executed"));
    }
    // Session may have switched while waiting in queue: running on the new session mutates the wrong target and replies to the old room
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      return rejectBoth(new RemoteError("session_switched", "Target session changed (current session: " + bridge.roomId + "); command was not executed"));
    }
    const exec = Promise.resolve().then(() => bridge.executeCommand(command, args));
    const reply = bridge.withTimeout(exec, left, command);
    if (queued) {
      reply.catch((e: any) => {
        if (remoteErrorCode(e) === "timeout") {
          log("Command", command, "timed out on reply, but is still running; serial queue waits for completion before running the next command");
        }
      });
    }
    // Used solely by the queue to decide when to advance; reply handles the outcome, so swallow both directions
    const settled = exec.then(() => undefined, () => undefined);
    return { reply, settled };
  };
  let p: Promise<any>;
  if (IMMEDIATE_COMMANDS.has(RPC_ALIAS[command] || command)) p = run(false).reply;
  else {
    const chained = bridge.cmdQueue.then(() => run(true));
    p = chained.then((x) => x.reply);
    // Advance queue on settled (actual completion), not reply (timeout); advance even if run itself throws
    bridge.cmdQueue = chained.then((x) => x.settled, () => undefined);
  }
  p.then(
    (data) => bridge.sendResult(room, id, true, data),
    (e) => bridge.sendResult(room, id, false, null, String((e && e.message) || e), remoteErrorCode(e)),
  );
}

export function bridgeSendResult(bridge: any, room: any, id: any, ok: boolean, data: any, error?: string, code?: string) {
  const frame = ok
    ? { type: "command_result", room, id, ok: true, data: data === undefined ? null : data }
    : { type: "command_result", room, id, ok: false, error: error || "Execution failed", code: code || "internal" };
  // Record command failures in the diagnostics ring with protocol code for get_host_diag
  if (!ok) recordDiagError(frame.error, frame.code);
  // Failure replies are essential too: dropping them under backpressure leaves the viewer waiting until timeout
  bridge.send(frame, { essential: true });
}

/** Promise timeout guard so a single stuck command cannot stall the command channel (timer cleared on settle). */
export function bridgeWithTimeout<T>(bridge: any, p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: any = null;
  return Promise.race([
    p,
    new Promise<T>((_r, rej) => {
      timer = setTimeout(() => rej(new RemoteError("timeout", what + " timed out (" + Math.round(ms / 1000) + "s)")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Show remote messages in the TUI notification area (ctx.ui.notify). pi's TUI briefly shows steered messages
 * in the input area where typing overwrites them — the notification area is persistent and unaffected.
 * Automatically skipped in headless modes (RPC/print).
 */
/** ================= Remote command executor (pi capability interface) ================= */
/** Aligns with official pi RPC (docs/rpc-commands.md, 33 commands total):
 *  - Legacy aliases resolve via RPC_ALIAS to official names (get_models -> get_available_models, etc.)
 *  - Commands with in-process pi APIs call directly; unsupported ones (RPC_UNSUPPORTED) fail explicitly
 *  - Plus 8 extension-owned commands (absent from pi RPC, backed by real extension APIs):
 *    get_settings / settings_set / get_active_tools / set_active_tools / get_context_usage /
 *    regenerate / list_sessions / navigate_tree
 *    (settings_set is an allowlisted file write with no hot-reload; see DOC/76-settings-write-bridge.md) */
export async function bridgeExecuteCommand(bridge: any, command: string, args: any): Promise<any> {
  const name = RPC_ALIAS[command] || command;
  if (RPC_UNSUPPORTED[name]) throw new RemoteError("unsupported", name + " is not supported in this mode: " + RPC_UNSUPPORTED[name]);
  switch (name) {
    case "get_state": return bridge.cmdGetState();
    case "get_messages": return bridge.cmdGetMessages(args);
    case "get_entries": return bridge.cmdGetEntries(args);
    case "get_all_tools": return bridge.cmdGetAllTools();
    case "get_available_models": return bridge.cmdGetModels(args);
    case "set_model":
      if (!args.provider || !args.modelId) throw new RemoteError("bad_args", "set_model requires provider and modelId");
      return await bridge.cmdSetModel(args);
    case "get_available_thinking_levels":
      return { levels: availableThinkingLevels(bridge.ctx ? bridge.ctx.model : null) };
    case "get_provider_auth": return bridge.cmdGetProviderAuth();
    case "get_models_config": return modelsReadConfig();
    case "upsert_model_provider": return await bridge.cmdUpsertModelProvider(args);
    case "delete_model_provider": return await bridge.cmdDeleteModelProvider(args);
    case "upsert_provider_model": return await bridge.cmdUpsertProviderModel(args);
    case "upsert_provider_models": return await bridge.cmdUpsertProviderModels(args);
    case "delete_provider_model": return await bridge.cmdDeleteProviderModel(args);
    case "fetch_provider_models": return await bridge.cmdFetchProviderModels(args);
    case "set_thinking_level": {
      if (!args.level) throw new RemoteError("bad_args", "set_thinking_level requires level");
      if (!availableThinkingLevels(bridge.ctx?.model).includes(args.level)) {
        throw new RemoteError("bad_args", "This model does not support the selected reasoning level.");
      }
      await bridge.pi.setThinkingLevel(args.level);
      const level = bridge.pi.getThinkingLevel?.();
      if (level !== args.level) throw new RemoteError("not_ready", "Pi did not confirm the selected reasoning level.");
      return { ok: true, level };
    }
    case "set_session_name":
      if (args.name === undefined || args.name === null || args.name === "") throw new RemoteError("bad_args", "set_session_name requires name");
      await bridge.pi.setSessionName(String(args.name));
      // label derives from sessionName and relay only updates it on room_register; re-send so room_list updates
      bridge.sessionName = String(args.name);
      bridge.nameDirty = true;
      if (bridge.roomId) bridge.send({ type: "room_register", room: bridge.roomPayload() });
      if (bridge.roomId) bridge.enqueueManifest({ ids: [bridge.roomId] });
      return { ok: true };
    case "get_settings": return bridge.cmdGetSettings();
    case "settings_set": return bridge.cmdSettingsSet(args);
    case "get_approval_policy": return bridge.getApprovalPolicy();
    case "set_approval_policy": return bridge.setApprovalPolicy(args);
    case "get_active_tools":
      return { tools: bridge.pi.getActiveTools ? bridge.pi.getActiveTools() : [] };
    case "set_active_tools":
      if (!Array.isArray(args.tools)) throw new RemoteError("bad_args", "set_active_tools requires a tools array");
      await bridge.pi.setActiveTools(args.tools);
      return { ok: true, tools: bridge.pi.getActiveTools ? bridge.pi.getActiveTools() : [] };
    case "get_mcp_servers": return bridge.cmdGetMcpServers();
    case "upsert_mcp_server": return bridge.cmdUpsertMcpServer(args);
    case "toggle_mcp_server": return bridge.cmdToggleMcpServer(args);
    case "delete_mcp_server": return bridge.cmdDeleteMcpServer(args);
    case "get_system_prompt": return bridge.cmdGetSystemPrompt();
    case "get_entry": return bridge.cmdGetEntry(args);
    case "get_labels": return bridge.cmdGetLabels();
    case "get_children": return bridge.cmdGetChildren(args);
    case "get_routing": return bridge.cmdGetRouting();
    case "get_flags": return bridge.cmdGetFlags(args);
    case "export_session": return await bridge.cmdExportSession(args);
    case "get_scoped_models": return bridge.cmdGetScopedModels();
    case "get_last_assistant_text": return bridge.cmdGetLastAssistantText();
    case "get_context_usage":
      return bridge.ctx && typeof bridge.ctx.getContextUsage === "function" ? bridge.ctx.getContextUsage() : null;
    case "prompt": return bridge.cmdSendLike("prompt", args);
    case "steer": return bridge.cmdSendLike("steer", args);
    case "follow_up": return bridge.cmdSendLike("follow_up", args);
    case "queue_get": return bridge.cmdQueueGet(args);
    case "queue_edit": return bridge.cmdQueueEdit(args);
    case "queue_cancel": return bridge.cmdQueueCancel(args);
    case "queue_send": return bridge.cmdQueueSend(args);
    case "abort": return bridge.cmdAbort();
    case "abort_bash": return bridge.cmdAbortBash();
    case "compact": return bridge.cmdCompact(args);
    case "regenerate":
      // Reject while busy to prevent double-clicking from appending a steer and spending another model call
      if (!bridge.isIdleNow()) throw new RemoteError("busy", "Session is busy (model is still running). Wait for the current turn to finish before regenerating.");
      return bridge.cmdRegenerate(args);
    case "bash": return bridge.cmdBash(args);
    case "delete_session": return bridge.cmdDeleteSession(args);
    // File-level operations on unloaded sessions: target specified by sessionPath, no active room required
    case "rename_session_file": return bridge.cmdRenameSessionFile(args);
    case "export_session_file": return await bridge.cmdExportSessionFile(args);
    case "fork_session_file": return await bridge.cmdForkSessionFile(args);
    case "list_sessions": return bridge.cmdListSessions(args);
    case "search_session_bodies": return bridge.cmdSearchSessionBodies(args);
    case "get_commands":
      return {
        commands: (bridge.pi && typeof bridge.pi.getCommands === "function" ? bridge.pi.getCommands() : []).map((c: any) => ({
          name: c.name,
          description: c.description || null,
          source: c.source,
          sourceInfo: c.sourceInfo ?? null,
        })),
      };
    case "get_fork_messages": return bridge.cmdGetForkMessages();
    case "get_tree": return bridge.cmdGetTree(args);
    case "get_git_branch": return bridge.cmdGetGitBranch();
    case "get_projection": return bridge.cmdGetProjection();
    case "get_session_stats": return bridge.cmdGetSessionStats();
    case "get_file": return bridge.cmdGetFile(args);
    case "get_image": return bridge.cmdGetImage(args);
    case "get_host_diag": return bridge.cmdGetHostDiag();
    case "new_session": return bridge.runSessionOp("new_session", {});
    case "switch_session": return bridge.runSessionOp("switch_session", args);
    case "fork": return bridge.runSessionOp("fork", args);
    case "clone": return bridge.runSessionOp("clone", {});
    case "navigate_tree": return bridge.runSessionOp("navigate_tree", args);
    case "shell_open": return bridge.cmdShellOpen(args);
    case "shell_input": return bridge.cmdShellInput(args);
    case "shell_resize": return bridge.cmdShellResize(args);
    case "shell_close": return bridge.cmdShellClose(args);
    default:
      throw new RemoteError("unknown_command", "Unknown command: " + name + " (see readyUI/data-interface.md for available commands)");
  }
}

export function bridgeCmdGetState(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const model = bridge.ctx ? bridge.ctx.model : null;
  const thinking = bridge.pi && typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
  const idle = bridge.ctx && typeof bridge.ctx.isIdle === "function" ? bridge.ctx.isIdle() : !bridge.busy;
  // messageCount / pendingMessageCount: official get_state fields (rpc-commands.md §get_state)
  let messageCount: number | null = null;
  try {
    if (sm && typeof sm.getBranch === "function") messageCount = extractMessages(sm.getBranch() || []).length;
  } catch {}
  let pendingMessageCount: number | null = null;
  try {
    if (bridge.ctx && typeof bridge.ctx.hasPendingMessages === "function") pendingMessageCount = bridge.ctx.hasPendingMessages() ? 1 : 0;
  } catch {}
  return {
    sessionId: sm && typeof sm.getSessionId === "function" ? sm.getSessionId() : null,
    sessionName: bridge.sessionName || (bridge.pi && typeof bridge.pi.getSessionName === "function" ? bridge.pi.getSessionName() : null) || null,
    entryCount: sm && typeof sm.getEntryCount === "function" ? sm.getEntryCount() : null,
    sessionFile: sm && typeof sm.getSessionFile === "function" ? sm.getSessionFile() : null,
    cwd: sm && typeof sm.getCwd === "function" ? sm.getCwd() : bridge.cwd,
    // Official Model object (+ modelId alias); extension adds busy/online/isIdle
    model: toModel(model),
    thinkingLevel: thinking,
    // -- Official get_state fields (rpc-commands.md §get_state): runtime mode + queue/compaction toggles --
    mode: bridge.ctx && bridge.ctx.mode ? bridge.ctx.mode : null,
    hasUI: !!(bridge.ctx && bridge.ctx.hasUI),
    projectTrusted: bridge.ctx && typeof bridge.ctx.isProjectTrusted === "function" ? !!bridge.ctx.isProjectTrusted() : null,
    steeringMode: bridge._settingOr("steeringMode", "one-at-a-time"),
    followUpMode: bridge._settingOr("followUpMode", "one-at-a-time"),
    autoCompactionEnabled: bridge._settingOr("compaction.enabled", true),
    isStreaming: !idle,
    isCompacting: !!bridge.compacting,
    messageCount,
    pendingMessageCount,
    isIdle: idle,
    busy: bridge.busy,
    online: true,
  };
}

/** Read a dotted setting path; fall back to documented defaults when pi.getSettings() hasn't materialized the key
 *  (rpc-commands.md: steering/followUp default to one-at-a-time; settings.md: auto-compaction defaults to enabled). */
export function bridge_SettingOr(bridge: any, path: string, dflt: any): any {
  try {
    const s: any = bridge.pi && typeof bridge.pi.getSettings === "function" ? bridge.pi.getSettings() || {} : {};
    const v = path.split(".").reduce((o: any, k) => (o && typeof o === "object" ? o[k] : undefined), s);
    return v === undefined || v === null ? dflt : v;
  } catch {
    return dflt;
  }
}

/** Manual compaction. ctx.compact is fire-and-forget (returns void) and reports via onComplete/onError callbacks;
 *  official parameter name is customInstructions (legacy instructions alias kept).
 *  Compaction only appends a compaction entry at the branch tail; syncing adds a compactionSummary (compaction_end also triggers sync). */
export async function bridgeCmdCompact(bridge: any, args: any) {
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "Session is busy (model is still running); compaction may fail. Wait until it is idle and try again.");
  if (!bridge.ctx || typeof bridge.ctx.compact !== "function") throw new RemoteError("unsupported", "compact is not supported in the current context");
  const ci = args.customInstructions ?? args.instructions;
  const res: any = await new Promise((resolve, reject) => {
    try {
      const r: any = bridge.ctx.compact({
        customInstructions: ci ? String(ci) : undefined,
        onComplete: (result: any) => resolve(result),
        onError: (err: any) => reject(err instanceof Error ? err : new Error(String(err))),
      });
      if (r && typeof r.then === "function") r.then(resolve, reject);
    } catch (e) {
      reject(e);
    }
  });
  bridge.requestSync("compact");
  // Official compact result: {summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter?, details?}
  return res && typeof res === "object" ? { ok: true, ...res } : { ok: true };
}

export function bridgeCmdGetMessages(bridge: any, args?: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return { messages: [] };
  const all = mirrorMessages(sm.getBranch() || []);
  const limit = Number(args && args.limit) > 0 ? Math.floor(Number(args.limit)) : 0;
  const list = limit && all.length > limit ? all.slice(-limit) : all;
  return { messages: list.map((m: any) => shrinkDeep(m)), total: all.length, truncated: list.length < all.length, busy: bridge.busy };
}

/** Raw entry stream. Supports since (official cursor) and limit (tail N items); images are degraded as usual
 *  because a single raw base64 image can blow the frame limit. */
export function bridgeCmdGetEntries(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const leafId = sm && typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
  if (!sm || typeof sm.getEntries !== "function") return { entries: [], leafId };
  const all = sm.getEntries() || [];
  let list = all;
  // Official cursor semantics (rpc-commands.md §get_entries): return entries after since; error if not found
  if (args && args.since) {
    const i = all.findIndex((e: any) => e && e.id === String(args.since));
    if (i < 0) throw new RemoteError("bad_args", "since is not a valid entry id (run a full get_entries first or use a node id from get_tree)");
    list = all.slice(i + 1);
  }
  const limit = Number(args && args.limit) > 0 ? Math.floor(Number(args.limit)) : 0;
  const sliced = limit && list.length > limit ? list.slice(-limit) : list;
  return { entries: sliced.map((e: any) => shrinkEntryDeep(e)), leafId, total: all.length, truncated: sliced.length < list.length };
}

export function bridgeCmdGetLastAssistantText(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return { text: "" };
  const branch = extractMessages(sm.getBranch() || []);
  for (let i = branch.length - 1; i >= 0; i--) {
    const m = branch[i];
    if (m && m.role === "assistant" && Array.isArray(m.content)) {
      const text = m.content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("");
      if (text.trim()) return { text };
    }
  }
  return { text: "" };
}

/** Device default model for the model picker's Auto row, read from the same
 *  settings source cmdGetSettings() uses (the running process's
 *  pi.getSettings()). defaultProvider/defaultModel only count as a pair —
 *  the settings write bridge enforces the same pairing on writes. Returns
 *  null when either half is missing or not a non-empty string, so callers
 *  omit the field instead of guessing; never substitutes the session's
 *  current model. */
export function bridge_DefaultModelSetting(bridge: any): any {
  if (bridge._writtenDefaultModel) return { ...bridge._writtenDefaultModel };
  // If settings.json was updated on disk AFTER this pi process started (for example by
  // another running pi room or attach.cjs), honor the fresh disk default immediately.
  try {
    const fp = settingsFilePath();
    if (fp && fs.existsSync(fp)) {
      const st = fs.statSync(fp);
      const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
      if (st.mtimeMs > startedAt) {
        const disk = settingsReadFile(fp).settings || {};
        const dp = typeof disk.defaultProvider === "string" ? disk.defaultProvider.trim() : "";
        const dm = typeof disk.defaultModel === "string" ? disk.defaultModel.trim() : "";
        if (dp && dm) return { provider: dp, id: dm };
      }
    }
  } catch {}
  const provider = bridge._settingOr("defaultProvider", null);
  const modelId = bridge._settingOr("defaultModel", null);
  if (typeof provider !== "string" || typeof modelId !== "string") return null;
  const trimmedProvider = provider.trim();
  const trimmedModelId = modelId.trim();
  if (!trimmedProvider || !trimmedModelId) return null;
  return { provider: trimmedProvider, id: trimmedModelId };
}

/** Read defaultThinkingLevel and per-model modelThinkingLevels from settings (disk if newer, else running settings). */
function readThinkingSettings(bridge: any): { defaultThinkingLevel?: string; modelThinkingLevels?: Record<string, string> } {
  let rawDefault: unknown = bridge._settingOr("defaultThinkingLevel", null);
  let rawMap: unknown = bridge._settingOr("modelThinkingLevels", null);
  try {
    const fp = settingsFilePath();
    if (fp && fs.existsSync(fp)) {
      const st = fs.statSync(fp);
      const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
      if (st.mtimeMs > startedAt || (rawDefault == null && rawMap == null)) {
        const disk = settingsReadFile(fp).settings || {};
        if (typeof disk.defaultThinkingLevel === "string" && disk.defaultThinkingLevel.trim()) rawDefault = disk.defaultThinkingLevel;
        if (disk.modelThinkingLevels && typeof disk.modelThinkingLevels === "object" && !Array.isArray(disk.modelThinkingLevels)) {
          rawMap = disk.modelThinkingLevels;
        }
      }
    }
  } catch {}
  const out: { defaultThinkingLevel?: string; modelThinkingLevels?: Record<string, string> } = {};
  if (typeof rawDefault === "string" && rawDefault.trim()) out.defaultThinkingLevel = rawDefault.trim();
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        clean[k.trim()] = v.trim();
      }
    }
    if (Object.keys(clean).length) out.modelThinkingLevels = clean;
  }
  return out;
}

export function bridgeCmdGetModels(bridge: any, args: any = {}) {
  // Official entry point: ctx.modelRegistry (extensions.md: model runtime is owned by host).
  // Verified via probe7: modelRegistry exposes getAll/getAvailable rather than getAvailableModels.
  // Match RPC get_available_models semantics: try getAll first, then getAvailable; fall back to reading models.json.
  const defaultModel = bridge._defaultModelSetting();
  const thinkingPrefs = readThinkingSettings(bridge);
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  // Most browser requests only need selectable models. Avoid projecting
  // thousands of unrelated built-ins for each tab, room and menu opening.
  const compact = args?.availableOnly === true;
  const base = { ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  let available: any[] | undefined;
  for (const name of ["getAvailable", "getAvailableModels"]) {
    if (typeof mr?.[name] !== "function") continue;
    try {
      const list = mr[name]();
      if (Array.isArray(list)) {
        available = list.filter(Boolean).map(raw => ({ ...toModel(raw), thinkingLevels: availableThinkingLevels(raw) }));
        break;
      }
    } catch {}
  }
  if (compact && available) return { ...base, models: [], available };
  if (typeof mr?.getAll === "function") {
    try {
      const list = mr.getAll();
      if (Array.isArray(list) && list.length) return { ...base, models: list.map(toModel), available: available ?? [] };
    } catch {}
  }
  if (available?.length) return { ...base, models: available, available };
  try {
    const agentDir = settingsAgentDir();
    const modelsPath = path.join(agentDir, "models.json");
    if (!fs.existsSync(modelsPath)) return { models: [], ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
    const raw = safeReadJsonObjectFile(modelsPath, "models.json").data;
    const out: any[] = [];
    const providers: Record<string, any> = (raw && raw.providers) || {};
    for (const [provider, cfg] of Object.entries(providers)) {
      const models = (cfg && cfg.models) || [];
      for (const m of models) out.push(toModel({ provider, ...m }));
    }
    return { models: out, ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  } catch (e) {
    return { models: [], error: "Cannot read models.json. Check its format and permissions.", ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  }
}

/** Official pi tool registry (pi.getAllTools). probe10 verified each item has:
 *  {name, description, parameters(JSON Schema), promptGuidelines[], exposure, sourceInfo}.
 *  Exposed read-only verbatim (parameters passed through for UI form rendering) without internal fields. */
export function bridgeCmdGetAllTools(bridge: any) {
  if (!bridge.pi || typeof bridge.pi.getAllTools !== "function") return { tools: [] };
  try {
    const list = bridge.pi.getAllTools() || [];
    return {
      tools: list.map((t: any) => ({
        name: t.name,
        description: t.description || null,
        parameters: t.parameters ?? null,
        promptGuidelines: Array.isArray(t.promptGuidelines) ? t.promptGuidelines : [],
        exposure: t.exposure ?? null,
        sourceInfo: t.sourceInfo ?? null,
      })),
    };
  } catch (e: any) {
    return { tools: [], error: e.message };
  }
}

/** Provider authentication status (official modelRegistry API, verified in probe10).
 *  **Red line**: status only — never touch secrets via getApiKeyAndHeaders / getApiKeyForProvider. */
/** Branch half of terminal footer `cwd (branch)` (same algorithm as footer's Gh.resolveGitBranchSync):
 *  read .git/HEAD: `ref: refs/heads/X` -> X; short SHA/detached -> detached:true; no repo -> branch:null.
 *  Does not spawn git (works without git installed); walks upward if cwd itself has no .git (extension enhancement). */
export function bridgeCmdGetGitBranch(bridge: any) {
  const out: any = { branch: null, repoRoot: null, detached: false };
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    const cwd = String((sm && typeof sm.getCwd === "function" ? sm.getCwd() : null) || bridge.cwd || (bridge.ctx && bridge.ctx.cwd) || process.cwd());
    let dir = cwd;
    for (let depth = 0; depth < 40; depth++) {
      const head = path.join(dir, ".git", "HEAD");
      let txt: string;
      try { txt = fs.readFileSync(head, "utf8"); } catch { const parent = path.dirname(dir); if (parent === dir) break; dir = parent; continue; }
      out.repoRoot = dir.replace(/\\/g, "/");
      const m = /^ref:\s*refs\/heads\/(.+)\s*$/m.exec(txt);
      if (m) { out.branch = m[1].trim(); out.detached = false; }
      else { out.branch = txt.trim().slice(0, 64) || null; out.detached = true; }
      return out;
    }
    return out;
  } catch (e: any) {
    return { branch: null, repoRoot: null, detached: false, error: e?.message ?? String(e) };
  }
}

/** What the model actually sees (ctx.sessionManager.buildSessionProjection): messages + entry<->message map
 *  respecting compaction boundaries, context_edit operations, and active branch.
 *  get_entries is the raw log; this command is the authoritative view of current model context.
 *  Large-session guard: keep the tail 2000 entries/messages + truncated flag. */
export function bridgeCmdGetProjection(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.buildSessionProjection !== "function") {
    return { supported: false, entries: [], messages: [], error: "Local pi SessionManager does not have buildSessionProjection" };
  }
  try {
    const proj: any = sm.buildSessionProjection() || {};
    const entries = Array.isArray(proj.entries) ? proj.entries : [];
    const messages = Array.isArray(proj.messages) ? proj.messages : [];
    // Projected messages may be rewritten/synthesized by context_edit: blockIndex matches get_image only when
    // content is the exact same reference as sourceEntry's raw content. Otherwise annotate sourceEntry only.
    const annotated = entries.map((pe: any) => {
      const sourceEntry = pe && pe.sourceEntry;
      const sourceMessages = Array.isArray(pe && pe.messages) ? pe.messages : [];
      const raw = entryAddressableBlocks(sourceEntry);
      const entryId = sourceEntry && typeof sourceEntry.id === "string" ? sourceEntry.id : "";
      const addressedMessages = raw && entryId
        ? sourceMessages.map((m: any) => (m && m.content === raw ? addressMessageImages(m, entryId) : m))
        : sourceMessages;
      const source = sourceEntry ? addressEntryImages(sourceEntry) : sourceEntry;
      if (source === sourceEntry && addressedMessages.every((m: any, i: number) => m === sourceMessages[i])) return pe;
      return { ...pe, sourceEntry: source, messages: addressedMessages };
    });
    // proj.messages is the flatMap of entries; propagate addressed objects by original reference to preserve pi's order.
    const byMessage = new WeakMap<object, any>();
    for (let i = 0; i < annotated.length; i++) {
      const before = Array.isArray(entries[i] && entries[i].messages) ? entries[i].messages : [];
      const after = Array.isArray(annotated[i] && annotated[i].messages) ? annotated[i].messages : [];
      for (let j = 0; j < before.length; j++) {
        if (before[j] && after[j] && before[j] !== after[j] && typeof before[j] === "object") byMessage.set(before[j], after[j]);
      }
    }
    const flatOriginal = messages.length ? messages : entries.flatMap((e: any) => (Array.isArray(e && e.messages) ? e.messages : []));
    const flat = flatOriginal.map((m: any) => (m && typeof m === "object" && byMessage.has(m) ? byMessage.get(m) : m));
    const MAX = 2000;
    const out: any = { supported: true, counts: { entries: entries.length, messages: flat.length }, entries: [], messages: [] };
    out.entries = annotated.length > MAX ? annotated.slice(-MAX) : annotated;
    out.messages = flat.length > MAX ? flat.slice(-MAX) : flat;
    if (annotated.length > MAX || flat.length > MAX) { out.truncated = true; out.kept = "tail"; }
    out.entries = out.entries.map((e: any) => shrinkDeep(e));
    out.messages = out.messages.map((m: any) => shrinkDeep(m));
    try { out.leafId = typeof sm.getLeafId === "function" ? sm.getLeafId() : null; } catch {}
    return out;
  } catch (e: any) {
    return { supported: false, entries: [], messages: [], error: e?.message ?? String(e) };
  }
}

export function bridgeCmdGetProviderAuth(bridge: any) {
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return { providers: [] };
  const ids = new Set<string>();
  const registered = new Set<string>();
  const regIds = typeof mr.getRegisteredProviderIds === "function" ? mr.getRegisteredProviderIds() || [] : [];
  for (const id of regIds) { const k = String(id); ids.add(k); registered.add(k); }
  let all: any[] = [];
  try { all = mr.getAll() || []; } catch {}
  for (const m of all) if (m && m.provider) ids.add(String(m.provider));
  const providers = [...ids].sort().map((id) => {
    const row: any = { id, registered: registered.has(id), models: 0 };
    for (const m of all) if (m && String(m.provider) === id) row.models++;
    try { if (typeof mr.getProviderDisplayName === "function") row.displayName = mr.getProviderDisplayName(id); } catch {}
    // probe12: getProviderAuthStatus(provider) is authoritative ({configured, source});
    // hasConfiguredAuth(providerId) is unreliable (returned false for authenticated stepfun), so do not use it.
    try { if (typeof mr.getProviderAuthStatus === "function") { const st = mr.getProviderAuthStatus(id); if (st && typeof st === "object") { row.status = st; row.configured = !!st.configured; row.authSource = st.source ?? null; } } } catch {}
    try { if (typeof mr.isUsingOAuth === "function") row.usingOAuth = !!mr.isUsingOAuth(id); } catch {}
    try { if (typeof mr.isUsingSubscription === "function") row.usingSubscription = !!mr.isUsingSubscription(id); } catch {}
    return row;
  });
  return { providers };
}

export async function bridge_RefreshModelRegistry(bridge: any): Promise<{ refreshed: boolean; restartRequired: boolean; refreshError?: string }> {
  const mr: any = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return { refreshed: false, restartRequired: true };
  try { mr.runtime?.authStorage?.reload?.(); } catch {}
  try {
    const piPkg = require("@earendil-works/pi-coding-agent");
    if (piPkg && typeof piPkg.clearApiKeyCache === "function") piPkg.clearApiKeyCache();
  } catch {}
  if (typeof mr.refresh === "function") {
    try {
      // Editing a local profile does not authorize refreshing remote catalogs.
      const res = await mr.refresh({ allowNetwork: false });
      if (res?.error || res?.aborted || res?.errors?.size || mr.getError?.()) {
        return { refreshed: false, restartRequired: true, refreshError: "Model configuration needs review on the computer." };
      }
      return { refreshed: true, restartRequired: false };
    } catch {
      // Pi may include paths or configured values in a validation error.
      return { refreshed: false, restartRequired: true, refreshError: "Model configuration needs review on the computer." };
    }
  }
  return { refreshed: false, restartRequired: true };
}

export async function bridgeCmdUpsertModelProvider(bridge: any, args: any) {
  const res = upsertModelProviderConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("upsert_model_provider:", res.id, live.refreshed ? "(refreshed)" : "(restartRequired)");
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdDeleteModelProvider(bridge: any, args: any) {
  const res = deleteModelProviderConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("delete_model_provider:", res.id, "deleted=", res.deleted);
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdUpsertProviderModel(bridge: any, args: any) {
  const res = upsertProviderModelConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("upsert_provider_model:", res.provider + "/" + res.modelId);
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdUpsertProviderModels(bridge: any, args: any) {
  const res = upsertProviderModelsConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("upsert_provider_models:", res.provider, "added=" + res.added, "existing=" + res.existing);
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdFetchProviderModels(_bridge: any, args: any) {
  const res = await fetchProviderModelsConfig(args);
  log("fetch_provider_models:", res.provider, "found=" + res.totalFound, "protocol=" + res.protocol);
  return res;
}

export async function bridgeCmdDeleteProviderModel(bridge: any, args: any) {
  const res = deleteProviderModelConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("delete_provider_model:", res.provider + "/" + res.modelId, "deleted=", res.deleted);
  return { ...res, ...live, config: modelsReadConfig() };
}

/** MCP server list (safe merge of runtime pi.getMcpServers + mcp.json).
 *  **Allowlist projection**: never returns env values, header values, or sensitive URL query/credentials. */
export function bridgeCmdGetMcpServers(bridge: any) {
  let configList: any[] = [];
  try { configList = mcpReadConfigList(); } catch {}
  const configByName = new Map<string, any>();
  for (const c of configList) configByName.set(String(c.name), c);

  const merged: any[] = [];
  const seen = new Set<string>();
  if (bridge.pi && typeof bridge.pi.getMcpServers === "function") {
    try {
      const list = bridge.pi.getMcpServers() || [];
      for (const s of list) {
        const o: any = { keys: s && typeof s === "object" ? Object.keys(s) : [] };
        for (const k of ["name", "id", "transport", "exposure", "enabled", "connected", "status", "toolCount", "error"]) {
          if (s && typeof s === "object" && k in s) {
            const v = s[k];
            o[k] = typeof v === "object" ? JSON.stringify(v).slice(0, 300) : v;
          }
        }
        const keyName = String(o.name || o.id || "");
        const cfg = keyName ? configByName.get(keyName) : undefined;
        if (cfg) {
          seen.add(keyName);
          merged.push({ ...cfg, ...o, editable: true, source: "config" });
        } else {
          merged.push({ ...o, editable: false, source: "runtime" });
        }
      }
    } catch (e: any) {
      if (!configList.length) return { servers: [], error: e.message };
    }
  }
  for (const cfg of configList) {
    if (!seen.has(String(cfg.name))) {
      merged.push({
        ...cfg,
        connected: false,
        status: cfg.enabled === false ? "disabled" : "configured",
      });
    }
  }
  return { servers: merged };
}

export function bridgeCmdUpsertMcpServer(bridge: any, args: any) {
  const res = upsertMcpServerConfig(args);
  log("upsert_mcp_server:", res.name);
  return { ...res, restartRequired: true, reloadHint: "Connection takes effect in a new session or after reloading pi" };
}

export function bridgeCmdToggleMcpServer(bridge: any, args: any) {
  const res = toggleMcpServerConfig(args);
  log("toggle_mcp_server:", res.name, "enabled=", res.enabled);
  return { ...res, restartRequired: true, reloadHint: "Connection status updates in a new session or after reloading pi" };
}

export function bridgeCmdDeleteMcpServer(bridge: any, args: any) {
  const res = deleteMcpServerConfig(args);
  log("delete_mcp_server:", res.name, "deleted=", res.deleted);
  return { ...res, restartRequired: true, reloadHint: "Disconnect and removal take effect in a new session or after reloading pi" };
}

/** Active system prompt (ctx.getSystemPrompt, available on event ctx per probe10).
 *  Truncated at 32 KB + truncated flag; getSystemPromptOptions exists only on some ctx instances. */
export function bridgeCmdGetSystemPrompt(bridge: any) {
  if (!bridge.ctx || typeof bridge.ctx.getSystemPrompt !== "function") return { prompt: null, supported: false };
  try {
    const p = String(bridge.ctx.getSystemPrompt() || "");
    const MAX = 32 * 1024;
    const out: any = { prompt: p.length > MAX ? p.slice(0, MAX) : p, chars: p.length, truncated: p.length > MAX, supported: true };
    try {
      if (typeof (bridge.ctx as any).getSystemPromptOptions === "function") out.options = (bridge.ctx as any).getSystemPromptOptions();
    } catch {}
    return out;
  } catch (e: any) {
    return { prompt: null, supported: false, error: e.message };
  }
}

/** Full fields for a single entry (sm.getEntry / byId) — lets frontend backfill entries truncated by the 12 MB snapshot budget. */
/** Read CLI flags registered by extensions (pi.getFlag(name)). probe11: only flags registered via registerFlag
 *  return values; unregistered names (including built-in pi flags) return undefined, so callers must pass known names. */
export function bridgeCmdGetFlags(bridge: any, args: any) {
  const names: string[] = Array.isArray(args.names) ? args.names.map((x: any) => String(x)) : [];
  const flags: Record<string, any> = {};
  if (bridge.pi && typeof bridge.pi.getFlag === "function") {
    for (const nm of names.slice(0, 50)) flags[nm] = bridge.pi.getFlag(nm) ?? null;
  }
  return { flags };
}

/** Export session as plain text using official serializeConversation(convertToLlm(messages))
 *  (probe11 output: "[User]: ...\n\n[Assistant]: ..."). Replaces unavailable export_html:
 *  returns text directly without touching disk. maxChars defaults to 100 KB, hard-capped at 500 KB. */
export async function bridgeCmdExportSession(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "Unable to read session");
  const messages = extractMessages(sm.getBranch() || []);
  const maxChars = Math.max(1000, Math.min(500000, Number(args.maxChars) || 100000));
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (!pkg || typeof pkg.serializeConversation !== "function" || typeof pkg.convertToLlm !== "function") {
      throw new RemoteError("unsupported", "Export function is unavailable");
    }
    const text = String(pkg.serializeConversation(pkg.convertToLlm(messages)) || "");
    return { format: "text", chars: text.length, truncated: text.length > maxChars, text: text.length > maxChars ? text.slice(0, maxChars) : text };
  } catch (e: any) {
    throw new RemoteError("internal", "Export failed: " + e.message);
  }
}

export function bridgeCmdGetEntry(bridge: any, args: any) {
  const id = String(args.entryId || "");
  if (!id) throw new RemoteError("bad_args", "get_entry requires entryId");
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) return { entry: null };
  let e: any = null;
  try { e = typeof sm.getEntry === "function" ? sm.getEntry(id) : null; } catch {}
  if (!e && sm.byId && typeof sm.byId.get === "function") { try { e = sm.byId.get(id); } catch {} }
  if (!e) throw new RemoteError("not_found", "Entry not found: " + id);
  return { entry: shrinkEntryDeep(e) };
}

/** LabelEntry list (sm.labelsById / labelTimestampsById). */
/** Model routing state (virtual-models.md): selected = latest model_change entry;
 *  lastDispatched = physical model actually used by the latest assistant message. Derived from session entries. */
export function bridgeCmdGetRouting(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getEntries === "function" ? sm.getEntries() || [] : [];
  let selected: any = null;
  for (const e of entries) {
    if (e && e.type === "model_change") {
      selected = { provider: e.provider ?? null, modelId: e.modelId ?? null, at: e.timestamp ?? null };
    }
  }
  let lastDispatched: any = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e: any = entries[i];
    if (e && e.type === "message" && e.message && e.message.role === "assistant") {
      lastDispatched = { provider: e.message.provider ?? null, model: e.message.model ?? null, responseModel: e.message.responseModel ?? null, at: e.message.timestamp ?? null };
      break;
    }
  }
  const cur: any = bridge.ctx ? bridge.ctx.model : null;
  return { selected, lastDispatched, current: cur ? { provider: cur.provider ?? null, modelId: cur.modelId || cur.id || null } : null };
}

export function bridgeCmdGetLabels(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) return { labels: [] };
  const out: any[] = [];
  try {
    // probe11: labelsById / labelTimestampsById are Maps (not plain objects)
    const map: any = sm.labelsById instanceof Map ? sm.labelsById : new Map(Object.entries(sm.labelsById || {}));
    const ts: any = sm.labelTimestampsById instanceof Map ? sm.labelTimestampsById : new Map(Object.entries(sm.labelTimestampsById || {}));
    for (const [id, label] of map) {
      out.push({ targetId: id, label: label == null ? null : String(label), at: ts.get(id) ?? null });
    }
  } catch {}
  return { labels: out };
}

/** Session tree child exploration (sm.getChildren). Omitting parentId queries the root layer (probe confirmed array return). */
export function bridgeCmdGetChildren(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const leafId = sm && typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
  if (!sm || typeof sm.getChildren !== "function") return { children: [], leafId, parentId: null };
  const parentId = args.parentId ? String(args.parentId) : null;
  const children = bridge.safeRead(() => sm.getChildren(parentId || undefined) || [], []);
  return { children, leafId, parentId };
}

/** Scoped models (ctx.scopedModels from --models / /scoped-models).
 *  Array on event ctx; empty array means no scope restriction (all models available). */
export function bridgeCmdGetScopedModels(bridge: any) {
  const sc: any = bridge.ctx ? (bridge.ctx as any).scopedModels : null;
  if (!Array.isArray(sc)) return { scoped: false, models: [] };
  return { scoped: sc.length > 0, models: sc.map((m: any) => toModel(m)) };
}

/** Delete a session file (no built-in pi command; session-format.md §Deleting Sessions deletes .jsonl).
 *  Security: path jail + **forbid deleting the active session**. Moves to trash when available like pi, returning method for UI messaging. */
export function bridgeCmdDeleteSession(bridge: any, args: any) {
  const p = bridge.jailSessionPath(String(args.sessionPath || ""));
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const cur = bridge.safeRead(() => (sm && sm.getSessionFile ? String(sm.getSessionFile()).replace(/\\/g, "/") : null), null);
  if (samePath(p, cur, bridge.platform)) throw new RemoteError("bad_args", "Cannot delete the current session (switch away first)");
  const removedId = readSessionHeaderLine(p, "Delete").id;
  const active = bridge.safeRead(() => sm?.getSessionId?.(), null);
  if (removedId === active) throw new RemoteError("session_running", "Session is running and can’t be deleted");
  if (args.sessionId && args.sessionId !== removedId) throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  const res = deleteLikePi(p, bridge.platform, process.env, args.requireTrash === true);
  if (!res.ok) throw new RemoteError("internal", res.error || "Delete failed");
  log("Deleted session file:", p, "method:", res.method);
  if (removedId) bridge.enqueueManifest({ removed: [removedId] });
  return { ok: true, deleted: p.replace(/\\/g, "/"), sessionId: removedId, method: res.method };
}

export function bridgeCmdGetSettings(bridge: any) {
  const piRemoteCfg = effectivePiRemoteSettings();
  const piRemote = {
    ...piRemoteCfg,
    idleKillAt: bridge && typeof bridge.idleKillAt === "number" ? bridge.idleKillAt : null,
    managed: isIdleKillManaged(bridge),
  };
  if (!bridge.pi || typeof bridge.pi.getSettings !== "function") return { settings: { piRemote } };
  try {
    const settings = bridge.pi.getSettings() || {};
    const redact = redactDeep(settings);
    return { settings: { ...redact, piRemote } };
  } catch (e: any) {
    return { settings: { piRemote }, error: e.message };
  }
}

/** settings_set (additive): writes allowlisted fields to global agentDir settings.json only.
 *  pi-native fields are not hot-reloaded (restartRequired:true); piRemote.* fields apply live without restart. */
export function bridgeCmdSettingsSet(bridge: any, args: any) {
  const patch = settingsPatchFromArgs(args);
  const filePath = settingsFilePath();
  const result = settingsWritePatch(filePath, patch);
  const appliedKeys = Object.keys(result.applied);
  const onlyPiRemote = appliedKeys.length > 0 && appliedKeys.every((k) => k.startsWith("piRemote."));
  if (appliedKeys.some((k) => k.startsWith("piRemote.idleTimeoutMinutes"))) {
    bridgeApplyIdleTimeout(bridge);
  }
  if (typeof result.applied.defaultProvider === "string" && typeof result.applied.defaultModel === "string") {
    const p = result.applied.defaultProvider.trim();
    const m = result.applied.defaultModel.trim();
    if (p && m) bridge._writtenDefaultModel = { provider: p, id: m };
  }
  // Log field names only, never values
  log("settings_set wrote allowlisted settings:", appliedKeys.join(",") || "(none)");
  return {
    ok: true,
    applied: result.applied,
    restartRequired: !onlyPiRemote,
    restartReason: onlyPiRemote
      ? "pi-remote settings applied immediately; idle timeout rescheduled and launcher applies to newly opened sessions"
      : "Running pi reads settings from memory (SettingsManager cache); writing settings.json does not hot-reload",
    reloadHint: onlyPiRemote
      ? "No restart required."
      : "Takes effect after restarting pi. Running /reload in the local TUI reloads settings and extensions, but startup settings (theme, TUI mode, etc.) still require a restart.",
  };
}

/** Remote bash cwd must reside inside the session directory or a registered project (trailing slashes ignored; case-insensitive on Windows/macOS; subdirectories allowed).
 *  On POSIX compare realpaths so symlinks inside a project cannot escape. */
export function bridgeBashCwdAllowed(bridge: any, want: any): boolean {
  const platform = bridge.platform;
  const norm = (p: any) => {
    let s = String(p == null ? "" : p).replace(/\\/g, "/").replace(/\/+$/, "");
    if (!s) return "";
    try {
      s = realDir(s, platform).replace(/\\/g, "/").replace(/\/+$/, "");
    } catch {}
    return caseInsensitivePaths(platform) ? s.toLowerCase() : s;
  };
  const target = norm(want);
  if (!target) return false;
  for (const dir of manifestProjectDirs(bridge.cwd, process.env, platform)) {
    const base = norm(dir);
    if (target === base || target.startsWith(base + "/")) return true;
  }
  return false;
}

export async function bridgeCmdBash(bridge: any, args: any) {
  // Remote bash is enabled by default for authenticated users; disable explicitly with PI_REMOTE_ALLOW_BASH=0/false/off/no or PI_REMOTE_DISABLE_SHELL=1
  const allowBashRaw = String(process.env.PI_REMOTE_ALLOW_BASH || "").trim();
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1" || /^(0|false|off|no)$/i.test(allowBashRaw)) {
    throw new RemoteError("unsupported", "bash interface is disabled on this host (remove PI_REMOTE_ALLOW_BASH=0 / PI_REMOTE_DISABLE_SHELL=1 and restart pi)");
  }
  if (!args.command) throw new RemoteError("bad_args", "bash requires command");
  if (!bridge.pi || typeof bridge.pi.exec !== "function") throw new RemoteError("unsupported", "Current pi does not support exec");
  // Official signature pi.exec(file, args[], options) (examples/extensions/inline-bash.ts).
  // Windows usually lacks bash on PATH (verified in probe8), so use ComSpec.
  // Reject oversized commands outright rather than executing a truncated command.
  const cmd = String(args.command);
  if (cmd.length > BASH_COMMAND_MAX_CHARS) throw new RemoteError("bad_args", `Command is too long (${cmd.length} chars, limit ${BASH_COMMAND_MAX_CHARS}); not executed`);
  const isWin = process.platform === "win32";
  const file = isWin ? process.env.ComSpec || "cmd.exe" : "bash";
  const argv = isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd];
  // Timeout: default 30s, overridable via args.timeout (hard cap 120s) so stuck commands can't hold the channel forever
  const timeout = Math.max(1, Math.min(120, Number(args.timeout) || 30)) * 1000;
  // Abort: register AbortController in runningBash for cancellation via abort_bash
  const ac = new AbortController();
  const runId = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  bridge.runningBash.set(runId, ac);
  let r: any;
  try {
    const opts: any = { signal: ac.signal, timeout };
    if (args.cwd) {
      const want = String(args.cwd);
      if (!bridge.bashCwdAllowed(want)) {
        throw new RemoteError("cwd_not_allowed", `bash cwd is out of bounds (must be inside the session directory or a registered project): ${want}`);
      }
      opts.cwd = want;
    }
    r = await bridge.pi.exec(file, argv, opts);
  } finally {
    bridge.runningBash.delete(runId);
  }
  const stdout = r && r.stdout != null ? String(r.stdout) : "";
  const stderr = r && r.stderr != null ? String(r.stderr) : "";
  const output = stdout + stderr;
  const exitCode = r && r.code != null ? r.code : null;
  const cancelled = !!(r && r.killed) || ac.signal.aborted;
  // Official side effect (rpc-commands.md §bash "How bash results reach the LLM"): append output as
  // "Ran `<cmd>`\n```\n<output>\n```" via pi.sendMessage() so the model sees it on the next prompt
  // (skipped when excludeFromContext=true). Keep only the tail to protect context size and frame limits.
  const tail = (s: string, max: number) => (s.length > max ? `...[first ${s.length - max} chars omitted]\n` + s.slice(-max) : s);
  if (args.excludeFromContext !== true) {
    try {
      const body = "Ran `" + cmd + "`\n```\n" + (tail(output, BASH_CONTEXT_MAX_CHARS) || "(no output)") + "\n```";
      const sr: any = bridge.pi.sendMessage({ customType: "remote-bash", content: body, display: true, details: { command: cmd.slice(0, 2000), exitCode, cancelled } });
      if (sr && typeof sr.then === "function") sr.catch((e: any) => log("Failed to persist bash output:", e?.message));
      // When idle, pi writes custom_message directly without emitting message_end to extensions: schedule a sync probe
      bridge.scheduleProbe(200);
    } catch (e: any) {
      log("Failed to persist bash output:", e?.message);
    }
  }
  // Official response shape (rpc-commands.md §bash): truncated=true when output exceeded 1 MB and was tailed
  return {
    result: {
      output: tail(output, BASH_RESULT_MAX_CHARS),
      exitCode,
      cancelled,
      truncated: output.length > BASH_RESULT_MAX_CHARS,
    },
  };
}

/** Official pi RPC abort_bash: cancel running remote bash commands.
 *  Returns {ok:true, aborted:n}. */
export function bridgeCmdAbortBash(bridge: any) {
  let aborted = 0;
  for (const [, ac] of bridge.runningBash) {
    try { ac.abort(); aborted++; } catch {}
  }
  return { ok: true, aborted };
}

/** Safe getter wrapper: returns fallback when a stale runtime throws. */
export function bridgeSafeRead<T>(bridge: any, fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/** Cumulative usage/cost/context — matches official pi accounting (session-format.md UsageEntry/
 *  CompactionEntry/BranchSummaryEntry + rpc-commands.md §get_session_stats):
 *   1) any message with usage (assistant + toolResult for nested tool calls)
 *   2) usage entries (cache_warm and other non-message usage, split by kind)
 *   3) compaction / branch_summary entry usage (summary generation cost)
 *   4) contextUsage from official ctx.getContextUsage() (same estimate as compaction threshold and footer) */
export function bridgeBuildUsage(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getEntries === "function" ? sm.getEntries() || [] : [];
  const u: any = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    usageByKind: {} as Record<string, any>,
    costByModel: {} as Record<string, number>,
  };
  const add = (x: any) => {
    if (!x || typeof x !== "object") return;
    u.tokens.input += Number(x.input) || 0;
    u.tokens.output += Number(x.output) || 0;
    u.tokens.cacheRead += Number(x.cacheRead) || 0;
    u.tokens.cacheWrite += Number(x.cacheWrite) || 0;
    u.tokens.total += Number(x.totalTokens) || 0;
    u.cost += Number((x.cost && x.cost.total) || 0) || 0;
  };
  const byKind = (kind: any, x: any) => {
    const k = String(kind || "unknown");
    const slot = u.usageByKind[k] || (u.usageByKind[k] = { count: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 });
    slot.count += 1;
    slot.tokens.input += Number(x.input) || 0;
    slot.tokens.output += Number(x.output) || 0;
    slot.tokens.cacheRead += Number(x.cacheRead) || 0;
    slot.tokens.cacheWrite += Number(x.cacheWrite) || 0;
    slot.tokens.total += Number(x.totalTokens) || 0;
    slot.cost += Number((x.cost && x.cost.total) || 0) || 0;
  };
  const byModel = (provider: any, model: any, x: any) => {
    const key = String(provider || "?") + "/" + String(model || "?");
    u.costByModel[key] = (u.costByModel[key] || 0) + (Number((x && x.cost && x.cost.total) || 0) || 0);
  };
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message) {
      const m = e.message;
      if (m.usage) { add(m.usage); byModel(m.provider || e.provider, m.model, m.usage); }
    } else if (e.type === "usage" && e.usage) {
      add(e.usage); byKind(e.kind, e.usage); byModel(e.provider, e.model, e.usage);
    } else if ((e.type === "compaction" || e.type === "branch_summary") && e.usage) {
      add(e.usage); byKind(e.type, e.usage);
    }
  }
  if (bridge.ctx && typeof bridge.ctx.getContextUsage === "function") {
    try { const cu = bridge.ctx.getContextUsage(); if (cu) u.contextUsage = cu; } catch {}
  }
  return u;
}

/** Push live usage frame (server version of terminal footer: cumulative tokens/cost/cache/context).
 *  Dedupe: skip sending when payload matches the previous emit (e.g. agent_settled right after message_end). */
export function bridgePushUsage(bridge: any, _reason?: string) {
  if (!bridge.roomId) return;
  // Usage frames are business traffic: nothing leaves before
  // auth_result ok (onAuthSuccess re-pushes with a cleared dedupe
  // payload, so the current totals still go out right after auth).
  if (!bridge.authed) return;
  // A message_end is waiting for its image address: defer usage until after that frame flushes to preserve order.
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.afterUsage = true;
    return;
  }
  try {
    const usage = bridge.buildUsage();
    const payload = JSON.stringify(usage);
    if (payload === bridge._lastUsagePayload) return;
    // Do not record payload if send failed (offline/backpressure), otherwise the change would be lost forever
    if (bridge.send({ type: "usage", room: bridge.roomId, usage })) bridge._lastUsagePayload = payload;
  } catch (e: any) {
    log("Usage push failed:", e?.message);
  }
}

export function bridgeCmdGetSessionStats(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getEntries === "function" ? sm.getEntries() || [] : [];
  const st: any = {
    sessionFile: sm && sm.sessionFile ? sm.sessionFile : null,
    sessionId: sm && sm.sessionId ? sm.sessionId : null,
    userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
  };
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message) {
      const m = e.message;
      st.totalMessages++;
      if (m.role === "user") st.userMessages++;
      else if (m.role === "assistant") {
        st.assistantMessages++;
        if (Array.isArray(m.content)) for (const b of m.content) if (b && b.type === "toolCall") st.toolCalls++;
      } else if (m.role === "toolResult") st.toolResults++;
    }
  }
  // Usage/cost/context/breakdowns match the live usage_state frame (buildUsage)
  Object.assign(st, bridge.buildUsage());
  return st;
}

/** Current session cwd: prefer sessionManager (getCwd / cwd), then bindSession's recorded value.
 *  **Never fall back to process.cwd()**: that may be pi's launch directory rather than the session directory. */
export function bridgeSessionCwd(bridge: any): string | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getCwd === "function") {
      const cwd = sm.getCwd();
      if (cwd) return String(cwd);
    }
  } catch {}
  if (bridge.cwd) return String(bridge.cwd);
  try {
    if (bridge.ctx && bridge.ctx.cwd) return String(bridge.ctx.cwd);
  } catch {}
  return null;
}

/** get_file: read only regular files within the current session cwd; report protocol codes for escapes, binaries, and oversized images. */
export function bridgeCmdGetFile(bridge: any, args: any) {
  return readFileInRoot(bridge.sessionCwd(), args && args.path, bridge.platform);
}

/** Content blocks for an entry in the current session (live entries addressable via getEntry/byId only). */
export function bridgeEntryContentBlocks(bridge: any, entryId: string): { entry: any; blocks: any[] } {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "Unable to read session entry");
  let entry: any = null;
  try { entry = typeof sm.getEntry === "function" ? sm.getEntry(entryId) : null; } catch {}
  if (!entry && sm.byId && typeof sm.byId.get === "function") {
    try { entry = sm.byId.get(entryId); } catch {}
  }
  if (!entry) throw new RemoteError("not_found", "Entry not found: " + entryId);
  // Session entry images live in message.content; some paths attach entry.content directly.
  // Refuse to guess if there is no array.
  const blocks = entry.type === "message" && entry.message && Array.isArray(entry.message.content)
    ? entry.message.content
    : Array.isArray(entry.content) ? entry.content : null;
  if (!blocks) throw new RemoteError("not_found", "Entry has no content blocks addressable by blockIndex: " + entryId);
  return { entry, blocks };
}

/** get_image: read original image by entryId + blockIndex, bypassing projectEvent/shrinkDeep image degradation.
 *  If over the single-frame image cap, return a placeholder with compressed:true; error with protocol codes for bad index/entry/type. */
export function bridgeCmdGetImage(bridge: any, args: any) {
  const entryId = args && typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (!entryId) throw new RemoteError("bad_args", "get_image requires entryId");
  const rawIndex = args && args.blockIndex;
  const blockIndex = typeof rawIndex === "number"
    ? rawIndex
    : typeof rawIndex === "string" && rawIndex.trim() !== "" ? Number(rawIndex) : NaN;
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    throw new RemoteError("bad_args", "get_image requires a non-negative integer blockIndex");
  }
  const { blocks } = bridge.entryContentBlocks(entryId);
  if (blockIndex >= blocks.length) {
    throw new RemoteError("not_found", "Content block not found: blockIndex=" + blockIndex + " (" + blocks.length + " total)");
  }
  const block = blocks[blockIndex];
  if (!block || typeof block !== "object" || block.type !== "image") {
    throw new RemoteError("bad_args", "Content block " + blockIndex + " is not an image");
  }
  if (typeof block.data !== "string" || !block.data) {
    throw new RemoteError("not_found", "This image block has no readable base64 data");
  }
  const mimeType = typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "image/png";
  const bytes = Math.floor((block.data.length * 3) / 4);
  if (block.data.length > IMAGE_RETURN_MAX_CHARS) {
    return {
      entryId,
      blockIndex,
      mimeType,
      bytes,
      data: "",
      omitted: true,
      omittedBytes: bytes,
      compressed: true,
    };
  }
  return { entryId, blockIndex, mimeType, bytes, data: block.data, compressed: false };
}

/** get_host_diag: one-screen diagnostics. Executes no external commands; reads pi version from package.json and log from the extension's own file. */
export function bridgeCmdGetHostDiag(bridge: any) {
  const attach = attachDiagState();
  // Use Bridge's actual window check (tests can replace gateOpen; matches attachDiagState in production)
  try { attach.active = bridge.gateOpen(); } catch {}
  return {
    piVersion: currentPiVersion(),
    nodeVersion: process.version,
    platform: platformId(process.platform),
    arch: process.arch,
    extensionVersion: EXT_VERSION,
    attach,
    // Dialog tap health: self-check fallback to signal mode is visible here (design doc part 1 section 1)
    tap: { state: bridge.tapState, captures: bridge.tapCaptures, missed: bridge.tapMissed, open: bridge.tapOpenDialogs.size },
    // D-5: dialog seal-key health, persistent until the key material
    // is fixed. Metadata only (account / slot / decoded byte length
    // and counters) -- key values never appear here.
    seal: {
      dialogKey: bridge.sealKeyFileInvalid() ? "invalid" : "ok",
      invalid: bridge.sealKeyFileInvalid() ? bridge.deviceKey.invalidContentKeys : [],
      fault: bridge.sealKeyFault ? redactDiagText(bridge.sealKeyFault).slice(0, 500) : null,
      failures: bridge.sealFailures,
      lastError: bridge.sealLastError ? redactDiagText(bridge.sealLastError).slice(0, 500) : null,
    },
    recentErrors: diagRecentErrors.map((e) => (e.code ? { at: e.at, message: e.message, code: e.code } : { at: e.at, message: e.message })),
    logTail: readLogTail(),
  };
}

// ================ [source: extension/src/bridge-sessions.ts] ================
/** Rename an unloaded session: append a pi-semantic session_info entry to the target .jsonl file.
 *  Does not switch sessions or rename the file/id; active sessions must use set_session_name (to keep the in-memory leaf in sync). */
export async function bridgeCmdRenameSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const name = String(args.name == null ? "" : args.name).replace(/[\r\n]+/g, " ").trim();
  if (!name) throw new RemoteError("bad_args", "rename_session_file requires name");
  if (name.length > SESSION_INFO_NAME_MAX) throw new RemoteError("bad_args", "Session name is too long (limit: " + SESSION_INFO_NAME_MAX + " chars)");
  const cur = bridge.currentSessionFile();
  if (cur && samePath(p, cur, bridge.platform)) {
    throw new RemoteError("bad_args", "Use set_session_name to rename the active session (cannot rename a file currently in use)");
  }

  // Pure file implementation: streaming scan extracts only header/leaf/previous name/message count without loading the whole file or pi package.
  const scan = scanSessionFile(p, "Rename");
  if (args.sessionId && args.sessionId !== scan.header.id) {
    throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  const headerId = String(scan.header.id);
  const cwd = String(scan.header.cwd || "");
  const previousName = scan.latestSessionName;
  const knownMessageCount = scan.messageCount;
  const entryId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const entry = {
    type: "session_info",
    id: entryId,
    parentId: scan.lastId,
    timestamp: new Date().toISOString(),
    name,
  };
  // Append a newline first if the file doesn't end with one, avoiding concatenating onto the previous JSON line.
  const prefix = scan.endsWithNewline ? "" : "\n";
  try {
    appendSessionInfo(p, scan.stat, prefix + JSON.stringify(entry) + "\n");
  } catch (e: any) {
    throw sessionFileError(e, "Rename");
  }

  // Immediate manifest update without waiting for SessionManager.list to rescan this directory.
  const one = bridge.parseSessionFile(p, null) || {};
  const row = normalizeSessionEntry({
    ...one,
    id: headerId,
    path: p,
    cwd,
    name,
    messageCount: knownMessageCount != null ? knownMessageCount : one.messageCount,
    updatedAt: Date.now(),
  }, cwd || bridge.cwd || "", bridge.platform);
  if (row) {
    bridge.indexCache.set(row.id, row);
    bridge.enqueueManifest({ ids: [row.id], rows: [row] });
  }
  return {
    ok: true,
    id: headerId,
    sessionPath: p.replace(/\\/g, "/"),
    name,
    previousName: previousName || null,
    entryId,
    session: row || null,
  };
}

/** Export an unloaded session directly from disk. JSONL verbatim; text converts from that file's active leaf.
 *  Fails explicitly over size caps instead of returning a truncated export. */
export async function bridgeCmdExportSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const format = args.format === "jsonl" ? "jsonl" : args.format === "text" || args.format == null ? "text" : "";
  if (!format) throw new RemoteError("bad_args", "export_session_file format must be text or jsonl");
  const requested = Number(args.maxBytes);
  const maxBytes = Math.max(16 * 1024, Math.min(
    SESSION_FILE_EXPORT_MAX_BYTES,
    Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : SESSION_FILE_EXPORT_DEFAULT_BYTES,
  ));
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, "Export"); }
  if (format === "jsonl" && st.size > maxBytes) {
    throw new RemoteError("payload_too_large", "Session file is " + formatBytes(st.size) + ", exceeding the JSONL export limit of " + formatBytes(maxBytes) + ". Open " + p + " on the host or raise the export limit (up to " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + ").");
  }
  if (format === "text" && st.size > SESSION_FILE_TEXT_READ_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "Session file is " + formatBytes(st.size) + ", exceeding the text export read limit of " + formatBytes(SESSION_FILE_TEXT_READ_MAX_BYTES) + ". Open " + p + " on the host or use JSONL instead (limit: " + formatBytes(maxBytes) + ").");
  }

  const info = readSessionFileStrict(p, "Export");
  if (args.sessionId && args.sessionId !== info.header.id) {
    throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  let text = "";
  if (format === "jsonl") {
    text = info.text;
  } else {
    const pkg = await bridge.loadPiPackage();
    if (pkg && typeof pkg.buildSessionContext === "function" && typeof pkg.convertToLlm === "function" && typeof pkg.serializeConversation === "function") {
      try {
        const ctx = pkg.buildSessionContext(info.entries, info.entries.length ? info.entries[info.entries.length - 1].id : null);
        text = String(pkg.serializeConversation(pkg.convertToLlm(ctx.messages || [])) || "");
      } catch (e: any) {
        log("pi session text conversion failed; falling back to built-in converter:", e?.message);
        text = fallbackConversationText(info.entries);
      }
    } else {
      text = fallbackConversationText(info.entries);
    }
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new RemoteError("payload_too_large", "Export result is " + formatBytes(bytes) + ", exceeding the limit of " + formatBytes(maxBytes) + ". Raise maxBytes (up to " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + ") or export on the host.");
  }
  return {
    format,
    sessionId: String(info.header.id),
    sessionPath: p.replace(/\\/g, "/"),
    text,
    chars: text.length,
    bytes,
    totalBytes: st.size,
    truncated: false,
  };
}

/** Cold fork: pure file implementation copying the root->leaf active branch into a new session file.
 *  Does not launch pi, alter the active session, or depend on the pi package; streams the source file without buffering full bodies. */
export async function bridgeCmdForkSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const targetDir = path.dirname(p);
  const entryId = typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (args.position != null && args.position !== "at" && args.position !== "before") {
    throw new RemoteError("bad_args", "fork_session_file position must be at or before");
  }
  const position: "at" | "before" | undefined = args.position === "before" ? "before" : args.position === "at" ? "at" : undefined;

  // Strictly scan source first so corrupt lines, missing headers, escapes, or permission errors fail cleanly before creating any file.
  const scan = scanSessionFile(p, "Fork", { entries: true });
  if (args.sessionId && args.sessionId !== scan.header.id) {
    throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  let pathEntries: SessionEntryMeta[];
  let allowEmptyBefore = false;
  if (entryId) {
    const entry = scan.byId ? scan.byId.get(entryId) : null;
    if (!entry) throw new RemoteError("not_found", "Fork node not found: " + entryId);
    if (position === "before") {
      allowEmptyBefore = true;
      pathEntries = entry.parentId ? pathFromScan(scan, entry.parentId) : [];
    } else {
      pathEntries = pathFromScan(scan, entry.id);
    }
  } else {
    pathEntries = activeSessionPathFromScan(scan);
  }

  if (!allowEmptyBefore) {
    if (!pathEntries.length) {
      const anyMessage = scan.byId
        ? [...scan.byId.values()].some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"))
        : false;
      if (!anyMessage) throw new RemoteError("bad_args", "This session has no user or assistant messages to fork");
      throw new RemoteError("bad_args", "This session has no active branch");
    }
    const canFork = pathEntries.some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"));
    if (!canFork) throw new RemoteError("bad_args", "This session has no user or assistant messages to fork");
  }

  const newFile = bridge.forkSessionFileReadOnly(p, targetDir, scan, pathEntries, { allowEmpty: allowEmptyBefore });
  // Re-verify the generated path stays within the allowed session jail.
  const safe = bridge.jailInactiveSessionPath(newFile);
  const created = readSessionHeaderLine(safe, "Read fork result");
  const one = bridge.parseSessionFile(safe, null) || {};
  const cwd = String(created.cwd || scan.header.cwd || bridge.cwd || "");
  const messageCount = pathEntries.filter((e) => e.type === "message").length;
  const row = normalizeSessionEntry({
    ...one,
    id: String(created.id),
    path: safe,
    cwd,
    messageCount,
    updatedAt: Date.now(),
  }, cwd, bridge.platform);
  if (row) {
    bridge.indexCache.set(row.id, row);
    bridge.enqueueManifest({ ids: [row.id], rows: [row] });
  }
  log("Cold fork completed:", p, "->", safe);
  return {
    ok: true,
    id: String(created.id),
    sessionPath: safe.replace(/\\/g, "/"),
    parentSession: p.replace(/\\/g, "/"),
    cwd,
    name: (row && row.name) || null,
    firstMessage: (row && row.firstMessage) || null,
    session: row || null,
  };
}

/** Pure-file cold fork: copies root->target following pi's createBranchedSession rules, stripping labels and relinking.
 *  First streaming pass built the id->{parentId,offset,length} index; copy line by line so peak memory is one entry.
 *  Fails explicitly if the source file is mutated or truncated mid-copy. */
export function bridgeForkSessionFileReadOnly(bridge: any, sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string {
  const byId = scan.byId;
  if (!byId) throw new RemoteError("internal", "Cold fork is missing streaming index");
  const pathEntries = customPath !== undefined ? customPath : activeSessionPathFromScan(scan);
  if (!pathEntries.length && !opts?.allowEmpty) throw new RemoteError("bad_args", "This session has no active branch");

  // Match pi: label entries on the branch aren't part of model context; record all labels and re-append
  // labels whose target remains on the active chain at the tail.
  const labels = scan.labels || new Map<string, { label: string; timestamp?: string }>();
  const kept: SessionEntryMeta[] = [];
  const replacementByLabelId = new Map<string, string>();
  const pendingLabelIds: string[] = [];
  let parentId: string | null = null;
  for (const entry of pathEntries) {
    if (entry.type === "label") {
      pendingLabelIds.push(entry.id);
      continue;
    }
    for (const lid of pendingLabelIds) replacementByLabelId.set(lid, entry.id);
    pendingLabelIds.length = 0;
    kept.push(entry);
    parentId = entry.id;
  }
  const pathIds = new Set(kept.map((e) => e.id));
  const extraLabels: any[] = [];
  for (const [targetId, label] of labels) {
    if (!pathIds.has(targetId)) continue;
    let lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    while (pathIds.has(lid)) lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    pathIds.add(lid);
    extraLabels.push({
      type: "label",
      id: lid,
      parentId,
      timestamp: label.timestamp || new Date().toISOString(),
      targetId,
      label: label.label,
    });
    parentId = lid;
  }

  const newId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const name = timestamp.replace(/[:.]/g, "-") + "_" + newId + ".jsonl";
  const newFile = path.join(dir, name);
  const header = {
    type: "session",
    version: Number(scan.header.version) || 3,
    id: newId,
    timestamp,
    cwd: scan.header.cwd || bridge.cwd || process.cwd(),
    parentSession: sourcePath,
  };
  let srcFd: any = null;
  let outFd: any = null;
  let created = false;
  try {
    srcFd = fs.openSync(sourcePath, "r");
    outFd = fs.openSync(newFile, "wx", 0o600);
    created = true;
    writeAllSync(outFd, JSON.stringify(header) + "\n");
    let nextParent: string | null = null;
    for (const meta of kept) {
      const buf = readAllSync(srcFd, meta.length, meta.offset);
      if (!buf) throw new RemoteError("internal", "Fork failed: source session was truncated during the operation (entry " + meta.id + ")");
      let entry: any;
      try { entry = JSON.parse(buf.toString("utf8")); } catch {
        throw new RemoteError("internal", "Fork failed: source session was modified or corrupted during the operation (near byte " + (meta.offset + 1) + ")");
      }
      if (!entry || entry.id !== meta.id) {
        throw new RemoteError("internal", "Fork failed: source session was modified during the operation (entry " + meta.id + " changed)");
      }
      const copy: any = { ...entry, parentId: nextParent };
      if (entry.type === "compaction") {
        if (entry.firstKeptEntryId === entry.id) copy.firstKeptEntryId = entry.id;
        else copy.firstKeptEntryId = replacementByLabelId.get(String(entry.firstKeptEntryId)) || entry.firstKeptEntryId;
      }
      writeAllSync(outFd, JSON.stringify(copy) + "\n");
      nextParent = meta.id;
    }
    for (const label of extraLabels) writeAllSync(outFd, JSON.stringify(label) + "\n");
    fs.fsyncSync(outFd);
  } catch (e: any) {
    // Close handle before deleting partial file (open files cannot be unlinked on Windows).
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} outFd = null; }
    if (created) {
      try { fs.unlinkSync(newFile); } catch {}
    }
    throw sessionFileError(e, "Write new session");
  } finally {
    if (srcFd !== null) { try { fs.closeSync(srcFd); } catch {} }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }
  return newFile;
}

/** Overridable in tests: returns the pi package to use official SessionManager / branch summary, or null for explicit fallback paths. */
export async function bridgeLoadPiPackage(bridge: any): Promise<any> {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch (e: any) {
    log("pi package unavailable:", e?.message);
    return null;
  }
}

export function bridgeCurrentSessionFile(bridge: any): string | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  return bridge.safeRead(() => (sm && typeof sm.getSessionFile === "function" && sm.getSessionFile() ? String(sm.getSessionFile()) : null), null);
}

/** Parse a single session file: head 256 KB + tail 64 KB.
 *  Tail scan is required because session_info (rename) entries usually land near the end of the file. */
export function bridgeParseSessionFile(bridge: any, p: string, cur: string | null): any {
  let fd: any = null;
  try {
    const st = fs.statSync(p);
    const HEAD = Math.min(st.size, 256 * 1024);
    const TAIL = st.size > HEAD ? Math.min(65536, st.size - HEAD) : 0;
    fd = fs.openSync(p, "r");
    let text: string;
    if (st.size <= HEAD + TAIL) {
      // Head + tail covers the entire file (<= 320 KB): read once so concatenation can't split/drop a boundary line.
      text = readFdBytes(fd, st.size).toString("utf8");
    } else {
      const headBuf = Buffer.alloc(HEAD);
      fs.readSync(fd, headBuf, 0, HEAD, 0);
      text = headBuf.toString("utf8");
      const tailBuf = Buffer.alloc(TAIL);
      fs.readSync(fd, tailBuf, 0, TAIL, st.size - TAIL);
      const tailText = tailBuf.toString("utf8");
      // First segment of tail usually starts mid-line: discard the partial line before appending.
      const nl = tailText.indexOf("\n");
      text += "\n" + (nl >= 0 ? tailText.slice(nl + 1) : tailText);
    }
    let id: any = null;
    let created: any = null;
    let name: any = null;
    let firstUser: any = null;
    let parentSession: string | null = null;
    let msgCount = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type === "session") {
        id = e.id;
        created = e.timestamp;
        // Header parentSession is the authoritative fork parent pointer written by pi and our cold fork.
        if (typeof e.parentSession === "string" && e.parentSession) parentSession = e.parentSession.replace(/\\/g, "/");
      }
      else if (e.type === "message") {
        msgCount++;
        if (!firstUser && e.message && e.message.role === "user") { const t = msgText(e.message).trim(); if (t) firstUser = t; }
      } else if (e.type === "session_info" && e.name) { name = String(e.name).trim(); }
    }
    if (typeof id !== "string" || !id) return null;
    const self = p.replace(/\\/g, "/");
    return {
      id,
      path: self,
      name: name || null,
      firstMessage: firstUser ? String(firstUser).slice(0, 80) : null,
      created: created || null,
      modified: new Date(st.mtimeMs).toISOString(),
      size: st.size,
      messageCount: msgCount,
      // Only truncated when a middle slice was skipped (avoids marking 256-320 KB files as truncated).
      truncated: st.size > HEAD + TAIL,
      parentSession,
      current: !!cur && cur === self,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** ================= Read-only: session list / fork points / tree / stats (callable with event ctx) ================= */
export async function bridgeCmdListSessions(bridge: any, args: any) {
  // Prefer official API: SessionManager.list(cwd) (probe11: returns 10 accurate fields per item); fall back to fs scan.
  const sm0 = bridge.ctx && bridge.ctx.sessionManager;
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (pkg && pkg.SessionManager && typeof pkg.SessionManager.list === "function") {
      const dir = bridge.sessionDir();
      // Pi takes the project first, then the actual storage directory.
      // Omitting the latter can list another profile's default history.
      const list = dir ? (await pkg.SessionManager.list(bridge.cwd || process.cwd(), dir)) || [] : [];
      const cur0 = bridge.safeRead(() => {
        const file = sm0?.getSessionFile?.();
        return file ? path.resolve(file) : null;
      }, null);
      const limit2 = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
      let out2: any[] = list.map((x: any) => ({
        id: x.id,
        path: String(x.path).replace(/\\/g, "/"),
        name: x.name ?? null,
        firstMessage: x.firstMessage ? String(x.firstMessage).slice(0, 80) : null,
        created: x.created ?? null,
        modified: x.modified ?? null,
        size: null,
        messageCount: Number(x.messageCount) || 0,
        truncated: false,
        parentSession: sessionParentPathOf(x),
        current: samePath(x.path, cur0, bridge.platform),
      }));
      const q2 = args && args.query ? String(args.query).trim().toLowerCase() : "";
      if (args && args.namedOnly) out2 = out2.filter((x: any) => !!x.name);
      if (q2) out2 = out2.filter((x: any) => String(x.name || "").toLowerCase().includes(q2) || String(x.firstMessage || "").toLowerCase().includes(q2) || String(x.id || "").toLowerCase().includes(q2));
      return { sessions: out2.slice(0, limit2), total: list.length, matched: out2.length, sessionDir: dir, source: "SessionManager.list" };
    }
  } catch (e: any) {
    log("SessionManager.list unavailable; falling back to fs scan:", e?.message);
  }
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  // Single-file mode: used by resolveSession name lookup to avoid full readdir + stat
  if (args && typeof args.only === "string" && dir) {
    // Jail `only` as well so `../` cannot escape the session directory
    let p = "";
    try {
      p = bridge.jailSessionPath(path.join(dir, args.only));
    } catch {
      return { sessions: [], total: 0, sessionDir: dir };
    }
    const cur0 = sm && sm.sessionFile ? String(sm.sessionFile).replace(/\\/g, "/") : null;
    const one = bridge.parseSessionFile(p, cur0);
    return { sessions: one ? [one] : [], total: one ? 1 : 0, sessionDir: dir };
  }
  // Default 30, hard cap 200 (previous 100/500 could synchronously read 500 * 256 KB = 128 MB)
  const limit = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
  // Stale runtime sessionManager getters can throw; read safely so directory listing can still succeed.
  const cur = bridge.safeRead(() => (sm && sm.sessionFile ? String(sm.sessionFile).replace(/\\/g, "/") : null), null);
  let out: any[] = [];
  let total = 0;
  if (dir && fs.existsSync(dir)) {
    let ents: any[] = [];
    try {
      ents = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e: any) => e.isFile() && e.name.endsWith(".jsonl"))
        .map((e: any) => {
          try { return { name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a: any, b: any) => b.mtimeMs - a.mtimeMs);
    } catch { ents = []; }
    total = ents.length;
    for (const ent of ents.slice(0, limit)) {
      const one = bridge.parseSessionFile(path.join(dir, ent.name), cur);
      if (one) out.push({ ...one, modified: new Date(ent.mtimeMs).toISOString() });
    }
  }
  // query / namedOnly filters (extension enhancement for UI picker search)
  const q = args && args.query ? String(args.query).trim().toLowerCase() : "";
  const namedOnly = !!(args && args.namedOnly);
  let filtered = out;
  if (namedOnly) filtered = filtered.filter((x: any) => !!x.name);
  if (q) filtered = filtered.filter((x: any) => String(x.name || "").toLowerCase().includes(q) || String(x.firstMessage || "").toLowerCase().includes(q) || String(x.id || "").toLowerCase().includes(q));
  return { sessions: filtered, total, matched: filtered.length, sessionDir: dir };
}

/** Read-only: session body search (R4-2). Scans .jsonl files strictly within sessionDir on the host — results go
 *  only in the command reply to the requesting viewer; relay never persists or indexes bodies. Budgets come from
 *  PROTOCOL.limits (files / bytes / deadline / line cap / per-session caps / total cap); hitting any stops with truncated:true. */
export async function bridgeCmdSearchSessionBodies(bridge: any, args: any) {
  const L: any = PROTOCOL.limits as any;
  const query = typeof (args && args.query) === "string" ? args.query.trim() : "";
  if (query.length < L.bodySearchQueryMin) throw new RemoteError("bad_args", "Search query must be at least " + L.bodySearchQueryMin + " characters");
  if (query.length > L.bodySearchQueryMax) throw new RemoteError("bad_args", "Search query is too long (limit: " + L.bodySearchQueryMax + " chars)");
  const needle = query.toLowerCase();
  const resultsMax = Math.max(1, Math.min(L.bodySearchResultsMax, Number(args && args.limit) || L.bodySearchResultsMax));
  const dir = bridge.sessionDir();
  if (!dir) return { query, results: [], truncated: false, scannedFiles: 0, totalFiles: 0 };
  let ents: { name: string; mtimeMs: number }[] = [];
  try {
    ents = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e: any) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e: any) => {
        try { return { name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }; } catch { return null; }
      })
      .filter((entry): entry is { name: string; mtimeMs: number } => entry !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { ents = []; }
  const totalFiles = ents.length;
  const deadline = Date.now() + L.bodySearchDeadlineMs;
  const results: any[] = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  let truncated = false;
  const budgetHit = () => scannedBytes >= L.bodySearchBytesMax || Date.now() >= deadline;
  for (const ent of ents) {
    if (results.length >= resultsMax || scannedFiles >= L.bodySearchFilesMax || budgetHit()) { truncated = true; break; }
    const p = path.join(dir, ent.name);
    const hit = await bridge.scanSessionBody(p, needle, budgetHit, (n: number) => { scannedBytes += n; });
    if (hit.stopped) truncated = true;
    // Count only fully scanned files (partially scanned files due to budget/deadline/error are excluded so scannedFiles matches truncated honestly)
    else scannedFiles++;
    if (hit.id && hit.matchCount > 0) {
      results.push({
        session: p.replace(/\\/g, "/"),
        id: hit.id,
        title: hit.name || hit.firstMessage || hit.id || path.basename(ent.name, ".jsonl"),
        cwd: hit.cwd || "",
        mtime: ent.mtimeMs,
        matchCount: hit.matchCount,
        snippets: hit.snippets,
      });
    }
  }
  if (scannedFiles < totalFiles) truncated = true;
  return { query, results, truncated, scannedFiles, totalFiles };
}

/** Scan a single session file: stream raw byte chunks and split lines with StringDecoder, extracting message text via msgText
 *  (capped at bodySearchEntryTextMax per entry). Records single-line snippets up to bodySearchSnippetChars (~60 chars before hit).
 *  Hitting byte/deadline budget or read error sets stopped=true so caller marks truncated. Lines exceeding bodySearchLineMaxBytes
 *  are discarded up to the next newline and set lineSkipped (folded into stopped) so skipped lines are never falsely reported as searched. */
export async function bridgeScanSessionBody(bridge: any, p: string, needle: string, budgetHit: () => boolean, addBytes: (n: number) => void): Promise<any> {
  const L: any = PROTOCOL.limits as any;
  const lineMax = typeof L.bodySearchLineMaxBytes === "number" && L.bodySearchLineMaxBytes > 0 ? L.bodySearchLineMaxBytes : 4194304;
  let id: string | null = null;
  let cwd = "";
  let name: string | null = null;
  let firstMessage: string | null = null;
  let matchCount = 0;
  const snippets: { text: string; entryId?: string }[] = [];
  let stopped = false;
  let lineSkipped = false;
  let finished = false; // Early exit after saturating results (not a truncated stop)

  // Process one line: return false when results are already complete.
  const handleLine = (line: string): boolean => {
    if (!line.trim()) return true;
    let e: any;
    try { e = JSON.parse(line); } catch { return !!id; }
    if (!id) {
      // A custom directory may also contain unrelated JSONL logs. Never
      // include their message-shaped entries or infer a session from a name.
      if (e?.type !== "session" || typeof e.id !== "string" || !e.id) return false;
      id = e.id;
      if (typeof e.cwd === "string") cwd = e.cwd;
      return true;
    }
    if (!e || typeof e !== "object") return true;
    if (e.type === "session") { stopped = true; return false; }
    if (e.type === "session_info") {
      if (e.name) name = String(e.name).trim() || name;
      return true;
    }
    if (e.type !== "message" && e.type !== "custom_message") return true;
    const raw = e.type === "message" ? msgText(e.message) : msgText(e);
    if (!raw) return true;
    if (!firstMessage && e.type === "message" && e.message && e.message.role === "user") {
      const t = raw.trim();
      if (t) firstMessage = t.slice(0, 80);
    }
    const text = raw.length > L.bodySearchEntryTextMax ? raw.slice(0, L.bodySearchEntryTextMax) : raw;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) return true;
    if (matchCount < L.bodySearchMatchesPerSession) matchCount++;
    if (snippets.length < L.bodySearchSnippetsPerSession) {
      let start = Math.max(0, at - 60);
      if (at - start + needle.length > L.bodySearchSnippetChars) start = Math.max(0, at + needle.length - L.bodySearchSnippetChars);
      const snippet = text.slice(start, start + L.bodySearchSnippetChars).replace(/\s+/g, " ").trim();
      if (snippet) snippets.push(typeof e.id === "string" && e.id ? { text: snippet, entryId: e.id } : { text: snippet });
    }
    // Stop early once match count, snippets, and session name are all filled (continue if name is missing since session_info is often near the tail).
    if (name && matchCount >= L.bodySearchMatchesPerSession && snippets.length >= L.bodySearchSnippetsPerSession) return false;
    return true;
  };

  const stream = fs.createReadStream(p);
  const decoder = new StringDecoder("utf8");
  let pending = "";        // Decoded bytes accumulated for the current line
  let pendingBytes = 0;    // Byte length of pending (compared against lineMax)
  let discarding = false;  // Current line exceeded lineMax; drop bytes until next newline
  try {
    for await (const chunk of stream) {
      addBytes((chunk as Buffer).length);
      if (budgetHit()) { stopped = true; break; }
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (discarding) {
          if (nl < 0) { rest = ""; break; }
          discarding = false;
          rest = rest.slice(nl + 1);
          continue;
        }
        if (nl < 0) {
          if (rest) {
            const n = Buffer.byteLength(rest, "utf8");
            if (pendingBytes + n > lineMax) {
              lineSkipped = true;
              discarding = true;
              pending = "";
              pendingBytes = 0;
            } else {
              pending += rest;
              pendingBytes += n;
            }
          }
          break;
        }
        const seg = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (pendingBytes + Buffer.byteLength(seg, "utf8") > lineMax) {
          lineSkipped = true;
          pending = "";
          pendingBytes = 0;
          continue;
        }
        let line = pending + seg;
        pending = "";
        pendingBytes = 0;
        if (line.endsWith("\r")) line = line.slice(0, -1); // Match readline(crlfDelay) handling of \r\n
        if (!handleLine(line)) { finished = true; break; }
      }
      if (finished) break;
    }
    if (!stopped && !finished) {
      // EOF: flush decoder remainder and trailing line without newline
      const tail = decoder.end();
      if (!discarding) {
        if (tail) {
          const n = Buffer.byteLength(tail, "utf8");
          if (pendingBytes + n > lineMax) { lineSkipped = true; pending = ""; pendingBytes = 0; }
          else { pending += tail; pendingBytes += n; }
        }
        if (pending) handleLine(pending);
      }
    }
  } catch {
    // File removed/replaced mid-read: return matches found so far, but mark stopped so caller sets truncated.
    stopped = true;
  } finally {
    try { stream.destroy(); } catch {}
  }
  if (lineSkipped) stopped = true;
  return { id, cwd, name, firstMessage, matchCount, snippets, stopped };
}

export function bridgeCmdGetForkMessages(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getBranch === "function"
    ? sm.getBranch()
    : sm && typeof sm.getEntries === "function"
      ? sm.getEntries()
      : null;
  if (!Array.isArray(entries)) return { messages: [] };
  const out: any[] = [];
  for (const e of entries) {
    if (e && e.type === "message" && e.message && e.message.role === "user") {
      const t = msgText(e.message).trim();
      if (t) out.push({ entryId: e.id, text: t.slice(0, 120) });
    }
  }
  return { messages: out };
}

/** Session tree. Defaults to lightweight entry summaries (id/parentId/type/timestamp/role/preview/customType)
 *  so large sessions stay under the frame limit; args.full=true returns full entries (images degraded). */
export function bridgeCmdGetTree(bridge: any, args?: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getTree !== "function") return { tree: [], leafId: null };
  let r: any = null;
  try { r = sm.getTree(); } catch (e: any) { return { tree: [], leafId: null, error: e?.message }; }
  const raw = Array.isArray(r) ? r : (r && r.tree) || [];
  const leafId = r && r.leafId !== undefined ? r.leafId : (typeof sm.getLeafId === "function" ? sm.getLeafId() : null);
  const full = !!(args && args.full);
  const lite = (e: any) => {
    if (!e || typeof e !== "object") return e;
    const o: any = { id: e.id, parentId: e.parentId ?? null, type: e.type, timestamp: e.timestamp };
    const m = e.type === "message" ? e.message : null;
    if (m && m.role) o.role = m.role;
    if (e.customType) o.customType = e.customType;
    const text = m ? msgText(m) : typeof e.summary === "string" ? e.summary : e.type === "custom_message" ? msgText(e) : "";
    if (text) o.preview = text.trim().slice(0, 120);
    return o;
  };
  // Rebuild nodes iteratively (avoid mutating pi's objects and avoid stack overflow on long branches)
  const tree: any[] = [];
  const byId = new Map<string, any>();
  const st: { list: any[]; i: number; dest: any[] }[] = [{ list: raw, i: 0, dest: tree }];
  while (st.length) {
    const top = st[st.length - 1];
    if (top.i >= top.list.length) { st.pop(); continue; }
    const nd = top.list[top.i++];
    if (!nd || typeof nd !== "object") continue;
    const node: any = { ...nd, entry: full ? shrinkEntryDeep(nd.entry) : lite(nd.entry), children: [] };
    top.dest.push(node);
    const id = nd.entry && nd.entry.id ? String(nd.entry.id) : null;
    if (id) byId.set(id, node);
    if (Array.isArray(nd.children) && nd.children.length) st.push({ list: nd.children, i: 0, dest: node.children });
  }
  // Active path (root -> leaf entry id chain), computed server-side since pi's get_tree omits it
  const path: string[] = [];
  const onPath = new Set<string>();
  let cur: any = leafId ? byId.get(String(leafId)) : null;
  let guard = 0;
  while (cur && guard++ < 1000000) {
    const id = String(cur.entry.id);
    path.push(id);
    onPath.add(id);
    const pid = cur.entry.parentId;
    cur = pid ? byId.get(String(pid)) : null;
  }
  path.reverse();
  for (const [id, node] of byId) node.onPath = onPath.has(id);
  return { tree, leafId: leafId ?? null, path };
}

/** pi session directory (base for path jail) */
export function bridgeSessionDir(bridge: any): string | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
    return dir && fs.existsSync(dir) ? path.resolve(dir) : null;
  } catch {
    return null;
  }
}

export function bridgeResolveSessionJailPath(bridge: any, p: string, allowSiblingProjects: boolean): string {
  const base = bridge.sessionDir();
  if (!base) throw new RemoteError("not_ready", "Could not determine session directory; refusing to switch session");
  const abs = path.resolve(p);
  const b = path.resolve(base);
  // Windows and macOS paths are case-insensitive; normalize case before comparing so valid paths aren't rejected.
  const ci = caseInsensitivePaths(bridge.platform);
  const eqOrInside = (candidate: string, dir: string) => {
    const c = ci ? candidate.toLowerCase() : candidate;
    const d = ci ? dir.toLowerCase() : dir;
    return c === d || c.startsWith(d + path.sep.toLowerCase());
  };
  const isProjectFolder = (dirPath: string) => {
    const name = path.basename(dirPath);
    const parent = path.basename(path.dirname(dirPath));
    return name.startsWith("--") && (ci ? parent.toLowerCase() === "sessions" : parent === "sessions");
  };
  const inSiblingProject = (candidate: string, baseDir: string, useRealRoot: boolean) => {
    if (!allowSiblingProjects || !isProjectFolder(baseDir)) return false;
    const rootRaw = path.dirname(baseDir);
    const sessionsRoot = useRealRoot ? fs.realpathSync(rootRaw) : rootRaw;
    const parent = path.dirname(candidate);
    const folder = path.basename(parent);
    const grandParent = path.dirname(parent);
    if (!folder.startsWith("--") || !folder.endsWith("--") || folder.length <= 4) return false;
    return ci
      ? grandParent.toLowerCase() === sessionsRoot.toLowerCase()
      : grandParent === sessionsRoot;
  };

  if (!eqOrInside(abs, b) && !inSiblingProject(abs, b, false)) {
    throw new RemoteError("bad_args", "Session path is out of bounds (must be inside " + base + ")");
  }
  if (!abs.toLowerCase().endsWith(".jsonl")) throw new RemoteError("bad_args", "Only .jsonl session files are supported");
  // existsSync masks EACCES as ENOENT: stat first so permission errors propagate accurately.
  let st: any;
  try { st = fs.statSync(abs); } catch (e: any) {
    if (e && e.code === "ENOENT") throw new RemoteError("not_found", "Session file not found: " + abs);
    throw sessionFileError(e, "Read session file");
  }
  if (!st.isFile()) throw new RemoteError("bad_args", "Not a regular session file: " + abs);
  // Check realpath as well so symlinks inside sessionDir cannot escape the jail.
  try {
    const realAbs = fs.realpathSync(abs);
    const realBase = fs.realpathSync(b);
    if (!eqOrInside(realAbs, realBase) && !inSiblingProject(realAbs, b, true)) {
      throw new RemoteError("bad_args", "Session path is out of bounds (symlink points to " + realAbs + ")");
    }
  } catch (e: any) {
    if (e instanceof RemoteError) throw e;
    throw sessionFileError(e, "Check session path");
  }
  return abs;
}

/** Path jail: resolve any input to an absolute .jsonl path inside sessionDir, or throw */
export function bridgeJailSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, false);
}

/** Path jail for unloaded session file operations: allows current sessionDir, or sibling --*-- project dirs when under sessions/--cwd-- */
export function bridgeJailInactiveSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, true);
}

/** Lightweight session resolver (id or name -> path): match filenames first, then bounded content scan */
export function bridgeResolveSession(bridge: any, q: string): any {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  if (!dir || !fs.existsSync(dir)) return null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map(entry => entry.name);
  } catch { return null; }
  const matches = names.filter(f => f.replace(/\.jsonl$/, "") === q || f === q || sessionIdFromPath(f) === q);
  if (matches.length > 1) {
    throw new RemoteError("session_switched", "More than one file has this session ID. Check the files on the device.");
  }
  if (matches.length === 1) {
    const file = bridge.jailSessionPath(path.join(dir, matches[0]));
    const header = readSessionHeaderLine(file, "Switch");
    if (sessionIdFromPath(matches[0]) === q && header.id !== q) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    return { path: file.replace(/\\/g, "/") };
  }
  // Name lookup: scan only the most recent NAME_SCAN_FILES sessions to avoid blocking the command channel.
  try {
    const ents = names
      .map((f: string) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a: any, b: any) => b.m - a.m)
      .slice(0, NAME_SCAN_FILES);
    for (const ent of ents) {
      const one = bridge.parseSessionFile(path.join(dir, ent.f), null);
      if (one && one.name === q) return one;
    }
  } catch {}
  return null;
}

/** Normalize session-op args: **remote commands and manual /pi-remote share one path** so defaults/validation never drift. */
export function bridgeNormalizeOpArgs(bridge: any, kind: string, raw: any): any {
  const a = raw || {};
  if (kind === "new_session") return a.parentSession ? { parentSession: String(a.parentSession) } : {};
  if (kind === "switch_session") {
    let p = String(a.sessionPath || a.path || a.sessionId || a.id || "").trim();
    if (!p) throw new RemoteError("bad_args", "switch_session requires sessionPath (use list_sessions first to get paths)");
    if (!/\.jsonl$/i.test(p)) {
      const hit = bridge.resolveSession(p);
      if (!hit) throw new RemoteError("not_found", "Session not found: " + p + " (use list_sessions for available sessions)");
      p = hit.path;
    }
    const sessionPath = bridge.jailSessionPath(p);
    if (a.sessionId && (a.sessionPath || a.path) && readSessionHeaderLine(sessionPath, "Switch").id !== a.sessionId) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    return { sessionPath };
  }
  if (kind === "fork") {
    let entryId = a.entryId ? String(a.entryId) : "";
    if (!entryId) {
      const ms = bridge.cmdGetForkMessages().messages;
      if (!ms.length) throw new RemoteError("not_found", "No user message in session to fork");
      entryId = ms[ms.length - 1].entryId; // Default to the last user message
    }
    const out: any = { entryId };
    if (a.position === "at" || a.position === "before") out.position = a.position;
    return out;
  }
  if (kind === "navigate_tree") {
    let targetId = String(a.targetId || a.entryId || "").trim();
    if (!targetId) {
      // Default to current leaf when omitted
      const tree = bridge.cmdGetTree();
      if (!tree || !tree.leafId) throw new RemoteError("bad_args", "navigate_tree requires targetId (use get_tree to get node ids)");
      targetId = String(tree.leafId);
    }
    const out: any = { targetId };
    // Matches pi navigateTree(targetId, {summarize}); only generate a summary when explicitly true.
    if (a.summarize === true) out.summarize = true;
    return out;
  }
  if (kind === "clone") return {};
  throw new RemoteError("unsupported", "Unsupported operation: " + kind);
}

/** Stop any active reply before switching sessions or jumping tree. No-op when idle.
 *  Uses cmdAbort (up to 10s wait); throws busy if still streaming. Refuses to jump during compaction. */
export async function bridgeSettleBeforeSessionOp(bridge: any, kind: string): Promise<void> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi is compacting context; cannot navigate");
  }
  if (bridge.isIdleNow()) return;
  await bridge.cmdAbort();
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "Session is still streaming; did not switch");
}

/** ================= Session operations: execute directly without local confirmation ================= */
/** Remote commands match local terminal commands directly via SessionManager (newSession / setSessionFile /
 *  createBranchedSession / branch). Calling them from WebSocket callbacks does not deadlock and updates runtime state.
 *  Because these do NOT emit session_start, callers must rebind the room and push a fresh snapshot afterward. */
/** Locate pi's public navigateTree (prefer ExtensionCommandContext; event/WS contexts in pi 1.3 omit it, returning null for manual fallback). */
export function bridgeResolveNavigateTree(bridge: any, commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null {
  let ctxSm: any = null;
  try { ctxSm = bridge.ctx && bridge.ctx.sessionManager; } catch {}
  const owners: any[] = [commandCtx, bridge.ctx, ctxSm, bridge.pi];
  for (const owner of owners) {
    if (!owner) continue;
    try {
      if (typeof owner.navigateTree === "function") {
        return (targetId: string, options?: any) => owner.navigateTree(targetId, options);
      }
      const session = owner.session || owner.agentSession;
      if (session && typeof session.navigateTree === "function") {
        return (targetId: string, options?: any) => session.navigateTree(targetId, options);
      }
    } catch {
      // Getter may throw when runtime is stale: try next candidate
    }
  }
  return null;
}

/** Map pi navigateTree errors to protocol codes without masking missing-model errors as internal. */
export function bridgeNavigateTreeError(bridge: any, e: any): RemoteError {
  if (e instanceof RemoteError) return e;
  const msg = String((e && e.message) || e || "Unknown error");
  if (/no model/i.test(msg)) return new RemoteError("no_model", "No model selected in pi, so a branch summary cannot be generated; use direct navigation instead");
  if (/not found/i.test(msg)) return new RemoteError("not_found", "Target node for navigation not found");
  if (/wait for the current|compaction|navigat.*finish|streaming/i.test(msg)) return new RemoteError("busy", msg);
  if (/abort|cancel/i.test(msg)) return new RemoteError("timeout", "Branch summary aborted; did not navigate");
  return new RemoteError("internal", "Jump failed: " + msg);
}

function branchLastModelMeta(branch: any[]): { lastModel: { provider?: string; modelId: string } | null; lastThinkingLevel: string | null } {
  let lastModel: { provider?: string; modelId: string } | null = null;
  let lastModelChange: { provider?: string; modelId: string } | null = null;
  let lastThinkingLevel: string | null = null;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "model_change") {
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      const modelId = typeof entry.modelId === "string" ? entry.modelId.trim() : typeof entry.model === "string" ? entry.model.trim() : "";
      if (modelId) {
        const next = provider ? { provider, modelId } : { modelId };
        lastModelChange = next;
        lastModel = next;
      }
    } else if (entry.type === "thinking_level_change") {
      const lvl = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel.trim() : typeof entry.level === "string" ? entry.level.trim() : "";
      if (lvl) lastThinkingLevel = lvl;
    } else if (entry.type === "message" && entry.message && entry.message.role === "assistant") {
      const msg = entry.message;
      const modelId = typeof msg.modelId === "string" ? msg.modelId.trim() : typeof msg.model === "string" ? msg.model.trim() : "";
      let provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      if (!provider && modelId && lastModelChange && lastModelChange.modelId === modelId && lastModelChange.provider) {
        provider = lastModelChange.provider;
      }
      if (modelId) lastModel = provider ? { provider, modelId } : { modelId };
      const msgThinking = typeof msg.thinkingLevel === "string" ? msg.thinkingLevel.trim() : "";
      if (msgThinking) lastThinkingLevel = msgThinking;
    }
  }
  return { lastModel, lastThinkingLevel };
}

function resolveRegistryModel(bridge: any, provider?: string, modelId?: string): any {
  if (!modelId) return null;
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return null;
  if (provider && typeof mr.find === "function") {
    try {
      const hit = mr.find(provider, modelId);
      if (hit) return hit;
    } catch {}
  }
  const lists: any[][] = [];
  try { if (typeof mr.getAvailable === "function") lists.push(mr.getAvailable() || []); } catch {}
  try { if (typeof mr.getAll === "function") lists.push(mr.getAll() || []); } catch {}
  for (const list of lists) {
    for (const m of list) {
      if (!m) continue;
      const mId = String(m.modelId || m.id || "");
      const mProv = String(m.provider || "");
      if (provider ? (mProv === provider && mId === modelId) : mId === modelId) return m;
    }
  }
  return null;
}

async function applySessionModelAfterOp(bridge: any, kind: string, sm: any): Promise<void> {
  if (kind !== "new_session" && kind !== "switch_session") return;
  if (!bridge.pi || typeof bridge.pi.setModel !== "function") return;
  let desiredModel: { provider?: string; modelId: string } | null = null;
  let desiredThinking: string | null = null;
  const defaultDef = (() => {
    const fromBridge = typeof bridge._defaultModelSetting === "function" ? bridge._defaultModelSetting() : null;
    if (fromBridge && fromBridge.provider && fromBridge.id) {
      return { provider: String(fromBridge.provider), modelId: String(fromBridge.id) };
    }
    return null;
  })();
  const defaultThinking = (() => {
    try {
      const fp = settingsFilePath();
      if (fp && fs.existsSync(fp)) {
        const st = fs.statSync(fp);
        const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
        if (st.mtimeMs > startedAt) {
          const disk = settingsReadFile(fp).settings || {};
          if (typeof disk.defaultThinkingLevel === "string" && disk.defaultThinkingLevel.trim()) {
            return disk.defaultThinkingLevel.trim();
          }
        }
      }
    } catch {}
    const lvl = typeof bridge._settingOr === "function" ? bridge._settingOr("defaultThinkingLevel", null) : null;
    return typeof lvl === "string" && lvl.trim() ? lvl.trim() : null;
  })();

  if (kind === "new_session") {
    desiredModel = defaultDef;
    desiredThinking = defaultThinking;
  } else if (kind === "switch_session") {
    const branch = sm && typeof sm.getBranch === "function" ? bridge.safeRead(() => sm.getBranch(), []) || [] : [];
    const meta = branchLastModelMeta(branch);
    desiredModel = meta.lastModel || defaultDef;
    desiredThinking = meta.lastThinkingLevel || (!meta.lastModel ? defaultThinking : null);
  }

  let target = desiredModel ? resolveRegistryModel(bridge, desiredModel.provider, desiredModel.modelId) : null;
  if (!target && kind === "switch_session" && desiredModel !== defaultDef && defaultDef) {
    target = resolveRegistryModel(bridge, defaultDef.provider, defaultDef.modelId);
  }
  if (target) {
    const cur = bridge.ctx ? bridge.ctx.model : null;
    const sameModel = cur && String(cur.provider || "") === String(target.provider || "") && String(cur.modelId || cur.id || "") === String(target.modelId || target.id || "");
    if (!sameModel) {
      try { await bridge.pi.setModel(target); } catch (e: any) { log("Failed to apply model after session switch (ignored):", e?.message); }
    }
  }
  if (desiredThinking && typeof bridge.pi.setThinkingLevel === "function") {
    try {
      const curLvl = typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
      if (curLvl !== desiredThinking) await bridge.pi.setThinkingLevel(desiredThinking);
    } catch (e: any) {
      log("Failed to apply thinking level after session switch (ignored):", e?.message);
    }
  }
}

export async function bridgeRunSessionOp(bridge: any, kind: string, args: any, commandCtx?: any): Promise<any> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi is compacting context; cannot navigate");
  }
  const opArgs = bridge.normalizeOpArgs(kind, args || {});
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "Current context is unavailable (runtime may be stale). Please try again.");
  await bridge.settleBeforeSessionOp(kind);
  const before = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  const norm = (p: any) => (p ? String(p).replace(/\\/g, "/") : null);
  const readSessionId = () => {
    const sid = bridge.safeRead(() => (typeof sm.getSessionId === "function" ? sm.getSessionId() : null), null);
    return sid ? String(sid) : null;
  };

  if (kind === "navigate_tree" && opArgs.summarize) {
    // Prefer pi's public navigateTree (fires session_before_tree / session_tree hooks like /tree); fall back when unavailable.
    const navigate = bridge.resolveNavigateTree(commandCtx);
    if (navigate) {
      bridge.snapshotPreSwitchContext(sm);
      let result: any;
      try {
        result = await navigate(opArgs.targetId, { summarize: true });
      } catch (e: any) {
        throw bridge.navigateTreeError(e);
      }
      if (result && result.cancelled) {
        // An aborted summary is not a user cancellation: preserve timeout semantics instead of claiming success.
        if (result.aborted) throw new RemoteError("timeout", "Branch summary aborted; did not navigate");
        return { ok: true, cancelled: true, kind, sessionFile: norm(before), summarize: true, summary: false };
      }
      bridge.markSessionContextDirty(commandCtx);
      // Successful branch switch bumps epoch via session_tree event in forward; don't bump twice.
      const entry = result && result.summaryEntry;
      const details = entry && entry.details;
      const out: any = {
        ok: true,
        cancelled: false,
        kind,
        sessionFile: norm(before),
        sessionId: readSessionId(),
        summarize: true,
        summary: !!(entry && typeof entry.summary === "string" && entry.summary),
      };
      if (entry && typeof entry.summary === "string") out.summaryChars = entry.summary.length;
      if (details && Array.isArray(details.readFiles)) out.readFiles = details.readFiles.length;
      if (details && Array.isArray(details.modifiedFiles)) out.modifiedFiles = details.modifiedFiles.length;
      return out;
    }
    // Fallback: public navigateTree unavailable; matches AgentSession summary logic atomically without hooks.
    const extra = await bridge.navigateTreeWithSummary(opArgs.targetId, commandCtx);
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: norm(before), sessionId: readSessionId(), summarize: true, ...extra };
  }

  bridge.snapshotPreSwitchContext(sm);
  let newFile: string | null = null;
  let forkText: string | null = null;
  if (kind === "new_session") {
    const r = sm.newSession(opArgs.parentSession ? { parentSession: opArgs.parentSession } : {});
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "switch_session") {
    sm.setSessionFile(opArgs.sessionPath);
    newFile = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "fork") {
    // Official fork semantics: position==="before" (or default for user messages) branches at parentId and prefills text;
    // position==="at" (or default for non-user entries) branches at the selected entry without prefilling text.
    const entries = typeof sm.getEntries === "function" ? (bridge.safeRead(() => sm.getEntries(), []) || []) : [];
    const selectedEntry = entries.find((e: any) => e && String(e.id) === String(opArgs.entryId))
      || (typeof sm.getEntry === "function" ? bridge.safeRead(() => sm.getEntry(opArgs.entryId), null) : null);
    const isUser = !!(selectedEntry?.type === "message" && selectedEntry?.message?.role === "user");
    const pos = opArgs.position || (isUser ? "before" : "at");
    if (pos === "before") {
      forkText = isUser ? (msgText(selectedEntry.message).trim() || null) : null;
      const r = selectedEntry?.parentId
        ? sm.createBranchedSession(selectedEntry.parentId)
        : sm.newSession(before ? { parentSession: before } : {});
      newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
    } else {
      const r = sm.createBranchedSession(opArgs.entryId);
      newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
    }
  } else if (kind === "clone") {
    // pi RPC clone: duplicate the active branch into a new session via createBranchedSession(leaf).
    const leaf = typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
    if (!leaf) throw new RemoteError("not_found", "Current session is empty; cannot clone");
    const r = sm.createBranchedSession(leaf);
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "navigate_tree") {
    sm.branch(opArgs.targetId); // Same session; move active leaf to target node
  } else {
    throw new RemoteError("unsupported", "Unsupported operation: " + kind);
  }

  bridge.markSessionContextDirty(commandCtx);
  const beforeN = norm(before);
  const afterN = norm(newFile);

  if (kind === "navigate_tree") {
    // Branch switch: same room id and file, completely new contents -> bump epoch so relay resets and re-seeds
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: beforeN, sessionId: readSessionId() };
  }

  // Session switch: align target model first (restore last model for existing session, default for new), then close old room and rebind
  try {
    await applySessionModelAfterOp(bridge, kind, sm);
  } catch (e: any) {
    log("Failed to align model after session switch (ignored):", e?.message);
  }
  if (beforeN && afterN && beforeN !== afterN) {
    bridge.flushPending();
    bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  }
  try {
    bridge.bindSession(bridge.ctx, { preserveContextDirty: true });
  } catch (e: any) {
    log("Failed to rebind after session switch:", e?.message);
  }
  const out: any = { ok: true, cancelled: false, kind, sessionFile: afterN || beforeN, sessionId: readSessionId() };
  if (kind === "fork" && forkText) out.text = forkText;
  return out;
}

/** Navigate tree and summarize the abandoned branch (fallback path when resolveNavigateTree() returns null).
 *  Uses collectEntriesForBranchSummary + generateBranchSummary + SessionManager.branchWithSummary directly.
 *  Known difference: does not fire session_before_tree / session_tree hooks, and keeps the leaf on the selected node. */
export async function bridgeNavigateTreeWithSummary(bridge: any, targetId: string, commandCtx?: any): Promise<any> {
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getLeafId !== "function" || typeof sm.branchWithSummary !== "function" || typeof sm.getEntry !== "function") {
    throw new RemoteError("not_ready", "Navigation with summary is not supported in the current context");
  }
  const target = bridge.safeRead(() => sm.getEntry(targetId), null);
  if (!target) throw new RemoteError("not_found", "Target node for navigation not found: " + targetId);
  const oldLeaf = bridge.safeRead(() => sm.getLeafId(), null);
  if (oldLeaf && String(oldLeaf) === String(targetId)) return { summary: false, noop: true };

  const pkg = await bridge.loadPiPackage();
  const collect = pkg && typeof pkg.collectEntriesForBranchSummary === "function" ? pkg.collectEntriesForBranchSummary : null;
  const generate = pkg && typeof pkg.generateBranchSummary === "function" ? pkg.generateBranchSummary : null;
  if (!collect || !generate) {
    throw new RemoteError("unsupported", "This pi version lacks branch summary APIs (requires collectEntriesForBranchSummary / generateBranchSummary); upgrade pi or use direct navigation instead");
  }
  let entries: any[] = [];
  try {
    const prep = collect(sm, oldLeaf, targetId);
    entries = prep && Array.isArray(prep.entries) ? prep.entries : [];
  } catch (e: any) {
    throw new RemoteError("internal", "Failed to collect branch entries for summary: " + String((e && e.message) || e));
  }
  if (!entries.length) {
    // Nothing to summarize: still jump, returning summary:false.
    bridge.snapshotPreSwitchContext(sm);
    try { sm.branch(targetId); } catch (e: any) {
      throw new RemoteError("internal", "Jump failed: " + String((e && e.message) || e));
    }
    bridge.markSessionContextDirty(commandCtx);
    return { summary: false, noop: false };
  }

  const model = bridge.ctx ? bridge.ctx.model : null;
  if (!model) throw new RemoteError("no_model", "No model selected in pi, so a branch summary cannot be generated; use direct navigation instead");

  // Resolve auth through modelRegistry like pi internals; fall back to provider env vars.
  let auth: any = {};
  try {
    const registry: any = bridge.ctx ? bridge.ctx.modelRegistry : null;
    if (registry && typeof registry.getApiKeyAndHeaders === "function") {
      const resolved = await registry.getApiKeyAndHeaders(model);
      if (resolved && resolved.ok) auth = resolved;
    }
  } catch (e: any) {
    log("Failed to fetch auth for branch summary (continuing with env vars):", e?.message);
  }

  // Relay summarize timeout is 120s; leave 10s margin and abort without writing a summary on timeout.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 110000);
  if (timer.unref) timer.unref();
  let result: any = null;
  try {
    result = await generate(entries, {
      model,
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      signal: ac.signal,
    });
  } catch (e: any) {
    if (ac.signal.aborted) throw new RemoteError("timeout", "Branch summary timed out; did not navigate");
    throw new RemoteError("internal", "Failed to generate branch summary: " + String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
  if (ac.signal.aborted || (result && result.aborted)) throw new RemoteError("timeout", "Branch summary aborted; did not navigate");
  if (result && result.error) throw new RemoteError("internal", "Failed to generate branch summary: " + String(result.error));
  const summary = String((result && result.summary) || "").trim();
  if (!summary) throw new RemoteError("internal", "Branch summary is empty; did not navigate");

  bridge.snapshotPreSwitchContext(sm);
  try {
    sm.branchWithSummary(targetId, summary, {
      readFiles: Array.isArray(result.readFiles) ? result.readFiles : [],
      modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles : [],
    }, false, result.usage);
  } catch (e: any) {
    throw new RemoteError("internal", "Failed to write branch summary: " + String((e && e.message) || e));
  }
  bridge.markSessionContextDirty(commandCtx);
  return {
    summary: true,
    summaryChars: summary.length,
    readFiles: Array.isArray(result.readFiles) ? result.readFiles.length : 0,
    modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles.length : 0,
  };
}

/** Manual /pi-remote command: shares runSessionOp with remote commands for identical behavior */
export async function bridgeRunManualOp(bridge: any, manualArgs: string, cmdCtx: any): Promise<any> {
  const m = String(manualArgs || "").trim();
  if (!m) {
    bridge.notifySafe(cmdCtx, `Usage: /pi-remote [status | online | offline | new | switch <path> | fork [entryId] | goto <entryId>]`, "warning");
    return { ok: false, error: "Missing arguments" };
  }
  const sp = m.split(/\s+/);
  const kind = sp[0];
  const rest = sp.slice(1).join(" ").trim();
  try {
    if (kind === "status") {
      const idn = deviceIdentity(process.env, bridge.platform);
      const attach = attachDiagState(process.env, Date.now());
      const connState = bridge.authed ? "online" : bridge.connected ? "authenticating" : "offline";
      const attachState = attach.active ? "attach window open" : "attach window closed";
      const summary = `Pi-Remote ${connState} · device ${idn.deviceName}${idn.deviceId ? ` (${idn.deviceId.slice(0, 8)})` : ""} · ${attachState} · relay ${relayUrlOf(process.env)}`;
      bridge.notifySafe(cmdCtx, summary, bridge.authed ? "info" : "warning");
      return { ok: true, status: connState, attach, device: idn, relay: relayUrlOf(process.env) };
    }
    if (kind === "online") {
      if (bridge.autoProfile?.autoAttach && !setWindowControl(process.env, "open")) {
        throw new Error("Could not resume this profile. Check your attach window and device settings.");
      }
      bridge.autoStopped = false;
      bridge.autoAttachLastAt = 0;
      bridge.evaluateGate("manual-online");
      bridge.notifySafe(cmdCtx, "Pi-Remote: connecting...", "info");
      return { ok: true };
    }
    if (kind === "offline") {
      const stopped = stopAttachWindow(process.env);
      bridge.autoStopped = !stopped.stopped || process.env.PI_REMOTE_ALWAYS_ONLINE === "1";
      bridge.suspendConnection();
      bridge.notifySafe(
        cmdCtx,
        stopped.stopped ? "Pi-Remote paused. Use /pi-remote online to resume." : "This session is offline. Check the other attach window separately.",
        "info",
      );
      return { ok: true, stopped };
    }
    // Pass ExtensionCommandContext to runSessionOp so /pi-remote goto uses public navigateTree and fires hooks.
    if (kind === "new" || kind === "new_session") return await bridge.runSessionOp("new_session", {}, cmdCtx);
    if (kind === "switch" || kind === "switch_session" || kind === "resume") {
      if (!rest) throw new Error("Usage: /pi-remote switch <sessionPath or session id>");
      return await bridge.runSessionOp("switch_session", { sessionPath: rest }, cmdCtx);
    }
    if (kind === "fork") return await bridge.runSessionOp("fork", { entryId: rest || undefined }, cmdCtx);
    if (kind === "goto" || kind === "navigate_tree") {
      if (!rest) throw new Error("Usage: /pi-remote goto <entryId>");
      return await bridge.runSessionOp("navigate_tree", { targetId: rest }, cmdCtx);
    }
    throw new Error("Usage: /pi-remote [status | online | offline | new | switch <path> | fork [entryId] | goto <entryId>]");
  } catch (e: any) {
    bridge.notifySafe(cmdCtx, String((e && e.message) || e), "error");
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export function bridgeNotifySafe(bridge: any, ctx: any, text: string, level?: string) {
  const ui = (ctx && ctx.ui) || (bridge.ctx && bridge.ctx.ui);
  if (!ui || typeof ui.notify !== "function") return;
  try {
    const r = ui.notify(text, level || "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}

export function bridgeNotifyRemote(bridge: any, text: string) {
  const ui = bridge.ctx && bridge.ctx.ui;
  if (!ui || typeof ui.notify !== "function") return;
  try {
    const short = text.length > 60 ? `${text.slice(0, 60)}…` : text;
    const r = ui.notify(`📱 Remote message: ${short}`, "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}

// ================ [source: extension/src/bridge-transport.ts] ================
function readBridgeMarker(file: string) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16384) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Number.isSafeInteger(data?.pid) && data.pid > 0 ? data : null;
  } catch { return null; }
}

function writeBridgeMarker(file: string, record: any) {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

function bridgeOwnsMarker(bridge: any, pid: number) {
  const owner = readBridgeMarker(bridge.pidFilePath);
  return owner?.pid === pid && (!bridge.pidRecord?.instance || owner.instance === bridge.pidRecord.instance);
}

// Pi can defer creating its transcript until the first message. Only a
// positively identified, untouched session may be recreated by ID. A
// missing file on its own cannot distinguish an empty room from lost data.
function emptyForRestart(bridge: any): boolean {
  try {
    const version = currentPiVersion()?.match(/^(\d+)\.(\d+)\./);
    if (!version || (+version[1] === 0 && +version[2] < 76)) return false;
    const sm = bridge.ctx?.sessionManager;
    const header = sm?.getHeader?.();
    const file = sm?.getSessionFile?.();
    if (!file || !header?.id || header.id !== bridge.roomId || header.parentSession || bridge.sessionName ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,198}[A-Za-z0-9])?$/.test(header.id)) return false;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    return sm.getEntries().every((entry: any) => entry.type === "model_change" || entry.type === "thinking_level_change");
  } catch { return false; }
}

// Only the local, private launch marker carries this path. A viewer
// cannot supply it. Pi chooses a filename before creating an empty file.
function openedSessionFile(bridge: any): string | undefined {
  try {
    const sm = bridge.ctx?.sessionManager;
    const file = sm?.getSessionFile?.();
    if (!bridge.roomId || sm?.getHeader?.()?.id !== bridge.roomId ||
        typeof file !== "string" || !file.endsWith(".jsonl")) return undefined;
    // Pi can leave sessionDir relative. Resolve in this worker, before
    // attach (which has another working directory) reads the marker.
    const resolved = path.resolve(file);
    return Buffer.byteLength(resolved) <= 4096 ? resolved : undefined;
  } catch { return undefined; }
}

/** Remember the actual room when Pi changes sessions or rejoins a new
 * attach window. Only update our own marker, never a successor's. */
export function updateBridgePidRoom(bridge: any, started = false) {
  const record = bridge.pidRecord;
  if (!record?.managed || !bridge.pidFilePath || !bridge.roomId) return;
  if (record.sessionId === bridge.roomId && !(started && record.emptySession)) return;
  if (!bridgeOwnsMarker(bridge, record.pid)) return;
  try {
    const next = { ...record, sessionId: bridge.roomId, sessionFile: openedSessionFile(bridge),
      emptySession: !started && emptyForRestart(bridge) };
    writeBridgeMarker(bridge.pidFilePath, next);
    bridge.pidRecord = next;
  } catch { log("Unable to update the local process record after changing Pi sessions"); }
}

export function registerBridgePidFile(bridge: any, env: any = process.env, opts: { pid?: number; ppid?: number; cwd?: string; pollMs?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const raw = env && typeof env.PI_REMOTE_PID_FILE === "string" ? env.PI_REMOTE_PID_FILE.trim() : "";
  if (!raw) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const selfPpid = Number.isSafeInteger(opts.ppid) && (opts.ppid as number) > 0 ? (opts.ppid as number) : process.ppid;
  const selfCwd = typeof opts.cwd === "string" && opts.cwd ? opts.cwd : process.cwd();
  try {
    fs.mkdirSync(path.dirname(raw), { recursive: true, mode: 0o700 });
    const birth = piProcessIdentity(selfPid)?.birth;
    const record = {
      pid: selfPid, ppid: selfPpid, startedAt: Date.now(), cwd: selfCwd,
      ...(birth ? { birth } : {}),
      ...(bridge.instance ? { instance: bridge.instance } : {}),
      ...(env.PI_REMOTE_DEVICE_ID ? {
        managed: true, deviceId: env.PI_REMOTE_DEVICE_ID, sessionId: bridge.roomId || null,
        sessionFile: openedSessionFile(bridge), emptySession: emptyForRestart(bridge),
      } : {}),
    };
    writeBridgeMarker(raw, record);
    bridge.pidRecord = record;
  } catch (e: any) {
    log("Failed to write PI_REMOTE_PID_FILE (ignored):", e?.message);
    return false;
  }
  bridge.pidFilePath = raw;
  bridge.pidStopping = false;
  if (bridge.pidStopTimer) {
    clearInterval(bridge.pidStopTimer);
    bridge.pidStopTimer = null;
  }
  const pollMs = Number.isFinite(opts.pollMs) && (opts.pollMs as number) > 0 ? (opts.pollMs as number) : 350;
  bridge.pidStopTimer = setInterval(() => {
    checkBridgeStopSignal(bridge, { pid: selfPid, exit: opts.exit, exitDelayMs: opts.exitDelayMs });
  }, pollMs);
  if (bridge.pidStopTimer && typeof bridge.pidStopTimer.unref === "function") bridge.pidStopTimer.unref();
  return true;
}

export function checkBridgeStopSignal(bridge: any, opts: { pid?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const pidFile = bridge && typeof bridge.pidFilePath === "string" ? bridge.pidFilePath : "";
  if (!pidFile || bridge.pidStopping) return false;
  const stopFile = `${pidFile}.stop`;
  if (!fs.existsSync(stopFile)) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const request = readBridgeMarker(stopFile);
  if (!request || request.pid !== selfPid || !bridgeOwnsMarker(bridge, selfPid)) return false;
  if (request.instance != null && request.instance !== bridge.pidRecord?.instance) return false;
  if (request.birth != null && request.birth !== bridge.pidRecord?.birth) return false;
  if (request.sessionId != null && request.sessionId !== bridge.pidRecord?.sessionId) return false;
  bridge.pidStopping = true;
  try { fs.unlinkSync(stopFile); } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
  log("Received local attach stop/restart signal; shutting down safely");
  try { bridge.stop(); } catch {}
  try {
    if (bridge.ctx && typeof bridge.ctx.shutdown === "function") bridge.ctx.shutdown();
  } catch {}
  const exitFn = typeof opts.exit === "function" ? opts.exit : (code: number) => process.exit(code);
  const delayMs = Number.isFinite(opts.exitDelayMs) && (opts.exitDelayMs as number) >= 0 ? (opts.exitDelayMs as number) : 250;
  setTimeout(() => {
    try { exitFn(0); } catch {}
  }, delayMs);
  return true;
}

export function cleanupBridgePidFile(bridge: any, selfPid: number = process.pid) {
  if (bridge.pidStopTimer) {
    clearInterval(bridge.pidStopTimer);
    bridge.pidStopTimer = null;
  }
  const pidFile = bridge && typeof bridge.pidFilePath === "string" ? bridge.pidFilePath : "";
  if (pidFile && bridgeOwnsMarker(bridge, selfPid)) {
    try { fs.unlinkSync(pidFile); } catch {}
  }
  bridge.pidFilePath = null;
  bridge.pidRecord = null;
}

/** Connections are opened only inside session_start (pi docs: never open a socket inside the extension factory —
 *  non-session calls like `pi --list-models` also execute the factory and would register a ghost room). */
export function bridgeStart(bridge: any) {
  if (bridge.started) return;
  bridge.started = true;
  bridge.closing = false;
  registerBridgePidFile(bridge);
  // When superseded by a newer Bridge, the old socket is unused (its ws._room still points at the old room): close it.
  const g: any = globalThis as any;
  const old = g[BRIDGE_KEY];
  if (old && old !== bridge) {
    old.closing = true;
    try { old.abandonDeliveries("Extension reloaded; message delivery was not confirmed"); } catch {}
    old.clearTimers();
    try { old.suspendConnection(); } catch {}
    log("Closed superseded connection");
  }
  g[BRIDGE_KEY] = bridge;
  tapSink.bridge = bridge;
  // Encryption phase 1: load the device key at startup. In key mode a device may have no tokens (pairing no longer issues them),
  // so the connection gate counts a valid device key as credentials; if missing/corrupt, loadDeviceKey returns a warning and falls back to token — log it explicitly, never silently.
  const keyLoad = loadDeviceKey(process.env);
  bridge.deviceKey = keyLoad.key || null;
  if (keyLoad.warning) log(keyLoad.warning);
  if (bridge.deviceKey) {
    log("Device key loaded; key mode ready (deviceId " + bridge.deviceKey.deviceId + ", keyFp " + bridge.deviceKey.keyFp + ")");
    // D-5: a malformed content key in the file is announced once,
    // loudly, at load time -- not discovered per sealed message.
    bridge.noteSealKeyFileFault();
  }
  const relayUrl = relayUrlOf(process.env);
  if (!relayUrl || (!tokenOf(process.env) && !hasDeviceTokenOf(process.env) && !bridge.deviceKey)) {
    log("PI_REMOTE_RELAY is empty, or neither PI_REMOTE_TOKEN nor a device token is configured; extension will not connect");
    return;
  }
  const insecure = insecureRelayWarning(relayUrl);
  if (insecure) log(insecure);
  bridge.armAttachWatch();
  bridge.armLiveness();
  if (isIdleKillManaged(bridge)) {
    if (bridge.idlePollTimer) clearInterval(bridge.idlePollTimer);
    // Periodically reconcile settings.json so device-level settings_set updates apply to idle background sessions without restart.
    bridge.idlePollTimer = setInterval(() => {
      if (bridge.lastReplyAt > 0) bridgeScheduleIdleKill(bridge);
    }, 30_000);
    if (bridge.idlePollTimer && typeof bridge.idlePollTimer.unref === "function") bridge.idlePollTimer.unref();
  }
  bridge.evaluateGate("start");
}

/** Session shutdown: announce room offline, disconnect, and clear all timers (so an old runtime's timers never send onto a new socket). */
export function bridgeStop(bridge: any) {
  try { bridge.uninstallDialogTap(); } catch {}
  try {
    if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
    bridge.flushPending();
    bridge.abandonDeliveries("Local session closed; message was not injected");
    bridge.resetRemoteQueueForSession("Local session closed; pending message was not injected", "session_switched");
    bridge.closeActiveShell("shutdown");
    if (bridge.roomId) bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  } catch {}
  bridge.closing = true;
  bridge.started = false;
  cleanupBridgePidFile(bridge);
  bridge.clearTimers();
  const g: any = globalThis as any;
  if (g[BRIDGE_KEY] === bridge) g[BRIDGE_KEY] = null;
  const ws = bridge.ws;
  bridge.ws = null;
  bridge.detachSocket(ws);
  setTimeout(() => { try { ws && ws.close(); } catch {} }, 150);
}

function stopUsageReads(bridge: any) {
  if (!bridge.usageReads) return;
  for (const read of bridge.usageReads.values()) read.controller.abort();
  bridge.usageReads.clear();
}

export function bridgeClearTimers(bridge: any) {
  stopUsageReads(bridge);
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.clearAuthDeadline();
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  if (bridge.probeTimer) { clearTimeout(bridge.probeTimer); bridge.probeTimer = null; }
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.manifestTimer) { clearTimeout(bridge.manifestTimer); bridge.manifestTimer = null; }
  if (bridge.livenessTimer) { clearInterval(bridge.livenessTimer); bridge.livenessTimer = null; }
  if (bridge.pidStopTimer) { clearInterval(bridge.pidStopTimer); bridge.pidStopTimer = null; }
  if (bridge.idlePollTimer) { clearInterval(bridge.idlePollTimer); bridge.idlePollTimer = null; }
  bridgeCancelIdleKill(bridge);
  bridge.pendingManifest = null;
  bridge.releaseAttachWatch();
  for (const p of bridge.pendingDeliveries) clearTimeout(p.timer);
  bridge.pendingDeliveries = [];
}

export function bridgeGateOpen(bridge: any) {
  return attachWindowOpen(attachStatePath(), process.env, Date.now());
}

/** If the window is open and disconnected -> connect immediately (reset backoff). If closed or expired -> disconnect and stop reconnecting. */
export function bridgeEvaluateGate(bridge: any, reason: string) {
  if (bridge.closing) return;
  if (bridge.autoStopped) {
    bridge.clearExactExpiry();
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("Manually set offline; disconnecting relay (", reason, ")");
      bridge.suspendConnection();
    }
    return;
  }
  if (!String(process.env.PI_REMOTE_DEVICE_ID || "").trim() && bridge.autoProfile && bridge.autoProfile.envFile) {
    refreshDeviceIdFromEnvFile(process.env, bridge.autoProfile.envFile);
  }
  const open = bridge.gateOpen();
  // Evaluate window reason separately: tests may stub gateOpen(); logs only explain the real close reason
  const verdict = readAttachWindow(attachStatePath(), process.env, Date.now());
  if (!open) {
    bridge.clearExactExpiry();
    const key = String((verdict && verdict.reason) || "closed");
    if (key !== bridge._gateHintKey) {
      bridge._gateHintKey = key;
      const hint = attachGateHint(verdict, process.env, attachStatePath());
      if (hint) log(hint);
    }
    if (!bridge.authFailed && bridge.autoProfile && bridge.autoProfile.autoAttach) {
      const intent = readWindowControl(attachStatePath(), process.env);
      if (intent?.mode === "open" && bridge.lastResumeId !== intent.id) {
        bridge.autoAttachLastAt = 0;
        bridge.lastResumeId = intent.id;
      }
      const now = Date.now();
      if (now - (bridge.autoAttachLastAt || 0) >= AUTO_ATTACH_COOLDOWN_MS) {
        bridge.autoAttachLastAt = now;
        let cwd: string | null = bridge.cwd || null;
        if (!cwd) {
          try { cwd = process.cwd(); } catch { cwd = null; }
        }
        maybeSpawnAutoAttach({ profile: bridge.autoProfile, env: process.env, cwd, now });
      }
    }
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("Connection window closed; disconnecting relay (", reason, ")");
      bridge.suspendConnection();
    }
    return;
  }
  bridge._gateHintKey = "";
  if (verdict.ok) bridge.armExactExpiry(verdict.state);
  else bridge.clearExactExpiry();
  if (bridge.connected || bridge.ws) return;
  if (bridge.authFailed) return; // Auth failed: do not reconnect even while window is open (previously retried every 5s)
  // An active reconnect timer means we are already backing off. Do not let 5s window polling reset it,
  // or a peer that disconnects before onopen would be hammered every 1s (defeating backoff).
  if (bridge.reconnectTimer) return;
  bridge.backoff = RECONNECT_MIN;
  log("Connection window open; connecting relay (", reason, ")");
  bridge.connect();
}

/** Re-evaluate at expiresAt without waiting for the 5s poll (fs.watch will not fire if file contents don't change). */
export function bridgeArmExactExpiry(bridge: any, state: any) {
  bridge.clearExactExpiry();
  const hasExp = state && state.expiresAt != null && state.expiresAt !== "";
  const exp = hasExp ? Number(state.expiresAt) : NaN;
  if (!Number.isFinite(exp) || exp <= 0) return;
  const wait = exp - Date.now();
  const delay = Math.min(Math.max(wait, 1), 0x7fffffff);
  bridge.exactExpiry = setTimeout(() => {
    bridge.exactExpiry = null;
    bridge.evaluateGate("expiresAt");
  }, delay);
  if (bridge.exactExpiry.unref) bridge.exactExpiry.unref();
}

export function bridgeClearExactExpiry(bridge: any) {
  if (!bridge.exactExpiry) return;
  clearTimeout(bridge.exactExpiry);
  bridge.exactExpiry = null;
}

/** Detach all callbacks from an old socket so in-flight frames can never reach handle() after close/supersede. */
export function bridgeDetachSocket(bridge: any, ws: any) {
  if (!ws) return;
  try {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  } catch {}
}

export function bridgeSuspendConnection(bridge: any) {
  bridge.clearExactExpiry();
  bridge.clearAuthDeadline();
  if (bridge.manifestTimer) { clearTimeout(bridge.manifestTimer); bridge.manifestTimer = null; }
  bridge.pendingManifest = null;
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  const ws = bridge.ws;
  // Suspending skips the socket's close callback. Reset the same state
  // here, otherwise the next auth skips room registration and replay.
  bridge.socketGone();
  // Detach callbacks before closing: close should not trigger reconnect, and in-flight messages/commands should not run
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
}

export function bridgeArmAttachWatch(bridge: any) {
  if (String(process.env.PI_REMOTE_ALWAYS_ONLINE || "") === "1") return;
  if (bridge.attachWatcher || bridge.watchRetry || bridge.expiryTimer) return;
  const file = attachStatePath();
  const dir = path.dirname(file);
  const base = path.basename(file);
  const arm = () => {
    if (bridge.closing) return;
    bridge.watchRetry = null;
    try {
      if (!fs.existsSync(dir)) {
        bridge.watchRetry = setTimeout(arm, 1000);
        if (bridge.watchRetry.unref) bridge.watchRetry.unref();
        return;
      }
      bridge.attachWatcher = fs.watch(dir, (_event: any, filename: any) => {
        // Atomic writes create remote-attach.json.<pid>.tmp before renaming; log files share this directory, so ignore unrelated appends.
        if (filename && !String(filename).startsWith(base)) return;
        bridge.evaluateGate("watch");
      });
      if (bridge.attachWatcher && typeof bridge.attachWatcher.unref === "function") bridge.attachWatcher.unref();
      if (bridge.attachWatcher && typeof bridge.attachWatcher.on === "function") {
        bridge.attachWatcher.on("error", () => {
          try { bridge.attachWatcher.close(); } catch {}
          bridge.attachWatcher = null;
          if (bridge.closing) return;
          bridge.watchRetry = setTimeout(arm, 1000);
          if (bridge.watchRetry.unref) bridge.watchRetry.unref();
        });
      }
    } catch {
      bridge.watchRetry = setTimeout(arm, 1000);
      if (bridge.watchRetry && bridge.watchRetry.unref) bridge.watchRetry.unref();
    }
  };
  arm();
  bridge.expiryTimer = setInterval(() => bridge.evaluateGate("expiry"), 5000);
  if (bridge.expiryTimer.unref) bridge.expiryTimer.unref();
}

export function bridgeReleaseAttachWatch(bridge: any) {
  if (bridge.watchRetry) { clearTimeout(bridge.watchRetry); bridge.watchRetry = null; }
  bridge.clearExactExpiry();
  if (bridge.expiryTimer) { clearInterval(bridge.expiryTimer); bridge.expiryTimer = null; }
  if (bridge.attachWatcher) {
    try { bridge.attachWatcher.close(); } catch {}
    bridge.attachWatcher = null;
  }
}

export function bridgeConnect(bridge: any) {
  // Once auth fails, stop reconnecting on every path (onclose, 5s window poll evaluateGate, scheduleReconnect):
  // tokens are only read when pi starts, so reconnecting without restarting pi would only fail again.
  if (bridge.closing || bridge.authFailed || !bridge.gateOpen()) return;
  try {
    const relayUrl = relayUrlOf(process.env);
    const state = readAttachWindow(attachStatePath(), process.env, Date.now()).state;
    let expected: Buffer | null = null;
    let destination = relayUrl;
    if (state?.verifyLocal) {
      const target = new URL(relayUrl);
      const nonce = crypto.randomBytes(20).toString("hex");
      target.searchParams.set("pi_check", nonce);
      destination = target.href;
      expected = crypto.createHmac("sha256", tokenOf(process.env))
        .update("pi-remote/ws/v1/local/" + nonce).digest();
    }
    const ws = new WebSocket(destination);
    bridge.ws = ws;

    const authenticate = () => {
      if (bridge.ws !== ws) return;
      if (!bridge.gateOpen()) {
        log("Window closed before connection finished; aborting");
        bridge.suspendConnection();
        return;
      }
      bridge.connected = true;
      // Backoff is reset only after auth_result.ok: if the peer accepts the handshake and immediately disconnects without auth,
      // resetting here would keep backoff stuck at 1s forever.
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      bridge.confirmedRoom = null;
      log("Connected to relay:", relayUrl);
      // Key mode: generate a fresh clientNonce per connection and send it in the auth frame (section 3.3), signing the challenge against it;
      // without a key, keyAuth is null and the auth frame is byte-identical to legacy.
      bridge.pendingClientNonce = null;
      let keyAuth: any = null;
      if (bridge.deviceKey) {
        bridge.pendingClientNonce = crypto.randomBytes(CLIENT_NONCE_BYTES).toString("base64");
        keyAuth = { deviceId: bridge.deviceKey.deviceId, keyFp: bridge.deviceKey.keyFp, clientNonce: bridge.pendingClientNonce };
      }
      bridge.send(authFrame(process.env, bridge.platform, keyAuth));
      bridge.armAuthDeadline(ws);
      // Nothing but the auth frame may leave on this socket before
      // auth_result ok (the catch-up lives in onAuthSuccess): with key
      // auth, the challenge round trip completes a full RTT later, so
      // anything sent here reaches the relay while this connection is
      // still unauthenticated.
      bridge.relayV3 = false;
      bridge.relayCaps = null;
      bridge.relayAuth = null;
    };

    ws.onopen = () => {
      if (bridge.ws !== ws) return;
      if (expected) bridge.armAuthDeadline(ws);
      else authenticate();
    };

    ws.onmessage = (ev: any) => {
      // Ownership guard: after suspendConnection / window close / supersede, ignore any in-flight frames from this socket.
      // Dropping bookkeeping isn't enough — handle() injects messages and runs commands, violating immediate disconnect on window close.
      if (bridge.ws !== ws) return;
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (expected) {
        if (msg?.type !== "local_ready" || typeof msg.proof !== "string" || !/^[a-f0-9]{64}$/.test(msg.proof) ||
            !crypto.timingSafeEqual(expected, Buffer.from(msg.proof, "hex"))) {
          log("Unrecognized local relay. Retrying without sending credentials.");
          try { ws.close(); } catch {}
          return;
        }
        expected = null;
        authenticate();
        return;
      }
      // Top-level safety net (same invariant as forward()): an exception in one frame drops only that frame and logs it,
      // never bubbling into ws dispatch and taking down the host event loop. Log only frame type/command, never payload.
      try {
        const r: any = bridge.handle(msg);
        if (r && typeof r.catch === "function") {
          r.catch((e: any) => log("Async frame handling error:", msg.type, e?.message || String(e)));
        }
      } catch (e: any) {
        log("Frame handling error (frame dropped):", msg.type, typeof msg.command === "string" ? msg.command : "", e?.message || String(e));
      }
    };

    ws.onclose = () => {
      if (bridge.ws !== ws) return; // Superseded by a newer connection (reconnect race): old socket close must not mark new connection down
      bridge.socketGone();
      if (bridge.closing) return;
      if (bridge.authFailed) {
        log("Authentication failed; not reconnecting (fix PI_REMOTE_TOKEN in .env and restart pi)");
        return;
      }
      if (!bridge.gateOpen()) {
        log("Window is closed; not reconnecting");
        return;
      }
      log("Relay connection closed; scheduling reconnect");
      bridge.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
  } catch (e: any) {
    log("Connection failed:", e?.message);
    bridge.scheduleReconnect();
  }
}

/** Auth deadline: armed right after sending the auth frame in onopen; closes this socket if auth_result does not arrive within AUTH_RESULT_TIMEOUT_MS,
 *  letting onclose -> scheduleReconnect take over. Scoped by socket identity so superseded or already-authed connections are untouched. */
export function bridgeArmAuthDeadline(bridge: any, ws: any) {
  bridge.clearAuthDeadline();
  bridge.authTimer = setTimeout(() => {
    bridge.authTimer = null;
    if (bridge.ws !== ws || bridge.authed || bridge.closing) return;
    log("No auth result within", Math.round(AUTH_RESULT_TIMEOUT_MS / 1000), "seconds after connecting (auth_timeout); closing to reconnect");
    try { ws.close(); } catch {}
  }, AUTH_RESULT_TIMEOUT_MS);
  if (bridge.authTimer.unref) bridge.authTimer.unref();
}

export function bridgeClearAuthDeadline(bridge: any) {
  if (bridge.authTimer) { clearTimeout(bridge.authTimer); bridge.authTimer = null; }
}

/** Current connection is gone (closed or dropped as half-open): clear per-connection state. */
export function bridgeSocketGone(bridge: any) {
  stopUsageReads(bridge);
  bridge.connected = false;
  bridge.authed = false;
  bridge.ws = null;
  bridge.clearAuthDeadline();
  bridge.confirmedRoom = null;
  bridge.probeSentAt = 0;
  // Reset key-mode per-connection state: clientNonce is single-use and ACK request flag is per connection
  bridge.pendingClientNonce = null;
  bridge.ackRequestSent = false;
  // Gate A: a key_stale room may ask for the current content key once
  // per connection; a fresh connection re-arms that request.
  bridge.staleKeyRequestsSent.clear();
  bridge.authReplayDone = false;
  // Grant-answer dedupe is scoped to the connection session too.
  bridge.ackGrantsAnswered.clear();
  // The relay drops this end's ackFp report together with the connection,
  // so forget what was reported: the next connection must report again.
  bridge.ackReportedFp = null;
  // Phase 3: a crypto_required rejection is per-connection (the next
  // connection re-negotiates caps/meta), and a pending migration
  // verification trailer must be re-offered after reconnect.
  bridge.encWriteRejected = false;
  bridge.encRejectLogged = false;
  bridge.migrationTrailerSent = false;
  // Dialog takeover gate resets with the connection (relay re-sends on reconnect); release held dialogs back to local —
  // the answer channel is gone, so holding them would only stall the caller until timeout (fail-open invariant).
  bridge.dialogGateHasViewers = false;
  try { bridge.releaseAllHeldDialogs("local"); } catch {}
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  bridge.pendingDelta = null;
  bridge.pendingTools.clear();
  // Drop the image-address wait window for this connection; reconnect snapshot/alignment will reconcile without leaking old queues onto a new socket.
  bridge.dropPendingImageAddress();
}

export function bridgeArmLiveness(bridge: any) {
  if (bridge.livenessTimer) return;
  bridge.lastTick = Date.now();
  bridge.livenessTimer = setInterval(() => bridge.checkLiveness(), LIVENESS_TICK_MS);
  if (bridge.livenessTimer.unref) bridge.livenessTimer.unref();
}

/** Runs every LIVENESS_TICK_MS; returns the verdict for tests. */
export function bridgeCheckLiveness(bridge: any, now: number = Date.now()): string {
  const prev = bridge.lastTick || now;
  bridge.lastTick = now;
  if (bridge.closing || !bridge.ws || !bridge.connected) return "idle";
  if (now - prev > LIVENESS_TICK_MS + WAKE_GAP_MS) {
    bridge.reviveConnection(`timer fired ${Math.round((now - prev) / 1000)}s late; likely woke from sleep`);
    return "wake";
  }
  // A backward clock step must not leave a dead socket in "probing"
  // until the old wall clock catches up. Keep at most one fresh window.
  if (bridge.lastInbound > now) bridge.lastInbound = now;
  if (bridge.probeSentAt > now) bridge.probeSentAt = now;
  if (bridge.probeSentAt) {
    if (now - bridge.probeSentAt < PROBE_DEAD_MS) return "probing";
    bridge.reviveConnection(`no probe response after ${Math.round((now - bridge.probeSentAt) / 1000)}s`);
    return "dead";
  }
  // Probe only when idle and relay has confirmed ownership of this room: sync is ignored for unowned rooms, and tail appends during busy turns race live events.
  if (!bridge.authed || !bridge.relayV3 || bridge.busy || !bridge.roomId || bridge.confirmedRoom !== bridge.roomId) return "ok";
  if (now - bridge.lastInbound < IDLE_PROBE_MS) return "ok";
  bridge.flushPending();
  if (!bridge.send({ type: "sync", room: bridge.roomId }, { essential: true })) return "ok";
  bridge.probeSentAt = now;
  return "probe";
}

/** Drop a suspected half-open connection and open a new one immediately. Detach callbacks first because a half-open close handshake may never return. */
export function bridgeReviveConnection(bridge: any, why: string) {
  const ws = bridge.ws;
  if (!ws) return;
  log("Relay connection appears dead (", why, "); dropping and reconnecting immediately");
  bridge.socketGone();
  bridge.detachSocket(ws);
  try { ws.close(); } catch {}
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.backoff = RECONNECT_MIN;
  bridge.connect();
}

export function bridgeScheduleReconnect(bridge: any) {
  if (bridge.reconnectTimer || bridge.closing || bridge.authFailed) return;
  if (!bridge.gateOpen()) return;
  const wait = bridge.backoff;
  bridge.backoff = Math.min(bridge.backoff * 2, RECONNECT_MAX);
  bridge.reconnectTimer = setTimeout(() => {
    bridge.reconnectTimer = null;
    bridge.connect();
  }, wait);
}

export function bridgeSend(bridge: any, obj: any, opts?: { essential?: boolean }): boolean {
  if (!bridge.ws || !bridge.connected) return false;
  let payload: string;
  try {
    payload = JSON.stringify(obj);
  } catch (e: any) {
    // Circular references / overly deep structures: record it, otherwise the remote side only sees a command timeout
    log("Failed to serialize outgoing frame:", obj && obj.type, e?.message);
    if (obj && obj.type === "command_result") return bridge.send({ type: "command_result", room: obj.room, id: obj.id, ok: false, code: "internal", error: "Result cannot be serialized: " + (e?.message || e) }, opts);
    return false;
  }
  // Frames exceeding relay's local channel max cause relay to disconnect (1009) -> reconnect -> resend -> disconnect loop.
  // chars * 3 >= bytes: avoids measuring byteLength for most frames.
  if (payload.length * 3 > FRAME_MAX_BYTES && Buffer.byteLength(payload, "utf8") > FRAME_MAX_BYTES) {
    const smaller = oversizeFallback(obj, Buffer.byteLength(payload, "utf8"));
    log("Frame exceeded max frame size; degraded:", obj && obj.type, (obj && obj.event && obj.event.type) || "", Math.round(payload.length / 1048576) + "MB");
    if (!smaller) return false;
    try {
      payload = JSON.stringify(smaller);
    } catch {
      return false;
    }
  }
  return bridge.sendRaw(payload, opts, obj && obj.type);
}

/** Essential frame pushed send buffer past hard cap: disconnect and reconnect (keep backoff; auth success resets it to 1s).
 *  Continuing to send would grow bufferedAmount without bound and exhaust TUI process memory. */
export function bridgeReconnectForBacklog(bridge: any, what: string, buffered: number, bytes: number) {
  if (!bridge._backlogHardLogged || Date.now() - bridge._backlogHardLogged > 5000) {
    bridge._backlogHardLogged = Date.now();
    log("Send backlog exceeded hard cap; disconnecting to reconnect:", what || "raw", "buffered=", Math.round(buffered / 1048576) + "MB", "frame=", Math.round(bytes / 1048576) + "MB");
  }
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
  if (!bridge.closing && !bridge.authFailed && bridge.gateOpen()) bridge.scheduleReconnect();
}

/** Send a pre-serialized JSON string (used for snapshots and large frames to avoid stringify -> parse -> stringify CPU overhead). */
export function bridgeSendRaw(bridge: any, payload: string, opts?: { essential?: boolean }, what?: string): boolean {
  if (!bridge.ws || !bridge.connected) return false;
  const essential = !!(opts && opts.essential);
  const buffered = Number(bridge.ws.bufferedAmount) || 0;
  // Backpressure: unchecked bufferedAmount on slow networks would grow TUI memory indefinitely
  if (!essential && buffered > (bridge.constructor as any).SEND_BACKLOG_BYTES) {
    if (!bridge._backlogLogged || Date.now() - bridge._backlogLogged > 5000) {
      bridge._backlogLogged = Date.now();
      log("Send backpressure: dropping droppable frame", what || "", "buffered=", buffered);
    }
    return false;
  }
  if (essential && buffered > 0) {
    const bytes = Buffer.byteLength(payload, "utf8");
    if (buffered > (bridge.constructor as any).SEND_BACKLOG_MAX_BYTES || buffered + bytes > (bridge.constructor as any).SEND_BACKLOG_MAX_BYTES) {
      bridge.reconnectForBacklog(what, buffered, bytes);
      return false;
    }
  }
  try {
    bridge.ws.send(payload);
    return true;
  } catch (e: any) {
    log("Send failed:", what || "raw", e?.message);
    return false;
  }
}

export function bridgeArmCoalesce(bridge: any, ms: number) {
  if (bridge.coalesceTimer) return;
  bridge.coalesceTimer = setTimeout(() => {
    bridge.coalesceTimer = null;
    bridge.flushPending();
  }, ms);
}

/** Flush queued coalesced frames in arrival order. Call before sending any non-coalesced event so remote order matches local order. */
export function bridgeFlushPending(bridge: any) {
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.pendingDelta) {
    const d = bridge.pendingDelta;
    bridge.pendingDelta = null;
    bridge.sendEvent(d, false);
  }
  if (bridge.pendingTools.size) {
    const list = [...bridge.pendingTools.values()];
    bridge.pendingTools.clear();
    for (const ev of list) bridge.sendEvent(ev, false);
  }
}

export function bridgeSendEvent(bridge: any, ev: any, essential: boolean) {
  if (!bridge.roomId) return;
  // A snapshot can recover messages but cannot reconstruct the client id of
  // a delivery that finished while the transport was down. Keep only its verdict.
  const receipt = rememberMessageReceipt(bridge, ev);
  // No traffic before auth_result, including recovery metadata.
  if (!bridge.authed) return;
  // A rejected migration leaves a plaintext generation. Do not mix live
  // envelopes into it before the replacement is committed. The local mirror
  // supplies any intervening messages on the next alignment.
  if (bridge.migrationPending?.roomId === bridge.roomId && BODY_EVENT_TYPES.has(ev?.type)) {
    bridge.migrationPending.needsSync = true;
    return;
  }
  // Phase 4 gate A: a key_stale room's history is sealed under an ACK
  // this device cannot open, so there is no key to seal with -- and a
  // plaintext fallback must never enter an enc room's history. Likewise,
  // a room already known to be relay-encrypted whose key is not yet ready
  // must never leak plaintext body events. Non-body frames keep flowing.
  const enc = bridge.encEntry(bridge.roomId);
  if (
    ev &&
    typeof ev.type === "string" &&
    (bridge.keyStaleRooms.has(bridge.roomId) || (bridge.relayEncRooms.has(bridge.roomId) && !enc)) &&
    BODY_EVENT_TYPES.has(ev.type)
  ) {
    return;
  }
  // Phase 3 (tier b): for an enc room, body-carrying events are sealed
  // here -- the single choke point every live event passes through
  // (direct sends, coalesced deltas and queued tool updates alike). If
  // the relay has rejected enc writes on this connection
  // (crypto_required), body events stop loudly instead of ever falling
  // back to plaintext; non-body frames (dialog, status) keep flowing.
  if (ev && typeof ev.type === "string" && enc) {
    if (bridge.encWriteRejected && BODY_EVENT_TYPES.has(ev.type)) {
      if (!bridge.encRejectLogged) {
        bridge.encRejectLogged = true;
        log("Error: relay rejected encrypted write for this room with crypto_required; stopping body sends (will not fall back to plaintext). Fix the relay-side issue first.");
      }
      return;
    }
    ev = bridge.encryptEventForRoom(ev);
    if (!ev) return;
  }
  const sent = bridge.send({ type: "event", room: bridge.roomId, event: ev }, { essential });
  if (receipt && sent && !bridge.relayCaps?.has("msg.receipts")) bridge.pendingMessageReceipts.delete(receipt);
}

/** Record streaming draft truncation: cumulative count is for diagnostics only; log at most once every 5s. */
export function bridgeNoteStreamTruncated(bridge: any, type: string, dropped: number) {
  if (dropped <= 0) return;
  bridge.streamTruncatedChars += dropped;
  const now = Date.now();
  if (!bridge._streamTruncatedLoggedAt || now - bridge._streamTruncatedLoggedAt > 5000) {
    bridge._streamTruncatedLoggedAt = now;
    log("Streaming draft exceeded limit and was truncated:", type, "dropped", dropped, "chars, total", bridge.streamTruncatedChars);
  }
}

/** Cap text/thinking deltas on ingress so a single oversized delta never enters pendingDelta. */
export function bridgeCapDeltaEvent(bridge: any, ev: any) {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || (a.type !== "text_delta" && a.type !== "thinking_delta") || typeof a.delta !== "string") return ev;
  if (a.delta.length <= STREAM_DELTA_MAX_CHARS) return ev;
  bridge.noteStreamTruncated(a.type, a.delta.length - STREAM_DELTA_MAX_CHARS);
  return { ...ev, assistantMessageEvent: { ...a, delta: a.delta.slice(0, STREAM_DELTA_MAX_CHARS) } };
}

/** Append only up to remaining budget while coalescing; excess is counted and dropped (message_end carries authoritative full text). */
export function bridgeAppendDelta(bridge: any, pending: any, a: any) {
  const cur = pending.assistantMessageEvent.delta;
  if (cur.length >= STREAM_DELTA_MAX_CHARS) {
    bridge.noteStreamTruncated(a.type, a.delta.length);
    return;
  }
  const room = STREAM_DELTA_MAX_CHARS - cur.length;
  if (a.delta.length <= room) {
    pending.assistantMessageEvent.delta = cur + a.delta;
    return;
  }
  pending.assistantMessageEvent.delta = cur + a.delta.slice(0, room);
  bridge.noteStreamTruncated(a.type, a.delta.length - room);
}

/** Entry point for projected events: queue while a message_end is waiting for its image address to preserve order. */
export function bridgeEmitEvent(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  if (bridge.pendingImageAddress && bridge.pendingImageAddress.roomId !== String(bridge.roomId)) {
    bridge.dropPendingImageAddress();
  }
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.queue.push(ev);
    return;
  }
  bridge.emitEventNow(ev);
}

/** Actually enter the coalesce/send pipeline; a paused message_end also emits through here once addressed. */
export function bridgeEmitEventNow(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  ev = bridge.capDeltaEvent(ev);
  ev = bridge.sealInteractionEvent(ev);
  if (mergeableDelta(ev)) {
    const p = bridge.pendingDelta;
    const a = ev.assistantMessageEvent;
    if (p && p.assistantMessageEvent.type === a.type && p.assistantMessageEvent.contentIndex === a.contentIndex) {
      bridge.appendDelta(p, a);
      if (ev.usage !== undefined) p.usage = ev.usage;
      return;
    }
    if (bridge.pendingTools.size || p) bridge.flushPending();
    bridge.pendingDelta = { ...ev, assistantMessageEvent: { ...a } };
    bridge.armCoalesce(DELTA_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_update" && ev.toolCallId) {
    if (bridge.pendingDelta) bridge.flushPending();
    // partialResult is cumulative: only the latest frame per tool call is needed
    bridge.pendingTools.delete(String(ev.toolCallId));
    bridge.pendingTools.set(String(ev.toolCallId), ev);
    bridge.armCoalesce(TOOL_UPDATE_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_end" && ev.toolCallId) bridge.pendingTools.delete(String(ev.toolCallId));
  bridge.flushPending();
  bridge.sendEvent(ev, !DROPPABLE_FORWARD.has(ev.type));
}

/** Find the persisted session entry for this message in the current branch. Matches by object identity only
 *  (pi's SessionManager.appendMessage(event.message) stores the exact same object), never by content similarity. */
export function bridgePersistedMessageEntry(bridge: any, message: any): { entryId: string; raw: any[] } | null {
  if (!message) return null;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return null; }
  if (!sm) return null;
  const match = (e: any) => {
    if (!e || typeof e !== "object" || typeof e.id !== "string" || !e.id) return null;
    const same = e.type === "message"
      ? e.message === message
      : e.type === "custom_message" && message.role === "custom" && e.content === message.content;
    if (!same) return null;
    const raw = entryAddressableBlocks(e);
    return raw && rawHasAddressableImage({ content: raw }) ? { entryId: e.id, raw } : null;
  };
  let entries: any = null;
  try {
    if (typeof sm.getBranch === "function") entries = sm.getBranch();
    else if (typeof sm.getEntries === "function") entries = sm.getEntries();
  } catch {
    entries = null;
  }
  if (Array.isArray(entries)) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const hit = match(entries[i]);
      if (hit) return hit;
    }
  }
  // Some runtimes/tests only expose leaf: read back leaf by object identity only, never by similar content.
  try {
    if (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function") {
      const leafId = sm.getLeafId();
      if (leafId) {
        const hit = match(sm.getEntry(leafId));
        if (hit) return hit;
      }
    }
  } catch {}
  return null;
}

/** Pause message_end (only if its projection has an omitted image): attach address right away if already persisted,
 *  otherwise retry on microtask/next tick up to a few dozen times; if still not found, emit unchanged without guessing. */
export function bridgeBeginImageAddressWait(bridge: any, event: any, frame: any): boolean {
  if (!event || event.type !== "message_end" || !frame || frame.type !== "message_end") return false;
  if (!rawHasAddressableImage(event.message) || !projectedHasOmittedImage(frame.message)) return false;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return false; }
  const canLookup = sm && (typeof sm.getBranch === "function" || typeof sm.getEntries === "function" ||
    (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function"));
  if (!canLookup) return false;
  // If a previous entry is still waiting (extreme synchronous burst), flush it unaddressed to avoid overwriting or reordering.
  if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
  if (bridge.pendingDelta || bridge.pendingTools.size) bridge.flushPending();
  // Some runtimes append to the branch before emitting the extension event: attach synchronously to avoid waiting.
  const syncHit = bridge.persistedMessageEntry(event.message);
  if (syncHit) {
    bridge.emitEvent(addressProjectedFrame(frame, syncHit.raw, syncHit.entryId));
    return true;
  }
  bridge.pendingImageAddress = {
    roomId: String(bridge.roomId || ""),
    frame,
    message: event.message,
    queue: [],
    attempts: 0,
    afterUsage: false,
  };
  bridge.scheduleImageAddressResolve();
  return true;
}

export function bridgeScheduleImageAddressResolve(bridge: any) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  // A later message may have superseded this lookup before the callback
  // runs. Its retries and its session belong exclusively to that message.
  const run = () => {
    if (bridge.pendingImageAddress === p) bridge.resolveImageAddress();
  };
  if (p.attempts < 12) queueMicrotask(run);
  else if (p.attempts < 40) {
    if (typeof setImmediate === "function") setImmediate(run);
    else setTimeout(run, 0);
  } else {
    bridge.finishImageAddress(null);
  }
}

export function bridgeResolveImageAddress(bridge: any) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  if (bridge.closing || !bridge.roomId || String(bridge.roomId) !== p.roomId) {
    bridge.finishImageAddress(null);
    return;
  }
  p.attempts += 1;
  const hit = bridge.persistedMessageEntry(p.message);
  if (hit) {
    bridge.finishImageAddress(hit);
    return;
  }
  bridge.scheduleImageAddressResolve();
}

/** entry_appended carries the real entry id: if it matches the pending message, attach its address and release immediately. */
export function bridgeTryResolveImageAddress(bridge: any, entry: any): boolean {
  const p = bridge.pendingImageAddress;
  if (!p || !entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) return false;
  const same = entry.type === "message"
    ? entry.message === p.message
    : entry.type === "custom_message" && p.message.role === "custom" && entry.content === p.message.content;
  if (!same) return false;
  const raw = entryAddressableBlocks(entry);
  if (!raw || !rawHasAddressableImage({ content: raw })) return false;
  bridge.finishImageAddress({ entryId: entry.id, raw });
  return true;
}

/** Release the paused message_end: attach entryId/blockIndex (original array index) if found, then emit queued events in original order.
 *  If no address was resolved, emit the frame unchanged without fabricating location fields. */
export function bridgeFinishImageAddress(bridge: any, hit: { entryId: string; raw: any[] } | null) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  bridge.pendingImageAddress = null;
  // Never address an old message (or its queued followers) to a new room.
  if (!bridge.roomId || String(bridge.roomId) !== p.roomId) return;
  const frame = hit ? addressProjectedFrame(p.frame, hit.raw, hit.entryId) : p.frame;
  bridge.emitEventNow(frame);
  if (p.afterUsage) bridge.pushUsage();
  for (const ev of p.queue) bridge.emitEventNow(ev);
  p.queue.length = 0;
}

export function bridgeDropPendingImageAddress(bridge: any) {
  bridge.pendingImageAddress = null;
}

/** Most recent task list in the current branch (todo tool result / plan-mode entry), or null if none. */
export function bridgeBranchTaskList(bridge: any): any | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") return null;
    return taskListFromBranch(sm.getBranch() || []);
  } catch {
    // sessionManager getter throws when runtime is stale (same as bindSession)
    return null;
  }
}

/** Re-emit task list after sync/snapshot: emit only when the branch has state (never fabricate an empty list).
 *  Carries no seq/rev; relay caches it per room and replays it to late-joining viewers. */
export function bridgePushTaskList(bridge: any) {
  const state = bridge.branchTaskList();
  if (!state) return;
  if ((bridge.turnStopped || !bridge.busy) && state.tasks.some((item: TaskItem) => item.status === "in_progress")) {
    // Replaying a saved plan into a stopped or idle session must not
    // restart a running indicator. Do not mutate the Pi session entries.
    state.tasks = state.tasks.map((item: TaskItem) => item.status === "in_progress" ? { ...item, status: "pending" } : item);
  }
  bridge.emitEvent(state);
}

/** After a todo tool finishes: emit immediately from result.details (toolResult may not be on the branch yet).
 *  Ignore nested calls (parentToolCallId) and non-todo tools. */
export function bridgePushTaskListFromTool(bridge: any, event: any) {
  if (!event || event.parentToolCallId) return;
  if (!isTodoToolName(event.toolName)) return;
  const result = event.result;
  const tasks = taskListFromDetails(result && typeof result === "object" ? result.details : undefined);
  if (!tasks) return;
  bridge.emitTaskList(tasks, "todo", Date.now());
}

/** Immediate push for plan-mode appendEntry (state updates inside a session don't always accompany a tool execution). */
export function bridgePushTaskListFromEntry(bridge: any, entry: any) {
  const key = typeof entry?.id === "string" && entry.id ? `${bridge.roomId}:${entry.id}` : null;
  if (key && bridge.lastPlanEntry === key) return;
  const plan = taskListFromPlanEntry(entry);
  if (!plan) return;
  bridge.lastPlanEntry = key;
  bridge.emitTaskList(plan.tasks, "plan", plan.at || Date.now());
}

export function bridgeEmitTaskList(bridge: any, tasks: TaskItem[], source: TaskSource, at?: number) {
  if (!bridge.roomId) return;
  const state: any = { type: "task_list_state", tasks, source };
  if (typeof at === "number" && Number.isFinite(at)) state.at = at;
  bridge.emitEvent(state);
}

// ================ [source: extension/src/bridge.ts] ================
export class Bridge {

  /** Path rules and reported platform identifier follow this; tests may override */
  platform: string = process.platform;

  ws: any = null;

  connected = false;

  authed = false;

  backoff = RECONNECT_MIN;

  reconnectTimer: any = null;

  /** Auth deadline timer for this connection (armed on connect, cleared on auth_result / socket teardown) */
  authTimer: any = null;

  closing = false;

  livenessTimer: any = null;

  lastTick = 0;

  /** Timestamp of the last frame received from relay on this connection; timestamp when a probe frame was sent (0 = not waiting) */
  lastInbound = 0;

  probeSentAt = 0;

  /** Room confirmed via room_registered on this connection: before ownership is confirmed, relay silently drops sync frames, so it must not be used for probing */
  confirmedRoom: string | null = null;

  roomId: string | null = null;

  sessionName: string | null = null;

  /** Only overwrite the manifest with sessionName right after a local rename, to avoid repeatedly writing back stale names */
  nameDirty = false;

  /** After runSessionOp / navigateTreeWithSummary mutates SessionManager, AgentSession.state.messages may still hold stale context;
   *  use the context hook to realign the model context with SessionManager.buildSessionContext(). */
  sessionContextDirty = false;

  preSwitchMessages: any[] = [];

  sessionSwitchAt = 0;

  sentStamp = new Map<string, { at: number; name: any; messageCount: number; path: string; active: boolean; cwd: string }>();

  _writtenDefaultModel: { provider: string; id: string } | null = null;

  _startedAt = Date.now();

  roomLabel: string | null = null;

  cwd: string | null = null;

  busy = false;

  /** This turn was stopped by the user: until the next before_agent_start / agent_start, trailing events carry stopped:true.
   *  After stopping, pi may start one more turn that ends as "request aborted" (stopReason=error); clients rely on this flag to show neither error nor completion. */
  lastPlanEntry: string | null = null;
  turnStopped = false;

  /** Serial command queue: state-mutating remote commands execute one at a time so set_model/compact etc. never interleave (read-only commands bypass the queue) */
  cmdQueue: Promise<any> = Promise.resolve();

  pi: any = null;

  ctx: any = null;

  started = false;

  /** Auto-hydrated profile from ~/.pi/agent/pi-remote.json (or pi-remote.env) when pi is started directly. */
  autoProfile: any = null;

  /** Timestamp of the last silent background attach spawn attempt (cooldown guard). */
  autoAttachLastAt = 0;

  /** Set to true when the user explicitly runs `/pi-remote offline` in this pi session. */
  autoStopped = false;

  /** Retry-status tracker for pi versions that emit auto_retry_* only to session subscribers (not extension hooks). */
  nativeRetrySeen = false;
  pendingRetryError: string | null = null;
  syntheticRetryAttempt = 0;
  syntheticRetryActive = false;
  lastRetryError: string | null = null;

  /** Managed background sessions stay online until stopped unless idle cleanup was explicitly enabled. */
  lastReplyAt = 0;
  idleKillTimer: any = null;
  idleKillAt: number | null = null;
  idlePollTimer: any = null;

  // This belongs to the first room only. Keep it across reconnects, but
  // never let a nested Pi process inherit the launch from its parent.
  launchId = (() => {
    const id = process.env.PI_REMOTE_LAUNCH_ID;
    delete process.env.PI_REMOTE_LAUNCH_ID;
    return id && /^[a-f0-9]{32}$/.test(id) ? id : "";
  })();

  launchRoomId: string | null = null;

  /** PID file and stop-signal watcher injected by attach when launched in a standalone window (Windows console / macOS Terminal) */
  pidFilePath: string | null = null;

  pidRecord: { pid: number; instance?: string; birth?: string; managed?: boolean; sessionId?: string; sessionFile?: string; emptySession?: boolean } | null = null;

  pidStopTimer: any = null;

  pidStopping = false;

  /** Connection window watcher: connect immediately when the file appears, disconnect when missing or expired, never reconnect outside the window */
  attachWatcher: any = null;

  watchRetry: any = null;

  expiryTimer: any = null;

  exactExpiry: any = null;

  manifestPageBytes?: number;
  manifestFlight: { socket: any; gen: number; promise: Promise<void> } | null = null;
  manifestTimer: any = null;

  pendingManifest: any = null;

  manifestArmed = false;

  lastActivityManifestAt = 0;

  indexCache = new Map<string, any>();

  /** Overridable in tests. Defaults to SessionManager.list(cwd) */
  sessionLister: any = null;

  _unknownLogged = false;

  /** P10: serial queue for usage refreshes (coalesces relay usage_refresh requests to avoid concurrent scans) */
  usageQueue: Promise<any> = Promise.resolve();
  usageReads = new Map<string, { deviceId: string; socket: unknown; controller: AbortController }>();

  /** Relay responded with unknown_type(room_label): legacy relay, fall back to full room_register for renames */
  noRoomLabel = false;

  /** Relay responded with unknown_type(file_cache_*): legacy relay, stop prefetching referenced files */
  noFileCache = false;

  /** Deduplication table of files prefetched to the relay's 5-minute cache: (roomId + realPath) -> { mtimeMs, size, uploadedAt } */
  prefetchedFiles: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> = new Map();

  _manifestSkipLogged = false;

  /** Last logged reason why the connection window is closed (prevents 5s polling/file events from spamming the same line) */
  _gateHintKey = "";

  /** Cumulative character count truncated from streaming drafts (for diagnostics; counter only, no raw text retained) */
  streamTruncatedChars = 0;

  /* ---------------- Dialog observation tap state (see comment above buildDialogOpen for mechanism and invariants) ---------------- */
  /** Wrapped ui object (identity check: reinstall if host replaces context with a new ui object) */
  tapUi: any = null;

  /** Method name -> original function: restored on session close only while still the tapSink owner */
  tapOriginals = new Map<string, any>();

  /** off=not installed / ok=capturing / failed=self-check failed (fell back to signal mode; still self-heals) */
  tapState: "off" | "ok" | "failed" = "off";

  tapCaptures = 0;

  /** Consecutive missed ui_prompt_start signals (dialog kind); reset to 0 on capture */
  tapMissed = 0;

  tapLastCaptureAt = 0;

  tapLastInstallTryAt = 0;

  tapSeq = 0;

  /** Captured, still-open dialogs: dialogId -> startedAt */
  tapOpenDialogs = new Map<string, number>();

  /* ---------------- Remote dialog answer takeover (O2, design doc part 1 section 2) ----------------
   * On by default (same as ask_user; set PI_REMOTE_DIALOG_REMOTE_ANSWER=0 to opt out);
   * toggled dynamically at runtime via relay frame dialog_answer_switch (in-memory only);
   * gate = switch ON AND relay-pushed viewer presence (dialog_gate frame) true; both must hold to take over.
   * When no viewer is online, falls back to the local terminal dialog; immediately releases back to local when viewers leave. */
  dialogAnswerEnabled = process.env.PI_REMOTE_DIALOG_REMOTE_ANSWER !== "0";

  dialogGateHasViewers = false;

  /** Callbacks for reclaimable local ask_user dialogs waiting in the terminal: when a viewer rejoins the room or enables web answering,
   *  cleanly cancel the local picker via AbortSignal and seamlessly promote it to a remote answerable card. */
  reclaimableLocalDialogs = new Set<() => void>();

  /* ---------------- G1/G2 producer state (in-memory only; see the G1/G2 section) ----------------
   * Env vars only seed the initial value. ask_user is ON by default (2026-10-30
   * ruling: the tool must be in the model's default tool set or the ask flow
   * can never start); PI_REMOTE_ASK_USER=0 is the explicit opt-out (it also
   * skips registering our own ask_user tool so a host extension such as
   * pi-ask-user stays authoritative). The
   * approval gate stays opt-in: PI_REMOTE_APPROVAL_GATE=1 (+ _TIER / _TOOLS).
   * Runtime changes still arrive via ask_user_switch / approval_gate_switch. */
  askUserEnabled = process.env.PI_REMOTE_ASK_USER !== "0";

  /** PI_REMOTE_ASK_USER=0: skip registering our ask_user tool so a host extension stays authoritative. */
  askUserRegistrationSkipped = process.env.PI_REMOTE_ASK_USER === "0";

  /** Set true if registerTool throws (e.g. host rejects duplicate tool name): ask_user stays inactive permanently */
  askUserRegisterFailed = false;

  _askConflictLogged = false;

  approvalGateEnabled = process.env.PI_REMOTE_APPROVAL_GATE === "1";

  approvalGateTier: string = (APPROVAL_GATE_TIERS as readonly string[]).includes(process.env.PI_REMOTE_APPROVAL_GATE_TIER || "")
    ? (process.env.PI_REMOTE_APPROVAL_GATE_TIER as string)
    : "high-risk";

  approvalGateList: string[] = (process.env.PI_REMOTE_APPROVAL_GATE_TOOLS || "").split(",").map((s) => s.trim()).filter(Boolean);

  /** Approval scope (read-only / workspace / full) and bash command allowlist (in-memory only, synced from browser preferences). */
  approvalScope: ApprovalPolicyScope = "workspace";

  approvalCommandAllowlist: string[] = [];

  /** Tools allowed for this session (in-memory only, cleared on session switch, never persisted; section 4.3) */
  approvalSessionAllow = new Set<string>();

  /* ---------------- Device key state (encryption phase 1, section 3) ----------------
   * deviceKey is loaded from PI_REMOTE_DEVICE_KEY_FILE in start(); null = no key or fell back to token,
   * in which case everything in this section stays disabled and bridge behavior matches legacy. Private keys stay in memory as KeyObjects only, never in logs or frames. */
  deviceKey: any = null;

  /** clientNonce carried by this connection's auth frame (key mode): signed when auth_challenge arrives; cleared when connection drops */
  pendingClientNonce: string | null = null;

  /** Whether content_key_request has been sent on this connection (at most once per connection; skipped once ACK is held) */
  ackRequestSent = false;

  /** Whether the post-auth catch-up (onAuthSuccess) already ran on this
   *  connection; reset in socketGone so every new connection replays it
   *  exactly once. */
  authReplayDone = false;

  /** Grants already answered on this connection: requester fingerprint -> ackFp
   *  that was granted. One grant per requester per connection session; only a
   *  changed ACK (different ackFp, e.g. after a rotation) re-arms an answer. */
  ackGrantsAnswered = new Map<string, string>();

  /** ackFp most recently sent to the relay in an ack_report frame on this
   *  connection; null = nothing reported yet. The relay forgets an end's
   *  report when the connection drops, so the marker is per-connection state
   *  (cleared in socketGone): a fresh report goes out after every reconnect,
   *  and within one connection only a changed ACK re-reports. */
  ackReportedFp: string | null = null;

  /** Phase 3 (tier b) room content keys: roomId -> { rck, ackFp, rckWrap }.
   *  An entry's presence means the room runs encrypted from this bridge:
   *  bodies leave as envelopes and the room meta rides room_register. */
  roomKeyCache = new Map<string, any>();

  /** Rooms the relay reported holding plaintext history. Such a room must
   *  be encrypted through migration (a new encrypted generation via
   *  seedOrMerge), never by silently flipping its meta to enc. */
  plainHistoryRooms = new Set<string>();

  /** Phase 4 gate A (ACK-rotation design section 1.2): rooms that already
   *  have a key wrap somewhere -- a key-file roomKeys entry or a relay meta
   *  enc record -- which the currently held ACK cannot open. Minting a
   *  fresh RCK for such a room would orphan its whole encrypted history,
   *  so ensureRoomKey refuses and the room sits in this set instead: body
   *  sends stop (sendEvent / pushSnapshot) and the current content key is
   *  requested from the account's key holders (noteRoomKeyStale). A room
   *  leaves the set when real key material for it is recovered. */
  keyStaleRooms = new Set<string>();

  /** Rooms the relay has reported as enc (room_registered enc / keyInfo):
   *  the relay-side wrap source gate A consults. Monotonic within the
   *  process -- a room never returns to plaintext once enc (generation
   *  resets inherit enc), so entries are never removed. */
  relayEncRooms = new Set<string>();

  /** Rooms for which a key_stale content_key_request already went out on
   *  this connection; re-armed by socketGone and when a room heals. */
  staleKeyRequestsSent = new Set<string>();

  /** Remote echoes sent for enc rooms, FIFO: { text, h, cid }. Matched
   *  against the superseding user message_end so its envelope can carry
   *  echoH -- the relay retires remote records by h equality (section 4.1). */
  pendingRemoteEchoes: any[] = [];

  /** In-flight plaintext -> enc migration of the live room:
   *  { roomId, msgCount, lastHash }. The verification trailer rides full
   *  snapshots until the relay confirms (migration_result) or a reconnect
   *  re-offers it, so an interrupted migration is safe to re-enter. */
  migrationPending: any = null;

  migrationTrailerSent = false;

  /** Set when the relay rejects an enc write with crypto_required on this
   *  connection: body sends for the room stop loudly instead of falling
   *  back to plaintext -- an enc room must never receive plaintext. */
  encWriteRejected = false;

  private encRejectLogged = false;

  /** D-5: dialog seal-key health. sealKeyFault is a persistent,
   *  human-readable diagnosis (key-material metadata only, never key
   *  values), set at start() when the loaded key file carries a content
   *  key that is not exactly 32 bytes, or latched at runtime when
   *  sealing/opening actually throws. It stays visible in get_host_diag
   *  (the seal block) until the key material is fixed; fail-closed
   *  behavior (textless frames) is unchanged either way. */
  sealKeyFault: string | null = null;

  sealFailures = 0;

  sealLastError: string | null = null;

  private sealFaultAnnounced = false;

  /** Held dialogs awaiting remote answer: dialogId -> HeldDialog (including queued ones). Only one is active at a time. */
  dialogHeld = new Map<string, any>();

  dialogHeldQueue: string[] = [];

  dialogActiveId: string | null = null;

  /** Dialogs released back to local that are still open locally: dialogId -> { kind, args, startedAt } (finding A-5).
   *  When disconnected, relay clears slots and broadcasts gone; after reconnect sync completes, republish observe-only dialog_open frames from this map,
   *  so waiting cards / attention indicators don't lose them; startedAt keeps its original value so timeouts are not reset. */
  localOpenDialogs = new Map<string, any>();

  /** Serial chain for releasing dialogs back to local (finding A-4): queued entries and busy flag so the next original method is called only
   *  after the previous one settles locally, matching single-focus local UI semantics. */
  dialogLocalReleaseQueue: any[] = [];

  dialogLocalReleaseBusy = false;

  /** Self-maintained setStatus map: key -> text (empty text deletes key, matching local footer status lines) */
  extStatusByKey = new Map<string, string>();

  /** Self-maintained setWidget map: key -> { key, lines?, placement?, factory? } */
  extWidgets = new Map<string, any>();

  extTitle: string | null = null;

  /** Raw setWorking* state: { message?, visible?, indicatorFrames?, hiddenThinkingLabel? } */
  extWorking: any = null;

  private _streamTruncatedLoggedAt = 0;

  /** Compaction-in-progress flag: maintained by compaction_start/compaction_end events for get_state.isCompacting (official field) */
  /** Stop reconnecting after auth failure: retrying every second on a bad token only floods logs and traffic */
  private authFailed = false;

  private compacting = false;

  /** Running remote bash processes (id -> AbortController) for cancellation via abort_bash.
   *  Verified via probe8: pi.exec respects signal and returns killed:true when aborted. */
  private runningBash = new Map<string, AbortController>();

  /** Last pushed usage frame payload (dedupe: skip sending if unchanged) */
  private _lastUsagePayload = "";

  /** Pending message bodies while busy. In pi 1.0.2 queue_update only goes to the session bus and extensions cannot observe it, so track them from input events. */
  private steeringQueue: string[] = [];

  private followUpQueue: string[] = [];

  /** Signature of the last emitted queue pair. Starts empty so message_start on an empty queue does not emit an extra frame. */
  private queueSig = "[]\n[]";

  /** Self-managed remote pending queue: holds only remote messages in enqueue order; pending items can be edited or canceled. */
  private remoteQueue: RemoteQueueItem[] = [];

  /** Accepted message IDs survive reconnects, without retaining prompt or attachment bodies. */
  private acceptedMessageCids = new Map<string, number>();

  /** Unacknowledged final metadata only. Never retain the original event or socket. */
  private pendingMessageReceipts = new Map<string, { type: string; scope: string; at: number; observed: number }>();

  /** State frame revision: incremented on every enqueue/edit/cancel/status change; web clients replace the full snapshot. */
  private remoteQueueRev = 0;

  /** Re-entrancy guard for injection: deliverText may synchronously trigger message_start -> forward -> refresh. */
  private remoteQueueFlushing = false;

  /** Explicit stop is scoped to one session and excludes new injections until idle. */
  private pendingStop: symbol | null = null;

  /** Send-now aborts the current run first; prevent agent_settled from batch-injecting other pending items meanwhile. */
  private remoteQueueInterrupting = false;

  /** Image-address wait window for live message_end: pi emits the extension event before appendMessage, so entryId isn't available yet.
   *  Only pauses frames whose projection contains an omitted image; after persistence, reads back the branch to attach the real entry address before sending.
   *  Subsequent events queue while waiting to preserve remote event order. If the entry cannot be found, emit unchanged without guessing. */
  private pendingImageAddress: {
    roomId: string;
    frame: any;
    message: any;
    queue: any[];
    attempts: number;
    afterUsage: boolean;
  } | null = null;

  private _pyPtyAvailable: boolean | null = null;

  activeShell: ActiveShellState | null = null;

  /** Soft send buffer cap: droppable frames are discarded above this; essential frames (snapshots/state/replies) have a separate hard cap. */
  static readonly SEND_BACKLOG_BYTES = 4 * 1024 * 1024;

  /** Hard cap for essential frames: 12 MB max frame + 4 MB soft cap. Exceeding this means the network is falling behind for too long;
   *  continuing to send would grow bufferedAmount (TUI memory) without bound. Disconnect and reconnect so the relay can realign. */
  static readonly SEND_BACKLOG_MAX_BYTES = FRAME_MAX_BYTES + Bridge.SEND_BACKLOG_BYTES;

  private _backlogLogged = 0;

  private _backlogHardLogged = 0;

  /* ---------- Event coalescing (order-preserving): merge streaming deltas, keep latest partial tool output per toolCallId ---------- */
  private pendingDelta: any = null;

  private pendingTools = new Map<string, any>();

  private coalesceTimer: any = null;

  /** Branch epoch: incremented after switching branches (navigate_tree / terminal /tree) within the same Bridge instance.
   *  When relay sees an epoch change from the **same instance**, it calls store.reset() so alignment seeds in full,
   *  preventing messages from old and new branches from merging into the store.
   *  instance is a random ID for this Bridge: after pi restart / runtime reload, instance changes and epoch restarting at 1
   *  does not mean a branch switch — relay keeps storage and checks room_registered head/tail hashes to decide whether tail append suffices. */
  private static nextGeneration = 1;

  private gen = 1;

  private readonly generation = Bridge.nextGeneration++;

  private readonly instance = crypto.randomBytes(6).toString("hex");

  /* ---------- Mirror sync: ask relay how many messages it holds, then either append the tail or push a full snapshot ---------- */
  private syncTimer: any = null;

  private probeTimer: any = null;

  /** Relay replied with room_registered = supports v3 sync protocol (sync / append / snapshot_request) */
  private relayV3 = false;

  /** Capabilities declared by v4 relay in auth_result; null for older relays (fall back to inferring from responses) */
  relayCaps: Set<string> | null = null;

  /** Whether this connection authenticated with a device token (token) or shared token (legacy) */
  relayAuth: string | null = null;

  private startedUserMessages: { stamp: number | null; digest: string; at: number }[] = [];

  private pendingDeliveries: { text: string; at: number; timer: any; room: string | null; cid: string | null; queueId: string | null }[] = [];



  async cmdRegenerate(args) {
    // Regenerate reply: resend the specified user message (defaults to the last one)
    const sm = this.ctx && this.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "Unable to read session history");
    const messages = extractMessages(sm.getBranch() || []);
    const userMsgs = messages.filter((m) => m && typeof m.role === "string" && m.role === "user");
    if (!userMsgs.length) throw new RemoteError("not_found", "No user message in session to resend");
    const idx = typeof args.fromIndex === "number" ? args.fromIndex : userMsgs.length - 1;
    const target = userMsgs[Math.max(0, Math.min(userMsgs.length - 1, idx))];
    let text = "";
    const content = target.content;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
    }
    if (!text.trim()) throw new RemoteError("bad_args", "Target message has no text to resend");
    const idle = this.isIdleNow();
    this.deliverText(text, "steer");
    return { ok: true, resent: text.slice(0, 120), mode: idle ? "prompt" : "steer" };
  }



  // --- Delegated to bridge-transport.ts ---
  start() { return bridgeStart(this); }
  stop() { return bridgeStop(this); }
  clearTimers() { return bridgeClearTimers(this); }
  gateOpen() { return bridgeGateOpen(this); }
  evaluateGate(reason: string) { return bridgeEvaluateGate(this, reason); }
  armExactExpiry(state: any) { return bridgeArmExactExpiry(this, state); }
  clearExactExpiry() { return bridgeClearExactExpiry(this); }
  detachSocket(ws: any) { return bridgeDetachSocket(this, ws); }
  suspendConnection() { return bridgeSuspendConnection(this); }
  armAttachWatch() { return bridgeArmAttachWatch(this); }
  releaseAttachWatch() { return bridgeReleaseAttachWatch(this); }
  connect() { return bridgeConnect(this); }
  armAuthDeadline(ws: any) { return bridgeArmAuthDeadline(this, ws); }
  clearAuthDeadline() { return bridgeClearAuthDeadline(this); }
  socketGone() { return bridgeSocketGone(this); }
  armLiveness() { return bridgeArmLiveness(this); }
  checkLiveness(now: number = Date.now()): string { return bridgeCheckLiveness(this, now); }
  reviveConnection(why: string) { return bridgeReviveConnection(this, why); }
  scheduleReconnect() { return bridgeScheduleReconnect(this); }
  send(obj: any, opts?: { essential?: boolean }): boolean { return bridgeSend(this, obj, opts); }
  private reconnectForBacklog(what: string, buffered: number, bytes: number) { return bridgeReconnectForBacklog(this, what, buffered, bytes); }
  sendRaw(payload: string, opts?: { essential?: boolean }, what?: string): boolean { return bridgeSendRaw(this, payload, opts, what); }
  private armCoalesce(ms: number) { return bridgeArmCoalesce(this, ms); }
  flushPending() { return bridgeFlushPending(this); }
  private sendEvent(ev: any, essential: boolean) { return bridgeSendEvent(this, ev, essential); }
  private noteStreamTruncated(type: string, dropped: number) { return bridgeNoteStreamTruncated(this, type, dropped); }
  private capDeltaEvent(ev: any) { return bridgeCapDeltaEvent(this, ev); }
  private appendDelta(pending: any, a: any) { return bridgeAppendDelta(this, pending, a); }
  emitEvent(ev: any) { return bridgeEmitEvent(this, ev); }
  private emitEventNow(ev: any) { return bridgeEmitEventNow(this, ev); }
  private persistedMessageEntry(message: any): { entryId: string; raw: any[] } | null { return bridgePersistedMessageEntry(this, message); }
  private beginImageAddressWait(event: any, frame: any): boolean { return bridgeBeginImageAddressWait(this, event, frame); }
  private scheduleImageAddressResolve() { return bridgeScheduleImageAddressResolve(this); }
  private resolveImageAddress() { return bridgeResolveImageAddress(this); }
  private tryResolveImageAddress(entry: any): boolean { return bridgeTryResolveImageAddress(this, entry); }
  private finishImageAddress(hit: { entryId: string; raw: any[] } | null) { return bridgeFinishImageAddress(this, hit); }
  private dropPendingImageAddress() { return bridgeDropPendingImageAddress(this); }
  branchTaskList(): any | null { return bridgeBranchTaskList(this); }
  pushTaskList() { return bridgePushTaskList(this); }
  pushTaskListFromTool(event: any) { return bridgePushTaskListFromTool(this, event); }
  pushTaskListFromEntry(entry: any) { return bridgePushTaskListFromEntry(this, entry); }
  private emitTaskList(tasks: TaskItem[], source: TaskSource, at?: number) { return bridgeEmitTaskList(this, tasks, source, at); }

  // --- Delegated to bridge-dialog.ts ---
  installDialogTap() { return bridgeInstallDialogTap(this); }
  uninstallDialogTap() { return bridgeUninstallDialogTap(this); }
  noteDialogCapture(kind: string, args: any[]): string | null { return bridgeNoteDialogCapture(this, kind, args); }
  noteDialogClosed(dialogId: string, outcome: string) { return bridgeNoteDialogClosed(this, dialogId, outcome); }
  private dialogCancelValue(kind: string): any { return bridgeDialogCancelValue(this, kind); }
  canRemoteAnswerDirect(): boolean { return bridgeCanRemoteAnswerDirect(this); }
  reclaimLocalDialogs() { return bridgeReclaimLocalDialogs(this); }
  beginDialog(kind: string, args: any[], release: () => any, onSettle?: (reason: string) => void, opts?: { directRemote?: boolean; allowFreeText?: boolean }): Promise<any> | null { return bridgeBeginDialog(this, kind, args, release, onSettle, opts); }
  private activateHeldDialog(entry: any) { return bridgeActivateHeldDialog(this, entry); }
  private activateNextHeldDialog() { return bridgeActivateNextHeldDialog(this); }
  private fireDialogSettle(entry: any, reason: string) { return bridgeFireDialogSettle(this, entry, reason); }
  private settleHeldDialog(entry: any, value: any, reason: string, note?: string, noteEnc?: string) { return bridgeSettleHeldDialog(this, entry, value, reason, note, noteEnc); }
  private dropQueuedDialog(entry: any) { return bridgeDropQueuedDialog(this, entry); }
  private dialogAnswerValue(entry: any, msg: any): { ok: boolean; value?: any } { return bridgeDialogAnswerValue(this, entry, msg); }
  private dialogSealContext(): { entry: any; ack: Buffer } | null { return bridgeDialogSealContext(this); }
  private sealKeyFileInvalid(): boolean { return bridgeSealKeyFileInvalid(this); }
  noteSealKeyFileFault() { return bridgeNoteSealKeyFileFault(this); }
  noteSealFailure(what: string, err?: any) { return bridgeNoteSealFailure(this, what, err); }
  noteSealSuccess() { return bridgeNoteSealSuccess(this); }
  private sealInteractionEvent(ev: any): any { return bridgeSealInteractionEvent(this, ev); }
  private openSealedAnswer(msg: any): { ok: boolean; msg?: any } { return bridgeOpenSealedAnswer(this, msg); }
  noteDialogAnswer(msg: any) { return bridgeNoteDialogAnswer(this, msg); }
  foreignAskUserPresent(): boolean { return bridgeForeignAskUserPresent(this); }
  syncAskUserActivation() { return bridgeSyncAskUserActivation(this); }
  setAskUserEnabled(enabled: boolean) { return bridgeSetAskUserEnabled(this, enabled); }
  async executeAskUser(params: any, ctx: any, signal?: any): Promise<any> { return bridgeExecuteAskUser(this, params, ctx, signal); }
  private async askConfirmHeldOrLocal(ui: any, title: string, detail: string, opts: any): Promise<any> { return bridgeAskConfirmHeldOrLocal(this, ui, title, detail, opts); }
  private async askInputHeldOrLocal(ui: any, title: string, placeholder: string | undefined, opts: any): Promise<any> { return bridgeAskInputHeldOrLocal(this, ui, title, placeholder, opts); }
  private async askSelectHeldOrLocal(ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> { return bridgeAskSelectHeldOrLocal(this, ui, ctx, title, display, opts, allowFreeText); }
  private async askSelectLocal(ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> { return bridgeAskSelectLocal(this, ui, ctx, title, display, opts, allowFreeText); }
  private async executeAskMulti(title: string, options: string[], p: any, ui: any, opts: any): Promise<any> { return bridgeExecuteAskMulti(this, title, options, p, ui, opts); }
  private async askMultiLocalFallback(ui: any, title: string, display: string[], max: number, opts: any): Promise<string[]> { return bridgeAskMultiLocalFallback(this, ui, title, display, max, opts); }
  setApprovalGate(cfg: any) { return bridgeSetApprovalGate(this, cfg); }
  getApprovalPolicy() { return bridgeGetApprovalPolicy(this); }
  setApprovalPolicy(args: any) { return bridgeSetApprovalPolicy(this, args); }
  async checkToolCallApproval(event: any, ctx: any): Promise<any> { return bridgeCheckToolCallApproval(this, event, ctx); }
  private async approvalSelectHeldOrLocal(ctx: any, title: string): Promise<{ picked: any; settleReason: string }> { return bridgeApprovalSelectHeldOrLocal(this, ctx, title); }
  private releaseHeldDialogToLocal(entry: any, onDone?: () => void) { return bridgeReleaseHeldDialogToLocal(this, entry, onDone); }
  private pumpLocalReleases() { return bridgePumpLocalReleases(this); }
  releaseAllHeldDialogs(mode: "local" | "cancel") { return bridgeReleaseAllHeldDialogs(this, mode); }
  private republishLocalDialogs() { return bridgeRepublishLocalDialogs(this); }
  noteUiObserve(name: string, args: any[]) { return bridgeNoteUiObserve(this, name, args); }
  emitExtStatus() { return bridgeEmitExtStatus(this); }
  noteUiPromptSignal(event: any) { return bridgeNoteUiPromptSignal(this, event); }

  // --- Delegated to bridge-crypto.ts ---
  applyRelayCaps(msg: any) { return bridgeApplyRelayCaps(this, msg); }
  noteKeyAuthed(msg: any) { return bridgeNoteKeyAuthed(this, msg); }
  reportAckFp() { return bridgeReportAckFp(this); }
  acceptContentKeyGrant(msg: any) { return bridgeAcceptContentKeyGrant(this, msg); }
  answerContentKeyRequest(msg: any) { return bridgeAnswerContentKeyRequest(this, msg); }
  noteKeyMismatch(detail: string) { return bridgeNoteKeyMismatch(this, detail); }
  accountAck(): Buffer | null { return bridgeAccountAck(this); }
  accountAckCandidates(ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] { return bridgeAccountAckCandidates(this, ackFpHint); }
  contentReady(): boolean { return bridgeContentReady(this); }
  ensureRoomKey(roomId: string): any { return bridgeEnsureRoomKey(this, roomId); }
  noteRoomKeyStale(roomId: string) { return bridgeNoteRoomKeyStale(this, roomId); }
  clearRoomKeyStale(roomId: string) { return bridgeClearRoomKeyStale(this, roomId); }
  adoptRoomWrap(roomId: string, rckWrap: any, ackFpHint?: string | null): any { return bridgeAdoptRoomWrap(this, roomId, rckWrap, ackFpHint); }
  encEntry(roomId: string | null): any { return bridgeEncEntry(this, roomId); }
  noteRoomCrypto(msg: any): boolean { return bridgeNoteRoomCrypto(this, msg); }
  maybeMigrateRoom(room: string): boolean { return bridgeMaybeMigrateRoom(this, room); }
  maybeContentBecameReady() { return bridgeMaybeContentBecameReady(this); }
  consumeRemoteEcho(userMessage: any): string | null { return bridgeConsumeRemoteEcho(this, userMessage); }
  encryptEventForRoom(ev: any): any { return bridgeEncryptEventForRoom(this, ev); }
  private isRoomEncrypted(roomId: string | null): boolean { return bridgeIsRoomEncrypted(this, roomId); }

  // --- Delegated to bridge-sync.ts ---
  roomPayload() { return bridgeRoomPayload(this); }
  bumpEpoch(reason: string) { return bridgeBumpEpoch(this, reason); }
  clearSessionContextDirty() { return bridgeClearSessionContextDirty(this); }
  snapshotPreSwitchContext(sm: any) { return bridgeSnapshotPreSwitchContext(this, sm); }
  markSessionContextDirty(commandCtx?: any) { return bridgeMarkSessionContextDirty(this, commandCtx); }
  contextMsgKey(m: any): string { return bridgeContextMsgKey(this, m); }
  reconcileDirtyContext(canonical: any[], rawIncoming: any[]): any[] { return bridgeReconcileDirtyContext(this, canonical, rawIncoming); }
  bindSession(ctx: any, opts?: { preserveContextDirty?: boolean }) { return bridgeBindSession(this, ctx, opts); }
  noteSessionBound(changed: boolean, previousId: any) {
    updateBridgePidRoom(this);
    return bridgeNoteSessionBound(this, changed, previousId);
  }
  noteManifestActivity() { return bridgeNoteManifestActivity(this); }
  enqueueManifest(partial: any) { return bridgeEnqueueManifest(this, partial); }
  async collectSessions() { return bridgeCollectSessions(this); }
  liveMessageCount() { return bridgeLiveMessageCount(this); }
  syntheticSession(id: any) { return bridgeSyntheticSession(this, id); }
  stampSession(row: any) { return bridgeStampSession(this, row); }
  async flushManifest() { return bridgeFlushManifest(this); }
  mirror(): any[] | null { return bridgeMirror(this); }
  requestSync(reason: string, register = false) { return bridgeRequestSync(this, reason, register); }
  scheduleProbe(ms: number) { return bridgeScheduleProbe(this, ms); }
  alignTail(L: any[], info: any, hashFn: (m: any) => string = hashOf): number { return bridgeAlignTail(this, L, info, hashFn); }
  syncSnapshot(info: any) { return bridgeSyncSnapshot(this, info); }
  serializeSnapshot(msgs: any[], extra: any, allowDrop = false, roomId?: string, preEnveloped = false): { json: string; dropped: number } | null { return bridgeSerializeSnapshot(this, msgs, extra, allowDrop, roomId, preEnveloped); }
  pushSnapshot(reason: string, pre?: any[], roomId?: string) { return bridgePushSnapshot(this, reason, pre, roomId); }
  private translateCompactionHook(event: any): boolean { return bridgeTranslateCompactionHook(this, event); }
  forward(event: any, translate = true) {
    if (this.pidRecord?.emptySession && (event?.type === "agent_start" || event?.type === "before_agent_start" ||
        event?.type === "message_start" || event?.type === "entry_appended" && event.entry?.type === "message")) {
      updateBridgePidRoom(this, true);
    }
    return bridgeForward(this, event, translate);
  }
  setBusy(b: boolean) { return bridgeSetBusy(this, b); }
  isIdleNow(): boolean { return bridgeIsIdleNow(this); }
  noteTurnStopped(source: "remote" | "local") { return bridgeNoteTurnStopped(this, source); }
  private retryAuthLater(code: string, error: any) { return bridgeRetryAuthLater(this, code, error); }
  refreshUsage(msg: any): Promise<any> { return bridgeRefreshUsage(this, msg); }
  private onAuthSuccess() { return bridgeOnAuthSuccess(this); }
  handle(msg: any) { return bridgeHandle(this, msg); }

  // --- Delegated to bridge-queue.ts ---
  cannotPrompt(): RemoteError | null { return bridgeCannotPrompt(this); }
  private commandCatalog(): any[] | null { return bridgeCommandCatalog(this); }
  private isExtensionCommand(text: string): boolean { return bridgeIsExtensionCommand(this, text); }
  deliverText(text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) { return bridgeDeliverText(this, text, behavior, images, cid, options); }
  dropDeliveryEntry(entry: any): boolean { return bridgeDropDeliveryEntry(this, entry); }
  dropDelivery(text: string): boolean { return bridgeDropDelivery(this, text); }
  async inject(text: string, cid?: string) { return bridgeInject(this, text, cid); }
  watchDelivery(text: string, cid?: string, queueId?: string): any { return bridgeWatchDelivery(this, text, cid, queueId); }
  abandonDeliveries(error: string) { return bridgeAbandonDeliveries(this, error); }
  trackDelivery(event: any) { return bridgeTrackDelivery(this, event); }
  noteQueuedInput(event: any) { return bridgeNoteQueuedInput(this, event); }
  private syncOutboundQueue(event: any) { return bridgeSyncOutboundQueue(this, event); }
  private consumeQueuedUser(message: any) { return bridgeConsumeQueuedUser(this, message); }
  private shiftPlaceholderHead(queue: string[]): boolean { return bridgeShiftPlaceholderHead(this, queue); }
  private shiftDeliveredText(queue: string[], seenKey: string): boolean { return bridgeShiftDeliveredText(this, queue, seenKey); }
  private clearQueueIfIdle() { return bridgeClearQueueIfIdle(this); }
  private publishQueue() { return bridgePublishQueue(this); }
  remoteQueueSnapshot(): { rev: number; items: any[] } { return bridgeRemoteQueueSnapshot(this); }
  publishRemoteQueue() { return bridgePublishRemoteQueue(this); }
  private trimRemoteQueue() { return bridgeTrimRemoteQueue(this); }
  private touchRemoteQueue() { return bridgeTouchRemoteQueue(this); }
  private enqueueRemoteMessage(segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null, expectedSelection?: unknown): RemoteQueueItem { return bridgeEnqueueRemoteMessage(this, segment, text, images, cid, expectedSelection); }
  private findRemoteQueueItem(id: string): RemoteQueueItem | undefined { return bridgeFindRemoteQueueItem(this, id); }
  private markRemoteQueueFailed(queueId: string | null | undefined, error: string, code?: string) { return bridgeMarkRemoteQueueFailed(this, queueId, error, code); }
  private failAllPendingRemoteQueue(error: string, code: string, room?: string | null) { return bridgeFailAllPendingRemoteQueue(this, error, code, room); }
  cmdQueueGet(args?: any) { return bridgeCmdQueueGet(this, args); }
  cmdQueueEdit(args: any) { return bridgeCmdQueueEdit(this, args); }
  cmdQueueCancel(args: any) { return bridgeCmdQueueCancel(this, args); }
  private injectRemoteQueueItem(item: RemoteQueueItem, forceSteer = false) { return bridgeInjectRemoteQueueItem(this, item, forceSteer); }
  async cmdQueueSend(args: any) { return bridgeCmdQueueSend(this, args); }
  flushRemoteQueue(kind: "turn_end" | "settled" | "idle" = "idle") { return bridgeFlushRemoteQueue(this, kind); }
  resetRemoteQueueForSession(error: string, code: string, room?: string | null) { return bridgeResetRemoteQueueForSession(this, error, code, room); }
  failRemote(text: string, error: string, room?: string | null, cid?: string | null, code?: string) { return bridgeFailRemote(this, text, error, room, cid, code); }
  echoRemote(text: string, cid?: string) { return bridgeEchoRemote(this, text, cid); }
  async cmdSetModel(args: any) { return bridgeCmdSetModel(this, args); }
  async cmdSendLike(kind: string, args: any) { return bridgeCmdSendLike(this, kind, args); }
  private pendingMessagesNow(): boolean | null { return bridgePendingMessagesNow(this); }
  private editorTextApi(): { get: () => string | null; set: (text: string) => void } | null { return bridgeEditorTextApi(this); }
  private tuiJoinedQueue(queued: string[], currentText: string): string { return bridgeTuiJoinedQueue(this, queued, currentText); }
  private captureAbortQueue(): { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null } { return bridgeCaptureAbortQueue(this); }
  private matchQueueDeliveries(queued: string[]): any[] | null { return bridgeMatchQueueDeliveries(this, queued); }
  private handBackAbortedQueue(snap: { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null }): void { return bridgeHandBackAbortedQueue(this, snap); }
  async cmdAbort() { return bridgeCmdAbort(this); }

  // --- Delegated to bridge-commands.ts ---
  runCommand(msg: any) { return bridgeRunCommand(this, msg); }
  sendResult(room: any, id: any, ok: boolean, data: any, error?: string, code?: string) { return bridgeSendResult(this, room, id, ok, data, error, code); }
  withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> { return bridgeWithTimeout<T>(this, p, ms, what); }
  async executeCommand(command: string, args: any): Promise<any> { return bridgeExecuteCommand(this, command, args); }
  cmdGetState() { return bridgeCmdGetState(this); }
  _settingOr(path: string, dflt: any): any { return bridge_SettingOr(this, path, dflt); }
  async cmdCompact(args: any) { return bridgeCmdCompact(this, args); }
  cmdGetMessages(args?: any) { return bridgeCmdGetMessages(this, args); }
  cmdGetEntries(args: any) { return bridgeCmdGetEntries(this, args); }
  cmdGetLastAssistantText() { return bridgeCmdGetLastAssistantText(this); }
  _defaultModelSetting(): any { return bridge_DefaultModelSetting(this); }
  cmdGetModels(args?: any) { return bridgeCmdGetModels(this, args); }
  cmdGetAllTools() { return bridgeCmdGetAllTools(this); }
  cmdGetGitBranch() { return bridgeCmdGetGitBranch(this); }
  cmdGetProjection() { return bridgeCmdGetProjection(this); }
  cmdGetProviderAuth() { return bridgeCmdGetProviderAuth(this); }
  async _refreshModelRegistry(): Promise<{ refreshed: boolean; restartRequired: boolean; refreshError?: string }> { return bridge_RefreshModelRegistry(this); }
  async cmdUpsertModelProvider(args: any) { return bridgeCmdUpsertModelProvider(this, args); }
  async cmdDeleteModelProvider(args: any) { return bridgeCmdDeleteModelProvider(this, args); }
  async cmdUpsertProviderModel(args: any) { return bridgeCmdUpsertProviderModel(this, args); }
  async cmdUpsertProviderModels(args: any) { return bridgeCmdUpsertProviderModels(this, args); }
  async cmdDeleteProviderModel(args: any) { return bridgeCmdDeleteProviderModel(this, args); }
  async cmdFetchProviderModels(args: any) { return bridgeCmdFetchProviderModels(this, args); }
  cmdGetMcpServers() { return bridgeCmdGetMcpServers(this); }
  cmdUpsertMcpServer(args: any) { return bridgeCmdUpsertMcpServer(this, args); }
  cmdToggleMcpServer(args: any) { return bridgeCmdToggleMcpServer(this, args); }
  cmdDeleteMcpServer(args: any) { return bridgeCmdDeleteMcpServer(this, args); }
  cmdGetSystemPrompt() { return bridgeCmdGetSystemPrompt(this); }
  cmdGetFlags(args: any) { return bridgeCmdGetFlags(this, args); }
  async cmdExportSession(args: any) { return bridgeCmdExportSession(this, args); }
  cmdGetEntry(args: any) { return bridgeCmdGetEntry(this, args); }
  cmdGetRouting() { return bridgeCmdGetRouting(this); }
  cmdGetLabels() { return bridgeCmdGetLabels(this); }
  cmdGetChildren(args: any) { return bridgeCmdGetChildren(this, args); }
  cmdGetScopedModels() { return bridgeCmdGetScopedModels(this); }
  cmdDeleteSession(args: any) { return bridgeCmdDeleteSession(this, args); }
  cmdGetSettings() { return bridgeCmdGetSettings(this); }
  cmdSettingsSet(args: any) { return bridgeCmdSettingsSet(this, args); }
  bashCwdAllowed(want: any): boolean { return bridgeBashCwdAllowed(this, want); }
  async cmdBash(args: any) { return bridgeCmdBash(this, args); }
  cmdAbortBash() { return bridgeCmdAbortBash(this); }
  safeRead<T>(fn: () => T, fallback: T): T { return bridgeSafeRead<T>(this, fn, fallback); }
  buildUsage() { return bridgeBuildUsage(this); }
  pushUsage(_reason?: string) { return bridgePushUsage(this, _reason); }
  cmdGetSessionStats() { return bridgeCmdGetSessionStats(this); }
  sessionCwd(): string | null { return bridgeSessionCwd(this); }
  cmdGetFile(args: any) { return bridgeCmdGetFile(this, args); }
  private entryContentBlocks(entryId: string): { entry: any; blocks: any[] } { return bridgeEntryContentBlocks(this, entryId); }
  cmdGetImage(args: any) { return bridgeCmdGetImage(this, args); }
  cmdGetHostDiag() { return bridgeCmdGetHostDiag(this); }

  // --- Delegated to bridge-sessions.ts ---
  async cmdRenameSessionFile(args: any) { return bridgeCmdRenameSessionFile(this, args); }
  async cmdExportSessionFile(args: any) { return bridgeCmdExportSessionFile(this, args); }
  async cmdForkSessionFile(args: any) { return bridgeCmdForkSessionFile(this, args); }
  forkSessionFileReadOnly(sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string { return bridgeForkSessionFileReadOnly(this, sourcePath, dir, scan, customPath, opts); }
  async loadPiPackage(): Promise<any> { return bridgeLoadPiPackage(this); }
  currentSessionFile(): string | null { return bridgeCurrentSessionFile(this); }
  parseSessionFile(p: string, cur: string | null): any { return bridgeParseSessionFile(this, p, cur); }
  async cmdListSessions(args: any) { return bridgeCmdListSessions(this, args); }
  async cmdSearchSessionBodies(args: any) { return bridgeCmdSearchSessionBodies(this, args); }
  async scanSessionBody(p: string, needle: string, budgetHit: () => boolean, addBytes: (n: number) => void): Promise<any> { return bridgeScanSessionBody(this, p, needle, budgetHit, addBytes); }
  cmdGetForkMessages() { return bridgeCmdGetForkMessages(this); }
  cmdGetTree(args?: any) { return bridgeCmdGetTree(this, args); }
  sessionDir(): string | null { return bridgeSessionDir(this); }
  resolveSessionJailPath(p: string, allowSiblingProjects: boolean): string { return bridgeResolveSessionJailPath(this, p, allowSiblingProjects); }
  jailSessionPath(p: string): string { return bridgeJailSessionPath(this, p); }
  jailInactiveSessionPath(p: string): string { return bridgeJailInactiveSessionPath(this, p); }
  resolveSession(q: string): any { return bridgeResolveSession(this, q); }
  normalizeOpArgs(kind: string, raw: any): any { return bridgeNormalizeOpArgs(this, kind, raw); }
  async settleBeforeSessionOp(kind: string): Promise<void> { return bridgeSettleBeforeSessionOp(this, kind); }
  resolveNavigateTree(commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null { return bridgeResolveNavigateTree(this, commandCtx); }
  navigateTreeError(e: any): RemoteError { return bridgeNavigateTreeError(this, e); }
  async runSessionOp(kind: string, args: any, commandCtx?: any): Promise<any> { return bridgeRunSessionOp(this, kind, args, commandCtx); }
  async navigateTreeWithSummary(targetId: string, commandCtx?: any): Promise<any> { return bridgeNavigateTreeWithSummary(this, targetId, commandCtx); }
  async runManualOp(manualArgs: string, cmdCtx: any): Promise<any> { return bridgeRunManualOp(this, manualArgs, cmdCtx); }
  notifySafe(ctx: any, text: string, level?: string) { return bridgeNotifySafe(this, ctx, text, level); }
  notifyRemote(text: string) { return bridgeNotifyRemote(this, text); }

  // --- Delegated to pty-shell.ts ---
  private hasPythonPty(): boolean { return bridgeHasPythonPty(this); }
  private resolveInteractiveShell(): string { return bridgeResolveInteractiveShell(this); }
  private buildShellEnv(): Record<string, string> { return bridgeBuildShellEnv(this); }
  private clampShellSize(raw: any, min: number, max: number, fallback: number): number { return bridgeClampShellSize(this, raw, min, max, fallback); }
  private resizeShellProc(shellState: NonNullable<Bridge["activeShell"]>, cols: number, rows: number) { return bridgeResizeShellProc(this, shellState, cols, rows); }
  closeActiveShell(reason = "closed") { return bridgeCloseActiveShell(this, reason); }
  cmdShellOpen(args: any) { return bridgeCmdShellOpen(this, args); }
  cmdShellInput(args: any) { return bridgeCmdShellInput(this, args); }
  cmdShellResize(args: any) { return bridgeCmdShellResize(this, args); }
  cmdShellClose(args: any) { return bridgeCmdShellClose(this, args); }

}

// ================ [source: extension/src/index.ts] ================
export default function (pi: any) {
  const autoProfile = hydrateAutoEnv(process.env);
  const bridge = new Bridge();
  bridge.pi = pi;
  bridge.autoProfile = autoProfile;

  // Key-paired devices are issued no token at all (Phase 1), so a valid
  // device key file must count as a credential at this gate too — this
  // mirrors the Bridge.start() gate. Without it, key-only installs got a
  // fully inert extension: no handlers registered, no log output.
  const hasDeviceKey = !!loadDeviceKey(process.env).key;
  if (!relayUrlOf(process.env) || (!tokenOf(process.env) && !hasDeviceTokenOf(process.env) && !hasDeviceKey)) {
    // When unconfigured, the extension stays completely inert with zero impact on pi.
    return;
  }

  // Remote session operations execute directly (equivalent to the terminal); no local confirmation shortcut is needed.
  try {
    pi.registerCommand("pi-remote", {
    description: `Remote status and session operations; manual: /pi-remote [status|online|offline|new|switch <path>|fork [entryId]|goto <entryId>]`,
    handler: async (args: string, ctx: any) => { await bridge.runManualOp(args, ctx); },
    });
  } catch (e: any) {
    log("Failed to register pi-remote command:", e?.message);
  }

  // G1: the ask_user tool (design-ask-cards.md §3), model-only exposure.
  // Registered with defaultActive:false on purpose: membership in the active
  // set is driven by syncAskUserActivation, which adds the tool at session
  // bind whenever the gate is on (the default) and no foreign same-name tool
  // is registered (§3.1/§3.4).
  // PI_REMOTE_ASK_USER=0 opts out completely (no registration): the host's
  // own ask_user tool (e.g. pi-ask-user) stays authoritative and is never
  // shadowed or deactivated.
  if (bridge.askUserRegistrationSkipped) {
    log("PI_REMOTE_ASK_USER=0: skipping registration of this extension's ask_user tool (host implementation stays authoritative)");
  } else {
    try {
      pi.registerTool({
        name: ASK_USER_TOOL_NAME,
        label: "Ask User",
        description: "Ask the user a question that requires a decision and wait for their answer. Use only when a user decision is genuinely needed; do not use it for small talk or questions you can answer yourself. Supports single-select (options, optionally ending with \"Other (type your own)...\"), multi-select (options + multi:true, optionally constrained by minSelect/maxSelect; no free-text option in multi-select), free text, and binary confirmation (kind:\"confirm\"). If the user cancels or times out, an unanswered result is returned; make a reasonable assumption to continue and state it in your reply.",
        promptSnippet: "Ask the user a structured question with clickable options or free-text input (ask_user) whenever a decision or choice from the user is needed",
        exposure: "model-only",
        defaultActive: false,
        parameters: ASK_USER_PARAMETERS,
        execute: async (_toolCallId: string, params: any, signal: any, _onUpdate: any, ctx: any) => bridge.executeAskUser(params, ctx, signal),
      });
    } catch (e: any) {
      bridge.askUserRegisterFailed = true;
      log("Failed to register ask_user tool:", e?.message);
    }
  }

  // G2: tool approval gate (§4). Off by default; when enabled, prompts for confirmation before
  // tool execution according to annotation hints. Deny/timeout/no UI always fail closed.
  // Do not swallow handler errors (pi treats thrown handler errors as fail-safe block).
  try {
    pi.on("tool_call", async (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      return await bridge.checkToolCallApproval(event, ctx);
    });
  } catch (e: any) {
    log("Failed to register tool_call approval gate:", e?.message);
  }

  for (const name of FORWARD_EVENTS) {
    if (name === "context") continue; // Register the context hook separately below to reconcile dirty context before forwarding its summary.
    try {
      pi.on(name, (event: any, ctx: any) => {
        if (ctx) bridge.ctx = ctx;
        if (BUSY_ON.has(name)) bridge.setBusy(true);
        bridge.forward(event);
        // Observational hooks must return undefined: returning an object from session_before_compact cancels or replaces compaction.
        return undefined;
      });
    } catch (e: any) {
      log("Failed to register event:", name, e?.message);
    }
  }

  // Register input separately: excluded from FORWARD_EVENTS so raw text and images are never sent on the wire. Returning undefined does not intercept or rewrite input.
  try {
    pi.on("input", (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      bridge.pendingRetryError = null;
      bridge.syntheticRetryAttempt = 0;
      bridge.syntheticRetryActive = false;
      bridge.lastRetryError = null;
      bridge.idleKillAt = null;
      if (bridge.idleKillTimer) { clearTimeout(bridge.idleKillTimer); bridge.idleKillTimer = null; }
      try { bridge.noteQueuedInput(event); } catch (e: any) { log("Failed to queue input:", e?.message); }
      return undefined;
    });
  } catch (e: any) {
    log("Failed to register input:", e?.message);
  }

  // End-of-turn reconciliation: busy is cleared only by agent_settled. If a path emits message_start
  // (also fired for non-assistant messages) without agent_settled, busy stays stuck true -> compact/regenerate
  // always report "Session is busy" and remote messages silently queue as steer. Reconcile using pi's authoritative isIdle() on turn_end / agent_end.
  try {
    pi.on("agent_settled", () => {
      bridge.setBusy(false);
      bridge.pushUsage();
      // At turn end pi flushes pending bashExecution / custom messages (without message_end): reconcile the mirror once.
      bridge.scheduleProbe(400);
      try { bridge.noteManifestActivity(); } catch {}
      if (!bridge.syntheticRetryActive && !bridge.pendingRetryError) {
        bridge.lastReplyAt = Date.now();
        try { bridgeScheduleIdleKill(bridge); } catch {}
      }
    });
  } catch {}
  try {
    pi.on("turn_end", () => {
      try {
        const ctx: any = bridge.ctx;
        if (ctx && typeof ctx.isIdle === "function") bridge.setBusy(!ctx.isIdle());
      } catch {}
    });
  } catch {}
  try {
    pi.on("agent_end", (ev: any) => {
      if ((ev && ev.willRetry) || bridge.syntheticRetryActive || bridge.pendingRetryError) return; // Auto-retrying: still busy.
      try {
        const ctx: any = bridge.ctx;
        if (ctx && typeof ctx.isIdle === "function") bridge.setBusy(!ctx.isIdle());
      } catch {}
    });
  } catch {}

  try {
    pi.on("context", (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      let transformed: { messages: any[] } | undefined;
      if (bridge.sessionContextDirty) {
        const sm = ctx?.sessionManager || bridge.ctx?.sessionManager;
        if (sm && typeof sm.buildSessionContext === "function") {
          try {
            const built = sm.buildSessionContext();
            const canonical = Array.isArray(built?.messages)
              ? built.messages.filter((m: any) => m && m.role !== "system")
              : null;
            if (canonical) {
              const incoming = Array.isArray(event?.messages) ? event.messages : [];
              transformed = { messages: bridge.reconcileDirtyContext(canonical, incoming) };
            }
          } catch (e: any) {
            log("context sync failed (ignored):", e?.message);
          }
        }
      }
      bridge.forward(transformed && event && typeof event === "object" ? { ...event, messages: transformed.messages } : event);
      return transformed;
    });
  } catch (e: any) {
    log("Failed to register context:", e?.message);
  }

  try {
    pi.on("session_start", (_e: any, ctx: any) => {
      // Establish the connection only here (not in the factory): non-session invocations like `pi --list-models` also run the factory.
      // bindSession catches internally; wrap again here as defense-in-depth so nothing escapes into pi event dispatch.
      try {
        bridge.clearSessionContextDirty();
        bridge.start();
        bridge.bindSession(ctx);
      } catch (e: any) { log("session_start handler failed (ignored):", e?.message); }
    });
  } catch (e: any) {
    log("Failed to register session_start:", e?.message);
  }

  try {
    pi.on("session_shutdown", () => {
      // Session shutdown: declare the room offline, close the connection, and clear all timers.
      // Sending room_closed without disconnecting leaves a half-dead socket; leaving timers alive lets the old runtime keep emitting.
      try { bridge.stop(); } catch {}
    });
  } catch {}
}
