"use strict";
/** local channel (7001): host extension and attach window */
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const { rememberAssistantStart, rememberAssistantDelta } = require("./liveDraft");
const { manifestRecovery } = require("./manifestRecovery");
const { manifestBatch, batchPolicy } = require("./manifestBatch");
const { cleanCid } = require("./store");
const PROTOCOL = require("./protocol.json");
const { safeId, safeEqual, log, keyFingerprint } = require("./util");
const { normalizeAccount } = require("./config");
const { isAllowedPrivateSource, isLoopbackIp } = require("./access");
const { RELAY_CAPS, parseHello, helloVersionError, helloText, hasCap, failureCode, errorFrame, send, broadcast, ackFrame, snapshotBodyFrom, snapshotFrame } = require("./wire");
const { attachCommon, keepalive } = require("./conn");
const { PAIR_CODES_MAX, sha256hex, newPairCode, formatPairCode, normalizePairCode, pairCheckDigits, pairCheckDigitsV2, b64buf, verifyEd25519, cleanPubKeys, cleanPairKeys, popPayload, authPayload, keyUpdatePayload, p256PubKey, pairSourceBlocked, notePairFailure, requestSource, checkDeviceToken } = require("./pairing");
const { REMOTE_MESSAGE_EVENTS, finishWaiter, hostDisconnected, rememberCommandResult, settleEntry } = require("./commands");
const { MAX_DEVICE_NAME, normalizePlatform, canonicalCwd, normPath, underRoots, cleanProjects, blankDevice, boundAccount } = require("./devices");
const { inspectLiveHistory, queuePreview, cancelResend, restartResend, sendCachedAssistant, sendCachedAutoRetry, sendCachedUiPrompt, sendCachedDialogs, sendCachedExtStatus, sendCachedCompaction, sendCachedTools, sendCachedToolEnds, broadcastToolEndMeta, sendCachedTaskList, sendCachedAgentState, DROPPABLE_LOCAL_EVENTS, shrinkImagesDeep, ownRoom, clearSessionState, pushDialogGate, observeRoomTurnEvent, broadcastRoomAttention, broadcastRoomWaiting, snapshotBodyWithFinalFrames } = require("./rooms");
const { ackTrackerOf, isAckFp } = require("./acktrack");
const { createNotifier } = require("./notify");
const { acceptPreview, storeSessionArchive, broadcastSessionArchive, refreshPreviews, warmLegacy } = require("./sessionArchive");
const { dropPreviewHost, updateWatchers } = require("./previewRequests");
const { purgeSessions, canRemove } = require("./purge");

/** Subset of attach capabilities relevant to the relay (P9 B/C): gates device-level session.files and folder browsing */
/* device.ops joins the passthrough set: the roster entry's features are how the
 * UI learns that this device's attach can run system operations. */
const DEVICE_FEATURES = ["session.files", "fs.browse", "device.ops", "session.file_ops"];

/** G2 approval-gate tiers (same values as the bridge's APPROVAL_GATE_TIERS):
 *  the ext_status cache only carries a switches block whose tier is legal. */
const APPROVAL_GATE_TIERS = ["high-risk", "all-non-readonly", "list"];

/** Phase 4 gate B (ACK-rotation design section 1.2): does an enc-meta
 *  declaration (room_register room object / snapshot frame) try to move a
 *  room's stored ackFp to a different value? Such transitions are refused
 *  at both declaration intakes (and again inside store.setEncMeta): the
 *  stored rckWrap is the room's only key pointer, and re-pointing it at
 *  another ACK would orphan the room's whole encrypted history. The
 *  legitimate transition channels are migration (store.migrateRoom) and
 *  the future room_key_rewrap frame — never a plain re-declaration. A
 *  stored meta without an ackFp (the store's _markEncUnknown safety net)
 *  may still be completed by a declaration, so only a change between two
 *  concrete fingerprints counts. */
function encDeclChangesAckFp(existingMeta, decl) {
  return !!(
    existingMeta &&
    typeof existingMeta.ackFp === "string" &&
    existingMeta.ackFp &&
    decl &&
    typeof decl.ackFp === "string" &&
    decl.ackFp !== existingMeta.ackFp
  );
}

/** Deep-clone one side of the queue so later mutations of the event do not affect the cache. */
function cloneQueueSide(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return Array.isArray(value) ? value.slice() : value;
  }
}

/** Size defense for room-level "last state" caches (R-3, matching remote_queue caps):
 *  item cap matches remote_queue (120); byte cap uses default maxPayloadBytes (256KB --
 *  resend skips oversized frames anyway). Oversized frames are ignored, keeping the previous cache. */
const ROOM_STATE_CACHE_MAX_ITEMS = 120;
const ROOM_STATE_CACHE_MAX_BYTES = 256 * 1024;

/** Serialized UTF-8 byte length; Infinity if unserializable. */
function serializedBytes(value) {
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? Buffer.byteLength(text) : Infinity;
  } catch {
    return Infinity;
  }
}

/** Deep-clone within maxBytes; returns undefined if oversized or unserializable so callers skip caching. */
function cloneWithinBytes(value, maxBytes) {
  if (value === undefined) return undefined;
  if (serializedBytes(value) > maxBytes) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

/** Cache queue_update steering/followUp on the room (size-guarded, R-3: truncate sides to item cap, then check bytes). */
function rememberQueue(room, event) {
  const queue = {};
  if (event && Object.prototype.hasOwnProperty.call(event, "steering")) {
    queue.steering = cloneQueueSide(Array.isArray(event.steering) ? event.steering.slice(0, ROOM_STATE_CACHE_MAX_ITEMS) : event.steering);
  }
  if (event && Object.prototype.hasOwnProperty.call(event, "followUp")) {
    queue.followUp = cloneQueueSide(Array.isArray(event.followUp) ? event.followUp.slice(0, ROOM_STATE_CACHE_MAX_ITEMS) : event.followUp);
  }
  // Timestamp aligned with taskList so UI knows the cache age on replay.
  queue.at = Date.now();
  if (serializedBytes(queue) > ROOM_STATE_CACHE_MAX_BYTES) return;
  room.queue = queue;
}

/** Remote pending queue cached in memory only: whitelist + length caps guard room memory. */
const REMOTE_QUEUE_CACHE_MAX = 120;
const REMOTE_QUEUE_TEXT_MAX = 8000;
const REMOTE_QUEUE_IMAGE_MAX = 16;

function cleanRemoteQueueItem(raw, redacted) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const segment = raw.segment === "steer" || raw.segment === "follow_up" ? raw.segment : "";
  const status = raw.status === "pending" || raw.status === "injected" || raw.status === "failed" ? raw.status : "";
  const text = !redacted && typeof raw.text === "string" ? raw.text : "";
  if (!id || !segment || !status) return null;
  const item = {
    id: id.slice(0, 80),
    segment,
    source: typeof raw.source === "string" && raw.source ? raw.source.slice(0, 32) : "web",
    text: queuePreview(text, REMOTE_QUEUE_TEXT_MAX),
    images: [],
    status,
    at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0,
  };
  // The bridge projects a preview, not always the whole message. Retain
  // its edit guard on both live delivery and cached replay.
  if (!redacted) {
    const length = Number.isSafeInteger(raw.textLen) && raw.textLen >= text.length ? raw.textLen : text.length;
    if (raw.truncated === true || length > item.text.length) {
      item.truncated = true;
      if (length > item.text.length) item.textLen = length;
    }
    if (typeof raw.textHash === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(raw.textHash)) item.textHash = raw.textHash;
  }
  if (Array.isArray(raw.images)) {
    for (const image of raw.images.slice(0, REMOTE_QUEUE_IMAGE_MAX)) {
      if (!image || typeof image !== "object") continue;
      const mimeType = typeof image.mimeType === "string" ? image.mimeType.slice(0, 80) : "";
      if (!mimeType) continue;
      const bytes = typeof image.bytes === "number" && Number.isFinite(image.bytes) ? Math.max(0, Math.floor(image.bytes)) : 0;
      item.images.push({ mimeType, bytes });
    }
  }
  const cid = cleanCid(raw.cid);
  if (cid) item.cid = cid;
  for (const key of ["updatedAt", "injectedAt"]) {
    if (typeof raw[key] === "number" && Number.isFinite(raw[key])) item[key] = raw[key];
  }
  if (typeof raw.error === "string" && raw.error) item.error = raw.error.slice(0, 500);
  if (typeof raw.code === "string" && raw.code) item.code = raw.code.slice(0, 64);
  return item;
}

/** Replace remote_queue_state wholesale; ignore malformed frames. */
function rememberRemoteQueue(room, event, redacted) {
  if (!room || !event || !Array.isArray(event.items)) return;
  const items = [];
  for (const raw of event.items.slice(0, REMOTE_QUEUE_CACHE_MAX)) {
    const item = cleanRemoteQueueItem(raw, redacted);
    if (item) items.push(item);
  }
  const rev = typeof event.rev === "number" && Number.isFinite(event.rev) && event.rev >= 0 ? Math.floor(event.rev) : 0;
  room.remoteQueue = { rev, items, at: Date.now() };
}

/** Publish exactly the snapshot a late subscriber can replay. Keep a
 * window around the active task, with counts for the entire valid list.
 * An oversized list cannot make a stale preview appear current. */
function rememberTaskList(room, event, config, protectedRoom) {
  if (!room || !event || !Array.isArray(event.tasks)) return null;
  const valid = [];
  const seen = new Set();
  let completed = 0;
  for (const task of event.tasks) {
    if (typeof task?.id !== "string" || !task.id.trim() || typeof task.content !== "string" || !task.content.trim()) continue;
    if (!["completed", "in_progress", "pending"].includes(task.status)) continue;
    const id = task.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    if (task.status === "completed") completed++;
    valid.push(task);
  }
  if (event.tasks.length && !valid.length) return null;
  const active = valid.findIndex(item => item.status === "in_progress");
  const focus = active >= 0 ? active : valid.findIndex(item => item.status === "pending");
  const first = Math.max(0, Math.min(focus - Math.floor(ROOM_STATE_CACHE_MAX_ITEMS / 2), valid.length - ROOM_STATE_CACHE_MAX_ITEMS));
  const redacted = protectedRoom || event.redacted === true || (config.cryptoPlaintextRooms || "allow") !== "allow";
  const tasks = valid.slice(first, first + ROOM_STATE_CACHE_MAX_ITEMS).map((item, index) => {
    const status = room.turnStopped && item.status === "in_progress" ? "pending" : item.status;
    if (redacted) return { id: String(first + index + 1), content: `Task ${first + index + 1}`, status };
    const task = { id: item.id.trim(), content: item.content.trim(), status };
    if (typeof item.activeForm === "string" && item.activeForm.trim()) task.activeForm = item.activeForm.trim();
    return task;
  });
  const cached = { tasks };
  if (redacted) cached.redacted = true;
  if (valid.length > tasks.length) cached.progress = { total: valid.length, completed };
  if (event.source === "todo" || event.source === "plan") cached.source = event.source;
  if (typeof event.at === "number" && Number.isFinite(event.at)) cached.at = event.at;
  const next = { type: "task_list_state", ...cached };
  const bytes = serializedBytes({ type: "room_event", room: room.id, event: next });
  if (bytes > Math.min(ROOM_STATE_CACHE_MAX_BYTES, config.maxPayloadBytes || ROOM_STATE_CACHE_MAX_BYTES)) {
    room.taskListUnavailable = true;
    return { type: "task_list_state", tasks: [], unavailable: true };
  }
  room.taskListUnavailable = false;
  room.taskList = cached;
  return next;
}

/** Last full subagent snapshot: arrays only (empty clears), deep-cloned. Malformed or oversized frames keep the previous snapshot. */
const AGENT_STATUSES = new Set(["queued", "running", "succeeded", "failed", "aborted"]);
function validAgentItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (typeof raw.id !== "string" || !raw.id.trim()) return false;
  return typeof raw.status === "string" && AGENT_STATUSES.has(raw.status);
}
function rememberAgentState(room, event) {
  if (!room || !event || !Array.isArray(event.agents)) return;
  const valid = [];
  for (const raw of event.agents) {
    if (validAgentItem(raw)) valid.push(raw);
    if (valid.length >= ROOM_STATE_CACHE_MAX_ITEMS) break;
  }
  if (event.agents.length && !valid.length) return;
  // Size defense (R-3): measure total bytes of valid items; skip caching if oversized.
  const agents = cloneWithinBytes(valid, ROOM_STATE_CACHE_MAX_BYTES);
  if (agents === undefined) return;
  const cached = { agents };
  if (typeof event.at === "number" && Number.isFinite(event.at)) cached.at = event.at;
  room.agentState = cached;
}

/** Cache reason and willRetry while compaction is active (created on compaction_start). */
function rememberCompaction(room, event) {
  const src = event && typeof event === "object" ? event : {};
  const cached = { type: "compaction_start" };
  cached.reason = Object.prototype.hasOwnProperty.call(src, "reason") ? src.reason : null;
  cached.willRetry = Object.prototype.hasOwnProperty.call(src, "willRetry") ? src.willRetry : false;
  room.compaction = cached;
}

/** Keep finite numbers only; otherwise null. */
function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Extension-declared active session name: non-empty trimmed string or null. */
function liveSessionName(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Cache attempt, maxAttempts, delayMs, and errorMessage while auto-retry is active (cloned). */
function rememberAutoRetry(room, event) {
  const src = event && typeof event === "object" ? event : {};
  const cached = {
    attempt: finiteOrNull(src.attempt),
    maxAttempts: finiteOrNull(src.maxAttempts),
    delayMs: finiteOrNull(src.delayMs),
    errorMessage: typeof src.errorMessage === "string" ? src.errorMessage : null,
  };
  room.autoRetry = cloneQueueSide(cached);
}

function clearAutoRetry(room) {
  if (room) room.autoRetry = null;
}

/** Host prompt cache (ui_prompt_start/end): reason, kind, title (capped at 120 chars), and receipt timestamp `at` (P9 A waitingPrompt). */
/** (b+) sealed-text envelope shape (crypto.dialog): {enc:1, ct} with ct a
 *  non-empty string within the given length cap. The relay never decrypts
 *  dialog text; it only validates the shape, then stores/forwards the
 *  envelope verbatim (normalized to the two known fields). */
function cleanTextEncEnvelope(value, maxCt) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.enc !== 1 || typeof value.ct !== "string" || !value.ct) return null;
  if (value.ct.length > maxCt) return null;
  return { enc: 1, ct: value.ct };
}

/** (b+): does this dialog_open event declare the sealed form? Presence of
 *  a textEnc or titleEnc field is what counts -- an invalid envelope still
 *  marks the frame sealed-form, so plaintext fields riding along are
 *  stripped on every path; envelope validity only decides whether the
 *  payload itself is stored or forwarded. */
function hasSealedDialogFields(event) {
  return !!(event && typeof event === "object" && (event.textEnc !== undefined || event.titleEnc !== undefined));
}

function rememberUiPrompt(room, event) {
  const limits = PROTOCOL.limits || {};
  const src = event && typeof event === "object" ? event : {};
  const cached = {
    reason: typeof src.reason === "string" ? src.reason : null,
    kind: typeof src.kind === "string" ? src.kind : null,
    title: typeof src.title === "string" ? src.title.slice(0, limits.dialogTitleMax || 120) : null,
    at: Date.now(),
  };
  // (b+) sealed title (crypto.dialog): the PRESENCE of a titleEnc field
  // marks the frame sealed-form, so the plaintext title is dropped from
  // the cache whether or not the envelope is valid; the envelope itself
  // is cached only when valid (the summary surfaces then carry the ct
  // string, or no title at all for a malformed envelope).
  if (src.titleEnc !== undefined) {
    cached.title = null;
    const titleEnc = cleanTextEncEnvelope(src.titleEnc, limits.dialogTitleEncMax || 1024);
    if (titleEnc) cached.titleEnc = titleEnc;
  }
  room.uiPrompt = cloneQueueSide(cached);
}

function clearUiPrompt(room) {
  if (room) room.uiPrompt = null;
}

/* ---------------- Dialog observation (O1) multi-slot cache + extension UI status snapshot ----------------
 * dialog_open opens a slot keyed by dialogId; dialog_close removes it without clobbering concurrent dialogs.
 * Legacy single-slot uiPrompt (ui_prompt_start/end) stays independent for older viewers and tap fallback.
 * Caps come from PROTOCOL.limits. room.dialogs preserves insertion order. */

