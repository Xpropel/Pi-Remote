"use strict";

const { createHash, randomBytes } = require("node:crypto");
const committedChecks = new WeakMap();
const { limits } = require("../../protocol/v5.json");
const library = require("../../deploy/lib/attach-library.cjs");

function authenticated(overrides = {}) {
  return {
    type: "auth_result", ok: true, auth: "shared", accountId: "admin", proto: 5, boot: "a1".repeat(6),
    caps: ["session.launch", "session.batch", "session.preview", "sync.v3", "room.label"],
    manifestBatch: {
      generation: randomBytes(16).toString("hex"),
      pageBytes: limits.manifestPageBytes,
      maxRows: limits.manifestBatchRows,
      maxParts: limits.manifestBatchParts,
      maxBytes: limits.manifestBatchBytes,
    },
    ...overrides,
  };
}

function receipt(frame, extra = {}) {
  return {
    type: "session_manifest_applied", deviceId: frame.deviceId, batchId: frame.batch?.id || frame.batchId,
    generation: frame.generation, sequence: frame.sequence, ok: true, ...extra,
  };
}

// Fake only the authenticated connection and the relay's final receipt.
// Scanning, multipart publication, cancellation and file reads are real.
function connectCatalog(ctl, frames, policy = {}) {
  const auth = authenticated();
  Object.assign(auth.manifestBatch, policy);
  if (!library.authenticate(ctl, auth)) throw new Error("Invalid test policy");
  ctl.authed = true;
  let hash, inventory;
  const socket = ctl.ws = {
    readyState: 1, bufferedAmount: 0, acknowledge: true,
    send(raw) {
      const frame = JSON.parse(raw);
      frames.push(frame);
      if (!socket.acknowledge) return;
      if (frame.type === "session_catalog_check" || frame.type === "session_catalog_patch") {
        const prior = frame.baseDigest || frame.digest;
        const proof = committedChecks.get(ctl);
        const match = prior === proof?.digest && !!frame.presence === proof.presence &&
          frame.total === proof.total && frame.root === proof.root && frame.coverage === proof.coverage;
        const catalogDigest = frame.replacements ?
          createHash("sha256").update(JSON.stringify([prior, frame.replacements])).digest("hex") : prior;
        if (match) proof.digest = catalogDigest;
        queueMicrotask(() => ctl.handleMessage(receipt(frame, match ? { catalogDigest } : { ok: false, code: "upload_required" })));
      } else if (frame.type === "session_manifest") {
        const part = frame.inventory;
        if (part) {
          if (!part.index) {
            inventory = { id: part.id, count: part.count, index: 0, total: part.total, rows: 0 };
            hash = createHash("sha256").update("pi-remote-catalog-presence-v1\n")
              .update(JSON.stringify([frame.root, frame.coverage, part.total, part.count]));
          }
          if (!inventory || inventory.id !== part.id || inventory.count !== part.count ||
              inventory.total !== part.total || inventory.index++ !== part.index) throw new Error("Out-of-order inventory");
          inventory.rows += frame.sessions.length;
        } else if (!frame.batch.index) {
          inventory = null;
          hash = createHash("sha256").update(JSON.stringify([frame.root, frame.coverage]));
        }
        hash.update(JSON.stringify(frame.sessions));
        if (frame.batch.index + 1 === frame.batch.count) {
          const complete = part ? inventory.index === part.count && inventory.rows === part.total : frame.full && !frame.truncated;
          if (complete) committedChecks.set(ctl, {
            digest: hash.digest("hex"), presence: !!part, total: part?.total ?? frame.batch.total,
            root: frame.root, coverage: frame.coverage,
          });
          else committedChecks.delete(ctl);
          const catalogDigest = committedChecks.get(ctl)?.digest;
          queueMicrotask(() => ctl.handleMessage(receipt(frame, catalogDigest ? { catalogDigest } : {})));
        }
      }
    },
    close() {},
  };
  return socket;
}

function preview(ctl, sessionId, previewId = "disk", fileRevision = ctl.publishedSessions.get(sessionId)?.row.fileRevision) {
  return library.preview(ctl, { type: "session_preview", deviceId: ctl.deviceId, sessionId, previewId, fileRevision, requireSealed: false });
}

function profileClient(ctl, frames) {
  let seq = 0;
  const request = frame => {
    const requestId = "profile_" + ++seq;
    const count = frames.length;
    ctl.handleMessage({ deviceId: ctl.deviceId, requestId, ...frame });
    const reply = frames[count];
    if (reply?.type !== "profile_result" || reply.requestId !== requestId || reply.deviceId !== ctl.deviceId) {
      throw new Error("Missing or uncorrelated profile response");
    }
    return reply;
  };
  const read = (workspace, more) => request({
    type: "profile_read", ...(workspace !== undefined && { workspace }), ...more,
  });
  const update = (revision, patch, workspace, more) => request({
    type: "profile_update", ifRevision: revision, patch, ...(workspace !== undefined && { workspace }), ...more,
  });
  return { read, update };
}

module.exports = { authenticated, connectCatalog, receipt, preview, profileClient };
