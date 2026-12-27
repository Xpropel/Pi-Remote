"use strict";

const { WebSocket } = require("ws");

const WARNING_AFTER = 3;

/** @typedef {import("./protocol/contract.mjs").Result<"serviceStatus">} Status */

/** @param {number} now @param {number} start */
const elapsed = (now, start) => Math.max(0, Math.floor(now - start));

// One record per maintenance loop, independent of the number of jobs.
// Never retain exceptions, member IDs or the content of a failed write.
class MaintenanceCheck {
  /** @param {string} warning @param {string} resolved */
  constructor(warning, resolved) {
    this.warning = warning;
    this.resolved = resolved;
    this.failures = 0;
    /** @type {number | undefined} */
    this.delayedSince = undefined;
    /** @type {number | undefined} */
    this.lastSuccess = undefined;
    /** @type {number | undefined} */
    this.recovered = undefined;
  }

  /** @param {boolean} succeeded @param {number} [now] */
  observe(succeeded, now = performance.now()) {
    if (!succeeded) {
      this.delayedSince ??= now;
      if (++this.failures === WARNING_AFTER) console.warn(this.warning);
      return;
    }
    this.lastSuccess = now;
    if (this.failures) {
      if (this.failures >= WARNING_AFTER) console.warn(this.resolved);
      this.delayedSince = undefined;
      this.recovered = now;
      this.failures = 0;
    }
  }

  /** @param {number} now @returns {Status["expiry"]} */
  read(now) {
    const lastSuccessAgoMs = this.lastSuccess === undefined ? null : elapsed(now, this.lastSuccess);
    if (this.delayedSince !== undefined) {
      return { state: "delayed", failures: this.failures, delayMs: elapsed(now, this.delayedSince), lastSuccessAgoMs };
    }
    if (lastSuccessAgoMs === null) return { state: "starting" };
    const recoveredAgoMs = this.recovered === undefined ? null : elapsed(now, this.recovered);
    return { state: "ready", lastSuccessAgoMs, recoveredAgoMs };
  }
}

class ServiceMonitor {
  constructor() {
    this.started = performance.now();
    this.viewerResets = 0;
    /** @type {number | undefined} */
    this.lastReset = undefined;
    this.expiry = new MaintenanceCheck(
      "[team] Task and invitation expiry is delayed. Check disk space and database write access. Retrying.",
      "[team] Task and invitation expiry has resumed.");
    this.recovery = new MaintenanceCheck(
      "[team] Worker disconnect recovery is delayed. Check disk space and database write access. Retrying.",
      "[team] Pending worker disconnects have been resolved.");
  }

  resetViewers() {
    this.viewerResets++;
    this.lastReset = performance.now();
  }

  /**
   * Read on demand using the bounded set of authenticated sockets. A
   * replacement waiting for an interrupted turn is still unavailable.
   * @param {import("./live").TeamLive} live
   * @returns {Status}
   */
  snapshot(live) {
    const now = performance.now();
    let viewers = 0, workers = 0, running = 0;
    for (const viewer of live.viewers) {
      if (viewer.socket.readyState === WebSocket.OPEN) viewers++;
    }
    for (const [project, peer] of live.hosts) {
      if (!live.online(project)) continue;
      workers++;
      if (peer.turn && peer.turn.stopping === undefined) running++;
    }
    return {
      asOf: Date.now(), uptimeMs: elapsed(now, this.started), viewers, workers, running,
      pendingInterruptions: live.interruptions.size, viewerResets: this.viewerResets,
      lastResetAgoMs: this.lastReset === undefined ? null : elapsed(now, this.lastReset),
      expiry: this.expiry.read(now), recovery: this.recovery.read(now),
    };
  }
}

module.exports = { MaintenanceCheck, ServiceMonitor };
