"use strict";

const { hasCap } = require("./wire");
const { validBinding, validCiphertext } = require("./protectedPayload");
const { limits } = require("./protocol.json");
const { declaration, sealedMessage } = require("./roomProtection");

// This path is reachable only for the currently registered local writer.
// Page numbers are receipts for staging, never an instruction to publish
// a partial room or to advance the account's encryption metadata.
function migrate(store, socket, room, frame, contentKeys, config, frameBytes) {
  const trailer = frame.migration;
  const paged = !!trailer && typeof trailer === "object" && Object.hasOwn(trailer, "id");
  const id = paged && validBinding(trailer.id) ? trailer.id : null;
  const receipt = { type: "migration_result", room: room.id, ...(id && { id }) };
  const reject = reason => {
    store.migrations.cancel(room.id, socket);
    return { ...receipt, ok: false, reason };
  };
  if (!trailer || typeof trailer !== "object" || Array.isArray(trailer)) return reject("bad_trailer");
  if (frameBytes > limits.migrationPageBytes) return reject("page_cap");
  const meta = declaration(frame);
  const messages = frame.messages;
  if (!meta || !room.contentKeyHost || !hasCap(socket, "crypto.content") ||
      !/^[A-Za-z0-9+/]{80}$/.test(meta.rckWrap) || !contentKeys.current(socket) ||
      socket._state.ackFp !== meta.ackFp) return reject("crypto_required");
  if (contentKeys.tracker.knownAckFp(socket._state.accountId) !== meta.ackFp) return reject("key_mismatch");
  if (!Array.isArray(messages) || !messages.every(sealedMessage)) return reject("not_envelopes");
  if (frame.truncated || frame.dropped) return reject("history_incomplete");
  if (frame.mode !== undefined || frame.base !== undefined || frame.truncated !== undefined ||
      frame.dropped !== undefined) return reject("bad_trailer");
  if (room.busy || frame.busy || room.local !== socket) return reject("live_writer");
  const existing = store.encInfo(room.id);
  let result;
  if (paged) {
    if (!id || frame.enc !== 1) return reject("bad_trailer");
    if (existing || !room.sealing) return reject("already_encrypted");
    const { sourceDigest, ...page } = trailer;
    const reason = store.sources.verify(room.id, socket, sourceDigest, page.final === true || page.index === 0);
    if (reason) return reject(reason);
    result = store.migrations.accept(room.id, socket, messages, page, meta, config.maxSnapshotBytes);
    if (result.pending) {
      return { type: "migration_progress", room: room.id, id, index: trailer.index,
        landed: result.landed, lastHash: result.lastHash };
    }
  } else {
    if (!messages.every(message => validCiphertext(message.ct, limits.migrationPageBytes))) return reject("not_envelopes");
    if (!Object.hasOwn(trailer, "msgCount") || !Object.hasOwn(trailer, "lastHash")) return reject("bad_trailer");
    // A rotation uses a different account key already reported by an
    // authenticated holder. Ordinary declarations cannot swap a room key.
    const allowRotation = !!existing && !room.sealing && existing.ackFp !== meta.ackFp;
    if (!room.sealing && !allowRotation) return reject(existing ? "already_encrypted" : "live_writer");
    if (!allowRotation) {
      const reason = store.sources.verify(room.id, socket, trailer.sourceDigest, true);
      if (reason) return reject(reason);
    }
    if (Object.keys(trailer).length !== (allowRotation ? 2 : 3)) return reject("bad_trailer");
    result = store.migrateRoom(room.id, messages, trailer, meta, {
      allowRotation, snapshotBytes: config.maxSnapshotBytes,
    });
  }
  if (!result.ok) return reject(result.reason);
  return { ...receipt, ok: true, msgCount: result.msgCount, lastHash: result.lastHash };
}

module.exports = { migrate };
