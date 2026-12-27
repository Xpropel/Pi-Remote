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
const INVENTORY_BYTES = wireBytes({ inventory: {
  id: "0".repeat(32), index: DATA_LIMITS.inventoryParts - 1,
  count: DATA_LIMITS.inventoryParts, total: DATA_LIMITS.inventoryRows,
} }) - 1; // omit the two outer braces and include one comma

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

// Publication can outlive an authorization change, especially on a
// multi-page connection. Do not send or acknowledge another page under
// the credentials or project selection of an earlier observation.
function permitted(ctl, op, committedFull = false) {
  if (!current(ctl, op)) return false;
  const access = op.access();
  if (access === "current") return true;
  ctl.catalogBaseline = null;
  // First activation may occur at the receipt or during a later
  // yield while installing that snapshot. Already indexed metadata
  // still carries the locked content tag, so it cannot serve a preview.
  // Discard the proof and replace the entire observation before reuse.
  // An already active device may also update while awaiting its empty
  // startup receipt. There is no content to retain or replace in that case.
  // Scope changes and loss of access are distinct from an active update.
  const emptyUpdate = access === "rotated" && !op.incomplete && !op.hasMissing &&
    op.seen.size === 0 && !ctl.publishedSessions.size && !ctl.lockedListing?.size;
  if (committedFull && (access === "unlocked" || emptyUpdate)) {
    op.activated = access === "unlocked";
    op.full = op.recheck = true;
    return false;
  }
  ctl.dropConnection("session access changed");
  return false;
}

function certifiedFrame(ctl, op, id, { total, digest, replacements, presence, coverage = op.coverage }) {
  const shared = {
    deviceId: ctl.deviceId, generation: op.generation, sequence: ctl.librarySequence,
    batchId: id, root: op.root, coverage, total, ...(presence && { presence: true }),
    ...(op.resyncId && { resyncId: op.resyncId }),
  };
  return replacements?.length ?
    { type: "session_catalog_patch", ...shared, baseDigest: digest, replacements } :
    { type: "session_catalog_check", ...shared, digest };
}

