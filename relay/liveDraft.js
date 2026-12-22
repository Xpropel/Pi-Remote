"use strict";

/** Small replay copy for viewers joining during a turn. The full event is
 * still broadcast unchanged. Count escaped UTF-8 once per new fragment,
 * never rescan an ever-growing prefix on every token. */
const CHARGED = Symbol("bytes");
const CUT = Symbol("cut");
const MAX_INDEX = 128;
const FIELD_LIMIT = 512;

function rememberAssistantStart(room, event) {
  const message = event && event.message;
  if (message?.role !== "assistant") return;
  room.assistantDraft = { blocks: [], bytes: 0, partial: false };
  if (Number.isFinite(message.timestamp) || (typeof message.timestamp === "string" && message.timestamp.length <= 64)) {
    room.assistantDraft.timestamp = message.timestamp;
  }
}

function textBytes(text) {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** Longest UTF-8 prefix fitting the serialized string field, with no
 * partial code point. The bounded buffer avoids retaining huge inputs. */
function prefix(text, size) {
  if (size <= 0) return "";
  let lo = 0;
  let hi = Math.min(text.length, size);
  while (lo < hi) {
    let mid = Math.ceil((lo + hi) / 2);
    // JSON escapes a lone surrogate. Count a pair together so the
    // prefix cost is monotonic even when exactly one emoji fits.
    const split = /[\uD800-\uDBFF]/.test(text[mid - 1]) && /[\uDC00-\uDFFF]/.test(text[mid]);
    if (split) mid++;
    if (textBytes(text.slice(0, mid)) <= size) lo = mid;
    else hi = mid - (split ? 2 : 1);
  }
  if (lo && /[\uD800-\uDBFF]/.test(text[lo - 1])) lo--;
  return Buffer.from(text.slice(0, lo), "utf8").toString("utf8");
}

function append(draft, block, field, delta, remaining) {
  if (!delta || block[CUT]) return;
  let bytes = delta.length <= remaining ? textBytes(delta) : Infinity;
  if (bytes > remaining) {
    delta = prefix(delta, remaining);
    bytes = textBytes(delta);
    draft.partial = true;
    block[CUT] = true;
  }
  block[field] += delta;
  block[CHARGED] = (block[CHARGED] || 0) + bytes;
  draft.bytes += bytes;
}

function replace(draft, index, type) {
  draft.bytes -= draft.blocks[index]?.[CHARGED] || 0;
  const block = type === "tool" ? { type, id: "", toolName: "", args: "" } : { type, [type]: "" };
  draft.blocks[index] = block;
  return block;
}

function label(draft, block, name, value, limit) {
  if (!value || typeof value !== "string") return;
  const old = textBytes(block[name]);
  const bytes = value.length <= FIELD_LIMIT ? textBytes(value) : Infinity;
  if (bytes > FIELD_LIMIT || bytes - old + draft.bytes > limit) {
    draft.partial = true;
    return;
  }
  block[name] = value;
  draft.bytes += bytes - old;
  block[CHARGED] = (block[CHARGED] || 0) + bytes - old;
}

function completeTool(draft, block, call, limit) {
  if (!call || typeof call !== "object" || Array.isArray(call)) return;
  label(draft, block, "id", call.id, limit);
  label(draft, block, "toolName", call.name, limit);
  if (!Object.hasOwn(call, "arguments")) return;
  if (block.arguments) {
    const prior = Buffer.byteLength(JSON.stringify(block.arguments));
    draft.bytes -= prior;
    block[CHARGED] -= prior;
    delete block.arguments;
  }
  if (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) return;
  try {
    const raw = JSON.stringify(call.arguments);
    const size = Buffer.byteLength(raw);
    if (size > limit - draft.bytes && block.args && size <= limit - draft.bytes + textBytes(block.args)) {
      // Prefer the complete structured result over the partial JSON.
      const released = textBytes(block.args);
      draft.bytes -= released;
      block[CHARGED] -= released;
      block.args = "";
    }
    if (size > limit - draft.bytes) { draft.partial = true; return; }
    block.arguments = JSON.parse(raw);
    draft.bytes += size;
    block[CHARGED] = (block[CHARGED] || 0) + size;
  } catch { draft.partial = true; }
}

function rememberAssistantDelta(room, event, config) {
  const draft = room?.assistantDraft;
  const delta = event?.assistantMessageEvent;
  if (!draft || !delta) return;
  const index = delta.contentIndex === undefined ? 0 : delta.contentIndex;
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX) return;
  const budget = Math.min(config?.maxPayloadBytes || 256 * 1024, config?.viewerMaxBufferBytes || Infinity);
  // Leave room for replay frame metadata and empty index placeholders.
  const limit = budget - Math.min(512 + 56 * Math.max(index + 1, draft.blocks.length), Math.ceil(budget / 4));
  const kind = delta.type;
  let block = draft.blocks[index];
  if (kind === "text_delta" || kind === "thinking_delta" || kind === "text_end" || kind === "thinking_end") {
    const type = kind.startsWith("text") ? "text" : "thinking";
    const done = kind.endsWith("_end");
    const fragment = done ? delta.content : delta.delta;
    if (typeof fragment !== "string") return;
    if (done || block?.type !== type) block = replace(draft, index, type);
    append(draft, block, type, fragment, limit - draft.bytes);
  } else if (kind === "toolcall_start") {
    block = replace(draft, index, "tool");
    label(draft, block, "id", delta.id, limit);
    label(draft, block, "toolName", delta.toolName, limit);
  } else if (kind === "toolcall_delta" && typeof delta.delta === "string") {
    if (block?.type !== "tool") block = replace(draft, index, "tool");
    append(draft, block, "args", delta.delta, limit - draft.bytes);
  } else if (kind === "toolcall_end") {
    if (block?.type !== "tool") block = replace(draft, index, "tool");
    completeTool(draft, block, delta.toolCall, limit);
  }
}

module.exports = { rememberAssistantStart, rememberAssistantDelta, prefix };
