"use strict";
// Sealed pages have one owner and a short lifetime. A partial candidate
// never enters the room registry, checkpoint, browser snapshots or index.
const fs = require("node:fs");
const path = require("node:path");
const { limits } = require("../protocol.json");
const { validBinding, validCiphertext } = require("../protectedPayload");
const { newRev, cleanEncMeta, encMetaOf, sameEncMeta, isEnvelope, entryBytes } = require("./codec");
const { sameVersion, fileStamp } = require("./pressure");
const { rememberBytes, replacementTarget, verifyTarget } = require("./active-file");

const active = new Set();
const reserved = file => active.has(path.resolve(file));
const failure = reason => ({ ok: false, reason });
const MAX_TRANSFERS = 4;
const FIELDS = ["id", "baseRev", "index", "from", "total", "lastHash", "final"];

function sourceProblem(room) {
  if (!room) return "bad_room";
  if (room._indexing) return "indexing";
  if (room._indexFailed || room.indexPartial || room._isolated || room.resetFailed || room._backingChanged ||
      room._writeFailures || room.fileCapped || room.dropped || room._pendingPublish) return "history_incomplete";
  if (room.pendingRemotes.some(entry => !room.superseded.has(entry.seq))) return "pending_delivery";
  return null;
}

function validPage(page, messages) {
  return page && typeof page === "object" && Object.keys(page).length === FIELDS.length &&
    FIELDS.every(name => Object.hasOwn(page, name)) &&
    validBinding(page.id) && typeof page.baseRev === "string" && /^[0-9a-f]{12}$/.test(page.baseRev) &&
    Number.isSafeInteger(page.index) && page.index >= 0 && page.index < limits.migrationMaxPages &&
    Number.isSafeInteger(page.from) && page.from >= 0 &&
    Number.isSafeInteger(page.total) && page.total > 0 && page.total <= limits.migrationMaxMessages &&
    Array.isArray(messages) && messages.length > 0 && page.from + messages.length <= page.total &&
    page.final === (page.from + messages.length === page.total) && page.lastHash === messages.at(-1)?.h &&
    messages.every(m => isEnvelope(m) && m.role !== "system" && validCiphertext(m.ct, limits.migrationPageBytes));
}

function pageBuffer(room) {
  // The write buffer already accounts for the UTF-8 length of every
  // record and newline. Avoid materializing an additional page-sized
  // joined string when converting a sequence of large encrypted rows.
  const data = Buffer.allocUnsafe(room.bufBytes);
  let end = 0;
  for (const line of room.buf) {
    end += data.write(line, end, "utf8");
    data[end++] = 10;
  }
  if (end !== data.length) throw new Error("Incomplete migration page");
  return data;
}

function writePage(job, data) {
  const { file, stamp } = job;
  if (stamp && !sameVersion(stamp, fileStamp(file))) throw new Error("Candidate changed");
  const fd = fs.openSync(file, (stamp ? fs.constants.O_APPEND : fs.constants.O_CREAT | fs.constants.O_EXCL) |
    fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    const initial = fileStamp(fd);
    if (!initial || (stamp && !sameVersion(stamp, initial))) throw new Error("Candidate unavailable");
    job.stamp = initial;
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(fd, data, offset, data.length - offset);
      if (!written) throw new Error("Incomplete migration write");
      offset += written;
    }
    job.stamp = fileStamp(fd);
    if (job.stamp?.size !== job.bytes) throw new Error("Wrong migration length");
    rememberBytes(job.next, initial.size, data);
  } finally { fs.closeSync(fd); }
}

function discard(job) {
  clearTimeout(job.timer);
  if (!job.file) return;
  active.delete(job.file);
  if (!job.stamp) return;
  try {
    const actual = fileStamp(job.file);
    if (actual && actual.dev === job.stamp.dev && actual.ino === job.stamp.ino) fs.unlinkSync(job.file);
  } catch { /* A cold open recognizes abandoned .incoming files. */ }
}

class MigrationPages {
  constructor(store) {
    this.store = store;
    this.jobs = new Map();
  }

