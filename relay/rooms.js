"use strict";
/** Rooms: in-memory room registry, list broadcasts, resend fallback, image downsizing, and local socket ownership */
const { changedSchedules } = require("./api/schedules");
const { scheduleUpdate } = require("./api/contract.mjs");
const crypto = require("node:crypto");
const livePreview = require("./livePreview");
const { SessionChanges } = require("./sessionChanges");
const { RosterPublisher } = require("./roster");
const { turnTransition } = require("./turn");
const { prefix } = require("./liveDraft");
const { DEFAULT_ACCOUNT } = require("./index");
const { log, safeId } = require("./util");
const { send, broadcast, hasCap, snapshotBodyFrom, snapshotFrame } = require("./wire");
const { UNREGISTERED_DEVICE, roomListsByDevice } = require("./devices");
const { recordFinalFrame, finalFramesOf, FINAL_FRAMES_TTL_MS, FINAL_FRAMES_MAX_PER_ROOM } = require("./receipts");
const { armWaiter, settleEntry, finishWaiter, commandTimeoutMs } = require("./commands");
const { scheduleCid, wireOf: scheduleWireOf } = require("./schedule");

function cancelResend(room) {
  if (!room) return;
  if (room.resendTimer) {
    clearTimeout(room.resendTimer);
    room.resendTimer = null;
  }
  room.resendWaiters = [];
}

/** Unified cleanup when removing a room from memory (idle eviction / retention sweep):
 *  cancel resend timers first, then clear the cached snapshot body and its TTL timer. */
function disposeRoom(room) {
  if (!room) return;
  cancelResend(room);
  livePreview.reset(room);
  releaseSnapshot(room);
}

function releaseSnapshot(room) {
  const snap = room?.snap;
  if (!snap) return;
  if (snap.timer) clearTimeout(snap.timer);
  room.snap = null;
  if (snap.cache && snap.cache.entries.delete(room)) snap.cache.bytes -= snap.bytes;
}

/** RoomMap: route every delete (including retention sweeps in server.js) through disposeRoom. */
class RoomMap extends Map {
  delete(id) {
    const room = super.get(id);
    if (room) {
      disposeRoom(room);
      room.store?.releaseHints?.(id);
    }
    return super.delete(id);
  }
  clear() {
    for (const id of this.keys()) this.delete(id);
  }
}

/** Replay the cached compaction_start to this connection while compaction is still active (no seq/rev). */
function sendCachedCompaction(socket, room, config) {
  if (!room || !room.compaction) return;
  const cached = room.compaction;
  const event = { type: "compaction_start" };
  if (Object.prototype.hasOwnProperty.call(cached, "reason")) event.reason = cached.reason;
  if (Object.prototype.hasOwnProperty.call(cached, "willRetry")) event.willRetry = cached.willRetry;
  send(socket, JSON.stringify({ type: "room_event", room: room.id, event }), config);
}

/** Replay an in-progress assistant message_start (no seq/rev, stopReason "pending") while the room is online.
 *  Without tool blocks, content includes only thinking/text; with tool blocks, fills indices 0..last with {type:"text",text:""}.
 *  Skips if the snapshot already contains an assistant message with the same timestamp; keeps a valid text prefix on overflow. */
function sendCachedAssistant(socket, room, config, transcriptStore, repair = false, presence) {
  if (!room || !room.online || !room.assistantDraft) return;
  // Enc rooms never get the plaintext catch-up draft (design section 4.1): the
  // draft body exists only as ciphertext envelopes on the encrypted path, so
  // fabricating a plaintext-shaped message here would leak/corrupt content.
  if (transcriptStore && typeof transcriptStore.encInfo === "function" && transcriptStore.encInfo(room.id)) return;
  const draft = room.assistantDraft;
  if (!repair && draft.timestamp !== undefined && replayPresence(room, config, transcriptStore, presence)?.hasAssistant) return;
  const content = assistantDraftContent(draft);
  const limit = Math.min(config?.maxPayloadBytes || 256 * 1024, config?.viewerMaxBufferBytes || Infinity);
  const encode = (body, partial) => JSON.stringify({
    type: "room_event", room: room.id,
    event: { type: repair ? "live_preview" : "message_start", message: assistantCatchupMessage(draft, body), ...(partial ? { partial: true } : {}) },
  });
  let frame;
  try {
    frame = encode(content, draft.partial);
    if (Buffer.byteLength(frame) > limit) {
      // A large early block can be followed by additional indexes.
      // Account for their actual framing once, when the viewer joins.
      let left = limit - Buffer.byteLength(encode([], true));
      const bounded = [];
      for (const block of content) {
        const field = block.type === "thinking" ? "thinking" : "text";
        const empty = { type: block.type, [field]: "" };
        left -= Buffer.byteLength(JSON.stringify(empty)) + (bounded.length ? 1 : 0);
        if (left < 0) break;
        const cost = Buffer.byteLength(JSON.stringify(block[field])) - 2;
        if (cost > left) {
          bounded.push({ ...empty, [field]: prefix(block[field], left) });
          break;
        }
        bounded.push(block);
        left -= cost;
      }
      frame = encode(bounded, true);
    }
  } catch (serializeError) {
    log("assistant catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  send(socket, frame, config);
  sendCachedToolArgs(socket, room, config, draft);
}

function assistantCatchupMessage(draft, content) {
  const message = { role: "assistant", content, stopReason: "pending" };
  if (Object.prototype.hasOwnProperty.call(draft, "timestamp")) message.timestamp = draft.timestamp;
  return message;
}

function assistantDraftContent(draft) {
  const blocks = draft && draft.blocks ? draft.blocks : [];
  let hasTool = false;
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    if (blocks[blockIndex] && blocks[blockIndex].type === "tool") {
      hasTool = true;
      break;
    }
  }
  if (!hasTool) {
    const content = [];
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
      const block = blocks[blockIndex];
      if (!block) continue;
      if (block.type === "thinking") content.push({ type: "thinking", thinking: block.thinking });
      else if (block.type === "text") content.push({ type: "text", text: block.text });
    }
    return content;
  }
  const content = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex];
    if (block && block.type === "thinking") content.push({ type: "thinking", thinking: block.thinking });
    else if (block && block.type === "text") content.push({ type: "text", text: block.text });
    else content.push({ type: "text", text: "" });
  }
  return content;
}

