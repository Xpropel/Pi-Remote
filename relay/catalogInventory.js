"use strict";

const { createHash } = require("node:crypto");

// A publisher that cannot fit its entire observation into a single
// transaction still commits each page independently. Only the final
// transaction may publish a reusable proof. Retain the hash state and
// previous row ID, never the earlier pages or a growing set of IDs.
class CatalogInventory {
  clear() { this.pending = null; }

  prepare(frame, scope, revision, bytes) {
    const { id, index, count, total } = frame.inventory;
    const prior = this.pending;
    this.clear();
    if (index && (!prior || prior.id !== id || prior.next !== index || prior.count !== count ||
        prior.scope !== scope || prior.sequence + 1 !== frame.sequence || prior.batchId === frame.batch.id ||
        prior.generation !== frame.generation || prior.time !== frame.updatedAt)) {
      return { reason: "batch_mismatch" };
    }
    if (index && prior.revision !== revision) return { reason: "stale_revision" };
    const used = (index ? prior.used : 0) + frame.batch.total;
    const remaining = count - index - 1;
    // Leave at least one real observation for every subsequent page.
    if (used + remaining > total || (!remaining && used !== total)) return { reason: "batch_mismatch" };
    const hash = index ? prior.hash : createHash("sha256").update("pi-remote-catalog-presence-v1\n")
      .update(JSON.stringify([frame.root, frame.coverage, total, count]));
    hash.update(new Uint8Array(bytes));
    const candidate = this.pending = {
      id, count, scope, used, hash, next: index + 1, sequence: frame.sequence,
      generation: frame.generation, time: frame.updatedAt, batchId: frame.batch.id,
    };
    return {
      after: index ? prior.lastId : "",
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