async function publish(ctl, op, offer) {
  const { full, truncated, pages, total, removed, resyncId, digest, replacements, clipped, inventory } = offer;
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
      if (repeated || !permitted(ctl, op) || !ctl.send(pending.last)) return reconnect(ctl, op);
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
      if (ctl.pendingLibraryAck !== pending || !permitted(ctl, op)) break;
      const last = index + 1 === parts.length;
      const frame = digest ? certifiedFrame(ctl, op, id, offer) : {
        ...header(ctl, op, full, truncated, id, sequence, index, pages.length, total),
        ...(last && resyncId ? { resyncId } : {}),
        ...(removed ? { removed } : {}), ...(inventory ? { inventory } : {}),
        // Keep rows last so the relay can forward the original UTF-8
        // array to its worker instead of serializing the whole page again.
        sessions: page.map(item => item.row),
      };
      if (digest && !(replacements?.length ? catalogPatch : catalogCheck).is(frame)) {
        throw new Error("Invalid session catalog update");
      }
      if (last) pending.last = frame;
      // A disconnect can lose even our first receipt. Probe again under
      // the next generation before assuming that no proof was recorded.
      if (inventory || (full && !truncated && total >= DATA_LIMITS.minCatalogCheck)) ctl.catalogStarted = true;
      if (!ctl.send(frame)) { reconnect(ctl, op); return false; }
    }
    if (!current(ctl, op)) return false;
    waitForReceipt(false);
    const receipt = await response;
    if (!receipt || !current(ctl, op)) return false;
    // Consume the sequence at its sole commit point. Installing local
    // rows can yield many times, but cannot commit the same batch twice.
    if (receipt.ok) ctl.librarySequence++;
    if (!permitted(ctl, op, receipt.ok && full && !truncated)) return false;
    if (!receipt.ok) {
      if (digest && receipt.code === "upload_required") return UPLOAD;
      throw Object.assign(new Error("The relay rejected this observation"), {
        code: "rejected", retryAfterMs: receipt.retryAfterMs,
      });
    }
    // A receipt for an intermediate page proves just that page. It must
    // never authorize a later check of the whole inventory, even if the
    // sender is interrupted after receiving an unexpected digest.
    const complete = inventory ? inventory.index + 1 === inventory.count : full && !truncated;
    const observed = inventory?.total ?? total;
    ctl.catalogBaseline = complete && !clipped && !op.listed && !op.hasMissing && !ctl.uncertainSessions.size &&
      receipt.catalogDigest && observed >= DATA_LIMITS.minCatalogCheck ? {
        digest: receipt.catalogDigest, root: op.root, coverage: offer.coverage ?? op.coverage,
        total: observed, presence: !!inventory || !!offer.presence, generation: op.generation,
        policy: op.policy, pageBytes: ctl.manifestBatch.pageBytes,
      } : null;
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
  const hash = createHash("sha256");
  if (offer.presence) {
    hash.update("pi-remote-catalog-presence-v1\n");
    hash.update(JSON.stringify([op.root, op.coverage, offer.total, offer.pages.length]));
  } else hash.update(JSON.stringify([op.root, op.coverage]));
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
async function replacementsFor(ctl, op, records) {
  const base = ctl.catalogBaseline;
  const { pageBytes, maxRows, maxBytes } = ctl.manifestBatch;
  if (!base || op.incomplete || op.listed || op.hasMissing || base.policy !== op.policy ||
      base.root !== op.root || base.pageBytes !== pageBytes || (!base.presence && base.total > maxRows) ||
      ctl.uncertainSessions.size || ctl.publishedSessions.size !== base.total) return;
  const delta = !op.full;
  if (delta) {
    // A single room hint is always listed. Replacements refer to the
    // confirmed observation, never a hypothetical new scope or new file.
    if (base.generation !== op.generation || !records.length || records.length > DATA_LIMITS.catalogReplacements ||
        (!op.hints && !op.commit && base.coverage !== op.coverage)) return;
  } else if (base.total !== records.length || base.coverage !== op.coverage) return;
  const replacements = [];
  const changed = [];
  let until = performance.now() + 4;
  for (let i = 0; i < records.length; i++) {
    if (i % 1024 === 0 && performance.now() >= until) {
      await yieldTurn();
      if (!current(ctl, op)) return;
      until = performance.now() + 4;
    }
    const record = records[i];
    const previous = ctl.publishedSessions.get(record.id);
    if (!previous) return;
    if (record !== previous) {
      if (replacements.length === DATA_LIMITS.catalogReplacements || record.file !== previous.file ||
          record.row.cwd !== previous.row.cwd || record.contentTag !== previous.contentTag ||
          record.project !== previous.project || record.row.projectFile !== previous.row.projectFile) return;
      replacements.push(record.row);
      changed.push(record);
    }
  }
  if (delta && !replacements.length) return;
  const offer = {
    full: true, truncated: false, total: base.total, digest: base.digest, replacements,
    presence: base.presence, coverage: base.coverage,
  };
  const frame = certifiedFrame(ctl, op, "0".repeat(32), offer);
  if (wireBytes(frame) > Math.min(pageBytes, maxBytes, DATA_LIMITS.patchBytes)) return;
  return { offer, acknowledge: base.generation === op.generation ? changed : records };
}

// Sort only complete, over-budget observations. A strict order allows
// the relay to detect duplicate ids across pages with one retained id.
// Bound synchronous sorting and merging even at the logical row limit.
async function inventoryPages(ctl, op, pages, limit) {
  const maxRows = ctl.manifestBatch.maxRows;
  const runSize = 2048;
  const compare = (a, b) => a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
  let runs = [], run = [];
  let until = performance.now() + 4;
  for (const page of pages) {
    for (const item of page) {
      if (item.size > limit) return;
      run.push(item);
      if (run.length === runSize) {
        runs.push(run.sort(compare));
        run = [];
        if (performance.now() >= until) {
          await yieldTurn();
          if (!current(ctl, op)) return;
          until = performance.now() + 4;
        }
      }
    }
  }
  if (run.length) runs.push(run.sort(compare));
  while (runs.length > 1) {
    const next = [];
    for (let r = 0; r < runs.length; r += 2) {
      const left = runs[r], right = runs[r + 1];
      if (!right) { next.push(left); break; }
      const merged = new Array(left.length + right.length);
      for (let i = 0, a = 0, b = 0; i < merged.length; i++) {
        if (i % runSize === 0 && performance.now() >= until) {
          await yieldTurn();
          if (!current(ctl, op)) return;
          until = performance.now() + 4;
        }
        merged[i] = b === right.length || (a < left.length && compare(left[a], right[b]) <= 0)
          ? left[a++] : right[b++];
      }
      next.push(merged);
    }
    runs = next;
  }
  const ordered = [[]];
  let bytes = 0, previous = "";
  for (let i = 0; i < runs[0].length; i++) {
    if (i % runSize === 0 && performance.now() >= until) {
      await yieldTurn();
      if (!current(ctl, op)) return;
      until = performance.now() + 4;
    }
    const item = runs[0][i];
    if (item.row.id <= previous) throw new Error("Duplicate session identity");
    previous = item.row.id;
    if (ordered.at(-1).length === maxRows || bytes + (bytes ? 1 : 0) + item.size > limit) {
      if (ordered.length === DATA_LIMITS.inventoryParts) return;
      ordered.push([]);
      bytes = 0;
    }
    ordered.at(-1).push(item);
    bytes += (bytes ? 1 : 0) + item.size;
  }
  return ordered;
}

