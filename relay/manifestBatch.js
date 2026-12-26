"use strict";

const { limits } = require("./protocol.json");
const { safeId } = require("./util");
const { hasCap } = require("./wire");

// Limit pending *wire* bytes across all devices in this relay. Store
// compact UTF-8 pages, not arbitrary graphs of client-supplied objects.
const SHARED_BYTES = 3 * limits.manifestBatchBytes;
const COVERAGE = new Set(["tree", "flat", "both", "listed"]);

function batchPolicy(socket, config) {
  if (!hasCap(socket, "session.batch") || !hasCap(socket, "session.resync")) return undefined;
  return {
    pageBytes: Math.min(limits.manifestPageBytes, config.localMaxPayloadBytes),
    maxRows: limits.manifestBatchRows, maxParts: limits.manifestBatchParts,
    maxBytes: limits.manifestBatchBytes,
  };
}

// A page is never itself a statement of absence. Keep batches private to
// the authenticated socket. Nothing touches the index or the purge journal
// until the complete, contiguous, same-root scan has been checked.
function manifestBatch(budget, catalog) {
  let pending;

  function discard() {
    if (!pending) return;
    clearTimeout(pending.idle);
    budget.bytes -= pending.bytes;
    pending = null;
  }

  function fail(deviceId) {
    discard();
    catalog.failed(deviceId);
    return null;
  }

  function accept(frame, bytes, policy, version) {
    const batch = frame.batch;
    if (batch === undefined) {
      // Only pre-batch attach clients have an implicit, recursive scope.
      // A negotiated single-page scan lacking its scope is upsert-only.
      // It cannot complete a pending repair or include a deletion list.
      const badScope = policy && frame.full === true && (frame.scope !== "device" ||
        typeof frame.root !== "string" || !frame.root.trim() || !COVERAGE.has(frame.coverage));
      if (badScope || (frame.truncated !== undefined && typeof frame.truncated !== "boolean")) {
        frame = { ...frame, truncated: true, removed: undefined, resyncId: undefined };
      } else if (policy && frame.full && frame.truncated && frame.removed !== undefined) {
        frame = { ...frame, removed: undefined };
      }
      if (pending) {
        // A new complete scan supersedes all unfinished work. An
        // incremental edit can apply, but still requires a fresh scan.
        if (frame.full && !frame.truncated && frame.scope === "device" && frame.root === pending.root) discard();
        else fail(pending.deviceId);
      }
      return frame;
    }
    const { root, deviceId, updatedAt, sessions, coverage } = frame;
    if (!policy || frame.scope !== "device" || typeof root !== "string" || !root.trim() || !COVERAGE.has(coverage) ||
        frame.full !== true || frame.truncated !== true || !Number.isSafeInteger(updatedAt) || updatedAt <= 0 ||
        !Array.isArray(sessions) || !sessions.length || frame.removed !== undefined ||
        !batch || typeof batch.id !== "string" || !/^[\da-f]{32}$/.test(batch.id) ||
        !Number.isSafeInteger(batch.count) || batch.count < 2 || batch.count > policy.maxParts ||
        !Number.isSafeInteger(batch.total) || batch.total < batch.count || batch.total > policy.maxRows ||
        !Number.isSafeInteger(batch.index) || batch.index < 0 || batch.index >= batch.count ||
        (frame.resyncId !== undefined && batch.index + 1 !== batch.count) ||
        bytes > policy.pageBytes) return fail(deviceId);

    if (batch.index === 0) {
      discard();
      pending = {
        id: batch.id, total: batch.total, count: batch.count, deviceId, updatedAt, root, coverage,
        version: version(), seen: new Set(), parts: [], bytes: 0,
      };
    }
    const scan = pending;
    if (!scan || scan.id !== batch.id || scan.deviceId !== deviceId || scan.root !== root || scan.coverage !== coverage ||
        scan.updatedAt !== updatedAt || scan.total !== batch.total || scan.count !== batch.count ||
        scan.parts.length !== batch.index || scan.seen.size + sessions.length > scan.total ||
        scan.bytes + bytes > policy.maxBytes || budget.bytes + bytes > SHARED_BYTES) return fail(deviceId);
    for (const row of sessions) {
      if (!row || !safeId(row.id) || scan.seen.has(row.id)) return fail(deviceId);
      scan.seen.add(row.id);
    }
    scan.parts.push(Buffer.from(JSON.stringify(sessions)));
    budget.bytes += bytes;
    scan.bytes += bytes;
    if (scan.parts.length < scan.count) {
      // No later frame can expose a missing tail. Reclaim the staging
      // budget and use the existing rescan backoff after an idle upload.
      clearTimeout(scan.idle);
      scan.idle = setTimeout(() => fail(deviceId), 5000);
      scan.idle.unref?.();
      return null;
    }

    discard();
    if (scan.seen.size !== scan.total || scan.version !== version()) return fail(deviceId);
    return { ...frame, batch: undefined, truncated: false, sessions: scan.parts.flatMap(part => JSON.parse(part.toString())) };
  }

  return { accept, discard };
}

module.exports = { manifestBatch, batchPolicy };
