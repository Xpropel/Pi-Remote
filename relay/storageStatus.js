"use strict";

const { performance } = require("node:perf_hooks");

const RECENT_MS = 5 * 60 * 1000;

/**
 * Counts are retry work items, not messages. Each affected metadata table
 * or blocked scan contributes one read or write. A transcript counts once
 * even when its batch has already been attempted several times.
 * @typedef {{reads: number, writes: number, transcripts: number}} Backlog
 * @typedef {(Backlog & {state: "pending", observedSeconds: number}) |
 *   {state: "cleared", observedSeconds: number}} StorageStatus
 * @typedef {{readonly storageBacklog: {reads: number, writes: number}}} MetadataSource
 */

/**
 * @param {Record<string, MetadataSource | undefined>} tables
 * @param {number} transcripts
 * @returns {Backlog}
 */
function storageBacklog(tables, transcripts) {
  let reads = 0, writes = 0;
  for (const table of Object.values(tables)) {
    if (!table) continue;
    const counts = table.storageBacklog;
    reads += counts.reads;
    writes += counts.writes;
  }
  return { reads, writes, transcripts };
}

// Sample at the existing retry boundaries and when a verified local check
// asks. Report time since first observation, never a guessed failure time.
// No per-file history or extra timer is needed.
class StorageMonitor {
  /**
   * @param {() => Backlog} read
   * @param {() => number} [now]
   */
  constructor(read, now = () => performance.now()) {
    this.read = read;
    this.now = now;
    /** @type {number | undefined} */
    this.started = undefined;
    /** @type {{at: number, observedSeconds: number} | undefined} */
    this.cleared = undefined;
  }

  /** @returns {StorageStatus | undefined} */
  sample() {
    const { reads, writes, transcripts } = this.read();
    const now = this.now();
    if (reads || writes || transcripts) {
      this.started ??= now;
      this.cleared = undefined;
      return { state: "pending", reads, writes, transcripts, observedSeconds: Math.floor((now - this.started) / 1000) };
    }
    if (this.started !== undefined) {
      this.cleared = { at: now, observedSeconds: Math.floor((now - this.started) / 1000) };
      this.started = undefined;
    }
    if (this.cleared && now - this.cleared.at < RECENT_MS) {
      return { state: "cleared", observedSeconds: this.cleared.observedSeconds };
    }
    this.cleared = undefined;
    return undefined;
  }
}

module.exports = { StorageMonitor, storageBacklog };
