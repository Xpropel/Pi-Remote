"use strict";
const { createHash, randomBytes } = require("node:crypto");
const { limits } = require("./protocol.json");
const { validObservation } = require("./catalogRows");
const { catalogPage, catalogReceipt, catalogCheck, catalogPatch, DATA_LIMITS } = require("./api/contract.mjs");

// Buffer only serialized rows between parts. Reserve aggregate wire
// bytes across every device in this relay, including frame overhead.
const SHARED_BYTES = 3 * limits.manifestBatchBytes;
const IDLE_MS = 5000;

function batchPolicy(config) {
  return {
    generation: randomBytes(16).toString("hex"),
    pageBytes: Math.min(limits.manifestPageBytes, config.localMaxPayloadBytes),
    maxRows: limits.manifestBatchRows, maxParts: limits.manifestBatchParts,
    maxBytes: limits.manifestBatchBytes,
  };
}

function validPage(frame, policy, deferRows) {
  if (!Array.isArray(frame.sessions)) return false;
  if (!catalogPage.is(deferRows ? { ...frame, sessions: [] } : frame) || !frame.root.trim() || frame.root.includes("\0")) return false;
  const { batch, sessions, full, truncated, removed, resyncId } = frame;
  if (batch.index >= batch.count || batch.count > policy.maxParts || batch.total > policy.maxRows) return false;
  if (resyncId && (!full || batch.index + 1 !== batch.count)) return false;
  if (frame.inventory) {
    const { index, count, total } = frame.inventory;
    if (index >= count || count > total || total > policy.maxRows * count || (resyncId && index + 1 !== count)) return false;
  }
  if (truncated && !full) return false;
  if (removed && (full || batch.count !== 1 || sessions.length || new Set(removed).size !== removed.length)) return false;
  if (!full && !removed && !sessions.length) return false;
  if (batch.count === 1 && batch.total !== sessions.length) return false;
  if (batch.count > 1 && (!full || truncated || !sessions.length || batch.total < batch.count)) return false;
  return deferRows || sessions.every(validObservation);
}

function reference(frame) {
  return {
    type: "session_manifest_applied", deviceId: frame.deviceId,
    batchId: frame.type === "session_manifest" ? frame.batch?.id : frame.batchId,
    generation: frame.generation, sequence: frame.sequence,
  };
}

// The producer writes the array last. Reuse its exact UTF-8 bytes when
// the entire prefix matches the already parsed header. Other key orders
// take the normal serialization path. The worker still parses and checks
// every row before any write. Never transfer a pooled WS backing buffer.
function pageBytes(frame, raw) {
  if (Buffer.isBuffer(raw)) {
    const { sessions, ...metadata } = frame;
    const prefix = Buffer.from(JSON.stringify(metadata).slice(0, -1) + ',"sessions":');
    if (raw.subarray(0, prefix.length).equals(prefix) && raw[prefix.length] === 91 &&
        raw.at(-2) === 93 && raw.at(-1) === 125) {
      return raw.buffer.slice(raw.byteOffset + prefix.length, raw.byteOffset + raw.length - 1);
    }
  }
  return new TextEncoder().encode(JSON.stringify(frame.sessions)).buffer;
}

function digest(frame) {
  return createHash("sha256").update(JSON.stringify(frame)).digest("hex");
}