function cleanDialogSlot(src) {
  const limits = PROTOCOL.limits || {};
  const dialogId = typeof src.dialogId === "string" ? src.dialogId.slice(0, 64) : "";
  const kind = typeof src.kind === "string" ? src.kind : "";
  if (!dialogId || !kind) return null;
  const slot = { type: "dialog_open", dialogId, kind };
  // (b+) sealed form (crypto.dialog): the PRESENCE of a textEnc or titleEnc
  // field marks the frame sealed-form. Any plaintext text field riding
  // along on such a frame is dropped (never stored, never forwarded) and
  // logged once -- a crypto.dialog device sending plaintext fields in an
  // enc room is a producer bug, and the relay prefers a text-less card
  // over a leak; the dialog itself is never rejected over this. Envelope
  // validity only decides whether the payload itself enters the slot: an
  // invalid or oversized envelope is dropped, leaving a text-less card,
  // never a plaintext fallback. The slot records the sealed form in an
  // internal flag (never sent upstream) so the resend / summary / ledger
  // derivations in rooms.js apply the same presence rule.
  const sealedForm = src.textEnc !== undefined || src.titleEnc !== undefined;
  if (sealedForm) {
    slot.sealed = true;
    const textEnc = cleanTextEncEnvelope(src.textEnc, limits.dialogTextEncMax || 12288);
    if (textEnc) slot.textEnc = textEnc;
    const titleEnc = cleanTextEncEnvelope(src.titleEnc, limits.dialogTitleEncMax || 1024);
    if (titleEnc) slot.titleEnc = titleEnc;
    if (typeof src.optionsTotal === "number" && Number.isFinite(src.optionsTotal)) slot.optionsTotal = src.optionsTotal;
    const leaked = ["title", "options", "message", "placeholder", "prefill"].filter((field) => src[field] !== undefined);
    if (leaked.length) log("sealed dialog frame also carried plaintext fields (dropped):", dialogId, leaked.join(","));
  } else {
    if (typeof src.title === "string") slot.title = src.title.slice(0, limits.dialogTitleMax || 120);
    if (Array.isArray(src.options)) {
      slot.options = src.options.slice(0, limits.dialogOptionsMax || 20).map((option) => String(option ?? "").slice(0, limits.dialogOptionChars || 80));
      if (typeof src.optionsTotal === "number" && Number.isFinite(src.optionsTotal)) slot.optionsTotal = src.optionsTotal;
    }
    for (const key of ["message", "placeholder", "prefill"]) {
      if (typeof src[key] === "string") slot[key] = src[key].slice(0, limits.dialogTextMax || 500);
    }
  }
  // Multiselect (G3): keep selection bounds on the slot for replay count/confirm state (bridge already clamps).
  if (kind === "multiselect") {
    if (Number.isInteger(src.minSelect)) slot.minSelect = src.minSelect;
    if (Number.isInteger(src.maxSelect)) slot.maxSelect = src.maxSelect;
  }
  if (typeof src.timeout === "number" && Number.isFinite(src.timeout) && src.timeout > 0) slot.timeout = src.timeout;
  // O2 takeover dialogs carry answerable:true; preserved on replay so UI recomputes remaining time from startedAt+timeout.
  if (src.answerable === true) slot.answerable = true;
  slot.startedAt = typeof src.startedAt === "number" && Number.isFinite(src.startedAt) ? src.startedAt : Date.now();
  return slot;
}

function rememberDialogOpen(room, event) {
  if (!room || !event) return;
  const slot = cleanDialogSlot(event);
  if (!slot) return;
  if (!room.dialogs) room.dialogs = {};
  // Re-entering the same id (reconnect/replay) moves it to the end without duplicating.
  delete room.dialogs[slot.dialogId];
  room.dialogs[slot.dialogId] = slot;
  const max = (PROTOCOL.limits && PROTOCOL.limits.dialogSlotsMax) || 8;
  const ids = Object.keys(room.dialogs);
  for (let index = 0; index < ids.length - max; index++) delete room.dialogs[ids[index]];
}

function forgetDialog(room, dialogId) {
  if (!room || !room.dialogs || typeof dialogId !== "string") return;
  delete room.dialogs[dialogId];
}

/** Defense-in-depth sanitization for dialog_close.note before broadcast (A-3): strips control chars
 *  and truncates to limits.dialogNoteMax in place so store and broadcast share the cleaned value. */
function cleanDialogCloseNote(event) {
  if (!event || typeof event !== "object") return;
  // (b+) sealed deny reason (crypto.dialog): noteEnc is a bare ct string the
  // bridge passed through verbatim from the answer; the relay validates the
  // shape and length only, never the content. A malformed value is dropped.
  if (event.noteEnc !== undefined) {
    const encMax = (PROTOCOL.limits && PROTOCOL.limits.dialogTextEncMax) || 12288;
    if (typeof event.noteEnc !== "string" || !event.noteEnc || event.noteEnc.length > encMax) delete event.noteEnc;
    // Presence rule (same as the dialog_open slot cleaning): a plaintext
    // note must not ride along on a sealed-form close, valid envelope or
    // not -- otherwise a malformed noteEnc would silently downgrade the
    // deny reason to plaintext on the broadcast surface.
    delete event.note;
  }
  if (typeof event.note !== "string") return;
  const max = (PROTOCOL.limits && PROTOCOL.limits.dialogNoteMax) || 500;
  const cleaned = event.note.replace(/[\u0000-\u001F\u007F]/g, "").slice(0, max);
  if (cleaned) event.note = cleaned;
  else delete event.note;
}

/** (b+) sealed title on ui_prompt frames (crypto.dialog): when a titleEnc
 *  field is present -- valid or not -- the plaintext title must not ride
 *  along on the live frame either; the envelope itself is forwarded
 *  (normalized to {enc, ct}) only when valid. Mutates the event in place
 *  before broadcast; the cache-side cleaning lives in rememberUiPrompt. */
function cleanUiPromptFrameTitle(event) {
  if (!event || typeof event !== "object" || event.titleEnc === undefined) return;
  delete event.title;
  const enc = cleanTextEncEnvelope(event.titleEnc, (PROTOCOL.limits || {}).dialogTitleEncMax || 1024);
  if (enc) event.titleEnc = enc;
  else delete event.titleEnc;
}

/** (b+) sealed notification text (crypto.dialog): ext_notify is a pure
 *  pass-through today (no slot, no cleaning), so the presence rule is
 *  applied to the event in place before broadcast: when a messageEnc
 *  field is present -- valid or not -- the plaintext message is dropped;
 *  the envelope itself is forwarded (normalized) only when valid. */
function cleanExtNotifySealed(event) {
  if (!event || typeof event !== "object" || event.messageEnc === undefined) return;
  delete event.message;
  const enc = cleanTextEncEnvelope(event.messageEnc, (PROTOCOL.limits || {}).extNotifyEncMax || 12288);
  if (enc) event.messageEnc = enc;
  else delete event.messageEnc;
}

/** Serialize a copy of a room_event frame with the given event fields removed
 *  (cap-variant builder for broadcastDialogOpen). Returns null when the frame
 *  cannot be parsed -- the caller then skips that variant entirely rather
 *  than risk leaking a field the variant was supposed to strip. */
function stripDialogFrameFields(frame, keys) {
  try {
    const parsed = JSON.parse(frame);
    if (parsed && parsed.event && typeof parsed.event === "object") {
      for (const field of keys) delete parsed.event[field];
      return JSON.stringify(parsed);
    }
  } catch {}
  return null;
}

/** Cap-gated live broadcast for dialog_open (A-6): answerable is sent only to viewers declaring
 *  dialog.respond; others receive the same card read-only with answerable stripped. dialog_close
 *  bypasses gating so all clients dismiss cards. Multiselect (G3) also requires dialog.multiselect. */
function broadcastDialogOpen(room, frame, config) {
  // Multiselect (G3): answerable also requires dialog.multiselect; undeclared clients receive a read-only card
  let kind = null;
  let sealed = false;
  let ev = null;
  try {
    const parsed = JSON.parse(frame);
    ev = parsed && parsed.event && typeof parsed.event === "object" ? parsed.event : null;
    kind = ev && typeof ev.kind === "string" ? ev.kind : null;
    sealed = hasSealedDialogFields(ev);
  } catch {}
  // (b+) adds a third variant for sealed frames (crypto.dialog): connections
  // without the cap get the downgrade card -- text envelopes and answerable
  // stripped, structural fields only. Connections with the cap follow the
  // existing full / answerable-stripped split. Plaintext frames never enter
  // the downgrade variant, so their behavior is byte-identical to before.
  // Sealed-form is decided by envelope PRESENCE, not validity (same rule as
  // cleanDialogSlot): a sealed-form frame's base form drops any plaintext
  // text fields riding along, and an envelope that fails validation is
  // dropped from the live frame too -- the live path must not forward what
  // the slot cleaning already refused to store.
  let base = frame;
  if (sealed) {
    const drop = ["title", "options", "message", "placeholder", "prefill"];
    if (!cleanTextEncEnvelope(ev.textEnc, (PROTOCOL.limits || {}).dialogTextEncMax || 12288)) drop.push("textEnc");
    if (!cleanTextEncEnvelope(ev.titleEnc, (PROTOCOL.limits || {}).dialogTitleEncMax || 1024)) drop.push("titleEnc");
    const cleaned = stripDialogFrameFields(frame, drop);
    if (cleaned) base = cleaned;
  }
  const full = [];
  const noAnswer = [];
  const downgrade = [];
  for (const viewerSocket of room.viewers) {
    const ok = hasCap(viewerSocket, "dialog.respond") && (kind !== "multiselect" || hasCap(viewerSocket, "dialog.multiselect"));
    if (sealed && !hasCap(viewerSocket, "crypto.dialog")) downgrade.push(viewerSocket);
    else if (ok) full.push(viewerSocket);
    else noAnswer.push(viewerSocket);
  }
  if (!noAnswer.length && !downgrade.length) {
    broadcast(full, base, config);
    return;
  }
  broadcast(full, base, config);
  // If stripping fails (unexpected for self-serialized frames), skip sending rather than leaking answerable.
  if (noAnswer.length) {
    const stripped = stripDialogFrameFields(base, ["answerable"]);
    if (stripped) broadcast(noAnswer, stripped, config);
  }
  if (downgrade.length) {
    const stripped = stripDialogFrameFields(base, ["answerable", "textEnc", "titleEnc"]);
    if (stripped) broadcast(downgrade, stripped, config);
  }
}

/** Take and clear all open dialog slots (used for synthetic close on host disconnect). */
function takeDialogs(room) {
  if (!room || !room.dialogs) return [];
  const slots = Object.values(room.dialogs);
  room.dialogs = {};
  return slots;
}

/** Cache the latest whitelisted ext_status snapshot for late subscribers; ignore frames without a statuses object. */
function rememberExtStatus(room, event) {
  if (!room || !event || typeof event !== "object") return;
  if (!event.statuses || typeof event.statuses !== "object" || Array.isArray(event.statuses)) return;
  const limits = PROTOCOL.limits || {};
  const statuses = {};
  for (const [key, value] of Object.entries(event.statuses)) {
    if (typeof value === "string") statuses[String(key).slice(0, 64)] = value.slice(0, limits.statusTextMax || 200);
  }
  const widgets = [];
  if (Array.isArray(event.widgets)) {
    for (const raw of event.widgets.slice(0, 32)) {
      if (!raw || typeof raw !== "object" || typeof raw.key !== "string" || !raw.key) continue;
      const widget = { key: raw.key.slice(0, 64) };
      if (Array.isArray(raw.lines)) widget.lines = raw.lines.slice(0, limits.widgetLinesMax || 50).map((line) => String(line ?? "").slice(0, limits.widgetLineChars || 200));
      if (raw.factory === true) widget.factory = true;
      if (typeof raw.placement === "string") widget.placement = raw.placement.slice(0, 32);
      widgets.push(widget);
    }
  }
  const cached = { type: "ext_status", statuses, widgets };
  cached.title = typeof event.title === "string" ? event.title.slice(0, limits.dialogTitleMax || 120) : null;
  cached.working = event.working && typeof event.working === "object" && !Array.isArray(event.working) ? cloneQueueSide(event.working) : null;
  cached.tap = event.tap && typeof event.tap === "object" && typeof event.tap.state === "string" ? { state: event.tap.state } : null;
  // Device-owned switch state (dialog.observe): late subscribers adopt
  // the gate / remote-answer / ask_user state from this snapshot, so it
  // must survive the cache. Whitelist-cleaned like the rest; a malformed
  // field drops the whole switches block rather than passing junk through.
  const sw = event.switches;
  if (sw && typeof sw === "object" && !Array.isArray(sw)
    && typeof sw.dialogRemoteAnswer === "boolean"
    && typeof sw.askUserEnabled === "boolean"
    && sw.approvalGate && typeof sw.approvalGate === "object" && !Array.isArray(sw.approvalGate)
    && typeof sw.approvalGate.enabled === "boolean"
    && APPROVAL_GATE_TIERS.includes(sw.approvalGate.tier)) {
    cached.switches = { dialogRemoteAnswer: sw.dialogRemoteAnswer, approvalGate: { enabled: sw.approvalGate.enabled, tier: sw.approvalGate.tier }, askUserEnabled: sw.askUserEnabled };
  }
  if (typeof event.at === "number" && Number.isFinite(event.at)) cached.at = event.at;
  room.extStatus = cached;
  // The outstanding ask (if any) has been answered: reset the request
  // throttle so a later cache clear can ask again without waiting out
  // the spacing window.
  room.extStatusAskedAt = 0;
}

// Keep all running identities within the count cap. A burst of large tools
// must not multiply the individual field cap by 128 on every subscription.
const RUNNING_TOOLS_MAX = 128;
const RUNNING_TOOLS_BYTES = 1024 * 1024;
const TOOL_LABEL_BYTES = 512;
const cachedSize = new WeakMap();
const omittedFields = new WeakMap();

function runningToolId(event) {
  const id = event?.toolCallId;
  return typeof id === "string" && id && id.length <= TOOL_LABEL_BYTES && serializedBytes(id) <= TOOL_LABEL_BYTES + 2 ? id : "";
}

function cacheToolField(entry, field, value) {
  const missing = omittedFields.get(entry);
  if (value === undefined) {
    delete entry[field];
    if (!missing) omittedFields.set(entry, new Set([field]));
    else missing.add(field);
    entry.partial = true;
  } else {
    entry[field] = value;
    if (missing?.delete(field) && !missing.size) {
      omittedFields.delete(entry);
      delete entry.partial;
    }
  }
}

function boundRunningTools(room, changed) {
  cachedSize.set(changed, serializedBytes(changed));
  let bytes = room.runningTools.length + 1; // array delimiters
  for (const tool of room.runningTools) bytes += cachedSize.get(tool) ?? serializedBytes(tool);
  if (bytes <= RUNNING_TOOLS_BYTES) return;
  for (const tool of room.runningTools) {
    // One entry is at most two 256 KiB payloads plus labels. Preserve the
    // latest update even when it belongs to a long-running older job.
    if (tool === changed || (!Object.hasOwn(tool, "args") && !Object.hasOwn(tool, "partialResult"))) continue;
    bytes -= cachedSize.get(tool) ?? serializedBytes(tool);
    if (Object.hasOwn(tool, "args")) cacheToolField(tool, "args", undefined);
    if (Object.hasOwn(tool, "partialResult")) cacheToolField(tool, "partialResult", undefined);
    const size = serializedBytes(tool);
    cachedSize.set(tool, size);
    bytes += size;
    if (bytes <= RUNNING_TOOLS_BYTES) break;
  }
}

function ensureRunningTool(room, id) {
  if (!room.runningTools) room.runningTools = [];
  for (const entry of room.runningTools) if (entry.toolCallId === id) return entry;
  const entry = { toolCallId: id, fromStart: false };
  room.runningTools.push(entry);
  while (room.runningTools.length > RUNNING_TOOLS_MAX) room.runningTools.shift();
  return entry;
}

function rememberToolFrame(room, event, start) {
  const id = runningToolId(event);
  if (!id) return;
  const entry = ensureRunningTool(room, id);
  if (start) {
    entry.fromStart = true;
    if (!Number.isFinite(entry.startedAt)) entry.startedAt = Date.now();
  }
  if (typeof event.toolName === "string" && event.toolName) {
    cacheToolField(entry, "toolName", cloneWithinBytes(event.toolName, TOOL_LABEL_BYTES + 2));
  }
  const field = start ? "args" : "partialResult";
  if (Object.hasOwn(event, field)) {
    // An oversized replacement must not leave stale output in the replay.
    cacheToolField(entry, field, cloneWithinBytes(event[field], ROOM_STATE_CACHE_MAX_BYTES));
  }
  boundRunningTools(room, entry);
}

function forgetRunningTool(room, id) {
  if (!room || !room.runningTools || typeof id !== "string" || !id) return;
  const next = room.runningTools.filter((entry) => entry.toolCallId !== id);
  room.runningTools = next.length ? next : null;
}

function clearRunningTools(room) {
  if (room) room.runningTools = null;
}

function clearAssistantDraft(room) {
  if (room) room.assistantDraft = null;
}

