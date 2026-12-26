import * as crypto from "node:crypto";
import { PROTOCOL } from "./constants";
import { canonicalJsonOf } from "./crypto";
import { historyMessage } from "./message-view";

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
