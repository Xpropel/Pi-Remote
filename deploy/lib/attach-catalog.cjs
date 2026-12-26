"use strict";

// One transaction per authenticated device connection may be in flight.
// Files become the local baseline only after an explicit commit receipt.
const { createHash, randomBytes } = require("node:crypto");
const { setTimeout: pause, setImmediate: yieldTurn } = require("node:timers/promises");
const { PROTOCOL } = require("./attach-env.cjs");
const { catalogCheck, catalogPatch, catalogPolicy, catalogReceipt, DATA_LIMITS } = require("./contract.generated.mjs");

const ACK_MS = 5000;
const UPLOAD = Symbol("upload_required");
const wireBytes = value => Buffer.byteLength(JSON.stringify(value));

function policy(value) {
  if (!catalogPolicy.is(value)) return null;
  const limits = PROTOCOL.limits;
  return {
    generation: value.generation,
    pageBytes: Math.min(value.pageBytes, limits.manifestPageBytes),
    maxParts: Math.min(value.maxParts, limits.manifestBatchParts),
    maxRows: Math.min(value.maxRows, limits.manifestBatchRows),
    maxBytes: Math.min(value.maxBytes, limits.manifestBatchBytes),
  };
}

function current(ctl, op) {
  return ctl.authed && ctl.libraryScan === op && ctl.ws === op.socket &&
    ctl.manifestBatch?.generation === op.generation;
}

function cancel(ctl) {
  ctl.pendingLibraryAck?.finish(null);
}

function confirmed(ctl, frame) {
  const pending = ctl.pendingLibraryAck;
  if (!pending || !current(ctl, pending.op) || !catalogReceipt.is(frame) || frame.deviceId !== ctl.deviceId ||
      frame.batchId !== pending.id || frame.generation !== pending.op.generation ||
      frame.sequence !== pending.sequence || (frame.ok && !pending.last)) return;
  pending.finish(frame);
}

function header(ctl, op, full, truncated, id, sequence, index, count, total) {
  return {
    type: "session_manifest", deviceId: ctl.deviceId, scope: "device", root: op.root,
    coverage: op.coverage, full, truncated, updatedAt: op.updatedAt,
    generation: op.generation, sequence, batch: { id, index, count, total },
  };
}

function reconnect(ctl, op) {
  if (current(ctl, op)) ctl.dropConnection("session index confirmation failed");
}

function certifiedFrame(ctl, op, id, total, digest, replacements) {
  const shared = {
    deviceId: ctl.deviceId, generation: op.generation, sequence: ctl.librarySequence,
    batchId: id, root: op.root, coverage: op.coverage, total, ...(op.resyncId && { resyncId: op.resyncId }),
  };
  return replacements?.length ?
    { type: "session_catalog_patch", ...shared, baseDigest: digest, replacements } :
    { type: "session_catalog_check", ...shared, digest };
}

