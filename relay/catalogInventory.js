"use strict";

const { createHash } = require("node:crypto");

/**
 * @import { CatalogPage } from "./api/contract.mjs"
 * @typedef {Omit<Extract<CatalogPage, {inventory: unknown}>, "sessions">} InventoryHeader
 * @typedef {{
 *   id: string, count: number, scope: string, used: number, hash: import("node:crypto").Hash,
 *   next: number, sequence: number, generation: string, time: number, batchId: string,
 *   revision?: string, lastId?: string
 * }} Pending
 * @typedef {{reason: "batch_mismatch" | "stale_revision"} | {
 *   reason?: never, after: string, digest: string | null, current: () => boolean,
 *   commit: (version: string, lastId?: string) => void
 * }} Prepared
 */

// A publisher that cannot fit its entire observation into a single
// transaction still commits each page independently. Only the final
// transaction may publish a reusable proof. Retain the hash state and
// previous row ID, never the earlier pages or a growing set of IDs.
class CatalogInventory {
  /** @type {Pending | null} */
  pending = null;

  clear() { this.pending = null; }

  /**
   * @param {InventoryHeader} frame @param {string} scope @param {string} revision
   * @param {ArrayBuffer} bytes @returns {Prepared}
   */
  prepare(frame, scope, revision, bytes) {
    const { id, index, count, total } = frame.inventory;
    const prior = index ? this.pending : null;
    this.clear();
    if (index) {
      if (!prior || prior.id !== id || prior.next !== index || prior.count !== count ||
          prior.scope !== scope || prior.sequence + 1 !== frame.sequence || prior.batchId === frame.batch.id ||
          prior.generation !== frame.generation || prior.time !== frame.updatedAt) {
        return { reason: "batch_mismatch" };
      }
      if (prior.revision !== revision) return { reason: "stale_revision" };
    }
    const used = (prior?.used ?? 0) + frame.batch.total;
    const remaining = count - index - 1;
    // Leave at least one real observation for every subsequent page.
    if (used + remaining > total || (!remaining && used !== total)) return { reason: "batch_mismatch" };
    const hash = prior?.hash ?? createHash("sha256").update("pi-remote-catalog-presence-v1\n")
      .update(JSON.stringify([frame.root, frame.coverage, total, count]));
    hash.update(new Uint8Array(bytes));
    /** @type {Pending} */
    const candidate = {
      id, count, scope, used, hash, next: index + 1, sequence: frame.sequence,
      generation: frame.generation, time: frame.updatedAt, batchId: frame.batch.id,
    };
    this.pending = candidate;
    return {
      after: prior?.lastId ?? "",
      digest: remaining ? null : hash.digest("hex"),
      current: () => this.pending === candidate,
      commit: (version, lastId) => {
        if (this.pending !== candidate) return;
        if (!remaining || !lastId) return this.clear();
        candidate.revision = version;
        candidate.lastId = lastId;
      },
    };
  }
}

module.exports = { CatalogInventory };