  cancel(roomId, owner, id) {
    const job = this.jobs.get(roomId);
    if (!job || (owner !== undefined && job.owner !== owner) || (id !== undefined && job.id !== id)) return false;
    this.jobs.delete(roomId);
    discard(job);
    return true;
  }

  close() {
    for (const roomId of this.jobs.keys()) this.cancel(roomId);
  }

  accept(roomId, owner, messages, page, declaration, snapshotBytes) {
    const store = this.store;
    let job = this.jobs.get(roomId);
    if (!owner || (job && job.owner !== owner)) return failure("live_writer");
    const reject = reason => {
      this.cancel(roomId, owner);
      return failure(reason);
    };
    const meta = cleanEncMeta(declaration);
    if (!meta || !validPage(page, messages)) return reject("bad_trailer");
    const room = store.rooms.get(roomId);
    const problem = sourceProblem(room);
    if (problem || store._closing) return reject(problem || "closed");
    if (encMetaOf(room.metaExtra)) return reject("already_encrypted");
    if (!room.msgCount || page.total < room.msgCount) return reject("history_incomplete");
    if (page.baseRev !== room.rev) return reject("source_changed");
    if (!job) {
      if (page.index || page.from) return failure("out_of_order");
      if (this.jobs.size >= MAX_TRANSFERS) return failure("busy");
      const next = store._newRoom(roomId, room.file);
      next.dir = room.dir;
      next.rev = newRev();
      next.metaExtra = meta;
      next._staging = true;
      const file = store.persist ? path.resolve(room.dir, ".incoming!" + roomId + "!" + next.rev + ".tmp") : null;
      if (file) active.add(file);
      job = { owner, id: page.id, room, seq: room.seq, rev: room.rev, total: page.total, file, next, bytes: 0, index: 0 };
      this.jobs.set(roomId, job);
    }
    const next = job.next;
    if (job.room !== room || job.rev !== room.rev || job.seq !== room.seq) return reject("source_changed");
    if (job.id !== page.id || job.index !== page.index || job.total !== page.total ||
        next.msgCount !== page.from || !sameEncMeta(next.metaExtra, meta)) return reject("out_of_order");
    clearTimeout(job.timer);
    try {
      let pageBytes = 0;
      for (const message of messages) {
        const size = entryBytes(store._pushEnvelope(next, message));
        if (size > snapshotBytes) return reject("snapshot_cap");
        pageBytes += size + 1;
        if (pageBytes > limits.migrationPageBytes) return reject("page_cap");
      }
      job.bytes += store.persist ? next.bufBytes : pageBytes;
      const budget = store.persist ? store.maxRoomFileBytes || Infinity : store.cacheMaxBytes;
      if (job.bytes > Math.min(budget, limits.migrationMaxBytes)) return reject("file_cap");
      if (store.persist) {
        const data = pageBuffer(next);
        writePage(job, data);
        store._noteAppended(next, next.buf);
        next.buf = [];
        next.bufBytes = 0;
        next.metaLine = null;
      }
      job.index++;
      if (!page.final) {
        if (job.index >= limits.migrationMaxPages) return reject("page_cap");
        job.timer = setTimeout(() => this.cancel(roomId, owner, job.id), limits.migrationIdleMs);
        job.timer.unref?.();
        return { ok: true, pending: true, landed: next.msgCount, lastHash: next.lastMsgHash };
      }
      if (next.msgCount !== job.total || next.lastMsgHash !== page.lastHash) return reject("trailer_mismatch");
      if (store.persist) {
        verifyTarget(replacementTarget(room), true);
        store._captureDiskState(next);
        store._publishMigration(next, null, job);
        next._fileStamp = fileStamp(next.file);
      }
      this.cancel(roomId, owner);
      return store._activateMigration(room, next);
    } catch (err) {
      return reject(err.code === "TRANSCRIPT_CHANGED" ? "source_changed" : "write_failed");
    }
  }
}

module.exports = { MigrationPages, reserved, sourceProblem };