async function publish(ctl, op, { full, truncated, pages, total, removed, resyncId, digest, replacements, clipped }) {
  if (!current(ctl, op)) return false;
  const id = randomBytes(16).toString("hex");
  const sequence = ctl.librarySequence;
  const { pageBytes } = ctl.manifestBatch;
  let resolve;
  const response = new Promise(done => { resolve = done; });
  let timer;
  const pending = ctl.pendingLibraryAck = {
    op, id, sequence, last: null,
    finish(result) {
      if (ctl.pendingLibraryAck !== pending) return;
      clearTimeout(timer);
      ctl.pendingLibraryAck = null;
      resolve(result);
    },
  };
  // The server recognizes a repeat of the exact last part. Retrying a
  // file operation or rebuilding the payload under the same ID is unsafe.
  function waitForReceipt(repeated) {
    if (ctl.pendingLibraryAck !== pending) return;
    timer = setTimeout(() => {
      if (!current(ctl, op) || ctl.pendingLibraryAck !== pending) return pending.finish(null);
      if (repeated || !ctl.send(pending.last)) return reconnect(ctl, op);
      waitForReceipt(true);
    }, ACK_MS);
    timer.unref?.();
  }
  try {
    let since = performance.now();
    const parts = digest ? [null] : pages;
    for (const [index, page] of parts.entries()) {
      if (index && performance.now() - since >= 4) {
        await yieldTurn();
        since = performance.now();
      }
      // Bound queued bytes while leaving the connection available for
      // command replies. A stalled stream cannot hold an upload forever.
      const deadline = performance.now() + ACK_MS;
      while (current(ctl, op) && ctl.pendingLibraryAck === pending && op.socket.bufferedAmount > 2 * pageBytes) {
        if (performance.now() >= deadline) { reconnect(ctl, op); return false; }
        await pause(20);
      }
      if (!current(ctl, op) || ctl.pendingLibraryAck !== pending) break;
      const last = index + 1 === parts.length;
      const frame = digest ? certifiedFrame(ctl, op, id, total, digest, replacements) : {
        ...header(ctl, op, full, truncated, id, sequence, index, pages.length, total),
        ...(last && resyncId ? { resyncId } : {}), sessions: page.map(item => item.row),
        ...(removed ? { removed } : {}),
      };
      if (digest && !(replacements?.length ? catalogPatch : catalogCheck).is(frame)) {
        throw new Error("Invalid session catalog update");
      }
      if (last) pending.last = frame;
      // A disconnect can lose even our first receipt. Probe again under
      // the next generation before assuming that no proof was recorded.
      ctl.catalogStarted = true;
      if (!ctl.send(frame)) { reconnect(ctl, op); return false; }
    }
    if (!current(ctl, op)) return false;
    waitForReceipt(false);
    const receipt = await response;
    if (!receipt || !current(ctl, op)) return false;
    if (!receipt.ok) {
      if (digest && receipt.code === "upload_required") return UPLOAD;
      throw Object.assign(new Error("The relay rejected this observation"), {
        code: "rejected", retryAfterMs: receipt.retryAfterMs,
      });
    }
    // A proof describes only this exact, acknowledged map. Any partial
    // observation, removal or clipping invalidates the fast path.
    ctl.catalogBaseline = full && !truncated && !clipped && receipt.catalogDigest &&
      total >= DATA_LIMITS.minCatalogCheck ? {
        digest: receipt.catalogDigest, root: op.root, coverage: op.coverage, total,
        pageBytes: ctl.manifestBatch.pageBytes,
      } : null;
    ctl.librarySequence++;
    return true;
  } finally {
    pending.finish(null);
  }
}

// Only the display title may be clipped. Preserve whole characters, paths,
// IDs, model choices and sealed envelopes. Never edit the source record.
function fitTitle(row, limit) {
  if (typeof row.name !== "string" || !row.name) return null;
  const chars = Array.from(row.name);
  const copy = { ...row, name: "…" };
  if (wireBytes(copy) > limit) return null;
  let low = 0, high = chars.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    copy.name = chars.slice(0, mid).join("") + "…";
    if (wireBytes(copy) <= limit) low = mid;
    else high = mid;
  }
  return { ...copy, name: chars.slice(0, low).join("") + "…" };
}

function budget(ctl, op, removal = false) {
  const { maxParts, maxRows, pageBytes, maxBytes } = ctl.manifestBatch;
  const base = wireBytes({
    ...header(ctl, op, false, false, "0".repeat(32), Number.MAX_SAFE_INTEGER, maxParts, maxParts, maxRows),
    ...(op.resyncId ? { resyncId: op.resyncId } : {}), sessions: [], ...(removal ? { removed: [] } : {}),
  });
  const limit = Math.min(pageBytes, maxBytes) - base;
  if (limit < 1) throw Object.assign(new Error("Session index page too small"), { code: "payload_too_large" });
  return { base, limit };
}

// Page boundaries are part of the digest. Hash the exact rows that would
// cross the socket, including clipped names, scope and sealed previews.
// A miss has no effect on either baseline and consumes no sequence number.
async function check(ctl, op, offer) {
  const hash = createHash("sha256").update(JSON.stringify([op.root, op.coverage]));
  let until = performance.now() + 4;
  for (const page of offer.pages) {
    if (performance.now() >= until) {
      await yieldTurn();
      if (!current(ctl, op)) return false;
      until = performance.now() + 4;
    }
    hash.update(JSON.stringify(page.map(item => item.row)));
  }
  return publish(ctl, op, { ...offer, digest: hash.digest("hex") });
}