/** Replay one in-progress tool argument frame (skips on maxPayloadBytes overflow; no seq/rev/usage). */
function sendAssistantToolFrame(socket, room, config, toolEvent) {
  const event = { type: "message_update", assistantMessageEvent: toolEvent };
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
  } catch (serializeError) {
    log("tool args catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("tool args catch-up exceeded maxPayloadBytes; skipping:", room.id, toolEvent.type, toolEvent.contentIndex, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/** Replay toolcall_start, optional coalesced toolcall_delta, and optional toolcall_end in ascending contentIndex order. */
function sendCachedToolArgs(socket, room, config, draft) {
  const blocks = draft && draft.blocks ? draft.blocks : [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex];
    if (!block || block.type !== "tool") continue;
    const start = { type: "toolcall_start", contentIndex: blockIndex };
    if (typeof block.id === "string" && block.id) start.id = block.id;
    if (typeof block.toolName === "string" && block.toolName) start.toolName = block.toolName;
    sendAssistantToolFrame(socket, room, config, start);
    if (typeof block.args === "string" && block.args) {
      sendAssistantToolFrame(socket, room, config, { type: "toolcall_delta", contentIndex: blockIndex, delta: block.args });
    }
    if (!Object.prototype.hasOwnProperty.call(block, "arguments")) continue;
    const toolCall = {};
    if (typeof block.id === "string" && block.id) toolCall.id = block.id;
    if (typeof block.toolName === "string" && block.toolName) toolCall.name = block.toolName;
    toolCall.arguments = block.arguments;
    sendAssistantToolFrame(socket, room, config, { type: "toolcall_end", contentIndex: blockIndex, toolCall });
  }
}

/** Inspect a full snapshot once while it is available. Cache only the
 * active timestamp and at most 128 tool identities with the existing
 * snapshot. Never hold a second copy of the message bodies. */
function inspectLiveHistory(room, snapshot, store) {
  const timestamp = room.assistantDraft?.timestamp;
  const ids = new Set(room.runningTools?.map(tool => tool.toolCallId));
  if (!Array.isArray(snapshot?.items) || (timestamp === undefined && !ids.size)) return null;
  const settled = new Set();
  let hasAssistant = false;
  for (let i = snapshot.items.length - 1; i >= 0; i--) {
    let message = snapshot.items[i];
    if (typeof message === "string") {
      try { message = JSON.parse(message); } catch { continue; }
    }
    if (message?.role === "assistant" && timestamp !== undefined && message.timestamp === timestamp) hasAssistant = true;
    if (message?.role === "toolResult" && ids.has(message.toolCallId)) settled.add(message.toolCallId);
    if ((hasAssistant || timestamp === undefined) && settled.size === ids.size) break;
  }
  return { store, timestamp, ids, settled, hasAssistant };
}

function replayPresence(room, config, store, supplied) {
  const known = supplied || room.snap?.presence;
  if (known && known.store === store && known.timestamp === room.assistantDraft?.timestamp &&
      (!room.runningTools || room.runningTools.every(tool => known.ids.has(tool.toolCallId)))) return known;
  if (!store?.snapshot) return null;
  try {
    const snapshot = store.snapshot(room.id, {
      limit: config?.maxSnapshotRecords || 10000,
      maxBytes: config?.maxSnapshotBytes || 24 * 1024 * 1024,
    });
    const presence = inspectLiveHistory(room, snapshot, store);
    if (room.snap && presence) room.snap.presence = presence;
    return presence;
  } catch { return null; }
}

/** Preserve running state even if an individual tool payload exceeds the viewer limit. */
function sendRunningToolFrame(socket, room, config, toolEvent) {
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event: toolEvent });
  } catch (serializeError) {
    log("running tool catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = Math.min(config?.maxPayloadBytes || 256 * 1024, config?.viewerMaxBufferBytes || Infinity);
  if (Buffer.byteLength(frame) > limit) {
    delete toolEvent.args;
    delete toolEvent.partialResult;
    toolEvent.partial = true;
    frame = JSON.stringify({ type: "room_event", room: room.id, event: toolEvent });
    if (Buffer.byteLength(frame) > limit) return;
  }
  send(socket, frame, config);
}

/** Collect toolCallIds settled in the full snapshot (toolResult) or store toolEnds metadata.
 *  Returns null only when neither snapshot nor metadata is readable (caller replays normally). */
function settledToolIds(room, config, presence) {
  const transcriptStore = room?.store;
  if (!transcriptStore) return null;
  const observed = replayPresence(room, config, transcriptStore, presence);
  const settledIds = new Set(observed?.settled);
  // On out-of-order arrival, do not replay start as still running if authoritative end metadata already exists.
  if (typeof transcriptStore.toolEnds === "function") {
    try {
      const endedToolMetas = transcriptStore.toolEnds(room.id);
      if (Array.isArray(endedToolMetas)) {
        for (const endedToolMeta of endedToolMetas) if (endedToolMeta && typeof endedToolMeta.toolCallId === "string" && endedToolMeta.toolCallId) settledIds.add(endedToolMeta.toolCallId);
      }
    } catch {}
  }
  if (!observed && settledIds.size === 0) return null;
  return settledIds;
}

/** Replay tool_execution_start / tool_execution_update for active tools not yet settled in the snapshot.
 *  Ordered after assistant draft catch-up and before auto_retry / compaction_start catch-up. */
function sendCachedTools(socket, room, config, updatesOnly = false, presence) {
  if (!room || !room.online || !room.runningTools || !room.runningTools.length) return;
  const settled = settledToolIds(room, config, presence);
  for (const cached of room.runningTools) {
    if (settled && settled.has(cached.toolCallId)) continue;
    if (cached.fromStart && !updatesOnly) {
      const start = { type: "tool_execution_start", toolCallId: cached.toolCallId };
      if (Object.prototype.hasOwnProperty.call(cached, "toolName")) start.toolName = cached.toolName;
      if (cached.partial) start.partial = true;
      if (Object.prototype.hasOwnProperty.call(cached, "args")) start.args = cached.args;
      // Patch 1: late subscribers compute elapsed time from startedAt instead of restarting from 0
      if (typeof cached.startedAt === "number" && Number.isFinite(cached.startedAt)) start.startedAt = cached.startedAt;
      sendRunningToolFrame(socket, room, config, start);
    }
    if (Object.prototype.hasOwnProperty.call(cached, "partialResult") || ((!cached.fromStart || updatesOnly) && cached.partial)) {
      const update = { type: "tool_execution_update", toolCallId: cached.toolCallId };
      if (Object.prototype.hasOwnProperty.call(cached, "toolName")) update.toolName = cached.toolName;
      if (cached.partial && (!cached.fromStart || updatesOnly)) update.partial = true;
      update.partialResult = cached.partialResult;
      sendRunningToolFrame(socket, room, config, update);
    }
  }
}

/** Convert stored ended-tool metadata (extension field names) to wire `tool_end_meta` entry (camelCase). */
function toolEndMetaEntry(endedToolMeta) {
  if (!endedToolMeta || typeof endedToolMeta.toolCallId !== "string" || !endedToolMeta.toolCallId) return null;
  const entry = { toolCallId: endedToolMeta.toolCallId };
  if (typeof endedToolMeta.exit_code === "number" && Number.isFinite(endedToolMeta.exit_code)) entry.exitCode = endedToolMeta.exit_code;
  if (typeof endedToolMeta.wall_time_seconds === "number" && Number.isFinite(endedToolMeta.wall_time_seconds)) {
    entry.wallTimeSeconds = endedToolMeta.wall_time_seconds;
  }
  if (endedToolMeta.termStatus === "timeout" || endedToolMeta.termStatus === "aborted") entry.termStatus = endedToolMeta.termStatus;
  if (typeof endedToolMeta.endedAt === "number" && Number.isFinite(endedToolMeta.endedAt) && endedToolMeta.endedAt > 0) entry.endedAt = endedToolMeta.endedAt;
  if (typeof endedToolMeta.isError === "boolean") entry.isError = endedToolMeta.isError;
  return entry;
}

/** Build one tool_end_meta frame (no seq/rev). `at` lets the UI adjust for relay/browser clock skew. */
function toolEndMetaFrame(room, entries) {
  return JSON.stringify({ type: "room_event", room: room.id, event: { type: "tool_end_meta", entries, at: Date.now() } });
}

/** Send tool_end_meta to one connection, packing batches up to maxPayloadBytes (skips single oversize entries). */
function sendToolEndMeta(socket, room, config, entries) {
  if (!room || !Array.isArray(entries) || !entries.length) return;
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  let start = 0;
  while (start < entries.length) {
    // Binary search for the largest batch fitting within maxPayloadBytes.
    let low = start + 1;
    let high = entries.length;
    let batchEnd = start;
    while (low <= high) {
      const middleIndex = (low + high) >> 1;
      const bytes = Buffer.byteLength(toolEndMetaFrame(room, entries.slice(start, middleIndex)));
      if (bytes <= limit) { batchEnd = middleIndex; low = middleIndex + 1; }
      else high = middleIndex - 1;
    }
    if (batchEnd === start) {
      log("single ended-tool metadata entry exceeded maxPayloadBytes; skipping:", room.id, entries[start] && entries[start].toolCallId);
      start += 1;
      continue;
    }
    send(socket, toolEndMetaFrame(room, entries.slice(start, batchEnd)), config);
    start = batchEnd;
  }
}

/** Replay all retained ended-tool metadata entries to a subscribing viewer (works for offline rooms too). */
function sendCachedToolEnds(socket, room, config) {
  if (!room) return;
  const transcriptStore = room.store;
  if (!transcriptStore || typeof transcriptStore.toolEnds !== "function") return;
  let endedToolMetas = null;
  try {
    endedToolMetas = transcriptStore.toolEnds(room.id);
  } catch (readError) {
    log("failed to read ended-tool metadata; skipping:", room.id, readError.message);
    return;
  }
  if (!Array.isArray(endedToolMetas) || !endedToolMetas.length) return;
  const entries = [];
  for (const endedToolMeta of endedToolMetas) {
    const entry = toolEndMetaEntry(endedToolMeta);
    if (entry) entries.push(entry);
  }
  sendToolEndMeta(socket, room, config, entries);
}

/** Broadcast one live tool_end_meta frame (no seq/rev) after tool_execution_end. */
function broadcastToolEndMeta(room, config, endedToolMetas) {
  if (!room || !Array.isArray(endedToolMetas) || !endedToolMetas.length) return;
  const entries = [];
  for (const endedToolMeta of endedToolMetas) {
    const entry = toolEndMetaEntry(endedToolMeta);
    if (entry) entries.push(entry);
  }
  if (!entries.length) return;
  const frame = toolEndMetaFrame(room, entries);
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("live ended-tool metadata exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  broadcast(room.viewers, frame, config);
}

/** Replay active auto_retry_start while online (no seq/rev; ordered after running tools, before compaction_start). */
function sendCachedAutoRetry(socket, room, config) {
  if (!room || !room.online || !room.autoRetry) return;
  const cached = room.autoRetry;
  const event = {
    type: "auto_retry_start",
    attempt: cached.attempt,
    maxAttempts: cached.maxAttempts,
    delayMs: cached.delayMs,
    errorMessage: cached.errorMessage,
  };
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
  } catch (serializeError) {
    log("auto_retry catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("auto_retry catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/** Replay active ui_prompt_start while online (no seq/rev; never replays ui_prompt_end). */
function sendCachedUiPrompt(socket, room, config) {
  if (!room || !room.online || !room.uiPrompt) return;
  const cached = room.uiPrompt;
  const event = {
    type: "ui_prompt_start",
    reason: cached.reason,
    kind: cached.kind,
    title: cached.title,
  };
  // (b+) sealed title (crypto.dialog): the cache holds the envelope instead
  // of a plaintext title (title stays null); resend it only to connections
  // that declared crypto.dialog -- the same downgrade rule sendCachedDialogs
  // applies. A sealed field reaching a non-cap viewer makes the client
  // classify the room as body-encrypted and park its plaintext snapshots.
  if (cached.titleEnc && hasCap(socket, "crypto.dialog")) event.titleEnc = cached.titleEnc;
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
  } catch (serializeError) {
    log("ui_prompt catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("ui_prompt catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/** Return a copy of a dialog slot without `answerable` (leaves cached slot untouched for capable peers). */
function withoutAnswerable(slot) {
  if (!slot || slot.answerable !== true) return slot;
  const copy = { ...slot };
  delete copy.answerable;
  return copy;
}

/** (b+) downgrade copy of a sealed slot for connections without crypto.dialog:
 *  structural fields only -- the text envelopes, the answerable flag and
 *  the slot-internal sealed-form marker are removed. The cached slot
 *  itself is never mutated (other connections still get the full form). */
function downgradeSealedSlot(slot) {
  const copy = { ...slot };
  delete copy.answerable;
  delete copy.textEnc;
  delete copy.titleEnc;
  delete copy.sealed;
  return copy;
}

/** Replay all open dialog slots (O1) while online (no seq/rev), gated per connection capability (dialog.respond / multiselect / crypto.dialog). */
function sendCachedDialogs(socket, room, config) {
  if (!room || !room.online || !room.dialogs) return;
  const canAnswer = hasCap(socket, "dialog.respond");
  const canMulti = canAnswer && hasCap(socket, "dialog.multiselect");
  const canSealed = hasCap(socket, "crypto.dialog");
  for (const slot of Object.values(room.dialogs)) {
    // Multiselect slots (G3) also require dialog.multiselect to expose answerable
    const slotCanAnswer = slot.kind === "multiselect" ? canMulti : canAnswer;
    // (b+) sealed-form slot (crypto.dialog): sealed-form is the slot's
    // internal presence marker (set when the intake frame carried an
    // envelope field, valid or not), so a connection without the cap gets
    // the downgrade card (structural fields only); with the cap the cached
    // slot is resent with whatever valid payload it holds, under the usual
    // answerable gate. The marker itself is never sent upstream.
    let out = slot.sealed && !canSealed ? downgradeSealedSlot(slot) : (slotCanAnswer ? slot : withoutAnswerable(slot));
    if (out.sealed !== undefined) {
      out = { ...out };
      delete out.sealed;
    }
    let frame;
    try {
      frame = JSON.stringify({ type: "room_event", room: room.id, event: out });
    } catch (serializeError) {
      log("dialog catch-up serialization failed; skipping:", room.id, serializeError.message);
      continue;
    }
    const limit = (config && config.maxPayloadBytes) || 256 * 1024;
    if (Buffer.byteLength(frame) > limit) {
      log("dialog catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
      continue;
    }
    send(socket, frame, config);
  }
}

/** Minimum spacing between ext_status requests to the same room's bridge.
 *  Asking is demand-driven (a viewer is being served and the cache is
 *  empty); the spacing keeps a burst of subscribes from turning into a
 *  burst of identical snapshots. The timestamp lives on the room and is
 *  reset when a report lands (rememberExtStatus) and when the session
 *  state is cleared, so a genuinely new miss can ask again at once. */
const EXT_STATUS_REQUEST_MIN_MS = 10000;

/** Ask the room's bridge for a fresh ext_status snapshot (relay -> local).
 *  Old bridges ignore the unknown frame type and simply keep today's
 *  behavior (their first natural emit warms the cache). No-op when the
 *  room is offline, has no bridge, or was asked very recently. */
function requestExtStatus(room, config) {
  if (!room || !room.online || !room.local) return;
  const now = Date.now();
  if (room.extStatusAskedAt && now - room.extStatusAskedAt < EXT_STATUS_REQUEST_MIN_MS) return;
  room.extStatusAskedAt = now;
  send(room.local, { type: "ext_status_request", room: room.id }, config);
}

/** Replay the latest ext_status snapshot while online (no seq/rev), requesting a fresh one when cache is empty. */
function sendCachedExtStatus(socket, room, config) {
  if (!room || !room.online) return;
  if (!room.extStatus) {
    requestExtStatus(room, config);
    return;
  }
  if (room.extStatus.textEnc) {
    if (hasCap(socket, "crypto.content")) send(socket, { type: "room_event", room: room.id, event: room.extStatus }, config);
    return;
  }
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event: room.extStatus });
  } catch (serializeError) {
    log("ext_status catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("ext_status catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/** Replay the latest task_list_state while online (empty array is valid; no seq/rev). */
function sendCachedTaskList(socket, room, config) {
  // Do not replay stale task lists on offline rooms
  if (!room || !room.online || (!room.taskList && !room.taskListUnavailable)) return;
  const cached = room.taskListUnavailable ? { tasks: [], unavailable: true } : room.taskList;
  const event = { type: "task_list_state", tasks: cached.tasks };
  if (cached.unavailable) event.unavailable = true;
  if (cached.redacted) event.redacted = true;
  else if (room.store?.encInfo?.(room.id)) {
    // A room can become protected between a plaintext report and a new
    // viewer joining. Never replay its earlier labels into this session.
    event.tasks = cached.tasks.map((task, index) => ({
      id: String(index + 1), content: `Task ${index + 1}`, status: task.status,
    }));
    event.redacted = true;
  }
  if (cached.progress) event.progress = cached.progress;
  if (Object.prototype.hasOwnProperty.call(cached, "source")) event.source = cached.source;
  if (Object.prototype.hasOwnProperty.call(cached, "at")) event.at = cached.at;
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
  } catch (serializeError) {
    log("task_list catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("task_list catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/** Replay the latest agent_state while online (empty agents array is valid; no seq/rev). */
function sendCachedAgentState(socket, room, config) {
  if (!room || !room.online || !room.agentState) return;
  const cached = room.agentState;
  const event = { type: "agent_state", agents: cached.agents };
  if (Object.prototype.hasOwnProperty.call(cached, "at")) event.at = cached.at;
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
  } catch (serializeError) {
    log("agent_state catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("agent_state catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/** UTF-16 slice like the bridge but never cut an emoji in half. */
function queuePreview(text, limit) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

/** Replay the latest remote_queue_state while online (empty items array is valid; no seq/rev). */
function sendCachedRemoteQueue(socket, room, config) {
  // Do not replay stale remote queues on offline rooms
  if (!room || !room.online || !room.remoteQueue) return;
  const cached = room.remoteQueue;
  if (cached.enc === 1) {
    if (hasCap(socket, "crypto.content")) send(socket, {
      type: "room_event", room: room.id,
      event: { type: "remote_queue_state", rev: cached.rev, enc: 1, ct: cached.ct, at: cached.at },
    }, config);
    return;
  }
  const event = { type: "remote_queue_state", rev: cached.rev, items: cached.items };
  if (typeof cached.at === "number" && Number.isFinite(cached.at)) event.at = cached.at;
  let frame;
  try {
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
  } catch (serializeError) {
    log("remote_queue catch-up serialization failed; skipping:", room.id, serializeError.message);
    return;
  }
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  // A queue of 30 full previews can exceed the replay budget in UTF-8.
  // Reduce only the preview, leaving version, status and all IDs intact.
  for (let n = 2048; Buffer.byteLength(frame) > limit; n = Math.floor(n / 2)) {
    event.items = cached.items.map(item => !item.text || item.text.length <= n ? item : {
      ...item, text: queuePreview(item.text, n), truncated: true, textLen: item.textLen ?? item.text.length,
    });
    frame = JSON.stringify({ type: "room_event", room: room.id, event });
    if (!n) break;
  }
  if (Buffer.byteLength(frame) > limit) {
    log("remote_queue metadata exceeds replay budget:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/* ---------------- E1: recent delivery finals per room ----------------
 * The delivered/failed verdict for a viewer-sent message is broadcast
 * live to the room's current viewers only (see the event path in
 * local.js). A viewer who sent a message and then switched rooms never
 * sees the verdict, and its outbox entry lingers in "awaiting" until
 * the 10-minute patrol fails it (possibly wrongly). The relay therefore
 * keeps, per room, a small bounded table of recent finals; snapshot
 * bodies assembled for the room carry the in-TTL entries as an
 * additive `finalFrames` field, so a re-subscribing viewer settles its
 * outbox on arrival. Old viewers ignore the unknown field.
 * Bounds: at most FINAL_FRAMES_MAX_PER_ROOM entries per room and a
 * FINAL_FRAMES_TTL_MS time-to-live (the same order as the outbox
 * patrol), so the table cannot grow with the room's lifetime.
 * The relay also restores these short-lived receipts on registration
 * after a restart, scoped by account, device and room (see receipts.js). */

/** Append the room's in-TTL finals to a snapshot body fragment (the
 * `"rev":...,"messages":[...]` string that snapshotFrame wraps).
 * Returns the body unchanged when the room has no in-TTL finals, so
 * snapshot frames keep their exact previous shape in the common case. */
function snapshotBodyWithFinalFrames(body, room) {
  const finals = finalFramesOf(room);
  if (!finals.length) return body;
  return `${body},"finalFrames":${JSON.stringify(finals)}`;
}

// A viewer may need to send its very first message before a slow
// computer has supplied history. Even an empty or partial response
// must tell it which key opens the room. Never invent a new anchor.
function fallbackBody(store, room, roomId, truncated, snapshot) {
  const value = { rev: null, seq: 0, items: [], truncated };
  if (!truncated) value.snapshotPending = room.online !== false;
  try {
    const info = store?.info?.(roomId);
    if (typeof info?.rev === "string") value.rev = info.rev;
    if (Number.isSafeInteger(info?.seq) && info.seq >= 0) value.seq = info.seq;
    if (info?.historyIncomplete || info?.indexFailed) value.historyIncomplete = true;
  } catch (error) {
    log("snapshot fallback anchor unavailable:", roomId, error.message);
  }
  try {
    const meta = snapshot?.keyInfo || store?.encInfo?.(roomId);
    if (meta) {
      value.enc = 1;
      value.keyInfo = { ackFp: meta.ackFp || null, rckWrap: meta.rckWrap || null };
    }
  } catch (error) {
    log("snapshot fallback key unavailable:", roomId, error.message);
    value.historyIncomplete = true;
  }
  return snapshotBodyWithFinalFrames(snapshotBodyFrom(value), room);
}

/** Only an online host can still supply a missing snapshot. Offline replies settle the wait. */
function resendFallbackBody(config, transcriptStore, room) {
  let snapshot = null;
  try {
    snapshot = transcriptStore.snapshot(room.id, { limit: config.maxSnapshotRecords, maxBytes: config.maxSnapshotBytes });
  } catch (snapshotError) {
    log("resend fallback snapshot read failed; using anchor frame:", room.id, snapshotError.message);
  }
  if (snapshot && Array.isArray(snapshot.items) && (snapshot.items.length || room.online === false)) {
    return snapshotBodyWithFinalFrames(snapshotBodyFrom(snapshot), room);
  }
  return fallbackBody(transcriptStore, room, room.id, false, snapshot);
}

/** One timer per room. Complete the original subscription even when the host
 * goes away before its first reply. Recheck membership after the async wait. */
function restartResend(config, transcriptStore, room) {
  if (!room) return;
  if (room.resendTimer) clearTimeout(room.resendTimer);
  room.resendTimer = null;
  if (!room.resendWaiters?.length) return;
  const finish = () => {
    const waiters = room.resendWaiters;
    cancelResend(room);
    if (!waiters?.length) return;
    const body = resendFallbackBody(config, transcriptStore, room);
    for (const viewer of waiters) {
      if (viewer._room !== room || !room.viewers.has(viewer)) continue;
      send(viewer, snapshotFrame(room, body), config);
      if (!room.online) continue;
      sendCachedTaskList(viewer, room, config);
      sendCachedAgentState(viewer, room, config);
      sendCachedRemoteQueue(viewer, room, config);
      if (room.contentKeyHost) livePreview.request(viewer, room, config);
      else sendCachedAssistant(viewer, room, config, transcriptStore);
      sendCachedTools(viewer, room, config);
      sendCachedToolEnds(viewer, room, config);
      sendCachedAutoRetry(viewer, room, config);
      sendCachedUiPrompt(viewer, room, config);
      sendCachedDialogs(viewer, room, config);
      sendCachedExtStatus(viewer, room, config);
      sendCachedCompaction(viewer, room, config);
    }
  };
  if (!room.online || !room.local) return finish();
  send(room.local, { type: "resend_snapshot", room: room.id }, config);
  room.resendTimer = setTimeout(finish, config.resendSnapshotWaitMs || 3000);
  room.resendTimer.unref();
}

/** Push dialog_gate (O2) to the bridge when viewer count crosses 0 <-> >0 (force=true resends on reconnect). */
function pushDialogGate(room, config, force) {
  if (!room) return;
  const hasViewers = room.viewers.size > 0;
  if (!force && room.dialogGate === hasViewers) return;
  room.dialogGate = hasViewers;
  if (room.local) send(room.local, { type: "dialog_gate", room: room.id, hasViewers }, config);
}

/* ---------------- Turn summary (R3-1 attention recovery channel) ----------------
 * Maintains room.lastTurnEnd in memory as a reload/reconnect seed for RoomTurnTracker, matching notify.js rules
 * (agent_settled finalizes; aborted is ignored; new turn activity clears; no content or titles persisted). */
// Allowlisted recent event types for room.activity (tool_execution_start retains toolName only; no bodies/args)
const LAST_EVENT_TYPES = new Set(["turn_start", "agent_start", "message_update", "tool_execution_start", "compaction_start"]);
// Meaningful pi-side event timestamps (room.eventAt); ignores viewer subscriptions, commands, registration, and disconnects
const EVENT_AT_TYPES = new Set([
  "agent_start", "turn_start", "message_start", "message_end", "tool_execution_start", "tool_execution_end",
  "turn_end", "agent_end", "agent_settled", "turn_stopped", "compaction_start", "compaction_end",
  "auto_retry_start", "dialog_open", "dialog_close", "ui_prompt_start", "remote_message",
]);

/**
 * Observe a host event to maintain room.lastTurnEnd and room.lastEvent.
 * Returns true when lastTurnEnd changed (caller broadcasts room_attention).
 */
function observeRoomTurnEvent(room, event, now = Date.now()) {
  if (!room || !event || typeof event !== "object") return false;
  const type = typeof event.type === "string" ? event.type : "";
  // Inbox ledger (section 1.3): backfill exact tombstone reason for dialog_close (answered/denied -> answered, timeout -> timeout).
  if (type === "dialog_close" && typeof event.dialogId === "string" && room._inboxRef) {
    const closeReason = typeof event.reason === "string" ? event.reason : "";
    const reason = closeReason === "answered" || closeReason === "denied" ? "answered" : (closeReason === "timeout" || event.outcome === "timeout" ? "timeout" : null);
    if (reason) room._inboxRef.store.amendTombReason(room._inboxRef.accountId, `dialog:${room.id}:${event.dialogId}`, reason);
  }
  // A prompt can be acknowledged while it is still in the extension's queue.
  if ((type === "remote_message_failed" || type === "remote_message_delivered" || type === "remote_message_canceled" ||
       type === "remote_message_unknown") && typeof event.cid === "string" && room._scheduleRef) {
    try {
      // local.js replaces the device timestamp at receipt, before any disk or replay batch delay.
      if (type === "remote_message_delivered") room._scheduleRef.engine.noteRemoteDelivered(event.cid, now, room, event.at);
      else if (type === "remote_message_canceled") room._scheduleRef.engine.noteRemoteCanceled(event.cid, now, room, event.at);
      else if (type === "remote_message_unknown") room._scheduleRef.engine.noteRemoteUnknown(event.cid, now, room);
      else room._scheduleRef.engine.noteRemoteFailed(event.cid, typeof event.error === "string" ? event.error : "", now, room);
    } catch {}
  }
  if (LAST_EVENT_TYPES.has(type)) {
    const lastEvent = { type, at: now };
    if (type === "tool_execution_start" && typeof event.toolName === "string" && event.toolName) {
      lastEvent.toolName = event.toolName.slice(0, 64);
    }
    room.lastEvent = lastEvent;
  }
  if (EVENT_AT_TYPES.has(type)) room.eventAt = now;
  const transition = turnTransition(room, event);
  if (room.turnStopped && room.taskList?.tasks.some(item => item.status === "in_progress")) {
    // A checklist is still useful after stopping, but never replay it
    // as running. The original plan stays intact inside Pi.
    room.taskList.tasks = room.taskList.tasks.map(item =>
      item.status === "in_progress" ? { ...item, status: "pending" } : item);
  }
  if (transition === "started" && room.lastTurnEnd) {
    room.lastTurnEnd = null;
    return true;
  }
  if (transition === "silent" || transition === "done" || transition === "error") room.lastEvent = null;
  if (transition !== "done" && transition !== "error") return false;
  room.lastTurnEnd = { kind: transition, at: now };
  return true;
}

/** Broadcast room_attention (room + lastTurnEnd only) to all connections declaring room.attention. */
function broadcastRoomAttention(rooms, room, config) {
  if (!rooms || !room) return;
  if (typeof rooms.syncInboxTurn === "function") rooms.syncInboxTurn(room); // Sync inbox turn entry before broadcasting
  const roomAccount = room.accountId || DEFAULT_ACCOUNT;
  broadcast([...rooms.viewers].filter((viewerConnection) =>
    hasCap(viewerConnection, "room.attention") && viewerConnection._state?.accountId === roomAccount
  ), {
    type: "room_attention",
    room: room.id,
    lastTurnEnd: room.lastTurnEnd ? { kind: room.lastTurnEnd.kind, at: room.lastTurnEnd.at } : null,
  }, config);
}

/* ---------------- Room waiting summary (P9 A: room.dialogs) ----------------
 * Stripped from room_list for older viewers lacking room.dialogs; room_waiting is sent only to declaring clients. */

/** Non-enumerable marker tagging sealed waiting entries (even when titleEnc is
 *  absent/invalid) so roomsViewFor strips answerable for non-crypto.dialog
 *  connections without ever leaking an internal field onto the wire (M-6). */
const SEALED_WAIT_MARK = Symbol("sealed");

/** Compute a room's waiting summary (online rooms only; strips answerable when canAnswer is false). */
function waitingOf(room, canAnswer, canMulti = canAnswer, canSealed = true) {
  if (!room || !room.online) return { waiting: [], waitingPrompt: null };
  const waiting = Object.values(room.dialogs || {}).map((slot) => {
    const waitingEntry = { dialogId: slot.dialogId, kind: slot.kind, startedAt: slot.startedAt };
    // (b+) sealed-form slot (crypto.dialog): the summary carries only the
    // ACK-sealed title's ct string, never a plaintext title (the slot holds
    // none). Without the cap, titleEnc and the entry's answerable are both
    // withheld (downgrade posture, design section 5.2). Sealed-form is the
    // slot's presence marker: a slot whose envelope was invalid holds no
    // payload at all and still derives as sealed here.
    const sealed = !!slot.sealed;
    if (sealed) {
      Object.defineProperty(waitingEntry, SEALED_WAIT_MARK, { value: true, enumerable: false });
      if (canSealed && slot.titleEnc) waitingEntry.titleEnc = slot.titleEnc.ct;
    } else if (slot.title) waitingEntry.title = slot.title;
    if (slot.timeout) waitingEntry.timeout = slot.timeout;
    // Multiselect slots (G3) also require dialog.multiselect to expose answerable
    if ((!sealed || canSealed) && (slot.kind === "multiselect" ? canMulti : canAnswer) && slot.answerable === true) waitingEntry.answerable = true;
    return waitingEntry;
  });
  const uiPrompt = room.uiPrompt;
  let waitingPrompt = null;
  if (!waiting.length && uiPrompt) {
    waitingPrompt = { kind: uiPrompt.kind || "", at: uiPrompt.at || 0 };
    if (uiPrompt.titleEnc) {
      Object.defineProperty(waitingPrompt, SEALED_WAIT_MARK, { value: true, enumerable: false });
      if (canSealed) waitingPrompt.titleEnc = uiPrompt.titleEnc.ct;
    } else {
      waitingPrompt.title = uiPrompt.title || "";
    }
  }
  return { waiting, waitingPrompt };
}

/** Coalesce multiple updates in the same tick and broadcast room_waiting only to connections with room.dialogs. */
function broadcastRoomWaiting(rooms, room, config) {
  if (!rooms || !room) return;
  if (typeof rooms.syncInboxDialogs === "function") rooms.syncInboxDialogs(room); // Sync inbox immediately without waiting for broadcast coalescing
  if (room._waitingScheduled) return;
  room._waitingScheduled = true;
  setImmediate(() => {
    room._waitingScheduled = false;
    const roomAccount = room.accountId || DEFAULT_ACCOUNT;
    for (const viewerConnection of rooms.viewers) {
      if (!hasCap(viewerConnection, "room.dialogs")) continue;
      if (viewerConnection._state?.accountId !== roomAccount) continue;
      send(viewerConnection, { type: "room_waiting", room: room.id, ...waitingOf(room, hasCap(viewerConnection, "dialog.respond"), hasCap(viewerConnection, "dialog.multiselect"), hasCap(viewerConnection, "crypto.dialog")) }, config);
    }
  });
}

/* ---------------- Per-connection capability pruning for room_list entries (P9 A) ----------------
 * Groups connections by capability bitmask so broadcastRoomList computes one pruned copy per distinct mask. */
const ROOM_LIST_CAPS = ["room.attention", "room.dialogs", "dialog.respond", "room.activity", "room.schedule", "dialog.multiselect", "room.storage"];
// Reserve separate bits after the roster mask. Adding a roster feature
// must never make two viewers share an inbox or capability-specific view.
const [ATTENTION, DIALOGS, ANSWER, ACTIVITY, SCHEDULE, MULTI, STORAGE] = ROOM_LIST_CAPS.map((_, i) => 1 << i);
const AUTH_MASK = 1 << ROOM_LIST_CAPS.length;
const CONTENT_MASK = AUTH_MASK << 1;
const DIALOG_MASK = AUTH_MASK << 2;

function roomListCapKey(socket) {
  let capMask = 0;
  for (let capIndex = 0; capIndex < ROOM_LIST_CAPS.length; capIndex++) if (hasCap(socket, ROOM_LIST_CAPS[capIndex])) capMask |= 1 << capIndex;
  return capMask;
}

function roomViewMask(socket) {
  return roomListCapKey(socket)
    | (hasCap(socket, "crypto.content") ? CONTENT_MASK : 0)
    | (hasCap(socket, "crypto.dialog") ? DIALOG_MASK : 0);
}

/** Every viewer needs the registration reference to confirm the exact
 * device they reviewed. Key metadata remains capability-scoped. */
function devicesViewFor(socket, devices) {
  if (hasCap(socket, "crypto.auth")) return devices;
  return (devices || []).map(device => {
    if (!device || !("keyFp" in device || "keyAddedAt" in device)) return device;
    const { keyFp, keyAddedAt, ...out } = device;
    return out;
  });
}

/* ---------------- Phase 4 T-1: honest plaintext-reason derivation ----------------
 * encReason explains WHY a room is not body-encrypted, derived only from
 * facts the relay already holds (the room's enc meta, the device roster, the
 * account ackFp consensus). Pure presentation: nothing here changes room
 * data, migration, or the cryptoPlaintextRooms policy. Classes follow the
 * phase-4 design section 2.5:
 *   sealed       -- the room carries enc meta;
 *   host_keyless -- the host device is on the roster without a registered
 *                   identity key (token-era device: it cannot hold an ACK, so
 *                   its rooms are plaintext by construction);
 *   awaiting_key -- the host is keyed and the account is known to have an
 *                   ACK (the live ackFp consensus, or a sealed room's meta
 *                   on the same account), so this room is migration backlog.
 *                   A room whose migration was attempted and failed is
 *                   indistinguishable from never-attempted backlog with
 *                   relay-side facts alone (migrateRoom is atomic and keeps
 *                   no failure marker), so both surface as awaiting_key;
 *   orphan       -- the host is not on the roster at all, or has not
 *                   attached within config.cryptoOrphanDays (default 30).
 * "no_source" is deliberately NOT derived here: per the design it is known
 * only from the device's migration backlog report (the slice T-2 frame),
 * which does not exist yet. When no class can be determined the field is
 * omitted and the UI keeps its legacy fallback label. */
const DAY_MS = 24 * 60 * 60 * 1000;

function orphanThresholdMsOf(config) {
  const days = config && Number.isSafeInteger(config.cryptoOrphanDays) && config.cryptoOrphanDays > 0 ? config.cryptoOrphanDays : 30;
  return days * DAY_MS;
}

function encReasonOf({ encMeta, host, accountAckKnown, now, orphanThresholdMs }) {
  if (encMeta) return "sealed";
  if (!host) return "orphan";
  const lastAttachAt = Number(host.lastAttachAt) || 0;
  if (!host.online && lastAttachAt > 0 && now - lastAttachAt > orphanThresholdMs) return "orphan";
  if (!host.keyFp) return "host_keyless";
  if (accountAckKnown) return "awaiting_key";
  return undefined;
}

function roomsViewFor(socket, roomList) {
  const key = roomListCapKey(socket);
  // Every v5 viewer needs the encryption flag to choose the transport
  // before sending. Reasons and private content still require support.
  const keepEnc = hasCap(socket, "crypto.content");
  // (b+) titleEnc in waiting entries rides its own cap (crypto.dialog), same
  // outside-the-mask pattern as enc: a connection without it must not learn
  // sealed titles, nor answer sealed dialogs from the summary.
  const keepSealed = hasCap(socket, "crypto.dialog");
  if (key === (1 << ROOM_LIST_CAPS.length) - 1 && keepEnc && keepSealed) return roomList;
  const keepAttention = !!(key & ATTENTION);
  const keepDialogs = !!(key & DIALOGS);
  const keepAnswerable = !!(key & ANSWER);
  const keepActivity = !!(key & ACTIVITY);
  const keepSchedule = !!(key & SCHEDULE);
  const keepMulti = !!(key & MULTI);
  const keepStorage = !!(key & STORAGE);
  return (roomList || []).map((roomEntry) => {
    if (!roomEntry) return roomEntry;
    let out = roomEntry;
    if (!keepEnc && Object.prototype.hasOwnProperty.call(out, "encReason")) {
      if (out === roomEntry) out = { ...roomEntry };
      delete out.encReason;
    }
    if (!keepStorage && (out.writePending || out.writeConflict || out.historyIncomplete || out.receiptState)) {
      if (out === roomEntry) out = { ...roomEntry };
      delete out.historyIncomplete;
      delete out.writeConflict;
      delete out.writePending;
      delete out.receiptState;
    }
    if (!keepAttention && Object.prototype.hasOwnProperty.call(out, "lastTurnEnd")) {
      out = { ...out };
      delete out.lastTurnEnd;
    }
    if (!keepActivity && Object.prototype.hasOwnProperty.call(out, "lastEvent")) {
      if (out === roomEntry) out = { ...roomEntry };
      delete out.lastEvent;
    }
    if (!keepSchedule && Object.prototype.hasOwnProperty.call(out, "schedules")) {
      if (out === roomEntry) out = { ...roomEntry };
      delete out.schedules;
    }
    if (!keepDialogs && (Object.prototype.hasOwnProperty.call(out, "waiting") || Object.prototype.hasOwnProperty.call(out, "waitingPrompt"))) {
      if (out === roomEntry) out = { ...roomEntry };
      delete out.waiting;
      delete out.waitingPrompt;
    }
    // Single-pass waiting filtering (M-6): strip answerable for viewers lacking
    // dialog.respond, dialog.multiselect (on multiselect slots), or crypto.dialog
    // (on ANY sealed slot, whether or not titleEnc is present); also strip titleEnc
    // on sealed waiting entries and waitingPrompt when crypto.dialog is absent.
    if (keepDialogs && Array.isArray(out.waiting)) {
      const needsWaitingPrune = out.waiting.some((waitingEntry) => {
        if (!waitingEntry) return false;
        const isSealed = !!(waitingEntry[SEALED_WAIT_MARK] || waitingEntry.titleEnc || waitingEntry.sealed);
        const stripTitle = !keepSealed && !!waitingEntry.titleEnc;
        const stripAnswerable = Object.prototype.hasOwnProperty.call(waitingEntry, "answerable") && (
          !keepAnswerable ||
          (waitingEntry.kind === "multiselect" && !keepMulti) ||
          (isSealed && !keepSealed)
        );
        return stripTitle || stripAnswerable;
      });
      if (needsWaitingPrune) {
        if (out === roomEntry) out = { ...roomEntry };
        out.waiting = out.waiting.map((waitingEntry) => {
          if (!waitingEntry) return waitingEntry;
          const isSealed = !!(waitingEntry[SEALED_WAIT_MARK] || waitingEntry.titleEnc || waitingEntry.sealed);
          const stripTitle = !keepSealed && !!waitingEntry.titleEnc;
          const stripAnswerable = Object.prototype.hasOwnProperty.call(waitingEntry, "answerable") && (
            !keepAnswerable ||
            (waitingEntry.kind === "multiselect" && !keepMulti) ||
            (isSealed && !keepSealed)
          );
          if (!stripTitle && !stripAnswerable) return waitingEntry;
          const prunedEntry = { ...waitingEntry };
          if (stripTitle) delete prunedEntry.titleEnc;
          if (stripAnswerable) delete prunedEntry.answerable;
          return prunedEntry;
        });
      }
    }
    if (keepDialogs && !keepSealed && out.waitingPrompt && out.waitingPrompt.titleEnc) {
      if (out === roomEntry) out = { ...roomEntry };
      const copy = { ...out.waitingPrompt };
      delete copy.titleEnc;
      out.waitingPrompt = copy;
    }
    return out;
  });
}

/** (b+) per-connection inbox view (crypto.dialog): an entry carrying a
 *  sealed title (titleEnc) loses both titleEnc and its answerable flag for
 *  connections that did not declare the cap; every other entry passes
 *  through untouched (same reference, no copies when nothing is sealed). */
function inboxViewFor(socket, entries) {
  if (hasCap(socket, "crypto.dialog")) return entries;
  if (!Array.isArray(entries) || !entries.some((inboxEntry) => inboxEntry && inboxEntry.titleEnc)) return entries;
  return entries.map((inboxEntry) => {
    if (!inboxEntry || !inboxEntry.titleEnc) return inboxEntry;
    const prunedEntry = { ...inboxEntry };
    delete prunedEntry.titleEnc;
    delete prunedEntry.answerable;
    return prunedEntry;
  });
}

/* ---------------- Rooms ---------------- */
class Rooms {
  constructor(config) {
    this.config = config;
    this.map = new RoomMap();
    const cap = config.snapshotCacheMaxBytes ?? 32 * 1024 * 1024;
    this.snapshotCache = { entries: new Set(), bytes: 0, max: Math.min(cap, config.cacheTotalMaxBytes || Infinity) };
    this.shuttingDown = false;
    this.disposed = false;
    this.viewers = new Set();
    this.rosters = new RosterPublisher(config);
    this.sessionChanges = new SessionChanges();
    this.commandWaiters = new Map(); // wireId -> CommandEntry
    this.dialogAnswerWaiters = new Map(); // aid -> { ws, origId, room, dialogId, timer } (O2 receipt correlation)
    this.dedupe = new Map();         // `${room}|${dedupeKey}` -> CommandEntry
    // Last viewer-set values of the three conversation switches (dialog
    // remote answer / ask_user), account-wide. Settings
    // surfaces present the trio as one global set, so an explicit set
    // applies to every room: viewer.js stamps the value onto all known
    // rooms, and this record covers rooms that register afterwards.
    // Memory only, like the per-room copies: a relay restart resets
    // every switch to the bridge defaults.
    this.accountSwitches = { dialogRemoteAnswer: undefined, askUserEnabled: undefined };
    this.accountSwitchesByAccount = new Map();
    /** @type {(accountId?: string) => ReturnType<typeof import("./devices").buildDeviceList>} */
    this.deviceSnapshot = () => [];
    /** @type {((deviceId: string) => string) | undefined} */
    this.deviceAccountOf = undefined;
    /** @type {(() => Iterable<{readyState: number, _state?: {accountId?: string}, _deviceId: string, _lastDeviceRoster?: string | null}>) | undefined} */
    this.deviceConns = undefined;
    this.deviceCounts = () => ({ online: 0, total: 0, unavailable: false });
    // Phase 4 T-1: account ackFp consensus lookup (acktrack.knownAckFp),
    // injected by server.js like deviceSnapshot; null = no live consensus
    // source, the derivation then relies on sealed-room meta evidence only.
    this.ackFpLookup = null;
    // Process instance id: dedupe lives only in memory, so clients safely retry side-effecting commands only while boot matches
    this.boot = crypto.randomBytes(6).toString("hex");
    // Inbox ledger (design D section 1): injected by server.js via bindInbox
    this.inbox = null;
    this._inboxFlushScheduled = false;
    // Schedule engine (design D section 3): injected by server.js via bindSchedule
    /** @type {import("./schedule").ScheduleEngine | null} */
    this.schedule = null;
    /** @type {import("./receipts").DeliveryReceipts | undefined} */
    this.receipts = undefined;
    /** @type {import("./index").AccountIndex["getSession"] | undefined} */
    this.sessionLookup = undefined;
    /** @type {import("./sessionCleanup").MultiAccountCleanup | undefined} */
    this.cleanup = undefined;
    this._scheduleFlushScheduled = false;
    this._inboxGrace = new Map(); // roomId -> timer for reconciling restored waiting entries
    this.inboxGraceMs = Number.isFinite(config.inboxResyncGraceMs) && config.inboxResyncGraceMs >= 0 ? config.inboxResyncGraceMs : 15000;
  }
  accountSwitchesFor(accountId) {
    const key = typeof accountId === "string" && accountId ? accountId : DEFAULT_ACCOUNT;
    let switches = this.accountSwitchesByAccount.get(key);
    if (!switches) {
      switches = { dialogRemoteAnswer: undefined, askUserEnabled: undefined };
      this.accountSwitchesByAccount.set(key, switches);
    }
    return switches;
  }
  /** Call after client close handlers, which may arm fresh orphan timers.
   * Shutdown is not a session deletion. Leave durable room state intact. */
  dispose() {
    this.disposed = true;
    this.map.clear();
    for (const timer of this._inboxGrace.values()) clearTimeout(timer);
    this._inboxGrace.clear();
    for (const request of this.dialogAnswerWaiters.values()) clearTimeout(request.timer);
    this.dialogAnswerWaiters.clear();
    for (const entry of this.commandWaiters.values()) {
      for (const waiter of entry.waiters) finishWaiter(waiter);
      settleEntry(entry);
    }
    this.commandWaiters.clear();
    this.dedupe.clear();
    this.sessionChanges.clear();
    for (const viewer of this.viewers) this.rosters.forget(viewer);
    this.viewers.clear();
  }
  /** Bind transcript store (used by running-tool catch-up to skip settled toolResults). */
  bindStore(transcriptStore) {
    this._transcriptStore = transcriptStore || null;
    if (!this._transcriptStore) return;
    // Wire directory locator for two-level grouping and legacy migration.
    if (typeof transcriptStore.setLocator === "function") {
      transcriptStore.setLocator((roomId) => this.locateRoom(roomId));
    }
    // Cap-state transitions (80% warning / hard cap) change the room_list
    // flags: rebroadcast so connected viewers see fileWarned/fileCapped
    // without waiting for the next roster change.
    transcriptStore.onCapState = roomId => { this.invalidate(roomId); this.broadcastRoomList(); };
    for (const room of this.map.values()) this._stampStore(room);
  }

  /* ---------------- Inbox ledger (design D section 1) ----------------
   * relay/inbox.js is the single source of truth for metadata-only cross-room notifications, fed by
   * syncInboxDialogs, syncInboxTurn, and dialog_close tombstone backfilling in observeRoomTurnEvent. */

  /** Wire the InboxStore and stamp existing rooms. */
  bindInbox(inboxStore) {
    this.inbox = inboxStore || null;
    if (!this.inbox) return;
    for (const room of this.map.values()) this._stampInboxRef(room);
  }
  _stampInboxRef(room) {
    if (this.inbox && room) room._inboxRef = { store: this.inbox, accountId: room.accountId || DEFAULT_ACCOUNT };
  }
  _inboxAccount(room) {
    return (room && room.accountId) || DEFAULT_ACCOUNT;
  }
  /** Pending inbox snapshot included in auth_result / list_rooms. */
  inboxSnapshot() {
    return this.inbox ? this.inbox.snapshot() : [];
  }
  /** Per-connection inbox snapshot view ((b+), crypto.dialog): sealed-title
   *  entries are stripped for connections without the cap (see inboxViewFor). */
  inboxSnapshotFor(socket) {
    const accountId = socket?._state?.accountId;
    if (!accountId) return [];
    const scoped = this.inboxSnapshot().filter(entry => entry.accountId === accountId);
    return inboxViewFor(socket, scoped);
  }
  /** Dismiss a done/error inbox item (store rejects waiting entries) and broadcast the delta. */
  dismissInbox(accountId, target, seen) {
    const result = this.inbox.dismissChecked(accountId, target, seen);
    if (result.entry) this._afterDismiss(result.entry);
    return result;
  }
  _afterDismiss(gone) {
    if (!gone) return false;
    // A roster snapshot seeds attention after reconnect. Clear only the exact
    // settled turn the user dismissed, keeping newer turns and dialog slots intact.
    if (gone.subkind === "turn") {
      const room = this.peek(gone.roomId);
      if (room?.lastTurnEnd?.at === gone.at && this._inboxAccount(room) === gone.accountId) {
        room.lastTurnEnd = null;
        broadcastRoomAttention(this, room, this.config);
      }
    }
    this._flushInbox();
    return true;
  }
  /** The inbox is one of the three revisioned roster collections.
   * Sending it separately would permit a stale base to undo a dismissal. */
  _flushInbox() {
    if (!this.inbox || this._inboxFlushScheduled) return;
    this._inboxFlushScheduled = true;
    setImmediate(() => {
      this._inboxFlushScheduled = false;
      if (this.disposed || !this.inbox) return;
      if (this.inbox.drainChangesByAccount()?.size) this.broadcastRoomList();
    });
  }
  /** Reconcile live dialog/prompt slots into the inbox ledger, preserving restored entries during grace. */
  syncInboxDialogs(room) {
    // Closing the relay also closes every host socket. The resulting
    // synthetic dialog closes are not answers from the user.
    if (!this.inbox || !room || this.shuttingDown) return;
    const inboxStore = this.inbox;
    const accountId = this._inboxAccount(room);
    this._stampInboxRef(room);
    const liveKeys = new Set();
    if (room.online) {
      const slots = Object.values(room.dialogs || {}).filter((slot) => slot && typeof slot.dialogId === "string" && slot.dialogId);
      let canAnswer = false;
      let canMulti = false;
      for (const viewerConnection of this.viewers) {
        if (viewerConnection._state?.accountId !== accountId) continue;
        if (hasCap(viewerConnection, "dialog.respond")) {
          canAnswer = true;
          if (hasCap(viewerConnection, "dialog.multiselect")) canMulti = true;
        }
      }
      for (const slot of slots) {
        // Room-scoped key: bridge dialogIds are per-process counters
        // (dlg-1, dlg-2, ...), so two rooms can mint the same id; an
        // unscoped account-global key would let them overwrite and
        // tombstone each other.
        const key = `dialog:${room.id}:${slot.dialogId}`;
        liveKeys.add(key);
        inboxStore.upsert({
          key, accountId, roomId: room.id, deviceId: room.deviceId || null,
          kind: "waiting", subkind: "dialog",
          dialogKind: typeof slot.kind === "string" ? slot.kind : undefined,
          title: slot.title || undefined,
          // (b+) sealed slot (crypto.dialog): the ledger carries the title's
          // ct string from the slot's titleEnc, never a plaintext title (the
          // slot holds none); per-connection stripping happens at delivery.
          titleEnc: slot.sealed && slot.titleEnc ? slot.titleEnc.ct : undefined,
          // Multiselect slots (G3) also require dialog.multiselect for answerable
          answerable: (slot.kind === "multiselect" ? canMulti : canAnswer) && slot.answerable === true,
          at: slot.startedAt || Date.now(),
        });
      }
      const uiPrompt = room.uiPrompt;
      if (uiPrompt && !slots.length) {
        const key = `prompt:${room.id}:${uiPrompt.at || 0}`;
        liveKeys.add(key);
        inboxStore.upsert({
          key, accountId, roomId: room.id, deviceId: room.deviceId || null,
          kind: "waiting", subkind: "prompt",
          dialogKind: typeof uiPrompt.kind === "string" ? uiPrompt.kind : undefined,
          title: uiPrompt.titleEnc ? undefined : (uiPrompt.title || undefined),
          titleEnc: uiPrompt.titleEnc ? uiPrompt.titleEnc.ct : undefined,
          at: uiPrompt.at || Date.now(),
        });
      }
    }
    for (const inboxEntry of inboxStore.roomEntries(accountId, room.id)) {
      if (inboxEntry.kind !== "waiting" || liveKeys.has(inboxEntry.key) || inboxEntry._restored) continue;
      inboxStore.remove(accountId, inboxEntry.key, "resolved");
    }
    if (room.online) {
      if (inboxStore.restoredWaitingKeys(accountId, room.id).size) this._armInboxGrace(room);
    } else {
      this._disarmInboxGrace(room.id);
    }
    this._flushInbox();
  }
  /** Reconcile room.lastTurnEnd into the inbox ledger (replace with latest turn entry, or clear when null). */
  syncInboxTurn(room) {
    if (!this.inbox || !room) return;
    this._stampInboxRef(room);
    const accountId = this._inboxAccount(room);
    const turnEnd = room.lastTurnEnd;
    if (turnEnd && (turnEnd.kind === "done" || turnEnd.kind === "error") && Number.isFinite(turnEnd.at)) {
      this.inbox.replaceRoomTurn({
        key: `turn:${room.id}:${turnEnd.at}`, accountId, roomId: room.id, deviceId: room.deviceId || null,
        kind: turnEnd.kind, subkind: "turn", at: turnEnd.at,
      });
    } else if (!turnEnd) {
      this.inbox.clearRoomTurns(accountId, room.id);
    }
    this._flushInbox();
  }
  _armInboxGrace(room) {
    if (this.disposed || this._inboxGrace.has(room.id)) return;
    const timer = setTimeout(() => {
      this._inboxGrace.delete(room.id);
      this._sweepInboxRoom(room.id);
    }, this.inboxGraceMs);
    if (typeof timer.unref === "function") timer.unref();
    this._inboxGrace.set(room.id, timer);
  }
  _disarmInboxGrace(roomId) {
    const timer = this._inboxGrace.get(roomId);
    if (timer) {
      clearTimeout(timer);
      this._inboxGrace.delete(roomId);
    }
  }
  /** Grace expiry / eviction: mark unconfirmed restored waiting entries as stale (section 1.4). */
  _sweepInboxRoom(roomId) {
    if (!this.inbox) return;
    if (this.inbox.sweepRestored(roomId)) this._flushInbox();
  }

  /* ---------------- Schedules (design D section 3) ----------------
   * relay/schedule.js owns timers and persistence; rooms wires host callbacks, attaches _scheduleRef,
   * includes schedules in room_list, broadcasts schedules update, and dispatches due prompts via commandWaiters. */

  /** Wire the ScheduleEngine host callbacks and stamp existing rooms.
   * @param {import("./schedule").ScheduleEngine | null} engine */
  bindSchedule(engine) {
    this.schedule = engine || null;
    if (!this.schedule) return;
    const replayPending = (entry, cid) => this.peek(entry.roomId)?.replays?.events.has(cid) === true;
    this.schedule.bindHost({
      paused: () => this.cleanup?.unavailable === true,
      replayPending,
      lookupReceipt: (entry, cid, batch) => {
        if (replayPending(entry, cid)) return undefined;
        if (!this.receipts || !entry.deviceId) return null;
        const { accountId, deviceId, roomId, createdAt } = entry;
        return this.receipts.lookup({ accountId, deviceId, roomId, createdAt }, cid, batch);
      },
      restoreRoom: entry => this.restoreScheduledRoom(entry),
      peekRoom: (roomId) => this.peek(roomId),
      deliver: (room, entry, fireNo, done) => this.dispatchSchedulePrompt(room, entry, fireNo, done),
      flushInbox: () => this._flushInbox(),
      onDirty: () => this._flushSchedule(),
    });
    for (const room of this.map.values()) this._stampScheduleRef(room);
  }
  // Rebuild only the offline metadata needed to find/cancel an active
  // schedule after restart. Never infer that its device has reconnected.
  /** @param {import("./scheduleRecord").Entry} entry */
  restoreScheduledRoom(entry) {
    if (this.cleanup?.has(entry.accountId, entry.deviceId, entry.roomId)) return null;
    if (!entry.deviceId || !safeId(entry.roomId) || this.disposed) return null;
    const accountId = typeof entry.accountId === "string" ? entry.accountId.trim() : "";
    if (!accountId) return null;
    const existing = this.peek(entry.roomId);
    if (existing) return existing.accountId === accountId ? existing : null;
    let session;
    try { session = this.sessionLookup?.(accountId, entry.deviceId, entry.roomId); }
    catch { return null; }
    if (session?.deleted) return null;
    const room = this.get(entry.roomId, { activity: false });
    room.accountId = accountId;
    room.deviceId = entry.deviceId === UNREGISTERED_DEVICE ? null : entry.deviceId;
    room.cwd = session?.cwd || null;
    room.lastActivity = entry.stateAt || entry.createdAt;
    room.createdAt = entry.createdAt;
    this._stampInboxRef(room);
    this.broadcastRoomList();
    return room;
  }
  /** @param {{_scheduleRef?: {engine: import("./schedule").ScheduleEngine}} | null} room */
  _stampScheduleRef(room) {
    if (this.schedule && room) room._scheduleRef = { engine: this.schedule };
  }
  /** Outbound schedule list for a room (armed + retained terminal entries), or [] when disabled.
   * @param {import("./scheduleRecord").Target | null} room */
  schedulesOf(room) {
    if (!this.schedule || !room) return [];
    return this.schedule.store.listRoom(room.accountId || DEFAULT_ACCOUNT, room.id, undefined, room.deviceId || UNREGISTERED_DEVICE);
  }
  // Schedules contain plaintext. A previously allowed room can be migrated
  // or become read-only between creation and dispatch, including on restart.
  /** @param {string} roomId */
  scheduleBlockReason(roomId) {
    if (this.cleanup?.holdsRoom(roomId)) return { code: "cleanup_pending", error: "The session was removed on the host. Relay cleanup is pending and will retry automatically." };
    if (this.peek(roomId)?.sealing || this._transcriptStore?.encInfo?.(roomId)) {
      return { code: "crypto_required", error: "Plaintext scheduled messages are not supported in encrypted sessions" };
    }
    if ((this.config?.cryptoPlaintextRooms || "allow") !== "allow") {
      return { code: "unsupported", error: "The server policy does not allow scheduling plaintext messages." };
    }
    return null;
  }
  /** schedules.create command surface.
   * @param {string} accountId @param {import("./api/schedules").Creation} rawRequest
   * @returns {import("./api/schedules").CreationReply} */
  createSchedule(accountId, rawRequest) {
    if (!this.schedule) return { code: "unsupported", error: "Scheduled messages are not enabled on this relay" };
    const blocked = this.scheduleBlockReason(rawRequest.roomId);
    if (blocked) return blocked;
    const outcome = this.schedule.create(accountId, rawRequest);
    if ("code" in outcome) return outcome;
    return { entry: scheduleWireOf(outcome.entry) };
  }
  /** @param {string} accountId @param {import("./api/schedules").Creation} request
   * @returns {import("./api/schedules").CreationReply | null | undefined} */
  previousSchedule(accountId, request) {
    const result = this.schedule?.priorCreation(accountId, request);
    if (!result || "code" in result) return result;
    const { deviceId, roomId } = result.entry;
    if (this.sessionLookup?.(accountId, deviceId, roomId)?.deleted) return null;
    return { entry: scheduleWireOf(result.entry) };
  }
  /** schedules.cancel command surface.
   * @param {string} accountId @param {string} id */
  cancelSchedule(accountId, id, stopTimer = false) {
    if (!this.schedule) return null;
    const entry = this.schedule.cancel(accountId, id, undefined, stopTimer);
    if (entry) return "error" in entry ? entry : scheduleWireOf(entry);
    const previous = this.schedule.store.get(accountId, id);
    if (previous?.retireReason === "canceled") {
      if (stopTimer) return scheduleWireOf(previous);
      return { code: "not_found", error: "This pending message has been canceled" };
    }
    return null;
  }
  /** schedules.list command surface.
   * @param {string} accountId @param {string} roomId */
  scheduleList(accountId, roomId) {
    if (!this.schedule) return [];
    return this.schedule.store.listRoom(accountId, roomId);
  }
  /** schedules.text command surface: one entry's full text on demand, answered
   *  to the requesting viewer only (room lists carry just a preview).
   * @param {string} accountId @param {string} id */
  scheduleText(accountId, id) {
    if (!this.schedule) return null;
    return this.schedule.textOf(accountId, id);
  }
  /** Drain dirty rooms and broadcast schedules update only to connections declaring room.schedule. */
  _flushSchedule() {
    if (!this.schedule?.store.hasDirtyRooms || this._scheduleFlushScheduled) return;
    this._scheduleFlushScheduled = true;
    setImmediate(() => {
      this._scheduleFlushScheduled = false;
      if (this.disposed) return;
      if (!this.schedule) return;
      const store = this.schedule.store;
      const dirty = store.drainDirtyRooms();
      if (!dirty.length || !this.viewers.size) return;
      const watching = new Map();
      for (const viewer of this.viewers) {
        if (viewer.readyState !== 1 || !hasCap(viewer, "room.schedule")) continue;
        const account = viewer._state?.accountId;
        if (!account) continue;
        const group = watching.get(account);
        if (group) group.push(viewer);
        else watching.set(account, [viewer]);
      }
      for (const key of dirty) {
        const sep = key.indexOf("|");
        const accountId = key.slice(0, sep);
        const recipients = watching.get(accountId);
        if (!recipients) continue;
        const roomId = key.slice(sep + 1);
        let data;
        try {
          data = changedSchedules(this, accountId, roomId);
        } catch {
          store.deferRoomUpdate(key);
          continue;
        }
        if (data && "barrier" in data) {
          store.afterCommit(key, data.barrier, () => this._flushSchedule());
        } else if (scheduleUpdate.is(data)) {
          broadcast(recipients, { type: "update", op: "schedules", data }, this.config);
        }
      }
    });
  }
  /**
   * Deliver a due scheduled prompt via commandWaiters using a socketless placeholder waiter (ws:null).
   * Timeout, disconnect, or send failure settles as unconfirmed delivery failure.
   */
  dispatchSchedulePrompt(room, entry, fireNo, done) {
    const local = room && room.local;
    if (!local || local.readyState !== 1) {
      done({ ok: false, error: "Host is not connected; message could not be delivered" });
      return;
    }
    const blocked = this.scheduleBlockReason(room.id);
    if (blocked) {
      done({ ok: false, error: blocked.error });
      return;
    }
    const commandArgs = {
      message: entry.text,
      streamingBehavior: entry.segment === "follow_up" ? "followUp" : "steer",
      cid: scheduleCid(entry, fireNo),
    };
    const timeoutMs = commandTimeoutMs("prompt", commandArgs, this.config.harnessStartTimeoutMs);
    const wireId = "w_" + crypto.randomBytes(8).toString("hex");
    let finished = false;
    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      done(outcome);
    };
    const commandEntry = {
      wireId, room, command: "prompt", local, timeoutMs,
      waiters: [], done: false, result: null, at: Date.now(), key: null,
      onResult: result => {
        // A host timeout can leave the handler running. A bare positive
        // acknowledgement also says nothing about injection into Pi.
        if (result?.ok) {
          const confirmed = result.data?.disposition === "delivered";
          finish({ ok: true, pending: !confirmed, confirmed });
        } else {
          const unknown = result?.code === "timeout" || result?.code === "result_unknown";
          finish({ ok: false, unknown, error: result?.error || "Local execution failed" });
        }
      },
      onSettle: () => finish({ ok: false, unknown: true, error: "Delivery not confirmed (host did not acknowledge or connection closed)" }),
    };
    const placeholderWaiter = { ws: null, origId: null, timer: null };
    commandEntry.waiters.push(placeholderWaiter);
    armWaiter(this, commandEntry, placeholderWaiter, this.config);
    this.commandWaiters.set(wireId, commandEntry);
    const sent = send(local, { type: "command", id: wireId, command: "prompt", args: commandArgs, timeoutMs, room: room.id }, this.config);
    if (!sent) {
      finishWaiter(placeholderWaiter);
      commandEntry.waiters = [];
      this.commandWaiters.delete(wireId);
      finish({ ok: false, error: "Host is not connected; message could not be delivered" });
      settleEntry(commandEntry);
    }
  }

  /** Room locator for store directory grouping: prefers live registry, falls back to device session index, else null. */
  locateRoom(roomId) {
    const room = this.map.get(roomId);
    if (room && (room.deviceId || room.cwd)) return { deviceId: room.deviceId || null, cwd: room.cwd || null };
    if (this.sessionLookup && typeof this.deviceSnapshot === "function") {
      let deviceRecords = [];
      try { deviceRecords = this.deviceSnapshot(); } catch {}
      for (const deviceRecord of deviceRecords) {
        if (!deviceRecord || !deviceRecord.id) continue;
        let session = null;
        try { session = this.sessionLookup(deviceRecord.accountId || DEFAULT_ACCOUNT, deviceRecord.id, roomId); } catch {}
        if (session) return { deviceId: deviceRecord.id, cwd: session.cwd || null };
      }
    }
    return null;
  }
  _stampStore(room) {
    if (room && this._transcriptStore && !room.store) room.store = this._transcriptStore;
  }
  get(roomId, options) {
    let room = this.map.get(roomId);
    if (room) {
      // D-4: registration passes { activity: false } -- re-registering a
      // room must not renew its idle-eviction clock, or every attach
      // restart would keep the room's stale siblings alive forever. The
      // clock restarts when the session actually ends (the offline paths
      // in local.js stamp it) and on real traffic (touch / event paths).
      if (!options || options.activity !== false) room.lastActivity = Date.now();
      this._stampStore(room);
      if (this.inbox && !room._inboxRef) this._stampInboxRef(room);
      if (this.schedule && !room._scheduleRef) this._stampScheduleRef(room);
      return room;
    }
    room = {
      id: roomId,
      label: null,
      cwd: null,
      local: null,
      lastLocal: null,
      viewers: new Set(),
      snap: null,
      busy: false,
      online: false,
      epoch: 0,
      instance: null,
      generation: 0,
      lastActivity: Date.now(),
      // D (U1): immutable shell creation stamp, exposed on list entries
      // so the UI can tell apart same-folder unnamed live rooms.
      // Display only -- never an eviction or ordering input (the D-4
      // lesson: registration/activity clocks must not be mixed).
      createdAt: Date.now(),
      // E1: recent delivery finals for this room (cid -> {disposition,
      // at}), bounded by count and TTL; see recordFinalFrame above.
      finalFrames: null,
      // D-4 observability only: when this shell last completed a
      // room_register. Never used as an eviction input (lastActivity is).
      lastRegisterAt: null,
      accountId: DEFAULT_ACCOUNT,
      deviceId: null,
      deviceName: null,
      platform: null,
      resendTimer: null,
      resendWaiters: null,
      remoteQueue: null,
      agentState: null,
      // Attention recovery summary (R3-1): {kind:"done"|"error",at} or null; transient per-turn fields follow
      lastTurnEnd: null,
      turnOutcome: null,
      turnSettled: false,
      // True if latest turn was stopped by user (cleared on next run start)
      turnStopped: false,
      // Recent event summary (design D section 2.3): {type, toolName?, at} or null
      lastEvent: null,
      // Timestamp of latest meaningful pi event (EVENT_AT_TYPES); 0 until first event (in-memory only)
      eventAt: 0,
    };
    this._stampStore(room);
    this._stampInboxRef(room);
    this._stampScheduleRef(room);
    this.map.set(roomId, room);
    return room;
  }
  /** Read-only lookup without creating or refreshing lastActivity (used by sweeps). */
  peek(roomId) {
    if (!roomId) return null;
    return this.map.get(roomId) || null;
  }
  touch(room) {
    if (room) room.lastActivity = Date.now();
    return room;
  }
  /** TTL-cached full snapshot body (busy is sampled fresh per send); returns truncated empty fallback on error. */
  snapshotBody(roomId, build) {
    const room = this.get(roomId);
    const now = Date.now();
    const cache = this.snapshotCache;
    if (room.snap && room.snap.at + this.config.snapshotCacheTtlMs > now) {
      if (cache.entries.delete(room)) cache.entries.add(room);
      return room.snap.body;
    }
    releaseSnapshot(room);
    let body;
    try {
      // E1: full snapshots assembled here carry the room's in-TTL
      // delivery finals (see snapshotBodyWithFinalFrames).
      body = snapshotBodyWithFinalFrames(build(), room);
    } catch (buildError) {
      log("snapshot assembly failed; returning truncated empty snapshot:", roomId, buildError.message);
      return this._fallbackSnapshotBody(roomId);
    }
    const bytes = Buffer.byteLength(body);
    if (!cache.max || bytes > cache.max || this.disposed) return body;
    while (cache.bytes + bytes > cache.max && cache.entries.size) {
      releaseSnapshot(cache.entries.values().next().value);
    }
    const timer = setTimeout(() => {
      if (room.snap?.timer === timer) releaseSnapshot(room);
    }, this.config.snapshotCacheTtlMs);
    timer.unref();
    cache.bytes += bytes;
    cache.entries.add(room);
    room.snap = { at: now, body, timer, bytes, cache };
    return body;
  }
  /** Fallback body preserving real anchors when available so clients do not trigger unnecessary resubscribes. */
  _fallbackSnapshotBody(roomId) {
    return fallbackBody(this._transcriptStore, this.map.get(roomId), roomId, true);
  }
  invalidate(roomId) {
    const room = this.map.get(roomId);
    releaseSnapshot(room);
  }
  /** Only the public roster and its aggregate counts use this predicate.
   * Eviction has additional persistence and teardown requirements.
   * @param {{id: string, accountId?: string, deviceId?: string | null, sealing?: boolean, online?: boolean, viewers: {size: number}, lastActivity?: number}} room
   * @param {number} cutoff
   * @param {boolean} includeOffline
   */
  _listed(room, cutoff, includeOffline) {
    if (room.sealing || this.cleanup?.has(room.accountId || DEFAULT_ACCOUNT, room.deviceId || UNREGISTERED_DEVICE, room.id)) return false;
    if (room.online) return true;
    if (!includeOffline) return false;
    if (!room.viewers.size && (room.lastActivity || 0) < cutoff) return this.shellHasArmedSchedule(room);
    return true;
  }
  /** A health probe needs neither the full row nor its sorted position. */
  listedCounts() {
    const cutoff = Date.now() - this.config.roomIdleEvictMs;
    let total = 0, online = 0;
    for (const room of this.map.values()) {
      if (!this._listed(room, cutoff, true)) continue;
      total++;
      if (room.online) online++;
    }
    return { online, total };
  }
  /** Lookups are scoped to this synchronous list only. Catalogs validate
   * file identity and project grants again on the next list. Group all
   * requests before opening handles so alternating devices cannot thrash
   * the bounded catalog pool. */
  _attachSessions(facts) {
    if (!this.sessionBatchLookup && !this.sessionLookup) return;
    const batches = new Map();
    for (const fact of facts) {
      const { room } = fact;
      const account = room.accountId || DEFAULT_ACCOUNT;
      const device = room.deviceId || UNREGISTERED_DEVICE;
      if (!this.sessionBatchLookup) {
        fact.session = this.sessionLookup(account, device, room.id);
        continue;
      }
      const key = `${account}\0${device}`;
      let batch = batches.get(key);
      if (!batch) {
        batch = { account, device, items: [] };
        batches.set(key, batch);
      }
      batch.items.push(fact);
    }
    for (const { account, device, items } of batches.values()) {
      const sessions = this.sessionBatchLookup(account, device, items.map(fact => fact.room.id));
      for (const fact of items) fact.session = sessions.get(fact.room.id) ?? null;
    }
  }
  /** List online rooms plus retained offline rooms (with lastActivity so UI can pick the latest per cwd). */
  list({ includeOffline = true, scopes = null } = {}) {
    const cutoff = Date.now() - this.config.roomIdleEvictMs;
    const now = Date.now();
    // Phase 4 T-1: the encReason derivation needs the host roster and the
    // per-account ACK evidence for the whole list, so entries are assembled
    // in two passes (facts first, entries second). The roster snapshot is
    // the same buildDeviceList output the broadcast attaches as `devices`.
    const hostsByAccount = new Map();
    const hostFor = (accountId, deviceId) => {
      let hosts = hostsByAccount.get(accountId);
      if (!hosts) {
        hosts = new Map();
        try {
          const devices = scopes?.get(accountId)?.devices ?? this.deviceSnapshot(accountId);
          for (const deviceRecord of devices) {
            if (deviceRecord && deviceRecord.id) hosts.set(String(deviceRecord.id), deviceRecord);
          }
        } catch {}
        hostsByAccount.set(accountId, hosts);
      }
      return hosts.get(String(deviceId));
    };
    const orphanThresholdMs = orphanThresholdMsOf(this.config);
    const metaAckAccounts = new Set();
    const facts = [];
    for (const room of this.map.values()) {
      const scope = scopes?.get(room.accountId || DEFAULT_ACCOUNT);
      if (scopes && !scope) continue;
      if (scope?.onlyDevices && !scope.onlyDevices.has(String(room.deviceId || UNREGISTERED_DEVICE))) continue;
      if (!this._listed(room, cutoff, includeOffline)) continue;
      const encMeta = this._transcriptStore && typeof this._transcriptStore.encInfo === "function"
        ? this._transcriptStore.encInfo(room.id)
        : null;
      if (encMeta && encMeta.ackFp) metaAckAccounts.add(room.accountId || DEFAULT_ACCOUNT);
      // Transcript cap state (sparse; null when the store has nothing to
      // report). Presentation only, like enc/encReason: no cap gating, old
      // viewers simply ignore the unknown fields.
      const capInfo = this._transcriptStore && typeof this._transcriptStore.capInfo === "function"
        ? this._transcriptStore.capInfo(room.id)
        : null;
      facts.push({ room, session: null, encMeta, capInfo, mask: scope?.mask ?? -1 });
    }
    this._attachSessions(facts);
    const ackKnownCache = new Map();
    const accountAckKnown = (accountId) => {
      if (!ackKnownCache.has(accountId)) {
        let known = metaAckAccounts.has(accountId);
        if (!known && typeof this.ackFpLookup === "function") {
          try { known = !!this.ackFpLookup(accountId); } catch {}
        }
        ackKnownCache.set(accountId, known);
      }
      return ackKnownCache.get(accountId);
    };
    const out = facts.map(({ room, session, encMeta, capInfo, mask }) => {
      const accountId = room.accountId || DEFAULT_ACCOUNT;
      const deviceId = room.deviceId || UNREGISTERED_DEVICE;
      const entry = {
        id: room.id,
        accountId,
        deviceId,
        label: room.label,
        ...((session?.deleted ? session.updatedAt : session?.clearedAt) > 0
          ? { clearedAt: Math.trunc(session.deleted ? session.updatedAt : session.clearedAt) } : {}),
        // Prefer live extension-declared session name when online; fall back to index (label is not a session name)
        name: (room.online && room.sessionName) || (session && session.name ? session.name : null),
        // Crypto Phase 3: a sealed preview envelope stored on the index row
        // is served inside firstMessage -- the form the web room parser
        // reads (firstMessageEncOf); plaintext rows are unchanged.
        firstMessage: session && session.firstMessage ? session.firstMessage : (session && session.firstMessageEnc ? session.firstMessageEnc : null),
        cwd: room.cwd || "",
        online: room.online,
        ...(room.online && room.launchId ? { launchId: room.launchId } : {}),
        // Match snapshot/room_state: offline rooms never report busy.
        busy: !!(room.online && room.busy),
        viewers: room.viewers.size,
        lastActivity: room.lastActivity || 0,
        // D (U1): immutable creation stamp (see the factory note in
        // get()). Presentation only: not cap-stripped in roomsViewFor
        // and never fed to any eviction or ordering decision.
        createdAt: room.createdAt || 0,
        // Latest meaningful pi event timestamp (distinct from lastActivity eviction clock)
        eventAt: room.eventAt || 0,
      };
      // Materialize only details requested somewhere in this account.
      // roomsViewFor still applies each recipient's capabilities below.
      if (mask & ATTENTION) entry.lastTurnEnd = room.lastTurnEnd ? { kind: room.lastTurnEnd.kind, at: room.lastTurnEnd.at } : null;
      if (mask & ACTIVITY) entry.lastEvent = room.lastEvent ? { ...room.lastEvent } : null;
      if (mask & DIALOGS) {
        const { waiting, waitingPrompt } = waitingOf(room, true);
        entry.waiting = waiting;
        entry.waitingPrompt = waitingPrompt;
      }
      if (mask & SCHEDULE) entry.schedules = this.schedulesOf(room);
      entry.enc = encMeta ? 1 : 0;
      if (encMeta || room.contentKeyHost || this.deviceProtectsFiles?.(deviceId)) entry.requiresSealedContent = true;
      // Phase 4 T-1: honest plaintext reason (design section 2.5). Present
      // only in the raw list and stripped with enc by roomsViewFor; omitted
      // entirely when no class can be determined from relay-side facts.
      if (mask & CONTENT_MASK) {
        const encReason = encReasonOf({
          encMeta,
          host: hostFor(accountId, deviceId),
          accountAckKnown: accountAckKnown(accountId),
          now,
          orphanThresholdMs,
        });
        if (encReason !== undefined) entry.encReason = encReason;
      }
      // Transcript cap flags (sparse: only the facts that hold are sent, so
      // rooms nowhere near the cap keep their exact previous entry shape).
      if (capInfo) {
        if (mask & STORAGE) {
          if (capInfo.historyIncomplete) entry.historyIncomplete = true;
          if (capInfo.writeConflict) entry.writeConflict = true;
          if (capInfo.writePending) entry.writePending = true;
        }
        if (capInfo.capped) entry.fileCapped = true;
        if (capInfo.warned) entry.fileWarned = true;
        if (capInfo.dropped > 0) entry.dropped = capInfo.dropped;
      }
      const receiptState = (mask & STORAGE) && this.receipts?.stateFor(room);
      if (receiptState) entry.receiptState = receiptState;
      // Also sparse: turnStopped flag and extension-reported piVersion
      if (room.online && room.turnStopped) entry.turnStopped = true;
      if (room.online && room.hostRevision) entry.hostRevision = room.hostRevision;
      if (room.online && room.piVersion) entry.piVersion = room.piVersion;
      return entry;
    });
    return out.sort((left, right) => Number(right.online) - Number(left.online) || left.id.localeCompare(right.id));
  }
  /** Login and explicit reads use a single device generation for both
   * the room metadata and the device rows sent to the viewer. */
  rosterFor(socket) {
    const accountId = socket?._state?.accountId;
    if (!accountId) return { rooms: [], devices: [] };
    const devices = this.deviceSnapshot(accountId);
    const scopes = new Map([[accountId, { devices, mask: roomViewMask(socket) }]]);
    return { rooms: roomsViewFor(socket, this.list({ scopes })), devices: devicesViewFor(socket, devices) };
  }
  listFor(socket) {
    return this.rosterFor(socket).rooms;
  }
  _rosterScopes() {
    const scopes = new Map();
    const forAccount = (accountId) => {
      let scope = scopes.get(accountId);
      if (!scope) {
        scope = { groups: new Map(), windows: new Map(), rooms: [], devices: [], mask: 0 };
        scopes.set(accountId, scope);
      }
      return scope;
    };
    for (const socket of this.viewers) {
      const accountId = socket._state?.accountId;
      if (!accountId || socket.readyState !== 1) continue;
      const scope = forAccount(accountId);
      const mask = roomViewMask(socket);
      scope.mask |= mask;
      const key = mask | (hasCap(socket, "crypto.auth") ? AUTH_MASK : 0);
      if (!scope.groups.has(key)) scope.groups.set(key, []);
      scope.groups.get(key).push(socket);
    }
    for (const socket of this.deviceConns?.() ?? []) {
      if (socket?.readyState !== 1) continue;
      const accountId = socket._state?.accountId || this.deviceAccountOf?.(socket._deviceId);
      if (!accountId) continue;
      const { windows } = forAccount(accountId);
      const id = String(socket._deviceId || "");
      if (!windows.has(id)) windows.set(id, []);
      windows.get(id).push(socket);
    }
    for (const [accountId, scope] of scopes) {
      if (!scope.groups.size) scope.onlyDevices = scope.windows;
      try { scope.devices = this.deviceSnapshot(accountId); }
      catch (error) { log("device snapshot error:", error.message); }
    }
    return scopes;
  }
  _publishRoster(scope, inbox) {
    const views = new Map();
    const viewFor = (mask, socket) => {
      if (!views.has(mask)) views.set(mask, roomsViewFor(socket, scope.rooms));
      return views.get(mask);
    };
    let bareDevices;
    const withoutKeys = () => bareDevices ??= devicesViewFor(null, scope.devices);
    for (const [key, connections] of scope.groups) {
      const sample = connections[0];
      this.rosters.publish(connections, {
        devices: key & AUTH_MASK ? scope.devices : withoutKeys(),
        rooms: viewFor(key & ~AUTH_MASK, sample),
        inbox: inboxViewFor(sample, inbox),
        cleanupPending: !!this.cleanup?.pending.size,
      });
    }
    if (!scope.windows.size) return;
    const frames = roomListsByDevice(scope.windows.keys(), withoutKeys(), viewFor(0, null));
    for (const [id, frame] of frames) {
      // Process correlation belongs to the owning device only. Never
      // mutate a row shared with a viewer or another device window.
      frame.rooms = frame.rooms.map(row => {
        const hostInstance = row.online && this.map.get(row.id)?.hostInstance;
        return hostInstance ? { ...row, hostInstance } : row;
      });
      const payload = JSON.stringify(frame);
      // Keep a bounded comparison value even when the full roster is
      // too large to retain. A digest cannot equal a JSON object.
      const stamp = payload.length <= 256 * 1024 ? payload : crypto.hash("sha256", payload, "base64");
      for (const socket of scope.windows.get(id)) {
        if (stamp === socket._lastDeviceRoster) continue;
        if (send(socket, payload, this.config)) socket._lastDeviceRoster = stamp;
      }
    }
  }
  broadcastRoomList() {
    // Coalesce burst triggers and use the peers still open at delivery.
    if (this._roomListScheduled) return;
    this._roomListScheduled = true;
    setImmediate(() => {
      this._roomListScheduled = false;
      if (this.disposed) return;
      const scopes = this._rosterScopes();
      if (!scopes.size) return;
      for (const row of this.list({ scopes })) scopes.get(row.accountId).rooms.push(row);
      let inbox;
      for (const [accountId, scope] of scopes) {
        const items = scope.groups.size ? (inbox ??= this.inboxSnapshot()).filter(row => row.accountId === accountId) : [];
        this._publishRoster(scope, items);
      }
    });
  }
  /* ---------------- D-4: registry hygiene (shell reaping) ----------------
   * A "shell" is a Rooms entry with no live local, no viewer and nothing
   * worth keeping. Attach re-registrations mint a fresh shell per restart
   * (new room id, same device + cwd), and before D-4 nothing ever removed
   * the old ones: registration renewed lastActivity via get(), so the
   * idle evictor never fired, and the registry grew by a handful of
   * shells per re-registration. Reaping a shell only removes the
   * in-memory registry entry and its inbox/schedule bookkeeping; stored
   * transcripts on disk and in the store are never touched. */

  /** True when the room has stored content worth keeping the shell for:
   *  messages in the store, an index still in flight over a real file, or
   *  a transcript file on disk the store has not loaded yet. With no
   *  store bound there is nothing stored, so the answer is false. */
  shellHasTranscript(room) {
    const transcriptStore = this._transcriptStore;
    if (!transcriptStore || !room) return false;
    try {
      if (typeof transcriptStore.info === "function") {
        const storeInfo = transcriptStore.info(room.id);
        if (storeInfo && (storeInfo.indexing || (storeInfo.msgCount || 0) > 0)) return true;
        if (storeInfo && storeInfo.exists) return false;
      }
      // No store record: fall back to the on-disk existence probe.
      if (typeof transcriptStore.exists === "function") return !!transcriptStore.exists(room.id);
    } catch {}
    return false;
  }

  /** True when an unanswered dialog is attached to the room: a live slot
   *  on the room object, or a waiting entry in the inbox ledger. */
  shellHasPendingDialog(room) {
    if (!room) return false;
    if (room.dialogs && Object.keys(room.dialogs).length) return true;
    if (room.uiPrompt) return true;
    if (this.inbox && typeof this.inbox.roomEntries === "function") {
      try {
        const entries = this.inbox.roomEntries(room.accountId || DEFAULT_ACCOUNT, room.id);
        if (entries && entries.some((inboxEntry) => inboxEntry && inboxEntry.kind === "waiting")) return true;
      } catch {}
    }
    return false;
  }

  /** Retain rooms with active timers or a delivery the user still needs to verify. */
  shellHasArmedSchedule(room) {
    if (!room || !this.schedule || !this.schedule.store) return false;
    try {
      if (this.inbox?.hasScheduleAlert?.(room.accountId || DEFAULT_ACCOUNT, room.id, room.deviceId || UNREGISTERED_DEVICE)) return true;
      if (this.schedule.store.keepsRoom) return this.schedule.store.keepsRoom(room);
      const armed = this.schedule.store.armedOfRoom(room.id);
      return !!(armed && armed.length);
    } catch {
      return false;
    }
  }

  /** A shell may be reaped only when nothing live or stored hangs off it. */
  shellReapable(room) {
    if (!room || room.online || room.local) return false;
    if (room.viewers && room.viewers.size) return false;
    if (this.shellHasTranscript(room)) return false;
    if (this.shellHasPendingDialog(room)) return false;
    if (this.shellHasArmedSchedule(room)) return false;
    return true;
  }

  hasFinal(room, cid, now = Date.now()) {
    const result = room?.finalFrames?.get(cid);
    return !!result && now - result.at < FINAL_FRAMES_TTL_MS;
  }

  /** A viewer may have subscribed while disk reads were unavailable. Reconcile
   * that tab without replacing a live transcript or repeating a failure alert. */
  acknowledgeReceipts(roomId, table, acks) {
    const room = this.peek(roomId);
    if (!room || room.finalFrames !== table || !hasCap(room.local, "msg.receipts")) return;
    for (const [cid, eventType] of acks) {
      const final = table.get(cid);
      if (final && eventType === "remote_message_" + final.disposition) {
        send(room.local, { type: "message_receipt", room: roomId, cid, eventType }, this.config);
      }
    }
  }

  attachReceipts(room) {
    if (!this.receipts?.attach(room)) return;
    this.invalidate(room.id);
    this._settleRestored(room, room.finalFrames, finalFramesOf(room));
  }

  _settleRestored(room, table, frames) {
    if (!frames.length) return;
    const { id, accountId, deviceId } = room;
    const current = () => this.peek(id) === room && room.accountId === accountId && room.deviceId === deviceId &&
      room.finalFrames === table && this.receipts?.isCurrent(room, table) && !this.cleanup?.holdsRoom(id);
    const settled = frames.filter(frame => frame.disposition !== "unknown");
    if (settled.length) room.store?.settleRestored(id, new Set(settled.map(frame => frame.cid)), current);
  }

  recoveredReceipts(roomId, table, finalFrames) {
    const room = this.peek(roomId);
    if (!room || room.finalFrames !== table) return;
    this.invalidate(roomId);
    if (!finalFrames.length) return;
    this._settleRestored(room, table, finalFrames);
    // Every protocol 5 viewer tracks message IDs, including a tab
    // that joined while the transcript volume was temporarily offline.
    if (room.viewers.size) broadcast(room.viewers, { type: "delivery_receipts", room: roomId, finalFrames }, this.config);
  }

  /** Persist before fan-out so a viewer can miss the live event and
   * still reconcile its local outbox even across a relay restart. */
  rememberFinal(room, cid, disposition, at) {
    if (!recordFinalFrame(room, cid, disposition, at)) return;
    this.invalidate(room.id);
    this.receipts?.save(room, cid);
  }

  rememberReplays(room, events) {
    for (const event of events) {
      recordFinalFrame(room, event.cid, event.type.slice("remote_message_".length), event.at);
    }
    this.invalidate(room.id);
    this.receipts?.save(room);
  }

  /** Called after device deletion and index tombstoning, not when a host merely disconnects. */
  purgeSessionState(accountId, deviceId, ids) {
    const receiptsSaved = this.receipts?.remove(accountId, deviceId, ids) !== false;
    for (const id of ids) this._disarmInboxGrace(id);
    const matches = (entry) => ids.has(entry.roomId) && (!entry.deviceId || entry.deviceId === deviceId);
    if (this.inbox?.purgeSessions(accountId, matches)) this._flushInbox();
    if (this.schedule?.store.purgeSessions(accountId, matches)) this._flushSchedule();
    return receiptsSaved && this.inbox?.saved?.(accountId) !== false && this.schedule?.store.saved?.(accountId) !== false;
  }

  /** Remove one shell from the registry with the full teardown every
   *  removal path needs: timers (via RoomMap.delete), inbox grace,
   *  restored waiting entries, leftover turn entries, armed schedules.
   *  Returns true when the room was present and removed. */
  reapShell(roomId) {
    const room = this.map.get(roomId);
    if (!room) return false;
    // RoomMap.delete matches the close path: cancels resend / snapshot timers.
    this.map.delete(roomId);
    let swept = 0;
    // The room is gone from memory, so no resend can ever confirm its
    // restored waiting entries: mark them stale (design section 1.4)
    // instead of leaving them hanging in the inbox forever.
    this._disarmInboxGrace(roomId);
    if (this.inbox) {
      swept += this.inbox.sweepRestored(roomId) || 0;
      // Turn entries keyed to a gone room can never settle either; the
      // pre-D-4 eviction path forgot them and they accumulated forever.
      if (typeof this.inbox.clearRoomTurns === "function") {
        swept += this.inbox.clearRoomTurns(room.accountId || DEFAULT_ACCOUNT, roomId) || 0;
      }
    }
    // Armed schedules retire with the room (session_ended): there is
    // nowhere left to deliver them (design section 3.5).
    if (this.schedule) this.schedule.retireRoom(roomId, undefined, room);
    if (swept) this._flushInbox();
    return true;
  }

  /** Registration-time supersede: a device that just registered a live
   *  room leaves behind earlier shells for the same device + workspace
   *  (every attach restart mints one). Reap those that are empty right
   *  away instead of waiting out the idle window, so N re-registrations
   *  keep the registry bounded. Live, watched, stored, dialog-pending
   *  and schedule-armed shells are all preserved by shellReapable. */
  supersedeStaleShells(liveRoom) {
    if (!liveRoom || !liveRoom.deviceId || !liveRoom.cwd) return 0;
    const cwd = String(liveRoom.cwd).trim();
    if (!cwd) return 0;
    let reaped = 0;
    for (const room of [...this.map.values()]) {
      if (room === liveRoom || room.id === liveRoom.id) continue;
      if (!room.deviceId || room.deviceId !== liveRoom.deviceId) continue;
      if (!room.cwd || String(room.cwd).trim() !== cwd) continue;
      if (!this.shellReapable(room)) continue;
      if (this.reapShell(room.id)) reaped++;
    }
    return reaped;
  }

  /** Evict offline, unviewed rooms idle past roomIdleEvictMs (stored files remain intact on disk). */
  evictIdle() {
    const cutoff = Date.now() - this.config.roomIdleEvictMs;
    let reaped = 0;
    for (const [roomId, room] of this.map) {
      if (room.online || room.local || room.viewers.size || room.lastActivity > cutoff) continue;
      if (this.shellHasArmedSchedule(room)) continue;
      if (this.reapShell(roomId)) reaped++;
    }
    return reaped;
  }
}

/** Droppable streaming event types: losing a delta only skips an intermediate visual frame. */
const DROPPABLE_LOCAL_EVENTS = new Set([
  "message_update",
  "tool_execution_update",
  "bash_execution_update",
  "provider_stream_event",
]);

/** Per-image base64 cap before replacing with an omitted placeholder. */
const IMAGE_MAX_CHARS = 128 * 1024;
/** Total base64 budget per event/snapshot/reply (leaves 64 KiB headroom under default 256 KiB viewer frame cap). */
const IMAGE_TOTAL_MAX_CHARS = 192 * 1024;

/** Omit an image block in place when it exceeds the single-image cap or remaining batch budget. */
function omitImageIfNeeded(imageBlock, budget) {
  const chars = imageBlock.data.length;
  if (chars <= IMAGE_MAX_CHARS && budget.total + chars <= IMAGE_TOTAL_MAX_CHARS) {
    budget.total += chars;
    return false;
  }
  imageBlock.omittedBytes = Math.floor((chars * 3) / 4);
  imageBlock.data = "";
  imageBlock.omitted = true;
  return true;
}

/** Downsize oversized ImageContent blocks in place across an event/message tree using an explicit stack
 *  (must run before store.record so disk matches live traffic). */
function shrinkImagesDeep(root) {
  if (!root || typeof root !== "object") return 0;
  const budget = { total: 0 };
  const seen = new WeakSet(); // Prevent double-counting cyclic or shared references
  const stack = [root];
  let omittedCount = 0;
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      // Push in reverse so array items are processed in forward order (budget is first-come, first-served)
      for (let index = node.length - 1; index >= 0; index--) {
        const child = node[index];
        if (child && typeof child === "object") stack.push(child);
      }
      continue;
    }
    if (node.type === "image" && typeof node.data === "string" && omitImageIfNeeded(node, budget)) {
      omittedCount++;
      continue; // Already replaced with placeholder; no need to descend
    }
    const keys = Object.keys(node);
    for (let index = keys.length - 1; index >= 0; index--) {
      const child = node[keys[index]];
      if (child && typeof child === "object") stack.push(child);
    }
  }
  return omittedCount;
}

/** Verify ownership of local-channel business frames (only accept frames targeting the socket's active registered room). */
function ownRoom(socket, frame) {
  const room = socket._room;
  if (!room) return null;
  if (room.id !== String(frame.room || "")) return null;
  // Confirm this socket is still the active room.local (cleared on room_closed or replacement).
  return room.local === socket ? room : null;
}

/** Clear transient per-session caches on room_closed, extension replacement, or branch epoch reset.
 *  Preserves identity fields (label/cwd/epoch/instance) and transcript storage. Returns true if lastTurnEnd existed. */
function clearSessionState(room, { keepSchedules = false, scheduleTarget = room } = {}) {
  if (!room) return false;
  // Schedules (design D section 3): retire armed schedules on session end/reset (writes inbox error).
  if (!keepSchedules && room._scheduleRef && typeof room._scheduleRef.engine.retireRoom === "function") {
    try { room._scheduleRef.engine.retireRoom(room.id, undefined, scheduleTarget); } catch {}
  }
  livePreview.reset(room);
  const hadTurnEnd = !!room.lastTurnEnd;
  room.queue = null;
  room.compaction = null;
  room.runningTools = null;
  room.autoRetry = null;
  room.uiPrompt = null;
  room.dialogs = null;
  room.extStatus = null;
  room.extStatusAskedAt = 0;
  room.taskList = null;
  room.taskListUnavailable = false;
  room.agentState = null;
  room.remoteQueue = null;
  room.assistantDraft = null;
  room.usage = null;
  room.lastTurnEnd = null;
  room.turnOutcome = null;
  room.turnSettled = false;
  room.turnStopped = false;
  room.lastEvent = null;
  return hadTurnEnd;
}

module.exports = { inspectLiveHistory, queuePreview, cancelResend, sendCachedAssistant, sendCachedAutoRetry, sendCachedUiPrompt, sendCachedDialogs, sendCachedExtStatus, requestExtStatus, EXT_STATUS_REQUEST_MIN_MS, sendCachedCompaction, sendCachedTools, sendCachedToolEnds, toolEndMetaEntry, broadcastToolEndMeta, sendCachedTaskList, sendCachedAgentState, sendCachedRemoteQueue, resendFallbackBody, restartResend, Rooms, DROPPABLE_LOCAL_EVENTS, shrinkImagesDeep, IMAGE_MAX_CHARS, IMAGE_TOTAL_MAX_CHARS, ownRoom, clearSessionState, pushDialogGate, observeRoomTurnEvent, broadcastRoomAttention, waitingOf, broadcastRoomWaiting, roomListCapKey, roomsViewFor, devicesViewFor, encReasonOf, inboxViewFor, recordFinalFrame, finalFramesOf, snapshotBodyWithFinalFrames, FINAL_FRAMES_TTL_MS, FINAL_FRAMES_MAX_PER_ROOM };
