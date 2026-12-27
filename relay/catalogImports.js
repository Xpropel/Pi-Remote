"use strict";
const { Worker } = require("node:worker_threads");
const { log } = require("./util");

// One lazy worker per relay. Large imports are serialized and the aggregate
// byte reservation stays with the producer until its final receipt.
class CatalogImports {
  constructor() {
    this.queue = [];
    this.sequence = 0;
    this.closing = false;
    /** @type {Map<string, Set<() => void>>} */
    this.committing = new Map();
  }

  submit(payload, approve) {
    if (this.closing || this.queue.length >= 8) return Promise.resolve({ ok: false, reason: "busy" });
    return new Promise(resolve => {
      const message = { ...payload, type: "prepare", id: ++this.sequence };
      this.queue.push({ message, approve, resolve });
      this.next();
    });
  }

  // For a multi-part import, initialize the worker while the computer
  // is still sending pages. An incomplete transfer gets the same idle
  // cleanup as a completed one. No worker is allocated on a proof hit.
  warm() {
    if (this.closing || this.worker) return;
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
        if (worker === this.worker && this.current?.message.id === msg.id) this.receive(msg);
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
    if (this.current || this.closing) return;
    clearTimeout(this.idle);
    if (!this.queue.length) {
      this.worker?.unref();
      this.idle = setTimeout(() => this.retire(), 30000);
      this.idle.unref?.();
      return;
    }
    const job = this.current = this.queue.shift();
    try {
      const worker = this.startWorker();
      worker.ref();
      worker.postMessage(job.message, job.message.parts);
    } catch (error) {
      log("Catalog import could not start", error.code || "worker_error");
      this.done({ ok: false, reason: "write_failed" });
    }
  }

  receive(message) {
    const job = this.current;
    if (message.type === "done") {
      this.done(message.ok ? job.summary : { ok: false, reason: message.reason });
      return;
    }
    if (message.type !== "prepared") return;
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
    try { this.worker.postMessage({ type: "decide", id: message.id, ok: !reason, reason }); }
    catch {
      // A failed channel must roll back before the next job can start.
      void this.worker.terminate();
    }
  }

  done(outcome) {
    const job = this.current;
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

  async retire() {
    if (this.current) return;
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate();
  }

  close() {
    return this.closed ??= this.drain();
  }

  async drain() {
    this.closing = true;
    clearTimeout(this.idle);
    for (const queued of this.queue.splice(0)) queued.resolve({ ok: false, reason: "busy" });
    if (this.current) await new Promise(resolve => { this.drained = resolve; });
    await this.retire();
  }
}

module.exports = { CatalogImports };