// A complete scan reuses the exact record object when the file,
// encryption mode, project ownership and active flag are unchanged.
// Check membership as well as size. Do not infer a replacement merely
// because an old file disappeared while a different one was added.
function replacementsFor(ctl, op, records) {
  const base = ctl.catalogBaseline;
  const { pageBytes, maxRows, maxBytes } = ctl.manifestBatch;
  if (!base || !op.full || op.incomplete || base.total !== records.length || base.total > maxRows ||
      base.root !== op.root || base.coverage !== op.coverage || base.pageBytes !== pageBytes ||
      ctl.publishedSessions.size !== records.length) return;
  const replacements = [];
  for (const record of records) {
    const previous = ctl.publishedSessions.get(record.id);
    if (!previous) return;
    if (record !== previous) {
      if (replacements.length === DATA_LIMITS.catalogReplacements) return;
      replacements.push(record.row);
    }
  }
  const frame = certifiedFrame(ctl, op, "0".repeat(32), records.length, base.digest, replacements);
  if (wireBytes(frame) > Math.min(pageBytes, maxBytes, DATA_LIMITS.patchBytes)) return;
  return { full: true, truncated: false, total: records.length, digest: base.digest, replacements };
}

async function upsert(ctl, op, records, remember) {
  const { maxParts, maxRows, maxBytes } = ctl.manifestBatch;
  const fast = replacementsFor(ctl, op, records);
  if (fast) {
    const accepted = await publish(ctl, op, fast);
    if (!accepted) return false;
    if (accepted !== UPLOAD) {
      for (const record of records) remember(record);
      return true;
    }
    ctl.catalogBaseline = null;
  }
  const { base, limit } = budget(ctl, op);
  const pages = [[]];
  let bytes = 0, totalBytes = 0, clipped = false;
  let until = performance.now() + 4;
  for (const record of records) {
    if (performance.now() >= until) {
      await yieldTurn();
      if (!current(ctl, op)) return false;
      until = performance.now() + 4;
    }
    let row = record.row;
    let size = wireBytes(row);
    if (size > limit) {
      clipped = true;
      row = fitTitle(row, limit);
      if (!row) { op.incomplete = true; continue; }
      size = wireBytes(row);
    }
    if (pages.at(-1).length === maxRows || bytes + (bytes ? 1 : 0) + size > limit) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1).push({ record, row });
    bytes += (bytes ? 1 : 0) + size;
    totalBytes += size + 1;
  }
  if (op.full && !op.incomplete && pages.length <= maxParts &&
      records.length <= maxRows && totalBytes + pages.length * base <= maxBytes) {
    const offer = { full: true, truncated: false, clipped, pages, total: records.length, resyncId: op.resyncId };
    const status = !fast && ctl.catalogStarted && records.length >= DATA_LIMITS.minCatalogCheck ? await check(ctl, op, offer) : UPLOAD;
    if (!status || (status === UPLOAD && !await publish(ctl, op, offer))) return false;
    for (const record of records) remember(record);
    return true;
  }

  // An incomplete observation or a library beyond the atomic commit
  // budget is still useful. Each verified page is independent evidence
  // of presence. No individual page can imply absence anywhere else.
  for (const [i, page] of pages.entries()) {
    if (!page.length) continue;
    const last = i + 1 === pages.length;
    if (!await publish(ctl, op, {
      full: op.full, truncated: op.full, pages: [page], total: page.length,
      resyncId: last && !op.incomplete ? op.resyncId : undefined,
    })) return false;
    for (const { record } of page) remember(record);
  }
  return true;
}

async function remove(ctl, op, candidates, unchanged, verify, forget) {
  const { limit } = budget(ctl, op, true);
  for (let i = 0; i < candidates.length;) {
    if (!await unchanged()) { op.recheck = true; return; }
    if (!current(ctl, op)) return;
    const removed = [];
    let bytes = 0;
    while (i < candidates.length && removed.length < DATA_LIMITS.removals) {
      const id = candidates[i];
      const size = wireBytes(id) + (removed.length ? 1 : 0);
      if (bytes + size > limit) break;
      // Check immediately before queueing this frame, after the previous
      // receipt. The user could have restored the file in the meantime.
      if (!verify(id)) { op.recheck = true; return; }
      removed.push(id);
      bytes += size;
      i++;
    }
    if (!removed.length) { op.incomplete = true; return; }
    if (!await publish(ctl, op, { full: false, truncated: false, pages: [[]], total: 0, removed })) return;
    for (const id of removed) forget(id);
  }
}

module.exports = { policy, current, confirmed, cancel, upsert, remove };