// On reconnect, reauthorize every row under the new generation without
// blocking command replies. A disconnect halfway through must not leave
// a reusable proof for a map that was only partially updated.
async function acknowledge(ctl, op, records, remember) {
  if (records.length <= 2048) {
    for (const record of records) remember(record);
    return true;
  }
  const proof = ctl.catalogBaseline;
  ctl.catalogBaseline = null;
  let until = performance.now() + 4;
  for (let i = 0; i < records.length; i++) {
    if (i % 1024 === 0 && performance.now() >= until) {
      await yieldTurn();
      // Only complete, successfully committed observations reach here.
      if (!permitted(ctl, op, true)) return false;
      until = performance.now() + 4;
    }
    remember(records[i]);
  }
  ctl.catalogBaseline = proof;
  return true;
}

async function upsert(ctl, op, records, remember) {
  const { maxParts, maxRows, maxBytes } = ctl.manifestBatch;
  const fast = await replacementsFor(ctl, op, records);
  if (!current(ctl, op)) return false;
  if (fast) {
    const accepted = await publish(ctl, op, fast.offer);
    if (!accepted) return false;
    if (accepted !== UPLOAD) return acknowledge(ctl, op, fast.acknowledge, remember);
    ctl.catalogBaseline = null;
  }
  const { base, limit } = budget(ctl, op);
  let pages = [[]];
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
    pages.at(-1).push({ record, row, size });
    bytes += (bytes ? 1 : 0) + size;
    totalBytes += size + 1;
  }
  const total = records.length;
  const certifiable = op.full && !op.incomplete && !op.listed && !op.hasMissing && !ctl.uncertainSessions.size && !clipped &&
    total >= DATA_LIMITS.minCatalogCheck;
  const probe = !fast && ctl.catalogStarted && certifiable;
  if (op.full && !op.incomplete && pages.length <= maxParts &&
      total <= maxRows && totalBytes + pages.length * base <= maxBytes) {
    const offer = { full: true, truncated: false, clipped, pages, total, resyncId: op.resyncId };
    const status = probe ? await check(ctl, op, offer) : UPLOAD;
    if (!status || (status === UPLOAD && !await publish(ctl, op, offer))) return false;
    return acknowledge(ctl, op, records, remember);
  }

  let inventory;
  if (certifiable && pages.length > 1 && total <= DATA_LIMITS.inventoryRows) {
    const ordered = await inventoryPages(ctl, op, pages, limit - INVENTORY_BYTES);
    if (!current(ctl, op)) return false;
    if (ordered) {
      pages = ordered;
      if (probe) {
        const status = await check(ctl, op, { full: true, truncated: false, presence: true, pages, total });
        if (!status) return false;
        if (status !== UPLOAD) return acknowledge(ctl, op, records, remember);
      }
      inventory = { id: randomBytes(16).toString("hex"), count: pages.length, total };
    }
  }

  // An incomplete observation or a library beyond the atomic commit
  // budget is still useful. Each verified page is independent evidence
  // of presence. No individual page can imply absence anywhere else.
  for (const [i, page] of pages.entries()) {
    if (!page.length) continue;
    if (i && performance.now() >= until) {
      await yieldTurn();
      if (!current(ctl, op)) return false;
      until = performance.now() + 4;
    }
    const last = i + 1 === pages.length;
    if (!await publish(ctl, op, {
      full: op.full, truncated: op.full, pages: [page], total: page.length,
      inventory: inventory ? { ...inventory, index: i } : undefined,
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
