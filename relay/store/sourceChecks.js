"use strict";

const crypto = require("node:crypto");
const { Worker } = require("node:worker_threads");
const { limits } = require("../protocol.json");
const { entryJson, fileStamp, sameVersion } = require("./pressure");
const { sourceProblem } = require("./migration");
const { compute } = require("./sourceProof");

function snapshot(store, room) {
  if (sourceProblem(room) || !room.msgCount || room.msgCount > limits.migrationMaxMessages) return;
  if (store.persist && (room.buf.length || room._unsynced || room._syncPending)) {
    store._flush(room, { sync: true, allowCheckpoint: false });
    if (room.buf.length || room._unsynced || room._syncPending || sourceProblem(room)) return;
  }
  const input = {
    task: "sourceProof", room: room.id, rev: room.rev, seq: room.seq, count: room.msgCount,
    nonce: crypto.randomBytes(16).toString("hex"),
  };
  let bytes;
  if (store.persist) {
    const parts = room.segs.map(({ file, stamp }) => ({ file, stamp }));
    if (room._fileStamp) parts.push({ file: room.file, stamp: room._fileStamp });
    if (!parts.length || parts.some(part => !part.stamp)) return;
    bytes = parts.reduce((sum, part) => sum + part.stamp.size, 0);
    input.files = parts;
  } else {
    // A memory-only relay may already have evicted a prefix. Never
    // pretend the retained suffix proves the whole source.
    const entries = room.recent.filter(entry => entry.k === "msg");
    if (entries.length !== input.count) return;
    bytes = room.recentBytes;
    input.rows = entries.map(entryJson);
  }
  if (bytes > limits.migrationMaxBytes) return;
  return { input, bytes };
}

function stillCurrent(store, job, includeFiles) {
  const room = store.rooms.get(job.room.id);
  if (job.cancelled || store._closing || room !== job.room || sourceProblem(room) ||
      job.seq !== room.seq || job.rev !== room.rev || job.count !== room.msgCount) return false;
  if (!includeFiles || !job.files) return true;
  if (room.buf.length || job.files.length !== room.segs.length + Number(!!room._fileStamp)) return false;
  return job.files.every(part => sameVersion(part.stamp, fileStamp(part.file)));
}

class SourceChecks {
  constructor(store) {
    this.store = store;
    this.pending = new Map();
    this.running = new Set();
    this.queue = new Set();
  }

  cancel(roomId, owner, blocked = false) {
    const job = this.pending.get(roomId);
    if (!job || (owner && owner !== job.owner)) return;
    this.pending.delete(roomId);
    this.queue.delete(job);
    job.cancelled = true;
    if (job.worker) job.worker.terminate().catch(() => {});
    job.resolve(blocked ? null : undefined);
  }

  async close() {
    for (const id of this.pending.keys()) this.cancel(id);
    await Promise.all([...this.running].map(job => job.stopped.promise));
  }

  // Once a result has been delivered keep only lightweight file stamps
  // and the expected digest, never the plaintext or serialized hints.
  prepare(roomId, owner) {
    this.cancel(roomId);
    const room = this.store.rooms.get(roomId);
    if (this.store._closing || sourceProblem(room) || this.queue.size >= 32) return Promise.resolve(null);
    const { promise, resolve } = Promise.withResolvers();
    const job = { room, owner, resolve, seq: room.seq, rev: room.rev, count: room.msgCount };
    // Bound both queueing and disk work, leaving time for the host to
    // receive a definitive refusal before its keyed registration expires.
    const deadline = setTimeout(() => {
      if (this.pending.get(roomId) === job) this.cancel(roomId, owner, true);
    }, limits.migrationSourceMs);
    deadline.unref?.();
    promise.then(() => clearTimeout(deadline));
    this.pending.set(roomId, job);
    this.queue.add(job);
    this.pump();
    return promise;
  }

  pump() {
    if (this.store._closing) return;
    for (const job of this.queue) {
      if (this.running.size >= 2) return;
      this.queue.delete(job);
      try {
        if (!stillCurrent(this.store, job, false)) { job.resolve(null); continue; }
        const data = snapshot(this.store, job.room);
        if (!data) { job.resolve(null); continue; }
        const { input, bytes } = data;
        job.files = input.files;
        job.nonce = input.nonce;
        if (bytes <= 64 * 1024 && (input.files?.length ?? 0) <= 2) {
          this.finish(job, compute(input));
          continue;
        }
        const worker = new Worker(require.resolve("./sourceProof"), {
          workerData: input, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
        });
        job.worker = worker;
        job.stopped = Promise.withResolvers();
        this.running.add(job);
        let result;
        worker.once("message", value => { result = value; });
        worker.once("error", () => { result = null; });
        worker.once("exit", code => {
          this.running.delete(job);
          job.worker = null;
          job.stopped.resolve();
          this.finish(job, code === 0 ? result : null);
          this.pump();
        });
      } catch { job.resolve(null); }
    }
  }

  finish(job, result) {
    if (!result || !stillCurrent(this.store, job, true)) return job.resolve(null);
    job.digest = result.digest;
    const { rev, seq, count, nonce } = job;
    job.resolve({ rev, seq, count, nonce, hints: result.hints });
    job.resolve = () => {};
  }

  verify(roomId, owner, digest, checkFiles) {
    const job = this.pending.get(roomId);
    if (!job || job.owner !== owner || !job.digest || !stillCurrent(this.store, job, checkFiles)) return "source_changed";
    if (job.digest !== digest) return "source_mismatch";
    return null;
  }
}

module.exports = { SourceChecks };
