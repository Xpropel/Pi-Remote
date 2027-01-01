// AUTO-GENERATED from extension/src/*.ts by scripts/build-extension.mjs — DO NOT EDIT DIRECTLY.
// Pi-Remote supports session.launch

import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as path from "node:path";
import * as os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { AsyncLocalStorage } from "node:async_hooks";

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
    "device.token": "Computer registration and authentication. Viewer administrators use pairings.create, pairings.cancel and devices.revoke mutations. The roster carries an independent pairRef for active registrations.",
    "device.qr-link": "Device-initiated pairing. A computer sends pair_request before authentication and keeps that socket open with its single-use code. The computer derives the local lifetime from serverTime and expiresAt in pair_request_result. The signed-in viewer submits a scoped pairings.lookup query using the bare code. The result includes name, platform, comparison digits, expiry, server time, registration reference and optional public identity fields. The waiting computer receives one pair_claimed. The administrator confirms the reviewed reference with a pairings.approve mutation, a fresh proof and an idempotency key. A changed or disconnected request cannot be approved. Only the waiting computer receives the credential or wrapped content key in pair_result. The viewer receives a public receipt.",
    "room.delta": "Every v5 viewer receives an authenticated, revisioned roster. A roster update is a complete snapshot or changes relative to baseRev. Request roster.get if the base is unavailable.",
    "room.label": "local channel supports lightweight room_label rename frames",
    "room.attention": "Room summaries carry lastTurnEnd {kind,at} for unread outcomes. A new turn clears a previous result. A background subscription never marks a result read. The viewer sends inbox.read only after displaying the current turn, and the relay notifies all viewers of that account.",
    "prefs.sync": "Cross-device preference sync (R4-1): syncs mobileNav and the five legacy shared appearance fields {theme, chrome, font, size, mono} (faces/color are internal skin details; completionSound/queueSend are per-device behavior and excluded). Frames: prefs_set{subset, baseRev} (viewer->relay) / prefs_saved{rev, updatedAt, persisted?:false} (relay->sender receipt, persisted:false indicates a pending disk retry) / prefs_changed{subset, rev, updatedAt} (relay->other viewers on the same account, not echoed to sender); auth_result adds snapshot field prefs{subset, rev, updatedAt} | null. Conflict rule is LWW: relay maintains a per-account monotonic rev and resolves by arrival order (client clocks are ignored); a stale baseRev is not rejected, but the sender must align locally to the returned rev. Per-account relay storage (in-memory plus small file persistence, retrying the latest in-memory revision after temporary disk failures). Viewers that do not declare prefs.sync never receive prefs_changed and auth_result omits prefs (only new surface is stripped)",
    "prefs.confirm": "With prefs.sync, include id (1-64 ASCII letters, digits, _ or -) in prefs_set. Its prefs_saved receipt echoes id and the current subset. Receipts, snapshots and changes include navRev (revision of the last mobileNav change, 0 when absent) and optional navEdit (correlation id of that change). On an offline retry of mobileNav alone, expectedNavRev requires that revision. A mismatch returns the current snapshot with conflict:true without writing or broadcasting. Ordinary writes retain arrival order. No snapshot during temporary read failure. Recovery emits prefs_changed, including an empty snapshot if the file is absent. While a disk write is pending, snapshots, changes and receipts carry persisted:false and savedNavRev (last durable navigation revision). A successful retry sends the same revision in prefs_changed to confirming viewers including the sender, omitting both temporary fields.",
    "sync.v3": "Local channel supports room_registered / sync / snapshot{mode:append} alignment. A room_registered with historyIncomplete:true requests a fresh full snapshot for the in-memory view even when end anchors match. Each append uses base {rev,count,hash} from its last registration. A missing or stale revision refuses the page without requesting a replacement. Optional sync.requestId is 32 lowercase hex digits and is echoed by room_registered only to the requesting writer. Compare the returned generation, count and anchors before sending another page. A truncated snapshot can seed a nonempty tail on a new room or extend a verified overlap. A missing range, an empty partial response, or a partial append fails with history_conflict and never changes history. A migration cannot contain a truncated history or fewer messages than the current mirror.",
    "health": "viewer port exposes GET /healthz",
    "dialog.respond": "Dialog response (O2, takeover semantics): takeover engages when dialogRemoteAnswer is on AND at least one viewer is online in the room (if either is false, falls back to O1 passthrough on the host dialog, fail-open). Frames: dialog_open{...,answerable:true} (present on takeover) / dialog_answer{dialogId,action:allow|submit|deny,value?,values?,note?} (viewer->relay->bridge, first answer wins: first arrival resolves, late arrivals get dialog_gone; values is only for kind=multiselect and mutually exclusive with value, see dialog.multiselect) / dialog_close{dialogId,outcome,reason:answered|denied|timeout|aborted,note?} (broadcast to all clients after resolution to dismiss) / dialog_gate{hasViewers} (relay->bridge: pushed when room viewer count toggles 0<-> >0, resent on bridge reconnect) / dialog_answer_switch{enabled} (UI->relay->bridge: switch update held in bridge memory only, defaults to off on restart, re-sent by relay on bridge reconnect from stored value) / dialog_answer_result{aid,dialogId,ok,code?} (bridge->relay->answering viewer receipt channel) / dialog_claim{dialogId} (optional intent hint: lets other clients show answering state without conferring answer authority; flow not implemented in phase 1). Deny reason is broadcast on the frame for UI display only and is not returned to the model (outside the resolve value domain). Co-routed switch frames (UI->relay->bridge: relay stores current value and re-sends on bridge reconnect; bridge holds in memory only and resets to default on restart): ask_user_switch{enabled} (G1 ask_user tool toggle) / approval_gate_switch{enabled,tier?,tools?} (G2 tool execution approval gate: tier in high-risk|all-non-readonly|list, tools is an allowlist array of tool names, adopted by the bridge only when valid).",
    "dialog.multiselect": "Multiselect dialog (G3, additive to dialog.respond): dialog_open.kind adds multiselect with options (reusing dialogOptionsMax/dialogOptionChars limits) and minSelect?/maxSelect? (defaulting to minSelect=1 and maxSelect=options length, clamped when framed by the bridge); answers reuse dialog_answer with values?: string[] (mutually exclusive with value), where the bridge strips forged values against the options table, deduplicates, and checks min/maxSelect, returning bad_args without settling the dialog on failure (card stays open for correction and resubmission). answerable is sent only to viewers declaring both dialog.respond and dialog.multiselect: clients without this cap receive a read-only card with answerable stripped (A-6 gating across live, replay, and waiting summary surfaces), and their dialog_answer for multiselect slots always returns dialog_gone. Bridge producer is the ask_user tool directly (not ctx.ui, since pi has no multiselect dialog); when gating fails or control returns to the host, falls back to sequential confirm prompts using the existing dialog kinds. Older bridges never emit multiselect frames and remain compatible. No new limits added (reuses dialog* entries)",
    "dialog.observe": "Dialog observation frames (O1): dialog_open{dialogId,kind,title,options,message,placeholder,prefill,timeout,startedAt} / dialog_close{dialogId,outcome}; extension UI state frames ext_status{statuses,widgets,title,working,tap,switches} and ext_notify{message,level}. switches carries the device's authoritative switch state {dialogRemoteAnswer, approvalGate{enabled,tier}, askUserEnabled}: switches are owned by the device, so viewers do not push local saved values on connect/join and instead adopt switches first, sending updates only on explicit user changes (dialog_answer_switch / approval_gate_switch / ask_user_switch); the bridge resends a full snapshot on switch changes and after room registration (post room_registered), and the relay preserves it during cache replay; when relay cache is empty and the room is online, the relay may send ext_status_request{room} to the bridge (throttled per room; legacy bridges ignore unknown frames with no behavior change). Truncation follows the dialog*/extNotify*/widget*/status* entries in limits. Sealed form (enc room with device declaring crypto.dialog): dialog_open text fields are carried in textEnc/titleEnc envelopes (plaintext fields omitted), ext_notify message is carried in messageEnc, and ui_prompt_start / ui_prompt_end title is carried in titleEnc; see crypto.dialog",
    "room.activity": "Recent room event summary (design D section 2.3): relay tracks lastEvent{type,toolName?,at} per room alongside the local event exit (recording only whitelisted types turn_start/agent_start/message_update/tool_execution_start/compaction_start; toolName keeps only tool name metadata with no body or arguments; cleared when agent_settled fires); room_list entries include lastEvent (null when none) only for connections declaring this cap, stripped by roomsViewFor for legacy clients; no new broadcast frame is introduced, as lastEvent piggybacks on room_list (refreshed on busy/roster broadcasts). The UI derives busy status phrases from it, separate from lastTurnEnd (room.attention): lastEvent tracks in-progress activity, lastTurnEnd tracks unread settlement",
    "room.dialogs": "Room waiting summary (P9 A): room_list entries (including auth_result.rooms and list_rooms replies) include waiting[] and waitingPrompt for connections declaring this cap; waiting holds only dialogId/kind/title/startedAt/timeout/answerable (no options/message/prefill) and is always empty for offline rooms; waitingPrompt is the legacy single-slot ui_prompt fallback meaningful only when waiting is empty; on summary change, broadcasts room_waiting{room,waiting,waitingPrompt} to device-level viewer connections (full state per frame, not filtered by subscription, same audience as room_attention)",
    "room.inbox": "The account roster and its changes carry waiting, done and error metadata. A settled reminder has a receiptId. Send inbox.read for a visible turn or inbox.dismiss for a manual dismissal. Both mutations require the complete reminder identity and await durable confirmation. Waiting items require an answer.",
    "room.storage": "Viewers requesting this capability receive writePending:true on room list entries when a transcript append or file sync needs a retry. A writePending entry may also carry writeConflict:true when an active transcript was removed or replaced. Never send a local path as the reason. Successful recovery clears both flags. A room with unreadable history has historyIncomplete:true in the roster and snapshot. Existing transcript files are preserved, new content is kept only in memory, and incremental history requests receive a truncated full view. Existing dropped and fileCapped fields still describe lost records and capacity limits. The optional receiptState is pending while delivery receipts need a write retry and unavailable while stored receipts cannot be verified. It clears after recovery and is independent of transcript storage.",
    "room.schedule": "Read schedules.list or schedules.text for one session copy. Mutate with schedules.create or schedules.cancel and a stable idempotencyKey. The relay publishes update/schedules to authorized viewers. A repeated cancellation returns its stored result. A held item requires a fresh schedule with replaces or explicit cancellation.",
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
    "viewer.endpoints": "Receive endpoints {accountId,relayId,access} during sign-in and a viewer.endpoints update on advertised address changes. Verify the relay identity before using an alternative. No controller directory is included.",
    "viewer.controllers": "Query controllers.watch with the authenticated account while a device list is visible. Initial data includes the connection's selfId. Subsequent controllers updates replace the list and access origins for this account. Cancel the query on exit. Only transient connection identifiers and display metadata are shared.",
    "crypto.auth": "Device/viewer identity (encryption foundation, design A section 3; both phase 1 device-side and phase 2 viewer-side implemented): once declared, pair/pair_request may carry keys{signPub, boxPub, pop} to register device public keys (device signing key DIK is Ed25519, box key is P-256; length caps in limits signPubKeyBytes/boxPubKeyBytes; pop signs the bare pairing code), and QR check digits bind the handshake transcript (SAS v2); local channel auth with keyFp+clientNonce runs challenge-signature: relay sends auth_challenge{nonce, expiresAt} (nonce length in authNonceBytes), peer replies auth_response{sig} (signing input concatenates domain string pi-remote-auth-v1, identity id, and both nonces; signature cap in signatureMaxBytes), reusing auth_failed/device_revoked/device_mismatch without new error codes; viewer identity (phase 2): both VIK and VBK are P-256 (spki cap uses boxPubKeyBytes; signPubKeyBytes=44 is Ed25519 spki length and does not apply to viewers); viewers.register enrolls a new identity with flat public keys and an optional name and role. To edit the display name and role, use viewers.update with the reviewed ifRegistration. It accepts no public keys. Active keys must be revoked before replacement. Reusing a label with new keys grants no inherited role. The result includes viewerId, registration, keyFp, admin and account and boot scope. viewer channel auth with viewerId+keyFp+clientNonce uses the same challenge-signature flow (identity id is viewerId, VIK verified with ECDSA P-256/SHA-256 in IEEE P1363 encoding), adding auth:\"key\", viewerId and the current viewerAdmin boolean to auth_result. A saved role change sends an update with op viewer.access only to the active connections of that account and viewer; viewers without roster keys may still sign in with viewerToken (auth:\"token\", existing auth_result surface byte-identical), though token auth never grants admin privileges; admin frames (pairings.create/pairings.cancel/pairings.approve/devices.revoke/viewers.register/viewers.update/viewers.revoke/viewers.list) pass a dual-track admin gate: either adminToken or adminSig. adminSig is produced by an active, unrevoked, admin:true VIK signing utf8(\"pi-remote-admin-v1\") || utf8(frame type) || utf8(canonical JSON), where canonical JSON serializes the frame minus adminSig/adminToken/type/id with recursively sorted object keys, preserved array order, and no whitespace (id is a transport correlation handle stamped after signing and excluded from management intent); signature is ECDSA P-256/SHA-256, IEEE P1363 (r||s), base64; a signed request requires adminBy equal to the authenticated viewer ID, adminTs within five minutes of relay time, and a new adminNonce of 8 to 128 characters. A management request cannot combine a token and a signature; insufficient authority returns admin_required. The viewers.list query accepts ifAccountId, ifBoot, a cursor and a limit of 1 to 64. It returns the revision, page position, total and public summaries with a registration reference for each viewer. A changed directory invalidates its cursors. The viewers.revoke mutation checks ifRegistration before disabling sign-in and disconnecting that viewer. The result includes closed and ackRotationRequired. Holders of local copies retain access to previously obtained content. Rotate and redistribute the content key to remaining clients for future confidentiality. auth_result on key connections adds ackFp (the account's agreed content key fingerprint, contentKeyFpChars hex chars, or null when unknown/diverged) for client reconciliation; new frame ack_report{ackFp} lets keyed clients report their ACK fingerprint after auth (relay stores fingerprints only in memory and never touches the ACK itself), sending error code=key_mismatch with conflicting ackFps whenever reported fingerprints diverge and clearing automatically once they agree; new frames content_key_request/content_key_grant route wrapped ACK delivery by fingerprint (passthrough only, never persisted, wrapped cap in wrappedKeyMaxBytes): keyed viewers and devices act as mutual peers, and relay forcibly stamps from (sender keyFp) and fromBoxPub (sender roster box public key) on forward while ignoring sender-supplied values; new frame key_update rotates registration signed by the old DIK; device roster rows may carry keys{sign{alg,pub,addedAt,revokedAt?}, box{alg,pub}} and prevKeyFps[], while viewer rows live in viewers.jsonl (public keys only); key-mode pair_result includes keyRegistered:true and hasKeyHolder (boolean indicating whether another device on this account already had an active registered public key prior to this registration, acting as a proxy signal for an existing key holder since relay never holds the ACK itself; devices use this to avoid generating a conflicting ACK and instead fetch via content_key_request once online; token-mode pair_result omits hasKeyHolder); pairings.approve may carry contentKeyGrant, shape-checked and forwarded verbatim into pair_result without parsing or persistence",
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
    "aborted": {
      "message": "This pending message has been canceled",
      "retryable": false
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
    "schedule_cancel_failed": {
      "message": "Cancellation could not be saved. Retry before restarting the relay or the message may still be sent.",
      "retryable": true
    },
    "schedule_dismiss_failed": {
      "message": "Dismissal could not be saved. This message is still on hold. Try again.",
      "retryable": true
    },
    "schedule_expiration": {
      "message": "Set the expiration after the first scheduled run.",
      "retryable": false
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
    },
    "inbox_pending": {
      "message": "This item still needs a response.",
      "retryable": false
    },
    "inbox_changed": {
      "message": "This reminder has changed. Review it before clearing it.",
      "retryable": false
    },
    "inbox_save_failed": {
      "message": "Could not save this change. The reminder is still here. Try again.",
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

// ================ [source: extension/src/provider-failure.ts] ================
// One set of rules for Pi events, the personal transcript and the team
// worker. Keep this module independent of the DOM, Pi and Node APIs.
// Inspect a bounded prefix. Diagnostic bodies can be much larger.
const PROVIDER_ERROR_LIMIT = 8192
const KNOWN = [
  "overloaded_error",
  "rate_limit_error",
  "api_error",
  "service_unavailable",
  "timeout_error",
  "network_error",
  "connect_error",
  "proxy_denied",
  "authentication_error",
  "billing_error",
  "permission_error",
  "invalid_request_error",
  "not_found_error",
  "request_too_large",
  "context_length_exceeded",
  "content_filter",
  "request_rejected",
]

/** Common phrasings for context overflow: Anthropic uses invalid_request_error + "prompt is too long", OpenAI-compatible services use code context_length_exceeded / "maximum context length" */
const CONTEXT_OVERFLOW = /context_length_exceeded|maximum context length|prompt is too long|context window (exceeded|is full)|exceeds? the context window/
/** Phrasings more specific than status codes (429 can be quota, 400 can be context overflow, 503 can be busy); match first */
/** @type {ReadonlyArray<readonly [string, RegExp]>} */
const SPECIFIC: readonly (readonly [string, RegExp])[] = [
  ["context_length_exceeded", CONTEXT_OVERFLOW],
  ["billing_error", /insufficient_quota|usage_limit_reached|exceeded your current quota|quota exceeded|billing|available balance|insufficient balance|credit balance|out of budget|usage limit/],
  ["authentication_error", /invalid_api_key|no api key found|invalid[ _-]?(?:x-)?api[ _-]?key|incorrect api key|api key not valid|unauthorized|unauthenticated/],
  ["overloaded_error", /\boverloaded\b|server_busy|servers are currently busy|high demand|at capacity/],
]
/** Common phrasings matched when neither type name nor status code is present (same set used by pi auto-retry, see pi-ai RETRYABLE_PROVIDER_ERROR_PATTERN); timeout precedes network */
/** @type {ReadonlyArray<readonly [string, RegExp]>} */
const PHRASES: readonly (readonly [string, RegExp])[] = [
  ["rate_limit_error", /\brate[ _-]?limit|too many requests|resource_?exhausted/],
  ["service_unavailable", /service (?:is )?(?:temporarily )?unavailable|bad gateway/],
  ["timeout_error", /timed? ?out|deadline exceeded/],
  ["connect_error", /econnrefused|connection refused|enotfound|eai_again|getaddrinfo|unable to connect|failedtoopensocket/],
  [
    "network_error",
    /connection error|network ?error|fetch failed|socket hang up|econnreset|other side closed|socket connection was closed|connection (?:lost|closed|reset)|\bterminated\b|stream (?:was interrupted|disconnected|ended)|ended without|reset before headers|upstream connect/,
  ],
  ["content_filter", /content[ _-]?filter|content[ _]policy/],
  ["api_error", /internal (?:server )?error|server error/],
]

/** HTTP status code in raw text (4xx / 5xx only): "401: {...}", "529 {...}", "OpenAI API error (429): ...", "status code 503", {"code":429}, "HTTP 502" */
const PROXY_STATUS = /\b(?:proxy response\s*\(|CONNECT tunnel failed,\s*response\s+)(\d{3})\b/i
const STATUS_PATTERNS = [
  PROXY_STATUS,
  /^(\d{3})(?=[\s:]|$)/,
  /\((\d{3})\):/,
  /\bstatus(?:[ _]?code)?["']?\s*[:=]?\s*(\d{3})\b/i,
  /"code"\s*:\s*(\d{3})\b/,
  /\bHTTP\/?[\d.]*\s+(\d{3})\b/i,
]
/** @param {string | null | undefined} message */
export function httpStatusOf(message: string | null | undefined): number | null {
  const raw = typeof message === "string" ? message.slice(0, PROVIDER_ERROR_LIMIT).trim() : ""
  for (const re of STATUS_PATTERNS) {
    const m = re.exec(raw)
    const status = m ? Number(m[1]) : 0
    if (status >= 400 && status < 600) return status
  }
  return null
}

/** @param {number} status */
function kindOfStatus(status: number): string {
  switch (status) {
    case 400:
    case 422:
      return "invalid_request_error"
    case 401:
      return "authentication_error"
    case 402:
      return "billing_error"
    case 403:
      return "permission_error"
    case 404:
      return "not_found_error"
    case 407:
      return "proxy_denied"
    case 408:
    case 504:
      return "timeout_error"
    case 413:
      return "request_too_large"
    case 429:
      return "rate_limit_error"
    case 529:
      return "overloaded_error"
    case 502:
    case 503:
    case 520:
    case 521:
    case 522:
    case 523:
    case 524:
      return "service_unavailable"
    default:
      return status >= 500 ? "api_error" : "request_rejected"
  }
}

/** @param {string | null | undefined} message */
export function turnErrorKindOf(message: string | null | undefined): string | null {
  const raw = typeof message === "string" ? message.slice(0, PROVIDER_ERROR_LIMIT).trim() : ""
  if (!raw) return null
  if (KNOWN.includes(raw)) return raw
  // A CONNECT denial precedes a request to the model service. Never
  // attribute it to model permissions or suggest retrying unchanged.
  const proxy = PROXY_STATUS.exec(raw)
  if (proxy && ["401", "403", "407"].includes(proxy[1])) return "proxy_denied"
  const lower = raw.toLowerCase()
  for (const [kind, re] of SPECIFIC) if (re.test(lower)) return kind
  for (const kind of KNOWN) if (lower.includes(kind)) return kind
  const status = httpStatusOf(raw)
  if (status != null) return kindOfStatus(status)
  for (const [kind, re] of PHRASES) if (re.test(lower)) return kind
  return null
}

// Mirrors pi-ai's retry classification so extension-only hosts still surface auto_retry_* progress.
const NON_RETRYABLE_ERROR_RE = /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached|is not available on the Google AI Ultra plan|context.?length|prompt is too long|too many tokens|maximum context/i;
const RETRYABLE_ERROR_RE = /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|admission ceiling|rate.?limit|too many requests|^throttling error:|rate increased too quickly|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|provider.?(?:is.?)?temporarily.?unavailable|server.?error|internal.?error|provider.?returned.?(?:an.?)?error|"type"\s*:\s*"api_error"|exceeded request buffer limit while retrying upstream|unable to forward upstream|upstream.?request.?failed|upstream_stream_read_error|stream was interrupted|http\/?2 stream failed|upstream.?sse.?stream.?failed|network.?error|connection.?error|connection.?refused|connection.?lost|connection.?closed|other side closed|fetch failed|request to \S+ failed, reason:|getaddrinfo|(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])|connection reset by peer|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|websocket.?connection.?limit.?reached|stream ended (?:without|before)/i;

const RETRYABLE_TURN_ERROR_KINDS = new Set([
  "overloaded_error",
  "rate_limit_error",
  "service_unavailable",
  "timeout_error",
  "network_error",
  "connect_error",
  "api_error",
])

/** Only infer retry progress when Pi did not report native retry events.
 * @param {unknown} message
 */
export function retryableProviderError(message: unknown): boolean {
  const raw = typeof message === "string" ? message.slice(0, PROVIDER_ERROR_LIMIT).trim() : ""
  if (!raw || NON_RETRYABLE_ERROR_RE.test(raw)) return false
  const kind = turnErrorKindOf(raw)
  return kind === null ? RETRYABLE_ERROR_RE.test(raw) : RETRYABLE_TURN_ERROR_KINDS.has(kind)
}

// ================ [source: extension/src/read-file.ts] ================
/** Shared by the live extension and attach. The build also emits deploy/lib/read-file.cjs.
 * Resolve and authorize both the requested name and the file behind it.
 * No caller may pass a process cwd as a substitute for the selected workspace. */

export const FILE_MAX_BYTES = 5 * 1024 * 1024;

const FILE_IMAGE_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const FILE_TEXT_MIME = {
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
  ".ssh", ".gnupg", ".aws", ".pi", "vendor", "__pycache__", ".next", ".nuxt", ".venv", "venv", ".cache",
  ".turbo", ".gradle", ".idea", "Pods",
]);
const FILE_SUFFIX_MAX_DEPTH = 6;
const FILE_SUFFIX_MAX_ENTRIES = 2500;
const FILE_SUFFIX_MAX_MS = 60;

function filePathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function cleanWinPath(value, platform) {
  if (platform === "darwin" && /^\/(?:tmp|var|etc)(?:$|\/)/.test(value)) return "/private" + value;
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root, target, platform = process.platform) {
  const pa = filePathApi(platform);
  const rel = pa.relative(cleanWinPath(root, platform), cleanWinPath(target, platform));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(".." + pa.sep) && !pa.isAbsolute(rel);
}

export function mimeForFile(name) {
  const base = String(name || "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(FILE_IMAGE_MIME, ext)) return { kind: "image", mimeType: FILE_IMAGE_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(FILE_TEXT_MIME, ext)) return { kind: "text", mimeType: FILE_TEXT_MIME[ext] };
  return { kind: "text", mimeType: "text/plain" };
}

function fileAccessError(e) {
  const c = e && e.code;
  if (c === "ENOENT" || c === "ENOTDIR") return new RemoteError("not_found", "File not found");
  if (c === "EACCES" || c === "EPERM") return new RemoteError("fs_denied", "Permission denied when reading this file");
  if (c === "ELOOP") return new RemoteError("unsupported", "Symlink loop; unable to read this file");
  return e instanceof RemoteError ? e : new RemoteError("internal", "Failed to read file");
}

function privateFile() {
  return new RemoteError("fs_denied", "Private configuration and credentials cannot be previewed");
}

/** These names have well-known credential semantics anywhere in a tree.
 * Plain config.json, auth.json and settings.json are ordinary project files
 * unless they belong to the selected installation or a Pi profile. */
function privateFileName(file) {
  const key = file.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|pi-remote\.env|pi-remote-device\.key\.json(?:\.[0-9]+\.tmp)?|\.pi-remote-device\.key\.json\.tmp-[^/]+|pi-remote-credentials-[a-f0-9-]+\.tmp|\.(?:auth|settings|models|mcp|mcp-auth)\.json\.tmp-[^/]+)(?:~)?$/i.test(key) ||
    /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.pi\/agent)\//i.test(key) ||
    /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config|\.git\/config|\.pi\/(?:auth|settings|models|mcp)\.json)(?:[.~][^/]*)?$/i.test(key);
}

/** Recompute protected targets for every preview so changing a symlink,
 * rotating a device identity, or switching the install cannot leave an
 * old file authorized. Only inspect locally configured private paths. */
function filePrivacy(root, platform, options) {
  const pa = filePathApi(platform);
  const env = options.env || process.env;
  const profile = options.agentDir || env.PI_CODING_AGENT_DIR;
  const installs = [options.deployRoot, env.PI_REMOTE_DEPLOY_ROOT];
  const files = [
    options.envFile, options.keyFilePath, options.attachFile, options.logFile,
    env.PI_REMOTE_PI_ENV_FILE, env.PI_REMOTE_ENV, env.PI_REMOTE_ENV_FILE, env.ATTACH_ENV_FILE,
    env.PI_REMOTE_DEVICE_KEY_FILE, env.PI_REMOTE_ATTACH_FILE, env.PI_REMOTE_LOG,
  ];
  const dirs = [env.PI_REMOTE_DATA_DIR];
  const envFile = options.envFile || env.PI_REMOTE_PI_ENV_FILE || env.PI_REMOTE_ENV;
  if (envFile && !installs.some(Boolean)) installs.push(pa.dirname(envFile));
  for (const base of installs) {
    if (!base) continue;
    files.push(pa.join(base, "relay", "config.json"), pa.join(base, "team", "config.json"));
    dirs.push(pa.join(base, "data"));
  }
  for (const name of ["auth.json", "models.json", "settings.json", "mcp.json"]) {
    if (profile) files.push(pa.join(profile, name));
    files.push(pa.join(root, ".pi", name));
  }
  if (profile) {
    for (const name of ["pi-remote.json", "pi-remote.env", "remote-attach.json", "pi-remote-sync.log", "mcp-auth.json", "mcp.log"]) {
      files.push(pa.join(profile, name));
    }
    dirs.push(pa.join(profile, "sessions"));
  }
  const key = (file) => {
    const value = cleanWinPath(pa.resolve(file), platform);
    return platform === "win32" ? value.toLowerCase() : value;
  };
  const collect = (items) => {
    const paths = new Set();
    for (const file of items) {
      if (typeof file !== "string" || !file) continue;
      const normalized = key(file);
      if (paths.has(normalized)) continue;
      paths.add(normalized);
      try { paths.add(key(fs.realpathSync.native(file))); } catch {}
    }
    return [...paths];
  };
  const protectedFiles = collect(files);
  // Atomic profile writes stage data next to the target under
  // .<basename>.tmp-*. This also covers custom identity and env paths.
  const staging = protectedFiles.map(p => pa.join(pa.dirname(String(p)), "." + pa.basename(String(p)) + ".tmp-"));
  const protectedDirs = collect(dirs);
  return (file) => {
    const value = key(file);
    if (privateFileName(value) ||
        protectedFiles.some(p => value === p || value.startsWith(p + ".") || value === p + "~") ||
        staging.some(prefix => value.startsWith(prefix)) ||
        protectedDirs.some(p => pathWithin(p, value, platform))) throw privateFile();
  };
}

/** A session may live in a custom flat directory alongside project data.
 * Such history must use the scoped, revision-checked sessions interface. */
function privateSessionFile(buf) {
  const start = buf.subarray(0, 65536);
  const end = start.indexOf(10);
  const line = start.subarray(0, end < 0 ? start.length : end).toString("utf8").replace(/^\uFEFF/, "");
  if (!line.includes("session")) return false;
  try {
    const entry = JSON.parse(line);
    return entry?.type === "session" && typeof entry.id === "string" && typeof entry.cwd === "string";
  } catch { return false; }
}

/** Search only for unique relative suffixes. Never use a filesystem's
 * enumeration order as a tie breaker. Bound both work and allocation. */
function findFileBySuffixInRoot(rootReal, requested, platform, verify) {
  const norm = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!norm || norm.startsWith("/")) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some(p => p === "..")) return null;
  const fold = text => platform === "win32" ? text.toLowerCase() : text;
  const needle = fold(parts.join("/"));
  const pa = filePathApi(platform);
  const deadline = Date.now() + FILE_SUFFIX_MAX_MS;
  let visited = 0;
  let match = null;
  const queue = [{ dir: rootReal, relPrefix: "", depth: 0 }];
  for (const cur of queue) {
    let dir;
    try {
      if (fs.realpathSync.native(cur.dir) !== cur.dir) continue;
      verify(cur.dir);
      dir = fs.opendirSync(cur.dir);
      for (let entry; (entry = dir.readSync());) {
        if (++visited > FILE_SUFFIX_MAX_ENTRIES || Date.now() > deadline) return null;
        const name = entry.name;
        const rel = cur.relPrefix ? cur.relPrefix + "/" + name : name;
        const full = pa.join(cur.dir, name);
        if ((entry.isFile() || entry.isSymbolicLink()) && (fold(rel) === needle || fold(rel).endsWith("/" + needle))) {
          let real;
          try {
            verify(full);
            real = fs.realpathSync.native(full);
            if (!pathWithin(rootReal, real, platform)) continue;
            verify(real);
            if (!fs.lstatSync(real).isFile()) continue;
          } catch { continue; }
          if (match && match !== real) return null;
          match = real;
        }
        if (entry.isDirectory() && cur.depth < FILE_SUFFIX_MAX_DEPTH && !FILE_SUFFIX_SKIP_DIRS.has(name)) {
          queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
        }
      }
    } catch { /* Inaccessible and private directories are not candidates. */ }
    finally { try { dir?.closeSync(); } catch {} }
  }
  return match;
}

function locatePreview(root, requested, platform, options) {
  if (typeof requested !== "string" || !requested.trim()) throw new RemoteError("bad_args", "get_file requires path");
  if (/[\x00-\x1f\x7f]/.test(requested)) throw new RemoteError("bad_args", "path contains invalid characters");
  if (requested.length > 4096) throw new RemoteError("bad_args", "path is too long");
  const pa = filePathApi(platform);
  if (!root || !pa.isAbsolute(root)) throw new RemoteError("not_ready", "Current session has no absolute working directory");
  if (platform === "win32" && (/[:"*?<>|]/.test(requested.replace(/^[a-z]:[\\/]/i, "")) ||
      requested.split(/[\\/]+/).some(s => s !== "." && s !== ".." && (/[. ]$/.test(s) || /^(?:aux|nul|con|prn|com\d|lpt\d)(?:\.|$)/i.test(s))))) {
    throw new RemoteError("bad_args", "Invalid Windows file name");
  }
  let rootReal;
  try { rootReal = fs.realpathSync.native(root); } catch (error) { throw fileAccessError(error); }
  const absolute = pa.isAbsolute(requested);
  const candidate = pa.resolve(rootReal, requested);
  if (!pathWithin(rootReal, candidate, platform) && !(absolute && pathWithin(root, candidate, platform))) {
    throw new RemoteError("cwd_not_allowed", "Only files inside the selected workspace can be read");
  }
  const verify = filePrivacy(rootReal, platform, options);
  verify(candidate);
  let real;
  try {
    real = fs.realpathSync.native(candidate);
  } catch (error) {
    if (error.code === "ENOENT" && !absolute && !options.exactPathOnly) real = findFileBySuffixInRoot(rootReal, requested, platform, verify);
    if (!real) throw fileAccessError(error);
    return { real, rootReal, source: real };
  }
  if (!pathWithin(rootReal, real, platform)) throw new RemoteError("cwd_not_allowed", "Link points outside the selected workspace");
  verify(real);
  return { real, rootReal, source: candidate };
}

export function resolveFileInRoot(root, requested, platform = process.platform, options = Object.create(null)) {
  return locatePreview(root, requested, platform, options).real;
}

export function readFdBytes(fd, max) {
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

function decodeUtf8Prefix(buf, cutTail) {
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

function samePreviewFile(a, b) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

export function readFileInRoot(root, requested, platform = process.platform, options = Object.create(null)) {
  const { real, rootReal, source } = locatePreview(root, requested, platform, options);
  const pa = filePathApi(platform);
  let resolvedPath;
  if (!pa.isAbsolute(requested)) {
    const rel = pa.relative(cleanWinPath(rootReal, platform), cleanWinPath(real, platform)).replace(/\\/g, "/");
    const req = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (rel && rel !== req && (platform !== "win32" || rel.toLowerCase() !== req.toLowerCase())) resolvedPath = rel;
  }
  const changed = () => new RemoteError("revision_conflict", "File changed during preview. Try opening it again.");
  let fd;
  try {
    const stat = fs.lstatSync(real, { bigint: true });
    if (!stat.isFile()) throw new RemoteError("unsupported", "Only regular files can be previewed");
    if (stat.nlink !== 1n) throw privateFile();
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    if (!samePreviewFile(stat, fs.fstatSync(fd, { bigint: true }))) throw changed();
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new RemoteError("internal", "Unable to determine file size");
    const name = pa.basename(real);
    const info = mimeForFile(name);
    if ((info.kind === "image" && size > FILE_MAX_BYTES) || (options.maxBytes && size > options.maxBytes)) {
      throw new RemoteError("payload_too_large", "File exceeds the preview size limit");
    }
    const buf = readFdBytes(fd, Math.min(size, FILE_MAX_BYTES));
    if (buf.length !== Math.min(size, FILE_MAX_BYTES) || !samePreviewFile(stat, fs.fstatSync(fd, { bigint: true })) ||
        !samePreviewFile(stat, fs.lstatSync(real, { bigint: true })) ||
        fs.realpathSync.native(root) !== rootReal || fs.realpathSync.native(source) !== real) throw changed();
    if (/\.(?:nd)?jsonl?$/i.test(name) && privateSessionFile(buf)) throw privateFile();
    const base = { name, mimeType: info.mimeType, size, ...(resolvedPath ? { resolvedPath } : {}) };
    if (info.kind === "image") return { ...base, encoding: "base64", data: buf.toString("base64"), truncated: false };
    if (buf.includes(0)) throw new RemoteError("unsupported", "Binary files cannot be previewed");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new RemoteError("unsupported", "Not a UTF-8 text file");
    return { ...base, encoding: "utf8", data, truncated };
  } catch (e) {
    throw fileAccessError(e);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

/** A file or entry image read never silently switches between sealed and
 * plain replies. Bind the exact request, including aliases, before any I/O. */
export function previewReply(command, args, deviceId, required, key, seal) {
  if (!required && !key) {
    if (args?.binding !== undefined) throw new RemoteError("crypto_required", "This computer cannot seal the preview");
    return (data) => data;
  }
  if (!key || !deviceId || typeof args?.binding !== "string" || !/^[a-f0-9]{32}$/.test(args.binding)) {
    throw new RemoteError("crypto_required", "A matching account key and request binding are required");
  }
  if (typeof args.cwd !== "string" || !args.cwd || args.cwd.length > 4096 ||
      (command === "get_image" && (!args.sessionId || !Number.isSafeInteger(args.blockIndex)))) {
    throw new RemoteError("bad_args", "A sealed preview requires an exact target");
  }
  const target = command === "get_file" ? { path: args.path } : { entryId: args.entryId, blockIndex: args.blockIndex };
  const request = {
    type: "file.preview", command, deviceId, sessionId: args.sessionId ?? null,
    cwd: args.cwd, binding: args.binding, ...target,
  };
  return (data) => {
    const body = JSON.stringify({ ...request, data });
    if (Buffer.byteLength(body) > 7 * 1024 * 1024) {
      throw new RemoteError("payload_too_large", "Preview exceeds the sealed size limit");
    }
    return { enc: 1, ct: seal(key, body) };
  };
}

/** The live Pi verifies a switch against the computer's exact published
 * version. Neither endpoint relies on an mtime or a session ID alone. */
export function sessionFileStamp(st) {
  if (!st.isFile()) throw new Error("Not a regular session file");
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.birthtimeNs].join("/");
}

export function sessionContentTag(key, required) {
  return key ? crypto.createHash("sha256").update(key).digest("base64url") : required ? "locked" : "plain";
}

export function sessionFileRevision(file, stamp, contentTag) {
  return crypto.createHash("sha256").update(JSON.stringify([file, stamp, contentTag])).digest("base64url");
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


export function fileReadContext(bridge: any) {
  return {
    deployRoot: bridge.autoProfile?.rootDir,
    envFile: bridge.autoProfile?.envFile,
    agentDir: settingsAgentDir(),
    keyFilePath: bridge.deviceKey?.filePath,
    attachFile: attachStatePath(),
    logFile: LOG_FILE,
  };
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
 *   - Deduplicates locally by (roomId, realPath, file identity and revision) for 4 minutes to avoid re-uploading unchanged files;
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
  if (!bridge || bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms?.has(bridge.roomId)) return true;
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
  if (!bridge) return;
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
  const socket = bridge.ws;
  const generation = bridge.shareGeneration;
  const epoch = bridge.gen;
  const current = () => bridge.authed && bridge.ws === socket && !bridge.shareBlocked &&
    bridge.shareGeneration === generation && bridge.gen === epoch && bridge.roomId === roomId &&
    bridge.cwd === cwd && !isRoomEncryptedOnBridge(bridge);
  const dedupeMap: Map<string, { revision: string; uploadedAt: number }> =
    bridge.prefetchedFiles || (bridge.prefetchedFiles = new Map());

  refs.forEach((rawRef, idx) => {
    const timer = setTimeout(() => {
      if (!current()) return;
      const targetRef = resolveRefWithToolHints(rawRef, toolPaths);
      let real: string;
      let revision: string;
      let context;
      try {
        previewTarget(bridge, { sessionId: roomId, cwd });
        context = { ...fileReadContext(bridge), maxBytes: PREFETCH_MAX_BYTES };
        real = resolveFileInRoot(cwd, targetRef, platform, context);
        const st = fs.lstatSync(real, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n || st.size > PREFETCH_MAX_BYTES) return;
        revision = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join("/");
      } catch {
        return;
      }
      const cacheKey = `${roomId}\0${real}`;
      const now = Date.now();
      const prev = dedupeMap.get(cacheKey);
      if (prev && prev.revision === revision && now - prev.uploadedAt < PREFETCH_DEDUPE_MS) {
        return;
      }
      let file: any;
      try {
        file = readFileInRoot(cwd, targetRef, platform, context);
      } catch {
        return;
      }
      // Re-check connection state after reading from disk.
      if (!current()) return;
      const sent = bridge.send({
        type: "file_cache_put",
        room: roomId,
        cwd,
        path: targetRef,
        ...(file && file.resolvedPath ? { resolvedPath: file.resolvedPath } : {}),
        file,
      });
      if (sent === false) return;
      if (dedupeMap.size >= PREFETCH_LOCAL_CACHE_MAX) {
        const oldestKey = dedupeMap.keys().next().value;
        if (oldestKey !== undefined) dedupeMap.delete(oldestKey);
      }
      dedupeMap.set(cacheKey, { revision, uploadedAt: now });
    }, idx * PREFETCH_STAGGER_MS);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
  });
}

/**
 * Immediately notify the relay to invalidate the 5-minute temporary cache for files modified by local write/edit tools.
 */
export function bridgeInvalidateFileCacheForTool(bridge: any, event: any) {
  if (!bridge || !bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!event || event.isError || isRoomEncryptedOnBridge(bridge)) return;
  try { previewTarget(bridge, { sessionId: bridge.roomId, cwd: bridge.cwd }); } catch { return; }
  const toolName = String(event.toolName || event.name || "").trim().toLowerCase();
  if (!MUTATING_FILE_TOOLS.has(toolName)) return;
  const paths = [
    ...extractToolPathsFromArgs(event.args),
    ...extractToolPathsFromArgs(event.input),
  ];
  if (!paths.length) return;
  const dedupeMap: Map<string, any> | undefined = bridge.prefetchedFiles;
  const platform = bridge.platform || process.platform;
  let invalidate = paths;
  for (const p of paths) {
    try {
      const real = resolveFileInRoot(bridge.cwd, p, platform, { ...fileReadContext(bridge), exactPathOnly: true });
      dedupeMap?.delete(bridge.roomId + "\0" + real);
    } catch {
      // A removed, moved, or private path need not cross the wire.
      // Invalidate the workspace as a whole, including previous aliases.
      dedupeMap?.clear();
      invalidate = [];
      break;
    }
  }
  bridge.send({
    type: "file_cache_invalidate",
    room: bridge.roomId,
    cwd: bridge.cwd,
    paths: invalidate,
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

/** Convert dialog args -> dialog_open frame (observation form). Field rules: protocol/v5.json dialog.observe. */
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
/** Official wire shape of a pi Model object (rpc-commands.md §Model object) plus modelId alias
 *  (existing contract is {provider, modelId, name}; the alias supports both conventions). */
export function toModel(m: any): any {
  if (!m) return null;
  const out: any = {
    id: m.id,
    name: m.name,
    api: m.api,
    provider: m.provider,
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

// Provider failures can echo headers or signed URLs. Filter only the
// diagnostic fields on the wire copy. Never rewrite Pi's session objects,
// user text, model output, or tool data.
function providerDiagnostics(value: any): any {
  if (!value || typeof value !== "object" ||
      (value.errorMessage == null && value.finalError == null)) return value;
  let out = value;
  for (const key of ["errorMessage", "finalError"]) {
    const field = value[key];
    if (field == null) continue;
    const text = typeof field === "string" ? redactDiagText(field) : "Provider error";
    if (field !== text) {
      if (out === value) out = { ...value };
      out[key] = text;
    }
  }
  return out;
}

function projectedAssistant(message: any): any {
  return message?.role === "assistant" ? providerDiagnostics(message) : message;
}

function projectedEntry(entry: any): any {
  if (entry?.type !== "message") return entry;
  const message = projectedAssistant(entry.message);
  return message === entry.message ? entry : { ...entry, message };
}

function stripPartial(event: any): any {
  if (!event || event.type !== "message_update" || !event.assistantMessageEvent) return event;
  const ame = event.assistantMessageEvent;
  const cleanAme: any = {};
  for (const k of Object.keys(ame)) {
    if (k !== "partial") cleanAme[k] = ame[k];
  }
  if (ame.type === "error") {
    if (typeof ame.error === "string") cleanAme.error = redactDiagText(ame.error);
    else if (ame.error) cleanAme.error = providerDiagnostics(ame.error);
  }
  if (ame.type === "done" && ame.message) cleanAme.message = projectedAssistant(ame.message);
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
export function mirrorMessages(branch: any[], ids?: string[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    const before = out.length;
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
    if (ids && out.length > before) ids.push(e.id);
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
  message = projectedAssistant(message);
  const entryId = entry && typeof entry.id === "string" ? entry.id : "";
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  const raw = entryAddressableBlocks(entry);
  if (!raw || message.content !== raw) return message;
  return addressMessageImages(message, entryId);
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
  return shrinkDeep(addressEntryImages(projectedEntry(entry)));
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
    case "auto_retry_start":
    case "auto_retry_end":
    case "session_compact_failed":
    case "compaction_end":
      return capHeavyFields(shrinkDeep(providerDiagnostics(event)), []);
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
      const sm = shrinkDeep(projectedAssistant(m));
      return sm === m ? event : { ...event, message: sm };
    }
    case "entry_appended": {
      // This event carries an entry id: attach entryId/blockIndex before shrinking images.
      const entry = event.entry ? addressEntryImages(projectedEntry(event.entry)) : event.entry;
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
        else if (k === "message") out[k] = shrinkDeep(projectedAssistant(v));
        else if (k === "toolResults") out[k] = shrinkDeep(v);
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
        if ("details" in npr) {
          const chars = safeLen(npr.details);
          if (chars > HEAVY_FIELD_CHARS) npr.details = summarizeField(npr.details, chars);
        }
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

/** Fallback frame when exceeding the per-frame limit: truncate long message strings, error command results, or keep event type only. */
export function oversizeFallback(obj: any, bytes: number): any {
  if (!obj || typeof obj !== "object") return null;
  const mb = (bytes / 1048576).toFixed(1);
  if (obj.type === "command_result") {
    return { type: "command_result", room: obj.room, id: obj.id, ok: false, code: "payload_too_large", error: `Result is too large (${mb} MB, exceeding the ${FRAME_MAX_BYTES / 1048576} MB frame limit). Narrow the scope and retry (e.g. lower limit in get_entries).` };
  }
  if (obj.type === "event" && obj.event && typeof obj.event === "object") {
    const ev = obj.event;
    if (ev.enc === 1 || ev.message?.enc === 1 || ev.assistantMessageEvent?.enc === 1) return null;
    if (ev.message) return { ...obj, event: { type: ev.type, message: compactHistoryMessage(ev.message) } };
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

function queuePreviewText(body: string, limit: number) {
  return body.length > limit ? body.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : body;
}

/** Clip one queue_update body entry without mutating the full mirrored text. */
export function clipQueueBody(body: string): string {
  return queuePreviewText(body, QUEUE_BODY_MAX);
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
  /** Computed once per version of the complete editable text. */
  textHash: string;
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
  /** Local room binding at enqueue time. Never sent to the relay. */
  sessionRevision: number;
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
    out.push({ mimeType, bytes: Buffer.byteLength(img.data, "base64") });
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
    text: queuePreviewText(item.text, REMOTE_QUEUE_WIRE_TEXT_MAX),
    textHash: item.textHash,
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

/** First delivery check. A busy Pi gets more time. An idle Pi without a matching message reports an unknown outcome. */
export const DELIVERY_MAX_WAIT_MS = 10 * 60 * 1000;

/** Remote bash caps: command length / output tail returned / output tail added to model context. */
export const BASH_COMMAND_MAX_CHARS = 16000;

export const BASH_RESULT_MAX_CHARS = 1024 * 1024;

export const BASH_CONTEXT_MAX_CHARS = 100 * 1024;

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

/** Redact sensitive keys recursively.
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

// ================ [source: extension/src/account-keys.ts] ================
/** Device custody is shared by the extension and attach. Keep this module
 * valid JavaScript for the standalone generated computer package. */

export const ACK_WRAP_INFO = "pi-remote-ack-wrap-v1";

/** ACK fingerprint: same digest over raw ACK bytes (used for auth_result.ackFp reconciliation and status display, 16 hex chars). */
export function contentKeyFingerprint(ack) {
  return crypto.createHash("sha256").update(ack).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

export function b64ToBuffer(v) {
  if (typeof v !== "string" || !v) return null;
  try {
    const b = Buffer.from(v, "base64");
    return b.length ? b : null;
  } catch {
    return null;
  }
}

/** Current ACK held locally for an account (only counts when contentKeys decodes to exactly 32 bytes). */
export function heldContentKey(key, accountId) {
  if (!key || !key.contentKeys) return null;
  const buf = b64ToBuffer(key.contentKeys[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** The previous-slot ACK for an account (Phase 4 slice R-1 dual-key
 *  transition storage): the key the current slot displaced most recently.
 *  Same validity bar as heldContentKey -- only exactly 32 bytes counts. */
export function heldPrevContentKey(key, accountId) {
  if (!key || !key.contentKeysPrev) return null;
  const buf = b64ToBuffer(key.contentKeysPrev[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** Only a confirmed rotation can replace a different current key. A
 * conflict leaves both slots intact, including any historical room key. */
function grantPurpose(options) {
  if (options?.purpose === undefined && options?.supersedes === undefined) return "initial";
  return options?.purpose === "rotation" && typeof options.supersedes === "string" &&
    /^[a-f0-9]{16}$/.test(options.supersedes) ? "rotation" : "invalid";
}

export function planContentKeyInstall(currentFp, newFp, options = Object.create(null)) {
  const purpose = grantPurpose(options);
  if (!newFp || purpose === "invalid") return "conflict";
  if (currentFp === newFp) return "noop";
  const allowed = purpose === "rotation" ? currentFp === options.supersedes : !currentFp;
  return allowed ? "current" : "conflict";
}

function rotationData(value) {
  return Buffer.from("pi-remote-ack-rotation-v1:" + value, "utf8");
}

/** Unwrap an ACK grant (§3.2 wrapping format): blob = {nonce, ct}, ct = AES-256-GCM ciphertext || tag.
 *  Returns null if context mismatches (account/fingerprints/peer box pub) or ciphertext is tampered. */
export function unwrapAckGrant(key, accountId, grant, granterFp, granterBoxPubB64) {
  const purpose = grantPurpose(grant);
  if (purpose === "invalid" || !accountId || !/^[a-f0-9]{16}$/.test(granterFp)) return null;
  const nonce = b64ToBuffer(grant && grant.nonce);
  const ct = b64ToBuffer(grant && grant.ct);
  if (!nonce || nonce.length !== 12 || !ct || ct.length !== 48 ||
      nonce.toString("base64") !== grant.nonce || ct.toString("base64") !== grant.ct) return null;
  const granterBoxPubDer = b64ToBuffer(granterBoxPubB64);
  if (!granterBoxPubDer) return null;
  let shared;
  try {
    const pub = crypto.createPublicKey({ key: granterBoxPubDer, format: "der", type: "spki" });
    if (pub.asymmetricKeyType !== "ec" || pub.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(granterFp || "") + ":" + String(key.keyFp), "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", wrapKey, nonce);
    if (purpose === "rotation") decipher.setAAD(rotationData(grant.supersedes));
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
export function wrapAckGrant(key, accountId, ack, recipientFp, recipientBoxPubB64, options = Object.create(null)) {
  const purpose = grantPurpose(options);
  if (purpose === "invalid" || !accountId || !Buffer.isBuffer(ack) || ack.length !== 32) return null;
  if (typeof recipientFp !== "string" || !/^[0-9a-f]{16}$/.test(recipientFp)) return null;
  const recipientBoxPubDer = b64ToBuffer(recipientBoxPubB64);
  if (!recipientBoxPubDer) return null;
  let shared;
  try {
    const pub = crypto.createPublicKey({ key: recipientBoxPubDer, format: "der", type: "spki" });
    const details = pub.asymmetricKeyDetails || {};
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
    if (purpose === "rotation") cipher.setAAD(rotationData(options.supersedes));
    const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()]);
    return { to: recipientFp, nonce: nonce.toString("base64"), ct: ct.toString("base64"),
      ...(purpose === "rotation" && { purpose, supersedes: options.supersedes }) };
  } catch {
    return null;
  }
}

// Pi identities also contain wrapped per-room keys. A large library can
// exceed the ordinary 1 MiB settings limit. Bound reads, use a shared
// interprocess lock and persist only a rechecked, merged document.
const IDENTITY_LIMIT = 16 * 1024 * 1024;
class IdentityError extends Error {
  constructor(code, message) {
    super(message);
    Object.assign(this, { code });
  }
}

export function readIdentityDocument(file, io = fs) {
  const result = readProfileDocument(file, "device identity", io, IdentityError, IDENTITY_LIMIT);
  return result.existed ? result.data : null;
}

function checkIdentity(key, doc) {
  if (!doc || doc.v !== 1 || !key.deviceId || doc.deviceId !== key.deviceId ||
      !key.signPubB64 || doc.sign?.pub !== key.signPubB64 || !key.boxPubB64 || doc.box?.pub !== key.boxPubB64 ||
      [doc.contentKeys, doc.contentKeysPrev, doc.roomKeys].some(v =>
        v !== undefined && (!v || typeof v !== "object" || Array.isArray(v)))) {
    throw new IdentityError("device_mismatch", "The active device identity changed.");
  }
}

function updateIdentity(key, io, apply) {
  const file = key.filePath;
  if (!file) throw new IdentityError("device_mismatch", "The active device identity is unavailable.");
  return editProfileFiles([file], io, IdentityError, tx => {
    const current = tx.read(file, "device identity").data;
    checkIdentity(key, current);
    const next = apply(current);
    if (next !== current) tx.write(file, next);
    return next;
  }, undefined, IDENTITY_LIMIT);
}

function validAccountSlot(data, accountId) {
  const current = heldContentKey(data, accountId);
  if (data.contentKeys && Object.hasOwn(data.contentKeys, accountId) &&
      (!current || current.toString("base64") !== data.contentKeys[accountId])) {
    throw new IdentityError("key_mismatch", "The stored account key is invalid.");
  }
  return current;
}

function syncAccountSlots(key, data, accountId) {
  for (const field of ["contentKeys", "contentKeysPrev"]) {
    const values = { ...key[field] };
    if (data[field] && Object.hasOwn(data[field], accountId)) {
      Object.defineProperty(values, accountId, { value: data[field][accountId], enumerable: true, configurable: true, writable: true });
    } else delete values[accountId];
    key[field] = values;
  }
}

/** An authenticated sibling can receive the grant at the same time or
 * update the shared file first. Re-read the disk slots under the lock.
 * No uncommitted value becomes an authorization report. */
export function installContentKeyInKeyFile(key, accountId, ack, options = Object.create(null), io = fs) {
  if (!accountId || !Buffer.isBuffer(ack) || ack.length !== 32) return { action: "error", saved: false, code: "bad_args" };
  const fp = contentKeyFingerprint(ack);
  let action = "conflict";
  let demotedFp = "";
  try {
    const saved = updateIdentity(key, io, data => {
      const previous = validAccountSlot(data, accountId);
      const currentFp = previous ? contentKeyFingerprint(previous) : null;
      action = planContentKeyInstall(currentFp, fp, options);
      if (action !== "current") return data;
      const next = { ...data, contentKeys: { ...data.contentKeys, [accountId]: ack.toString("base64") } };
      if (previous) {
        demotedFp = currentFp || "";
        next.contentKeysPrev = { ...data.contentKeysPrev, [accountId]: previous.toString("base64") };
      }
      return next;
    });
    syncAccountSlots(key, saved, accountId);
    return { action, saved: action !== "conflict", fp, demotedFp: demotedFp || null };
  } catch (error) {
    return { action: "error", saved: false, code: error?.code || "internal" };
  }
}

/** An explicit local update still requires the expected prior slot. */
export function storeAckInKeyFile(key, accountId, ack, io = fs) {
  const held = heldContentKey(key, accountId);
  const expected = held ? { purpose: "rotation", supersedes: contentKeyFingerprint(held) } : {};
  return installContentKeyInKeyFile(key, accountId, ack, expected, io).saved;
}

export function storeRoomKeyInKeyFile(key, roomId, rckWrap, io = fs) {
  try {
    const saved = updateIdentity(key, io, data => {
      const latest = data.roomKeys?.[roomId];
      if (latest === rckWrap) return data;
      if (latest !== key.roomKeys?.[roomId]) throw new IdentityError("revision_conflict", "The room key changed.");
      return { ...data, roomKeys: { ...data.roomKeys, [roomId]: rckWrap } };
    });
    key.roomKeys = { ...key.roomKeys, [roomId]: saved.roomKeys[roomId] };
    return true;
  } catch { return false; }
}

export function refreshAccountSlots(key, accountId, io = fs) {
  const doc = readIdentityDocument(key.filePath, io);
  checkIdentity(key, doc);
  const current = validAccountSlot(doc, accountId);
  syncAccountSlots(key, doc, accountId);
  return current;
}

/** The relay stamps the sender's active keys and account. Never infer
 * those fields from optional untrusted alternatives in a grant. */
function accountPeer(key, accountId, message) {
  return !!key && !!accountId && message?.accountId === accountId &&
    typeof message.from === "string" && /^[a-f0-9]{16}$/.test(message.from) && message.from !== key.keyFp &&
    typeof message.fromBoxPub === "string" && !!message.fromBoxPub && message.fromBoxPub.length <= 512;
}

export function acceptAccountGrant(key, accountId, message, io = fs) {
  if (!accountPeer(key, accountId, message) || message.to !== key.keyFp ||
      typeof message.nonce !== "string" || message.nonce.length !== 16 ||
      typeof message.ct !== "string" || message.ct.length !== 64) return null;
  const ack = unwrapAckGrant(key, accountId, message, message.from, message.fromBoxPub);
  return ack ? installContentKeyInKeyFile(key, accountId, ack, message, io) : null;
}

export function answerAccountRequest(key, accountId, message, reported, io = fs) {
  if (!reported || !accountPeer(key, accountId, message)) return null;
  let ack;
  try { ack = refreshAccountSlots(key, accountId, io); } catch { return null; }
  if (!ack || contentKeyFingerprint(ack) !== reported) return null;
  return wrapAckGrant(key, accountId, ack, message.from, message.fromBoxPub);
}

/** Watch the directory because an atomic replacement changes the inode.
 * No per-key polling loop. A callback from an ended connection is dropped. */
export function observeIdentityFile(file, changed) {
  if (!file) return null;
  const name = path.basename(file);
  let timer;
  let watch;
  const close = () => {
    clearTimeout(timer);
    try { watch?.close(); } catch {}
    watch = null;
  };
  try {
    watch = fs.watch(path.dirname(file), { persistent: false }, (_event, candidate) => {
      if (!watch || (candidate && candidate !== name)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (watch) changed(); }, 25);
      timer.unref();
    });
    watch.on("error", close);
    return close;
  } catch {
    close();
    return null;
  }
}

// ================ [source: extension/src/crypto.ts] ================
/* ---------------- Device keys & challenge-signature auth (encryption Phase 1, design A §3.1/§3.2/§3.3) ----------------
 * Key mode is an opt-in branch: enabled only when the key file pointed to by PI_REMOTE_DEVICE_KEY_FILE
 * (generated by attach; referenced only by path in .env so key material never enters .env) exists and passes
 * validation. A damaged or differently bound identity blocks the connection.
 * A new or unregistered installation may still use a token. Key file shape (§3.1):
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
 * key mode.
 * Signature input is pinned (§3.3): utf8("pi-remote-auth-v1") || utf8(deviceId) || relayNonce(raw bytes)
 * || clientNonce(raw bytes). The domain separator must never be reused elsewhere.
 * ACK wrapping (§3.2, matching the granter side and verified by tests): ECDH(box priv, granter box pub) ->
 * HKDF-SHA256(ikm=shared secret, salt=utf8(accountId + ":" + granterFp + ":" + ownFp),
 * info=utf8("pi-remote-ack-wrap-v1"), 32B) -> AES-256-GCM(nonce 12B, ct = ciphertext || tag 16B). */

export const DEVICE_KEY_FILE_ENV = "PI_REMOTE_DEVICE_KEY_FILE";

export const AUTH_SIGN_DOMAIN = "pi-remote-auth-v1";

/** auth frame clientNonce length (§3.3: 16B; relay nonce length uses protocol limit authNonceBytes=32). */
export const CLIENT_NONCE_BYTES = 16;

/** Public key fingerprint: matches relay/util.js keyFingerprint (first 8 bytes of SHA-256(pub) as hex,
 *  length governed by protocol limit contentKeyFpChars). Cross-checked by tests. */
export function keyFingerprintHex(pub: any): string {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

/** Key file contents -> key state. An invalid identity cannot authorize a connection.
 *  Beyond shape/algorithm/length, also verifies key pair match: the public key derived from priv must equal pub byte-for-byte. */
export function parseDeviceKeyData(data: any, filePath: string, allowUnregistered = false): { key: any } | { error: string } {
  const fail = (error: string) => ({ error });
  if (!data || typeof data !== "object") return fail("Key file is not a JSON object");
  if (data.v !== 1) return fail("Unsupported key file version");
  const deviceId = data.deviceId;
  if (typeof deviceId !== "string" || (!deviceId && !allowUnregistered) ||
      (deviceId && !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(deviceId))) return fail("Invalid device ID");
  if (!deviceId && [data.contentKeys, data.contentKeysPrev, data.roomKeys].some(map => map && Object.keys(map).length)) {
    return fail("Unregistered identity contains account data");
  }
  if (data.contentKeys != null && (typeof data.contentKeys !== "object" || Array.isArray(data.contentKeys))) {
    return fail("Invalid account key record");
  }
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
    return fail("Unable to import key material");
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
    return fail("Key pair verification failed");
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

/** New installs can choose their single token. A damaged or mismatched
 * bound identity must be repaired before contacting any relay. */
export function loadDeviceKey(env: any = process.env, fsImpl: any = fs): { status: string; key?: any; warning?: string } {
  const file = String((env && env[DEVICE_KEY_FILE_ENV]) || "").trim();
  if (!file) return { status: "none" };
  const blocked = (why: string) => ({
    status: "blocked",
    warning: "Device identity unavailable. " + why + ". Keep a private backup and restore the matching profile or pair again.",
  });
  let data: any;
  try {
    data = readIdentityDocument(file, fsImpl);
    if (!data) return { status: "missing", warning: "The configured identity file is missing. Check the Pi profile." };
  } catch {
    return blocked("The key file is damaged or unreadable");
  }
  const parsed: any = parseDeviceKeyData(data, file, true);
  if (parsed.error) return blocked(parsed.error);
  if (!parsed.key.deviceId) return { status: "unregistered" };
  const envId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (envId && envId !== parsed.key.deviceId) return blocked("The device ID does not match the selected profile");
  return { status: "ok", key: parsed.key };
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

/** Current cwd plus PI_REMOTE_PROJECTS, deduplicated. Used for scoped tools and file access. */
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

/** Human-readable file size for attachment diagnostics. */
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
  if (code === "ENOENT") return new RemoteError("not_found", action + " failed: file not found");
  if (code === "EACCES" || code === "EPERM") return new RemoteError("fs_denied", action + " failed: permission denied");
  if (code === "EISDIR") return new RemoteError("bad_args", action + " failed: target is a directory");
  return new RemoteError("internal", action + " failed: cannot open session");
}

/** Read only the first line (session header) to validate a live Pi session switch. */
export function readSessionHeaderLine(p: string, action: string): any {
  let fd: any = null;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new RemoteError("bad_args", "Session must be a regular file");
    const buf = Buffer.alloc(Math.min(stat.size, 64 * 1024));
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

/** The attach window can narrow previously running terminals. Even an
 * always-online terminal must not bypass a valid device scope. Keep a
 * restrictive policy through a window restart until its replacement is
 * present. Never inherit a different account's or device's window. */
export function sessionProjects(bridge: any, verdict?: any): Map<string, string> | null {
  const env = process.env;
  const window = verdict && verdict.reason !== "always" ? verdict :
    readAttachWindow(attachStatePath(), { ...env, PI_REMOTE_ALWAYS_ONLINE: "0" }, Date.now());
  if (window.reason === "parse" || window.reason === "profile") return new Map();
  const state = window.ok && window.state;
  const profile = JSON.stringify([env.PI_REMOTE_DEVICE_ID, env.PI_REMOTE_RELAY, env.PI_REMOTE_ACCOUNT || "admin"]);
  if (bridge.shareWindow?.profile !== profile) bridge.shareWindow = null;
  if (state && (!env.PI_REMOTE_RELAY || !state.relay || state.relay === env.PI_REMOTE_RELAY) &&
      (!state.accountId || state.accountId === (env.PI_REMOTE_ACCOUNT || "admin"))) {
    const projects = state.sessionAccess === "all" ? null :
      state.sessionAccess === "projects" && Array.isArray(state.projects) ? state.projects : [];
    bridge.shareWindow = { profile, projects };
  }
  const mode = env.PI_REMOTE_SESSION_ACCESS;
  const configured = mode === undefined || mode === "all" ? null :
    mode === "projects" ? String(env.PI_REMOTE_PROJECTS || "").split(";").filter(Boolean) : [];
  const pinned = bridge.shareWindow?.projects ?? null;
  if (!configured && !pinned) return null;
  const projects = pinnedSessionProjects(pinned || configured, bridge.platform, fs);
  if (configured && pinned) {
    const requested = new Set(configured.map(value => sessionProjectKey(value, bridge.platform)));
    for (const key of projects.keys()) if (!requested.has(key)) projects.delete(key);
  }
  return projects;
}

/** Pi can switch its session manager before the new room is bound, for
 * example while awaiting model selection. Never read or act on the new
 * session for the old room. An observed mismatch also retires work queued
 * before a switch that returns to the original room. */
export function checkSessionBinding(bridge: any): boolean {
  const room = bridge.roomId;
  if (!room) return true;
  try {
    const sm = bridge.ctx?.sessionManager;
    const direct = sm?.sessionId;
    const current = sm?.getSessionId?.();
    const header = sm?.getHeader?.()?.id;
    if (direct || current || header) {
      if ((!direct || direct === room) && (!current || current === room) && (!header || header === room)) return true;
    } else {
      // Once Pi has identified a room, losing that identity cannot
      // authorize a different manager. Legacy bindings can use the file.
      if (sm?.sessionFile === room || (!bridge.sessionRevision && typeof sm?.getSessionId !== "function")) return true;
    }
  } catch { /* A retired context can throw from any session getter. */ }
  bridge.sessionRevision = (bridge.sessionRevision || 0) + 1;
  return false;
}

/** Stop before room registration or a remote side effect, including work
 * previously queued on this same Pi process. The local terminal continues. */
export function canShareSession(bridge: any, verdict?: any): boolean {
  const allowed = sessionProjects(bridge, verdict);
  let ok = true;
  if (allowed) {
    try {
      const ctx = bridge.ctx;
      const sm = ctx?.sessionManager;
      const header = sm?.getHeader?.();
      const dirs = [bridge.cwd, ctx?.cwd, sm?.cwd, sm?.getCwd?.(), header?.cwd].filter(Boolean);
      if (!dirs.length && !bridge.roomId) dirs.push(process.cwd());
      ok = dirs.length > 0 && dirs.every(dir => allowed.has(sessionProjectKey(dir, bridge.platform)));
    } catch { ok = false; }
  }
  if (ok) {
    bridge.shareBlocked = false;
    return true;
  }
  if (!bridge.shareBlocked) {
    bridge.shareBlocked = true;
    bridge.shareGeneration = (bridge.shareGeneration || 0) + 1;
    bridge.suspendConnection();
    bridge.closeActiveShell("session_switched");
    bridge.abandonDeliveries("The session is no longer shared.");
    bridge.resetRemoteQueueForSession("The session is no longer shared.", "session_switched", bridge.roomId);
    bridge.pendingMessageReceipts.clear();
    bridge.pendingRemoteEchoes = [];
  }
  return false;
}

/** Validate the requested target, bound room, and current Pi context
 * together. An exact room command can omit its redundant selectors.
 * A mismatch must never pick a different room or the process directory. */
export function previewTarget(bridge: any, args: any): string | null {
  if (!canShareSession(bridge)) throw new RemoteError("cwd_not_allowed", "The workspace is no longer shared");
  const switched = () => new RemoteError("session_switched", "The selected session changed");
  const outside = () => new RemoteError("cwd_not_allowed", "The selected workspace changed");
  try {
    const sm = bridge.ctx?.sessionManager;
    const header = sm?.getHeader?.();
    const expected = bridge.roomId;
    if (args?.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId || args.sessionId !== expected)) {
      throw switched();
    }
    const ids = [sm?.sessionId, sm?.getSessionId?.(), header?.id].filter(Boolean);
    if (expected && ids.some(id => id !== expected)) throw switched();
    const cwd = sm?.getCwd?.() || sm?.cwd || bridge.cwd || bridge.ctx?.cwd || header?.cwd || null;
    const key = (dir: any) => sessionProjectKey(dir, bridge.platform);
    const actual = key(cwd);
    if (args?.cwd !== undefined && (!actual || actual !== key(args.cwd))) throw outside();
    for (const dir of [bridge.cwd, bridge.ctx?.cwd, sm?.cwd, header?.cwd]) {
      if (dir && dir !== cwd && (!actual || key(dir) !== actual)) throw outside();
    }
    return cwd;
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw switched();
  }
}

// ================ [source: extension/src/config-providers.ts] ================
/** File format checks shared by the generated extension and attach kit.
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
  // Pi skips invalid MCP siblings. The MCP writer validates the selected
  // entry and preserves all other definitions, including malformed ones.
  if (key === "mcpServers") return;
  for (const name of Object.keys(entries)) {
    const entry = entries[name];
    if (!profileDictionary(entry)) throw invalid();
    if (entry.models === undefined) continue;
    if (!Array.isArray(entry.models)) throw invalid();
    const ids = new Set();
    for (const model of entry.models) {
      if (!profileDictionary(model) || typeof model.id !== "string" || !model.id || ids.has(model.id)) throw invalid();
      ids.add(model.id);
    }
  }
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

function profileBytes(file, label, io, ErrorType, limit) {
  let st;
  try {
    st = io.lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  }
  if (st.isSymbolicLink()) throw profileIoError(ErrorType, label + " is a symlink; write bridge skipped writing to avoid replacing the link (convert to a regular file or edit manually)");
  if (!st.isFile() || st.nlink !== 1) throw profileIoError(ErrorType, label + " is not a regular file; write bridge skipped writing");
  if (st.size > limit) throw profileIoError(ErrorType, label + " is too large (" + st.size + " bytes); write bridge skipped writing");
  // Read the file we inspected, with a fixed memory bound even if Pi
  // replaces or extends it between the initial lstat and the last byte.
  const changed = () => new ErrorType("revision_conflict", "Configuration changed. Read it again before editing.");
  const match = current => current.isFile() && current.nlink === 1 && current.dev === st.dev && current.ino === st.ino &&
    current.size === st.size && current.ctimeMs === st.ctimeMs && current.mtimeMs === st.mtimeMs;
  let fd;
  try {
    const flags = io.constants.O_RDONLY | (io.constants.O_NOFOLLOW || 0) | (io.constants.O_NONBLOCK || 0);
    fd = io.openSync(file, flags);
    if (!match(io.fstatSync(fd))) throw changed();
    const bytes = Buffer.allocUnsafe(st.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = io.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw changed();
      offset += read;
    }
    if (!match(io.fstatSync(fd)) || !match(io.lstatSync(file))) throw changed();
    return bytes;
  } catch (e) {
    if (e instanceof ErrorType) throw e;
    if (e?.code === "ENOENT" || e?.code === "ELOOP") throw changed();
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  } finally {
    if (fd !== undefined) { try { io.closeSync(fd); } catch {} }
  }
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

export function readProfileDocument(file, label, io, ErrorType, limit = PROFILE_FILE_LIMIT) {
  const bytes = profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType, limit);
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

function acquireProfileLock(file, io, ErrorType) {
  const name = file + ".lock";
  const busy = () => new ErrorType("busy", "Pi configuration is being edited. Try saving again.");
  try {
    io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch (e) { throw profileIoError(ErrorType, "Failed to create settings directory", e); }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      io.mkdirSync(name, { mode: 0o700 });
      const st = io.lstatSync(name);
      if (!st.isDirectory()) throw busy();
      return { name, ino: st.ino, dev: st.dev, birthtimeMs: st.birthtimeMs, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (e?.code !== "EEXIST") throw profileIoError(ErrorType, "Could not lock the Pi configuration", e);
      // Use the longest stale period used by Pi's own auth writer. Always
      // recheck identity. Never follow a link or recursively remove content.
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
      // Never freeze the attach or Pi event loop while an external editor holds a lock.
      throw busy();
    }
  }
  throw busy();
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

function publishProfileFiles(originals, updates, locks, io, ErrorType, validate, limit) {
  const staged = new Map();
  const published = Array(0);
  const verify = (file, expected) => {
    if (!ownsProfileLock(locks.get(file), io)) throw new ErrorType("busy", "Pi configuration is being edited. Try saving again.");
    const bytes = profileBytes(file, "configuration file", io, ErrorType, limit);
    if (bytes === null ? expected !== null : !expected || !bytes.equals(expected)) {
      throw new ErrorType("revision_conflict", "Configuration changed during this edit. Reload it and try again.");
    }
  };
  try {
    validate();
    for (const [file, bytes] of updates) staged.set(file, stageProfileFile(file, bytes, io, ErrorType));
    for (const [file, bytes] of originals) verify(file, bytes);
    for (const [file, tmp] of staged) {
      if (published.length) verify(file, originals.get(file));
      validate();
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
export function editProfileFiles(files, io, ErrorType, change, validate = () => {}, limit = PROFILE_FILE_LIMIT) {
  const locks = new Map();
  const originals = new Map();
  const updates = new Map();
  try {
    for (const file of [...new Set(files)].sort()) locks.set(file, acquireProfileLock(file, io, ErrorType));
    const read = (file, label) => {
      if (!locks.has(file)) throw profileIoError(ErrorType, "Configuration file is not locked");
      if (!originals.has(file)) originals.set(file, profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType, limit));
      const doc = profileDocument(originals.get(file), label, ErrorType);
      checkProfileShape(doc.data, label, ErrorType);
      return doc;
    };
    const write = (file, data) => {
      if (!originals.has(file)) read(file, "configuration file");
      const bytes = Buffer.from(JSON.stringify(data, null, 2) + "\n");
      if (bytes.length > limit) throw profileIoError(ErrorType, "Configuration would exceed the " + (limit / 1048576) + " MiB file limit.");
      updates.set(file, bytes);
      return { bytes: bytes.length };
    };
    const result = change({ read, write });
    if (result && typeof result.then === "function") throw profileIoError(ErrorType, "Configuration change must be synchronous");
    if (updates.size) publishProfileFiles(originals, updates, locks, io, ErrorType, validate, limit);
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

/** The access decision is independent of folder browser configuration.
 * Resolve only trusted, pinned project paths. An unverified session header
 * must never trigger a network drive lookup or resolve an arbitrary link. */
export function sessionProjectKey(raw, platform) {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || /[;\x00-\x1f\x7f]/.test(raw)) return "";
  if (platform === "win32") {
    const text = raw.replace(/\//g, "\\");
    if (!/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(text) || /["&|<>^%?*]/.test(text) ||
        text.split("\\").some(segment => segment.endsWith(".") || segment.endsWith(" "))) return "";
    return path.win32.normalize(text).replace(/\\+$/, "").toLowerCase();
  }
  if (!raw.startsWith("/") || raw.split("/").some(segment => segment === "." || segment === "..")) return "";
  const value = path.posix.normalize(raw).replace(/\/+$/, "") || "/";
  return platform === "darwin" && /^\/(?:tmp|var|etc)(?:$|\/)/.test(value) ? "/private" + value : value;
}

export function pinnedSessionProjects(projects, platform, io) {
  const allowed = new Map();
  if (!Array.isArray(projects)) return allowed;
  for (const project of projects) {
    const key = sessionProjectKey(project, platform);
    if (!key || allowed.has(key)) continue;
    if (platform !== process.platform) { allowed.set(key, project); continue; }
    try {
      const real = io.realpathSync.native(project);
      if (sessionProjectKey(real, platform) === key && io.lstatSync(real).isDirectory()) allowed.set(key, real);
    } catch {}
  }
  return allowed;
}

// ================ [source: extension/src/config-bridge.ts] ================
// Settings mutations are owned by the computer's profile endpoint.
const SETTINGS_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

export function safeReadJsonObjectFile(filePath: string, fileLabel: string = "settings.json", fsImpl: any = fs): { data: any; existed: boolean } {
  return readProfileDocument(filePath, fileLabel, fsImpl, RemoteError);
}

/** Read existing global settings (missing or empty -> {}). Rejects invalid JSON, non-objects, symlinks, and special files. */
export function settingsReadFile(filePath: string, fsImpl: any = fs): { settings: any; existed: boolean } {
  const res = safeReadJsonObjectFile(filePath, "settings.json", fsImpl);
  return { settings: res.data, existed: res.existed };
}

/**
 * Preferences for the next session in this process. A running model lives
 * in ctx.model. The picker and a new session must agree even if another
 * process replaced settings.json with an older modification timestamp.
 */
export function modelPreferences(bridge: any): {
  defaultModel?: { provider: string; id: string };
  defaultThinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
} {
  try {
    const global = settingsReadFile(settingsFilePath());
    let project: any;
    if (bridge.ctx?.isProjectTrusted?.() === true) {
      // Only Pi's trusted host cwd can supply overrides. A session header
      // is a data record, not permission to read a different workspace.
      const cwd = bridge.ctx.cwd;
      if (typeof cwd === "string" && path.isAbsolute(cwd)) {
        const dir = path.join(cwd, ".pi");
        const info = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (info?.isDirectory()) project = settingsReadFile(path.join(dir, "settings.json"));
      }
    }
    const base = global.existed || project?.existed ? global.settings : (bridge.pi?.getSettings?.() ?? {});
    const overrides = project?.settings ?? {};
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const field = (key: string) => text(Object.hasOwn(overrides, key) ? overrides[key] : base[key]);
    const provider = field("defaultProvider");
    const id = field("defaultModel");
    const defaultThinkingLevel = field("defaultThinkingLevel");
    const levels: Record<string, string> = {};
    for (const source of [base.modelThinkingLevels, overrides.modelThinkingLevels]) {
      if (!settingsIsObject(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        if (key.trim() && text(value) && !SETTINGS_FORBIDDEN_KEYS.has(key.trim())) levels[key.trim()] = text(value);
      }
    }
    return {
      ...(provider && id ? { defaultModel: { provider, id } } : {}),
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
      ...(Object.keys(levels).length ? { modelThinkingLevels: levels } : {}),
    };
  } catch {
    // An unreadable profile is not evidence that a particular model is
    // configured. Keep this session's actual running model unchanged.
    return {};
  }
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
  inputStreams: Map<string, number>;
  writing: boolean;
  closed: boolean;
  coalesceText: string;
  coalesceTimer: any;
  flush: () => void;
}

export const SHELL_BUFFER_MAX = 64 * 1024;
export const SHELL_INPUT_MAX_CHARS = PROTOCOL.limits.shellInputChars;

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

/** A reused terminal can be open in several windows. Each open gets
 *  its own sequence. Never carry input to another shell or replay a
 *  chunk after an ambiguous disconnect. Old handles fail closed. */
function openShellStream(state: ActiveShellState, key: Buffer | null, reused: boolean) {
  const inputId = crypto.randomBytes(16).toString("hex");
  while (state.inputStreams.size >= 32) {
    const oldest = state.inputStreams.keys().next().value;
    if (!oldest) break;
    state.inputStreams.delete(oldest);
  }
  state.inputStreams.set(inputId, 1);
  const { id: shellId, outputSeq: seq } = state;
  const result = {
    shellId, inputId, seq, pty: state.pty, shell: state.shell, cwd: state.cwd, cols: state.cols, rows: state.rows, reused,
  };
  return key ? {
    ...result, enc: 1, buffer: "",
    bufferEnc: encryptTextCt(key, JSON.stringify({ type: "shell.buffer", room: state.roomId, shellId, inputId, seq, data: state.buffer })),
  } : { ...result, buffer: state.buffer };
}

function currentShellKey(bridge: any, roomId: string): Buffer | null {
  try { return confirmedRoomKey(bridge, roomId); } catch { return null; }
}

export function bridgeCmdShellOpen(bridge: any, args: any) {
  if (!bridge.roomId) throw new RemoteError("not_ready", "No active session room");
  // Interactive PTY shell is enabled by default for convenience; disable with PI_REMOTE_ALLOW_SHELL=0/false/off/no or PI_REMOTE_DISABLE_SHELL=1
  const allowShellRaw = String(process.env.PI_REMOTE_ALLOW_SHELL || "").trim();
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1" || /^(0|false|off|no)$/i.test(allowShellRaw)) {
    throw new RemoteError("unsupported", "Interactive shell is disabled on this host (remove PI_REMOTE_ALLOW_SHELL=0 / PI_REMOTE_DISABLE_SHELL=1 and restart pi)");
  }
  const roomEncrypted = roomRequiresSealing(bridge, bridge.roomId);
  const key = roomEncrypted ? currentShellKey(bridge, bridge.roomId) : null;
  if (roomEncrypted && (!key || args?.enc !== 1)) {
    throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
  }
  if (!roomEncrypted && args?.enc !== undefined) throw new RemoteError("crypto_required");
  const cols = bridge.clampShellSize(args?.cols, 10, 500, 80);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, 24);
  const reset = !!args?.reset;
  const existing = bridge.activeShell;
  if (!reset && existing && !existing.closed && existing.roomId === bridge.roomId && !!existing.encrypted === roomEncrypted) {
    existing.flush();
    if (existing.cols !== cols || existing.rows !== rows) bridge.resizeShellProc(existing, cols, rows);
    return openShellStream(existing, key, true);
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
    inputStreams: new Map(),
    writing: false,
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
      const current = currentShellKey(bridge, state.roomId);
      if (!current) {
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
              ct: encryptTextCt(current, JSON.stringify({
                type: "shell.output", room: state.roomId, shellId: state.id, seq: state.outputSeq, data: chunk,
              })),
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
      const start = state.buffer.length - SHELL_BUFFER_MAX;
      state.buffer = state.buffer.slice(start + (/[\uDC00-\uDFFF]/.test(state.buffer[start]) ? 1 : 0));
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

  return openShellStream(state, key, false);
}

export function bridgeCmdShellInput(bridge: any, args: any) {
  const state: ActiveShellState | null = bridge.activeShell;
  if (!state || state.closed || state.roomId !== bridge.roomId || args?.shellId !== state.id) {
    throw new RemoteError("not_found", "No active shell session");
  }
  const { shellId, inputId, seq } = args;
  const needsKey = state.encrypted || roomRequiresSealing(bridge, state.roomId);
  let data: unknown;
  if (needsKey) {
    if (!state.encrypted) {
      bridge.closeActiveShell("room_encrypted");
      throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
    }
    const key = currentShellKey(bridge, state.roomId);
    if (!key || args.enc !== 1 || typeof args.ct !== "string" || args.data !== undefined) {
      throw new RemoteError("unsupported", "Encrypted shell requires encrypted input");
    }
    const invalid = () => new RemoteError("bad_args", "Failed to decrypt shell input");
    if (args.ct.length > PROTOCOL.limits.shellPacketCtMax || Object.keys(args).length !== 5) throw invalid();
    const raw = decryptTextCt(key, args.ct);
    if (!raw) throw invalid();
    let body: any;
    try { body = JSON.parse(raw); } catch { throw invalid(); }
    if (body?.type !== "shell.input" || body.room !== state.roomId || body.shellId !== shellId ||
        body.inputId !== inputId || body.seq !== seq || Object.keys(body).length !== 6) throw invalid();
    data = body.data;
  } else {
    if (args.enc !== undefined || Object.keys(args).length !== 4) throw new RemoteError("bad_args");
    data = args.data;
  }
  if (typeof data !== "string" || !data) throw new RemoteError("bad_args");
  if (data.length > SHELL_INPUT_MAX_CHARS) throw new RemoteError("bad_args", "Shell input exceeds maximum chunk size");
  if (!Number.isSafeInteger(seq) || seq < 1 || typeof inputId !== "string" ||
      state.inputStreams.get(inputId) !== seq) throw new RemoteError("session_switched");
  const stdin = state.proc?.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) throw new RemoteError("not_found", "Shell stdin is closed");
  if (state.writing) throw new RemoteError("busy");
  const accepted = { ok: true, shellId, inputId, seq };
  state.inputStreams.set(inputId, seq + 1);
  // Node accepts the bytes even when write returns false. Don't enqueue
  // more while its pipe is blocked, and never retry those same bytes.
  if (stdin.write(data)) return accepted;
  state.writing = true;
  return new Promise((resolve, reject) => {
    const release = () => {
      state.writing = false;
      stdin.off("drain", drain);
      stdin.off("close", closed);
      stdin.off("error", closed);
    };
    const closed = () => { release(); reject(new RemoteError("result_unknown")); };
    const drain = () => {
      if (state.closed || bridge.activeShell !== state) return closed();
      release();
      resolve(accepted);
    };
    stdin.once("drain", drain);
    stdin.once("close", closed);
    stdin.once("error", closed);
  });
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
  return !!(bridge.dialogAnswerEnabled && bridge.dialogGateHasViewers && bridge.roomId &&
    (!roomRequiresSealing(bridge, bridge.roomId) || bridge.dialogSealContext()));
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
  if (!bridge.canRemoteAnswerDirect()) return null;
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
 *  crypto.dialog in auth_result. Without these, private dialogs are
 *  answered locally and the remote side receives no dialog text. */
export function bridgeDialogSealContext(bridge: any): { entry: any; ack: Buffer } | null {
  if (!bridge.relayCaps?.has("crypto.dialog") || bridge.encWriteRejected ||
      (bridge.keyState && bridge.keyState.stage !== "ready") || bridge.keyStaleRooms.has(bridge.roomId)) return null;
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
 *  Only explicitly unencrypted rooms can send plaintext. */
export function bridgeSealInteractionEvent(bridge: any, ev: any): any {
  if (!ev || typeof ev !== "object") return ev;
  const type = ev.type;
  if (type !== "dialog_open" && type !== "ui_prompt_start" && type !== "ui_prompt_end" && type !== "ext_notify") return ev;
  const ctx = bridge.dialogSealContext();
  if (!ctx) return roomRequiresSealing(bridge, bridge.roomId) ? null : ev;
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
  const encrypted = roomRequiresSealing(bridge, bridge.roomId);
  const sealed = msg.valueEnc !== undefined || msg.valuesEnc !== undefined || msg.noteEnc !== undefined;
  if (!encrypted) return sealed ? { ok: false } : { ok: true, msg };
  if (msg.value !== undefined || msg.values !== undefined || msg.note !== undefined) return { ok: false };
  const entry = bridge.dialogSealContext()?.entry;
  if (!entry || !entry.rck) return { ok: false };
  // Confirm/deny use an action only. A textual value or reason must
  // always use the sealed slot, even during a key transition.
  if (!sealed) return { ok: true, msg };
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

/** Return a copy of the running session's policy, including its opaque revision. */
export function bridgeGetApprovalPolicy(bridge: any, args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) {
    throw new RemoteError("bad_args", "Approval settings take an empty query");
  }
  const { revision, scope, allowlist } = bridge.approvalPolicy;
  return { revision, scope, allowlist: [...allowlist] };
}

export function bridgeSetApprovalPolicy(bridge: any, args: any) {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 3 ||
      !Object.hasOwn(args, "expectedRevision") || !Object.hasOwn(args, "scope") || !Object.hasOwn(args, "allowlist") ||
      typeof args.expectedRevision !== "string" || !/^[a-f0-9]{32}$/.test(args.expectedRevision) ||
      !(APPROVAL_SCOPES as readonly string[]).includes(args.scope) ||
      !Array.isArray(args.allowlist) || args.allowlist.length > 64) {
    throw new RemoteError("bad_args", "Save the complete approval policy with its reviewed revision");
  }
  const scope: ApprovalPolicyScope = args.scope;
  const allowlist: string[] = args.allowlist;
  const seen = new Set<string>();
  for (const entry of allowlist) {
    if (typeof entry !== "string" || !entry || entry.length > 160 || entry.trim() !== entry ||
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(entry) || seen.has(entry)) {
      throw new RemoteError("bad_args", "Each approval entry must be a unique single line of 1–160 characters");
    }
    seen.add(entry);
  }
  const prior = bridge.approvalPolicy;
  if (args.expectedRevision !== prior.revision) {
    throw new RemoteError("revision_conflict", "Approval settings changed. Review the current policy before saving.");
  }
  if (scope !== prior.scope || allowlist.length !== prior.allowlist.length ||
      allowlist.some((entry, i) => entry !== prior.allowlist[i])) {
    bridge.replaceApprovalPolicy(scope, allowlist);
  }
  return { ok: true, ...bridgeGetApprovalPolicy(bridge, {}) };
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
  if (!Array.isArray(msg.caps)) {
    bridge.relayCaps = null;
    bridge.relayAuth = null;
    return;
  }
  bridge.relayCaps = new Set(msg.caps.map((c: any) => String(c)));
  bridge.relayAuth = typeof msg.auth === "string" ? msg.auth : null;

}

/** The content key belongs to the authenticated account. A keyless
 * connection stays available only for custody, never plaintext traffic. */
export function bridgeNoteKeyAuthed(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key || !bridge.authed || bridge.relayAuth !== "key") return;
  const accountId = msg.accountId;
  const ws = bridge.ws;
  bridge.keyState ??= { accountId, stage: "waiting", roomId: null, gen: null };
  if (ws && key.filePath && !bridge.stopKeyWatch) {
    bridge.stopKeyWatch = observeIdentityFile(key.filePath, () => {
      if (bridge.ws !== ws || bridge.deviceKey !== key || !bridge.authed || bridge.relayAuth !== "key") return;
      bridgeRefreshAccount(bridge);
    });
  }
  // Directory watches end with the socket. A sibling Pi or attach may
  // have rotated, removed or restored the key while this session was
  // offline. Confirm the latest disk slot before claiming custody.
  let ack;
  try {
    ack = key.filePath ? refreshAccountSlots(key, accountId) : heldContentKey(key, accountId);
  } catch {
    bridge.authFailed = true;
    log("The current identity could not be confirmed. Check the Pi profile and reconnect.");
    bridge.suspendConnection();
    return;
  }
  if (ack) {
    if (msg.ackFp && msg.ackFp !== contentKeyFingerprint(ack)) bridge.noteKeyMismatch("The current device reports a different key");
    bridge.reportAckFp();
    return;
  }
  if (bridge.ackRequestSent) return;
  bridge.ackRequestSent = true;
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
  log("Waiting for the account content key. Open a trusted key holder or restore a backup before sharing this session.");
}

export function bridgeStopKeyWatch(bridge: any) {
  bridge.stopKeyWatch?.();
  bridge.stopKeyWatch = null;
  clearTimeout(bridge.grantRetry);
  bridge.grantRetry = null;
  bridge.keyState = null;
}

export function bridgeReportAckFp(bridge: any) {
  if (!bridge.deviceKey || !bridge.authed || bridge.relayAuth !== "key") return;
  const ack = bridge.accountAck();
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  if (bridge.ackReportedFp === fp) return;
  if (bridge.send({ type: "ack_report", ackFp: fp }, { essential: true }) === false) return;
  bridge.ackReportedFp = fp;
  bridge.ackRequestSent = false;
  if (bridge.keyState?.stage === "waiting" && bridge.contentReady()) bridge.keyState.stage = "loading";
}

function bridgeRefreshAccount(bridge: any) {
  const key = bridge.deviceKey;
  const accountId = bridge.keyState?.accountId || deviceIdentity().accountId;
  const prior = bridge.ackReportedFp;
  let ack;
  try {
    ack = refreshAccountSlots(key, accountId);
  } catch {
    bridge.authFailed = true;
    log("The device identity is unavailable or changed. Check this profile and restart Pi.");
    bridge.suspendConnection();
    return;
  }
  if (!ack) {
    if (prior) {
      // A live socket cannot continue to represent a removed key.
      if (bridge.keyState) bridge.keyState.stage = "waiting";
      bridge.authed = false;
      try { bridge.ws?.close(4001, "Account content key unavailable"); } catch {}
    }
    return;
  }
  if (contentKeyFingerprint(ack) === prior) return;
  bridge.reportAckFp();
  if (!bridge.contentReady() || !bridge.ackReportedFp) return;
  if (!bridge.authReplayDone && bridge.keyState) {
    bridge.onAuthSuccess();
    return;
  }
  if (bridge.keyState?.stage === "stale") {
    bridge.keyState.stage = "probe";
    bridge.requestSync("restored content key", true);
    return;
  }
  bridge.maybeContentBecameReady();
  bridge.sessionChanged();
}

export function bridgeAcceptContentKeyGrant(bridge: any, msg: any, attempt = 0) {
  const key = bridge.deviceKey;
  if (!key || !bridge.authed || bridge.relayAuth !== "key" || bridge.closing) return;
  const accountId = bridge.keyState?.accountId || deviceIdentity().accountId;
  const result = acceptAccountGrant(key, accountId, msg);
  if (!result) return;
  if (!result.saved) {
    if ((result.code === "busy" || result.code === "revision_conflict") && attempt < 3 && !bridge.grantRetry) {
      const socket = bridge.ws;
      bridge.grantRetry = setTimeout(() => {
        bridge.grantRetry = null;
        if (bridge.ws === socket && bridge.deviceKey === key) bridgeAcceptContentKeyGrant(bridge, msg, attempt + 1);
      }, 35 * (attempt + 1));
      bridge.grantRetry.unref?.();
      return;
    }
    if (result.action === "conflict") bridge.noteKeyMismatch("Delivery conflicted with the stored key. Both local slots were kept.");
    else log("The account content key could not be saved. Check this device identity and file permissions, then reconnect.");
    return;
  }
  bridgeRefreshAccount(bridge);
}

/** The relay coalesces a waiting request for the life of the requesting
 * socket. A new connection can legitimately ask our existing session. */
export function bridgeAnswerContentKeyRequest(bridge: any, msg: any) {
  if (!bridge.deviceKey || !bridge.authed || bridge.relayAuth !== "key" || bridge.closing) return;
  const accountId = bridge.keyState?.accountId || deviceIdentity().accountId;
  const grant = answerAccountRequest(bridge.deviceKey, accountId, msg, bridge.ackReportedFp);
  if (grant) bridge.send({ type: "content_key_grant", ...grant }, { essential: true });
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
  const accountId = bridge.keyState?.accountId || deviceIdentity(process.env, bridge.platform).accountId;
  return heldContentKey(bridge.deviceKey, accountId);
}

/** Dual-key candidates for opening wraps (Phase 4 slice R-1): the
 *  account's held ACKs ordered for a room whose meta/keyInfo names
 *  ackFpHint (exact fingerprint first, then the current slot, then the
 *  previous slot). Empty when this bridge holds no usable ACK. */
export function bridgeAccountAckCandidates(bridge: any, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  if (!bridge.deviceKey) return [];
  const accountId = bridge.keyState?.accountId || deviceIdentity(process.env, bridge.platform).accountId;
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

/** An old wrap is evidence that the room already has a key. Neither
 * an ordinary delivery nor creation of a new room key may replace it. */
export function bridgeNoteRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.has(roomId)) {
    bridge.keyStaleRooms.add(roomId);
    log("Room", roomId, "is in key_stale state. Check your account content key backup before reopening the session.");
  }
  if (bridge.activeShell && bridge.activeShell.roomId === roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
}

/** A room leaves key_stale once real key material for it is in hand
 *  (key-file wrap recovered, or the relay wrap adopted). */
export function bridgeClearRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.delete(roomId)) return;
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
 *  exists. A key-authenticated connection waits for confirmation. */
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

/** Resolve an already stored room wrap before declaring anything.
 * Missing local room metadata is common after restoring an installation.
 * Creating a fresh key on the first registration would orphan history. */
export function bridgeConfirmKeyRoom(bridge: any, msg: any): boolean {
  const state = bridge.keyState;
  if (!state) return true;
  if (state.stage === "waiting" || state.roomId !== bridge.roomId || state.gen !== bridge.gen ||
      !bridge.contentReady() || !bridge.ackReportedFp) return false;
  const room = bridge.roomId;
  if (msg.enc === 1) {
    bridge.relayEncRooms.add(room);
    const wrap = msg.keyInfo?.rckWrap;
    if (bridge.roomKeyCache.get(room)?.rckWrap !== wrap) bridge.roomKeyCache.delete(room);
    const entry = wrap && bridge.adoptRoomWrap(room, wrap, msg.keyInfo?.ackFp);
    if (!entry || entry.ackFp !== msg.keyInfo?.ackFp || entry.rckWrap !== wrap ||
        (msg.keyPending === true && state.stage === "declare")) {
      state.stage = "stale";
      bridge.noteRoomKeyStale(room);
      return false;
    }
    if (msg.keyPending === true) {
      state.stage = "declare";
      bridge.plainHistoryRooms.delete(room);
      bridge.requestSync("confirm existing encryption", true);
      return false;
    }
    state.stage = "ready";
    state.active = { socket: bridge.ws, ack: bridge.ackReportedFp, key: new WeakRef(entry), access: bridge.shareGeneration || 0 };
    return true;
  }
  if (msg.historyIncomplete || !Number.isSafeInteger(msg.msgCount) || msg.msgCount < 0 || state.stage === "declare") {
    state.stage = "stale";
    log("Could not verify the room's encryption metadata. Keep this session local until it can be checked.");
    return false;
  }
  if (msg.msgCount || bridge.migrationPending?.roomId === room) {
    state.stage = "migrate";
    bridge.noteRoomCrypto(msg);
    return false;
  }
  // A second registration can declare a room key only for an empty
  // generation. Wait for its confirmation before sending any bodies.
  if (!bridge.ensureRoomKey(room)) {
    state.stage = "stale";
    return false;
  }
  state.stage = "declare";
  bridge.requestSync("initialize encryption", true);
  return false;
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
    return bridge.maybeMigrateRoom(room, msg) || pending;
  }
  return false;
}

/** Offer the full local mirror as one verified replacement. No branch change
 *  occurs: a new epoch would reset the relay before the snapshot arrived.
 *  Defer during live writes and retry a failed offer on the next idle probe. */
export function bridgeMaybeMigrateRoom(bridge: any, room: string, info: any): boolean {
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
    if (bridge.busy) deferMigration(bridge);
    log("Room", room, "has plaintext history pending migration, but live writes are in flight; skipping this round (idle registration/probe will retry)");
    return false;
  }
  if (info?.migrationBlocked || !info?.migrationSource) {
    historyNotice(bridge, "source");
    return true;
  }
  const source: MigrationSource = { ids: [] };
  const L = bridge.mirror(source);
  if (!L?.length) {
    log("Room", room, "migration deferred: no local history available");
    return true; // Never replace a nonempty generation with an empty mirror.
  }
  // Prove the source is represented in the active branch before
  // proposing any replacement. Matching counts alone are insufficient.
  if (!info || info.room !== room || info.historyIncomplete || info.enc ||
      typeof info.rev !== "string" || !/^[0-9a-f]{12}$/.test(info.rev) ||
      !Number.isSafeInteger(info.msgCount) || info.msgCount < 1 || info.msgCount > L.length ||
      typeof info.lastHash !== "string" || typeof info.firstHash !== "string" ||
      !Array.isArray(info.tailHashes) || !info.tailHashes.length ||
      info.tailHashes.length > Math.min(8, info.msgCount) || info.tailHashes.at(-1) !== info.lastHash ||
      info.tailHashes.some((h: unknown) => typeof h !== "string" || !h)) {
    historyNotice(bridge, "conflict");
    return true;
  }
  const anchor = bridge.alignTail(L, info, (m: any) => historyAnchor(m));
  if (anchor < 0) {
    historyNotice(bridge, "conflict");
    return true;
  }
  const entry = bridge.ensureRoomKey(room);
  if (!entry) {
    log("Room", room, "migration skipped: no ACK available to create room key");
    return false;
  }
  if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  prepareMigration(bridge, entry, L, source, info, anchor + 1 - info.msgCount);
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
    bridge.requestSync("recheck original history");
    return;
  }
  if (!bridge.roomKeyCache.has(bridge.roomId)) bridge.requestSync("content-ready", true);
}

/** Never let a coincidentally identical terminal input retire another
 * viewer's echo. Only uncorrelated echoes allow a text fallback. */
export function bridgeConsumeRemoteEcho(bridge: any, userMessage: any, cid?: string): string | null {
  if (!bridge.pendingRemoteEchoes.length) return null;
  const userText = cid ? "" : msgText(userMessage);
  const i = bridge.pendingRemoteEchoes.findIndex((p) => cid ? p.cid === cid : !p.cid && remoteEchoMatchesText(p.text, userText));
  if (i < 0) return null;
  const hit = bridge.pendingRemoteEchoes.splice(i, 1)[0];
  return hit && typeof hit.h === "string" ? hit.h : null;
}

// A 12-byte nonce and 16-byte authentication tag are included in the
// base64 ceiling. Measure serialized UTF-8, including JSON escaping.
const SEALED_STATE_BYTES = Math.floor(PROTOCOL.limits.sealedQueueCtMax / 4) * 3 - 28;

function encryptedQueueFrame(rck: Buffer, room: string, event: any) {
  const { type, rev } = event;
  if (!Number.isSafeInteger(rev) || rev < 0 || !Array.isArray(event.items)) return null;
  // A long item stays editable by id and version. Never drop a later
  // entry to make a previous preview fit. The full-text command still
  // reads the original object in memory.
  let items = event.items.map((item: any) => ({
    ...item,
    images: Array.isArray(item.images) ? item.images.slice(0, 16).map((img: any) => ({
      mimeType: String(img.mimeType || "").slice(0, 100), bytes: img.bytes,
    })) : [],
    ...(item.error && { error: "Message was not injected", code: remoteErrorCode(item) }),
  }));
  let length = 4000;
  for (;;) {
    const text = JSON.stringify({ type, room, rev, items });
    if (Buffer.byteLength(text) <= SEALED_STATE_BYTES) return { type, enc: 1, rev, ct: encryptTextCt(rck, text) };
    if (!length) return null;
    length = Math.floor(length / 2);
    items = items.map((item: any) => {
      if (typeof item.text !== "string" || item.text.length <= length) return item;
      return {
        ...item, text: item.text.slice(0, length).replace(/[\uD800-\uDBFF]$/, ""),
        truncated: true, textLen: item.textLen ?? item.text.length,
      };
    });
  }
}

function encryptedStatusFrame(rck: Buffer, room: string, event: any) {
  const { type, at, tap, switches, statuses, widgets, title, working } = event;
  let text = JSON.stringify({ type, room, statuses: statuses || {}, widgets: widgets || [], title: title ?? null, working: working ?? null });
  if (Buffer.byteLength(text) > SEALED_STATE_BYTES) {
    text = JSON.stringify({ type, room, statuses: {}, widgets: [], title: null, working: null, truncated: true });
  }
  return { type, at, tap, switches, statuses: {}, widgets: [], textEnc: { enc: 1, ct: encryptTextCt(rck, text) } };
}

function eventCounters(event: any, fields: string[]) {
  const out: any = {};
  for (const k of fields) {
    if (Number.isFinite(event[k]) || typeof event[k] === "boolean") out[k] = event[k];
  }
  return out;
}

/** Private tool data frequently lives outside {type:"text"} blocks, in
 * images, provider-specific fields or error details. Seal each whole
 * payload. Only routing and compact terminal metadata remain visible. */
function encryptedToolFrame(rck: Buffer, event: any) {
  const { type, toolCallId, toolName, parentToolCallId } = event;
  const out: any = { type, toolCallId, toolName, parentToolCallId,
    ...eventCounters(event, ["isError", "exit_code", "wall_time_seconds"]) };
  if (event.termStatus === "timeout" || event.termStatus === "aborted") out.termStatus = event.termStatus;
  let budget = Number(PROTOCOL.limits.roomCommandBytes);
  const envelope = (value: any) => {
    let payload = shrinkImagesWithBudget(value);
    if (!fitsHistoryBody(payload, budget)) {
      out.omitted = true;
      payload = value === event.args ? {} : { content: [{ type: "text", text: "…" }], truncated: true };
    }
    const json = JSON.stringify(payload);
    budget -= Buffer.byteLength(json);
    return { enc: 1, ct: encryptTextCt(rck, json) };
  };
  if (event.args && typeof event.args === "object" && !Array.isArray(event.args)) out.args = envelope(event.args);
  if (type === "tool_execution_start") return out;
  const field = type === "tool_execution_update" ? "partialResult" : "result";
  const value = event[field];
  if (typeof value === "string") out[field] = envelope({ content: [{ type: "text", text: value }] });
  else if (value && typeof value === "object") {
    if (Array.isArray(value)) out[field] = envelope({ content: value });
    else {
      // Keep the same projection for tool-private details as before.
      const { details, ...result } = value;
      out[field] = envelope(result);
    }
  }
  return out;
}

/** Seal or strip body-carrying events for the confirmed room. An
 * authoritative message_end supplies all final content. Streaming
 * metadata must never contain the provider's full message or error. */
export function bridgeEncryptEventForRoom(bridge: any, ev: any): any {
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !ev || typeof ev.type !== "string") return ev;
  const rck: Buffer = entry.rck;
  switch (ev.type) {
    case "message_start":
    case "message_end": {
      if (!ev.message || typeof ev.message !== "object") return null;
      const env = sealBody(rck, historyMessage(ev.message));
      if (ev.type === "message_end" && ev.message.role === "user") {
        const cid = validCid(ev.cid);
        const echoH = bridge.consumeRemoteEcho(ev.message, cid);
        if (echoH) env.echoH = echoH;
        if (cid) {
          // Bind the receipt to the exact live ciphertext, separately
          // from the durable Pi body and its stable alignment hash.
          const bodyHash = crypto.createHash("sha256").update(env.ct, "ascii").digest("hex");
          const payload = JSON.stringify({ type: "message.delivery", room: bridge.roomId, cid, bodyHash });
          if (Buffer.byteLength(payload) > PROTOCOL.limits.messageDeliveryBytes) return null;
          const ct = encryptTextCt(rck, payload);
          if (ct.length > PROTOCOL.limits.messageDeliveryCtMax) return null;
          return { type: ev.type, message: env, cid, delivery: { enc: 1, ct } };
        }
      }
      return { type: ev.type, message: env };
    }
    case "message_update": {
      const out: any = { type: ev.type };
      if (ev.stopped === true) out.stopped = true;
      if (ev.usage && typeof ev.usage === "object") {
        out.usage = eventCounters(ev.usage, ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]);
        if (ev.usage.cost) out.usage.cost = eventCounters(ev.usage.cost, ["input", "output", "cacheRead", "cacheWrite", "total"]);
      }
      const a = ev.assistantMessageEvent;
      if (a && typeof a.type === "string") {
        const next: any = { type: a.type };
        if (Number.isSafeInteger(a.contentIndex)) next.contentIndex = a.contentIndex;
        if (typeof a.id === "string") next.id = a.id;
        if (typeof a.toolCallId === "string") next.toolCallId = a.toolCallId;
        if (typeof a.toolName === "string") next.toolName = a.toolName;
        if (["stop", "length", "toolUse", "aborted", "error"].includes(a.reason)) next.reason = a.reason;
        if ((a.type === "text_delta" || a.type === "thinking_delta") && typeof a.delta === "string") {
          next.delta = encryptTextCt(rck, a.delta);
          next.enc = 1;
        } else {
          const text = a.type === "toolcall_end" && a.toolCall && typeof a.toolCall === "object"
            ? JSON.stringify(a.toolCall)
            : typeof a.delta === "string" ? a.delta : a.content;
          if (typeof text === "string") {
            next.ct = encryptTextCt(rck, text);
            next.enc = 1;
          }
        }
        out.assistantMessageEvent = next;
      }
      if (ev.message && typeof ev.message === "object") out.message = sealBody(rck, historyMessage(ev.message));
      return out;
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return encryptedToolFrame(rck, ev);
    case "tool_call": {
      const out: any = { type: "tool_call" };
      if (ev.toolCallId !== undefined) out.toolCallId = ev.toolCallId;
      if (ev.toolName !== undefined) out.toolName = ev.toolName;
      return out;
    }
    case "bash_execution_update": {
      const delta = typeof ev.delta === "string" ? ev.delta : ev.output;
      if (typeof delta !== "string") return null;
      const text = delta.length * 3 > PROTOCOL.limits.roomCommandBytes && Buffer.byteLength(delta) > PROTOCOL.limits.roomCommandBytes ? historyExcerpt(delta) : delta;
      return { type: ev.type, id: ev.id, enc: 1, delta: encryptTextCt(rck, text) };
    }
    case "user_bash":
      return { type: "user_bash", enc: 1 };
    case "before_agent_start":
      return { type: ev.type, ...eventCounters(ev, ["systemPromptChars"]) };
    case "turn_start":
    case "turn_end":
    case "agent_start":
    case "agent_before_settle":
    case "agent_end":
    case "agent_settled":
      return { type: ev.type, ...eventCounters(ev, ["turnIndex", "messageCount", "timestamp", "willRetry", "aborted", "stopped"]) };
    case "session_tree":
      return { type: ev.type, fromExtension: ev.fromExtension === true };
    case "auto_retry_start":
    case "auto_retry_end":
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start":
    case "summarization_retry_finished":
      return { type: ev.type, ...eventCounters(ev, ["attempt", "maxAttempts", "delayMs", "success", "aborted"]) };
    case "session_compact_failed":
    case "extension_error":
    case "mcp_servers_change":
    case "cache_warming_decision":
      return { type: ev.type };
    case "agent_state":
      return { type: ev.type, agents: [] };
    case "ext_status":
      return encryptedStatusFrame(rck, bridge.roomId, ev);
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
    case "remote_queue_state":
      return encryptedQueueFrame(rck, bridge.roomId, ev);
    case "session_before_compact":
    case "compaction_start":
    case "compaction_end": {
      const out: any = { type: ev.type, ...eventCounters(ev, ["aborted", "willRetry", "tokensBefore", "estimatedTokensAfter"]) };
      if (["manual", "threshold", "overflow"].includes(ev.reason)) out.reason = ev.reason;
      if (ev.errorMessage) out.errorMessage = "Compaction failed";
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
      if (["manual", "threshold", "overflow"].includes(ev.reason)) out.reason = ev.reason;
      return out;
    }
    case "dialog_close": {
      const { note, ...close } = ev;
      return close;
    }
    case "remote_message_failed":
      return {
        type: ev.type, enc: 1, code: remoteErrorCode(ev), cid: validCid(ev.cid), at: ev.at,
        h: typeof ev.h === "string" && /^[a-f0-9]{64}$/.test(ev.h) ? ev.h : undefined,
      };
    case "remote_message": {
      const out: any = { type: ev.type, enc: 1, cid: validCid(ev.cid), at: ev.at };
      if (ev.enc === 1 && typeof ev.ct === "string" && typeof ev.h === "string") return { ...out, ct: ev.ct, h: ev.h };
      if (typeof ev.text !== "string") return null;
      return { ...out, ct: encryptTextCt(rck, ev.text), h: remoteHashOf(rck, ev.text) };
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
// Pi calls message_end before its JSONL append. A leaf id is enough to
// notice another extension holding that hook open. Do not inspect the file
// or enumerate entries from the terminal.
function pendingLeaf(bridge: any, room: string) {
  try {
    const sm = bridge.ctx?.sessionManager;
    if (sm?.getSessionId?.() !== room || !sm.getSessionFile?.()) return;
    const id = sm.getLeafId?.();
    return { id: id === null || typeof id === "string" ? id : undefined };
  } catch { /* A switched or reloaded session can retire its context. */ }
}

// Only the device's attach process observes the whole library. A running
// extension can invalidate its own room, without sending a path, title,
// message, deletion, or a partial view of the other workspaces.
export function bridgeSessionChanged(bridge: any, flush = false, write?: "user" | "assistant") {
  if (!bridge.connected || !bridge.authed || bridge.closing || !bridge.roomId) return;
  const { ws, roomId: sessionId, gen } = bridge;
  const leaf = write && pendingLeaf(bridge, sessionId);
  if (write && !leaf) return;
  const { deviceId } = deviceIdentity();
  if (!deviceId) return;
  // Let a quick answer and ordinary tool bursts share the final 40ms
  // notice. A slow reply still exposes the first question promptly.
  const delay = write === "user" ? 250 : write === "assistant" ? 4000 : 40;
  const due = Date.now() + delay;
  const prior = bridge.sessionChange;
  const same = prior && prior.ws === ws && prior.sessionId === sessionId && prior.gen === gen;
  if (prior) {
    if (!flush && same && !prior.waiting && prior.due <= due) {
      // Keep the first deadline, but check the most recent write.
      if (leaf) prior.leaf = leaf;
      return;
    }
    clearTimeout(prior.timer);
    bridge.sessionChange = null;
    if (flush && !same) return;
  }
  const send = () => bridge.send({ type: "session_changed", deviceId, sessionId }, { essential: true });
  if (flush) return send();
  const timer = setTimeout(() => {
    const pending = bridge.sessionChange;
    if (pending?.timer !== timer) return;
    bridge.sessionChange = null;
    if (bridge.ws !== ws || !bridge.connected || !bridge.authed || bridge.closing ||
        bridge.gen !== gen || bridge.roomId !== sessionId) return;
    if (pending.leaf && pending.leaf.id !== undefined) {
      const actual = pendingLeaf(bridge, sessionId);
      if (!actual) return;
      if (actual.id === pending.leaf.id) {
        // Resume once Pi moves on to the next hook. No polling while
        // another extension is waiting for user interaction.
        pending.waiting = true;
        bridge.sessionChange = pending;
        return;
      }
    }
    send();
  }, delay);
  timer.unref?.();
  bridge.sessionChange = { ws, sessionId, gen, timer, due, leaf: leaf ?? (same ? prior.leaf : undefined) };
}

// ================ [source: extension/src/message-preview.ts] ================
// A 3 MiB ASCII record uses about 6 MiB of the viewer's 8 MiB
// transcript window. Leave room for the next reply and its metadata.
const HISTORY_BODY_BYTES = 3 * 1024 * 1024;
const HISTORY_TEXT_CHARS = 256 * 1024;
const HISTORY_MAX_BLOCKS = 2000;
const HISTORY_MAX_IMAGES = 64;

/** Most messages are small. Count a conservative JSON upper bound without
 * encoding twice. A huge string or collection stops the walk early. Only
 * near the limit is a precise UTF-8 measurement needed. */
export function fitsHistoryBody(value: any, budget: number = HISTORY_BODY_BYTES, scan?: { images: boolean }): boolean {
  let upper = 0;
  let lower = 0;
  let nodes = 0;
  function fits(v: any, depth: number): boolean {
    if (depth > 48 || ++nodes > 200000) return false;
    if (typeof v === "string") {
      upper += 3 + v.length * 6;
      return (lower += v.length) <= budget;
    }
    if (!v || typeof v !== "object") {
      upper += 26;
      return typeof v !== "bigint" && typeof v !== "function" && typeof v !== "symbol";
    }
    upper += 3;
    if (Array.isArray(v)) {
      if (v.length > 200000) return false;
      for (let i = 0; i < v.length; i++) if (!fits(v[i], depth + 1)) return false;
      return true;
    }
    if (scan && v.type === "image" && typeof v.data === "string") scan.images = true;
    for (const k in v) {
      if (!Object.hasOwn(v, k)) continue;
      upper += 3 + k.length * 6;
      if ((lower += k.length) > budget || !fits(v[k], depth + 1)) return false;
    }
    return true;
  }
  if (!fits(value, 0)) return false;
  if (upper <= budget) return true;
  const json = JSON.stringify(value);
  return typeof json === "string" && json.length <= budget &&
    (json.length * 3 <= budget || new TextEncoder().encode(json).byteLength <= budget);
}

// A short V8 substring may retain its entire source, even after the message
// is discarded. Copy when that would keep at least twice the visible text.
// A nearly full terminal tail can slide on each delta without an extra copy.
function retainedSlice(text: string, start: number, end: number): string {
  const part = text.slice(start, end);
  return part.length && text.length >= 2 * part.length ? (" " + part).slice(1) : part;
}

export function historyPrefix(text: string, n: number): string {
  if (n <= 0) return "";
  if (n >= text.length) return text;
  const c = text.charCodeAt(n - 1);
  return retainedSlice(text, 0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

export function historySuffix(text: string, n: number): string {
  if (n <= 0) return "";
  if (n >= text.length) return text;
  const start = text.length - n;
  const c = text.charCodeAt(start);
  return retainedSlice(text, c >= 0xdc00 && c <= 0xdfff ? start + 1 : start, text.length);
}

export function historyExcerpt(text: string, budget: number = HISTORY_TEXT_CHARS): string {
  if (text.length <= budget) return text;
  return historyPrefix(text, Math.floor(budget * 0.75)) + "\n…\n" + historySuffix(text, Math.floor(budget / 4));
}

function historyBlockText(block: any): string {
  if (block?.type === "text" && typeof block.text === "string") return block.text;
  if (block?.type === "thinking" && typeof block.thinking === "string") return block.thinking;
  return "";
}

function historyField(target: any, source: any, key: string, max = 1024) {
  const v = source[key];
  if ((typeof v === "string" && v.length <= max) || typeof v === "boolean" || Number.isFinite(v)) target[key] = v;
}

/** Keep tool identities in order, independently of how many text blocks
 * precede them. Never synthesize an image address or incomplete arguments.
 * The text allowance belongs to the entire message, including thinking. */
function historyBlocks(blocks: any[], budget: number): any[] {
  let tools = 0;
  let chars = 0;
  let lastText = -1;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block?.type === "toolCall") tools++;
    const text = historyBlockText(block);
    if (text) { chars += text.length; lastText = i; }
  }
  const out: any[] = [];
  const clipped = chars > budget;
  const head = clipped ? Math.floor(budget * 3 / 4) : chars;
  const tail = clipped ? chars - Math.floor(budget / 4) : chars;
  let offset = 0, images = 0, marker = false, skipped = false;
  for (let i = 0; i < blocks.length && out.length < HISTORY_MAX_BLOCKS; i++) {
    const block = blocks[i];
    if (block?.type === "toolCall") {
      tools--;
      const call: any = { type: "toolCall", arguments: {}, truncated: true };
      historyField(call, block, "id");
      historyField(call, block, "name");
      if (call.id && call.name) out.push(call);
      continue;
    }
    const text = historyBlockText(block);
    const start = offset;
    offset += text.length;
    if (out.length + tools + Number(i < lastText) >= HISTORY_MAX_BLOCKS) {
      if (text) skipped = true;
      continue;
    }
    if (block?.type === "image" && ++images <= HISTORY_MAX_IMAGES) {
      const image: any = { type: "image", data: "", omitted: true };
      historyField(image, block, "mimeType", 128);
      historyField(image, block, "omittedBytes");
      if (typeof block.data === "string" && block.data.length) image.omittedBytes = Math.floor(block.data.length * 3 / 4);
      if (typeof block.entryId === "string" && block.entryId.length <= 256 &&
          Number.isSafeInteger(block.blockIndex) && block.blockIndex >= 0) {
        image.entryId = block.entryId;
        image.blockIndex = block.blockIndex;
      }
      out.push(image);
      continue;
    }
    if (!text) continue;
    let shown = historyPrefix(text, head - start);
    if (skipped && !marker) { shown = "\n…\n" + shown; marker = true; }
    if (clipped && !marker && offset > head) { shown += "\n…\n"; marker = true; }
    if (offset > tail) shown += historySuffix(text, offset - tail);
    if (shown) out.push({ type: block.type, [block.type]: shown });
  }
  return out;
}

/** This is a view of the message, never an edit to the Pi object. Wire
 * markers live inside the authenticated body. Do not trim an envelope. */
export function compactHistoryMessage(message: any, budget: number = HISTORY_TEXT_CHARS): any {
  const out: any = { truncated: true };
  for (const key of ["role", "timestamp", "toolCallId", "toolName", "isError", "stopReason", "customType",
    "display", "exitCode", "cancelled", "provider", "model", "fromId", "tokensBefore", "excludeFromContext"]) {
    historyField(out, message, key);
  }
  if (typeof message.content === "string") out.content = historyExcerpt(message.content, budget);
  else if (Array.isArray(message.content)) out.content = historyBlocks(message.content, budget);
  if (typeof message.summary === "string") out.summary = historyExcerpt(message.summary, budget);
  if (typeof message.output === "string") out.output = historyExcerpt(message.output, budget);
  if (typeof message.command === "string") out.command = historyExcerpt(message.command, 8192);
  if (typeof message.errorMessage === "string") out.errorMessage = historyExcerpt(message.errorMessage, 2048);
  if (message.usage && fitsHistoryBody(message.usage, 8192)) out.usage = message.usage;
  // Pathological identifier or collection sizes still cannot break framing.
  if (!fitsHistoryBody(out)) out.content = [{ type: "text", text: "…" }];
  return out;
}

/** Workstation and viewer share the same display budget. The workstation
 * can apply the image policy before sizing. Already safe messages keep
 * their original identity, without another serialization. */
export function previewHistoryMessage(raw: any, filterImages?: (value: any) => any): any {
  if (!raw || typeof raw !== "object") return raw;
  const blocks = raw?.content;
  let images = 0;
  const tooMany = Array.isArray(blocks) && (blocks.length > HISTORY_MAX_BLOCKS ||
    blocks.length > HISTORY_MAX_IMAGES && blocks.some(block => block?.type === "image" && ++images > HISTORY_MAX_IMAGES));
  const scan = { images: false };
  const fits = !tooMany && fitsHistoryBody(raw, HISTORY_BODY_BYTES, scan);
  // Avoid a second object walk and two WeakSets for normal text.
  if (fits && (!filterImages || !scan.images)) return raw;
  const message = filterImages ? filterImages(raw) : raw;
  if (fits || (!tooMany && raw !== message && fitsHistoryBody(message))) return message;
  return compactHistoryMessage(message);
}

// ================ [source: extension/src/message-view.ts] ================
// A stored record is independent of the browser's display budget. Leave
// space for a complete GCM envelope, base64 expansion and frame metadata.
const COMPLETE_HISTORY_BYTES = Math.floor((FRAME_MAX_BYTES - 128 * 1024) * 3 / 4) - 28;

export function historyMessage(raw: any, complete = false): any {
  if (!complete) return previewHistoryMessage(raw, shrinkImagesWithBudget);
  const body = shrinkImagesWithBudget(raw);
  return fitsHistoryBody(body, COMPLETE_HISTORY_BYTES) ? body : null;
}

// ================ [source: extension/src/room-history.ts] ================
// Keep enough space for the room, base, migration trailer and JSON framing.
const HISTORY_FRAME_BYTES = FRAME_MAX_BYTES - 64 * 1024;

export function historyHash(message: any, rck?: Buffer): string {
  const projected = historyMessage(message);
  return rck ? contentHashOf(rck, projected) : hashOf(projected);
}

export type HistoryAnchor = string | ((expected: string) => boolean);

/** A room can contain both full migrated records and subsequent display
 * projections. Only pay to authenticate a large original when its normal
 * display hash does not match the server's anchor. */
export function historyAnchor(message: any, rck?: Buffer): HistoryAnchor {
  const displayed = historyMessage(message);
  const digest = (value: any) => rck ? contentHashOf(rck, value) : hashOf(value);
  const primary = digest(displayed);
  if (displayed === message || displayed?.truncated !== true) return primary;
  let original: string | undefined;
  return expected => {
    if (primary === expected) return true;
    if (original === undefined) {
      const full = historyMessage(message, true);
      original = full ? digest(full) : "";
    }
    return !!original && original === expected;
  };
}

export function historyMatches(anchor: HistoryAnchor, expected: string) {
  return typeof anchor === "string" ? anchor === expected : anchor(expected);
}

type HistoryPage = { json: string; dropped: number; count: number; lastHash: string };

/** A full snapshot packs the newest items first. An append packs the
 * earliest missing items first. Neither path seals the whole history just
 * to discard most of it. The migration path requires an exact mirror. */
function historyPage(bridge: any, room: string, messages: any[], from: number, stop: number, extra: any,
    allowDrop: boolean, rck?: Buffer): HistoryPage | null {
  const forward = extra.mode === "append";
  const parts: string[] = [];
  let bytes = 0;
  let last: any;
  for (let index = forward ? from : stop - 1; index >= from && index < stop; index += forward ? 1 : -1) {
    const body = historyMessage(messages[index], !forward && !allowDrop);
    if (!body || typeof body.role !== "string" || !body.role || body.role === "system") return null;
    const wire = rck ? sealBody(rck, body) : body;
    const json = JSON.stringify(wire);
    const cost = Buffer.byteLength(json, "utf8") + 1;
    if (bytes + cost > HISTORY_FRAME_BYTES) break;
    bytes += cost;
    if (forward || !parts.length) last = wire;
    parts.push(json);
  }
  if (stop > from && !parts.length) return null;
  const dropped = forward ? 0 : stop - from - parts.length;
  if (dropped && !allowDrop) return null;
  if (!forward) parts.reverse();
  const lastHash = last ? (rck ? last.h : hashOf(last)) : "";
  const head: any = { type: "snapshot", room, busy: bridge.busy, ...extra };
  if (dropped) { head.truncated = true; head.dropped = dropped; }
  if (extra.migration) {
    if (!bridge.migrationPending?.sourceDigest) return null;
    head.migration = { msgCount: parts.length, lastHash, sourceDigest: bridge.migrationPending.sourceDigest };
  }
  const prefix = JSON.stringify(head).slice(0, -1) + ',"messages":[';
  if (Buffer.byteLength(prefix) + bytes + 2 > FRAME_MAX_BYTES) return null;
  return { json: prefix + parts.join(",") + "]}", dropped, count: parts.length, lastHash };
}

export function bridgeSerializeSnapshot(bridge: any, messages: any[], extra: any, allowDrop = false, room?: string, rck?: Buffer, from = 0, stop = messages.length) {
  return historyPage(bridge, room || bridge.roomId, messages, from, stop, extra, allowDrop, rck);
}

type HistoryProgress = {
  socket: any; room: string; gen: number; access: number; key: any;
  ack?: string; wrap?: string; rck?: Buffer;
  epoch: number; rev: string; first: string; last: string; count: number;
  offset: number; stop: number; endHash: string; requestId: string;
  timer?: ReturnType<typeof setTimeout>; again: boolean;
  waiting: Array<{ json: string; essential: boolean; kind: string }>; bytes: number;
};

const historyUploads = new WeakMap<object, HistoryProgress>();
const historyNotices = new WeakMap<object, { at: number; reason: string }>();

export function historyNotice(bridge: any, reason: "busy" | "conflict" | "timeout" | "incomplete" | "overflow" | "snapshot_cap" | "pending_delivery" | "source") {
  const prior = historyNotices.get(bridge);
  const now = Date.now();
  if (prior?.reason === reason && now - prior.at < 30000) return;
  historyNotices.set(bridge, { reason, at: now });
  const explanation = reason === "busy" ? "The relay is still indexing this session." :
    reason === "timeout" ? "The relay did not confirm the last page." :
    reason === "overflow" ? "New messages arrived faster than history could be synchronized." :
    reason === "snapshot_cap" ? "A protected record exceeds the relay's snapshot size limit." :
    reason === "pending_delivery" ? "An earlier remote message has not been confirmed yet." :
    reason === "source" ? "The previous transcript could not be verified against this Pi session." :
    reason === "incomplete" ? "The complete history cannot be transferred within the configured limits." :
    "The local and remote histories no longer line up.";
  const hint = "Pi-Remote: " + explanation + " History sync stopped to preserve existing messages. " +
    (reason === "incomplete" || reason === "snapshot_cap" ? "Check storage limits before reopening this session." :
      "Reopen the session to retry.");
  log(hint);
  bridge.notifySafe?.(bridge.ctx, hint, "warning");
}

function currentHistory(bridge: any, p: HistoryProgress): boolean {
  return !bridge.shareBlocked && !bridge.encWriteRejected && !!bridge.authed && !!bridge.connected &&
    bridge.ws === p.socket && bridge.roomId === p.room && bridge.confirmedRoom === p.room &&
    bridge.gen === p.gen && (bridge.shareGeneration || 0) === p.access &&
    !bridge.keyStaleRooms.has(p.room) && (!bridge.keyState || bridge.keyState.stage === "ready") &&
    bridge.encEntry(p.room) === p.key && p.key?.rck === p.rck && p.key?.ackFp === p.ack &&
    p.key?.rckWrap === p.wrap && canShareSession(bridge);
}

export function historyPending(bridge: any, probe = false): boolean {
  const p = historyUploads.get(bridge);
  if (!p) return false;
  if (probe) p.again = true;
  return true;
}

/** On permission, key, session or socket changes discard queued wire
 * frames. On an alignment conflict only the historical append stops.
 * New live events already sealed for the current room may still flow. */
export function finishHistory(bridge: any, release = false, complete = false) {
  const p = historyUploads.get(bridge);
  if (!p) return;
  historyUploads.delete(bridge);
  if (p.timer) clearTimeout(p.timer);
  if (!release || !currentHistory(bridge, p)) return;
  for (const frame of p.waiting) {
    if (!bridge.sendRaw(frame.json, { essential: frame.essential }, frame.kind) && frame.essential) break;
  }
  if (complete && p.again && currentHistory(bridge, p)) bridge.scheduleProbe(0);
}

/** Only retain serialized timeline events, after encryption. Never hold
 * the mutable Pi objects, transport control traffic or command results. */
export function queueHistoryFrame(bridge: any, kind: string, type: string, json: string, essential: boolean): boolean {
  const p = historyUploads.get(bridge);
  // Keep an on-demand live preview behind the deltas it summarizes.
  // Sending that preview first would duplicate the queued prefix.
  if (!p || (kind !== "state" && kind !== "live_preview_result" &&
      !(kind === "event" && /^(?:message_|remote_message|tool_|turn_|agent_)/.test(type)))) return false;
  if (p.waiting.length >= 256 || (p.bytes += Buffer.byteLength(json)) > FRAME_MAX_BYTES) {
    finishHistory(bridge, true);
    historyNotice(bridge, "overflow");
    return false;
  }
  p.waiting.push({ json, essential, kind });
  return true;
}

function sendHistoryPage(bridge: any, messages: any[], p: HistoryProgress) {
  const from = p.offset + p.count;
  const extra = { mode: "append", base: { count: p.count, hash: p.last, rev: p.rev }, ...(p.key && { enc: 1 }) };
  const page = bridge.serializeSnapshot(messages, extra, false, p.room, p.key?.rck, from, p.stop);
  if (!page?.count || !bridge.sendRaw(page.json, { essential: true }, "snapshot")) {
    finishHistory(bridge, true);
    historyNotice(bridge, "conflict");
    return;
  }
  p.count += page.count;
  p.last = page.lastHash;
  // Normal short appends send one frame without an extra round trip.
  if (p.offset + p.count === p.stop && !p.requestId) return;
  if (!p.requestId) p.endHash = historyHash(messages[p.stop - 1], p.key?.rck);
  p.requestId = crypto.randomBytes(16).toString("hex");
  historyUploads.set(bridge, p);
  p.timer = setTimeout(() => {
    if (historyUploads.get(bridge) !== p) return;
    finishHistory(bridge, true);
    historyNotice(bridge, "timeout");
  }, 10000);
  p.timer.unref?.();
  if (!bridge.send({ type: "sync", room: p.room, requestId: p.requestId }, { essential: true })) {
    finishHistory(bridge, true);
    historyNotice(bridge, "timeout");
  }
}

export function appendHistory(bridge: any, messages: any[], index: number, info: any, key: any) {
  if (index + 1 >= messages.length || historyUploads.has(bridge)) return;
  if (typeof info.rev !== "string" || !/^[0-9a-f]{12}$/.test(info.rev)) return historyNotice(bridge, "conflict");
  sendHistoryPage(bridge, messages, {
    socket: bridge.ws, room: bridge.roomId, gen: bridge.gen, access: bridge.shareGeneration || 0, key,
    rck: key?.rck, ack: key?.ackFp, wrap: key?.rckWrap,
    epoch: info.epoch ?? bridge.gen, rev: info.rev, first: info.firstHash, last: info.lastHash, count: info.msgCount,
    offset: index + 1 - info.msgCount, stop: messages.length, endHash: "", requestId: "",
    again: false, waiting: [], bytes: 0,
  });
}

function matchesHistory(bridge: any, p: HistoryProgress, msg: any): any[] | null {
  if (!currentHistory(bridge, p) || msg.keyPending || msg.historyIncomplete ||
      msg.epoch !== p.epoch || msg.rev !== p.rev || msg.msgCount !== p.count ||
      msg.firstHash !== p.first || msg.lastHash !== p.last || msg.enc !== (p.key ? 1 : 0) ||
      (p.key && (msg.keyInfo?.ackFp !== p.key.ackFp || msg.keyInfo?.rckWrap !== p.key.rckWrap))) return null;
  const tail = msg.tailHashes;
  if (!Array.isArray(tail) || !tail.length || tail.length > Math.min(8, p.count) || tail.at(-1) !== p.last) return null;
  const messages = bridge.mirror();
  if (!messages || messages.length < p.stop) return null;
  const matches = (i: number, expected: string) => historyMatches(historyAnchor(messages[i], p.key?.rck), expected);
  if (!matches(p.offset, p.first) || !matches(p.stop - 1, p.endHash)) return null;
  for (let i = 0; i < tail.length; i++) {
    if (!matches(p.offset + p.count - tail.length + i, tail[i])) return null;
  }
  return messages;
}

/** A sync response is evidence only for the exact outstanding request
 * and branches. An unrelated or late response cannot become a normal
 * registration and trigger a destructive full realignment. */
export function historyResponse(bridge: any, msg: any): boolean {
  const p = historyUploads.get(bridge);
  if (msg.type === "room_registered") {
    if (msg.requestId === undefined) return !!p;
    if (!p || p.requestId !== msg.requestId || p.room !== msg.room) return true;
    if (p.timer) clearTimeout(p.timer);
    try {
      const messages = matchesHistory(bridge, p, msg);
      if (messages) {
        if (p.offset + p.count === p.stop) finishHistory(bridge, true, true);
        else sendHistoryPage(bridge, messages, p);
        return true;
      }
    } catch {}
    finishHistory(bridge, true);
    historyNotice(bridge, "conflict");
    return true;
  }
  if (msg.type === "error" && msg.code === "crypto_required") { finishHistory(bridge); return false; }
  if (p && msg.type === "error" && msg.id === p.requestId && (msg.room === undefined || p.room === msg.room)) {
    finishHistory(bridge, true);
    historyNotice(bridge, msg.code === "busy" ? "busy" : "conflict");
    return true;
  }
  if (!bridge.roomId || msg.room !== bridge.roomId) return false;
  if (msg.type === "snapshot_request" || (msg.type === "error" && msg.code === "history_conflict")) {
    finishHistory(bridge, true);
    historyNotice(bridge, "conflict");
    return true;
  }
  return false;
}

// ================ [source: extension/src/migration-source.ts] ================
type SourceHint = {
  index: number; timestamp?: number | null; truncated?: true;
  omitted?: number[]; unaddressed?: number[];
};

export type SourceProof = {
  hash: ReturnType<typeof crypto.createHash>;
  nonce: string; from: number; length: number; index: number;
  hints: SourceHint[]; hint: number; bytes: number;
};

const sourceNonces = new WeakMap<object, Set<string>>();
const hintFields = new Set(["index", "timestamp", "truncated", "omitted", "unaddressed"]);

function imageOrdinals(indices: any): boolean {
  return indices === undefined || Array.isArray(indices) && indices.length > 0 &&
    indices.every((n, i) => Number.isSafeInteger(n) && n >= 0 && (!i || n > indices[i - 1]));
}

/** Only a new registration can authorize a plaintext source. The nonce
 * binds one comparison to this room and generation. No fingerprints for
 * other branches, or for new messages after the old tail, are sent. */
export function migrationSourceProof(bridge: any, info: any, from: number): SourceProof | null {
  const source = info?.migrationSource;
  if (!bridge.ws || info?.migrationBlocked || !source || typeof source !== "object" ||
      Object.keys(source).length !== 5 || source.rev !== info.rev || source.seq !== info.seq ||
      !Number.isSafeInteger(source.seq) || source.seq < 0 || source.count !== info.msgCount ||
      !Number.isSafeInteger(source.count) || source.count < 1 || source.count > PROTOCOL.limits.migrationMaxMessages ||
      !Number.isSafeInteger(from) || from < 0 || typeof source.nonce !== "string" || !/^[0-9a-f]{32}$/.test(source.nonce) ||
      !Array.isArray(source.hints) || source.hints.length > source.count ||
      Buffer.byteLength(JSON.stringify(source.hints)) > PROTOCOL.limits.migrationHintBytes) return null;
  let prior = -1;
  for (const hint of source.hints) {
    if (!hint || typeof hint !== "object" || !Number.isSafeInteger(hint.index) || hint.index <= prior ||
        hint.index >= source.count || Object.keys(hint).some(k => !hintFields.has(k)) ||
        (hint.timestamp != null && (!Number.isSafeInteger(hint.timestamp) || hint.timestamp < 0)) ||
        (hint.truncated !== undefined && hint.truncated !== true) ||
        !imageOrdinals(hint.omitted) || !imageOrdinals(hint.unaddressed)) return null;
    prior = hint.index;
  }
  let seen = sourceNonces.get(bridge.ws);
  if (!seen) sourceNonces.set(bridge.ws, seen = new Set());
  if (seen.has(source.nonce)) return null;
  seen.add(source.nonce);
  const hash = crypto.createHash("sha256").update("pi-remote-migration-source-v1\n" +
    info.room + "\n" + source.rev + "\n" + source.nonce + "\n");
  return { hash, nonce: source.nonce, from, length: source.count, index: 0, hints: source.hints, hint: 0, bytes: 0 };
}

/** Restore the *old comparison view* without changing an image or the
 * address sealed for the new room. A snapshot could have omitted more
 * images than a single event, and an event sent before Pi persisted its
 * entry could lack a location. Never drop a supplied old address, assume
 * an image size or trust a remotely supplied image/address. */
function sourceImages(message: any, hint: SourceHint, entryId?: string): any {
  const omitted = hint.omitted || [], unaddressed = hint.unaddressed || [];
  if (!omitted.length && !unaddressed.length) return message;
  const copy = structuredClone(message);
  const top = new Set(Array.isArray(copy.content) ? copy.content : []);
  const stack = [copy];
  let image = 0, skip = 0, remove = 0;
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) stack.push(item[i]);
    } else if (item.type === "image" && typeof item.data === "string") {
      if (image === omitted[skip]) {
        skip++;
        if (item.data.length) {
          item.omittedBytes = Math.floor(item.data.length * 3 / 4);
          item.data = "";
          item.omitted = true;
        }
      }
      if (image === unaddressed[remove]) {
        remove++;
        if (entryId && item.entryId === entryId && Number.isSafeInteger(item.blockIndex) &&
            item.blockIndex >= 0 && top.has(item)) {
          delete item.entryId;
          delete item.blockIndex;
        }
      }
      image++;
    } else {
      const keys = Object.keys(item).sort();
      for (let i = keys.length - 1; i >= 0; i--) stack.push(item[keys[i]]);
    }
  }
  return skip === omitted.length && remove === unaddressed.length ? copy : null;
}

/** The digest covers the exact old records, including non-text fields.
 * Hints select established Pi transport projections. They do not modify
 * the source or provide substitute material for the encrypted candidate. */
export function addMigrationSource(proof: SourceProof, raw: any, entryId?: string): boolean {
  const index = proof.index, hint = proof.hints[proof.hint]?.index === index ? proof.hints[proof.hint++] : null;
  const complete = historyMessage(raw, true);
  if (!complete || index >= proof.length) return false;
  let message = complete;
  if (hint) {
    if (hint.truncated) message = historyMessage(raw);
    if (hint.timestamp !== undefined) {
      if (!["custom", "branchSummary", "compactionSummary"].includes(message.role)) return false;
      message = { ...message };
      if (hint.timestamp === null) delete message.timestamp;
      else message.timestamp = hint.timestamp;
    }
    message = sourceImages(message, hint, entryId);
    if (!message) return false;
  }
  const json = canonicalJsonOf(message);
  proof.hash.update(json).update("\n");
  proof.bytes += Buffer.byteLength(json);
  proof.index++;
  return true;
}

// ================ [source: extension/src/room-migration.ts] ================
export type MigrationSource = { branch?: any[]; ids: string[] };
type PendingRecord = { source: WeakRef<object>; json: string; hash: string };
type MigrationTransfer = {
  room: string; socket: any; gen: number; access: number; account: string; device: string;
  id: string; baseRev: string; key: WeakRef<object>; manager: WeakRef<object>;
  leaf: WeakRef<object>; count: number; ids: string[];
  index: number; landed: number; bytes: number; lastHash: string; ready: boolean;
  proof?: SourceProof; next?: PendingRecord; timer?: ReturnType<typeof setTimeout>;
};
const migrationTransfers = new WeakMap<object, MigrationTransfer>();
const deferredMigrations = new WeakMap<object, { socket: any; room: string; gen: number }>();
const migrationTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
const MIGRATION_CHUNK_BYTES = 2 * 1024 * 1024;
const MIGRATION_CHUNK_ROWS = 2048;

function releaseMigration(bridge: any, job: MigrationTransfer) {
  if (job.timer) clearTimeout(job.timer);
  migrationTransfers.delete(bridge);
  job.next = undefined;
}

/** Staged pages have no authority outside this exact registration. No
 * transfer or queued ciphertext is carried over to a new connection. */
export function discardMigration(bridge: any, notify = false) {
  clearTimeout(migrationTimers.get(bridge));
  migrationTimers.delete(bridge);
  deferredMigrations.delete(bridge);
  if (bridge.migrationPending && bridge.keyState) bridge.keyState.active = undefined;
  const job = migrationTransfers.get(bridge);
  if (job) {
    releaseMigration(bridge, job);
    if (notify && job.landed && bridge.ws === job.socket && bridge.connected && bridge.authed) {
      bridge.send({ type: "migration_cancel", room: job.room, id: job.id }, { essential: true });
    }
  }
  bridge.migrationPending = null;
  bridge.migrationTrailerSent = false;
}

function stopMigration(bridge: any, reason: "incomplete" | "conflict" | "timeout" | "source") {
  discardMigration(bridge, true);
  historyNotice(bridge, reason);
}

function migrationContext(bridge: any, job: MigrationTransfer) {
  const state = bridge.keyState, key = job.key.deref() as any;
  if (bridge.roomId !== job.room || bridge.confirmedRoom !== job.room || bridge.ws !== job.socket ||
      !bridge.authed || !bridge.connected || bridge.encWriteRejected || bridge.gen !== job.gen ||
      state?.stage !== "migrate" || state.roomId !== job.room || state.gen !== job.gen ||
      bridge.deviceKey?.deviceId !== job.device || state.accountId !== job.account ||
      !key || bridge.roomKeyCache.get(job.room) !== key || bridge.ackReportedFp !== key.ackFp ||
      !bridge.contentReady() || !bridge.plainHistoryRooms.has(job.room) ||
      (bridge.shareGeneration || 0) !== job.access || bridge.shareBlocked || !canShareSession(bridge)) return null;
  const sm: any = job.manager.deref(), leaf: any = job.leaf.deref();
  if (!sm || !leaf || bridge.ctx?.sessionManager !== sm || sm.getSessionId() !== job.room) return null;
  const current = sm.getLeafEntry(), count = sm.getEntryCount();
  if (!current || !Number.isSafeInteger(count) || count < job.count) return null;
  // Pi's log is append-only. The selected source remains valid as long
  // as newly appended turns descend from its original leaf. New messages
  // are synchronized separately after the whole migration commits.
  let cursor = current, delta = count - job.count;
  while (cursor && cursor !== leaf && delta-- > 0 && validBranchId(cursor.parentId)) cursor = sm.getEntry(cursor.parentId);
  if (cursor !== leaf) return null;
  if (current !== leaf) {
    job.leaf = new WeakRef(current);
    bridge.migrationPending.needsSync = true;
  }
  job.count = count;
  return { sm, key };
}

/** Keep just one sealed lookahead record for a page boundary, never
 * plaintext or an array of uncommitted Pi messages between receipts. */
function migrationRecord(sm: any, key: any, job: MigrationTransfer, index: number): PendingRecord | null {
  const entry = sm.getEntry(job.ids[index]);
  if (!entry || entry.id !== job.ids[index]) return null;
  if (job.next) {
    const saved = job.next;
    job.next = undefined;
    return saved.source.deref() === entry ? saved : null;
  }
  const [raw] = mirrorMessages([entry]);
  if (!raw) return null;
  const complete = historyMessage(raw, true);
  if (!complete) return null;
  const envelope = sealBody(key.rck, complete);
  return { source: new WeakRef(entry), json: JSON.stringify(envelope), hash: envelope.h };
}

function sendMigrationPage(bridge: any, job: MigrationTransfer) {
  if (migrationTransfers.get(bridge) !== job || !job.ready || bridge.busy) return;
  job.ready = false;
  try {
    const context = migrationContext(bridge, job);
    if (!context) return stopMigration(bridge, "conflict");
    const { sm, key } = context;
    if (job.proof && !continueSourceProof(bridge, job, sm)) return;
    if (!bridge.migrationPending?.sourceDigest) return stopMigration(bridge, "source");
    const index = job.index + 1, from = job.landed, total = job.ids.length;
    if (index >= PROTOCOL.limits.migrationMaxPages || from >= total) return stopMigration(bridge, "incomplete");
    const parts: string[] = [];
    let bytes = 0, lastHash = "";
    for (let i = from; i < total && parts.length < MIGRATION_CHUNK_ROWS; i++) {
      const record = migrationRecord(sm, key, job, i);
      if (!record) return stopMigration(bridge, "incomplete");
      const size = Buffer.byteLength(record.json) + 1;
      if (parts.length && bytes + size > MIGRATION_CHUNK_BYTES) { job.next = record; break; }
      parts.push(record.json);
      lastHash = record.hash;
      bytes += size;
      if (bytes >= MIGRATION_CHUNK_BYTES) break;
    }
    const final = from + parts.length === total;
    const header = {
      type: "snapshot", room: job.room, busy: false, enc: 1, ackFp: key.ackFp, rckWrap: key.rckWrap,
      migration: { id: job.id, baseRev: job.baseRev, index, from, total, lastHash, final,
        sourceDigest: bridge.migrationPending.sourceDigest },
    };
    const prefix = JSON.stringify(header).slice(0, -1) + ',"messages":[';
    bytes += Buffer.byteLength(prefix) + 2;
    if (!parts.length || bytes > PROTOCOL.limits.migrationPageBytes ||
        job.bytes + bytes > PROTOCOL.limits.migrationMaxBytes) return stopMigration(bridge, "incomplete");
    job.index = index;
    job.landed = from + parts.length;
    job.bytes += bytes;
    job.lastHash = lastHash;
    Object.assign(bridge.migrationPending, { id: job.id, msgCount: total, lastHash });
    bridge.migrationTrailerSent = true;
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (migrationTransfers.get(bridge) === job) stopMigration(bridge, "timeout");
    }, PROTOCOL.limits.migrationIdleMs - 5000);
    job.timer.unref?.();
    if (!bridge.sendRaw(prefix + parts.join(",") + "]}", { essential: true }, "snapshot") &&
        migrationTransfers.get(bridge) === job) stopMigration(bridge, "conflict");
  } catch {
    if (migrationTransfers.get(bridge) === job) stopMigration(bridge, "conflict");
  }
}

export function startMigrationPages(bridge: any, key: any, total: number, source?: MigrationSource, proof?: SourceProof): boolean {
  const state = bridge.keyState, sm = bridge.ctx?.sessionManager;
  if (state?.stage !== "migrate" || !source || !source.branch?.length || !total ||
      total > PROTOCOL.limits.migrationMaxMessages || source.ids.length !== total ||
      !source.ids.every(validBranchId) || typeof sm?.getEntry !== "function" ||
      typeof sm.getEntryCount !== "function" || typeof sm.getLeafEntry !== "function" ||
      typeof sm.getSessionId !== "function" || bridge.busy || migrationTransfers.has(bridge)) return false;
  const leaf = sm.getLeafEntry(), count = sm.getEntryCount();
  if (!leaf || source.branch.at(-1) !== leaf || !Number.isSafeInteger(count) || count < total) return false;
  const job: MigrationTransfer = {
    room: bridge.roomId, socket: bridge.ws, gen: bridge.gen, access: bridge.shareGeneration || 0,
    account: state.accountId, device: bridge.deviceKey.deviceId,
    id: crypto.randomBytes(16).toString("hex"), baseRev: bridge.migrationPending.baseRev,
    key: new WeakRef(key), manager: new WeakRef(sm), leaf: new WeakRef(leaf), count, ids: source.ids,
    index: -1, landed: 0, bytes: 0, lastHash: "", ready: true, proof,
  };
  migrationTransfers.set(bridge, job);
  if (proof) {
    // Hold business frames and ordinary probes while the active source
    // is checked, exactly as while awaiting an encrypted page receipt.
    bridge.migrationTrailerSent = true;
    job.timer = setTimeout(() => {
      if (migrationTransfers.get(bridge) === job) stopMigration(bridge, "timeout");
    }, PROTOCOL.limits.migrationIdleMs - 5000);
    job.timer.unref?.();
    yieldSourceProof(bridge, job);
  } else sendMigrationPage(bridge, job);
  return true;
}

export function deferMigration(bridge: any) {
  deferredMigrations.set(bridge, { socket: bridge.ws, room: bridge.roomId, gen: bridge.gen });
}

/** If Pi was already generating when the owner first registered, the
 * old challenge can expire while the user is waiting. Request a fresh
 * source once Pi becomes idle, without an interval or a blind retry. */
export function resumeMigration(bridge: any) {
  const job = migrationTransfers.get(bridge);
  if (job?.ready && !bridge.busy) sendMigrationPage(bridge, job);
  const deferred = deferredMigrations.get(bridge);
  if (!deferred || bridge.busy) return;
  deferredMigrations.delete(bridge);
  if (!job && bridge.keyState?.stage === "migrate" && !bridge.migrationPending &&
      bridge.roomId === deferred.room && bridge.ws === deferred.socket && bridge.gen === deferred.gen &&
      bridge.plainHistoryRooms.has(deferred.room)) bridge.requestSync("idle migration");
}

/** A single-frame replacement needs a deadline too. Otherwise a lost
 * final receipt can hold all subsequent traffic indefinitely. */
export function watchSingleMigration(bridge: any) {
  clearTimeout(migrationTimers.get(bridge));
  const current = bridge.migrationPending;
  const timer = setTimeout(() => {
    if (migrationTimers.get(bridge) !== timer) return;
    migrationTimers.delete(bridge);
    if (bridge.migrationPending === current && bridge.migrationTrailerSent) stopMigration(bridge, "timeout");
  }, PROTOCOL.limits.migrationIdleMs - 5000);
  timer.unref?.();
  migrationTimers.set(bridge, timer);
}

/** A progress receipt never activates a room. Each next page requires
 * a matching id, position, count and last hash from the current owner. */
export function migrationResponse(bridge: any, msg: any): boolean {
  const job = migrationTransfers.get(bridge);
  if (msg.type === "migration_progress") {
    if (!job || job.proof || msg.room !== job.room || msg.id !== job.id) return true;
    if (Number.isSafeInteger(msg.index) && msg.index < job.index) return true;
    if (job.landed === job.ids.length || msg.index !== job.index ||
        msg.landed !== job.landed || msg.lastHash !== job.lastHash) {
      stopMigration(bridge, "conflict");
      return true;
    }
    job.ready = true;
    resumeMigration(bridge);
    return true;
  }
  if (msg.type === "migration_result") {
    if (!job) {
      if (msg.id !== undefined || msg.room !== bridge.roomId) return true;
      clearTimeout(migrationTimers.get(bridge));
      migrationTimers.delete(bridge);
      return false;
    }
    if (job.proof || msg.room !== job.room || msg.id !== job.id) return true;
    if (msg.ok !== false && (msg.ok !== true || job.landed !== job.ids.length ||
        msg.msgCount !== job.landed || msg.lastHash !== job.lastHash)) {
      stopMigration(bridge, "conflict");
      return true;
    }
    releaseMigration(bridge, job);
    return false; // The normal final receipt updates the room state.
  }
  if (job && msg.type === "room_registered" && msg.room === job.room) {
    if (msg.epoch !== undefined && msg.epoch !== job.gen) return true;
    if (msg.rev !== job.baseRev || msg.enc || msg.historyIncomplete ||
        msg.migrationSource?.nonce !== bridge.migrationPending?.sourceNonce) stopMigration(bridge, "conflict");
    return true;
  }
  if (job && msg.type === "error" && msg.code === "crypto_required") discardMigration(bridge);
  return false;
}

/** Traverse large sources with a bounded amount of work per event loop
 * turn. A job retains ids and the incremental hash, never the branch.
 * The first and last positions are relative to the previous transcript. */
function advanceSourceProof(proof: SourceProof, ids: string[], get: (index: number) => any) {
  const chunk = proof.index + 512, budget = proof.bytes + 1024 * 1024;
  do {
    const index = proof.from + proof.index;
    const message = get(index);
    if (!message || !addMigrationSource(proof, message, ids[index])) return false;
  } while (proof.index < proof.length && proof.index < chunk && proof.bytes < budget);
  return true;
}

function yieldSourceProof(bridge: any, job: MigrationTransfer) {
  job.ready = false;
  setImmediate(() => {
    if (migrationTransfers.get(bridge) !== job) return;
    job.ready = true;
    resumeMigration(bridge);
  });
}

function continueSourceProof(bridge: any, job: MigrationTransfer, sm: any): boolean {
  const proof = job.proof!;
  if (!advanceSourceProof(proof, job.ids, i => {
    const entry = sm.getEntry(job.ids[i]);
    return entry && entry.id === job.ids[i] && mirrorMessages([entry])[0];
  })) {
    stopMigration(bridge, "incomplete");
    return false;
  }
  if (proof.index < proof.length) {
    yieldSourceProof(bridge, job);
    return false;
  }
  bridge.migrationPending.sourceDigest = proof.hash.digest("hex");
  job.proof = undefined;
  // The complete body cannot fit in one base64-encoded frame. Avoid
  // encrypting the most recent 12 MiB only to discard and repeat it.
  if (proof.bytes > PROTOCOL.limits.migrationPageBytes * 3 / 4) return true;
  const entries = job.ids.map(id => sm.getEntry(id));
  if (entries.some((entry, i) => !entry || entry.id !== job.ids[i])) {
    stopMigration(bridge, "source");
    return false;
  }
  const messages = mirrorMessages(entries);
  if (messages.length !== job.ids.length) {
    stopMigration(bridge, "source");
    return false;
  }
  releaseMigration(bridge, job);
  bridge.migrationTrailerSent = false;
  bridge.pushSnapshot("migration", messages, job.room, { ids: job.ids, branch: [sm.getLeafEntry()] });
  return false;
}

export function prepareMigration(bridge: any, key: any, messages: any[], source: MigrationSource, info: any, from: number) {
  try {
    deferredMigrations.delete(bridge);
    const proof = migrationSourceProof(bridge, info, from);
    if (!proof || from + proof.length > messages.length) return historyNotice(bridge, "source");
    if (messages.length > PROTOCOL.limits.migrationMaxMessages ||
        !advanceSourceProof(proof, source.ids, i => messages[i])) return historyNotice(bridge, "incomplete");
    bridge.migrationPending = { roomId: info.room, baseRev: info.rev, sourceNonce: proof.nonce };
    bridge.migrationTrailerSent = false;
    if (proof.index < proof.length) {
      if (!startMigrationPages(bridge, key, messages.length, source, proof)) stopMigration(bridge, "incomplete");
      return;
    }
    bridge.migrationPending.sourceDigest = proof.hash.digest("hex");
    bridge.pushSnapshot("migration", messages, info.room, source);
  } catch {
    stopMigration(bridge, "source");
  }
}

// ================ [source: extension/src/branch-history.ts] ================
const BRANCH_PAGE_ROWS = 60;
const BRANCH_SOFT_BYTES = 1024 * 1024;
const BRANCH_HARD_BYTES = 4 * BRANCH_SOFT_BYTES;
const BRANCH_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const BRANCH_KINDS = new Set(["user", "assistant", "summary", "bash", "custom"]);
type BranchHint = { kind: string; text: string; timestamp?: number };

export function validBranchId(id: unknown): id is string {
  return typeof id === "string" && BRANCH_ID.test(id);
}

function branchHint(value: any): value is BranchHint {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(k => k === "kind" || k === "text" || k === "timestamp") &&
    BRANCH_KINDS.has(value.kind) && typeof value.text === "string" && value.text.length <= 80 &&
    (value.timestamp === undefined || (Number.isSafeInteger(value.timestamp) && value.timestamp > 0));
}

function branchMessageKind(entry: any): string {
  if (entry.type === "custom_message") return entry.display === false ? "" : "custom";
  if (entry.type === "compaction" || entry.type === "branch_summary" && entry.summary) return "summary";
  const m = entry.type === "message" ? entry.message : !entry.type ? entry : null;
  if (!m || typeof m.role !== "string" || !m.role || m.role === "system" ||
      m.role === "custom" && m.display === false) return "";
  switch (m.role) {
    case "toolResult": return "result";
    case "user": case "assistant": return m.role;
    case "compactionSummary": case "branchSummary": return "summary";
    case "bashExecution": return "bash";
    default: return "custom";
  }
}

/** Use the same projected AgentMessage as live updates. Matching is
 * intentionally strict. Ambiguous starts require a fresh snapshot. */
function branchMatches(entry: any, hint: BranchHint): boolean {
  const value = entry.type === "message" ? entry.message : entry;
  if (hint.timestamp !== undefined) {
    const time = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : value.timestamp;
    if (time !== hint.timestamp) return false;
  }
  const [raw] = mirrorMessages([entry]);
  if (!raw) return false;
  const message = historyMessage(raw);
  let text = "";
  if (hint.kind === "summary") text = message.summary || "";
  else if (hint.kind === "bash") text = message.command || "";
  else {
    const blocks: any[] = Array.isArray(message.content) ? message.content : [];
    text = typeof message.content === "string" ? message.content :
      blocks.filter(b => b?.type === "text" && typeof b.text === "string" && b.text).map(b => b.text).join("\n");
    if (hint.kind === "assistant") {
      text += "\u0001" + blocks.filter(b => b?.type === "toolCall" && typeof b.name === "string" && b.name).map(b => b.name).join(",");
    }
  }
  return typeof text === "string" && text.replace(/\s+/g, " ").trim().slice(0, 80) === hint.text;
}

export type BranchProof = {
  manager: WeakRef<object>;
  leaf?: WeakRef<object>;
  socket?: WeakRef<object>;
  room: string;
  generation: number;
  access: number;
  account?: string;
  device?: string;
  auth?: string;
  ack?: string;
  count: number;
  revision: string;
  positions: Map<string, WeakRef<object>>;
};
const branchProofs = new WeakMap<object, BranchProof>();

/** Pi entries are append-only. Keep only bounded weak identities for
 * validated page starts. A new writer, leaf or permission check invalidates
 * them. A caller's arbitrary entry id never grants access to a side branch. */
export function clearBranchProof(bridge: any) {
  bridge.branchSummaryRequest?.abort();
  branchProofs.delete(bridge);
}

export function activeBranchProof(bridge: any, sm: any, allowEmpty = false): BranchProof | null {
  if (typeof sm.getLeafEntry !== "function" || typeof sm.getEntryCount !== "function" ||
      typeof sm.getEntry !== "function") return null;
  const leaf = sm.getLeafEntry(), count = sm.getEntryCount();
  if ((!allowEmpty && !leaf) || (leaf && !validBranchId(leaf.id)) ||
      !Number.isSafeInteger(count) || count < (leaf ? 1 : 0)) throw new RemoteError("stale_cursor");
  return bindBranchProof(bridge, sm, { count, leaf, get: id => sm.getEntry(id) });
}

/** A read cursor survives an append if all new entries descend directly
 * from the preceding leaf. A tree operation still sees a fresh proof
 * object after every append, so its write revision always changes. */
function bindBranchProof(bridge: any, sm: any, reader: BranchSource): BranchProof {
  const { count, leaf } = reader;
  const socket = bridge.ws || undefined;
  const old = branchProofs.get(bridge);
  const account = bridge.keyState?.accountId, device = bridge.deviceKey?.deviceId;
  const auth = bridge.relayAuth, ack = bridge.ackReportedFp;
  let extended: BranchProof | undefined;
  if (old && old.room === bridge.roomId && old.generation === bridge.gen && old.access === bridge.shareGeneration &&
      old.account === account && old.device === device && old.auth === auth && old.ack === ack &&
      old.socket?.deref() === socket && old.manager.deref() === sm) {
    const previous = old.leaf?.deref();
    if (old.count === count && (leaf ? previous === leaf : !old.leaf)) return old;
    if (previous && leaf && count > old.count) {
      let row = leaf;
      for (let remaining = count - old.count; row && remaining > 0; remaining--) row = branchParent(reader, row);
      if (row === previous) extended = old;
    }
  }
  const next: BranchProof = {
    manager: new WeakRef(sm), leaf: leaf ? new WeakRef(leaf) : undefined, generation: bridge.gen, access: bridge.shareGeneration,
    room: bridge.roomId, socket: socket && new WeakRef(socket), count, account, device, auth, ack,
    revision: extended?.revision ?? crypto.randomBytes(16).toString("hex"),
    positions: extended?.positions ?? new Map(),
  };
  branchProofs.set(bridge, next);
  return next;
}

function rememberBranchStart(proof: BranchProof | null, entry: any) {
  if (!proof || !entry) return;
  proof.positions.delete(entry.id);
  if (proof.positions.size >= 32) proof.positions.delete(proof.positions.keys().next().value!);
  proof.positions.set(entry.id, new WeakRef(entry));
}

type BranchSource = { count: number; leaf: any; get: (id: string) => any };

function openBranch(sm: any, proof: BranchProof | null): BranchSource {
  if (proof) return { count: proof.count, leaf: proof.leaf?.deref(), get: id => sm.getEntry(id) };
  const entries = sm.getBranch?.();
  if (!Array.isArray(entries)) throw new RemoteError("not_ready");
  const byId = new Map<string, any>();
  let previous: any;
  for (const e of entries) {
    if (!validBranchId(e?.id) || byId.has(e.id) || (e.parentId ?? null) !== (previous?.id ?? null)) {
      throw new RemoteError("stale_cursor");
    }
    byId.set(e.id, e);
    previous = e;
  }
  return { count: byId.size, leaf: previous, get: id => byId.get(id) };
}

function branchParent(reader: BranchSource, current: any) {
  const id = current.parentId;
  if (id == null) return null;
  if (!validBranchId(id)) throw new RemoteError("stale_cursor");
  const parent = reader.get(id);
  if (parent?.id !== id) throw new RemoteError("stale_cursor");
  return parent;
}

/** Look for exactly one contiguous match on the live path. The ring
 * holds at most ten entry references regardless of the size of the
 * session. Check a timestamp before considering any message text. */
function branchStart(reader: BranchSource, proof: BranchProof | null, args: any, atEnd = false) {
  const head: BranchHint[] = args.head || [];
  const known = proof?.positions.get(args.beforeEntryId)?.deref();
  if (known && known === reader.get(args.beforeEntryId)) return known;
  const pivot = Math.max(0, head.findIndex(h => h.timestamp !== undefined));
  const ring: any[] = new Array(head.length);
  const ends: any[] | null = atEnd ? new Array(head.length) : null;
  let end: any;
  let slot = 0, found: any, visible = 0, visited = 0;
  const matches = (n: number) => {
    const candidate = ring[(slot + n) % head.length];
    return branchMessageKind(candidate) === head[n].kind && branchMatches(candidate, head[n]);
  };
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    // The count bounds even malformed sessions with circular parent links.
    if (++visited > reader.count || !validBranchId(row.id)) throw new RemoteError("stale_cursor");
    if (ends && !end) end = row;
    const kind = branchMessageKind(row);
    if (!kind || kind === "result") continue;
    if (!head.length) {
      if (row.id !== args.beforeEntryId) continue;
    } else {
      slot = slot ? slot - 1 : head.length - 1;
      ring[slot] = row;
      if (ends) { ends[slot] = end; end = undefined; }
      if (++visible < head.length || !matches(pivot)) continue;
      let n = 0;
      while (n < head.length && (n === pivot || matches(n))) n++;
      if (n !== head.length) continue;
    }
    if (found) throw new RemoteError("stale_cursor");
    found = ends ? ends[(slot + head.length - 1) % head.length] : row;
  }
  if (!found) throw new RemoteError("stale_cursor");
  return found;
}

/** Only materialize the requested window. One extra visible entry
 * distinguishes the final page from one with earlier messages. */
function branchWindow(reader: BranchSource, before: any, limit: number) {
  const entries = [before], positions = [0];
  const seen = new Set([before.id]);
  let earlier = false;
  for (let row = branchParent(reader, before); row; row = branchParent(reader, row)) {
    if (seen.has(row.id)) throw new RemoteError("stale_cursor");
    seen.add(row.id);
    if (entries.length >= 65536) {
      if (positions.length === 1) throw new RemoteError("payload_too_large");
      earlier = true;
      break;
    }
    const kind = branchMessageKind(row);
    if (kind && kind !== "result") {
      if (positions.length > limit) { earlier = true; break; }
      positions.push(entries.length);
    }
    entries.push(row);
  }
  const last = entries.length - 1;
  return {
    branch: entries.reverse(), positions: positions.reverse().map(i => last - i),
    anchor: positions.length - 1, earlier,
  };
}

function branchGroup(entries: any[], start: number, stop: number, budget: number, compact = false) {
  const items: any[] = [];
  let bytes = 0;
  const perMessage = Math.min(256 * 1024, Math.max(128, Math.floor(BRANCH_SOFT_BYTES / (6 * (stop - start)))));
  for (let i = start; i < stop; i++) {
    const entry = entries[i];
    const row: any = { id: entry.id, parentId: entry.parentId ?? null, type: "meta" };
    if (branchMessageKind(entry)) {
      const [raw] = mirrorMessages([entry]);
      if (!raw) throw new RemoteError("stale_cursor");
      row.type = "message";
      row.message = compact && !fitsHistoryBody(raw, perMessage) ? compactHistoryMessage(raw, perMessage) : historyMessage(raw);
    }
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > budget) return null;
    items.push(row);
  }
  return { bytes, items };
}

/** The cursor is an exclusive visible entry. A page never splits an
 * assistant call from its results. Only a single oversized group may go
 * beyond the soft budget, still below the sealed command response limit. */
export function readBranchHistory(bridge: any, args: any) {
  const newer = args.view === "newer", limit = args.limit;
  const position = newer ? "afterEntryId" : "beforeEntryId", hints = newer ? "tail" : "head";
  const revision = args.branchRevision, head = args[hints];
  if (!validBranchId(args.sessionId) || (!newer && args.view !== "history") ||
      Object.keys(args).some(k => !["view", "sessionId", hints, position, "limit", "branchRevision"].includes(k)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > BRANCH_PAGE_ROWS ||
      (revision !== undefined && (typeof revision !== "string" || !/^[0-9a-f]{32}$/.test(revision))) ||
      (head !== undefined ? !Array.isArray(head) || !head.length || head.length > 10 ||
       !head.every(branchHint) || args[position] !== undefined : !validBranchId(args[position]) || revision === undefined)) {
    throw new RemoteError("bad_args");
  }
  previewTarget(bridge, { sessionId: args.sessionId });
  const sm = bridge.ctx?.sessionManager;
  if (!sm) throw new RemoteError("not_ready");
  const indexed = activeBranchProof(bridge, sm);
  const reader = openBranch(sm, indexed);
  if (!reader.leaf) throw new RemoteError("stale_cursor");
  const proof = indexed ?? bindBranchProof(bridge, sm, reader);
  if (revision !== undefined && proof.revision !== revision) throw new RemoteError("stale_cursor");
  if (newer) return newerBranchPage(reader, proof, args);
  const before = branchStart(reader, proof, args);
  const { branch, positions, anchor, earlier } = branchWindow(reader, before, limit);
  const groups: any[][] = [];
  let bytes = 1024; // page header and JSON brackets
  let start = anchor;
  for (; start && anchor - start < limit; start--) {
    const first = positions[start - 1], stop = positions[start];
    const room = (groups.length ? BRANCH_SOFT_BYTES : BRANCH_HARD_BYTES) - bytes;
    if (room < 64) break;
    let group = branchGroup(branch, first, stop, room);
    if (!group && !groups.length) group = branchGroup(branch, first, stop, room, true);
    if (!group) {
      if (!groups.length) throw new RemoteError("payload_too_large");
      break;
    }
    groups.push(group.items);
    bytes += group.bytes;
  }
  const entries = groups.reverse().flat();
  if (entries.length) rememberBranchStart(proof, branch[positions[start]]);
  const reachedRoot = start === 0 && !earlier;
  return {
    view: "history", sessionId: args.sessionId, branchRevision: proof.revision,
    beforeEntryId: before.id, anchorParentId: before.parentId ?? null,
    oldestEntryId: entries[0]?.id ?? null, reachedRoot, limited: !reachedRoot, entries,
  };
}

/** Find the end of the selected committed turn on the live path. An
 * offset from the end of a trimmed browser window is not a stable turn. */
export function resolveBranchTurn(sm: any, proof: BranchProof, head: any[]) {
  if (!Array.isArray(head) || !head.length || head.length > 10 || !head.every(branchHint)) throw new RemoteError("bad_args");
  const reader = openBranch(sm, proof);
  const target = branchStart(reader, proof, { head });
  let latest = true, entryId = "", fallback = "";
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    const role = row.type === "message" && row.message?.role;
    if (!fallback) fallback = row.id;
    if (!entryId && (role === "user" || role === "assistant" || role === "toolResult" || role === "bashExecution")) entryId = row.id;
    if (row.id === target.id) return { entryId: entryId || fallback, isLatest: latest };
    if (role === "user") { latest = false; entryId = ""; fallback = ""; }
  }
  throw new RemoteError("stale_cursor");
}

type NewerGroup = { end: any; length: number };

/** Walk back from the selected leaf, keeping only the last physical
 * entry and length of the nearest requested groups. No whole-branch
 * materialization, no side-tree traversal and no textual projection of
 * entries outside the requested page. */
function newerBranchPage(reader: BranchSource, proof: BranchProof, args: any) {
  const { limit, tail } = args;
  const after = tail ? branchStart(reader, null, { head: tail }, true).id : args.afterEntryId;
  const ring: NewerGroup[] = [];
  let visible = 0, visited = 0, length = 0, found = false, end: any;
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    if (++visited > reader.count || !validBranchId(row.id)) throw new RemoteError("stale_cursor");
    if (row.id === after) { found = true; break; }
    if (!length) end = row;
    length++;
    const kind = branchMessageKind(row);
    if (!kind || kind === "result") continue;
    const group = ring[visible % limit] ??= { length: 0, end: null };
    group.length = length;
    group.end = end;
    length = 0;
    visible++;
  }
  if (!found || (tail && length)) throw new RemoteError("stale_cursor");
  const entries: any[] = [];
  const seen = new Set([after]);
  let bytes = 1024;
  const append = (group: NewerGroup) => {
    if (entries.length + group.length > 65535) return false;
    const remaining = (entries.length ? BRANCH_SOFT_BYTES : BRANCH_HARD_BYTES) - bytes;
    if (remaining < 64) return false;
    const block: any[] = new Array(group.length);
    let row = group.end;
    for (let i = group.length - 1; i >= 0; i--) {
      if (!row || seen.has(row.id)) throw new RemoteError("stale_cursor");
      seen.add(row.id);
      block[i] = row;
      if (i) row = branchParent(reader, row);
    }
    if (block[0].parentId !== (entries.at(-1)?.id ?? after)) throw new RemoteError("stale_cursor");
    let next = branchGroup(block, 0, block.length, remaining);
    if (!next && !entries.length) next = branchGroup(block, 0, block.length, remaining, true);
    if (!next) return false;
    for (const item of next.items) entries.push(item);
    bytes += next.bytes;
    return true;
  };
  // New tool results or hidden metadata may have landed since a prior
  // page ended at the then-current leaf. Keep these links with their
  // previous owner. An initial tail match already includes those links.
  if (length && !append({ end, length })) throw new RemoteError("payload_too_large");
  for (let n = 0; n < Math.min(visible, limit); n++) {
    if (!append(ring[(visible - 1 - n) % limit])) {
      if (!entries.length) throw new RemoteError("payload_too_large");
      break;
    }
  }
  const newestEntryId = entries.at(-1)?.id ?? null;
  const leafId = reader.leaf.id;
  const reachedLeaf = (newestEntryId ?? after) === leafId;
  return {
    view: "newer", sessionId: args.sessionId, branchRevision: proof.revision, afterEntryId: after,
    leafId, newestEntryId, reachedLeaf, limited: !reachedLeaf, entries,
  };
}

// ================ [source: extension/src/session-tree.ts] ================
const TREE_HIDDEN = new Set(["label", "context_edit", "custom", "model_change", "thinking_level_change", "session_info"]);
const TREE_MODES = new Set(["default", "no-tools", "user-only", "labeled-only", "all"]);
const TREE_ACTIVE = 1, TREE_EXTRA = 2, TREE_TOOL = 4, TREE_USER = 8, TREE_MARKED = 16, TREE_FORK = 32;
type TreeWindow = { mode: string; activeOnly: boolean; positions: Uint32Array; total: number; focus: number };
type TreeLayout = { ids: string[]; flags: Uint8Array; depths: Uint32Array; window?: TreeWindow };
type TreeVersion = { revision: string; proof: BranchProof; layout?: TreeLayout };
const treeVersions = new WeakMap<BranchProof, TreeVersion>();

function treeVersion(bridge: any, sessionId: string, expected?: string) {
  if (!validBranchId(sessionId) || (expected !== undefined &&
      (typeof expected !== "string" || !/^[0-9a-f]{32}$/.test(expected)))) throw new RemoteError("bad_args");
  previewTarget(bridge, { sessionId });
  const sm = bridge.ctx?.sessionManager;
  const proof = sm && activeBranchProof(bridge, sm, true);
  if (!proof) throw new RemoteError("not_ready");
  let version = treeVersions.get(proof);
  if (expected && version?.revision !== expected) throw new RemoteError("stale_cursor");
  if (!version) {
    version = { revision: crypto.randomBytes(16).toString("hex"), proof };
    treeVersions.set(proof, version);
  }
  return { sm, version, leafId: sm.getLeafEntry()?.id ?? null };
}

export function checkTreeAction(bridge: any, kind: string, args: any) {
  if (kind !== "fork" && kind !== "clone" && kind !== "navigate_tree") return;
  if (args?.sessionId === undefined && args?.ifRevision === undefined) return;
  if (args?.ifRevision === undefined || (kind === "fork" && !validBranchId(args.entryId)) ||
      (kind === "navigate_tree" && !validBranchId(args.targetId))) throw new RemoteError("bad_args");
  treeVersion(bridge, args.sessionId, args.ifRevision);
  if (!bridge.isIdleNow()) throw new RemoteError("busy");
}

/** A preview is never a draft. Read just its prefix, including leading
 * whitespace handling, without joining a multi-megabyte tool result. */
function treePrefix(text: string, limit: number) {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

function treePreview(entry: any): string {
  const value = entry.type === "message" ? entry.message : entry;
  if (!value || value.role === "system" || value.display === false) return "";
  let source: any;
  if (entry.type === "branch_summary" || entry.type === "compaction") source = value.summary;
  else if (entry.type === "message" && value.role === "bashExecution") source = value.command;
  else if (entry.type === "message" || entry.type === "custom_message") source = value.content;
  if (typeof source === "string") return treePrefix(source.trimStart(), 120).trimEnd();
  if (!Array.isArray(source)) return "";
  let text = "";
  for (const block of source) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const part = text ? block.text : block.text.trimStart();
    if (text) text += "\n";
    text += treePrefix(part, 121 - text.length);
    if (text.length >= 120) break;
  }
  return treePrefix(text, 120).trimEnd();
}

/** Preserve Pi's oldest-first sibling order, increasing presentation
 * depth at branch points only. The steady-state index contains ids and
 * numbers. It retains neither the Pi nodes, message text nor labels. */
function indexSessionTree(sm: any, version: TreeVersion, leafId: string | null): TreeLayout {
  if (version.layout) return version.layout;
  const all = sm.getEntries?.();
  if (!Array.isArray(all)) throw new RemoteError("not_ready");
  const n = all.length;
  if (n !== version.proof.count) throw new RemoteError("stale_cursor");
  const ids: string[] = [], flags = new Uint8Array(n), depths = new Uint32Array(n);
  const add = (entry: any, depth: number, active: boolean) => {
    if (entry.type === "usage" || entry.type === "custom_message" && entry.display === false ||
        entry.type === "message" && (entry.message?.role === "system" ||
          entry.message?.role === "custom" && entry.message?.display === false)) return;
    const role = entry.type === "message" && entry.message?.role;
    let tag = active ? TREE_ACTIVE : 0;
    if (TREE_HIDDEN.has(entry.type)) tag |= TREE_EXTRA;
    if (role === "toolResult") tag |= TREE_TOOL;
    if (role === "user") {
      tag |= TREE_USER;
      if (active && treePreview(entry)) tag |= TREE_FORK;
    }
    if (typeof sm.getLabel?.(entry.id) === "string") tag |= TREE_MARKED;
    flags[ids.length] = tag;
    depths[ids.length] = depth;
    ids.push(entry.id);
  };
  let linear = true, leaf = -1;
  for (let i = 0; i < n; i++) {
    const e = all[i];
    if (!validBranchId(e?.id) || (e.parentId != null && !validBranchId(e.parentId))) throw new RemoteError("stale_cursor");
    if ((e.parentId ?? null) !== (all[i - 1]?.id ?? null)) linear = false;
    if (e.id === leafId) leaf = i;
  }
  if (leafId && leaf < 0) throw new RemoteError("stale_cursor");
  if (linear) {
    for (let i = 0; i < n; i++) add(all[i], 0, i <= leaf);
  } else {
    const byId = new Map<string, number>();
    for (let i = 0; i < n; i++) byId.set(all[i].id, i);
    if (byId.size !== n) throw new RemoteError("stale_cursor");
    // The common single-child case needs no per-node child arrays.
    const only = new Int32Array(n).fill(-1), active = new Uint8Array(n);
    const forks = new Map<number, number[]>();
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
      const parent = byId.get(all[i].parentId);
      if (parent === undefined) stack.push(i);
      else if (only[parent] === -1) only[parent] = i;
      else {
        const siblings = forks.get(parent);
        if (siblings) siblings.push(i);
        else forks.set(parent, [only[parent], i]);
      }
    }
    for (let i = leaf; i >= 0; i = byId.get(all[i].parentId) ?? -1) {
      if (active[i]) throw new RemoteError("stale_cursor");
      active[i] = 1;
    }
    const level = new Uint32Array(n);
    const time = (i: number) => typeof all[i].timestamp === "number" ? all[i].timestamp : Date.parse(all[i].timestamp);
    stack.reverse();
    let visited = 0;
    while (stack.length) {
      const i = stack.pop()!;
      add(all[i], level[i], !!active[i]);
      visited++;
      const siblings = forks.get(i);
      if (siblings) {
        siblings.sort((a, b) => time(a) - time(b));
        for (let j = siblings.length - 1; j >= 0; j--) {
          level[siblings[j]] = level[i] + 1;
          stack.push(siblings[j]);
        }
      } else if (only[i] >= 0) {
        level[only[i]] = level[i];
        stack.push(only[i]);
      }
    }
    if (visited !== n) throw new RemoteError("stale_cursor");
  }
  const layout = { ids, flags, depths };
  if (n <= 200000) version.layout = layout;
  return layout;
}

function treeRow(sm: any, layout: TreeLayout, i: number) {
  const id = layout.ids[i], entry = sm.getEntry(id);
  if (!entry || entry.id !== id) throw new RemoteError("stale_cursor");
  const preview = treePreview(entry), label = sm.getLabel?.(id);
  const type = typeof entry.type === "string" ? treePrefix(entry.type, 64) : "other";
  const role = type === "message" ? entry.message?.role : undefined;
  return {
    id, parentId: entry.parentId ?? null, entryType: type, depth: layout.depths[i],
    onPath: !!(layout.flags[i] & TREE_ACTIVE),
    ...(typeof role === "string" && role && { role: treePrefix(role, 64) }),
    ...(typeof label === "string" && { label: treePrefix(label, 256) }),
    ...(preview && { preview }),
  };
}

function selectTreeRows(sm: any, layout: TreeLayout, mode: string, activeOnly: boolean, query: string) {
  if (!query && layout.window?.mode === mode && layout.window.activeOnly === activeOnly) return layout.window;
  const words = query ? query.toLowerCase().split(/\s+/) : [];
  const positions = new Uint32Array(layout.ids.length);
  let total = 0, focus = -1;
  for (let i = 0; i < layout.ids.length; i++) {
    const tag = layout.flags[i];
    if ((activeOnly && !(tag & TREE_FORK)) ||
        (mode === "user-only" && !(tag & TREE_USER)) ||
        (mode === "labeled-only" && !(tag & TREE_MARKED)) ||
        ((mode === "no-tools" || mode === "default") && tag & TREE_EXTRA) ||
        (mode === "no-tools" && tag & TREE_TOOL)) continue;
    if (words.length) {
      const row = treeRow(sm, layout, i);
      const text = [row.label, row.preview, row.entryType, row.role, row.id].join(" ").toLowerCase();
      if (!words.every(word => text.includes(word))) continue;
    }
    if (tag & TREE_ACTIVE) focus = total;
    positions[total++] = i;
  }
  const result = { positions, mode, activeOnly, total, focus };
  if (!query) layout.window = result;
  return result;
}

export function readSessionTree(bridge: any, request?: any) {
  const args = request && Object.keys(request).length ? request : { view: "page", sessionId: bridge.roomId };
  if (args.view === "turn") {
    if (Object.keys(args).some(k => !["view", "sessionId", "head"].includes(k))) throw new RemoteError("bad_args");
    const { sm, version } = treeVersion(bridge, args.sessionId);
    return { view: "turn", sessionId: args.sessionId, revision: version.revision,
      ...resolveBranchTurn(sm, version.proof, args.head) };
  }
  const { mode = "default", activeOnly = false, query = "", limit = 60, offset } = args;
  if (args.view !== "page" || Object.keys(args).some(k =>
        !["view", "sessionId", "mode", "activeOnly", "query", "limit", "offset", "ifRevision"].includes(k)) ||
      !TREE_MODES.has(mode) || typeof activeOnly !== "boolean" || (activeOnly && mode !== "user-only") ||
      typeof query !== "string" || query.length > 240 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || args.ifRevision === undefined))) {
    throw new RemoteError("bad_args");
  }
  const { sm, version, leafId } = treeVersion(bridge, args.sessionId, args.ifRevision);
  const layout = indexSessionTree(sm, version, leafId);
  const { positions, focus, total } = selectTreeRows(sm, layout, mode, activeOnly, query.trim());
  if (offset && offset >= total) throw new RemoteError("bad_args");
  const start = offset ?? (query.trim() || focus < 0 ? 0 : Math.max(0, Math.min(total - limit, focus - Math.floor(0.75 * limit))));
  const rows: any[] = [];
  for (let i = start; i < Math.min(total, start + limit); i++) rows.push(treeRow(sm, layout, positions[i]));
  return { view: "page", sessionId: args.sessionId, revision: version.revision, leafId,
    total, treeSize: layout.ids.length, offset: start, rows };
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
  if ((!bridge.keyState || bridge.keyState.stage === "declare" || bridge.keyState.stage === "ready") &&
      bridge.contentReady() && bridge.roomId && !bridge.plainHistoryRooms.has(bridge.roomId)) {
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
  bridge.liveProgress = null;
  discardMigration(bridge, true);
  clearBranchProof(bridge);
  discardRoomReplies(bridge);
  finishHistory(bridge);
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
    const id = sm?.sessionId || sm?.getSessionId?.() || sm?.sessionFile || null;
    if (!id) {
      log("Could not obtain sessionId; skipping bind");
      return;
    }
    const changed = id !== bridge.roomId;
    if (!opts?.preserveContextDirty && changed) {
      bridge.clearSessionContextDirty();
    }
    if (changed || !bridge.sessionRevision) bridge.sessionRevision = (bridge.sessionRevision || 0) + 1;
    if (changed) {
      discardMigration(bridge, true);
      clearBranchProof(bridge);
      discardRoomReplies(bridge);
      finishHistory(bridge);
      bridge.liveProgress = null;
      // Release omitted images and their queued events under the old
      // room ID. The incoming context will publish its own usage below.
      if (bridge.pendingImageAddress) {
        bridge.pendingImageAddress.afterUsage = false;
        bridge.finishImageAddress(null);
      }
      bridge.flushPending();
      // Deliver a pending write while this socket still owns the old
      // room. A registration with no writes can simply be superseded.
      if (bridge.sessionChange?.leaf) bridge.sessionChanged(true);
      // Pending deliveries belong to the old session; fail them so a longer prefix match in the new session can't falsely confirm them
      if (bridge.roomId) bridge.abandonDeliveries("Target session changed; message was not injected");
      // Remote pending queue does not cross sessions: fail old pending items and start empty
      if (bridge.roomId) bridge.resetRemoteQueueForSession("Target session changed; pending message was not injected", "session_switched", bridge.roomId);
      bridge.closeActiveShell("session_switched");
      resetLiveUsage(bridge);
      bridge._lastUsagePayload = "";
      // A reconnect to the same room keeps its reviewed policy. A new
      // session starts without exemptions or temporary full access. A
      // read-only restriction stays in force across the transition.
      bridge.replaceApprovalPolicy(bridge.approvalScope === "read-only" ? "read-only" : "workspace", []);
      bridge.approvalSessionAllow.clear();
      bridge.resetApprovalGateForSession();
      // Phase 3: remote echoes belong to the old room (its relay-side
      // pending records retire with that room), and a pending migration
      // only ever refers to the room it was started for.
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
    bridge.cwd = sm?.getCwd?.() || sm?.cwd || ctx?.cwd || null;
    const blocked = bridge.shareBlocked;
    if (!canShareSession(bridge)) return;
    if (blocked && !bridge.closing) bridge.evaluateGate("session access");
    const name = (sm && typeof sm.getSessionName === "function" ? sm.getSessionName() : null) || (bridge.pi && typeof bridge.pi.getSessionName === "function" ? bridge.pi.getSessionName() : null) || null;
    bridge.sessionName = name ? String(name) : null;
    log("Bound session:", bridge.roomId, bridge.sessionName ? `(${bridge.sessionName})` : "");
    bridge.requestSync(changed ? "session_switch" : "bind", true);
    bridge.pushUsage("bind");
    bridge.noteSessionBound();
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
export function bridgeMirror(bridge: any, source?: { branch?: any[]; ids?: string[] }): any[] | null {
  if (!checkSessionBinding(bridge)) return null;
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return null;
  const entries = sm.getBranch() || [];
  if (source) source.branch = entries;
  return mirrorMessages(entries, source?.ids);
}

/** Request sync: register=true sends room_register (bind/epoch/reconnect), else lightweight sync.
 *  After relay replies room_registered {msgCount, firstHash, lastHash}, syncSnapshot decides what to send.
 *  Re-establish ownership rather than seeding an unconfirmed room. */
export function bridgeRequestSync(bridge: any, reason: string, register = false) {
  // Pre-auth calls must not emit room_register/sync either: until
  // auth_result ok the relay has not accepted this connection (the
  // post-auth catch-up in onAuthSuccess re-registers the current room,
  // so nothing is lost by waiting).
  if (!bridge.roomId || !bridge.connected || !bridge.authed || !checkSessionBinding(bridge) || !canShareSession(bridge)) return;
  if (!register && bridge.migrationTrailerSent && bridge.migrationPending) {
    bridge.migrationPending.needsSync = true;
    return;
  }
  if (register) finishHistory(bridge, true);
  else if (historyPending(bridge, true)) return;
  const state = bridge.keyState;
  if (state) {
    if (state.stage === "waiting" || !bridge.contentReady() || !bridge.ackReportedFp) return;
    if (state.roomId !== bridge.roomId || state.gen !== bridge.gen) {
      if (!register) return;
      // A confirmed host changing branch in the same room can present
      // the exact original declaration immediately. A fresh empty probe
      // would briefly remove that room from the viewer's roster.
      const prior = state.active;
      const cached = bridge.roomKeyCache.get(bridge.roomId);
      const sameRoom = state.stage === "ready" && state.roomId === bridge.roomId &&
        bridge.confirmedRoom === bridge.roomId && prior?.socket === bridge.ws &&
        prior?.ack === bridge.ackReportedFp && prior?.access === (bridge.shareGeneration || 0) &&
        cached && prior.key.deref() === cached && cached.rckWrap && cached.ackFp &&
        !bridge.keyStaleRooms.has(bridge.roomId) && !bridge.plainHistoryRooms.has(bridge.roomId) &&
        !bridge.encWriteRejected && !bridge.migrationPending && bridge.relayEncRooms.has(bridge.roomId);
      state.active = undefined;
      state.roomId = bridge.roomId;
      state.gen = bridge.gen;
      state.stage = sameRoom ? "declare" : "probe";
      bridge.confirmedRoom = null;
    }
    if ((!register && !["ready", "migrate"].includes(state.stage)) ||
        (register && !["probe", "declare", "ready"].includes(state.stage))) return;
  }
  bridge.flushPending();
  const sent = register ? bridge.send({ type: "room_register", room: bridge.roomPayload() }, { essential: true })
    : bridge.send({ type: "sync", room: bridge.roomId }, { essential: true });
  if (sent === false) return;
  if (bridge.syncTimer) clearTimeout(bridge.syncTimer);
  const { ws, gen, roomId } = bridge;
  // A key probe may need the complete previous plaintext generation.
  // Its source check can wait in the relay's bounded disk worker queue.
  const syncDeadline = state?.stage === "probe" || state?.stage === "migrate" ? PROTOCOL.limits.migrationIdleMs : 5000;
  bridge.syncTimer = setTimeout(() => {
    bridge.syncTimer = null;
    if (bridge.ws !== ws || bridge.gen !== gen || bridge.roomId !== roomId || !bridge.authed) return;
    bridge.reviveConnection("No session synchronization response for " + reason);
  }, syncDeadline);
  bridge.syncTimer.unref?.();
}

/** Debounced sync probe: terminal `!cmd` (bashExecution) and flushed pending messages skip message_end, so verify by hash afterward. */
export function bridgeScheduleProbe(bridge: any, ms: number) {
  if (!bridge.authed || !bridge.roomId) return;
  if (bridge.probeTimer) clearTimeout(bridge.probeTimer);
  bridge.probeTimer = setTimeout(() => {
    bridge.probeTimer = null;
    bridge.requestSync("probe");
  }, ms);
}

/** Check whether relay's stored slice matches a contiguous range [j-n+1, j] of local mirror L.
 *  Both head and tail hashes must match, plus every hash in tailHashes when provided (prevents duplicate appends on repeated content).
 *  Usually j = n-1; truncated snapshots start further into L. */
export function bridgeAlignTail(bridge: any, L: any[], info: any, hashFn: (m: any) => HistoryAnchor = hashOf): number {
  const n = Number(info.msgCount) || 0;
  if (n <= 0 || L.length < n || !info.lastHash || !info.firstHash) return -1;
  const tail = Array.isArray(info.tailHashes) ? info.tailHashes.filter((h: any) => typeof h === "string" && h) : [];
  const hashes: HistoryAnchor[] = new Array(L.length);
  const match = (i: number, hash: string) => historyMatches(hashes[i] ??= hashFn(L[i]), hash);
  const fits = (j: number) => {
    if (j - n + 1 < 0 || !match(j, info.lastHash) || !match(j - n + 1, info.firstHash)) return false;
    if (tail.length && j - tail.length + 1 < 0) return false;
    for (let t = 0; t < tail.length; t++) if (!match(j - tail.length + 1 + t, tail[t])) return false;
    return true;
  };
  if (fits(n - 1)) return n - 1;
  for (let j = L.length - 1; j > n - 1; j--) if (fits(j)) return j;
  return -1;
}

export function bridgeSyncSnapshot(bridge: any, info: any) {
  if (!checkSessionBinding(bridge)) return;
  // The timeline and task list must describe the same branch. Keep the
  // array only for this one synchronous projection.
  const source: { branch?: any[] } = {};
  try {
    if (!bridge.roomId || historyPending(bridge) || !canShareSession(bridge)) return;
    const L = bridge.mirror(source);
    if (!L) return;
    // Phase 3: for an enc room the relay anchors on envelope h values,
    // not hashOf. Accept both field spellings (lastHash/firstHash with
    // hashOf values in plaintext mode; lastH/firstH/tailHs with h values
    // in enc mode) and align with the matching hash function.
    const enc = bridge.encEntry(bridge.roomId);
    if (bridge.relayAuth === "key" && !enc) return;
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
      if (L.length) bridge.pushSnapshot(n ? "realign" : "seed", L);
      return;
    }
    const j = bridge.alignTail(L, norm, (m: any) => historyAnchor(m, enc?.rck));
    if (j >= 0) return appendHistory(bridge, L, j, norm, enc);
    // A changed branch can replace the mirror only when the replacement
    // is complete. A short unmatched tail cannot establish continuity.
    if (L.length) bridge.pushSnapshot("realign", L);
    else historyNotice(bridge, "conflict");
  } catch {
    historyNotice(bridge, "conflict");
  } finally {
    // When sync is already aligned or only appends tail, no snapshot frame is sent; re-push task list and remote queue in case relay restarted.
    try { bridge.pushTaskList(source.branch); } catch {}
    try { bridge.publishRemoteQueue(); } catch {}
  }
}

/** Seed from the newest complete messages. Migrations and replacements
 * require the whole local branch, including its earliest entry. */
export function bridgePushSnapshot(bridge: any, reason: string, pre?: any[], roomId?: string, source?: MigrationSource) {
  try {
    const room = roomId || bridge.roomId;
    if (!room) return;
    // Snapshots are business frames too: they wait for auth_result ok.
    // Every caller is reachable post-auth (post room_registered, relay
    // snapshot requests, the -- auth-gated -- requestSync fallback).
    if (!bridge.authed || !checkSessionBinding(bridge) || !canShareSession(bridge)) return;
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
    if (bridge.relayAuth === "key" && !enc) return;
    const migrating = bridge.migrationPending?.roomId === room;
    if (migrating && (reason !== "migration" || !enc || bridge.migrationTrailerSent || !L.length)) return;
    if (enc && bridge.encWriteRejected) {
      log("Error: relay rejected encrypted write with crypto_required. Snapshot withheld.");
      return;
    }
    const extra: any = enc ? { enc: 1 } : {};
    if (migrating) {
      extra.ackFp = enc.ackFp;
      extra.rckWrap = enc.rckWrap;
      extra.migration = true;
    }
    const out = bridge.serializeSnapshot(L, extra, !migrating && reason !== "realign", room, enc?.rck);
    if (!out && migrating && startMigrationPages(bridge, enc, L.length, source)) return;
    if (!out) return historyNotice(bridge, migrating ? "incomplete" : "conflict");
    if (migrating) bridge.migrationPending = { ...bridge.migrationPending, msgCount: L.length, lastHash: out.lastHash };
    if (out.dropped) log("History frame limited to the newest", L.length - out.dropped, "messages.");
    const sent = bridge.sendRaw(out.json, { essential: true }, "snapshot");
    if (migrating) {
      bridge.migrationTrailerSent = sent;
      if (sent) watchSingleMigration(bridge);
    }
  } catch {
    historyNotice(bridge, "conflict");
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
    if (stopReason === "error" && retryableProviderError(errText)) {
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
  if (!event || !bridge.roomId || !checkSessionBinding(bridge)) return;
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
  if (t === "message_end" && (event.message?.role === "user" || event.message?.role === "assistant")) {
    bridge.sessionChanged(false, event.message.role);
  } else if (bridge.sessionChange?.waiting && (t === "context" || t === "turn_start" || t === "turn_end")) {
    bridge.sessionChanged();
  }
  trackLiveProgress(bridge, event);
  const delivered = bridge.trackDelivery(event);
  let ev: any;
  try {
    // Notify hooks use allowlist projection to prevent leaking sensitive or non-serializable fields
    ev = NOTIFY_PROJECTED.has(t) ? projectNotifyEvent(event) : projectEvent(event);
  } catch (e: any) {
    log("Event projection failed (skipped):", t, e?.message);
    return;
  }
  // A Pi event cannot assert its own network delivery. Only use the
  // request observed by the input and user-message lifecycle hooks.
  if (ev && (t === "message_start" || t === "message_end")) {
    if (ev.cid !== undefined || ev.delivery !== undefined) {
      ev = { ...ev };
      delete ev.cid;
      delete ev.delivery;
    }
    if (delivered && t === "message_end" && ev.message?.role === "user") ev = { ...ev, cid: delivered };
  }
  if (ev && bridge.turnStopped && stoppedMarkable(ev)) ev = { ...ev, stopped: true };
  // Live images lack entryId until appendMessage finishes. Queue followers in order.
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
  if (t === "compaction_end" || t === "model_select" || t === "session_tree" ||
      (t === "message_end" && event.message && (event.message.role === "assistant" || event.message.usage))) bridge.pushUsage();
  if (t === "model_select" || t === "thinking_level_changed" || t === "thinking_level_select" ||
      t === "session_tree" || t === "compaction_end" || t === "session_compact") bridge.sessionChanged();
  if (t === "session_info_changed") {
    bridge.sessionName = event.name ? String(event.name) : null;
    // Rename only needs lightweight room_label rather than full room_register
    // Pre-auth the label send waits: the name rides the next room_register
    // payload anyway (onAuthSuccess re-registers with the current name).
    if (bridge.roomId && bridge.authed) {
      bridge.send({ type: "room_label", room: bridge.roomId, label: bridge.roomPayload().label, sessionName: bridge.sessionName || null });
    }
    bridge.sessionChanged();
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
  if (!b) bridge.liveProgress = null;
  if (bridge.roomId) {
    bridge.flushPending();
    // The busy flag itself is kept current; only the wire send waits
    // for auth (onAuthSuccess re-sends the current value).
    if (bridge.authed) bridge.send({ type: "state", room: bridge.roomId, busy: b }, { essential: true });
    if (!b) resumeMigration(bridge);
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
  bridge.liveProgress = null;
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

/** Register once per authenticated socket before any room data, including
 * session-change hints. A challenge can take an extra round trip. */
export function bridgeOnAuthSuccess(bridge: any) {
  if (bridge.authReplayDone || bridge.keyState?.stage === "waiting") return;
  bridge.authReplayDone = true;
  if (!bridge.roomId) return;
  bridge.requestSync("reconnect", true);
  if (bridge.keyState && bridge.keyState.stage !== "ready") return;
  bridge.send({ type: "state", room: bridge.roomId, busy: bridge.busy });
  bridge._lastUsagePayload = "";
  bridge.sessionChanged();
}

export function bridgeHandle(bridge: any, msg: any) {
  if (bridge.shareBlocked || (["message", "dialog_answer"].includes(msg?.type) &&
      (!checkSessionBinding(bridge) || !canShareSession(bridge)))) return;
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "auth_result") {
    bridge.clearAuthDeadline();
    bridge.authed = false;
    const expected = bridge.authExpected ?? (bridge.deviceKey ?
      { auth: "key", deviceId: bridge.deviceKey.deviceId } : { auth: "shared" });
    if (msg.ok === true && (msg.proto !== PROTOCOL.proto || typeof msg.boot !== "string" ||
        !/^[a-f0-9]{12}$/.test(msg.boot) || !Array.isArray(msg.caps) || !msg.caps.every((cap: any) => typeof cap === "string") ||
        msg.accountId !== deviceIdentity().accountId || msg.auth !== expected.auth || msg.deviceId !== expected.deviceId)) {
      bridge.authFailed = true;
      log("This relay or account does not match the installed Pi extension. Check the personal installation.");
      try { bridge.ws?.close(4001, "incompatible relay"); } catch {}
      return;
    }
    if (msg.ok !== true) {
      const code = typeof msg.code === "string" ? msg.code : "";
      const known = !!code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code);
      // An explicit retry policy from the server overrides the default for this code.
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
    bridge.authed = true;
    bridge.pendingClientNonce = null;
    // Reset backoff only after auth succeeds (handshake alone doesn't prove peer health).
    bridge.authFailed = false;
    bridge.backoff = RECONNECT_MIN;
    bridge.applyRelayCaps(msg);
    // Encryption phase 1: enable ACK custody logic only when we hold a device key and relay accepted key auth (auth:"key").
    if (bridge.deviceKey) bridge.noteKeyAuthed(msg);
    if (bridge.authed && !bridge.authFailed) bridge.onAuthSuccess();
    return;
  }
  if (bridge.authFailed) return;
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
  if (bridge.keyState && bridge.keyState.stage !== "ready" &&
      !["migration_result", "migration_progress", "room_registered", "snapshot_request", "error", "key_mismatch"].includes(msg.type)) return;
  if (migrationResponse(bridge, msg) || historyResponse(bridge, msg)) return;
  if (msg.type === "live_preview_request") return answerLivePreview(bridge, msg);
  if (msg.type === "migration_result") {
    // Phase 3 (design section 5): the relay verified the migrated
    // generation (msgCount + lastHash) and -- only on success -- deleted
    // the plaintext generation. On failure both generations stay put and
    // the migration may be re-entered; nothing is silently dropped here.
    const room = typeof msg.room === "string" ? msg.room : "";
    if (bridge.migrationPending && room === bridge.migrationPending.roomId && bridge.migrationTrailerSent) {
      bridge.migrationTrailerSent = false;
      if (msg.ok === true && (msg.msgCount !== bridge.migrationPending.msgCount || msg.lastHash !== bridge.migrationPending.lastHash)) {
        historyNotice(bridge, "conflict");
        return;
      }
      if (msg.ok === true) {
        log("Room", room, "migration completed: relay verified msgCount/lastHash and deleted plaintext generation");
        bridge.plainHistoryRooms.delete(room);
        bridge.relayEncRooms.add(room);
        const needsSync = bridge.migrationPending.needsSync;
        bridge.migrationPending = null;
        // During key registration the activation frame includes fresh anchors.
        if (needsSync && (!bridge.keyState || bridge.keyState.stage === "ready")) bridge.scheduleProbe(0);
        if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
          bridge.closeActiveShell("room_encrypted");
        }
      } else {
        historyNotice(bridge, msg.reason === "snapshot_cap" ? "snapshot_cap" :
          msg.reason === "pending_delivery" ? "pending_delivery" :
          ["source_changed", "source_mismatch"].includes(msg.reason) ? "source" :
          ["file_cap", "page_cap", "history_incomplete"].includes(msg.reason) ? "incomplete" : "conflict");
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
      discardRoomReplies(bridge);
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
    return;
  }
  if (msg.type === "key_mismatch") {
    // Defensive: the warning is registered as an error code (handled in the
    // error branch above); if a relay ever sends it as a bare frame type,
    // react the same way instead of dropping it silently.
    bridge.noteKeyMismatch(typeof msg.message === "string" ? msg.message : "");
    return;
  }
  if (msg.type === "message_receipt") {
    if (!bridge.authed || msg.room !== bridge.roomId) return;
    const cid = validCid(msg.cid);
    if (cid && bridge.pendingMessageReceipts.get(cid)?.type === msg.eventType) bridge.pendingMessageReceipts.delete(cid);
    return;
  }
  if (msg.type === "room_registered") {
    if (!bridge.roomId || msg.room !== bridge.roomId || !checkSessionBinding(bridge)) return;
    if (msg.epoch !== undefined && msg.epoch !== bridge.gen) return;
    if (bridge.keyState && (bridge.keyState.stage === "waiting" || bridge.keyState.roomId !== bridge.roomId ||
        bridge.keyState.gen !== bridge.gen || !bridge.ackReportedFp)) return;
    bridge.confirmedRoom = bridge.roomId;
    if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
    const pending = bridge.keyState && bridge.keyState.stage !== "ready";
    if (!bridgeConfirmKeyRoom(bridge, msg)) return;
    // A migration offer replaces regular alignment until the relay verifies it.
    if (!bridge.noteRoomCrypto(msg)) bridge.syncSnapshot(msg);
    if (pending && bridge.keyState?.stage === "ready") {
      releaseRoomReplies(bridge);
      bridge.send({ type: "state", room: bridge.roomId, busy: bridge.busy });
      bridge._lastUsagePayload = "";
      bridge.sessionChanged();
    }
    if (!bridge._lastUsagePayload) bridge.pushUsage("registered");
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
  if (msg.type === "resend_snapshot") {
    if (historyPending(bridge) || !checkSessionBinding(bridge)) return;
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
    if (!checkSessionBinding(bridge)) return;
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
  if (msg.type === "profile_changed") {
    // Only a device-wide update can change this idle timer. Read the
    // local file so no remotely supplied timeout ever controls a process.
    if (bridge.authed && msg.workspace === null && msg.deviceId &&
        msg.deviceId === deviceIdentity().deviceId && /^[a-f0-9]{32}$/.test(msg.revision)) {
      bridgeApplyIdleTimeout(bridge);
    }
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
    // A delayed switch can arrive after Pi has bound a different session.
    if (!bridge.authed || !bridge.roomId || msg.room !== bridge.roomId || typeof msg.enabled !== "boolean") return;
    bridge.setApprovalGate({ enabled: msg.enabled, tier: msg.tier, tools: msg.tools });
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
  if (msg.type === "command" && bridge.authed) {
    bridge.runCommand(msg);
  }
}

// ================ [source: extension/src/prompt-args.ts] ================
/** Shared wire validation. Each attachment is carried as { data, mimeType };
 * only the workstation adds Pi's type field after accepting the whole send. */
const PROMPT_KEYS = new Set(["message", "cid", "images", "expectedSelection"]);
const PROMPT_INPUT = new Set([...PROMPT_KEYS, "streamingBehavior", "expandPromptTemplates"]);
const PROMPT_IMAGE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const PROMPT_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
// The standalone extension cannot import the relay codec. Preserve its
// single-line model identifier policy, including Unicode line separators.
const PROMPT_RESERVED_LABELS = new Set(["__proto__", "constructor", "prototype"]);
function promptLabel(value: unknown, limit: number): boolean {
  if (typeof value !== "string" || !value || value.length > limit ||
      PROMPT_RESERVED_LABELS.has(value) || value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127 || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

function promptObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function promptImages(value: unknown): boolean {
  if (!Array.isArray(value) || !value.length || value.length > 5) return false;
  let total = 0;
  for (const item of value) {
    if (!promptObject(item) || Object.keys(item).length !== 2 ||
        typeof item.mimeType !== "string" || !PROMPT_IMAGE.has(item.mimeType)) return false;
    const data = item.data;
    if (typeof data !== "string" || !data.length || data.length > 131072 || data.length % 4 ||
        (total += data.length) > 196608) return false;
    const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    if (/[^A-Za-z0-9+/]/.test(data.slice(0, data.length - pad)) ||
        (pad === 2 && !/[AQgw]==$/.test(data)) || (pad === 1 && !/[AEIMQUYcgkosw048]=$/.test(data))) return false;
  }
  return true;
}

function promptSelection(value: unknown): boolean {
  if (!promptObject(value) || Object.keys(value).some(k => k !== "model" && k !== "thinkingLevel" && k !== "askOnly")) return false;
  const { askOnly, model, thinkingLevel } = value;
  if (askOnly !== undefined && typeof askOnly !== "boolean") return false;
  if (thinkingLevel !== undefined && (typeof thinkingLevel !== "string" || !PROMPT_THINKING.has(thinkingLevel))) return false;
  return model === undefined || promptObject(model) && Object.keys(model).length === 2 &&
    promptLabel(model.provider, 120) && promptLabel(model.modelId, 160);
}

export function validPromptArgs(command: unknown, args: unknown): boolean {
  if ((command !== "prompt" && command !== "steer" && command !== "follow_up") || !promptObject(args)) return false;
  const allowed = command === "prompt" ? PROMPT_INPUT : PROMPT_KEYS;
  if (Object.keys(args).some(k => !allowed.has(k))) return false;
  const { cid, message, images, expectedSelection, streamingBehavior, expandPromptTemplates } = args;
  if (typeof cid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(cid) || typeof message !== "string" ||
      (images === undefined ? !message.trim() : !promptImages(images))) return false;
  if (expectedSelection !== undefined && !promptSelection(expectedSelection)) return false;
  if (streamingBehavior !== undefined && streamingBehavior !== "steer" && streamingBehavior !== "followUp") return false;
  if (expandPromptTemplates !== undefined && typeof expandPromptTemplates !== "boolean") return false;
  return !expandPromptTemplates || (images === undefined && /^\/\S/.test(message.trimStart()));
}

// ================ [source: extension/src/message-delivery.ts] ================
/** Pi's sendUserMessage has no result. For a direct submission the
 * async context follows its input hook. During a turn, however, Pi
 * drains queued messages under the preceding run's context. Never use
 * that context alone to decide who submitted a user message. */
type InputLane = "direct" | "steer" | "followUp";
type MessageShape = { text: string; images: string; count: number };
export type DeliveryWatch = {
  text: string; timer?: ReturnType<typeof setTimeout>; delivered?: boolean;
  room: string | null; cid: string | null; queueId: string | null;
};
type Attempt = { token: symbol; state: DeliveryState; shape: MessageShape; expanded: boolean; deferred: boolean; observed: boolean };
type Origin = {
  token?: symbol; lane: InputLane; at: number; shape: MessageShape;
  expanded: boolean; deferred: boolean; prepared?: MessageShape; stamp?: number;
};
type StartMark = { stamp: number | null; shape: MessageShape; cid?: string; at: number; ended: boolean };
type DeliveryState = {
  room: string; generation: number; access: number;
  sources: Origin[]; starts: StartMark[]; overflow: boolean;
  context?: AsyncLocalStorage<symbol>; active: number;
};
const MAX_USER_MARKS = 50;
const attempts = new WeakMap<object, Attempt>();
const deliveryStates = new WeakMap<object, DeliveryState>();
const deferredBatches = new WeakSet<object>();

function deliveryState(bridge: any): DeliveryState {
  let state = deliveryStates.get(bridge);
  if (!state || state.room !== bridge.roomId || state.generation !== bridge.gen || state.access !== bridge.shareGeneration) {
    state?.context?.disable();
    state = { room: bridge.roomId, generation: bridge.gen, access: bridge.shareGeneration,
      sources: [], starts: [], overflow: false, active: 0 };
    deliveryStates.set(bridge, state);
  }
  return state;
}

function deliveryShape(text: string, images?: any[]): MessageShape {
  const digest = crypto.createHash("sha256").update(text.trim()).digest("hex");
  if (!Array.isArray(images) || !images.length) return { text: digest, images: "", count: 0 };
  // Keep neither image bytes nor the original input in the origin ledger.
  const hash = crypto.createHash("sha256");
  for (const image of images) {
    const data = typeof image?.data === "string" ? image.data : "";
    const mime = typeof image?.mimeType === "string" ? image.mimeType : "";
    hash.update(JSON.stringify([mime, data.length])).update(data);
  }
  return { text: digest, images: hash.digest("hex"), count: images.length };
}

function sameShape(a: MessageShape, b: MessageShape) {
  return a.text === b.text && a.count === b.count && a.images === b.images;
}

export function clearMessageDelivery(bridge: any) {
  deliveryStates.get(bridge)?.context?.disable();
  deliveryStates.delete(bridge);
  deferredBatches.delete(bridge);
}

export function duringDeferredBatch(bridge: any, active: boolean) {
  if (active) deferredBatches.add(bridge);
  else deferredBatches.delete(bridge);
}

export function submitUserInput(bridge: any, watch: any, text: string, images: any[] | undefined,
    expanded: boolean, submit: () => any) {
  if (!watch) return submit();
  const token = Symbol();
  const state = deliveryState(bridge);
  attempts.set(watch, { token, state, shape: deliveryShape(text, images), expanded, deferred: deferredBatches.has(bridge), observed: false });
  state.active++;
  const context = state.context ??= new AsyncLocalStorage<symbol>();
  return context.run(token, submit);
}

// Only non-expanded, queued input hooks have a visible row in Pi's
// queue mirror. Direct submissions can have identical text but do not
// belong to either lane. Build these lists only for aborts and failures.
function mirroredOrigins(state: DeliveryState, lane: "steer" | "followUp") {
  return state.sources.filter(item => item.lane === lane && !item.expanded);
}

export function queuedInputWatches(bridge: any): DeliveryWatch[] | null {
  const state = deliveryState(bridge);
  if (!state.active || state.overflow) return null;
  const steer = mirroredOrigins(state, "steer");
  const follow = mirroredOrigins(state, "followUp");
  if (steer.length !== bridge.steeringQueue.length || follow.length !== bridge.followUpQueue.length) return null;
  const watches = new Map<symbol, DeliveryWatch>();
  for (const watch of bridge.pendingDeliveries) {
    const attempt = attempts.get(watch);
    if (watch.room === bridge.roomId && attempt?.state === state) watches.set(attempt.token, watch);
  }
  const hits: DeliveryWatch[] = [];
  for (const item of [...steer, ...follow]) {
    const watch = item.token && watches.get(item.token);
    if (!watch) return null;
    hits.push(watch);
  }
  return hits;
}

// A definite rejection can follow the input hook. Retire only its own
// place, even if the adjacent prompt has exactly the same body. Unknown
// outcomes keep their place until the host finishes processing the queue.
export function discardRejectedInput(bridge: any, watch: DeliveryWatch) {
  const attempt = attempts.get(watch);
  if (!attempt || !attempt.observed || attempt.state !== deliveryState(bridge)) return false;
  const { state, token } = attempt;
  const index = state.sources.findIndex(item => item.token === token);
  if (index < 0) return false;
  const source = state.sources[index];
  let changed = false;
  if (source.lane !== "direct" && !source.expanded) {
    const queue = source.lane === "steer" ? bridge.steeringQueue : bridge.followUpQueue;
    const lane = mirroredOrigins(state, source.lane);
    const position = lane.indexOf(source);
    if (lane.length === queue.length && queue[position] === (watch.text || IMAGE_QUEUE_BODY)) {
      queue.splice(position, 1);
      changed = true;
    }
  }
  state.sources.splice(index, 1);
  return changed;
}

/** Disable Node's async tracking once there is nothing to correlate.
 * Other Pi work should not pay for a previously connected viewer. */
export function releaseUserInput(watch: any) {
  const source = attempts.get(watch);
  if (!source) return;
  attempts.delete(watch);
  const state = source.state;
  if (--state.active === 0) {
    state.context?.disable();
    state.context = undefined;
  }
}

export function unknownDelivery(bridge: any, watch: any) {
  releaseUserInput(watch);
  const cid = validCid(watch?.cid);
  if (!cid || !bridge.roomId || watch.room !== bridge.roomId) return;
  bridge.flushPending();
  bridge.sendEvent({ type: "remote_message_unknown", cid, at: Date.now() }, true);
}

/** Every input, including terminal and local RPC submissions, reserves
 * its own place. This prevents a same-text local send from consuming a
 * later remote receipt. No additional body copies survive this hook. */
export function observeUserInput(bridge: any, event: any) {
  if (!bridge.roomId || typeof event?.text !== "string") return;
  if (!bridge.authed && !event.streamingBehavior && !bridge.pendingDeliveries.length) return;
  const state = deliveryState(bridge);
  if (state.overflow) return;
  if (state.sources.length >= 256) {
    state.sources.length = 0;
    state.overflow = true;
    return;
  }
  const shape = deliveryShape(event.text, event.images);
  const lane = event.streamingBehavior === "steer" || event.streamingBehavior === "followUp" ? event.streamingBehavior : "direct";
  let owner: Attempt | undefined;
  if (event.source === "extension") {
    const slot = state.context?.getStore();
    for (const watch of bridge.pendingDeliveries) {
      const source = attempts.get(watch);
      if (!source || source.state !== state || source.observed || watch.room !== bridge.roomId || !sameShape(source.shape, shape)) continue;
      if (source.token === slot) { owner = source; break; }
      // Pi defers submissions made by an agent_settled handler to its
      // own idle loop. Only those explicit submissions can lose their
      // original async context before the input hook runs.
      if (!owner && source.deferred && lane === "direct") owner = source;
    }
  }
  if (owner) owner.observed = true;
  state.sources.push({ token: owner?.token, expanded: !!owner?.expanded, deferred: !!owner?.deferred, lane, shape, at: Date.now() });
  return !!owner?.expanded;
}

/** A busy template expands after the input hook. Use Pi's actual queue
 * preview at the next turn boundary. A different extension may have
 * intercepted a prompt, so queue order alone is never a proof of an
 * expansion. A timestamp excludes later inputs. If more than one input
 * can own the prepared message, keep the association unresolved. */
function observePreparedQueue(state: DeliveryState, messages: any[]) {
  if (!state.sources.some(s => s.token && s.lane !== "direct" && s.expanded)) return;
  const lane = state.sources.some(s => s.lane === "steer") ? "steer" : "followUp";
  const native = state.sources.filter(s => s.lane === lane);
  let index = 0;
  for (const message of messages) {
    if (message?.role !== "user") continue;
    const item = native[index++];
    if (!item) break;
    if (!item.token || !item.expanded || item.prepared || !Number.isSafeInteger(message.timestamp) ||
        message.timestamp < item.at || contentImages(message).length) continue;
    if (native[index] && message.timestamp >= native[index].at) continue;
    const prepared = msgText(message);
    if (!prepared) continue;
    item.prepared = deliveryShape(prepared);
    item.stamp = message.timestamp;
  }
}

function contentImages(message: any) {
  return Array.isArray(message?.content) ? message.content.filter((item: any) => item?.type === "image") : [];
}

function consumeUserOrigin(bridge: any, state: DeliveryState, shape: MessageShape, seen: string, stamp: number | null) {
  if (state.overflow || !state.sources.length) return;
  const slot = state.context?.getStore();
  const direct = slot && state.sources.find(item => item.lane === "direct" && item.token === slot);
  const matches = (item: Origin) => {
    if (item.stamp !== undefined && item.stamp !== stamp) return false;
    if (item.lane !== "direct" && stamp !== null && stamp < item.at) return false;
    if (item.lane === "direct" && item.token && item !== direct && !item.prepared && !item.deferred) return false;
    if (item.prepared && sameShape(item.prepared, shape)) return true;
    if (item.expanded) return false;
    if (sameShape(item.shape, shape)) return true;
    if (!item.token) return false;
    const watch = bridge.pendingDeliveries.find((entry: any) => attempts.get(entry)?.token === item.token);
    if (!watch || item.shape.count !== shape.count) return false;
    // Pi may append image-size hints and resize an image at delivery.
    return !!watch.text && remoteEchoMatchesText(watch.text.trim(), seen.trim()) &&
      (item.shape.images === shape.images || item === direct);
  };
  let owner: Origin | undefined;
  if (direct) {
    if (!matches(direct)) return;
    owner = direct;
  } else {
    const queued = state.sources.find(item => item.lane === "steer") ?? state.sources.find(item => item.lane === "followUp");
    if (queued) {
      if (!matches(queued)) return;
      owner = queued;
    } else {
      // Prefer evidence of a terminal submission over an old unobserved
      // remote entry. A new local prompt must not close a delayed watch.
      owner = state.sources.find(source => !source.token && matches(source)) ?? state.sources.find(matches);
    }
  }
  if (!owner) return;
  state.sources.splice(state.sources.indexOf(owner), 1);
  if (!owner.token) return;
  const watch = bridge.pendingDeliveries.find((entry: any) => attempts.get(entry)?.token === owner.token);
  if (!watch || watch.room !== bridge.roomId || !bridge.dropDeliveryEntry(watch)) return;
  // An acknowledgement may clear the replay record before the send
  // call returns. Keep the acceptance on this exact attempt as well.
  watch.delivered = true;
  const cid = validCid(watch.cid);
  if (cid) {
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_delivered", cid, at: Date.now() }, true);
  }
  return cid;
}

// Pi can await other hooks between start and end. Only a match missing
// a timestamp needs a short grace period. Prefer an exact open pair over
// a repeated end, and either over an ambiguous text-only match.
function matchingStart(starts: StartMark[], shape: MessageShape, stamp: number | null, now: number) {
  let recent: StartMark | undefined;
  for (const mark of starts) {
    if (mark.ended) continue;
    if (stamp !== null && mark.stamp !== null) {
      if (stamp === mark.stamp && sameShape(mark.shape, shape)) return mark;
    } else if (!recent && now - mark.at <= DELIVERY_TIMEOUT_MS && sameShape(mark.shape, shape)) {
      recent = mark;
    }
  }
  if (stamp === null) return recent;
  return starts.find(mark => mark.ended && mark.stamp === stamp && sameShape(mark.shape, shape)) ?? recent;
}

/** Correlate a fresh user entry once. Only a completed user message may
 * carry the resulting cid. A start and its matching end are not two
 * deliveries, even for identical prompts submitted within one tick. */
export function bridgeTrackDelivery(bridge: any, event: any): string | undefined {
  const { type, message } = event;
  if (type === "turn_end" || type === "agent_before_settle") {
    const state = deliveryStates.get(bridge);
    if (state?.active && Array.isArray(event.context?.pendingMessages)) observePreparedQueue(state, event.context.pendingMessages);
    return;
  }
  if (type === "agent_settled") {
    const state = deliveryStates.get(bridge);
    if (state) {
      if (state.active && bridge.pendingMessagesNow() === false) {
        for (const item of state.sources) {
          if (!item.token || item.lane === "direct") continue;
          const watch = bridge.pendingDeliveries.find((p: any) => attempts.get(p)?.token === item.token);
          if (!watch) continue;
          // abort() may settle synchronously, before the editor can be
          // compared with the captured queue. Let the stop resolve first.
          if (bridge.pendingStop) bridge.pendingStop.add(watch);
          else if (bridge.dropDeliveryEntry(watch)) unknownDelivery(bridge, watch);
        }
      }
      state.sources.length = 0;
      state.overflow = false;
    }
    return;
  }
  if (type === "before_agent_start") {
    const slot = deliveryStates.get(bridge)?.context?.getStore();
    if (slot && typeof event.prompt === "string") {
      const origin = deliveryState(bridge).sources.find(v => v.token === slot && v.lane === "direct");
      if (origin) origin.prepared = deliveryShape(event.prompt, event.images);
    }
    return;
  }
  if ((type !== "message_start" && type !== "message_end") || message?.role !== "user") return;
  const state = deliveryState(bridge);
  if (!state.starts.length && !state.sources.length) return;
  const text = msgText(message);
  const images = contentImages(message);
  if (!text && !images.length) return;
  const shape = deliveryShape(text, images);
  const now = performance.now();
  const starts = state.starts;
  const stamp = Number.isFinite(message.timestamp) ? message.timestamp : null;
  if (type === "message_end") {
    const started = matchingStart(starts, shape, stamp, now);
    if (started?.ended) return;
    if (started) {
      started.ended = true;
      started.stamp ??= stamp;
      return started.cid;
    }
  }
  const cid = consumeUserOrigin(bridge, state, shape, text, stamp);
  if (type === "message_end" && stamp === null) return cid;
  if (starts.length >= MAX_USER_MARKS) {
    // Bound both active pairs and duplicate suppression in one ledger.
    const index = starts[0].ended ? 0 : starts.findIndex(mark =>
      mark.ended || (mark.stamp === null && now - mark.at > DELIVERY_TIMEOUT_MS));
    if (index > 0) starts.splice(index, 1);
    else starts.shift();
  }
  starts.push({ stamp, shape, cid, at: now, ended: type === "message_end" });
  if (type === "message_end") return cid;
}

// ================ [source: extension/src/bridge-queue.ts] ================
/* ---------- Remote message injection ---------- */
const INTERRUPT_WAIT_MS = 10_000;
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

const MESSAGE_FINAL_TYPES = new Set(["remote_message_delivered", "remote_message_failed", "remote_message_canceled", "remote_message_unknown"]);
const MESSAGE_FINAL_LIMIT = 200;

function receiptScope(bridge: any) {
  const { accountId, deviceId } = deviceIdentity();
  return JSON.stringify([accountId, deviceId, bridge.roomId, bridge.gen]);
}

/** Only terminal metadata is recoverable. In particular, never cache a failure's
 * free-form error, body text, attachment data or the original event object.
 * Return false to suppress a duplicate or conflicting live event too. */
export function rememberMessageReceipt(bridge: any, event: any): string | false | undefined {
  if (!MESSAGE_FINAL_TYPES.has(event?.type)) return;
  const cid = validCid(event.cid);
  if (!cid) return;
  const pending = bridge.pendingMessageReceipts;
  const scope = receiptScope(bridge);
  const observed = performance.now();
  const prior = pending.get(cid);
  if (prior?.scope === scope && observed - prior.observed < ACCEPTED_CID_TTL_MS &&
      (prior.type !== "remote_message_unknown" || prior.type === event.type)) return false;
  // A long turn can outlive the original acceptance. Protect the
  // result even if the acknowledgement immediately clears replay.
  rememberAcceptedCid(bridge, cid);
  pending.delete(cid);
  // Elapsed time in this process is independent of wall-clock corrections.
  // Keep the calendar timestamp only for the outgoing event.
  pending.set(cid, { type: event.type, scope, at: Date.now(), observed });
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
 *   and dispatches extension commands directly. An expanded template has a real user entry to confirm. A standalone
 *   extension command may emit none, so acknowledge dispatch only. Neither path should echo the original command text.
 */
export function bridgeDeliverText(bridge: any, text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) {
  const expand = options?.expandPromptTemplates === true;
  const queueId = options?.queueId;
  const dispatch = expand && bridge.isExtensionCommand(text);
  const blocked = bridge.cannotPrompt();
  // Extension commands bypass the model; templates/skills still require a model and must be rejected during compaction.
  if (blocked && !dispatch) throw blocked;
  // Show in the TUI notification area first (doesn't occupy the input box or disappear on typing), then inject into session
  bridge.notifyRemote(text || " (image attached)");
  // Emit echo before injecting: ensures the relay stores the remote record before pi's user message_end so the latter supersedes it
  if (!expand) bridge.echoRemote(text, cid);
  // Image-only messages don't add an empty text block: content contains only image blocks (matching pi's native shape).
  const content = images && images.length ? (text ? [{ type: "text", text }, ...images] : [...images]) : text;
  // Register delivery watch before sending: sendUserMessage may trigger message_start synchronously.
  const watch = dispatch ? null : bridge.watchDelivery(expand ? "" : text, cid, queueId);
  // Queue segments use snake_case (follow_up); prompt paths may use camelCase (followUp).
  const deliverAs = behavior === "followUp" || behavior === "follow_up" ? "followUp" : "steer";
  const sendOptions: any = { deliverAs };
  if (expand) sendOptions.expandPromptTemplates = true;
  try {
    const r = submitUserInput(bridge, watch, text, images, expand, () => bridge.pi.sendUserMessage(content, sendOptions));
    rememberAcceptedCid(bridge, cid);
    if (r && typeof r.catch === "function") {
      r.catch((e: any) => {
        if (watch && !rejectDelivery(bridge, watch)) return;
        bridge.markRemoteQueueFailed(queueId, String(e?.message || e), remoteErrorCode(e));
        if (watch) bridge.failRemote(watch.text, String(e?.message || e), null, cid, remoteErrorCode(e));
        // Expanded injections have no pending echo bubble, so failures can only be logged; sync errors still become command_result via the throw below.
        else if (expand) log("Expanded command injection failed:", remoteErrorCode(e));
        if (queueId) resumeInterruptedQueue(bridge, queueId);
      });
    }
    return dispatch;
  } catch (e: any) {
    // Pi can emit the matching user message synchronously and then
    // throw while starting the model turn. The input was already sent.
    if (watch?.delivered) return dispatch;
    if (watch) rejectDelivery(bridge, watch);
    const m = String(e?.message || e);
    const err = /stale/i.test(m) ? new RemoteError("session_switched", "pi reference is stale (session switched or reloaded); message was not delivered") : new RemoteError(remoteErrorCode(e), m);
    // Echo was already emitted: mark it failed here so callers don't report it twice.
    // Expanded injections have no echo bubble, so command_result carries the error back to the web client.
    bridge.markRemoteQueueFailed(queueId, err.message, err.code);
    if (!expand) bridge.failRemote(text, err.message, null, cid, err.code);
    throw err;
  }
}

function rejectDelivery(bridge: any, watch: DeliveryWatch) {
  const changed = discardRejectedInput(bridge, watch);
  const removed = bridge.dropDeliveryEntry(watch);
  if (changed) bridge.publishQueue();
  return removed;
}

/** Remove the exact entry returned by watchDelivery (avoids removing another in-flight message with identical text). */
export function bridgeDropDeliveryEntry(bridge: any, entry: any): boolean {
  const i = entry ? bridge.pendingDeliveries.indexOf(entry) : -1;
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  releaseUserInput(bridge.pendingDeliveries[i]);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export function bridgeDropDelivery(bridge: any, text: string): boolean {
  const i = bridge.pendingDeliveries.findIndex((p) => p.text === text);
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  releaseUserInput(bridge.pendingDeliveries[i]);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export function bridgeWatchDelivery(bridge: any, text: string, cid?: string, queueId?: string): DeliveryWatch {
  const entry: DeliveryWatch = { text, room: bridge.roomId, cid: cid || null, queueId: queueId || null };
  const check = () => {
    if (!bridge.pendingDeliveries.includes(entry)) return;
    // The initial timer already waited the full grace period. Do not
    // extend it after a clock correction. A busy turn has no time limit.
    if (!bridge.isIdleNow()) {
      entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
      entry.timer.unref?.();
      return;
    }
    bridge.pendingDeliveries.splice(bridge.pendingDeliveries.indexOf(entry), 1);
    unknownDelivery(bridge, entry);
  };
  // No periodic work during the initial grace window. A long busy turn
  // gets the same opportunity to consume its pending prompts as before.
  entry.timer = setTimeout(check, DELIVERY_MAX_WAIT_MS);
  entry.timer.unref?.();
  bridge.pendingDeliveries.push(entry);
  if (bridge.pendingDeliveries.length > 50) {
    const old = bridge.pendingDeliveries.shift();
    if (old) {
      clearTimeout(old.timer);
      unknownDelivery(bridge, old);
    }
  }
  return entry;
}

/** On session switch, fail all unconfirmed remote messages from the old session (so identical text in the new session cannot falsely confirm them). */
export function bridgeAbandonDeliveries(bridge: any, error: string) {
  clearMessageDelivery(bridge);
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

/**
 * Busy input: record only when streamingBehavior is steer / followUp. Idle prompts omit this field.
 * Do not mutate event.text. Callers must return undefined so user input isn't treated as handled.
 */
export function bridgeNoteQueuedInput(bridge: any, event: any) {
  if (!event || typeof event !== "object") return;
  if (observeUserInput(bridge, event)) return;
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
  // Compare only the previews. Large drafts must not be copied into the
  // signature on each turn boundary or kept there after the input changes.
  const steeringText: string[] = bridge.steeringQueue.map(clipQueueBody);
  const followUpText: string[] = bridge.followUpQueue.map(clipQueueBody);
  const sig = JSON.stringify(steeringText) + "\n" + JSON.stringify(followUpText);
  if (sig === bridge.queueSig) return;
  bridge.queueSig = sig;
  const steering = steeringText.map(content => ({ role: "user", content }));
  const followUp = followUpText.map(content => ({ role: "user", content }));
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
    log("Failed to broadcast remote queue state:", remoteErrorCode(e));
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
    sessionRevision: bridge.sessionRevision,
    segment,
    source: REMOTE_QUEUE_SOURCE,
    text,
    textHash: remoteQueueTextHash(text),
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
  if (baseHash && baseHash !== item.textHash) {
    throw new RemoteError("queue_conflict", "This pending message has been modified by another client. Reload the full text before editing.");
  }
  item.text = text;
  item.textHash = remoteQueueTextHash(text);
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

function queuedSessionError(bridge: any, item: RemoteQueueItem): RemoteError | null {
  return item.sessionRevision !== bridge.sessionRevision || !checkSessionBinding(bridge)
    ? new RemoteError("session_switched", "Target session changed before the message could run.") : null;
}

/** Hand a pending item to pi; mark injected before injecting so it can no longer be edited.
 *  Injection failures mark it failed via deliverText's sync/async paths by queueId. */
export function bridgeInjectRemoteQueueItem(bridge: any, item: RemoteQueueItem, forceSteer = false) {
  // Recheck before injecting: item must still be in queue and pending. An item canceled or cleared during abort wait
  // must never be injected even if the caller holds an old reference.
  if (item.status !== "pending" || item.canceled || !bridge.remoteQueue.includes(item)) return;
  const blocked = queuedSessionError(bridge, item) || bridge.cannotPrompt() ||
    promptSelectionError(bridge, item.expectedSelection, item.images);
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

// A cached busy flag helps render the UI but cannot confirm a stop or
// authorize a new prompt. The Pi context may temporarily be unavailable.
function interruptIdle(bridge: any): boolean | undefined {
  try {
    const idle = bridge.ctx?.isIdle?.();
    if (typeof idle === "boolean") return idle;
  } catch { /* Wait for a positive reading after the interrupt. */ }
  return undefined;
}

// Remember only the boundary held back by this Send now. A delayed
// rejection must never release a newer turn or another session's queue.
const queueInterrupts = new WeakMap<object, { id: string; room: string; session: number; settled: boolean }>();

function resumeInterruptedQueue(bridge: any, id: string) {
  const wait = queueInterrupts.get(bridge);
  if (!wait || wait.id !== id) return;
  queueInterrupts.delete(bridge);
  if (wait.settled && wait.room === bridge.roomId && wait.session === bridge.sessionRevision &&
      !bridge.pendingStop && !bridge.remoteQueueInterrupting && !bridge.closing && !bridge.shareBlocked &&
      checkSessionBinding(bridge) && interruptIdle(bridge)) {
    bridge.flushRemoteQueue("idle");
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
  const mismatch = queuedSessionError(bridge, item) || promptSelectionError(bridge, item.expectedSelection, item.images);
  if (mismatch) throw mismatch;
  const idle = args?.interrupt === false ? true : interruptIdle(bridge);
  if (idle === undefined) throw new RemoteError("busy", "Pi could not confirm its status. The message is still pending.");
  if (!idle) {
    if (!bridge.ctx || typeof bridge.ctx.abort !== "function") {
      throw new RemoteError("unsupported", "Interrupt is not supported in the current context; cannot send immediately");
    }
    // A session switch can retire this wait before Pi resolves abort().
    // The old waiter must never clear a later room's interrupt.
    let retire!: () => void;
    const retired = new Promise<void>(resolve => { retire = resolve; });
    bridge.retireQueueInterrupt = retire;
    queueInterrupts.set(bridge, { id, room: bridge.roomId, session: bridge.sessionRevision, settled: false });
    let rejection: { error: unknown } | undefined;
    // One elapsed-time budget covers both the host's response and the
    // subsequent idle transition. Never inject from a late resolution.
    const deadline = performance.now() + INTERRUPT_WAIT_MS;
    try {
      bridge.noteTurnStopped("remote");
      const r = bridge.ctx.abort();
      if (r && typeof r.then === "function") {
        await bridge.withTimeout(Promise.race([r, retired]), Math.max(1, deadline - performance.now()), "abort");
      }
      while (bridge.retireQueueInterrupt === retire && item.status === "pending" && !item.canceled &&
          bridge.remoteQueue.includes(item) && !queuedSessionError(bridge, item)) {
        const left = deadline - performance.now();
        if (left <= 0) throw new RemoteError("timeout");
        if (interruptIdle(bridge)) break;
        await new Promise((res) => setTimeout(res, Math.min(150, left)));
      }
    } catch (error) {
      if (bridge.retireQueueInterrupt === retire && !bridge.pendingStop && !interruptIdle(bridge)) bridge.turnStopped = false;
      if (item.status === "pending" && !item.canceled) {
        if (remoteErrorCode(error) === "timeout" || performance.now() >= deadline) {
          if (bridge.retireQueueInterrupt === retire) queueInterrupts.delete(bridge);
          throw new RemoteError("busy", "Interrupting the current operation timed out; the message is still pending. Please try again later.");
        }
        rejection = { error };
      }
    } finally {
      if (bridge.retireQueueInterrupt === retire) bridge.retireQueueInterrupt = null;
    }
    // A canceled selection or rejected abort will not start a new
    // turn. If Pi actually settled, restore the normal FIFO boundary.
    if (item.canceled || rejection) {
      resumeInterruptedQueue(bridge, id);
      if (rejection && item.status === "pending") throw rejection.error;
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
  if (item.status === "failed") {
    resumeInterruptedQueue(bridge, id);
    throw new RemoteError(item.code || "internal", item.error || "Injection failed");
  }
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** Flush at turn boundary: turn_end releases only steer; agent_settled/idle releases all in FIFO order.
 *  Stop at the first item whose segment isn't eligible yet so ordering is strictly preserved. */
export function bridgeFlushRemoteQueue(bridge: any, kind: "turn_end" | "settled" | "idle" = "idle") {
  if (bridge.pendingStop || bridge.remoteQueueFlushing || !bridge.roomId) return;
  if (bridge.remoteQueueInterrupting) {
    const wait = queueInterrupts.get(bridge);
    if (wait && kind !== "idle") wait.settled = kind === "settled";
    return;
  }
  queueInterrupts.delete(bridge);
  const allowFollowUp = kind !== "turn_end";
  const batch: RemoteQueueItem[] = [];
  for (const item of bridge.remoteQueue) {
    if (item.status !== "pending") continue;
    if (item.segment === "follow_up" && !allowFollowUp) break;
    batch.push(item);
  }
  if (!batch.length) return;
  bridge.remoteQueueFlushing = true;
  if (kind === "settled") duringDeferredBatch(bridge, true);
  try {
    for (const item of batch) {
      if (item.status !== "pending") continue;
      bridge.injectRemoteQueueItem(item);
    }
  } finally {
    if (kind === "settled") duringDeferredBatch(bridge, false);
    bridge.remoteQueueFlushing = false;
  }
}

/** Session end/switch: buffers do not cross sessions. Fail old pending items and emit failure frames for those with cid. */
export function bridgeResetRemoteQueueForSession(bridge: any, error: string, code: string, room?: string | null) {
  bridge.pendingStop = null;
  queueInterrupts.delete(bridge);
  bridge.retireQueueInterrupt?.();
  bridge.retireQueueInterrupt = null;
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
  log("Injection failed:", remoteErrorCode({ code }));
  const target = room || bridge.roomId;
  if (!target) return;
  // Phase 3 (tier b): for an enc room the failure frame must not carry
  // the plaintext either -- the relay retires the pending echo by cid /
  // h, mirroring markRemoteFailed's cid-first discipline. The matched
  // echo entry is consumed so a later identical user message cannot
  // inherit its echoH.
  if (roomRequiresSealing(bridge, target)) {
    const current = target === bridge.roomId;
    const entry = bridge.roomKeyCache.get(target);
    // Do not consume a matching echo from a different room after a switch.
    let i = -1;
    if (current && cid) i = bridge.pendingRemoteEchoes.findIndex((p) => p.cid === cid);
    if (current && !cid) {
      for (let j = bridge.pendingRemoteEchoes.length - 1; j >= 0; j--) {
        if (remoteEchoMatchesText(bridge.pendingRemoteEchoes[j].text, text)) { i = j; break; }
      }
    }
    const hit = i >= 0 ? bridge.pendingRemoteEchoes.splice(i, 1)[0] : null;
    const extra: any = { code: remoteErrorCode({ code }), enc: 1 };
    if (hit) extra.h = hit.h;
    else if (entry) extra.h = remoteHashOf(entry.rck, text);
    if (validCid(cid)) extra.cid = cid;
    if (!current) {
      if (bridge.authed && (extra.h || extra.cid)) {
        bridge.send({ type: "remote_message_failed", room: target, ...extra }, { essential: true });
      }
      return;
    }
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_failed", at: Date.now(), ...extra }, true);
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
    bridge.pendingRemoteEchoes.push({ ...(cid ? {} : { text }), h, cid: cid || null });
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
  if (!validPromptArgs(kind, args)) throw new RemoteError("bad_args", "Invalid message, attachment or delivery options");
  if (bridge.pendingStop) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const text = args.message.trim();
  // Validate the entire request before enqueueing or echoing. Invalid
  // images cannot disappear silently while the accompanying text sends.
  const images = (args.images || []).map((image: any) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
  // An outbox retry can carry a different command or dedupeKey after a reconnect.
  // Reuse a still-pending item, but never infer successful delivery from an old cid.
  // The state event already carries all rows. A command receipt must fit
  // independently of how many other messages are waiting.
  const cid = args.cid;
  if (alreadyAcceptedCid(bridge, cid)) {
    const pending = bridge.remoteQueue.find((item) => item.cid === cid && item.status === "pending");
    if (pending) return { disposition: "queued", queueId: pending.id };
    throw new RemoteError("result_unknown");
  }
  const selectionError = promptSelectionError(bridge, args?.expectedSelection, images);
  if (selectionError) throw selectionError;
  let behavior = args.streamingBehavior;
  if (kind === "steer") behavior = "steer";
  if (kind === "follow_up") behavior = "followUp";
  // Only prompt may dispatch extension commands (rpc-commands.md §Prompting);
  // enable expansion only when web explicitly picks a command from get_commands, never for arbitrary text starting with /.
  const expandPromptTemplates = args.expandPromptTemplates === true;
  if (expandPromptTemplates) {
    const catalog = bridge.commandCatalog();
    if (catalog) {
      const name = text.replace(/^\//, "").split(/\s+/, 1)[0];
      if (!name || !catalog.some((c: any) => c && String(c.name) === name)) {
        throw new RemoteError("not_found", "No executable command on this host: " + text.split(/\s+/, 1)[0] + " (use get_commands to refresh the list)");
      }
    }
  }
  // Pi may report idle before abort returns. Keep new sends behind
  // the queue until the selected prompt or the held settlement runs.
  if (bridge.remoteQueueInterrupting && expandPromptTemplates) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const idle = !bridge.remoteQueueInterrupting && bridge.isIdleNow();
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
    return { disposition: "queued", queueId: item.id };
  }
  // Idle with pending items: flush them in order first so the new prompt doesn't cut ahead.
  if (idle && hasPending) bridge.flushRemoteQueue("idle");
  const dispatched = bridge.deliverText(text, behavior || "steer", images, cid, { expandPromptTemplates });
  if (dispatched) return { disposition: "dispatched", expanded: true };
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

/** Capture the exact owners before abort can settle a watch or change the queue. */
export function bridgeCaptureAbortQueue(bridge: any) {
  const editor: ReturnType<typeof bridgeEditorTextApi> = bridge.editorTextApi();
  const pending: boolean | null = bridge.pendingMessagesNow();
  const queued: string[] = bridge.steeringQueue.concat(bridge.followUpQueue);
  const hits: DeliveryWatch[] | null = editor && pending && queued.length ? bridge.matchQueueDeliveries(queued) : null;
  return { pending, queued, hits, beforeText: editor ? editor.get() : null, editor };
}

/** A text match alone cannot distinguish a local draft from a remote submission. */
export function bridgeMatchQueueDeliveries(bridge: any, queued: string[]): DeliveryWatch[] | null {
  const hits = queuedInputWatches(bridge);
  if (!hits || hits.length !== queued.length || !hits.every((hit, i) => matchesDeliveryText(hit.text, queued[i]))) return null;
  return hits;
}

/**
 * After remote stop, TUI appends queued steer/followUp items into the terminal input box and clears pending messages.
 * Only when pending transitioned from true to false, every copy matches a remote delivery, and editor text equals the joined output:
 * restore the editor to its pre-abort draft, mark those deliveries stopped, and clear the queue mirror.
 * Copies hold full text (never compare against the 8000-char preview sent to web clients).
 * Leave the editor untouched if messages remain pending, there is no UI, or text doesn't match.
 */
export function bridgeHandBackAbortedQueue(bridge: any, snap: ReturnType<typeof bridgeCaptureAbortQueue>): void {
  try {
    if (snap.pending !== true) return;
    if (bridge.pendingMessagesNow() !== false) return;
    const editor = snap.editor;
    if (!editor || snap.beforeText === null) return;
    const { hits } = snap;
    if (!hits || !hits.every(hit => bridge.pendingDeliveries.includes(hit))) return;
    const afterText = editor.get();
    if (afterText === null || afterText !== bridge.tuiJoinedQueue(snap.queued, snap.beforeText)) return;
    editor.set(snap.beforeText);
    for (const hit of hits) {
      discardRejectedInput(bridge, hit);
      if (!bridge.dropDeliveryEntry(hit)) continue;
      bridge.failRemote(hit.text, "Stopped; this queued message was not delivered to the session", hit.room, hit.cid, "aborted");
    }
    bridge.publishQueue();
  } catch (e: any) {
    log("Failed to hand back aborted remote queue:", remoteErrorCode(e));
  }
}

/** Official pi RPC abort (rpc-commands.md §abort): abort and wait until idle.
 *  Runs outside the serial command queue (IMMEDIATE_COMMANDS) so it can interrupt a blocked command.
 *  Wait is capped at 10s (relay gives abort a 20s timeout).
 *  TUI abort restores queued items into the editor; remote queued items must be handed back after abort returns. */
export async function bridgeCmdAbort(bridge: any) {
  if (!checkSessionBinding(bridge)) throw new RemoteError("session_switched");
  if (!bridge.ctx || typeof bridge.ctx.abort !== "function") throw new RemoteError("unsupported", "abort is not supported in the current context");
  if (bridge.pendingStop) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const room = bridge.roomId;
  const session = bridge.sessionRevision;
  const stop = new Set<DeliveryWatch>();
  const deadline = performance.now() + INTERRUPT_WAIT_MS;
  const current = () => bridge.pendingStop === stop && bridge.roomId === room &&
    session === bridge.sessionRevision && checkSessionBinding(bridge);
  queueInterrupts.delete(bridge);
  bridge.pendingStop = stop;
  try {
    const snap = bridge.captureAbortQueue();
    // abort() can emit turn_end / agent_settled synchronously. Cancel the
    // extension-owned buffer first so neither boundary can start a new turn.
    // Messages from another session must never be touched by a late result.
    bridge.failAllPendingRemoteQueue("Stopped; pending message was not delivered to the session", "aborted");
    bridge.noteTurnStopped("remote");
    const r = bridge.ctx.abort();
    if (r && typeof r.then === "function") await bridge.withTimeout(r, Math.max(1, deadline - performance.now()), "abort");
    if (!current()) throw new RemoteError("session_switched");
    bridge.handBackAbortedQueue(snap);
    while (current()) {
      if (interruptIdle(bridge)) return { ok: true };
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new RemoteError("timeout", "The host did not stop in time. Check the session before trying again.");
      await new Promise((resolve) => setTimeout(resolve, Math.min(150, remaining)));
    }
    throw new RemoteError("session_switched");
  } catch (error) {
    if (current() && !interruptIdle(bridge)) bridge.turnStopped = false;
    throw error;
  } finally {
    if (bridge.pendingStop === stop) {
      const sameSession = current();
      bridge.pendingStop = null;
      // A matched handback removed its own watches. Never turn an
      // unrecognized editor change or a failed stop into a rejection.
      if (sameSession) for (const watch of stop) {
        if (bridge.dropDeliveryEntry(watch)) unknownDelivery(bridge, watch);
      }
    }
  }
}

// ================ [source: extension/src/room-commands.ts] ================
const SEALED_ROOM_COMMANDS = new Set<string>(PROTOCOL.sealedRoomCommands);
const ROOM_MESSAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);
const ROOM_COMMAND_BINDING = /^[a-f0-9]{32}$/;
const ROOM_COMMAND_KEYS = new Set([
  "type", "room", "command", "binding", "dedupeKey", "expectedDeviceId",
  "expectedAccountId", "expectedClearedAt", "expectedAccessRevision", "args",
]);

function roomCommandObject(v: any) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Keep only the original key and the public response coordinates. A
 * successful fork can move the live bridge to a different room before
 * it replies. The new room must never be used to seal the old reply. */
export type RoomCommandContext = {
  room: string;
  command: string;
  rck: Buffer;
  binding: string | null;
};

export function roomRequiresSealing(bridge: any, room: string): boolean {
  return !!(bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms.has(room) ||
    bridge.keyStaleRooms.has(room) || bridge.roomKeyCache.has(room));
}

export function confirmedRoomKey(bridge: any, room: string): Buffer {
  // Do not mint a new key while receiving a request. Only a verified
  // registration can authorize access to an existing conversation.
  const state = bridge.keyState;
  const key = bridge.roomKeyCache.get(room);
  if (!bridge.authed || bridge.relayAuth !== "key" || !bridge.contentReady() ||
      (state && (state.stage !== "ready" || state.gen !== bridge.gen || state.roomId !== room)) ||
      bridge.confirmedRoom !== room || bridge.keyStaleRooms.has(room) || bridge.encWriteRejected ||
      !bridge.relayEncRooms.has(room) || !key?.rck) throw new RemoteError("crypto_required");
  return key.rck;
}

function checkCommandCiphertext(ct: unknown): asserts ct is string {
  if (typeof ct !== "string" || ct.length < 40 || ct.length % 4) throw new RemoteError("crypto_required");
  if (ct.length > PROTOCOL.limits.roomCommandCtMax) throw new RemoteError("payload_too_large");
  const pad = ct.endsWith("==") ? 2 : ct.endsWith("=") ? 1 : 0;
  if (ct.length / 4 * 3 - pad > PROTOCOL.limits.roomCommandBytes + 28) throw new RemoteError("payload_too_large");
  // Buffer.from(base64) tolerates extra characters and non-canonical
  // padding. Check both before allocating a decoded buffer.
  if (/[^A-Za-z0-9+/]/.test(ct.slice(0, ct.length - pad)) ||
      (pad === 2 && !/[AQgw]==$/.test(ct)) || (pad === 1 && !/[AEIMQUYcgkosw048]=$/.test(ct))) {
    throw new RemoteError("crypto_required");
  }
}

export function roomCommandContext(bridge: any, msg: any, room: string, command: string): RoomCommandContext | null {
  if (!SEALED_ROOM_COMMANDS.has(command) && command !== "queue_cancel") return null;
  const outer = msg.args;
  if (!roomRequiresSealing(bridge, room)) {
    if (outer?.enc !== undefined || outer?.ct !== undefined || outer?.binding !== undefined) {
      throw new RemoteError("crypto_required");
    }
    return null;
  }
  const rck = confirmedRoomKey(bridge, room);
  if (!room || msg.room !== room || msg.command !== command) throw new RemoteError("session_switched");
  if (command === "queue_cancel") {
    if (!roomCommandObject(outer) || Object.keys(outer).length !== 1 ||
        typeof outer.id !== "string" || !/^rq_[a-f0-9]{12}$/.test(outer.id)) throw new RemoteError("bad_args");
    return { room, command, rck, binding: null };
  }
  if (!roomCommandObject(outer) || outer.enc !== 1 ||
      typeof outer.binding !== "string" || !ROOM_COMMAND_BINDING.test(outer.binding) ||
      Object.keys(outer).some(k => k !== "enc" && k !== "ct" && k !== "binding" && k !== "cid") ||
      (ROOM_MESSAGE_COMMANDS.has(command) ? !validCid(outer.cid) : Object.hasOwn(outer, "cid"))) {
    throw new RemoteError("crypto_required");
  }
  checkCommandCiphertext(outer.ct);
  return { room, command, rck, binding: outer.binding };
}

/** Decrypt only once the serialized operation actually starts. Recheck
 * the active key, device and account after waiting behind a model call. */
export function openRoomCommand(bridge: any, msg: any, context: RoomCommandContext): any {
  const { room, command, rck, binding } = context;
  if (confirmedRoomKey(bridge, room) !== rck) throw new RemoteError("session_switched");
  if (binding === null) return { id: msg.args.id };
  const identity = deviceIdentity(process.env, bridge.platform);
  const device = bridge.deviceKey?.deviceId;
  if (!device || msg.expectedDeviceId !== device || (identity.deviceId && identity.deviceId !== device) ||
      msg.expectedAccountId !== identity.accountId ||
      (bridge.keyState && bridge.keyState.accountId !== msg.expectedAccountId) ||
      !Number.isSafeInteger(msg.expectedClearedAt) || msg.expectedClearedAt < 0 ||
      (msg.expectedAccessRevision !== undefined && (typeof msg.expectedAccessRevision !== "string" ||
        !ROOM_COMMAND_BINDING.test(msg.expectedAccessRevision))) ||
      typeof msg.dedupeKey !== "string" || !msg.dedupeKey || msg.dedupeKey.length > 128) {
    throw new RemoteError("session_switched");
  }
  const text = decryptTextCt(rck, msg.args.ct);
  if (!text) throw new RemoteError("crypto_required");
  if (Buffer.byteLength(text) > PROTOCOL.limits.roomCommandBytes) throw new RemoteError("payload_too_large");
  let value: any;
  try { value = JSON.parse(text); } catch { throw new RemoteError("crypto_required"); }
  if (!roomCommandObject(value) || !roomCommandObject(value.args) ||
      Object.keys(value).some(k => !ROOM_COMMAND_KEYS.has(k)) || value.type !== "room.command" ||
      value.room !== room || value.command !== command || value.binding !== binding ||
      value.dedupeKey !== msg.dedupeKey || value.expectedDeviceId !== device ||
      value.expectedAccountId !== msg.expectedAccountId || value.expectedClearedAt !== msg.expectedClearedAt ||
      value.expectedAccessRevision !== msg.expectedAccessRevision ||
      (ROOM_MESSAGE_COMMANDS.has(command) && value.args.cid !== msg.args.cid)) {
    throw new RemoteError("crypto_required");
  }
  return value.args;
}

export function sealRoomResult(context: RoomCommandContext, data: any): any {
  const { room, command, rck, binding } = context;
  if (binding === null) return { ok: true, id: data.id };
  const text = JSON.stringify({ type: "room.result", room, command, binding, data: data ?? null });
  if (Buffer.byteLength(text) > PROTOCOL.limits.roomCommandBytes) throw new RemoteError("payload_too_large");
  const ct = encryptTextCt(rck, text);
  if (ct.length > PROTOCOL.limits.roomCommandCtMax) throw new RemoteError("payload_too_large");
  return { enc: 1, binding, ct };
}

type PendingRoomReplies = {
  socket: any; room: string; gen: number; access: number;
  device: string; account: string; ack: string;
  bytes: number; frames: string[]; timer?: ReturnType<typeof setTimeout>;
};

const pendingRoomReplies = new WeakMap<object, PendingRoomReplies>();

function sameRoomTransition(bridge: any, saved: PendingRoomReplies) {
  return bridge.ws === saved.socket && bridge.roomId === saved.room && bridge.gen === saved.gen &&
    bridge.keyState?.accountId === saved.account && bridge.deviceKey?.deviceId === saved.device &&
    bridge.ackReportedFp === saved.ack && (bridge.shareGeneration || 0) === saved.access;
}

export function discardRoomReplies(bridge: any) {
  const saved = pendingRoomReplies.get(bridge);
  if (!saved) return;
  pendingRoomReplies.delete(bridge);
  if (saved.timer) clearTimeout(saved.timer);
}

/** A fork or navigation can finish while the next room is registering.
 * The relay accepts no business traffic in this interval. Keep already
 * sealed results under the original request's binding. Never re-encrypt
 * a previous reply for its destination or repeat the command. */
export function waitForRoomActivation(bridge: any, frame: any, wire: string): boolean {
  const state = bridge.keyState;
  if (frame?.type !== "command_result" || !state || state.stage === "ready" || !bridge.authed ||
      !["probe", "declare", "migrate"].includes(state.stage) || state.roomId !== bridge.roomId ||
      state.gen !== bridge.gen || !bridge.deviceKey || !bridge.ackReportedFp) return false;
  let saved = pendingRoomReplies.get(bridge);
  if (!saved || !sameRoomTransition(bridge, saved)) {
    discardRoomReplies(bridge);
    saved = {
      socket: bridge.ws, room: bridge.roomId, gen: bridge.gen, access: bridge.shareGeneration || 0,
      device: bridge.deviceKey.deviceId, account: state.accountId, ack: bridge.ackReportedFp,
      frames: [], bytes: 0,
    };
    const expire = () => {
      if (pendingRoomReplies.get(bridge) === saved) discardRoomReplies(bridge);
    };
    const current = saved;
    saved.timer = setTimeout(() => {
      if (pendingRoomReplies.get(bridge) !== current) return;
      // Only a still-running source check or migration extends the
      // normal handoff window. Do not keep an unrelated reply alive.
      if (sameRoomTransition(bridge, current) && !bridge.shareBlocked &&
          (state.stage === "probe" || state.stage === "migrate")) {
        current.timer = setTimeout(expire, PROTOCOL.limits.migrationIdleMs - 12000);
        current.timer.unref?.();
      } else expire();
    }, 12000);
    saved.timer.unref?.();
    pendingRoomReplies.set(bridge, saved);
  }
  // A metadata-only session operation reports the newly bound id.
  // Unrelated reads that raced a switch must be refreshed in that room.
  const data = frame.data;
  const protectedData = data?.enc === 1 && typeof data.binding === "string" && ROOM_COMMAND_BINDING.test(data.binding) &&
    typeof data.ct === "string" && Object.keys(data).length === 3;
  const switched = data?.sessionId === saved.room && data.ok === true && data.cancelled === false &&
    (data.kind === "new_session" || data.kind === "switch_session") &&
    Object.keys(data).every(k => ["ok", "kind", "cancelled", "sessionId", "sessionFile"].includes(k));
  const code = !frame.ok ? (Object.hasOwn(PROTOCOL.errors, frame.code) ? frame.code : "internal") :
    !protectedData && !switched ? "session_switched" :
    saved.bytes + Buffer.byteLength(wire) > PROTOCOL.limits.roomCommandCtMax ? "payload_too_large" : "";
  if (code) wire = JSON.stringify({ type: "command_result", id: frame.id, room: frame.room, ok: false, code });
  if (saved.frames.length >= 128) return false;
  saved.frames.push(wire);
  saved.bytes += Buffer.byteLength(wire);
  return true;
}

export function releaseRoomReplies(bridge: any) {
  const saved = pendingRoomReplies.get(bridge);
  if (!saved) return;
  discardRoomReplies(bridge);
  if (!sameRoomTransition(bridge, saved) || bridge.shareBlocked || !canShareSession(bridge)) return;
  try { confirmedRoomKey(bridge, saved.room); } catch { return; }
  for (const wire of saved.frames) {
    if (!bridge.sendRaw(wire, { essential: true }, "command_result")) break;
  }
}

// ================ [source: extension/src/live-preview.ts] ================
type LiveSlot = { kind: "text" | "thinking" | "toolCall"; chars: number; done: boolean };
export type LiveProgress = {
  room: string;
  generation: number;
  timestamp: number;
  source: any;
  slots: LiveSlot[];
};

const LIVE_LAST_INDEX = 128;
const LIVE_LIMIT = Math.floor(PROTOCOL.limits.livePreviewCtMax / 4) * 3 - 28;

/** Pi owns the partial. A provider burst can mutate it many deltas
 * ahead of the event currently being forwarded. Retain a reference and
 * counts only. Copying or measuring the growing text on every update
 * would be quadratic and could duplicate the next queued fragment. */
export function trackLiveProgress(bridge: any, event: any) {
  if (!bridge.deviceKey || bridge.shareBlocked || bridge.authFailed) {
    if (bridge.liveProgress) bridge.liveProgress = null;
    return;
  }
  const t = event.type;
  if (t === "message_start") {
    const source = event.message;
    if (source?.role !== "assistant") return;
    bridge.liveProgress = Number.isSafeInteger(source.timestamp) && source.timestamp >= 0 && !bridge.turnStopped
      ? { room: bridge.roomId, generation: bridge.gen, timestamp: source.timestamp, source, slots: [] }
      : null;
    return;
  }
  const live: LiveProgress | null = bridge.liveProgress;
  if (!live) return;
  if (live.room !== bridge.roomId || live.generation !== bridge.gen || bridge.turnStopped ||
      (t === "message_end" && event.message?.role === "assistant") || t === "agent_end" || t === "agent_settled" ||
      t === "turn_end" || t === "turn_start" || t === "agent_start" || t === "session_tree") {
    bridge.liveProgress = null;
    return;
  }
  if (t !== "message_update") return;
  const change = event.assistantMessageEvent;
  if (!change || typeof change.type !== "string") return;
  if (change.type === "done" || change.type === "error") {
    bridge.liveProgress = null;
    return;
  }
  const source = change.partial || event.message;
  if (source && source.role === "assistant") {
    if (source.timestamp !== live.timestamp) { bridge.liveProgress = null; return; }
    live.source = source;
  }
  const kind = change.type.startsWith("text_") ? "text" : change.type.startsWith("thinking_") ?
    "thinking" : change.type.startsWith("toolcall_") ? "toolCall" : null;
  if (!kind) return;
  const i = change.contentIndex;
  if (!Number.isSafeInteger(i) || i < 0 || i > LIVE_LAST_INDEX) { bridge.liveProgress = null; return; }
  let slot = live.slots[i];
  if (!slot || slot.kind !== kind || change.type.endsWith("_start")) {
    slot = live.slots[i] = { kind, chars: 0, done: false };
  }
  if (typeof change.delta === "string") slot.chars += change.delta.length;
  if (change.type.endsWith("_end")) {
    slot.done = true;
    if (typeof change.content === "string") slot.chars = change.content.length;
  }
}

/** Exact UTF-8 cost of a JSON string, scanning only the suffix that
 * could fit. Include both halves of an emoji, even at the cut point. */
function liveTail(value: string, end: number, bytes: number) {
  let start = end;
  let used = 0;
  while (start && used < bytes) {
    const c = value.charCodeAt(start - 1);
    const pair = c >= 0xdc00 && c <= 0xdfff && start >= 2 &&
      value.charCodeAt(start - 2) >= 0xd800 && value.charCodeAt(start - 2) <= 0xdbff;
    const cost = pair ? 4 : c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13
      ? 2 : c < 32 || (c >= 0xd800 && c <= 0xdfff) ? 6 : c < 128 ? 1 : c < 2048 ? 2 : 3;
    if (used + cost > bytes) break;
    used += cost;
    start -= pair ? 2 : 1;
  }
  return { text: value.slice(start, end), used, cut: start !== 0 };
}

// Tool arguments can be deeply nested or larger than the entire frame.
// Bound inspection before serialization, independently from the text.
function smallLiveArgs(args: any): boolean {
  let nodes = 0;
  let chars = 0;
  function fits(v: any, depth: number): boolean {
    if (depth > 8 || ++nodes > 256) return false;
    if (typeof v === "string") return (chars += v.length) <= 8192;
    if (!v || typeof v !== "object") return v === null || typeof v === "boolean" || Number.isFinite(v);
    if (Array.isArray(v)) return v.length <= 256 && v.every(item => fits(item, depth + 1));
    for (const k in v) {
      if (!Object.hasOwn(v, k)) continue;
      if ((chars += k.length) > 8192 || !fits(v[k], depth + 1)) return false;
    }
    return true;
  }
  return !!args && typeof args === "object" && !Array.isArray(args) && fits(args, 0);
}

function liveProjection(live: LiveProgress) {
  const { source, slots, timestamp } = live;
  if (source?.role !== "assistant" || source.timestamp !== timestamp || !Array.isArray(source.content)) return null;
  const content: any[] = [];
  const message: any = { role: "assistant", timestamp, stopReason: "pending", content };
  for (const field of ["provider", "model"]) {
    if (typeof source[field] === "string" && source[field].length <= 256) message[field] = source[field];
  }
  let partial = false;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const block = source.content[i];
    if (!slot) { partial = true; content.push({ type: "text", text: "" }); continue; }
    if (slot.kind !== "toolCall") {
      content.push({ type: slot.kind, [slot.kind]: "" });
      continue;
    }
    const safe = (v: unknown) => typeof v === "string" && v.length <= 256 ? v : "";
    const id = safe(block?.id), name = safe(block?.name);
    if (!id || !name) partial = true;
    content.push({ type: "toolCall", id, name, arguments: {} });
  }
  let left = LIVE_LIMIT - Buffer.byteLength(JSON.stringify(message));
  if (left < 0) return null;
  for (let i = slots.length - 1; i >= 0; i--) {
    const slot = slots[i];
    if (!slot) continue;
    const block = source.content[i];
    if (block?.type !== slot.kind) { partial = true; continue; }
    if (slot.kind === "toolCall") {
      // An in-progress argument object can contain future data. Its
      // complete version arrives with toolcall_end.
      if (!slot.done || !left || !smallLiveArgs(block.arguments)) { partial = true; continue; }
      const cost = Buffer.byteLength(JSON.stringify(block.arguments)) - 2;
      if (cost > left) { partial = true; continue; }
      content[i].arguments = block.arguments;
      left -= cost;
    } else {
      const raw = block[slot.kind];
      if (typeof raw !== "string") { partial = true; continue; }
      const tail = liveTail(raw, Math.min(raw.length, slot.chars), left);
      if (tail.cut || raw.length < slot.chars) partial = true;
      content[i][slot.kind] = tail.text;
      left -= tail.used;
    }
  }
  return { message, partial };
}

/** A replay is a point in the normal socket order. No asynchronous
 * boundary between flushing the last delta and handing off the preview.
 * The response is never queued for another room or connection. */
export function answerLivePreview(bridge: any, request: any) {
  const { room, requestId } = request;
  if (!bridge.authed || !bridge.connected || !bridge.ws || bridge.shareBlocked ||
      typeof room !== "string" || !room || room.length > 128 ||
      typeof requestId !== "string" || !/^[0-9a-f]{32}$/.test(requestId)) return;
  const ws = bridge.ws;
  const send = (data: any) => {
    if (bridge.ws === ws && bridge.authed && !bridge.shareBlocked) {
      bridge.send({ type: "live_preview_result", room, requestId, ...data }, { essential: true });
    }
  };
  const live: LiveProgress | null = bridge.liveProgress;
  if (!live || room !== bridge.roomId || room !== live.room || live.generation !== bridge.gen ||
      !bridge.busy || bridge.turnStopped || bridge.pendingImageAddress || Object.keys(request).length !== 3 ||
      !canShareSession(bridge)) return send({ ok: false });
  try {
    const rck = confirmedRoomKey(bridge, room);
    bridge.flushPending();
    if (bridge.ws !== ws || bridge.liveProgress !== live || bridge.roomId !== room || live.generation !== bridge.gen ||
        confirmedRoomKey(bridge, room) !== rck) return send({ ok: false });
    const preview = liveProjection(live);
    if (!preview) return send({ ok: false });
    const message = sealBody(rck, preview.message);
    if (message.ct.length > PROTOCOL.limits.livePreviewCtMax) return send({ ok: false });
    send({ ok: true, message, ...(preview.partial && { partial: true }) });
  } catch { send({ ok: false }); }
}

// ================ [source: extension/src/live-usage.ts] ================
type TokenCount = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
type SessionTotals = {
  linear: boolean;
  counts: { userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number };
  usage: {
    tokens: TokenCount;
    cost: number;
    usageByKind: Record<string, { count: number; tokens: TokenCount; cost: number }>;
    costByModel: Record<string, number>;
  };
};
type Accounting = {
  totals: SessionTotals;
  count: number;
  first: WeakRef<object>;
  last: WeakRef<object>;
};
type Reading = {
  room: string;
  gen: number;
  manager: WeakRef<object>;
  count: number;
  leaf: WeakRef<object>;
  messages?: number;
  accounting?: Accounting;
  context?: { model: WeakRef<object>; window: number; provider: string; id: string; usage: any };
};

// Pi 1.10 documents the session as append-only. Keep numbers and weak
// identity checks, never the manager, messages, or provider credentials.
const currentReadings = new WeakMap<object, Reading>();
const usageRequests = new WeakMap<object, { timer: NodeJS.Immediate; room: string; gen: number; socket: any }>();

export function resetLiveUsage(bridge: any) {
  const pending = usageRequests.get(bridge);
  if (pending) clearImmediate(pending.timer);
  usageRequests.delete(bridge);
  currentReadings.delete(bridge);
}

function liveReading(bridge: any, manager: any): Reading | undefined {
  if (!bridge.roomId || !manager || typeof manager.getSessionId !== "function") return;
  const room = manager.getSessionId();
  if (room !== bridge.roomId) throw new RemoteError("session_switched");
  if (typeof manager.getEntryCount !== "function" || typeof manager.getLeafEntry !== "function") return;
  const count = manager.getEntryCount();
  const leaf = manager.getLeafEntry();
  if (!Number.isSafeInteger(count) || count < 1 || !leaf || typeof leaf !== "object" || !leaf.id) return;
  const prior = currentReadings.get(bridge);
  const same = prior && prior.room === room && prior.gen === bridge.gen && prior.manager.deref() === manager;
  if (same && prior.count === count && prior.leaf.deref() === leaf) return prior;
  const next: Reading = {
    room, gen: bridge.gen, manager: new WeakRef(manager), count, leaf: new WeakRef(leaf),
    accounting: same && count > prior.count ? prior.accounting : undefined,
  };
  currentReadings.set(bridge, next);
  return next;
}

const usageTokens = (): TokenCount => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

function liveLabel(value: unknown, max: number, fallback = "?"): string {
  if (!value || typeof value !== "string" || value.length > max || value.includes("://") ||
      Object.hasOwn(Object.prototype, value) || !/^[A-Za-z0-9_.:+/@~-]+$/.test(value) ||
      /^(?:(?:[a-z]:|~|\.{1,2})?[\\/]|file:)/i.test(value) || redactDiagnosticText(value) !== value) return fallback;
  return value;
}

const tokenUnits = (n: any) => Number.isSafeInteger(n) && n > 0 ? n : 0;
const sumUnits = (a: number, b: number) => Math.min(a + b, Number.MAX_SAFE_INTEGER);

function liveTokens(to: TokenCount, usage: any) {
  const input = tokenUnits(usage.input), output = tokenUnits(usage.output);
  const read = tokenUnits(usage.cacheRead), write = tokenUnits(usage.cacheWrite);
  to.input = sumUnits(to.input, input);
  to.output = sumUnits(to.output, output);
  to.cacheRead = sumUnits(to.cacheRead, read);
  to.cacheWrite = sumUnits(to.cacheWrite, write);
  // Pi's RPC and footer total the four components. Generated summaries
  // and cache-warming entries need not carry a separate totalTokens.
  const totalOnly = usage.input == null && usage.output == null && usage.cacheRead == null && usage.cacheWrite == null;
  to.total = sumUnits(to.total, totalOnly ? tokenUnits(usage.totalTokens) : input + output + read + write);
}

function foldLiveEntries(entries: any[], prior?: Accounting): SessionTotals {
  // A previous reply may still be held by a caller. Extend a small copy
  // instead of mutating it, and never scan prior message bodies again.
  const totals: SessionTotals = prior ? structuredClone(prior.totals) : {
    linear: true,
    counts: { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0 },
    usage: { tokens: usageTokens(), cost: 0, usageByKind: {}, costByModel: {} },
  };
  const { counts, usage } = totals;
  const kinds = usage.usageByKind, models = usage.costByModel;
  let kindCount = Object.keys(kinds).length, modelCount = Object.keys(models).length;
  let lastProvider: string, lastModel: string, lastKey: string;
  const costModel = (provider: unknown, model: unknown) => {
    if (!lastKey || provider !== lastProvider || model !== lastModel) {
      lastProvider = liveLabel(provider, 200);
      lastModel = liveLabel(model, 512);
      lastKey = lastProvider + "/" + lastModel;
    }
    return lastKey;
  };
  for (let i = prior?.count ?? 0; i < entries.length; i++) {
    const e = entries[i];
    // On a single unbranched history the active count is already
    // available. A tree still uses Pi's actual active branch when asked.
    if (totals.linear && (!e?.id || e.parentId !== (i ? entries[i - 1].id : null) ||
        typeof e.role === "string" || (e.type === "message" && typeof e.message?.role !== "string"))) totals.linear = false;
    if (!e || typeof e !== "object") continue;
    let item, kind, model;
    if (e.type === "message" && e.message) {
      const m = e.message;
      counts.totalMessages++;
      if (m.role === "user") counts.userMessages++;
      else if (m.role === "assistant") {
        counts.assistantMessages++;
        if (Array.isArray(m.content)) for (const block of m.content) if (block?.type === "toolCall") counts.toolCalls++;
        item = m.usage;
        if (item) model = costModel(m.provider || e.provider, m.responseModel || m.model || m.modelId);
      } else if (m.role === "toolResult") {
        counts.toolResults++;
        item = m.usage;
      }
    } else if (e.type === "usage") {
      item = e.usage;
      kind = liveLabel(e.kind, 80, "unknown");
      model = costModel(e.provider, e.model || e.modelId);
    } else if (e.type === "compaction" || e.type === "branch_summary") {
      item = e.usage;
      kind = e.type;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    liveTokens(usage.tokens, item);
    const cost = Number.isFinite(item.cost?.total) && item.cost.total > 0 ? item.cost.total : 0;
    usage.cost = Math.min(Number.MAX_VALUE, usage.cost + cost);
    if (kind) {
      if (!Object.hasOwn(kinds, kind)) {
        if (kindCount >= 63) kind = "unknown";
        if (!Object.hasOwn(kinds, kind)) {
          kinds[kind] = { count: 0, tokens: usageTokens(), cost: 0 };
          kindCount++;
        }
      }
      const slot = kinds[kind];
      slot.count++;
      liveTokens(slot.tokens, item);
      slot.cost = Math.min(Number.MAX_VALUE, slot.cost + cost);
    }
    model ??= "Tools/summaries";
    if (!Object.hasOwn(models, model)) {
      if (modelCount >= 127) model = "?/?";
      if (!Object.hasOwn(models, model)) { models[model] = 0; modelCount++; }
    }
    models[model] = Math.min(Number.MAX_VALUE, models[model] + cost);
  }
  return totals;
}

function liveTotals(manager: any, reading?: Reading) {
  const previous = reading?.accounting;
  if (previous && previous.count === reading?.count) return previous.totals;
  const entries = manager?.getEntries?.() || [];
  // getEntries is a shallow copy in append order, even across branches.
  // A reset, replacement or ambiguous entry count invalidates the prefix.
  const reliable = !!reading && entries.length === reading.count && !!entries[0]?.id && !!entries.at(-1)?.id;
  const extend = reliable && previous && entries.length > previous.count &&
    previous.first.deref() === entries[0] && previous.last.deref() === entries[previous.count - 1];
  const totals = foldLiveEntries(entries, extend ? previous : undefined);
  if (reliable) {
    if (totals.linear && reading.leaf.deref() === entries.at(-1)) reading.messages = totals.counts.totalMessages;
    reading.accounting = {
      totals, count: entries.length, first: new WeakRef(entries[0]), last: new WeakRef(entries.at(-1)),
    };
  }
  return totals;
}

export function liveMessageCount(bridge: any, manager: any): number | null {
  if (typeof manager?.getBranch !== "function") return null;
  const reading = liveReading(bridge, manager);
  if (reading?.messages !== undefined) return reading.messages;
  let count = 0;
  for (const entry of manager.getBranch() || []) {
    if ((entry?.type === "message" && typeof entry.message?.role === "string") || typeof entry?.role === "string") count++;
  }
  if (reading) reading.messages = count;
  return count;
}

function contextReading(ctx: any, reading?: Reading) {
  if (typeof ctx?.getContextUsage !== "function") return null;
  const model = ctx.model;
  const cached = reading?.context;
  if (cached && model && cached.model.deref() === model && cached.window === model.contextWindow &&
      cached.id === model.id && cached.provider === model.provider) return cached.usage;
  const raw = ctx.getContextUsage();
  if (!raw || !Number.isFinite(raw.contextWindow) || raw.contextWindow <= 0) return null;
  const count = (n: any) => Number.isFinite(n) && n >= 0 ? n : null;
  const usage = { tokens: count(raw.tokens), contextWindow: raw.contextWindow, percent: count(raw.percent) };
  if (reading && model && typeof model === "object") {
    reading.context = { model: new WeakRef(model), id: model.id, window: model.contextWindow, provider: model.provider, usage };
  }
  return usage;
}

export function liveContextUsage(bridge: any) {
  const context = contextReading(bridge.ctx, liveReading(bridge, bridge.ctx?.sessionManager));
  return context ? { ...context } : null;
}

export function liveSessionUsage(bridge: any, withCounts: boolean) {
  const manager = bridge.ctx?.sessionManager;
  const reading = liveReading(bridge, manager);
  const { counts, usage } = liveTotals(manager, reading);
  let contextUsage;
  try { contextUsage = contextReading(bridge.ctx, reading); } catch {}
  return {
    ...(withCounts && {
      sessionId: manager?.getSessionId?.() ?? manager?.sessionId ?? null,
      sessionFile: manager?.getSessionFile?.() ?? manager?.sessionFile ?? null,
      ...counts,
    }),
    ...structuredClone(usage),
    ...(contextUsage && { contextUsage: { ...contextUsage } }),
  };
}

// The extension's message_end hook fires before Pi commits that message.
// Read once on the next event-loop turn, after the write and after the
// first snapshot has had a chance to leave. No idle work or polling.
export function requestLiveUsage(bridge: any) {
  const { roomId: room, ws: socket, gen } = bridge;
  if (!room || !bridge.authed || bridge.shareBlocked || bridge.confirmedRoom !== room ||
      (bridge.keyState && bridge.keyState.stage !== "ready")) return;
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.afterUsage = true;
    return;
  }
  const pending = usageRequests.get(bridge);
  if (pending && pending.room === room && pending.gen === gen && pending.socket === socket) return;
  if (pending) clearImmediate(pending.timer);
  const timer = setImmediate(() => {
    usageRequests.delete(bridge);
    if (!bridge.authed || bridge.closing || bridge.ws !== socket || bridge.roomId !== room ||
        bridge.confirmedRoom !== room || bridge.gen !== gen || bridge.shareBlocked ||
        (bridge.keyState && bridge.keyState.stage !== "ready")) return;
    if (bridge.pendingImageAddress) {
      bridge.pendingImageAddress.afterUsage = true;
      return;
    }
    try {
      if (!checkSessionBinding(bridge) || !canShareSession(bridge)) return;
      const usage = bridge.buildUsage();
      const payload = JSON.stringify(usage);
      if (payload === bridge._lastUsagePayload) return;
      if (bridge.send({ type: "usage", room, usage })) bridge._lastUsagePayload = payload;
    } catch (e) {
      log("Usage update failed:", remoteErrorCode(e));
    }
  });
  timer.unref?.();
  usageRequests.set(bridge, { room, socket, gen, timer });
}

// ================ [source: extension/src/bridge-commands.ts] ================
/* ---------- Remote commands: read-only run immediately, others serialize; timeout follows relay timeoutMs ---------- */
export function bridgeRunCommand(bridge: any, msg: any) {
  const id = msg.id;
  const room = typeof msg.room === "string" && msg.room ? msg.room : bridge.roomId;
  const command = String(msg.command || "");
  const args = msg.args && typeof msg.args === "object" ? msg.args : {};
  // Command sent to an old room during a session switch window: running it on the new session would mutate the wrong target
  const sending = command === "prompt" || command === "steer" || command === "follow_up";
  const wrongDevice = () => msg.deviceId !== undefined &&
    (!msg.deviceId || msg.deviceId !== (bridge.deviceKey?.deviceId || deviceIdentity().deviceId));
  if (sending && (typeof id !== "string" || !id || id.length > 128 || !id.trim())) return;
  if (((sending || command === "abort") && (!bridge.roomId || msg.room !== bridge.roomId)) ||
      (msg.room !== undefined && msg.room !== bridge.roomId) ||
      wrongDevice() || !checkSessionBinding(bridge)) {
    bridge.sendResult(room, id, false, null, "The target session changed before the command could run", "session_switched");
    return;
  }
  // The relay resolves paths only from a verified catalog row. Local
  // terminal selectors (title, short ID, or path) are not network inputs.
  if (command === "switch_session" && (!msg.room || Object.keys(args).length !== 3 ||
      typeof args.sessionId !== "string" || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(args.sessionId) ||
      typeof args.sessionPath !== "string" || !path.isAbsolute(args.sessionPath) || !/\.jsonl$/i.test(args.sessionPath) ||
      typeof args.fileRevision !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(args.fileRevision))) {
    bridge.sendResult(room, id, false, null, "Switching sessions requires a verified session version", "bad_args");
    return;
  }
  if (command === "new_session" && Object.hasOwn(args, "parentSession")) {
    bridge.sendResult(room, id, false, null, "A remote new session cannot supply a parent file path", "bad_args");
    return;
  }
  const gen = bridge.gen;
  const session = bridge.sessionRevision;
  const switched = () => session !== bridge.sessionRevision || room !== bridge.roomId ||
    wrongDevice() || !checkSessionBinding(bridge);
  let context;
  try {
    context = roomCommandContext(bridge, msg, room, command);
  } catch (error) {
    bridge.sendResult(room, id, false, null, undefined, remoteErrorCode(error));
    return;
  }
  // Finish 1.5s before relay's waiter so the host reports a clear timeout reason instead of a generic relay timeout
  const budget = Number(msg.timeoutMs) > 0 ? Math.max(1000, Number(msg.timeoutMs) - 1500) : 60000;
  const deadline = performance.now() + budget;
  const access = bridge.shareGeneration || 0;
  const socket = bridge.ws;
  // Return two promises: reply races with timeout (for viewer result);
  // settled resolves when the underlying executeCommand truly finishes (timeout does not end execution).
  // They must stay separate: remote bash caps at 120s while the channel budget is ~58.5s, so advancing the serial queue
  // on reply would interleave subsequent write commands with a still-running command.
  const run = (queued: boolean): { reply: Promise<any>; settled: Promise<any> } => {
    const left = deadline - performance.now();
    // Never-executed branch: reply rejects normally; settled swallows rejection so one error never poisons the next queued command
    const rejectBoth = (e: RemoteError) => {
      const r = Promise.reject(e);
      return { reply: r, settled: r.then(() => undefined, () => undefined) };
    };
    if (left <= 0) {
      return rejectBoth(new RemoteError("queue_timeout", "Queue timed out: earlier commands took too long, so " + command + " was not executed"));
    }
    // Session may have switched while waiting in queue: running on the new session mutates the wrong target and replies to the old room
    const exec = Promise.resolve().then(() => {
      if (switched()) throw new RemoteError("session_switched", "Target session changed before the command could run.");
      if (bridge.ws !== socket || bridge.shareBlocked || access !== (bridge.shareGeneration || 0) ||
          !canShareSession(bridge)) {
        throw new RemoteError("session_switched", "The connection or sharing policy changed before the command could run.");
      }
      if (gen !== bridge.gen || (!context && roomCommandContext(bridge, msg, room, command))) {
        throw new RemoteError("session_switched");
      }
      return bridge.executeCommand(command, context ? openRoomCommand(bridge, msg, context) : args);
    });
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
  if (IMMEDIATE_COMMANDS.has(command)) p = run(false).reply;
  else {
    const chained = bridge.cmdQueue.then(() => run(true));
    p = chained.then((x) => x.reply);
    // Advance queue on settled (actual completion), not reply (timeout); advance even if run itself throws
    bridge.cmdQueue = chained.then((x) => x.settled, () => undefined);
  }
  const current = () => !bridge.shareBlocked && bridge.ws === socket && access === (bridge.shareGeneration || 0);
  // Session-changing commands deliberately return to their source room.
  // Read replies must still belong to the exact binding that requested them.
  const read = command.startsWith("get_") || command === "export_session" || command === "queue_get";
  const staleRead = () => read && (gen !== bridge.gen || switched());
  const fail = (e: any) => {
    if (!current()) return;
    if (staleRead()) e = new RemoteError("session_switched");
    const detail = context || roomRequiresSealing(bridge, room) ? undefined : String((e && e.message) || e);
    bridge.sendResult(room, id, false, null, detail, remoteErrorCode(e));
  };
  p.then(data => {
    if (!current()) return;
    try {
      if (staleRead()) throw new RemoteError("session_switched");
      if (!context && roomCommandContext(bridge, msg, room, command)) throw new RemoteError("session_switched");
      bridge.sendResult(room, id, true, context ? sealRoomResult(context, data) : data);
    } catch (e) { fail(e); }
  }, fail);
}

export function bridgeSendResult(bridge: any, room: any, id: any, ok: boolean, data: any, error?: string, code?: string) {
  // A thrown error can contain the entire request or a provider response.
  // Keyed rooms expose a protocol code only, including to diagnostics.
  const hidden = !ok && roomRequiresSealing(bridge, room);
  const detail = hidden ? "Execution failed" : error || "Execution failed";
  const failureCode = remoteErrorCode({ code });
  const frame = ok
    ? { type: "command_result", room, id, ok: true, data: data === undefined ? null : data }
    : { type: "command_result", room, id, ok: false, code: failureCode, ...(!hidden && { error: detail }) };
  if (!ok) recordDiagError(detail, failureCode);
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
 *  - Commands with in-process pi APIs call directly; unsupported ones (RPC_UNSUPPORTED) fail explicitly
 *  - Device and workspace settings are addressed directly to attach. */
export async function bridgeExecuteCommand(bridge: any, command: string, args: any): Promise<any> {
  const name = command;
  if (RPC_UNSUPPORTED[name]) throw new RemoteError("unsupported", name + " is not supported in this mode: " + RPC_UNSUPPORTED[name]);
  switch (name) {
    case "get_state": return bridge.cmdGetState();
    case "get_messages": return bridge.cmdGetMessages(args);
    case "get_entries": return bridge.cmdGetEntries(args);
    case "get_all_tools": return bridge.cmdGetAllTools();
    case "get_available_models": return bridge.cmdGetModels();
    case "set_model":
      if (!args.provider || !args.modelId) throw new RemoteError("bad_args", "set_model requires provider and modelId");
      return await bridge.cmdSetModel(args);
    case "get_available_thinking_levels":
      return { levels: availableThinkingLevels(bridge.ctx ? bridge.ctx.model : null) };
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
      if (bridge.roomId) bridge.send({ type: "room_register", room: bridge.roomPayload() });
      bridge.sessionChanged();
      return { ok: true };
    case "get_approval_policy": return bridge.getApprovalPolicy(args);
    case "set_approval_policy": return bridge.setApprovalPolicy(args);
    case "get_active_tools":
      return { tools: bridge.pi.getActiveTools ? bridge.pi.getActiveTools() : [] };
    case "set_active_tools":
      if (!Array.isArray(args.tools)) throw new RemoteError("bad_args", "set_active_tools requires a tools array");
      await bridge.pi.setActiveTools(args.tools);
      return { ok: true, tools: bridge.pi.getActiveTools ? bridge.pi.getActiveTools() : [] };
    case "get_mcp_runtime": return bridge.cmdGetMcpRuntime();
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
      return liveContextUsage(bridge);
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
    case "clone": return bridge.runSessionOp("clone", args);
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
    messageCount = liveMessageCount(bridge, sm);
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
    piRemote: {
      managed: isIdleKillManaged(bridge),
      idleKillAt: typeof bridge.idleKillAt === "number" ? bridge.idleKillAt : null,
    },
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
  if (args?.view === "history" || args?.view === "newer") return readBranchHistory(bridge, args);
  if (args?.view !== undefined || args?.beforeEntryId !== undefined || args?.head !== undefined ||
      args?.tail !== undefined || args?.afterEntryId !== undefined || args?.branchRevision !== undefined) {
    throw new RemoteError("bad_args");
  }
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

// A room can only advertise the choices from its active Pi runtime.
// Saved provider definitions and credentials stay with the computer.
export function bridgeCmdGetModels(bridge: any) {
  const base = modelPreferences(bridge);
  let available: any[] = [];
  try {
    const rows = bridge.ctx?.modelRegistry?.getAvailable?.();
    if (Array.isArray(rows)) available = rows.filter(Boolean).map(raw => ({
      ...toModel(raw), thinkingLevels: availableThinkingLevels(raw),
    }));
  } catch {}
  return { ...base, models: [], available };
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

/** Pi exposes extension registrations and tool names independently.
 * Neither is a connection-status API. Never combine them with disk
 * configuration, request a reconnect, or return paths and tool schemas. */
export function bridgeCmdGetMcpRuntime(bridge: any) {
  const sessionId = bridge.roomId;
  if (!sessionId || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
    throw new RemoteError("not_ready", "Select a running session");
  }
  previewTarget(bridge, { sessionId });
  const valid = (name: unknown): name is string => typeof name === "string" &&
    /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{1,120}$/.test(name);
  const registrations = new Set<string>();
  const namespaces = new Map<string, number>();
  let available = false;
  let truncated = false;
  let projectTrusted: boolean | null = null;
  try {
    const trusted = bridge.ctx?.isProjectTrusted?.();
    if (typeof trusted === "boolean") projectTrusted = trusted;
  } catch {}
  try {
    const items = bridge.pi?.getMcpServers?.();
    if (Array.isArray(items)) {
      available = true;
      for (const item of items) {
        const name = item?.name;
        if (!valid(name) || registrations.has(name)) continue;
        if (registrations.size === 100) { truncated = true; break; }
        registrations.add(name);
      }
    }
  } catch {}
  try {
    const tools = bridge.pi?.getAllTools?.();
    if (Array.isArray(tools)) {
      available = true;
      for (const tool of tools) {
        const id = tool?.name;
        if (typeof id !== "string" || !id.startsWith("mcp__")) continue;
        const end = id.indexOf("__", 5);
        if (end < 6 || end === id.length - 2) continue;
        const name = id.slice(5, end);
        if (!valid(name)) continue;
        if (!namespaces.has(name) && namespaces.size === 100) { truncated = true; continue; }
        namespaces.set(name, (namespaces.get(name) || 0) + 1);
      }
    }
  } catch {}
  return {
    sessionId, projectTrusted, available, truncated, registrations: [...registrations].sort(),
    namespaces: [...namespaces.keys()].sort().map(name => ({ name, toolCount: namespaces.get(name)! })),
  };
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
      if (sr && typeof sr.then === "function") sr.catch((e: any) => log("Failed to persist bash output:", remoteErrorCode(e)));
      // When idle, pi writes custom_message directly without emitting message_end to extensions: schedule a sync probe
      bridge.scheduleProbe(200);
    } catch (e: any) {
      log("Failed to persist bash output:", remoteErrorCode(e));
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

/** The terminal footer and the details dialog use the same confirmed
 * Pi accounting sample, including cache and summary entries. */
export function bridgeBuildUsage(bridge: any) {
  return liveSessionUsage(bridge, false);
}

export function bridgePushUsage(bridge: any, _reason?: string) {
  requestLiveUsage(bridge);
}

export function bridgeCmdGetSessionStats(bridge: any) {
  return liveSessionUsage(bridge, true);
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

function roomPreview(bridge: any, command: string, args: any) {
  const encrypted = !!bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms?.has(bridge.roomId) ||
    bridge.roomKeyCache?.has(bridge.roomId);
  const key = bridge.contentReady() ? bridge.accountAck() : null;
  return previewReply(command, args, bridge.deviceKey?.deviceId, encrypted, key, encryptTextCt);
}

/** get_file reads only ordinary workspace files. A sealed room returns no plaintext file data. */
export function bridgeCmdGetFile(bridge: any, args: any) {
  const cwd = previewTarget(bridge, args);
  const reply = roomPreview(bridge, "get_file", args);
  return reply(readFileInRoot(cwd, args && args.path, bridge.platform, fileReadContext(bridge)));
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
  if (!entry) throw new RemoteError("not_found", "Entry not found");
  // Session entry images live in message.content; some paths attach entry.content directly.
  // Refuse to guess if there is no array.
  const blocks = entry.type === "message" && entry.message && Array.isArray(entry.message.content)
    ? entry.message.content
    : Array.isArray(entry.content) ? entry.content : null;
  if (!blocks) throw new RemoteError("not_found", "Entry has no addressable content blocks");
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
  if (entryId.length > 512 || entryId !== args.entryId) throw new RemoteError("bad_args", "Invalid image entry");
  previewTarget(bridge, args);
  const reply = roomPreview(bridge, "get_image", args);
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
    return reply({
      entryId,
      blockIndex,
      mimeType,
      bytes,
      data: "",
      omitted: true,
      omittedBytes: bytes,
      compressed: true,
    });
  }
  return reply({ entryId, blockIndex, mimeType, bytes, data: block.data, compressed: false });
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
/** Overridable in tests: returns the pi package to use official SessionManager / branch summary, or null for explicit fallback paths. */
export async function bridgeLoadPiPackage(bridge: any): Promise<any> {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch (e: any) {
    log("pi package unavailable:", e?.message);
    return null;
  }
}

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

/** Session tree reads project a bounded page or resolve one selected turn. */
export function bridgeCmdGetTree(bridge: any, args?: any) {
  return readSessionTree(bridge, args);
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

/** One Pi process belongs to one workspace. Flat custom folders can
 * contain unrelated projects, even when both are individually shared. */
export function bridgeJailSessionPath(bridge: any, p: string): string {
  const base = bridge.sessionDir();
  if (!base) throw new RemoteError("not_ready", "Could not determine the session directory");
  if (typeof p !== "string" || !p || /[\x00-\x1f\x7f]/.test(p) || !path.isAbsolute(p) || !/\.jsonl$/i.test(p)) {
    throw new RemoteError("bad_args", "An absolute JSONL session path is required");
  }
  const abs = path.resolve(p);
  const key = (dir: any) => sessionProjectKey(dir, bridge.platform);
  const bound = key(base);
  const denied = () => new RemoteError("not_found", "This session is not shared");
  if (!bound || key(path.dirname(abs)) !== bound) {
    throw new RemoteError("bad_args", "Session path is out of bounds");
  }
  const allowed = sessionProjects(bridge);
  const cwd = key(previewTarget(bridge, {}));
  if (!cwd || (allowed && !allowed.has(cwd))) throw denied();
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.nlink !== 1 || key(fs.realpathSync.native(abs)) !== key(abs)) throw denied();
    const header = readSessionHeaderLine(abs, "Switch");
    if (key(header.cwd) !== cwd) throw denied();
    if (!/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(header.id) ||
        (allowed && header.id !== sessionIdFromPath(abs))) {
      throw new RemoteError("session_switched", "The selected session file has changed");
    }
  } catch (e: any) {
    if (e instanceof RemoteError) throw e;
    if (e?.code === "EACCES" || e?.code === "EPERM") throw new RemoteError("fs_denied", "Access to this session was denied");
    throw denied();
  }
  return abs;
}

/** Recheck both the identity and the source file after waiting for an
 * active reply to stop. Even a valid replacement in this project is not
 * the session the user selected. */
function switchRevision(bridge: any, file: string) {
  try {
    const stamp = sessionFileStamp(fs.lstatSync(file, { bigint: true }));
    const tag = sessionContentTag(bridge.accountAck(), !!bridge.deviceKey || bridge.relayAuth === "key");
    return sessionFileRevision(file, stamp, tag);
  } catch { throw new RemoteError("session_switched", "The selected session file has changed"); }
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
      let file;
      try { file = bridge.jailSessionPath(path.join(dir, ent.f)); } catch { continue; }
      const one = bridge.parseSessionFile(file, null);
      if (one && one.name === q) return one;
    }
  } catch {}
  return null;
}

function sessionNodeId(value: unknown): value is string {
  return typeof value === "string" && /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(value);
}

function currentSessionNode(sm: any, id: string) {
  const entry = typeof sm.getEntry === "function" ? sm.getEntry(id) :
    sm.getEntries?.()?.find((e: any) => e?.id === id);
  if (!entry || entry.id !== id) throw new RemoteError("not_found");
  return entry;
}

/** Normalize session-op args: **remote commands and manual /pi-remote share one path** so defaults/validation never drift. */
export function bridgeNormalizeOpArgs(bridge: any, kind: string, raw: any): any {
  const a = raw || {};
  if (kind === "new_session") return a.parentSession ? { parentSession: bridge.jailSessionPath(a.parentSession) } : {};
  if (kind === "switch_session") {
    if ((a.sessionPath !== undefined && a.path !== undefined && a.sessionPath !== a.path) ||
        (a.sessionId !== undefined && a.id !== undefined && a.sessionId !== a.id) ||
        [a.sessionId, a.id, a.sessionPath, a.path].some(x => x !== undefined && (typeof x !== "string" || !x.trim()))) {
      throw new RemoteError("bad_args", "Conflicting or invalid session selectors");
    }
    let p = String(a.sessionPath || a.path || a.sessionId || a.id || "").trim();
    if (!p) throw new RemoteError("bad_args", "Choose a session to switch to.");
    if (!/\.jsonl$/i.test(p)) {
      const hit = bridge.resolveSession(p);
      if (!hit) throw new RemoteError("not_found", "The session is unavailable.");
      p = hit.path;
    }
    const sessionPath = bridge.jailSessionPath(p);
    const requested = a.sessionId ?? a.id;
    if (requested && readSessionHeaderLine(sessionPath, "Switch").id !== requested) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    return { sessionPath };
  }
  if (kind === "fork") {
    if ((a.entryId !== undefined && !sessionNodeId(a.entryId)) ||
        (a.position !== undefined && a.position !== "at" && a.position !== "before")) throw new RemoteError("bad_args");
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
    if ((a.targetId !== undefined && !sessionNodeId(a.targetId)) || (a.entryId !== undefined && !sessionNodeId(a.entryId)) ||
        (a.targetId && a.entryId && a.entryId !== a.targetId)) throw new RemoteError("bad_args");
    let targetId = a.targetId || a.entryId || "";
    if (!targetId) {
      // Default to current leaf when omitted
      const leaf = bridge.ctx?.sessionManager?.getLeafId?.();
      if (!sessionNodeId(leaf)) throw new RemoteError("bad_args", "navigate_tree requires targetId (use get_tree to get node ids)");
      targetId = leaf;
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
  const defaults = modelPreferences(bridge);
  const defaultDef = defaults.defaultModel
    ? { provider: defaults.defaultModel.provider, modelId: defaults.defaultModel.id }
    : null;
  const defaultThinking = defaults.defaultThinkingLevel ?? null;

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
  checkTreeAction(bridge, kind, args);
  const opArgs = bridge.normalizeOpArgs(kind, args || {});
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "Current context is unavailable (runtime may be stale). Please try again.");
  const access = bridge.shareGeneration || 0;
  const session = bridge.sessionRevision;
  const socket = bridge.ws;
  const room = bridge.roomId;
  const generation = bridge.gen;
  const nodeId = kind === "fork" ? opArgs.entryId : kind === "navigate_tree" ? opArgs.targetId : null;
  // Validate before interrupting a live reply. A missing "before" target
  // must never turn into a new empty session.
  const selected = nodeId ? currentSessionNode(sm, nodeId) : null;
  const parentId = selected?.parentId, selectedType = selected?.type;
  const user = selectedType === "message" && selected?.message?.role === "user";
  const forkBefore = kind === "fork" && (opArgs.position ?? (user ? "before" : "at")) === "before";
  const forkText = forkBefore && user ? msgText(selected.message) || null : null;
  if (forkText && !commandCtx) {
    // A successful fork must return the complete draft, or the user can
    // mistake an oversized result for a failed operation and retry it.
    const bytes = PROTOCOL.limits.roomCommandBytes - 64 * 1024;
    if (forkText.length > bytes || (forkText.length * 6 > bytes && Buffer.byteLength(JSON.stringify(forkText)) > bytes)) {
      throw new RemoteError("payload_too_large");
    }
  }
  const target = opArgs.sessionPath || opArgs.parentSession;
  const revision = target && switchRevision(bridge, target);
  if (kind === "switch_session" && args?.fileRevision !== undefined && args.fileRevision !== revision) {
    throw new RemoteError("revision_conflict", "The selected session changed. Refresh the list and try again.");
  }
  const assertCurrent = () => {
    if (generation !== bridge.gen || sm !== bridge.ctx?.sessionManager || room !== bridge.roomId || (!commandCtx && (socket !== bridge.ws ||
        session !== bridge.sessionRevision || !checkSessionBinding(bridge) ||
        access !== (bridge.shareGeneration || 0) || !canShareSession(bridge)))) {
      throw new RemoteError("session_switched", "The target session is no longer shared.");
    }
    checkTreeAction(bridge, kind, args);
    if (selected) {
      const current = currentSessionNode(sm, nodeId);
      if (current.parentId !== parentId || current.type !== selectedType) throw new RemoteError("session_switched");
    }
  };
  await bridge.settleBeforeSessionOp(kind);
  assertCurrent();
  const before = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  const norm = (p: any) => (p ? String(p).replace(/\\/g, "/") : null);
  const readSessionId = () => {
    const sid = bridge.safeRead(() => (typeof sm.getSessionId === "function" ? sm.getSessionId() : null), null);
    return sid ? String(sid) : null;
  };

  if (kind === "navigate_tree" && sm.getLeafId?.() === opArgs.targetId &&
      !user && selectedType !== "custom_message") {
    return { ok: true, cancelled: false, kind, sessionId: readSessionId(), sessionFile: norm(before),
      noop: true, summary: false, ...(opArgs.summarize && { summarize: true }) };
  }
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
    const extra = await bridge.navigateTreeWithSummary(opArgs.targetId, commandCtx, assertCurrent);
    if (!extra.noop) bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: norm(before), sessionId: readSessionId(), summarize: true, ...extra };
  }

  if (target && (bridge.jailSessionPath(target) !== target || switchRevision(bridge, target) !== revision)) {
    throw new RemoteError("session_switched", "The selected session file has changed");
  }
  bridge.snapshotPreSwitchContext(sm);
  let newFile: string | null = null;
  if (kind === "new_session") {
    const r = sm.newSession(opArgs.parentSession ? { parentSession: opArgs.parentSession } : {});
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "switch_session") {
    sm.setSessionFile(opArgs.sessionPath);
    newFile = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "fork") {
    // Official fork semantics: position==="before" (or default for user messages) branches at parentId and prefills text;
    // position==="at" (or default for non-user entries) branches at the selected entry without prefilling text.
    if (forkBefore) {
      const r = parentId
        ? sm.createBranchedSession(parentId)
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
export async function bridgeNavigateTreeWithSummary(bridge: any, targetId: string, commandCtx?: any, assertCurrent?: () => void): Promise<any> {
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getLeafId !== "function" || typeof sm.branchWithSummary !== "function" || typeof sm.getEntry !== "function") {
    throw new RemoteError("not_ready", "Navigation with summary is not supported in the current context");
  }
  const target = bridge.safeRead(() => sm.getEntry(targetId), null);
  if (!target) throw new RemoteError("not_found", "Target node for navigation not found: " + targetId);
  const oldLeaf = bridge.safeRead(() => sm.getLeafId(), null);
  if (oldLeaf && String(oldLeaf) === String(targetId)) return { summary: false, noop: true };

  const original = bridge.ctx?.model;
  const stillCurrent = () => {
    assertCurrent?.();
    const model = bridge.ctx?.model;
    if (sm.getLeafId() !== oldLeaf || model?.provider !== original?.provider || model?.id !== original?.id ||
        model?.baseUrl !== original?.baseUrl) throw new RemoteError("stale_cursor");
  };
  const pkg = await bridge.loadPiPackage();
  stillCurrent();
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

  // Only Pi's successful resolution authorizes the request, including
  // its selected endpoint. A failed lookup must not pick another identity.
  let auth: any;
  try { auth = await bridge.ctx.modelRegistry?.getApiKeyAndHeaders?.(model); } catch {}
  if (auth?.ok !== true) throw new RemoteError("no_model", "Pi could not authorize the selected model for a branch summary.");
  stillCurrent();
  const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
  const headers = auth.headers && Object.fromEntries(Object.entries(auth.headers).filter(([, value]) => value != null));
  if (bridge.branchSummaryRequest) throw new RemoteError("busy");
  // Relay summarize timeout is 120s; leave 10s margin and abort without writing a summary on timeout.
  const ac = new AbortController();
  if (!commandCtx) bridge.branchSummaryRequest = ac;
  const timer = setTimeout(() => ac.abort(), 110000);
  if (timer.unref) timer.unref();
  let result: any = null;
  try {
    result = await generate(entries, {
      model: requestModel,
      apiKey: auth.apiKey,
      headers,
      env: auth.env,
      signal: ac.signal,
    });
  } catch (e: any) {
    if (ac.signal.aborted) throw new RemoteError("timeout", "Branch summary timed out; did not navigate");
    throw new RemoteError("internal", "Pi could not generate a branch summary.");
  } finally {
    if (bridge.branchSummaryRequest === ac) bridge.branchSummaryRequest = null;
    clearTimeout(timer);
  }
  stillCurrent();
  if (ac.signal.aborted || (result && result.aborted)) throw new RemoteError("timeout", "Branch summary aborted; did not navigate");
  if (result && result.error) throw new RemoteError("internal", "Pi could not generate a branch summary.");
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
  // so the connection gate counts a validated registered identity as credentials.
  const keyLoad = loadDeviceKey(process.env);
  bridge.deviceKey = keyLoad.key || null;
  if (keyLoad.warning) log(keyLoad.warning);
  if (keyLoad.status === "blocked") { bridge.authFailed = true; return; }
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
    // Periodically reconcile settings.json so device profile updates apply to idle background sessions without restart.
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
    if (bridge.sessionChange) bridge.sessionChanged(true);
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

export function bridgeClearTimers(bridge: any) {
  clearMessageDelivery(bridge);
  discardMigration(bridge);
  clearBranchProof(bridge);
  discardRoomReplies(bridge);
  finishHistory(bridge);
  resetLiveUsage(bridge);
  bridge.liveProgress = null;
  bridgeStopKeyWatch(bridge);
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.clearAuthDeadline();
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  if (bridge.probeTimer) { clearTimeout(bridge.probeTimer); bridge.probeTimer = null; }
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.sessionChange) { clearTimeout(bridge.sessionChange.timer); bridge.sessionChange = null; }
  if (bridge.livenessTimer) { clearInterval(bridge.livenessTimer); bridge.livenessTimer = null; }
  if (bridge.pidStopTimer) { clearInterval(bridge.pidStopTimer); bridge.pidStopTimer = null; }
  if (bridge.idlePollTimer) { clearInterval(bridge.idlePollTimer); bridge.idlePollTimer = null; }
  bridgeCancelIdleKill(bridge);
  bridge.releaseAttachWatch();
  for (const p of bridge.pendingDeliveries) clearTimeout(p.timer);
  bridge.pendingDeliveries = [];
}

export function bridgeGateOpen(bridge: any) {
  const verdict = readAttachWindow(attachStatePath(), process.env, Date.now());
  return canShareSession(bridge, verdict) && verdict.ok;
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
  if (bridge.shareBlocked) return;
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
  if (bridge.sessionChange) { clearTimeout(bridge.sessionChange.timer); bridge.sessionChange = null; }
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
  if (process.env.PI_REMOTE_ALWAYS_ONLINE === "1" && !process.env.PI_REMOTE_DEVICE_ID) return;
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
    // A closed attach window stops the identity watcher. Never sign a
    // new challenge using a credential replaced while Pi was offline.
    const prior = bridge.deviceKey;
    if (prior?.filePath) {
      const latest = loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: prior.filePath, PI_REMOTE_DEVICE_ID: prior.deviceId });
      const requested = process.env.PI_REMOTE_DEVICE_ID?.trim();
      if (latest.status !== "ok" || (requested && requested !== prior.deviceId) ||
          latest.key.signPubB64 !== prior.signPubB64 || latest.key.boxPubB64 !== prior.boxPubB64) {
        bridge.authFailed = true;
        log("Device identity changed or unavailable. Check the active Pi profile before reconnecting.");
        return;
      }
      bridge.deviceKey = latest.key;
    }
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
      // the resulting auth frame carries one credential.
      bridge.pendingClientNonce = null;
      let keyAuth: any = null;
      if (bridge.deviceKey) {
        bridge.pendingClientNonce = crypto.randomBytes(CLIENT_NONCE_BYTES).toString("base64");
        keyAuth = { deviceId: bridge.deviceKey.deviceId, keyFp: bridge.deviceKey.keyFp, clientNonce: bridge.pendingClientNonce };
      }
      const hello = authFrame(process.env, bridge.platform, keyAuth);
      bridge.authExpected = { auth: hello.keyFp ? "key" : hello.deviceToken ? "token" : "shared", deviceId: hello.deviceId };
      bridge.send(hello);
      bridge.armAuthDeadline(ws);
      // Nothing but the auth frame may leave on this socket before
      // auth_result ok (the catch-up lives in onAuthSuccess): with key
      // auth, the challenge round trip completes a full RTT later, so
      // anything sent here reaches the relay while this connection is
      // still unauthenticated.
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
      if (!bridge.authed && !["auth_result", "auth_challenge", "error"].includes(msg?.type)) return;
      if (bridge.authed && (msg?.type === "auth_result" || msg?.type === "auth_challenge")) return;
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
  discardMigration(bridge);
  clearBranchProof(bridge);
  discardRoomReplies(bridge);
  finishHistory(bridge);
  resetLiveUsage(bridge);
  if (bridge.sessionChange) { clearTimeout(bridge.sessionChange.timer); bridge.sessionChange = null; }
  bridge.connected = false;
  bridge.authed = false;
  bridge.ws = null;
  bridge.clearAuthDeadline();
  bridge.confirmedRoom = null;
  bridge.probeSentAt = 0;
  // Reset key-mode per-connection state: clientNonce is single-use and ACK request flag is per connection
  bridge.pendingClientNonce = null;
  bridge.authExpected = null;
  bridge.relayAuth = null;
  bridge.ackRequestSent = false;
  bridgeStopKeyWatch(bridge);
  bridge.authReplayDone = false;
  // The relay drops this end's ackFp report together with the connection,
  // so forget what was reported: the next connection must report again.
  bridge.ackReportedFp = null;
  // Reopen each room wrap under a currently held account key after
  // reconnect. Keeping a raw room key here would bypass lost custody.
  bridge.roomKeyCache.clear();
  bridge.prefetchedFiles?.clear();
  // Phase 3: a crypto_required rejection is per-connection (the next
  // connection re-negotiates caps/meta), and a pending migration
  // verification trailer must be re-offered after reconnect.
  bridge.encWriteRejected = false;
  bridge.encRejectLogged = false;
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
  if (!bridge.authed || bridge.busy || !bridge.roomId || bridge.confirmedRoom !== bridge.roomId) return "ok";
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
  if (bridge.shareBlocked || !bridge.ws || !bridge.connected) return false;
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
      if (Buffer.byteLength(payload, "utf8") > FRAME_MAX_BYTES) return false;
    } catch {
      return false;
    }
  }
  if (queueHistoryFrame(bridge, obj?.type, obj?.event?.type, payload, !!opts?.essential)) return true;
  if (waitForRoomActivation(bridge, obj, payload)) return true;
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
  const stage = bridge.keyState?.stage;
  if (stage && stage !== "ready") {
    const custody = what === "ack_report" || what === "content_key_request" || what === "content_key_grant";
    const registration = (stage === "probe" || stage === "declare") && what === "room_register";
    const migration = stage === "migrate" && (what === "sync" || what === "migration_cancel" ||
      (what === "snapshot" && bridge.migrationPending));
    if (!custody && !registration && !migration) return false;
  }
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
    // Even a new registration of this same session must obtain fresh
    // read cursors. A lightweight synchronization probe is not a claim.
    if (what === "room_register") clearBranchProof(bridge);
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
  if (receipt === false) return;
  if (ev?.type === "remote_message_unknown") {
    if (!receipt) return;
    ev = { type: "remote_message_unknown", cid: receipt, at: Date.now() };
  }
  // No traffic before auth_result, including recovery metadata.
  if (!bridge.authed) return;
  // A rejected migration leaves a plaintext generation. Do not mix live
  // envelopes into it before the replacement is committed. The local mirror
  // supplies any intervening messages on the next alignment.
  if (bridge.migrationPending?.roomId === bridge.roomId && BODY_EVENT_TYPES.has(ev?.type)) {
    bridge.migrationPending.needsSync = true;
    return;
  }
  // No event, including widgets or a notification, may fall back to
  // cleartext while a known private room is waiting for its key.
  const enc = bridge.encEntry(bridge.roomId);
  if (bridge.keyStaleRooms.has(bridge.roomId) ||
      (!enc && (bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms.has(bridge.roomId)))) return;
  ev = bridge.sealInteractionEvent(ev);
  if (!ev) return;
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
  } else if (ev?.message && (ev.type === "message_start" || ev.type === "message_end" || ev.type === "message_update")) {
    const message = historyMessage(ev.message);
    if (message !== ev.message) ev = { ...ev, message };
  }
  bridge.send({ type: "event", room: bridge.roomId, event: ev }, { essential });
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
  // Pi writes the message at the leaf. Never rebuild a long branch
  // on each microtask while waiting for that write to become visible.
  const fastLeaf = typeof sm.getLeafEntry === "function" ||
    (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function");
  if (fastLeaf) {
    try {
      const leaf = typeof sm.getLeafEntry === "function" ? sm.getLeafEntry() : sm.getEntry(sm.getLeafId());
      const hit = match(leaf);
      if (hit) return hit;
    } catch {}
    // An immediate follow-up event may already have changed the leaf.
    // Do one final branch lookup by identity before giving up.
    if ((bridge.pendingImageAddress?.attempts || 0) < 40) return null;
  }
  try {
    const entries = typeof sm.getBranch === "function" ? sm.getBranch() : sm.getEntries?.();
    if (Array.isArray(entries)) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const hit = match(entries[i]);
        if (hit) return hit;
      }
    }
  } catch {}
  return null;
}

/** Address all images before final projection. Even a small image can be
 * omitted under the aggregate budget. Its original position is also part
 * of the authenticated message used for subsequent history alignment. */
export function bridgeBeginImageAddressWait(bridge: any, event: any, frame: any): boolean {
  if (!event || event.type !== "message_end" || !frame || frame.type !== "message_end") return false;
  if (!rawHasAddressableImage(event.message)) return false;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return false; }
  const canLookup = sm && (typeof sm.getLeafEntry === "function" || typeof sm.getBranch === "function" || typeof sm.getEntries === "function" ||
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
export function bridgePushTaskList(bridge: any, branch?: any[]) {
  const state = branch ? taskListFromBranch(branch) : bridge.branchTaskList();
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
function nextApprovalPolicy(scope: ApprovalPolicyScope, allowlist: readonly string[]) {
  return Object.freeze({
    revision: crypto.randomBytes(16).toString("hex"),
    scope,
    allowlist: Object.freeze([...allowlist]),
  });
}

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

  /** Local binding changes must invalidate queued work even when Pi
   * returns to the same room. The relay's branch epoch stays separate. */
  sessionRevision = 0;

  sessionName: string | null = null;

  /** After runSessionOp / navigateTreeWithSummary mutates SessionManager, AgentSession.state.messages may still hold stale context;
   *  use the context hook to realign the model context with SessionManager.buildSessionContext(). */
  sessionContextDirty = false;

  preSwitchMessages: any[] = [];

  sessionSwitchAt = 0;

  roomLabel: string | null = null;

  cwd: string | null = null;

  busy = false;

  liveProgress: LiveProgress | null = null;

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

  sessionChange: {
    ws: unknown; sessionId: string; gen: number; timer: ReturnType<typeof setTimeout>;
    due: number; leaf?: { id?: string | null }; waiting?: boolean;
  } | null = null;

  /** Only compare unchanged physical files prefetched during this connection. */
  prefetchedFiles: Map<string, { revision: string; uploadedAt: number }> = new Map();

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

  private readonly startupApprovalGate = Object.freeze({
    enabled: process.env.PI_REMOTE_APPROVAL_GATE === "1",
    tier: (APPROVAL_GATE_TIERS as readonly string[]).includes(process.env.PI_REMOTE_APPROVAL_GATE_TIER || "")
      ? (process.env.PI_REMOTE_APPROVAL_GATE_TIER as string)
      : "high-risk",
    tools: Object.freeze((process.env.PI_REMOTE_APPROVAL_GATE_TOOLS || "").split(",").map(s => s.trim()).filter(Boolean)),
  });

  approvalGateEnabled = this.startupApprovalGate.enabled;

  approvalGateTier: string = this.startupApprovalGate.tier;

  approvalGateList = [...this.startupApprovalGate.tools];

  resetApprovalGateForSession() {
    const startup = this.startupApprovalGate;
    const keepAll = this.approvalGateEnabled && this.approvalGateTier === "all-non-readonly";
    this.approvalGateEnabled = startup.enabled || this.approvalGateEnabled;
    this.approvalGateTier = keepAll ? "all-non-readonly" : startup.tier;
    this.approvalGateList = [...startup.tools];
  }

  /** The live Pi session owns this policy. A browser can change it only
   *  after the user reviews the current revision and explicitly saves. */
  approvalPolicy = nextApprovalPolicy("workspace", []);

  get approvalScope() { return this.approvalPolicy.scope; }

  get approvalCommandAllowlist() { return this.approvalPolicy.allowlist; }

  replaceApprovalPolicy(scope: ApprovalPolicyScope, allowlist: readonly string[]) {
    this.approvalPolicy = nextApprovalPolicy(scope, allowlist);
  }

  /** Tools allowed for this session (in-memory only, cleared on session switch, never persisted; section 4.3) */
  approvalSessionAllow = new Set<string>();

  /* ---------------- Device key state (encryption phase 1, section 3) ----------------
   * Private keys stay in memory as KeyObjects only, never in logs or frames. */
  deviceKey: any = null;

  /** clientNonce carried by this connection's auth frame (key mode): signed when auth_challenge arrives; cleared when connection drops */
  pendingClientNonce: string | null = null;

  /** Whether content_key_request has been sent on this connection (at most once per connection; skipped once ACK is held) */
  ackRequestSent = false;

  /** Whether the post-auth catch-up (onAuthSuccess) already ran on this
   *  connection; reset in socketGone so every new connection replays it
   *  exactly once. */
  authReplayDone = false;

  /** Connection-scoped account custody and room registration. */
  keyState: {
    accountId: string; stage: string; roomId: string | null; gen: number | null;
    active?: { socket: any; ack: string; key: WeakRef<object>; access: number };
  } | null = null;
  stopKeyWatch: (() => void) | null = null;
  grantRetry: ReturnType<typeof setTimeout> | null = null;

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
   *  sends stop (sendEvent / pushSnapshot) pending an authorized recovery. A room
   *  leaves the set when real key material for it is recovered. */
  keyStaleRooms = new Set<string>();

  /** Rooms the relay has reported as enc (room_registered enc / keyInfo):
   *  the relay-side wrap source gate A consults. Monotonic within the
   *  process -- a room never returns to plaintext once enc (generation
   *  resets inherit enc), so entries are never removed. */
  relayEncRooms = new Set<string>();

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
  private branchSummaryRequest: AbortController | null = null;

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
  private pendingStop: Set<DeliveryWatch> | null = null;

  /** A send-now interrupt belongs to the room that requested it. */
  private retireQueueInterrupt: (() => void) | null = null;
  private get remoteQueueInterrupting() { return this.retireQueueInterrupt !== null; }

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

  /** Negotiated features for this authenticated connection. */
  relayCaps: Set<string> | null = null;

  /** Record only the attempted mode and binding, never the credential. */
  authExpected: { auth: "key" | "token" | "shared"; deviceId?: string } | null = null;

  relayAuth: string | null = null;


  private pendingDeliveries: DeliveryWatch[] = [];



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
  pushTaskList(branch?: any[]) { return bridgePushTaskList(this, branch); }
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
  getApprovalPolicy(args: unknown) { return bridgeGetApprovalPolicy(this, args); }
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
  maybeMigrateRoom(room: string, info: any): boolean { return bridgeMaybeMigrateRoom(this, room, info); }
  maybeContentBecameReady() { return bridgeMaybeContentBecameReady(this); }
  consumeRemoteEcho(userMessage: any, cid?: string): string | null { return bridgeConsumeRemoteEcho(this, userMessage, cid); }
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
  noteSessionBound() {
    updateBridgePidRoom(this);
    this.sessionChanged();
  }
  sessionChanged(flush = false, write?: "user" | "assistant") { bridgeSessionChanged(this, flush, write); }
  mirror(source?: { branch?: any[]; ids?: string[] }): any[] | null { return bridgeMirror(this, source); }
  requestSync(reason: string, register = false) { return bridgeRequestSync(this, reason, register); }
  scheduleProbe(ms: number) { return bridgeScheduleProbe(this, ms); }
  alignTail(L: any[], info: any, hashFn: (m: any) => HistoryAnchor = hashOf): number { return bridgeAlignTail(this, L, info, hashFn); }
  syncSnapshot(info: any) { return bridgeSyncSnapshot(this, info); }
  serializeSnapshot(msgs: any[], extra: any, allowDrop = false, roomId?: string, rck?: Buffer, from = 0, stop = msgs.length) {
    return bridgeSerializeSnapshot(this, msgs, extra, allowDrop, roomId, rck, from, stop);
  }
  pushSnapshot(reason: string, pre?: any[], roomId?: string, source?: MigrationSource) { return bridgePushSnapshot(this, reason, pre, roomId, source); }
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
  private onAuthSuccess() { return bridgeOnAuthSuccess(this); }
  handle(msg: any) { return bridgeHandle(this, msg); }

  // --- Delegated to bridge-queue.ts ---
  cannotPrompt(): RemoteError | null { return bridgeCannotPrompt(this); }
  private commandCatalog(): any[] | null { return bridgeCommandCatalog(this); }
  private isExtensionCommand(text: string): boolean { return bridgeIsExtensionCommand(this, text); }
  deliverText(text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) { return bridgeDeliverText(this, text, behavior, images, cid, options); }
  dropDeliveryEntry(entry: any): boolean { return bridgeDropDeliveryEntry(this, entry); }
  dropDelivery(text: string): boolean { return bridgeDropDelivery(this, text); }
  watchDelivery(text: string, cid?: string, queueId?: string): DeliveryWatch { return bridgeWatchDelivery(this, text, cid, queueId); }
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
  private captureAbortQueue() { return bridgeCaptureAbortQueue(this); }
  private matchQueueDeliveries(queued: string[]): DeliveryWatch[] | null { return bridgeMatchQueueDeliveries(this, queued); }
  private handBackAbortedQueue(snap: ReturnType<typeof bridgeCaptureAbortQueue>) { return bridgeHandBackAbortedQueue(this, snap); }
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
  cmdGetModels() { return bridgeCmdGetModels(this); }
  cmdGetAllTools() { return bridgeCmdGetAllTools(this); }
  cmdGetGitBranch() { return bridgeCmdGetGitBranch(this); }
  cmdGetProjection() { return bridgeCmdGetProjection(this); }
  cmdGetMcpRuntime() { return bridgeCmdGetMcpRuntime(this); }
  cmdGetSystemPrompt() { return bridgeCmdGetSystemPrompt(this); }
  cmdGetFlags(args: any) { return bridgeCmdGetFlags(this, args); }
  async cmdExportSession(args: any) { return bridgeCmdExportSession(this, args); }
  cmdGetEntry(args: any) { return bridgeCmdGetEntry(this, args); }
  cmdGetRouting() { return bridgeCmdGetRouting(this); }
  cmdGetLabels() { return bridgeCmdGetLabels(this); }
  cmdGetChildren(args: any) { return bridgeCmdGetChildren(this, args); }
  cmdGetScopedModels() { return bridgeCmdGetScopedModels(this); }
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
  async loadPiPackage(): Promise<any> { return bridgeLoadPiPackage(this); }
  parseSessionFile(p: string, cur: string | null): any { return bridgeParseSessionFile(this, p, cur); }
  cmdGetForkMessages() { return bridgeCmdGetForkMessages(this); }
  cmdGetTree(args?: any) { return bridgeCmdGetTree(this, args); }
  sessionDir(): string | null { return bridgeSessionDir(this); }
  jailSessionPath(p: string): string { return bridgeJailSessionPath(this, p); }
  resolveSession(q: string): any { return bridgeResolveSession(this, q); }
  normalizeOpArgs(kind: string, raw: any): any { return bridgeNormalizeOpArgs(this, kind, raw); }
  async settleBeforeSessionOp(kind: string): Promise<void> { return bridgeSettleBeforeSessionOp(this, kind); }
  resolveNavigateTree(commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null { return bridgeResolveNavigateTree(this, commandCtx); }
  navigateTreeError(e: any): RemoteError { return bridgeNavigateTreeError(this, e); }
  async runSessionOp(kind: string, args: any, commandCtx?: any): Promise<any> { return bridgeRunSessionOp(this, kind, args, commandCtx); }
  async navigateTreeWithSummary(targetId: string, commandCtx?: any, assertCurrent?: () => void): Promise<any> {
    return bridgeNavigateTreeWithSummary(this, targetId, commandCtx, assertCurrent);
  }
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
  const loaded = loadDeviceKey(process.env);
  if (loaded.status === "blocked") {
    log(loaded.warning);
    return;
  }
  const hasDeviceKey = !!loaded.key;
  if (loaded.key && !process.env.PI_REMOTE_DEVICE_ID?.trim()) process.env.PI_REMOTE_DEVICE_ID = loaded.key.deviceId;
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
      bridge.sessionChanged();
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