// One publisher, one transaction in flight, one receipt retained. Neither
// the device wall clock nor a restored file's mtime determines write order.
// The success receipt always follows a durable commit, on either path.
function manifestBatch(budget, policy, reply, interrupt = () => {}) {
  let pending;
  let inFlight;
  let last;
  function discard() {
    if (!pending) return;
    clearTimeout(pending.timer);
    budget.bytes -= pending.bytes;
    pending = null;
  }
  function reject(ref, code, retryAfterMs = 1000) {
    if (!inFlight) interrupt();
    discard();
    return nack(ref, code, retryAfterMs);
  }

  function nack(ref, code, retryAfterMs) {
    const receipt = { ...ref, ok: false, code, ...(retryAfterMs && { retryAfterMs }) };
    if (catalogReceipt.is(receipt)) reply(receipt);
    return false;
  }

  function confirm(ref, fingerprint, outcome) {
    if (!outcome?.ok) {
      if (outcome?.reason === "upload_required") return nack(ref, outcome.reason);
      return reject(ref, outcome?.reason || "write_failed");
    }
    const receipt = { ...ref, ok: true };
    if (outcome.catalogDigest) receipt.catalogDigest = outcome.catalogDigest;
    last = { receipt, digest: fingerprint };
    reply(receipt);
    return true;
  }

  function accept(frame, bytes, revision, commit, { bulk, raw, verify, totalRows, warm } = {}) {
    const ref = reference(frame);
    const patch = frame.type === "session_catalog_patch";
    const checking = patch || frame.type === "session_catalog_check";
    // A probe cannot take over or discard a partly received upload.
    if (checking && pending) return nack(ref, "busy", 500);
    if (ref.generation !== policy.generation) return reject(ref, "wrong_generation");
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > policy.pageBytes) return reject(ref, "payload_too_large");
    if (inFlight) {
      // The sender may repeat the last packet while the writer commits.
      // The original receipt still covers an identical retransmission.
      if (ref.sequence === inFlight.ref.sequence && ref.batchId === inFlight.ref.batchId &&
          digest(frame) === inFlight.fingerprint) return false;
      return reject(ref, "busy", 500);
    }
    if (last && ref.sequence === last.receipt.sequence && ref.batchId === last.receipt.batchId) {
      if (digest(frame) !== last.digest) return reject(ref, "batch_mismatch");
      reply(last.receipt);
      return true;
    }
    if (frame.sequence !== (last?.receipt.sequence || 0) + 1) return reject(ref, "out_of_order");
    if (!frame.inventory) interrupt();
    if (checking) {
      if (patch && bytes > DATA_LIMITS.patchBytes) return reject(ref, "payload_too_large");
      if (!(patch ? catalogPatch : catalogCheck).is(frame) || !frame.root.trim() || frame.root.includes("\0") ||
          (!frame.presence && frame.total > policy.maxRows) || (patch && !frame.replacements.every(validObservation))) {
        return reject(ref, "bad_args");
      }
      let result;
      try { result = verify(frame); }
      catch { return reject(ref, patch ? "write_failed" : "read_failed"); }
      return confirm(ref, digest(frame), result);
    }
    const large = !!bulk && (frame.batch?.index ? pending?.large :
      (frame.inventory !== undefined || frame.batch?.total >= DATA_LIMITS.minCatalogCheck || bytes >= 192 * 1024 ||
        (frame.full === true && frame.truncated === false && totalRows?.() >= DATA_LIMITS.minCatalogCheck)));
    if ((frame.inventory && !large) || !validPage(frame, policy, large)) return reject(ref, "bad_args");

    const { batch, deviceId, sessions, updatedAt, root, coverage } = frame;
    const { id, index, count, total } = batch;
    if (index === 0) {
      if (pending?.id === id) return reject(ref, "batch_mismatch");
      discard();
      pending = {
        id, total, count, deviceId, updatedAt, root, coverage, bytes: 0,
        version: count > 1 ? revision() : null, large, rows: 0, seen: new Set(), parts: [],
      };
    }
    const scan = pending;
    if (!scan || scan.id !== id || scan.deviceId !== deviceId || scan.root !== root ||
        scan.coverage !== coverage || scan.updatedAt !== updatedAt || scan.total !== total ||
        scan.count !== count || scan.parts.length !== index || scan.rows + sessions.length > total) {
      return reject(ref, "batch_mismatch");
    }
    if (scan.bytes + bytes > policy.maxBytes) return reject(ref, "payload_too_large");
    if (budget.bytes + bytes > SHARED_BYTES) return reject(ref, "busy");
    scan.rows += sessions.length;
    if (!large) for (const row of sessions) {
      if (scan.seen.has(row.id)) return reject(ref, "duplicate_session");
      scan.seen.add(row.id);
    }
    if (large || index + 1 < count) {
      if (total - scan.rows < count - index - 1) return reject(ref, "batch_mismatch");
      scan.parts.push(large ? pageBytes(frame, raw) : Buffer.from(JSON.stringify(sessions)));
      budget.bytes += bytes;
      scan.bytes += bytes;
      clearTimeout(scan.timer);
    }
    if (index + 1 < count) {
      if (index === 0 && large) warm?.();
      scan.timer = setTimeout(() => reject(ref, "batch_expired"), IDLE_MS);
      scan.timer.unref?.();
      return false;
    }

    if (scan.rows !== total) return reject(ref, "batch_mismatch");
    if (count > 1 && scan.version !== revision()) return reject(ref, "stale_revision");
    if (large) {
      const fingerprint = digest(frame);
      const header = { ...frame, sessions: [] };
      pending = null;
      inFlight = { fingerprint, ref };
      const result = Promise.resolve().then(() => bulk(header, scan.parts, scan.version));
      return result.then(outcome => confirm(ref, fingerprint, outcome),
        () => reject(ref, "write_failed")).finally(() => {
        budget.bytes -= scan.bytes;
        inFlight = null;
      });
    }
    discard();
    const input = count === 1 ? frame : {
      ...frame, sessions: scan.parts.flatMap(part => JSON.parse(part.toString())).concat(sessions),
    };
    const fingerprint = digest(frame);
    let outcome;
    try {
      outcome = commit(input);
    } catch (error) {
      reject(ref, "write_failed");
      throw error;
    }
    return confirm(ref, fingerprint, outcome);
  }

  // Reject a policy or storage failure against this same transaction.
  // It must not look like a lost page or advance the publisher sequence.
  function refuse(frame, code) {
    const ref = reference(frame);
    interrupt();
    discard();
    if (!catalogReceipt.is({ ...ref, ok: false, code })) return false;
    nack(ref, code, 1000);
    return true;
  }

  return { accept, discard, refuse };
}

module.exports = { manifestBatch, batchPolicy, SHARED_BYTES, IDLE_MS };
