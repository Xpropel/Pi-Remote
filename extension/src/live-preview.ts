import { PROTOCOL } from "./constants";
import { sealBody } from "./crypto";
import { confirmedRoomKey } from "./room-commands";
import { canShareSession } from "./session-files";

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