/* ---------------- local channel (7001) ---------------- */
function startLocalServer(config, rooms, store, relayContext, onListening, onError) {
  const index = relayContext.index;
  const devices = relayContext.devices;
  const manifestBudget = { bytes: 0 };
  // Out-of-page notifier (R2-2): observes the event exit below; disabled with zero change when webhook URL is unset.
  const notifier = createNotifier(config, { log });
  const clearActive = (room) => {
    if (!room || !room.deviceId) return;
    const dev = devices.get(room.deviceId);
    if (dev && dev.activeRoomId === room.id) dev.activeRoomId = null;
  };
  const noteActive = (room) => {
    if (!room || !room.deviceId) return;
    const dev = devices.get(room.deviceId);
    if (dev) dev.activeRoomId = room.id;
  };
  /** On unexpected host disconnect or room close: clear queues, tasks, agent state, and synthetically close dialogs.
   *  Keeps assistantDraft/runningTools so reconnects can replay in-progress output. */
  const broadcastClearedSessionState = (room, { settled = false } = {}) => {
    if (!room) return;
    const sendEvent = (event) => broadcast(room.viewers, { type: "room_event", room: room.id, event }, config);
    sendEvent({ type: "queue_update", steering: [], followUp: [] });
    sendEvent({ type: "remote_queue_state", rev: 0, items: [] });
    sendEvent({ type: "task_list_state", tasks: [] });
    sendEvent({ type: "agent_state", agents: [] });
    if (room.uiPrompt) sendEvent({ type: "ui_prompt_end" });
    // Synthesize dialog_close (outcome=gone) per open slot so UI dismisses stale cards
    for (const slot of takeDialogs(room)) {
      const ev = { type: "dialog_close", dialogId: slot.dialogId, outcome: "gone", synthetic: true };
      sendEvent(ev);
      // Also feed synthetic closes to notifier to release dialog dedupe keys (C-3) for reconnect reuse.
      try { notifier.observe(room, ev); } catch (notifyError) { log("out-of-page notifier observe failed:", notifyError.message); }
    }
    room.extStatus = null;
    // Do NOT feed synthetic agent_settled to notifier (disconnect is not a turn completion/error).
    if (settled) sendEvent({ type: "agent_settled" });
    room.queue = null;
    room.taskList = null;
    room.taskListUnavailable = false;
    room.agentState = null;
    room.remoteQueue = null;
    room.uiPrompt = null;
    // P9 A: broadcast empty room_waiting summary after synthetic closes
    broadcastRoomWaiting(rooms, room, config);
  };
  // Own the HTTP listener so shutdown can also end an unfinished upgrade.
  const http = require("node:http");
  const { serveReadiness } = require("./readiness");
  const localSourceAllowed = (req) => {
    const addr = req?.socket?.remoteAddress;
    if (config.lanPolicy === "off") return isLoopbackIp(addr);
    if (config.allowLanLocal === true || config.lanPolicy === "private-subnet") {
      return isAllowedPrivateSource(addr, { allowIpv6Lan: config.allowIpv6Lan === true, allowTailscale: true });
    }
    return true;
  };
  const server = http.createServer((request, response) => {
    if (!localSourceAllowed(request)) {
      response.writeHead(403, { "Content-Type": "text/plain" });
      response.end("Forbidden");
      return;
    }
    if (serveReadiness(request, response, "local", config, relayContext)) return;
    response.writeHead(426, { "Content-Type": "text/plain" });
    response.end(http.STATUS_CODES[426]);
  });
  const wss = new WebSocketServer({
    server,
    maxPayload: config.localMaxPayloadBytes,
    // Reject disallowed sources at HTTP upgrade so no connection listener ever runs.
    verifyClient: (info, done) => (localSourceAllowed(info.req) ? done(true) : done(false, 403, "Private network only")),
  });
  wss.httpServer = server;
  // Propagate listen errors (e.g. port in use) via onError; direct callers keep exitOnListenError default.
  wss.on("error", (listenError) => {
    console.error("[relay] local channel error:", listenError.message);
    if (typeof onError === "function") onError(listenError);
    else if (config.exitOnListenError !== false) process.exit(1);
  });
  wss.on("listening", () => {
    log(`local channel listening on :${wss.address().port}`);
    if (onListening) onListening(wss.address().port);
  });

  server.listen({ port: config.localPort, host: config.localHost || "127.0.0.1" });

  /** Disconnect local connections belonging to a device (window/extension); tokenOnly targets token-authed sockets only. */
  relayContext.dropDevice = (deviceId, { tokenOnly = false, except = null } = {}) => {
    let closed = 0;
    for (const clientSocket of wss.clients) {
      if (clientSocket === except) continue;
      const byToken = !!(clientSocket._state && clientSocket._state.boundDeviceId === deviceId);
      const claimed = clientSocket._deviceId === deviceId || !!(clientSocket._room && clientSocket._room.local === clientSocket && clientSocket._room.deviceId === deviceId);
      if (!byToken && (tokenOnly || !claimed)) continue;
      send(clientSocket, errorFrame("device_revoked"), config);
      try { clientSocket.close(4003, "device revoked"); } catch {}
      closed++;
    }
    return closed;
  };

  const activeAccount = normalizeAccount(config.accountId);
  const unavailable = "Device records are temporarily unavailable. The connection will retry.";
  // Never infer a new device from an unreadable roster. A temporary I/O
  // fault should recover through the existing reconnect path.
  const deviceIssue = (id, checkTokens = false, fallbackAccount = activeAccount) => {
    if (!id) return null;
    try {
      const account = devices.get(id)?.accountId || index.findDevice(id, { strict: true })?.accountId || fallbackAccount;
      index.getDeviceRow(account, id);
      if (checkTokens) index.hasDeviceToken(account, id);
      return null;
    } catch {
      return { code: "server_error", error: unavailable };
    }
  };
  const rejectRegistration = (socket, id) => {
    const issue = deviceIssue(id, !socket._state.boundDeviceId);
    if (!issue) return false;
    send(socket, errorFrame(issue.code, issue.error, { deviceId: id }), config);
    if (issue.code === "server_error") socket.close(1013, "registration pending");
    return true;
  };

  /** Token-authed connections may speak only as their bound deviceId. */
  const mismatch = (socket, what, claimed) => {
    log("rejected " + what + ": device identity does not match token", "bound=" + socket._state.boundDeviceId, "claimed=" + (claimed || "-"));
    send(socket, errorFrame("device_mismatch", "Device identity does not match token (" + what + ")"), config);
  };

  /** Legacy (shared localToken) auth cannot touch devices that have ever been paired (pairedAt persists past revocation). */
  const legacyPaired = (accountId, deviceId) => {
    if (!deviceId) return false;
    try {
      if (index.hasDeviceToken(accountId, deviceId)) return true;
      const row = index.getDeviceRow(accountId, deviceId);
      return !!(row && Number(row.pairedAt) > 0);
    } catch {
      return false;
    }
  };
  const rejectLegacyPaired = (socket, what, deviceId) => {
    log("rejected legacy " + what + ": device is already paired", deviceId);
    send(socket, errorFrame("device_mismatch", "This device is already paired and must connect with its device token (shared localToken cannot be used; " + what + ")"), config);
  };

  /* ---------------- Device identity keys (crypto foundation phase 1, design section 3) ----------------
   * Single reader for roster keys: keys.sign.pub is Ed25519 spki der base64; once sign.revokedAt is
   * set (by device_revoke), the key is treated as revoked across pairing, auth, and rotation. */

  /** Safely read a device row (treat lookup errors as absent so key paths never crash connection handling). */
  const deviceRowSafe = (accountId, deviceId) => {
    try {
      return index.getDeviceRow(accountId, deviceId);
    } catch {
      return null;
    }
  };

  /** Active unrevoked device keys {signPub, boxPub, addedAt}, or null if missing/revoked. */
  const activeKeysOf = (row) => {
    const sign = row && row.keys && row.keys.sign;
    if (!sign || typeof sign.pub !== "string" || !sign.pub || sign.revokedAt) return null;
    const box = row.keys.box;
    return {
      signPub: sign.pub,
      boxPub: box && typeof box.pub === "string" ? box.pub : "",
      addedAt: Number(sign.addedAt) || 0,
    };
  };

  /** True if the device has a registered key marked revoked (sign.revokedAt set by device_revoke). */
  const revokedKeysOf = (row) => {
    const sign = row && row.keys && row.keys.sign;
    return !!(sign && typeof sign.pub === "string" && sign.pub && sign.revokedAt);
  };

  /** Device ID for a local socket: token/key binding first, then window registration, then room ownership. */
  const connDeviceId = (connection) => {
    const state = connection && connection._state;
    return (state && state.boundDeviceId) || connection._deviceId || (connection._room && connection._room.deviceId) || "";
  };

  /** Online key-holding local endpoints for an account: [{ws, deviceId, keyFp}]. Computed fresh (no drifting cache). */
  const keyEndpoints = (accountId) => {
    const out = [];
    for (const clientSocket of wss.clients) {
      const state = clientSocket._state;
      if (!state || !state.authed || clientSocket.readyState !== 1) continue;
      const deviceId = connDeviceId(clientSocket);
      if (!deviceId) continue;
      const row = deviceRowSafe(boundAccount(index, devices, deviceId, config.accountId), deviceId);
      const keys = activeKeysOf(row);
      if (!keys) continue;
      if (boundAccount(index, devices, deviceId, config.accountId) !== accountId) continue;
      out.push({ ws: clientSocket, deviceId, keyFp: keyFingerprint(keys.signPub) });
    }
    return out;
  };

  /**
   * Content key grant routing (design sections 3.2/7 passthrough): delivers opaque grant blobs to
   * online endpoints holding the target fingerprint without parsing or persisting. Exposed on ctx for viewer.js.
   */
  const routeContentKeyGrant = (accountId, toKeyFp, frame) => {
    // Deliver to EVERY endpoint holding the target fingerprint, never just the
    // first match: one device normally holds two local connections with the
    // same keyFp -- the attach window connection (which does not process grant
    // frames) and the extension bridge connection (which does) -- and first-
    // match routing silently drops the grant whenever the window connected
    // first. Delivery is idempotent (receivers store the same ACK; non-
    // processing connections ignore the frame). Keyed viewers are first-class
    // targets too and always get their matching copies, not only when no local
    // end matched. Returns true iff at least one send succeeded, so callers
    // still answer "offline" when the target is genuinely unreachable.
    let delivered = false;
    for (const endpoint of keyEndpoints(accountId)) {
      if (endpoint.keyFp !== toKeyFp) continue;
      if (send(endpoint.ws, frame, config)) delivered = true;
    }
    if (typeof relayContext.viewerKeyEndpoints === "function") {
      for (const viewerEndpoint of relayContext.viewerKeyEndpoints(accountId)) {
        if (viewerEndpoint.keyFp !== toKeyFp) continue;
        if (send(viewerEndpoint.ws, frame, config)) delivered = true;
      }
    }
    return delivered;
  };
  relayContext.routeContentKeyGrant = routeContentKeyGrant;
  // The viewer channel needs the local endpoint list to broadcast content_key_request
  // frames from viewers to the account's keyed devices.
  relayContext.localKeyEndpoints = keyEndpoints;

  /** Passthrough shape check for content_key_grant: {to, nonce, ct} plus optional valid fromBoxPub. */
  const cleanKeyGrant = (raw) => {
    if (!raw || typeof raw !== "object") return null;
    const to = typeof raw.to === "string" ? raw.to : "";
    const nonce = typeof raw.nonce === "string" ? raw.nonce : "";
    const ct = typeof raw.ct === "string" ? raw.ct : "";
    if (!/^[0-9a-f]{16}$/.test(to) || !nonce || nonce.length > 64 || !ct) return null;
    const ctBytes = b64buf(ct);
    if (!ctBytes || ctBytes.length > PROTOCOL.limits.wrappedKeyMaxBytes) return null;
    const out = { to, nonce, ct };
    if (typeof raw.fromBoxPub === "string" && p256PubKey(raw.fromBoxPub)) out.fromBoxPub = raw.fromBoxPub;
    return out;
  };
  relayContext.cleanKeyGrant = cleanKeyGrant;

  /** Normalize pairing device info (shared by handlePair and pair_request): optional safeId id, required name and platform. */
  const cleanPairDevice = (device, fallbackName) => {
    const raw = device && typeof device === "object" ? device : {};
    const wantId = typeof raw.id === "string" ? raw.id.trim() : "";
    const name = (typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackName || "").slice(0, MAX_DEVICE_NAME);
    const platform = normalizePlatform(raw.platform);
    if ((wantId && !safeId(wantId)) || !name || !platform) return null;
    return { wantId, name, platform };
  };

  /**
   * Shared pairing issuance helper for handlePair and viewer pair_approve: keeps anti-takeover checks
   * and issuance identical across both paths. Never deletes the code or issues on failure.
   */
  const issueForPairEntry = ({ code, entry, cleaned, presentedToken, exceptWs, keys }) => {
    const now = Date.now();
    const deviceId = cleaned.wantId || crypto.randomUUID();
    const issue = deviceIssue(deviceId, true, entry.accountId);
    if (issue) return { ok: false, ...issue };
    const accountId = boundAccount(index, devices, deviceId, entry.accountId);
    // Device identity keys (phase 1): validated (and pop-verified) public keys; absent means legacy token pairing.
    const prevRow = deviceRowSafe(accountId, deviceId);
    const prevKeys = activeKeysOf(prevRow);
    const prevRevoked = revokedKeysOf(prevRow);
    if (!keys && prevKeys) {
      // Never allow a key-paired device to downgrade back to legacy token pairing (design section 3.3).
      log("rejected re-pairing: device uses key pairing; legacy downgrade blocked", accountId, deviceId);
      return { ok: false, code: "device_mismatch", error: "Key-based pairing is already enabled on this device; legacy re-pairing is disabled (use the latest attach; to start over, revoke the device in the admin panel first)" };
    }
    if (keys && prevKeys && prevKeys.signPub !== keys.signPub) {
      // Active unrevoked keys cannot be replaced via pairing; use key_update or revoke first (section 3.5).
      log("rejected re-pairing: active key already registered; key replacement blocked", accountId, deviceId);
      return { ok: false, code: "device_mismatch", error: "This device's key is already registered and active; pairing cannot replace it (use key_update to rotate keys, or revoke the device before re-pairing)" };
    }
    // Re-pairing a known device with an active token requires the old token (unless pop matches the registered key).
    let replacing = false;
    try {
      replacing = index.hasDeviceToken(accountId, deviceId);
    } catch {}
    if (replacing && !(keys && prevKeys && prevKeys.signPub === keys.signPub)) {
      const oldToken = typeof presentedToken === "string" ? presentedToken : "";
      const verified = oldToken ? checkDeviceToken(index, devices, config, deviceId, oldToken) : { ok: false };
      if (!verified.ok) {
        log("rejected re-pairing: missing or invalid previous device token", accountId, deviceId);
        return { ok: false, code: "device_mismatch", error: "This device is already paired; re-pairing requires the previous device token (revoke it first, or pass the existing token to attach --pair on the host)" };
      }
    }
    if (keys) {
      // Key-mode issuance: register public keys and revoke/skip device tokens (section 3.4).
      // hasKeyHolder reports whether another device on this account already holds an active key
      // (proxy signal since relay never holds the ACK itself) so attach requests the ACK instead of forking one.
      let hasKeyHolder = false;
      try {
        for (const row of index.listDevices(accountId)) {
          if (!row || row.id === deviceId) continue;
          if (activeKeysOf(row)) { hasKeyHolder = true; break; }
        }
      } catch {}
      try {
        const prevFps = Array.isArray(prevRow && prevRow.prevKeyFps) ? [...prevRow.prevKeyFps] : [];
        if (prevRevoked && prevRow.keys && prevRow.keys.sign && typeof prevRow.keys.sign.pub === "string") {
          const oldFp = keyFingerprint(prevRow.keys.sign.pub);
          if (oldFp !== keyFingerprint(keys.signPub) && !prevFps.includes(oldFp)) prevFps.push(oldFp);
        }
        const rosterKeys = {
          sign: { alg: "ed25519", pub: keys.signPub, addedAt: prevKeys && prevKeys.addedAt ? prevKeys.addedAt : now },
          box: { alg: "p256", pub: keys.boxPub },
        };
        index.touchAccount(accountId);
        index.revokeDeviceTokens(accountId, deviceId, now, () => index.upsertDevice(accountId, {
          pairRef: entry.pairRef || null,
          id: deviceId,
          name: cleaned.name,
          platform: cleaned.platform,
          pairedAt: now,
          keys: rosterKeys,
          prevKeyFps: prevFps.length ? prevFps.slice(-8) : undefined,
        }));
      } catch (rosterWriteError) {
        log("failed to register device public key (pairing code retained for retry):", rosterWriteError.message);
        return { ok: false, code: "server_error", error: "Failed to save device public key" };
      }
      relayContext.pairCodes.delete(code); // single-use
      relayContext.dropDevice(deviceId, { tokenOnly: true, except: exceptWs });
      log("device paired (key):", accountId, deviceId, cleaned.name, cleaned.platform, "keyFp", keyFingerprint(keys.signPub));
      rooms.broadcastRoomList();
      return { ok: true, accountId, deviceId, keyRegistered: true, hasKeyHolder };
    }
    const deviceToken = crypto.randomBytes(PROTOCOL.limits.deviceTokenBytes).toString("base64url");
    try {
      index.touchAccount(accountId);
      index.issueDeviceToken(accountId, deviceId, sha256hex(deviceToken), now, () => index.upsertDevice(accountId, {
        id: deviceId, name: cleaned.name, platform: cleaned.platform, pairedAt: now, pairRef: entry.pairRef || null,
      }));
    } catch (tokenWriteError) {
      log("failed to persist device token (pairing code retained for retry):", tokenWriteError.message);
      return { ok: false, code: "server_error", error: "Failed to save device token" };
    }
    relayContext.pairCodes.delete(code); // single-use
    relayContext.dropDevice(deviceId, { tokenOnly: true, except: exceptWs });
    log("device paired:", accountId, deviceId, cleaned.name, cleaned.platform);
    rooms.broadcastRoomList();
    return { ok: true, accountId, deviceId, deviceToken };
  };
  // viewer pair_approve calls the same issuance helper via ctx
  relayContext.issuePairEntry = issueForPairEntry;

  /** Drop any pending QR-link code bound to a socket so codes live and die with their requesting socket. */
  const dropPairPending = (socket) => {
    for (const [code, entry] of relayContext.pairCodes) {
      if (entry.pending && entry.pending.ws === socket) relayContext.pairCodes.delete(code);
    }
  };

  const expirePendingPair = (entry) => {
    const pendingWs = entry && entry.pending && entry.pending.ws;
    if (pendingWs && pendingWs.readyState === 1) {
      send(pendingWs, { type: "pair_expired" }, config);
      try { pendingWs.close(1000, "pair expired"); } catch {}
    }
  };

  const rearmAuthTimer = (socket) => {
    const st = socket._state;
    if (!st || st.authed || st.authTimer) return;
    const timer = setTimeout(() => {
      if (!st.authed) {
        send(socket, errorFrame("auth_timeout", "Authentication did not complete within 10 seconds"), config);
        try { socket.close(4001, "auth timeout"); } catch {}
      }
    }, 10000);
    timer.unref();
    st.authTimer = timer;
  };

  /** Pairing: first frame on an unauthenticated socket. Validates code, issues token (hash only), replies pair_result, and closes. */
  const handlePair = (socket, frame, source) => {
    clearTimeout(socket._state.authTimer);
    socket._state.authTimer = null;
    const reply = (resultFrame) => {
      send(socket, resultFrame, config);
      try { socket.close(1000, "pair done"); } catch {}
    };
    const fail = (code, error) => reply({ type: "pair_result", ok: false, code, error: error || PROTOCOL.errors[code].message });
    const now = Date.now();
    if (pairSourceBlocked(relayContext.pairFailures, source, now)) return fail("rate_limited", "Too many pairing attempts. Please try again in a minute.");
    const code = normalizePairCode(frame.code);
    const entry = code ? relayContext.pairCodes.get(code) : null;
    if (!entry || entry.pending || entry.expiresAt <= now) {
      notePairFailure(relayContext.pairFailures, source, now);
      // C-1: pending QR-link codes require admin approval via pair_approve and
      // must NEVER be redeemed OR deleted by an unauthenticated pair frame.
      if (entry && !entry.pending) relayContext.pairCodes.delete(code);
      log("pairing failed:", source, !entry ? "invalid code" : entry.pending ? "pending QR-link code cannot be redeemed via pair" : "code expired");
      return fail(entry && !entry.pending ? "pair_expired" : "pair_invalid");
    }
    const cleaned = cleanPairDevice(frame.device, entry.name);
    if (!cleaned) {
      return fail("bad_args", "Incomplete device info: name and platform are required, and id may only contain letters, numbers, and . _ -");
    }
    // With keys (phase 1 key pairing): validate public keys and verify pop signature over bare code first.
    let keys;
    if (frame.keys != null) {
      keys = cleanPairKeys(frame.keys);
      if (!keys) return fail("bad_args", "Invalid public key material: requires an Ed25519 signing public key, a P-256 box public key (spki der base64), and a pop signature");
      if (!verifyEd25519(keys.signPub, popPayload(code), keys.pop)) {
        notePairFailure(relayContext.pairFailures, source, now);
        log("pairing failed: pop signature verification failed", source);
        return fail("auth_failed", "Proof of possession (pop) verification failed: signature does not match the registered public key");
      }
    }
    const issued = issueForPairEntry({ code, entry, cleaned, presentedToken: frame.deviceToken, exceptWs: socket, keys });
    if (!issued.ok) return fail(issued.code, issued.error);
    if (issued.keyRegistered) {
      reply({ type: "pair_result", ok: true, accountId: issued.accountId, deviceId: issued.deviceId, keyRegistered: true, hasKeyHolder: !!issued.hasKeyHolder });
      return;
    }
    reply({ type: "pair_result", ok: true, accountId: issued.accountId, deviceId: issued.deviceId, deviceToken: issued.deviceToken });
  };

  /**
   * QR-link request: pre-auth frame on an unauthenticated socket (alongside pair). Generates a code
   * in the same table/TTL as pair_create bound to this connection (deleted on close) and waits for
   * mobile pair_approve. Failed requests keep the socket open so the device can retry (up to 5x).
   */
  const handlePairRequest = (socket, frame, source) => {
    const fail = (code, error, { close = false } = {}) => {
      send(socket, { type: "pair_request_result", ok: false, code, error: error || PROTOCOL.errors[code].message }, config);
      const st = socket._state;
      if (!st) return;
      st.pairReqFails = (st.pairReqFails || 0) + 1;
      if (st.pairExpireTimer) {
        clearTimeout(st.pairExpireTimer);
        st.pairExpireTimer = null;
      }
      if (close || st.pairReqFails >= 5) {
        if (st.authTimer) { clearTimeout(st.authTimer); st.authTimer = null; }
        try { socket.close(4003, "pair request failed"); } catch {}
      } else {
        rearmAuthTimer(socket);
      }
    };
    const now = Date.now();
    if (pairSourceBlocked(relayContext.pairFailures, source, now)) return fail("rate_limited", "Too many pairing attempts. Please try again in a minute.", { close: true });
    // One pending link code per connection: clear any previous one first.
    dropPairPending(socket);
    const cleaned = cleanPairDevice(frame.device, "");
    if (!cleaned) {
      notePairFailure(relayContext.pairFailures, source, now);
      return fail("bad_args", "Incomplete device info: name and platform are required, and id may only contain letters, numbers, and . _ -");
    }
    for (const [code, entry] of relayContext.pairCodes) {
      if (entry.expiresAt <= now) {
        relayContext.pairCodes.delete(code);
        expirePendingPair(entry);
      }
    }
    if (relayContext.pairCodes.size >= PAIR_CODES_MAX) return fail("rate_limited", "Too many unused pairing codes. Wait for older codes to expire before generating a new one.");
    // With keys (phase 1): pop signs the bare code before the relay generates one, so the device must
    // supply its own code; check digits upgrade to SAS v2. Legacy requests stay on relay-generated v1 codes.
    let keys;
    let code;
    if (frame.keys != null) {
      keys = cleanPairKeys(frame.keys);
      if (!keys) return fail("bad_args", "Invalid public key material: requires an Ed25519 signing public key, a P-256 box public key (spki der base64), and a pop signature");
      code = normalizePairCode(frame.code);
      if (!code) return fail("bad_args", "When requesting a link code with a public key, you must supply your own pairing code (signed by pop). Regenerate and try again.");
      if (relayContext.pairCodes.has(code)) return fail("pair_invalid", "The supplied pairing code is already in use. Choose another and try again.");
      if (!verifyEd25519(keys.signPub, popPayload(code), keys.pop)) {
        notePairFailure(relayContext.pairFailures, source, now);
        log("link code request failed: pop signature verification failed", source);
        return fail("auth_failed", "Proof of possession (pop) verification failed: signature does not match the registered public key");
      }
    } else {
      code = newPairCode(relayContext.pairCodes);
    }
    const ttlMs = config.pairCodeTtlMs || PROTOCOL.limits.pairCodeTtlMs;
    const expiresAt = now + ttlMs;
    // Account comes strictly from relay config, never client input.
    const accountId = normalizeAccount(config.accountId);
    // Re-pairing attach passes its existing deviceToken; store in pending for verification during pair_approve.
    const presentedToken = typeof frame.deviceToken === "string" ? frame.deviceToken : "";
    // viewer.js reads this object as entry.pending.ws -- the key name is part of the
    // cross-module shape and must stay `ws` even though the local socket variable is named `socket`.
    const pending = { ws: socket, device: cleaned, deviceToken: presentedToken };
    if (keys) pending.keys = { signPub: keys.signPub, boxPub: keys.boxPub };
    // C-1: only clear authTimer after all checks pass, and bound the waiting
    // socket lifetime with pairExpireTimer (TTL + grace so lookup still sees pair_expired).
    clearTimeout(socket._state.authTimer);
    socket._state.authTimer = null;
    if (socket._state.pairExpireTimer) clearTimeout(socket._state.pairExpireTimer);
    const expireGraceMs = Math.max(5000, Math.min(ttlMs, 30000));
    socket._state.pairExpireTimer = setTimeout(() => {
      if (socket._state) socket._state.pairExpireTimer = null;
      const cur = relayContext.pairCodes.get(code);
      if (cur && cur.pending && cur.pending.ws === socket && cur.expiresAt <= Date.now()) {
        relayContext.pairCodes.delete(code);
        expirePendingPair(cur);
      } else if (socket._state && !socket._state.authed && socket.readyState === 1) {
        send(socket, { type: "pair_expired" }, config);
        try { socket.close(1000, "pair expired"); } catch {}
      }
    }, ttlMs + expireGraceMs);
    socket._state.pairExpireTimer.unref();
    relayContext.pairCodes.set(code, { accountId, name: cleaned.name, expiresAt, pending });
    const digits = keys ? pairCheckDigitsV2(code, keys.signPub, keys.boxPub) : pairCheckDigits(code);
    // Never log the pairing code itself; derived checkDigits are safe to log.
    log("device requested QR link code:", cleaned.name, cleaned.platform, "checkDigits", digits, "expires", new Date(expiresAt).toISOString());
    send(socket, { type: "pair_request_result", ok: true, code: formatPairCode(code), expiresAt, checkDigits: digits }, config);
  };

  const hasPlainHistory = (info) => !info.enc && (info.msgCount > 0 || info.indexing || info.indexFailed);
  const registered = (socket, room) => {
    const info = store.info(room.id);
    // An indexing placeholder looks like an empty plaintext generation.
    // Never invite an encrypted seed until the real anchor is known.
    if (info.indexing && hasCap(socket, "crypto.content")) {
      if (socket._pendingAnchor === room) return;
      socket._pendingAnchor = room;
      store.whenIndexed(room.id).then(() => {
        if (socket._pendingAnchor !== room) return;
        socket._pendingAnchor = null;
        if (socket.readyState === 1 && room.local === socket && !store.indexing(room.id)) registered(socket, room);
      }).catch((err) => log("room anchor unavailable:", room.id, err.message));
      return;
    }
    send(socket, { type: "room_registered", room: room.id, epoch: room.epoch, rev: info.rev, seq: info.seq, msgCount: info.msgCount, firstHash: info.firstHash, lastHash: info.lastHash, tailHashes: store.tailHashes(room.id), enc: info.enc || 0,
      ...(info.historyIncomplete ? { historyIncomplete: true } : {}) }, config);
  };

  /** Enc rooms (design sections 5/7): when a room becomes encrypted (register
   *  declaration or migration), viewers that never declared crypto.content are
   *  evicted with a crypto_required frame — they must never receive ciphertext
   *  snapshots, and re-subscribing hits the same gate in viewer.js. */
  const evictIncapableViewers = (room) => {
    for (const viewerSocket of [...room.viewers]) {
      if (hasCap(viewerSocket, "crypto.content")) continue;
      send(viewerSocket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
      room.viewers.delete(viewerSocket);
      if (viewerSocket._room === room) viewerSocket._room = null;
      if (viewerSocket._state) viewerSocket._state.room = null;
    }
  };

  /** Snapshot recipients for a room: everyone watching, except that enc rooms
   *  only ever send snapshot frames to crypto.content connections. */
  const snapViewers = (room) => {
    if (store && store.encInfo(room.id)) return [...room.viewers].filter((viewerSocket) => hasCap(viewerSocket, "crypto.content"));
    return room.viewers;
  };

  /** Broadcast snapshot after store update: full on reset/seed, delta on append.
   *  Replays in-progress assistant draft on full snapshots only, followed by cached room state. */
  const publishSnapshot = (room, storeResult) => {
    rooms.invalidate(room.id);
    if (!room.viewers.size) return;
    let sent = false;
    let full = false;
    let presence;
    if (storeResult.reset || storeResult.seeded) {
      const snap = store.snapshot(room.id, { limit: config.maxSnapshotRecords, maxBytes: config.maxSnapshotBytes });
      presence = inspectLiveHistory(room, snap, store);
      // E1: published snapshots carry the room's in-TTL delivery finals.
      broadcast(snapViewers(room), snapshotFrame(room, snapshotBodyWithFinalFrames(snapshotBodyFrom(snap), room)), config);
      sent = true;
      full = true;
    } else if (storeResult.merged) {
      const info = store.info(room.id);
      const encMeta = store.encInfo(room.id);
      const encFields = encMeta ? { enc: 1, keyInfo: { ackFp: encMeta.ackFp || null, rckWrap: encMeta.rckWrap || null } } : {};
      broadcast(snapViewers(room), snapshotFrame(room, snapshotBodyWithFinalFrames(snapshotBodyFrom({ rev: info.rev, seq: info.seq, truncated: false, delta: true, baseSeq: storeResult.baseSeq, items: storeResult.items, ...encFields }), room)), config);
      sent = true;
    }
    if (sent) {
      for (const viewerSocket of room.viewers) {
        // Replay latest task list and subagent state on both full and delta snapshots
        sendCachedTaskList(viewerSocket, room, config);
        sendCachedAgentState(viewerSocket, room, config);
        if (full) sendCachedAssistant(viewerSocket, room, config, store, false, presence);
        sendCachedTools(viewerSocket, room, config, false, presence);
        sendCachedToolEnds(viewerSocket, room, config);
        sendCachedAutoRetry(viewerSocket, room, config);
        sendCachedUiPrompt(viewerSocket, room, config);
        sendCachedDialogs(viewerSocket, room, config);
        sendCachedExtStatus(viewerSocket, room, config);
        sendCachedCompaction(viewerSocket, room, config);
      }
    }
  };

  function savedReceipt(socket, room, event, options) {
    if (!hasCap(socket, "msg.receipts")) return null;
    const ack = { type: "message_receipt", room: room.id, cid: event.cid, eventType: event.type };
    return rooms.receipts.canAcknowledge(room, ack, options) ? ack : null;
  }

  function acknowledgeReceipt(socket, room, event) {
    const ack = savedReceipt(socket, room, event);
    if (ack) send(socket, ack, config);
  }

  function publishEvent(socket, room, event, { terminal, replay = false }) {
    const type = String(event.type || "");
    let toolEnd = null;
    const storesToolEnd = type === "tool_execution_end" && store && typeof store.recordToolEnd === "function";
    if (storesToolEnd) {
      // Persist end metadata separately (no seq) using the same normalized object sent live (duplicate ends: changed=false).
      try {
        toolEnd = store.recordToolEnd(room.id, event);
      } catch (toolEndWriteError) {
        log("ended-tool metadata write error (live stream unaffected):", toolEndWriteError.message);
      }
    }
    let assignedSeq = 0;
    if (!storesToolEnd) {
      try {
        assignedSeq = store.record(room.id, event);
      } catch (storeWriteError) {
        log("store write error (live stream unaffected):", storeWriteError.message);
      }
    }
    if (assignedSeq || type === "remote_message_failed") rooms.invalidate(room.id);
    // E1: remember delivery finals per room (see recordFinalFrame
    // in rooms.js). The live broadcast below only reaches the
    // viewers subscribed right now; the recorded final rides the
    // next snapshot for this room as finalFrames, so a viewer who
    // switched away still settles the cid. The cached snapshot
    // body is dropped explicitly: delivered events are not
    // store-recorded, so the invalidate above does not cover them.
    if (terminal && !replay) {
      try {
        const disposition = type === "remote_message_delivered" ? "delivered" :
          type === "remote_message_canceled" ? "canceled" : "failed";
        rooms.rememberFinal(room, event.cid, disposition, Date.now());
      } catch (finalRecordError) { log("final frame record failed:", finalRecordError.message); }
    }
    // Serialize once and broadcast: persisted events carry seq/rev; streaming events omit them.
    const roomEventFrame = assignedSeq
      ? `{"type":"room_event","room":${JSON.stringify(room.id)},"seq":${assignedSeq},"rev":${JSON.stringify(store.info(room.id).rev)},"event":${JSON.stringify(event)}}`
      : `{"type":"room_event","room":${JSON.stringify(room.id)},"event":${JSON.stringify(event)}}`;
    if (type === "dialog_open" && (event.answerable === true || hasSealedDialogFields(event))) {
      // A-6: gate answerable by viewer cap; (b+) sealed frames (crypto.dialog) also downgrade incapable viewers
      broadcastDialogOpen(room, roomEventFrame, config);
    } else {
      broadcast(room.viewers, roomEventFrame, config, { droppable: DROPPABLE_LOCAL_EVENTS.has(type), stream: type });
    }
    // Follow non-duplicate end frames with a small metadata frame (no seq/rev, no full result body).
    if (toolEnd && toolEnd.meta && toolEnd.changed !== false) {
      broadcastToolEndMeta(room, config, [toolEnd.meta]);
    }
    // Out-of-page notifications (R2-2): normalize/dedupe/dispatch in notify.js (replays bypass this exit).
    try { notifier.observe(room, event); } catch (notifyError) { log("out-of-page notifier observe failed:", notifyError.message); }
    // Attention recovery channel (R3-1): maintain per-room turn summary and broadcast room_attention on change.
    try {
      if (observeRoomTurnEvent(room, event)) broadcastRoomAttention(rooms, room, config);
    } catch (attentionError) { log("room attention update failed:", attentionError.message); }
    if (terminal) acknowledgeReceipt(socket, room, event);
  }

  // A recovering host can replay its whole outbox in one burst. Keep
  // only sanitized terminal metadata, flush before any live host traffic,
  // and never release an acknowledgement until the write has succeeded.
  function queueReplay(socket, room, event) {
    const { cid, type } = event;
    const known = rooms.hasFinal(room, cid);
    if (!room.replays && known) {
      acknowledgeReceipt(socket, room, event);
      return;
    }
    if (!room.replays) {
      const { accountId, deviceId, instance, epoch, generation, finalFrames } = room;
      // Hold one terminal result per ID but keep the arrival order of
      // retries too. A duplicate must neither split a write nor jump it.
      const events = new Map();
      const requests = [];
      const timer = setTimeout(flush, 8);
      timer.unref();
      function flush() {
        clearTimeout(timer);
        if (room.replays?.events !== events) return;
        room.replays = null;
        if (socket._room !== room || room.local !== socket || rooms.peek(room.id) !== room ||
            room.accountId !== accountId || room.deviceId !== deviceId || room.instance !== instance ||
            room.epoch !== epoch || room.generation !== generation ||
            rooms.cleanup?.holdsRoom(room.id) || !rooms.receipts.isCurrent(room, finalFrames)) return;
        try {
          // Verify earlier receipts while they are still in the saved
          // table. Adding this batch can evict the oldest of its 200 IDs.
          const prior = new Map();
          const fresh = [];
          for (const replay of requests) {
            if (rooms.hasFinal(room, replay.cid)) prior.set(replay, savedReceipt(socket, room, replay, { defer: false }));
            else if (events.get(replay.cid) === replay) fresh.push(replay);
          }
          if (fresh.length) rooms.rememberReplays(room, fresh);
          for (const replay of requests) {
            if (prior.has(replay)) {
              const ack = prior.get(replay);
              // On storage failure, queue this confirmation in the
              // same order as the new results awaiting the retry.
              if (ack && !rooms.receipts.stateFor(room)) send(socket, ack, config);
              else acknowledgeReceipt(socket, room, replay);
            } else if (events.get(replay.cid) === replay) {
              publishEvent(socket, room, replay, { terminal: true, replay: true });
            } else {
              acknowledgeReceipt(socket, room, replay);
            }
          }
        } catch (error) {
          log("receipt replay failed:", error.code || "internal");
        }
      }
      room.replays = { events, requests, flush };
    }
    const replay = { type, cid, at: Date.now() };
    const batch = room.replays;
    if (!known && !batch.events.has(cid)) batch.events.set(cid, replay);
    batch.requests.push(replay);
    if (batch.requests.length >= 64) batch.flush();
  }

  wss.on("connection", (socket, request) => {
    const catalog = manifestRecovery(socket, config);
    const batch = manifestBatch(manifestBudget, catalog);
    const greeting = require("./readiness").socketGreeting(request, "local", config);
    if (greeting) send(socket, greeting, config);
    const source = requestSource(request);
    attachCommon(socket, config, {
      onMessage(frame, frameBytes) {
        const state = socket._state;
        if (!state.authed) {
          if (frame.type === "pair") {
            handlePair(socket, frame, source);
            return;
          }
          if (frame.type === "pair_request") {
            handlePairRequest(socket, frame, source);
            return;
          }
          const fail = (code, error) => {
            send(socket, { type: "auth_result", ok: false, error: error || PROTOCOL.errors[code].message, code, ...(code === "server_error" ? { retryable: true } : {}) }, config);
            socket.close(4003, "unauthorized");
          };
          // Challenge-signature auth (crypto foundation phase 1, design section 3.3): auth with keyFp
          // returns a challenge; auth_response verifies and consumes the single-use nonce within authTimer.
          if (frame.type === "auth_response") {
            const pend = state.keyAuth;
            delete state.keyAuth;
            if (!pend) return fail("auth_failed", "No pending challenge to verify. Please restart auth.");
            if (Date.now() > pend.expiresAt) return fail("auth_failed", "Authentication challenge expired. Please reconnect and try again.");
            const row = deviceRowSafe(pend.accountId, pend.deviceId);
            if (revokedKeysOf(row)) return fail("device_revoked");
            const keys = activeKeysOf(row);
            if (!keys || keyFingerprint(keys.signPub) !== pend.keyFp) return fail("device_mismatch");
            if (!verifyEd25519(keys.signPub, authPayload(pend.deviceId, pend.nonce, pend.clientNonce), frame.sig)) {
              log("key auth signature verification failed:", pend.deviceId);
              return fail("auth_failed", "Invalid signature");
            }
            const protoError = helloVersionError(pend.hello);
            if (protoError) {
              log("local protocol version too low, rejecting handshake:", protoError.message, "source:", source);
              return fail(protoError.code, protoError.message);
            }
            state.authed = true;
            state.stream = true;
            Object.assign(state, parseHello(pend.hello));
            clearTimeout(state.authTimer);
            state.auth = "key";
            state.boundDeviceId = pend.deviceId;
            state.accountId = pend.accountId;
            const authResult = { type: "auth_result", ok: true, proto: PROTOCOL.proto, caps: RELAY_CAPS, boot: rooms.boot, auth: "key", deviceId: pend.deviceId };
            // §7: key-authed connections learn the account's currently agreed ackFp
            // (null while unknown or diverged) so the end can reconcile its own copy.
            authResult.ackFp = ackTrackerOf(relayContext).knownAckFp(pend.accountId);
            if (config.serverName) authResult.serverName = config.serverName;
            authResult.manifestBatch = batchPolicy(socket, config);
            send(socket, authResult, config);
            log("local authenticated key", pend.deviceId, helloText(state));
            return;
          }
          // Key challenge in flight (the auth frame was accepted, the
          // client still owes auth_response): business frames pipelined
          // behind the auth frame -- an optimistic client sends
          // room_register / state / usage in the same burst -- are dropped
          // silently. They are never processed, but they must not be
          // answered with an auth_result failure or kill the connection
          // either: a legitimate auth is in flight on this socket, and the
          // client reads that failure as a credential rejection. Logged
          // at most once per connection.
          if (state.keyAuth && frame.type !== "auth") {
            if (!state.preAuthDropLogged) {
              state.preAuthDropLogged = true;
              log("dropped business frame sent during pending key challenge:", frame.type, "conn=" + state.connId);
            }
            return;
          }
          if (frame.type !== "auth" || frame.role !== "local") return fail("auth_failed", "Incorrect token");
          if (typeof frame.keyFp === "string" && frame.keyFp) {
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId || !safeId(deviceId)) return fail("device_mismatch", "Key authentication requires a valid deviceId");
            if (deviceIssue(deviceId)?.code === "server_error") return fail("server_error", unavailable);
            const accountId = boundAccount(index, devices, deviceId, config.accountId);
            const row = deviceRowSafe(accountId, deviceId);
            if (revokedKeysOf(row)) return fail("device_revoked");
            const keys = activeKeysOf(row);
            if (!keys) return fail("device_mismatch", "This device has no registered public key and cannot sign in with a key (complete key pairing first)");
            if (keyFingerprint(keys.signPub) !== frame.keyFp) return fail("device_mismatch", "Presented key fingerprint does not match the roster");
            const clientNonce = b64buf(frame.clientNonce);
            if (!clientNonce || clientNonce.length < 16 || clientNonce.length > 64) return fail("auth_failed", "Invalid clientNonce (must be 16-64 bytes, base64-encoded)");
            const nonce = crypto.randomBytes(PROTOCOL.limits.authNonceBytes);
            state.keyAuth = { deviceId, accountId, keyFp: frame.keyFp, nonce, clientNonce, hello: frame, expiresAt: Date.now() + 10000 };
            send(socket, { type: "auth_challenge", nonce: nonce.toString("base64"), expiresAt: state.keyAuth.expiresAt }, config);
            return;
          }
          const deviceToken = typeof frame.deviceToken === "string" ? frame.deviceToken : "";
          if (deviceToken) {
            // Once a deviceToken is supplied, validate only as a device token (never fall back to shared localToken).
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (deviceIssue(deviceId)?.code === "server_error") return fail("server_error", unavailable);
            // Keyed devices cannot fall back to token auth (sections 3.3/3.4).
            if (deviceId && activeKeysOf(deviceRowSafe(boundAccount(index, devices, deviceId, config.accountId), deviceId))) {
              log("rejected token login: device uses key authentication", deviceId);
              return fail("auth_failed", "Key authentication is enabled on this device; device tokens are disabled");
            }
            let tokenCheck = { ok: false, code: "auth_failed" };
            try {
              if (deviceId) tokenCheck = checkDeviceToken(index, devices, config, deviceId, deviceToken);
            } catch (tokenReadError) {
              log("failed to read device token:", tokenReadError.code || "io");
              return fail("server_error", unavailable);
            }
            if (!tokenCheck.ok) {
              log("device token auth failed:", deviceId || "-", tokenCheck.code);
              return fail(tokenCheck.code, tokenCheck.code === "auth_failed" ? "Invalid device token" : "");
            }
            state.auth = "token";
            state.boundDeviceId = deviceId;
            state.accountId = tokenCheck.accountId;
          } else if (config.allowLegacyLocal !== false && config.localToken && safeEqual(frame.token, config.localToken)) {
            state.auth = "legacy";
          } else {
            return fail("auth_failed", config.allowLegacyLocal === false ? "Relay only accepts device tokens obtained through pairing. Please pair first." : "Incorrect token");
          }
          // low-12: check protocol version after auth; explicitly too-low versions must be rejected.
          const protoError = helloVersionError(frame);
          if (protoError) {
            log("local protocol version too low, rejecting handshake:", protoError.message, "source:", source);
            return fail(protoError.code, protoError.message);
          }
          state.authed = true;
          state.stream = true;
          Object.assign(state, parseHello(frame));
          clearTimeout(state.authTimer);
          const authResult = { type: "auth_result", ok: true, proto: PROTOCOL.proto, caps: RELAY_CAPS, boot: rooms.boot, auth: state.auth };
          if (config.serverName) authResult.serverName = config.serverName;
          if (state.boundDeviceId) authResult.deviceId = state.boundDeviceId;
          authResult.manifestBatch = batchPolicy(socket, config);
          send(socket, authResult, config);
          log("local authenticated", state.auth, state.boundDeviceId || "", helloText(state));
          return;
        }
        const replay = frame.type === "event" && frame.receiptReplay === true;
        if (replay && (frame.event?.type === "remote_message" ||
            !REMOTE_MESSAGE_EVENTS.has(frame.event?.type) || !cleanCid(frame.event?.cid))) return;
        if (!replay && socket._room?.local === socket) socket._room.replays?.flush();
        switch (frame.type) {
          case "device_register": {
            // Window sockets and room sockets are mutually exclusive.
            if (socket._room) {
              log("rejected device_register: socket already bound to a room");
              send(socket, errorFrame("bad_args", "This connection is already registered to a room"), config);
              return;
            }
            const device = frame.device && typeof frame.device === "object" ? frame.device : null;
            const id = device && typeof device.id === "string" ? device.id.trim() : "";
            const name = device && typeof device.name === "string" ? device.name.trim().slice(0, MAX_DEVICE_NAME) : "";
            const platform = normalizePlatform(device && device.platform);
            if (!id || !name || !platform) {
              send(socket, errorFrame("bad_args", "Incomplete device registration fields"), config);
              return;
            }
            if (state.boundDeviceId && id !== state.boundDeviceId) {
              mismatch(socket, "device_register", id);
              return;
            }
            if (rejectRegistration(socket, id)) return;
            if (!state.boundDeviceId && legacyPaired(boundAccount(index, devices, id, config.accountId), id)) {
              rejectLegacyPaired(socket, "device_register", id);
              return;
            }
            // Keep existing account ownership and never trust accountId from the frame.
            const resolvedAccount = boundAccount(index, devices, id, config.accountId);
            if (state.accountId && state.accountId !== resolvedAccount) {
              mismatch(socket, "device_register", id);
              return;
            }
            const accountId = state.accountId || resolvedAccount;
            const claimed = typeof frame.accountId === "string" ? frame.accountId.trim() : "";
            if (claimed && claimed !== accountId) log("device_register reported mismatched accountId (ignored):", id, "claimed=" + claimed, "bound=" + accountId);
            let dev = devices.get(id);
            if (!dev) {
              dev = blankDevice(accountId, id);
              devices.set(id, dev);
            }
            if (dev.conn && dev.conn !== socket) {
              const old = dev.conn;
              dropPreviewHost(old, rooms, config);
              try { send(old, { type: "device_replaced" }, config); } catch {}
              try { old.close(4009, "device replaced"); } catch {}
            }
            if (socket._deviceId && socket._deviceId !== id) {
              const prev = devices.get(socket._deviceId);
              if (prev && prev.conn === socket) {
                batch.discard();
                catalog.cancel();
                dropPreviewHost(socket, rooms, config);
                prev.conn = null;
                prev.online = false;
              }
              // Rebinding device: cancel old device's activeRoomId and trigger restartResend (not cancelResend)
              // so viewers waiting for the first snapshot stay attached and recover from the extension socket.
              if (prev && prev.activeRoomId) {
                restartResend(config, store, rooms.peek(prev.activeRoomId));
                prev.activeRoomId = null;
              }
            }
            // Replaced window socket: restart only its resend request without dropping waiting viewers
            if (dev.activeRoomId && dev.conn && dev.conn !== socket) {
              restartResend(config, store, rooms.peek(dev.activeRoomId));
            }
            dev.accountId = accountId;
            dev.name = name;
            dev.platform = platform;
            dev.projects = cleanProjects(device.projects);
            // P9 B/C: attach features, trash availability on PATH, and allowed browse roots (capped by browseRootsMax).
            dev.features = DEVICE_FEATURES.filter((feature) => hasCap(socket, feature));
            dev.trash = device.trash === true;
            dev.browseRoots = cleanProjects(device.browse && device.browse.roots)
              .slice(0, (PROTOCOL.limits && PROTOCOL.limits.browseRootsMax) || 8);
            dev.windowExpiresAt = device.windowExpiresAt != null && device.windowExpiresAt !== "" && Number.isFinite(Number(device.windowExpiresAt)) && Number(device.windowExpiresAt) > 0 ? Number(device.windowExpiresAt) : null;
            dev.conn = socket;
            dev.online = true;
            dev.lastAttachAt = Date.now();
            if (!dev.activeRoomId || !(rooms.peek(dev.activeRoomId) && rooms.peek(dev.activeRoomId).online && rooms.peek(dev.activeRoomId).deviceId === id)) {
              dev.activeRoomId = null;
              for (const candidate of rooms.map.values()) {
                if (candidate.online && candidate.deviceId === id) dev.activeRoomId = candidate.id;
              }
            }
            socket._deviceId = id;
            try {
              index.touchAccount(accountId, dev.lastAttachAt);
              index.upsertDevice(accountId, {
                id,
                name,
                platform,
                projects: dev.projects,
                lastAttachAt: dev.lastAttachAt,
                // Backfill irreversible pairedAt for token-authed devices missing it on legacy rows.
                pairedAt: state.boundDeviceId ? dev.lastAttachAt : undefined,
                updatedAt: dev.lastAttachAt,
              });
            } catch (rosterWriteError) {
              log("failed to write device roster:", rosterWriteError.message);
            }
            if ([...rooms.viewers].some(v => v._state?.accountId === accountId && !hasCap(v, "session.preview"))) warmLegacy(dev, config);
            log("device registered:", accountId, id, name);
            rooms.broadcastRoomList();
            break;
          }
          case "session_manifest": {
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId) {
              log("dropped session_manifest: missing deviceId");
              return;
            }
            if (state.boundDeviceId && deviceId !== state.boundDeviceId) {
              mismatch(socket, "session_manifest", deviceId);
              return;
            }
            if (!state.boundDeviceId && legacyPaired(boundAccount(index, devices, deviceId, config.accountId), deviceId)) {
              rejectLegacyPaired(socket, "session_manifest", deviceId);
              return;
            }
            const dev = devices.get(deviceId);
            // Account is bound server-side (window -> dev.accountId, room -> index lookup, else config.accountId).
            const resolvedAccount = boundAccount(index, devices, deviceId, config.accountId);
            if (state.accountId && state.accountId !== resolvedAccount) {
              mismatch(socket, "session_manifest", deviceId);
              return;
            }
            const accountId = state.accountId || resolvedAccount;
            const fromWindow = socket._deviceId === deviceId && dev && dev.conn === socket;
            let fromRoom = false;
            if (!fromWindow) {
              for (const candidate of rooms.map.values()) {
                if (candidate.online && candidate.deviceId === deviceId && candidate.local === socket) { fromRoom = true; break; }
              }
            }
            if (!fromWindow && !fromRoom) {
              log("dropped session_manifest: connection does not belong to device", deviceId);
              return;
            }
            try {
              const batchId = frame.batch?.id;
              frame = batch.accept(frame, frameBytes, fromWindow && batchPolicy(socket, config),
                () => index.sessionRevision(accountId, deviceId));
              if (!frame) return;
              // P9 B: full manifests from attach include scope:"device" + root so relay reconciles missing rows under root.
              const deviceScope = fromWindow && frame.scope === "device" && typeof frame.root === "string" && frame.root
                ? { root: frame.root, platform: dev ? dev.platform : "",
                    coverage: hasCap(socket, "session.batch") ? frame.coverage ?? "listed" : undefined }
                : null;
              // Normalize cwd to device platform form (older extensions emit forward slashes on Windows).
              const platform = dev ? dev.platform : "";
              const observedProjects = new Map();
              if (fromWindow && hasCap(socket, "session.batch") && !frame.truncated && Array.isArray(frame.sessions) &&
                  (deviceScope && frame.full || frame.discovered === true && frame.sessions.length === 1)) {
                const projects = new Set(dev.projects.map(cwd => normPath(cwd, platform)));
                for (const item of frame.sessions) {
                  if (item?.projectFile !== true || !safeId(item.id) || typeof item.cwd !== "string" ||
                      typeof item.path !== "string" || !item.path.endsWith(".jsonl")) continue;
                  if (projects.has(normPath(item.cwd, platform)) && underRoots([item.cwd], item.path, platform)) {
                    observedProjects.set(item.id, item.path);
                  }
                }
              }
              let confirmed;
              const result = index.applyManifest(accountId, deviceId, {
                canRemove: id => canRemove(rooms, accountId, deviceId, id),
                beforeRemove: ids => {
                  if (rooms.cleanup && !rooms.cleanup.begin(accountId, deviceId, ids)) return false;
                  confirmed = ids;
                  return true;
                },
                allowRestore: (row, restored) => {
                  if (rooms.cleanup?.has(accountId, deviceId, row.id)) return false;
                  if (restored || observedProjects.get(row.id) === row.path) return true;
                  if (fromWindow && frame.discovered === true && frame.truncated !== true &&
                      frame.sessions.length === 1 && typeof frame.root === "string" && frame.root &&
                      typeof row.path === "string" && row.path) {
                    return underRoots([frame.root], row.path, platform);
                  }
                  const active = rooms.peek(row.id);
                  return !!(active?.online && active.local === socket && active.deviceId === deviceId);
                },
                full: frame.full === true,
                updatedAt: frame.updatedAt,
                sessions: Array.isArray(frame.sessions)
                  ? frame.sessions.map((row) => (row && typeof row.cwd === "string" ? { ...row, cwd: canonicalCwd(row.cwd, platform) } : row))
                  : frame.sessions,
                removed: frame.removed,
                truncated: frame.truncated === true,
              }, Date.now(), deviceScope);
              if (result?.ok) {
                catalog.published(frame);
                if (batchId) send(socket, { type: "session_manifest_applied", deviceId, batchId }, config);
              } else if (batchId || result?.reason === "write_failed" || result?.reason === "cleanup_unavailable" ||
                  (result?.stale && (frame.resyncId || (frame.full && frame.truncated && hasCap(socket, "session.batch"))))) {
                catalog.failed(deviceId);
              }
              if (result && result.stale) log("manifest_stale", deviceId, frame.updatedAt);
              else if (result && !result.ok) log("dropped session_manifest:", result.reason || "", deviceId);
              // Stop the timers and clear stale replays even if the append
              // failed after recording the device's confirmation.
              const gone = confirmed || result?.tombstoned;
              if (gone?.length) purgeSessions({ accountId, deviceId, ids: gone, rooms, store, devices, index, config });
              if (result?.ok && fromWindow && (result.written || frame.full)) refreshPreviews(dev, rooms, frame.sessions, config);
              if (result?.libraryChanged && dev) dev.libraryRev = (dev.libraryRev || 0) + 1;
              if (result?.restored?.length) {
                for (const roomId of result.restored) {
                  const room = rooms.peek(roomId);
                  if (room?.accountId === accountId && room.deviceId === deviceId && rooms.receipts.attach(room)) rooms.invalidate(roomId);
                }
                const viewers = [...rooms.viewers].filter(peer => peer._state?.accountId === accountId && hasCap(peer, "session.cleanup"));
                for (let i = 0; i < result.restored.length; i += 200) {
                  broadcast(viewers, { type: "session_restored", deviceId, ids: result.restored.slice(i, i + 200) }, config);
                }
              }
              if (result?.ok || confirmed) rooms.broadcastRoomList();
            } catch (archiveWriteError) {
              batch.discard();
              catalog.failed(deviceId);
              log("session_manifest write failed (forwarding unaffected):", archiveWriteError.message);
            }
            break;
          }
          case "usage_snapshot": {
            // P10: extension aggregate usage snapshot -> validate, cache, and forward to waiting viewers
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId) { log("dropped usage_snapshot: missing deviceId"); return; }
            if ((socket._deviceId && deviceId !== socket._deviceId) || (state.boundDeviceId && deviceId !== state.boundDeviceId)) {
              mismatch(socket, "usage_snapshot", deviceId);
              return;
            }
            const dev = devices.get(deviceId);
            const accountId = state.accountId || (dev && dev.accountId) || normalizeAccount(config.accountId);
            try { relayContext.usage && relayContext.usage.onSnapshot(deviceId, accountId, frame, socket); } catch (usageError) { log("usage_snapshot handling failed:", usageError && usageError.message); }
            break;
          }
          case "session_preview_result": {
            const { deviceId, sessionId, previewId } = frame;
            const device = devices.get(deviceId);
            if (!hasCap(socket, "session.preview-status") || device?.conn !== socket || socket._deviceId !== deviceId ||
                frame.ok !== false || typeof sessionId !== "string" || typeof previewId !== "string" ||
                !acceptPreview(socket, sessionId, frame)) return;
            const code = ["not_found", "payload_too_large"].includes(frame.code) ? frame.code : "server_error";
            updateWatchers(rooms, device.accountId, deviceId, sessionId, code, config);
            break;
          }
          case "session_archive": {
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId) return;
            if (state.boundDeviceId && deviceId !== state.boundDeviceId) {
              mismatch(socket, "session_archive", deviceId);
              return;
            }
            const dev = devices.get(deviceId);
            const fromWindow = socket._deviceId === deviceId && dev && dev.conn === socket;
            let fromRoom = false;
            if (!fromWindow) {
              for (const candidate of rooms.map.values()) {
                if (candidate.online && candidate.deviceId === deviceId && candidate.local === socket) { fromRoom = true; break; }
              }
            }
            if (!fromWindow && !fromRoom) return;
            const archiveAccountId = state.accountId || (dev && dev.accountId) || boundAccount(index, devices, deviceId, config.accountId);
            const sessionId = typeof frame.session?.id === "string" ? frame.session.id.trim() : "";
            if (!sessionId || rooms.cleanup?.unavailable || rooms.cleanup?.has(archiveAccountId, deviceId, sessionId)) return;
            try { if (index.getSession(archiveAccountId, deviceId, sessionId)?.deleted) return; }
            catch { return; }
            if (!acceptPreview(socket, sessionId, frame)) return;
            const body = storeSessionArchive(dev, frame.session);
            if (body) broadcastSessionArchive(rooms, deviceId, body, config, archiveAccountId);
            else updateWatchers(rooms, archiveAccountId, deviceId, sessionId, "payload_too_large", config);
            break;
          }
          case "room_register": {
            if (socket._deviceId) {
              log("rejected room_register: connection is already a device window");
              send(socket, errorFrame("bad_args", "This connection is already registered as a device window"), config);
              return;
            }
            const rid = String((frame.room && frame.room.id) || "");
            if (!safeId(rid)) {
              send(socket, errorFrame("bad_args", "Invalid room id"), config);
              return;
            }
            if (rooms.cleanup?.holdsRoom(rid)) {
              send(socket, errorFrame("cleanup_pending", undefined, { room: rid }), config);
              return;
            }
            const claimedDevice = frame.room && typeof frame.room.deviceId === "string" ? frame.room.deviceId.trim() : "";
            if (state.boundDeviceId && claimedDevice !== state.boundDeviceId) {
              mismatch(socket, "room_register", claimedDevice);
              return;
            }
            if (rejectRegistration(socket, claimedDevice)) return;
            const existing = rooms.peek(rid);
            // H-5: prevent a bound device/account from hijacking another device's or account's room.
            if (state.boundDeviceId && existing && existing.deviceId && existing.deviceId !== state.boundDeviceId) {
              mismatch(socket, "room_register", claimedDevice);
              return;
            }
            if (existing && existing.accountId && state.accountId && existing.accountId !== state.accountId) {
              mismatch(socket, "room_register", claimedDevice);
              return;
            }
            const resolvedRoomAccount = boundAccount(index, devices, claimedDevice, config.accountId);
            if (state.accountId && state.accountId !== resolvedRoomAccount) {
              mismatch(socket, "room_register", claimedDevice);
              return;
            }
            if (!state.boundDeviceId) {
              // Check ownership via peek (avoid creating an offline room for a rejected register).
              const owner = (existing && existing.deviceId) || claimedDevice;
              if (legacyPaired(boundAccount(index, devices, owner, config.accountId), owner)) {
                rejectLegacyPaired(socket, "room_register", owner);
                return;
              }
            }
            // D-4: registration must not renew the idle clock (see
            // Rooms.get); the offline paths stamp it when the session ends.
            const room = rooms.get(rid, { activity: false });
            // An unexpected disconnect followed by a new Pi process can
            // represent the very same session. Capture its old owner before
            // registration updates the room in place.
            const previousOwner = !room.online && !room.local
              ? { deviceId: room.deviceId, accountId: room.accountId }
              : null;
            if (room.local && room.local !== socket) {
              room.replays?.flush();
              try {
                room.local.close(4009, "replaced by new local connection");
              } catch {}
            }
            // Same socket switching to another room: take the old room offline so it doesn't linger online
            if (socket._room && socket._room !== room) {
              const old = socket._room;
              // H-5: only mark old room offline if this socket still owns it; run
              // full offline cleanup matching the close handler.
              if (old.local === socket) {
                old.local = null;
                old.online = false;
                if (!old.viewers.size) store.releaseCache?.(old.id);
                // D-4: the idle window runs from when the session ended.
                rooms.touch(old);
                clearActive(old);
                restartResend(config, store, old);
                broadcastClearedSessionState(old);
                broadcastRoomWaiting(rooms, old, config);
                broadcast(old.viewers, { type: "room_offline", room: old.id }, config);
                log("local re-registered room; old room offline:", old.id);
              }
            }
            // A host replacement can occur without an offline roster.
            // A fresh, public tag invalidates browser-side acknowledgments.
            if (room.local !== socket || !room.hostRevision) room.hostRevision = crypto.randomBytes(8).toString("hex");
            room.local = socket;
            room.lastLocal = socket;
            room.online = true;
            // A replacement process must never inherit its predecessor's
            // launch association, even if it reuses the same room ID.
            const launchId = frame.room?.launchId;
            const hostInstance = frame.room?.instance;
            room.hostInstance = typeof hostInstance === "string" && /^[a-f0-9]{12}$/.test(hostInstance) ? hostInstance : null;
            room.launchId = typeof launchId === "string" && /^[a-f0-9]{32}$/.test(launchId) ? launchId : null;
            room.label = (frame.room && frame.room.label) || room.label;
            // Older extensions omit sessionName; store null so the roster falls back to the index name
            room.sessionName = liveSessionName(frame.room && frame.room.sessionName);
            // Canonicalize cwd per platform so roster and same-directory checks see one spelling
            room.cwd = canonicalCwd((frame.room && frame.room.cwd) || room.cwd, (frame.room && frame.room.platform) || room.platform);
            room.deviceId = (frame.room && typeof frame.room.deviceId === "string" && frame.room.deviceId.trim()) ? frame.room.deviceId.trim() : null;
            // Bind room account server-side via device lookup; ignore room.accountId
            room.accountId = state.accountId || boundAccount(index, devices, room.deviceId, config.accountId);
            if (rooms.receipts?.attach(room)) rooms.invalidate(room.id);
            if (frame.room && frame.room.deviceName) room.deviceName = String(frame.room.deviceName).slice(0, MAX_DEVICE_NAME);
            if (frame.room && frame.room.platform) room.platform = normalizePlatform(String(frame.room.platform)) || room.platform;
            // Extension-reported pi version (null for older extensions): accept only short printable ASCII
            const piVersion = frame.room && typeof frame.room.piVersion === "string" ? frame.room.piVersion.trim() : "";
            room.piVersion = piVersion && piVersion.length <= 64 && /^[\x21-\x7e]+$/.test(piVersion) ? piVersion : null;
            room.lastRegisterAt = Date.now();
            noteActive(room);
            // Branch generation epoch (bumped on navigate_tree / /tree): changing epoch within the same instance
            // resets storage; changing instance (pi restart/reload) preserves storage and lets extension sync by hash.
            // Older extensions without instance keep the legacy "epoch change resets" behavior.
            const epoch = Number(frame.room && frame.room.epoch) || 0;
            const instance = frame.room && typeof frame.room.instance === "string" ? frame.room.instance : null;
            const generation = Number(frame.room && frame.room.generation) || 0;
            if (generation) room.generation = generation;
            const sameInstance = instance ? room.instance === instance : true;
            if (instance && room.instance && room.instance !== instance) {
              log("extension instance replaced:", room.id, room.instance, "->", instance);
              // A-2: broadcast null if clearing an unread summary so connected trackers drop the old state
              const keepSchedules = previousOwner && previousOwner.deviceId === room.deviceId &&
                previousOwner.accountId === room.accountId;
              if (clearSessionState(room, { keepSchedules: !!keepSchedules })) broadcastRoomAttention(rooms, room, config);
            }
            const epochChanged = epoch && room.epoch && epoch !== room.epoch && sameInstance;
            const regEncDecl = frame.room && frame.room.enc
              ? (typeof frame.room.enc === "object" ? frame.room.enc : frame.room)
              : null;
            // A first registration with a key can discover existing plaintext.
            // Neither registration nor older clients' migration epoch bump may
            // change that generation before store.migrateRoom accepts it.
            const prior = regEncDecl && store.info(room.id);
            const needsMigration = prior && hasPlainHistory(prior);
            const regEncExisting = prior && prior.enc ? store.encInfo(room.id) : null;
            if (epochChanged && !needsMigration) {
              try { store.reset(room.id); } catch (storeResetError) { log("store reset error:", storeResetError.message); }
              rooms.invalidate(room.id);
              if (clearSessionState(room)) broadcastRoomAttention(rooms, room, config);
              log("session generation changed, resetting store:", room.id, room.epoch, "->", epoch);
            }
            if (epoch) room.epoch = epoch;
            if (instance) room.instance = instance;
            const wasRegistered = socket._room === room;
            socket._room = room;
            socket._legacyMigration = null;
            if (regEncDecl && store && typeof store.setEncMeta === "function") {
              if (!hasCap(socket, "crypto.content")) {
                log("rejected enc declaration (missing crypto.content cap):", room.id);
                send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
              } else if (encDeclChangesAckFp(regEncExisting, regEncDecl)) {
                // Phase 4 gate B: an ackFp transition may not ride a plain
                // re-registration. Refuse the declaration (the stored meta
                // stays authoritative and is what room_registered reports
                // back), but let the registration itself proceed.
                log("rejected enc declaration (ackFp transition guard gate B):", room.id, regEncExisting.ackFp, "->", regEncDecl.ackFp);
                send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
              } else if (needsMigration) {
                // Pre-fix extensions put the metadata only on the second
                // registration and expect an empty anchor. Ask for their
                // pending migration explicitly without faking that anchor.
                if (wasRegistered && epochChanged) {
                  socket._legacyMigration = { room, ackFp: regEncDecl.ackFp, rckWrap: regEncDecl.rckWrap };
                }
              } else if (store.setEncMeta(room.id, regEncDecl)) {
                evictIncapableViewers(room);
              }
            }
            log("room registered:", room.id, room.label || "", "epoch", room.epoch);
            if (socket._legacyMigration) send(socket, { type: "snapshot_request", room: room.id, reason: "migration" }, config);
            else registered(socket, room);
            // O2 gate/switch replay on bridge (re)connect (bridge memory resets to defaults).
            pushDialogGate(room, config, true);
            // Rooms that registered after the viewer's last explicit set
            // adopt their own account's value, so their bridges do not
            // silently stay at the default (see viewer.js fan-out) or leak across accounts.
            const roomSwitches = room.accountId ? rooms.accountSwitchesFor(room.accountId) : null;
            if (roomSwitches && typeof room.dialogRemoteAnswer !== "boolean" && typeof roomSwitches.dialogRemoteAnswer === "boolean") {
              room.dialogRemoteAnswer = roomSwitches.dialogRemoteAnswer;
            }
            if (typeof room.dialogRemoteAnswer === "boolean") {
              send(socket, { type: "dialog_answer_switch", room: room.id, enabled: room.dialogRemoteAnswer }, config);
            }
            // G1/G2 switch replay (same rule as dialog_answer_switch).
            if (roomSwitches && typeof room.askUserEnabled !== "boolean" && typeof roomSwitches.askUserEnabled === "boolean") {
              room.askUserEnabled = roomSwitches.askUserEnabled;
            }
            if (typeof room.askUserEnabled === "boolean") {
              send(socket, { type: "ask_user_switch", room: room.id, enabled: room.askUserEnabled }, config);
            }
            if (roomSwitches && !room.approvalGateSwitch && roomSwitches.approvalGateSwitch) {
              room.approvalGateSwitch = roomSwitches.approvalGateSwitch;
            }
            if (room.approvalGateSwitch) {
              send(socket, { type: "approval_gate_switch", room: room.id, ...room.approvalGateSwitch }, config);
            }
            // D-4: this live registration supersedes the empty shells
            // earlier attach runs left for the same device + workspace.
            try { rooms.supersedeStaleShells(room); } catch (shellSweepError) { log("stale shell sweep error:", shellSweepError.message); }
            rooms.broadcastRoomList();
            break;
          }
          case "event": {
            const room = ownRoom(socket, frame);
            if (!room || !frame.event || typeof frame.event !== "object") return;
            const type = String(frame.event.type || "");
            // Phase 3 gates (design sections 5/7):
            // - An enc room only accepts traffic from crypto.content connections;
            //   anything else is rejected per write with a crypto_required
            //   receipt and the room data is left untouched.
            // - A crypto-capable connection must not plant plaintext records
            //   into an enc room (message_end / remote_message envelope forms
            //   are mandatory there).
            // - Encrypted traffic skips image rewriting: there is no image
            //   inside a ct, and rewriting would break the h anchor.
            // - Plaintext rooms honor cryptoPlaintextRooms: readonly/deny
            //   reject record-bearing writes.
            const roomEncMeta = store ? store.encInfo(room.id) : null;
            if (roomEncMeta) {
              if (!hasCap(socket, "crypto.content")) {
                log("rejected write to enc room (missing crypto.content cap):", room.id, type);
                send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
                return;
              }
              if (type === "message_end" && !(frame.event.message && frame.event.message.enc === 1)) {
                log("rejected plaintext message_end in enc room:", room.id);
                send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
                return;
              }
              if (type === "remote_message" && !(typeof frame.event.h === "string" && typeof frame.event.ct === "string")) {
                log("rejected plaintext remote_message in enc room:", room.id);
                send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
                return;
              }
            } else {
              if ((type === "message_end" || type === "remote_message" || type === "tool_execution_end") &&
                  ((config && config.cryptoPlaintextRooms) || "allow") !== "allow") {
                log("rejected plaintext room write (cryptoPlaintextRooms =", (config && config.cryptoPlaintextRooms) || "allow", "):", room.id, type);
                send(socket, { type: "error", code: "unsupported", retryable: false, room: room.id, message: "plaintext room writes are disabled by the cryptoPlaintextRooms policy" }, config);
                return;
              }
              shrinkImagesDeep(frame.event);
            }
            if (type === "remote_message_failed") frame.event.code = failureCode(frame.event.code);
            if (REMOTE_MESSAGE_EVENTS.has(type) && "cid" in frame.event) {
              const cid = cleanCid(frame.event.cid);
              if (cid) frame.event.cid = cid;
              else delete frame.event.cid;
            }
            if (type === "remote_message_canceled") {
              if (!frame.event.cid) return;
              frame.event = { type, cid: frame.event.cid, at: Date.now() };
            }
            // Retried finals contain metadata only. A lost acknowledgement must
            // never cause an extra failure alert, delivery event or TTL extension.
            const terminal = type !== "remote_message" && REMOTE_MESSAGE_EVENTS.has(type) && !!frame.event.cid;
            if (replay) {
              queueReplay(socket, room, frame.event);
              break;
            }
            if (type === "queue_update") {
              try { rememberQueue(room, frame.event); } catch (queueCacheError) { log("queue cache error:", queueCacheError.message); }
            }
            if (type === "remote_queue_state") {
              try {
                rememberRemoteQueue(room, frame.event, !!roomEncMeta || frame.event.enc === 1);
                // Broadcast the sanitized cached snapshot so caps apply to live viewers as well
                if (room.remoteQueue) frame.event = { type: "remote_queue_state", rev: room.remoteQueue.rev, items: room.remoteQueue.items };
              } catch (remoteQueueCacheError) { log("remote queue cache error:", remoteQueueCacheError.message); }
            }
            if (type === "task_list_state") {
              const snapshot = rememberTaskList(room, frame.event, config, !!roomEncMeta);
              if (!snapshot) return;
              frame.event = snapshot;
            }
            if (type === "agent_state") {
              try { rememberAgentState(room, frame.event); } catch (agentStateCacheError) { log("agent state cache error:", agentStateCacheError.message); }
            }
            if (type === "message_start") {
              try { rememberAssistantStart(room, frame.event); } catch (assistantCacheError) { log("assistant draft cache error:", assistantCacheError.message); }
            } else if (type === "message_update") {
              try { rememberAssistantDelta(room, frame.event, config); } catch (assistantCacheError) { log("assistant draft cache error:", assistantCacheError.message); }
            }
            if (type === "tool_execution_start") {
              try { rememberToolFrame(room, frame.event, true); } catch (toolCacheError) { log("running tool cache error:", toolCacheError.message); }
            } else if (type === "tool_execution_update") {
              try { rememberToolFrame(room, frame.event, false); } catch (toolCacheError) { log("running tool cache error:", toolCacheError.message); }
            } else if (type === "tool_execution_end") {
              forgetRunningTool(room, frame.event.toolCallId);
            } else if (type === "message_end") {
              const message = frame.event.message;
              if (message && typeof message === "object" && message.role === "toolResult") forgetRunningTool(room, message.toolCallId);
              if (message && typeof message === "object" && message.role === "assistant") clearAssistantDraft(room);
            } else if (type === "agent_settled") {
              clearRunningTools(room);
              clearAutoRetry(room);
              clearAssistantDraft(room);
            }
            if (type === "compaction_start") {
              try { rememberCompaction(room, frame.event); } catch (compactionCacheError) { log("compaction cache error:", compactionCacheError.message); }
            } else if (type === "compaction_end") {
              room.compaction = null;
            }
            if (type === "auto_retry_start") {
              try { rememberAutoRetry(room, frame.event); } catch (autoRetryCacheError) { log("auto-retry cache error:", autoRetryCacheError.message); }
            } else if (type === "auto_retry_end") {
              clearAutoRetry(room);
            }
            if (type === "ui_prompt_start") {
              // (b+) presence rule on the live frame: titleEnc in any shape
              // strips the plaintext title before this frame is broadcast.
              try { cleanUiPromptFrameTitle(frame.event); } catch (promptCleanError) { log("ui_prompt sealed sanitize error:", promptCleanError.message); }
              try { rememberUiPrompt(room, frame.event); } catch (promptCacheError) { log("ui_prompt cache error:", promptCacheError.message); }
              // P9 A: waitingPrompt changed; broadcast full waiting summary
              broadcastRoomWaiting(rooms, room, config);
            } else if (type === "ui_prompt_end") {
              // ui_prompt_end frames carry the title too (same projection);
              // the same presence rule applies before broadcast.
              try { cleanUiPromptFrameTitle(frame.event); } catch (promptCleanError) { log("ui_prompt sealed sanitize error:", promptCleanError.message); }
              clearUiPrompt(room);
              // Fallback slot close: if tap died and dialog_close never arrives, drop the oldest slot on pi's end signal
              if (room.dialogs) {
                const ids = Object.keys(room.dialogs);
                if (ids.length) delete room.dialogs[ids[0]];
              }
              broadcastRoomWaiting(rooms, room, config);
            }
            if (type === "dialog_open") {
              try { rememberDialogOpen(room, frame.event); } catch (dialogCacheError) { log("dialog observation cache error:", dialogCacheError.message); }
              // P9 A: waiting slot list changed
              broadcastRoomWaiting(rooms, room, config);
            } else if (type === "dialog_close") {
              try { cleanDialogCloseNote(frame.event); } catch (dialogCleanError) { log("dialog close note sanitize error:", dialogCleanError.message); }
              try { forgetDialog(room, frame.event.dialogId); } catch (dialogForgetError) { log("dialog observation close error:", dialogForgetError.message); }
              broadcastRoomWaiting(rooms, room, config);
            }
            if (type === "ext_notify") {
              // (b+) presence rule on the pass-through path: messageEnc in
              // any shape strips the plaintext message before broadcast.
              try { cleanExtNotifySealed(frame.event); } catch (notifyCleanError) { log("ext_notify sealed sanitize error:", notifyCleanError.message); }
            }
            if (type === "ext_status") {
              try { rememberExtStatus(room, frame.event); } catch (statusCacheError) { log("ext_status cache error:", statusCacheError.message); }
            }
            publishEvent(socket, room, frame.event, { terminal });
            break;
          }
          case "snapshot": {
            const room = ownRoom(socket, frame);
            if (!room) return;
            const messages = Array.isArray(frame.messages) ? frame.messages : [];
            // Phase 3 snapshot gates (design sections 5/7), same discipline as
            // the event gate: enc rooms only take snapshot writes from
            // crypto.content connections; declaring enc also requires the cap;
            // plaintext-policy modes reject plaintext snapshot writes.
            const snapEncMeta = store ? store.encInfo(room.id) : null;
            // Enc declaration spellings (same as room_register): flat fields on
            // the frame ({enc:1, ackFp, rckWrap}) or a nested enc object.
            const snapEncDecl = frame.enc ? (typeof frame.enc === "object" ? frame.enc : frame) : null;
            const declaresEnc = !!snapEncDecl;
            if ((snapEncMeta || declaresEnc) && !hasCap(socket, "crypto.content")) {
              log("rejected snapshot write for enc room (missing crypto.content cap):", room.id);
              send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
              return;
            }
            if (!snapEncMeta && !declaresEnc && ((config && config.cryptoPlaintextRooms) || "allow") !== "allow") {
              log("rejected plaintext snapshot write (cryptoPlaintextRooms =", (config && config.cryptoPlaintextRooms) || "allow", "):", room.id);
              send(socket, { type: "error", code: "unsupported", retryable: false, room: room.id, message: "plaintext room writes are disabled by the cryptoPlaintextRooms policy" }, config);
              return;
            }
            // Phase 4 gate B: the same ackFp-transition guard as
            // room_register. A snapshot whose declaration would move the
            // room's stored ackFp is refused wholesale (crypto_required),
            // like this path's other crypto refusals — its records were
            // sealed under the declaring end's divergent key state and
            // must not land in the room. Migration frames are exempt:
            // their meta is applied by store.migrateRoom after
            // verification, one of the two legitimate transition channels.
            if (declaresEnc && !frame.migration && encDeclChangesAckFp(snapEncMeta, snapEncDecl)) {
              log("rejected enc snapshot declaration (ackFp transition guard gate B):", room.id, snapEncMeta.ackFp, "->", snapEncDecl.ackFp);
              send(socket, { type: "error", code: "crypto_required", retryable: false, room: room.id }, config);
              return;
            }
            // Migration frames skip the standalone declaration on purpose: the
            // declaration is part of the migration and may only take effect
            // AFTER the trailer verifies (design section 5 — verification
            // precedes any state change; migrateRoom applies the meta itself
            // once verification passes). Applying it here would flip a
            // still-plaintext room to enc on a refused migration.
            if (declaresEnc && !frame.migration && store && typeof store.setEncMeta === "function") {
              // A delayed seed or a retry without a trailer must not commit
              // the declaration either. Re-offer the authoritative anchor.
              if (!snapEncMeta && hasPlainHistory(store.info(room.id))) {
                registered(socket, room);
                return;
              }
              if (store.setEncMeta(room.id, snapEncDecl)) evictIncapableViewers(room);
            }
            if (frame.migration && store && typeof store.migrateRoom === "function") {
              // Encrypted-generation migration (design section 5): the store
              // verifies the trailer before touching the plaintext generation;
              // a second live writer blocks the deletion step entirely.
              const hasLiveWriter = !!(room.busy || (room.local && room.local !== socket));
              const legacy = socket._legacyMigration?.room === room && !snapEncMeta;
              const declaration = legacy && frame.enc === 1 && frame.ackFp == null && frame.rckWrap == null
                ? socket._legacyMigration : snapEncDecl;
              const migration = store.migrateRoom(room.id, messages, frame.migration, declaration, { hasLiveWriter });
              if (migration.ok) {
                socket._legacyMigration = null;
                log("room migration to encrypted generation completed:", room.id, migration.msgCount, "messages");
                evictIncapableViewers(room);
                cancelResend(room);
                publishSnapshot(room, { reset: true });
                rooms.broadcastRoomList();
              } else {
                log("room migration verification failed (both generations retained):", room.id, migration.reason);
              }
              send(socket, { type: "migration_result", room: room.id, ok: migration.ok, ...(migration.ok ? { msgCount: migration.msgCount, lastHash: migration.lastHash } : { reason: migration.reason }) }, config);
              if (legacy && migration.ok) registered(socket, room);
              return;
            }
            // Encrypted payloads skip image rewriting (nothing readable inside a
            // ct; rewriting would break the h anchors).
            if (!snapEncMeta && !declaresEnc) shrinkImagesDeep(messages);
            // An empty full snapshot is authoritative (session genuinely has no messages yet);
            // append mode with empty messages remains a no-op.
            if (frame.mode !== "append" && !messages.length) {
              const info = store.info(room.id);
              if (!info.msgCount) {
                cancelResend(room);
                const emptyEncMeta = store.encInfo(room.id);
                const emptyEncFields = emptyEncMeta ? { enc: 1, keyInfo: { ackFp: emptyEncMeta.ackFp || null, rckWrap: emptyEncMeta.rckWrap || null } } : {};
                // E1: even an authoritative empty snapshot carries finals.
                broadcast(snapViewers(room), snapshotFrame(room, snapshotBodyWithFinalFrames(snapshotBodyFrom({ rev: info.rev, seq: info.seq, truncated: false, items: [], ...emptyEncFields }), room)), config);
                log("empty snapshot: host confirmed session has no messages yet", room.id);
                return;
              }
            }
            let storeResult;
            try {
              if (frame.mode === "append") {
                storeResult = store.appendMessages(room.id, frame.base, messages);
                if (!storeResult.ok) {
                  log("append snapshot anchor mismatch; requesting full snapshot:", room.id, storeResult.reason);
                  send(socket, { type: "snapshot_request", room: room.id, reason: storeResult.reason }, config);
                  return;
                }
              } else {
                storeResult = store.seedOrMerge(room.id, messages, { truncated: frame.truncated === true, keepLive: true });
              }
            } catch (storeError) {
              log("store seed error:", storeError.message);
              return;
            }
            if (storeResult.seeded || storeResult.merged || storeResult.reset) {
              log(`store ${storeResult.reset ? "reset+seed" : storeResult.seeded ? "seed" : frame.mode === "append" ? "append" : "merge"} room ${room.id}: ${storeResult.seeded || storeResult.merged} messages`);
              cancelResend(room);
            }
            publishSnapshot(room, storeResult);
            break;
          }
          case "sync": {
            // Lightweight sync probe: reply with stored anchor without modifying registration or broadcasting room_list
            const room = ownRoom(socket, frame);
            if (!room) return;
            registered(socket, room);
            break;
          }
          case "state": {
            const room = ownRoom(socket, frame);
            if (!room) return;
            const wasBusy = room.busy;
            room.busy = !!frame.busy;
            const stateFrame = { type: "room_state", room: room.id, busy: room.busy };
            if (room.turnStopped) stateFrame.turnStopped = true;
            broadcast(room.viewers, stateFrame, config);
            // Broadcast room_list only when busy actually flips
            if (wasBusy !== room.busy) rooms.broadcastRoomList();
            break;
          }
          case "room_label": {
            // Session rename: update label/sessionName and broadcast roster without full room_register
            const room = ownRoom(socket, frame);
            if (!room) return;
            const label = typeof frame.label === "string" && frame.label.trim() ? frame.label.trim() : room.label;
            let renamed = false;
            if (label && label !== room.label) {
              room.label = label;
              renamed = true;
            }
            const sessionName = liveSessionName(frame.sessionName);
            if (sessionName !== room.sessionName) {
              room.sessionName = sessionName;
              renamed = true;
            }
            if (renamed) rooms.broadcastRoomList();
            break;
          }
          case "usage": {
            // Live terminal footer usage: broadcast and cache on the room for late subscribers
            const room = ownRoom(socket, frame);
            if (!room) return;
            room.usage = frame.usage && typeof frame.usage === "object" ? frame.usage : null;
            if (room.usage) broadcast(room.viewers, { type: "usage_state", room: room.id, usage: room.usage }, config);
            break;
          }
          case "file_cache_put": {
            // Ephemeral in-memory pre-upload for model-referenced files: 5 min TTL, never persisted, skips enc rooms.
            const room = ownRoom(socket, frame);
            if (!room || !relayContext.fileCache) return;
            if (store.encInfo(room.id)) return;
            const devId = String(room.deviceId || "");
            const devRec = devId ? devices.get(devId) : null;
            const scope = {
              accountId: boundAccount(index, devices, devId, config.accountId),
              deviceId: devId,
              roomId: room.id,
              cwd: room.cwd || (typeof frame.cwd === "string" ? frame.cwd : ""),
              platform: (devRec && devRec.platform) || "",
            };
            relayContext.fileCache.put(scope, {
              path: frame.path,
              resolvedPath: frame.resolvedPath,
              file: frame.file,
            });
            break;
          }
          case "file_cache_invalidate": {
            // Immediately invalidate cache entries after host write/edit so stale content isn't served.
            const room = ownRoom(socket, frame);
            if (!room || !relayContext.fileCache) return;
            const devId = String(room.deviceId || "");
            const devRec = devId ? devices.get(devId) : null;
            const scope = {
              accountId: boundAccount(index, devices, devId, config.accountId),
              deviceId: devId,
              roomId: room.id,
              cwd: room.cwd || (typeof frame.cwd === "string" ? frame.cwd : ""),
              platform: (devRec && devRec.platform) || "",
            };
            relayContext.fileCache.invalidate(scope, Array.isArray(frame.paths) ? frame.paths : []);
            break;
          }
          case "command_result": {
            const wireId = String(frame.id || "");
            const entry = rooms.commandWaiters.get(wireId);
            if (!entry) {
              log("late command_result, waiter no longer exists (treated as timed out):", frame.room, wireId, !!frame.ok);
              return;
            }
            // Accept results only from the socket the command was forwarded to
            if (entry.local !== socket) {
              log("command_result source mismatch, dropped:", frame.room, wireId);
              return;
            }
            log("command_result:", entry.room && entry.room.id, wireId, entry.command, !!frame.ok, frame.ok ? "ok" : String(frame.error || ""));
            // low-20: late result after relay timeout -- still settle, run onResult, and update dedupe table.
            if (entry._timedOut && !entry.done) log("late command_result received after timeout (reconciling):", entry.room && entry.room.id, wireId, entry.command, !!frame.ok);
            let result = frame.ok
              ? { ok: true, data: frame.data === undefined ? null : frame.data }
              : { ok: false, error: String(frame.error || "Local execution failed"), code: failureCode(frame.code) };
            // Shrink images in command replies too so large base64 payloads don't blow viewer frame limits
            if (result.ok && result.data) shrinkImagesDeep(result.data);
            entry.done = true;
            entry.result = result;
            entry.at = Date.now();
            // Reconcile server-side changes before acknowledging a host operation.
            if (typeof entry.onResult === "function") {
              try {
                entry.onResult(result);
              } catch (onResultError) {
                if (result.ok && entry.command === "delete_session") {
                  result = { ok: false, code: "cleanup_pending", error: PROTOCOL.errors.cleanup_pending.message };
                  entry.result = result;
                }
                log("command result post-hook failed:", entry.command, onResultError.message);
              }
            }
            settleEntry(entry);
            for (const waiter of entry.waiters) {
              finishWaiter(waiter);
              send(waiter.ws, ackFrame(waiter.origId, result.ok, {
                room: entry.room && entry.room.id,
                deviceId: entry.deviceId,
                ...(result.ok ? { data: result.data } : { error: result.error, code: result.code }),
              }), config);
            }
            entry.waiters = [];
            rooms.commandWaiters.delete(wireId);
            rememberCommandResult(rooms, entry, result, config);
            break;
          }
          case "dialog_answer_result": {
            // O2 answer receipt (bridge -> answering viewer): correlate by aid, trusting only the active local socket
            const aid = String(frame.aid || "");
            const waiter = rooms.dialogAnswerWaiters.get(aid);
            if (!waiter) return;
            if (waiter.local !== socket) {
              // Source socket mismatch: ignore result and immediately settle waiter as dialog_gone (A-2).
              rooms.dialogAnswerWaiters.delete(aid);
              if (waiter.timer) clearTimeout(waiter.timer);
              send(waiter.ws, errorFrame("dialog_gone", undefined, { id: waiter.origId, room: waiter.room.id }), config);
              return;
            }
            rooms.dialogAnswerWaiters.delete(aid);
            if (waiter.timer) clearTimeout(waiter.timer);
            if (frame.ok) {
              send(waiter.ws, ackFrame(waiter.origId, true, { room: waiter.room.id }), config);
            } else {
              send(waiter.ws, errorFrame(failureCode(frame.code || "dialog_gone"), undefined, { id: waiter.origId, room: waiter.room.id }), config);
            }
            break;
          }
          case "remote_message_failed": {
            // Session-switch window: accept failure reports from the room's current or immediately prior local socket
            const room = rooms.peek(String(frame.room || ""));
            if (!room || (room.local !== socket && room.lastLocal !== socket)) return;
            const hasEncH = frame.enc === 1 && typeof frame.h === "string" && /^[0-9a-f]{64}$/.test(frame.h);
            const event = hasEncH
              ? { type: "remote_message_failed", enc: 1, h: frame.h, error: String(frame.error || "Message was not injected"), code: failureCode(frame.code), at: Date.now() }
              : { type: "remote_message_failed", text: String(frame.text || ""), error: String(frame.error || "Message was not injected"), code: failureCode(frame.code), at: Date.now() };
            const cid = cleanCid(frame.cid);
            if (cid) event.cid = cid;
            try { if (store.markRemoteFailed(room.id, hasEncH ? null : event.text, cid, hasEncH ? frame.h : null)) rooms.invalidate(room.id); } catch {}
            // M-5: notify schedule engine on top-level remote_message_failed just
            // like the event path does, so schedules stop when delivery fails during switch.
            if (cid && room._scheduleRef && room._scheduleRef.engine) {
              try { room._scheduleRef.engine.noteRemoteFailed(cid, event.error, event.at, room); } catch {}
            }
            // E1: same per-room finals table as the event path, so a
            // re-subscribing viewer settles this cid from its snapshot.
            if (cid) {
              try {
                rooms.rememberFinal(room, cid, "failed", event.at);
              } catch (finalRecordError) { log("final frame record failed:", finalRecordError.message); }
            }
            broadcast(snapViewers(room), { type: "room_event", room: room.id, event }, config);
            break;
          }
          case "room_closed": {
            const room = ownRoom(socket, frame);
            if (!room) return;
            // Session ended: clear pending queues/tasks/dialogs/drafts first (not written to store, no seq/rev).
            broadcastClearedSessionState(room, { settled: true });
            room.online = false;
            if (!room.viewers.size) store.releaseCache?.(room.id);
            room.local = null;
            // D-4: the idle window runs from when the session ended.
            rooms.touch(room);
            if (clearSessionState(room)) broadcastRoomAttention(rooms, room, config);
            clearActive(room);
            restartResend(config, store, room);
            // P9 A: broadcast empty waiting summary after marking offline
            broadcastRoomWaiting(rooms, room, config);
            broadcast(room.viewers, { type: "room_offline", room: room.id }, config);
            rooms.broadcastRoomList();
            break;
          }
          case "content_key_request": {
            // Content key delivery request (phase 1 passthrough, design sections 3.2/7): forward to other
            // online key-holding clients for this account without storing or caching grants.
            const deviceId = connDeviceId(socket);
            if (!deviceId) return;
            const accountId = boundAccount(index, devices, deviceId, config.accountId);
            const myKeys = activeKeysOf(deviceRowSafe(accountId, deviceId));
            if (!myKeys) {
              send(socket, errorFrame("device_mismatch", "This device has no registered public key and cannot request content key delivery"), config);
              return;
            }
            // Stamp requester's keyFp and box public key from the roster so holders can wrap the ACK.
            const requestFrame = { type: "content_key_request", from: keyFingerprint(myKeys.signPub), fromBoxPub: myKeys.boxPub, accountId };
            let delivered = 0;
            for (const endpoint of keyEndpoints(accountId)) {
              if (endpoint.ws === socket) continue;
              if (send(endpoint.ws, requestFrame, config)) delivered++;
            }
            // Phase 2: keyed viewers are request targets as well — a viewer holding
            // the ACK can answer a device's delivery request.
            if (typeof relayContext.viewerKeyEndpoints === "function") {
              for (const viewerEndpoint of relayContext.viewerKeyEndpoints(accountId)) {
                if (send(viewerEndpoint.ws, requestFrame, config)) delivered++;
              }
            }
            if (!delivered) {
              send(socket, errorFrame("offline", "No other key-holding client is currently online for this account. Wait for one to come online and request content key delivery again."), config);
            }
            break;
          }
          case "content_key_grant": {
            // Content key grant (passthrough): sender must be a registered key-holding client; routed by target fingerprint.
            const deviceId = connDeviceId(socket);
            if (!deviceId) return;
            const grant = cleanKeyGrant(frame);
            if (!grant) {
              send(socket, errorFrame("bad_args", "Invalid content_key_grant fields (requires to fingerprint, nonce, and ct payload)"), config);
              return;
            }
            const accountId = boundAccount(index, devices, deviceId, config.accountId);
            const myKeys = activeKeysOf(deviceRowSafe(accountId, deviceId));
            if (!myKeys) {
              send(socket, errorFrame("device_mismatch", "This device has no registered public key and cannot send content key delivery"), config);
              return;
            }
            // Stamp from/fromBoxPub authoritatively from the roster (ignore sender-supplied values).
            const grantFrame = { type: "content_key_grant", ...grant, from: keyFingerprint(myKeys.signPub), fromBoxPub: myKeys.boxPub };
            if (!routeContentKeyGrant(accountId, grant.to, grantFrame)) {
              send(socket, errorFrame("offline", "Target device is offline; content key could not be delivered (relay does not buffer grants, so resend once it comes online)"), config);
            }
            break;
          }
          case "ack_report": {
            // ackFp reconciliation (design §3.5 / §7): only key-authed ends hold an ACK
            // copy, so only they may report. The relay keeps fingerprints only (never
            // the key); on divergence every reporting end of the account is warned.
            if (state.auth !== "key" || !state.boundDeviceId) return;
            if (!isAckFp(frame.ackFp)) {
              send(socket, errorFrame("bad_args", "ackFp must be a 16-character lowercase hex fingerprint"), config);
              return;
            }
            const accountId = state.accountId || boundAccount(index, devices, state.boundDeviceId, config.accountId);
            ackTrackerOf(relayContext).report(accountId, "device:" + state.boundDeviceId + "#" + state.connId, frame.ackFp, (reportFrame) => send(socket, reportFrame, config));
            break;
          }
          case "key_update": {
            // Device key rotation (section 3.5): old DIK signs new public keys (pi-remote-keyupdate-v1).
            // Old fingerprint moves to prevKeyFps and other sockets for this device are disconnected.
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId || deviceId !== connDeviceId(socket)) {
              if (deviceId) mismatch(socket, "key_update", deviceId);
              return;
            }
            const accountId = boundAccount(index, devices, deviceId, config.accountId);
            const row = deviceRowSafe(accountId, deviceId);
            const cur = activeKeysOf(row);
            if (!cur) {
              send(socket, errorFrame("device_mismatch", "This device has no registered public key and cannot rotate keys (complete key pairing first)"), config);
              return;
            }
            const pubs = cleanPubKeys({ signPub: frame.newSignPub, boxPub: frame.newBoxPub });
            if (!pubs) {
              send(socket, errorFrame("bad_args", "Invalid new public key: requires an Ed25519 signing public key and a P-256 box public key (spki der base64)"), config);
              return;
            }
            if (!verifyEd25519(cur.signPub, keyUpdatePayload(deviceId, pubs.signPub, pubs.boxPub), frame.sig)) {
              log("key_update signature verification failed:", deviceId);
              send(socket, errorFrame("auth_failed", "key_update signature verification failed: the new public key must be signed by the currently registered device private key"), config);
              return;
            }
            try {
              const prevFps = Array.isArray(row.prevKeyFps) ? [...row.prevKeyFps] : [];
              const oldFp = keyFingerprint(cur.signPub);
              if (!prevFps.includes(oldFp)) prevFps.push(oldFp);
              index.upsertDevice(accountId, {
                id: deviceId,
                keys: { sign: { alg: "ed25519", pub: pubs.signPub, addedAt: Date.now() }, box: { alg: "p256", pub: pubs.boxPub } },
                prevKeyFps: prevFps.slice(-8),
              });
            } catch (keyRotationError) {
              log("key_update registration failed:", keyRotationError.message);
              send(socket, errorFrame("server_error", "Failed to save new public key"), config);
              return;
            }
            relayContext.dropDevice(deviceId, { except: socket });
            log("device key rotated:", accountId, deviceId, "keyFp", keyFingerprint(pubs.signPub));
            rooms.broadcastRoomList();
            break;
          }
          case "pong":
            break;
          default:
            // Preserve frame.type verbatim in the message (legacy extensions check whether relay recognizes room_label)
            send(socket, errorFrame("unknown_type", `Unknown message type: ${frame.type}`), config);
        }
      },
    });

    socket.on("close", () => {
      if (socket._room?.local === socket) socket._room.replays?.flush();
      batch.discard();
      catalog.cancel();
      dropPreviewHost(socket, rooms, config);
      relayContext.usage?.hostDisconnected(socket);
      // A disconnected keyed end no longer counts in ackFp reconciliation.
      const cs = socket._state;
      if (cs) {
        if (cs.authTimer) { clearTimeout(cs.authTimer); cs.authTimer = null; }
        if (cs.pairExpireTimer) { clearTimeout(cs.pairExpireTimer); cs.pairExpireTimer = null; }
        if (cs.authed && cs.auth === "key" && cs.boundDeviceId) {
          try { ackTrackerOf(relayContext).forget(cs.accountId || "", "device:" + cs.boundDeviceId + "#" + cs.connId); } catch {}
        }
      }
      // Pending QR-link codes live and die with the requesting socket
      dropPairPending(socket);
      const room = socket._room;
      if (room && room.local === socket) {
        room.local = null;
        room.online = false;
        if (!room.viewers.size) store.releaseCache?.(room.id);
        // D-4: the idle window runs from when the session ended.
        rooms.touch(room);
        clearActive(room);
        restartResend(config, store, room);
        // Clear transient running state on abnormal disconnect so late subscribers don't replay stale state
        broadcastClearedSessionState(room);
        // P9 A: broadcast empty waiting summary for offline room
        broadcastRoomWaiting(rooms, room, config);
        broadcast(room.viewers, { type: "room_offline", room: room.id }, config);
        rooms.broadcastRoomList();
        log("local disconnected, room offline:", room.id);
      }
      if (socket._deviceId) {
        const dev = devices.get(socket._deviceId);
        // Mark offline only if this socket is still the active window connection
        if (dev && dev.conn === socket) {
          dev.conn = null;
          dev.online = false;
          rooms.broadcastRoomList();
          log("device window disconnected:", socket._deviceId);
        }
      }
      // Fallback: clear any other room still pointing at this socket
      for (const staleRoom of rooms.map.values()) {
        if (staleRoom !== room && staleRoom.local === socket) {
          staleRoom.local = null;
          staleRoom.online = false;
          if (!staleRoom.viewers.size) store.releaseCache?.(staleRoom.id);
          // D-4: the idle window runs from when the session ended.
          rooms.touch(staleRoom);
          clearActive(staleRoom);
          restartResend(config, store, staleRoom);
          broadcastClearedSessionState(staleRoom);
          broadcastRoomWaiting(rooms, staleRoom, config);
          broadcast(staleRoom.viewers, { type: "room_offline", room: staleRoom.id }, config);
          rooms.broadcastRoomList();
          log("local disconnected, stale room offline:", staleRoom.id);
        }
        if (staleRoom.lastLocal === socket) staleRoom.lastLocal = null;
      }
      // Immediately fail in-flight commands sent to this socket instead of waiting for timeout
      for (const entry of rooms.commandWaiters.values()) {
        if (entry.local !== socket || entry.done) continue;
        hostDisconnected(rooms, entry, config);
      }
      // O2 answer receipts: settle any in-flight dialog_answer_result as dialog_gone on bridge disconnect
      for (const [aid, waiter] of rooms.dialogAnswerWaiters) {
        if (waiter.local !== socket) continue;
        rooms.dialogAnswerWaiters.delete(aid);
        if (waiter.timer) clearTimeout(waiter.timer);
        send(waiter.ws, errorFrame("dialog_gone", undefined, { id: waiter.origId, room: waiter.room.id }), config);
      }
    });
  });

  // Same as viewer side: attach timer to wss so close() clears it
  wss._keepalive = keepalive(wss);
  return wss;
}

module.exports = { startLocalServer, rememberAssistantStart, rememberAssistantDelta };
