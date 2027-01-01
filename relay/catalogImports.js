"use strict";
const { Worker } = require("node:worker_threads");
const { log } = require("./util");

/**
 * @import { CatalogPage, CatalogSources } from "./api/contract.mjs"
 * @typedef {{
 *   file: string, version: string, accountId: string, projects: readonly string[],
 *   policy?: {revision: string, previous: string | null, mode: "projects" | "all", platform: string,
 *     fenced: boolean, projects: readonly string[], sources?: CatalogSources} | null,
 *   header: CatalogPage, parts: ArrayBuffer[], stamp: string | null, protectedIds: string[],
 *   scope: {platform: string, root: string, coverage: CatalogPage["coverage"]}, inventoryAfter?: string
 * }} ImportPayload
 * @typedef {{ok: true, revision: string, written: number, tombstoned: string[], restored: string[],
 *   libraryChanged: boolean, changedIds?: string[], lastId?: string, stamp?: string | null}} Summary
 * @typedef {Summary | {ok: false, reason: string}} Outcome
 * @typedef {{type: "prepared", id: number, token: string, summary: Omit<Summary, "revision">} |
 *   {type: "done", id: number, ok: boolean, reason?: string}} WorkerReply
 * @typedef {{
 *   message: ImportPayload & {type: "prepare", id: number},
 *   approve: (summary: Summary) => string | null, resolve: (outcome: Outcome) => void,
 *   summary?: Summary, barrier?: Set<() => void>
 * }} Job
 */

// One lazy worker per relay. Large imports are serialized and the aggregate
// byte reservation stays with the producer until its final receipt.
class CatalogImports {
  constructor() {
    /** @type {Job[]} */
    this.queue = [];
    /** @type {Job | null} */
    this.current = null;
    /** @type {Worker | null} */
    this.worker = null;
    /** @type {ReturnType<Worker["terminate"]> | undefined} */
    this.retiring = undefined;
    /** @type {Promise<void> | undefined} */
    this.closed = undefined;
    /** @type {(() => void) | undefined} */
    this.drained = undefined;
    this.sequence = 0;
    this.closing = false;
    /** @type {Map<string, Set<() => void>>} */
    this.committing = new Map();
  }

  /** @param {ImportPayload} payload @param {Job["approve"]} approve @returns {Promise<Outcome>} */
  submit(payload, approve) {
    if (this.closing || this.queue.length >= 8) return Promise.resolve({ ok: false, reason: "busy" });
    return new Promise(resolve => {
      /** @type {Job["message"]} */
      const message = { ...payload, type: "prepare", id: ++this.sequence };
      this.queue.push({ message, approve, resolve });
      this.next();
    });
  }

  // For a multi-part import, initialize the worker while the computer
  // is still sending pages. An incomplete transfer gets the same idle
  // cleanup as a completed one. No worker is allocated on a proof hit.
  warm() {
    if (this.closing || this.worker || this.retiring) return;
    try { this.startWorker(); }
    catch { return; } // submit will retry and report any startup failure
    this.next();
  }

  startWorker() {
    if (!this.worker) {
      const worker = this.worker = new Worker(require.resolve("./catalogWorker"), {
        name: "pi-catalog", argv: [], execArgv: [], env: {},
      });
      worker.on("message", msg => {
        if (worker === this.worker) this.receive(msg);
      });
      worker.on("error", error => log("Catalog worker failed", error.code || "worker_error"));
      worker.on("exit", () => {
        if (worker !== this.worker) return;
        this.worker = null;
        if (this.current) this.done({ ok: false, reason: "write_failed" });
      });
    }
    return this.worker;
  }

  next() {
    if (this.current || this.closing || this.retiring) return;
    clearTimeout(this.idle);
    const job = this.queue.shift();
    if (!job) {
      this.worker?.unref();
      this.idle = setTimeout(() => {
        this.retire().catch(() => log("Catalog worker retirement failed"));
      }, 30000);
      this.idle.unref?.();
      return;
    }
    this.current = job;
    try {
      const worker = this.startWorker();
      worker.ref();
      worker.postMessage(job.message, job.message.parts);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      log("Catalog import could not start", typeof code === "string" ? code : "worker_error");
      this.done({ ok: false, reason: "write_failed" });
    }
  }

  /** @param {WorkerReply} message */
  receive(message) {
    const job = this.current;
    const worker = this.worker;
    if (!job || !worker || job.message.id !== message.id) return;
    if (message.type === "done") {
      this.done(message.ok && job.summary ? job.summary : { ok: false, reason: message.reason || "write_failed" });
      return;
    }
    if (message.type !== "prepared" || job.barrier) return;
    const summary = { ...message.summary, revision: message.token };
    let reason = this.closing ? "busy" : null;
    if (!reason) {
      try { reason = job.approve(summary); }
      catch { reason = "write_failed"; }
    }
    if (!reason) {
      job.summary = summary;
      // Cancellation must release the callback and its captured frame
      // immediately. Promise.then would retain both until the worker replies.
      job.barrier = new Set();
      this.committing.set(job.message.header.deviceId, job.barrier);
    }
    try { worker.postMessage({ type: "decide", id: message.id, ok: !reason, reason }); }
    catch {
      // A failed channel must roll back before the next job can start.
      void worker.terminate();
    }
  }

  /** @param {Outcome} outcome */
  done(outcome) {
    const job = this.current;
    if (!job) return;
    this.current = null;
    job.resolve(outcome);
    // The catalog owner reloads its metadata at resolution. Waiting
    // viewers resume only after those new page boundaries are available.
    if (job.barrier) {
      this.committing.delete(job.message.header.deviceId);
      for (const resume of job.barrier) queueMicrotask(resume);
      job.barrier.clear();
    }
    if (this.closing) this.drained?.();
    else this.next();
  }

  // The idle timer and shutdown can both observe the same retirement.
  // Join that termination before reporting a clean shutdown or transferring
  // another set of buffers. An arriving job stays in the bounded queue.
  async retire() {
    if (this.retiring) {
      await this.retiring;
      return;
    }
    if (this.current || !this.worker) return;
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = null;
    this.retiring = worker.terminate();
    try { await this.retiring; }
    finally {
      this.retiring = undefined;
      if (this.queue.length) this.next();
    }
  }

  close() {
    return this.closed ??= this.drain();
  }

  async drain() {
    this.closing = true;
    clearTimeout(this.idle);
    for (const queued of this.queue.splice(0)) queued.resolve({ ok: false, reason: "busy" });
    if (this.current) {
      /** @type {Promise<void>} */
      const drained = new Promise(resolve => { this.drained = resolve; });
      await drained;
      this.drained = undefined;
    }
    await this.retire();
  }
}

module.exports = { CatalogImports };
