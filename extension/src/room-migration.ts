import * as crypto from "node:crypto";
import { PROTOCOL } from "./constants";
import { migrationSourceProof, addMigrationSource } from "./migration-source";
import type { SourceProof } from "./migration-source";
import { sealBody } from "./crypto";
import { mirrorMessages } from "./event-projection";
import { historyMessage } from "./message-view";
import { historyNotice } from "./room-history";
import { canShareSession } from "./session-files";
import { validBranchId } from "./branch-history";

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
