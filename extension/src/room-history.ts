import { historyMessage } from "./message-view";
import * as crypto from "node:crypto";
import { FRAME_MAX_BYTES } from "./constants";
import { contentHashOf, sealBody } from "./crypto";
import { log } from "./diag";
import { hashOf } from "./event-projection";
import { canShareSession } from "./session-files";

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
