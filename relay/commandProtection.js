"use strict";

const { sealedRoomCommands, limits, errors } = require("./protocol.json");
const { cleanCid } = require("./store");
const { MESSAGE_COMMANDS } = require("./commands");
const { acceptsReceipt } = require("./receipts");
const { sameEncMeta } = require("./store/codec");
const { validCiphertext, validBinding } = require("./protectedPayload");
const { hasCap } = require("./wire");
const { terminalRequest, terminalReply } = require("./terminal");
const { approvalQuery, approvalPolicy, approvalUpdate, approvalReceipt } = require("./api/contract.mjs");

function validPlainApproval(command, args) {
  if (command === "get_approval_policy") return approvalQuery.is(args ?? {});
  if (command === "set_approval_policy") return approvalUpdate.is(args);
  return true;
}

const protectedCommands = new Set(sealedRoomCommands);
const argumentFields = new Set(["enc", "binding", "cid", "ct"]);
const commandFields = new Set([
  "type", "command", "room", "id", "args", "dedupeKey", "lookupOnly", "checkUnsent",
  "expectedDeviceId", "expectedAccountId", "expectedClearedAt", "expectedAccessRevision",
]);

// The relay can check ownership and shape, never the decrypted request.
// A previous account key may still open the installed room key after a
// rotation, so do not use equality of *account* fingerprints as proof.
function canSend(keys, viewer, room) {
  return !!viewer._state?.ackFp && !!room.local?._state?.ackFp && !room.sealing &&
    keys.current(viewer)?.kind === "viewer" && keys.current(room.local)?.kind === "device";
}

function commandProtection(keys, viewer, room, frame, meta) {
  const { args, command } = frame;
  if (!protectedCommands.has(command)) {
    if (command === "shell_open" || command === "shell_input") {
      if ((meta && !canSend(keys, viewer, room)) || (!meta && room.contentKeyHost)) return { code: "crypto_required" };
      return terminalRequest(viewer, room, command, args, !!meta);
    }
    if (command === "queue_cancel") {
      if (meta && !canSend(keys, viewer, room)) return { code: "crypto_required" };
      if (typeof args?.id !== "string" || !args.id ||
          (meta && (!/^rq_[a-f0-9]{12}$/.test(args.id) || Object.keys(args).length !== 1))) {
        // Plaintext write policy takes precedence over argument errors.
        return meta ? { code: "bad_args" } : undefined;
      }
      const { accountId, deviceId, instance, epoch, generation, hostRevision } = room;
      const cancelCid = room.remoteQueue?.items?.find(item => item.id === args.id && item.status === "pending")?.cid;
      return { cancelId: args.id, cancelCid, accountId, deviceId, instance, epoch, generation, hostRevision };
    }
    return undefined;
  }
  if (!meta) {
    if (args?.enc != null || args?.ct != null || room.contentKeyHost) return { code: "crypto_required" };
    return command === "set_approval_policy" ? { plain: true, update: args } : { plain: true };
  }
  if (!hasCap(viewer, "crypto.content") || args?.enc !== 1 || !viewer._state?.ackFp ||
      !keys.current(viewer) || (room.local && !canSend(keys, viewer, room))) return { code: "crypto_required" };
  if (!validBinding(args.binding) || !validCiphertext(args.ct, limits.roomCommandCtMax) ||
      typeof frame.dedupeKey !== "string" || !frame.dedupeKey || frame.dedupeKey.length > 128 ||
      frame.expectedDeviceId !== room.deviceId || frame.expectedAccountId !== room.accountId ||
      !Number.isSafeInteger(frame.expectedClearedAt) || frame.expectedClearedAt < 0 ||
      (args.cid !== undefined && (!MESSAGE_COMMANDS.has(command) || !cleanCid(args.cid))) ||
      !Object.keys(args).every(key => argumentFields.has(key)) ||
      !Object.keys(frame).every(key => commandFields.has(key))) return { code: "bad_args" };
  return {
    binding: args.binding, meta,
    target: {
      dedupeKey: frame.dedupeKey, expectedDeviceId: room.deviceId, expectedAccountId: room.accountId,
      expectedClearedAt: frame.expectedClearedAt, expectedAccessRevision: frame.expectedAccessRevision,
    },
  };
}

// An identified write can spend a disk flush in the receipt queue.
// A migration, revoked key, or new host must invalidate the reservation.
function canDispatch(grant, keys, viewer, room, store) {
  if (!grant) return true;
  const meta = store.encInfo(room.id);
  if (grant.plain) return !meta && !room.contentKeyHost && !room.sealing;
  return sameEncMeta(meta, grant.meta) && canSend(keys, viewer, room);
}

function safeFailure(code) {
  const safe = typeof code === "string" && Object.hasOwn(errors, code) ? code : "invalid_response";
  return { ok: false, code: safe, error: errors[safe].message };
}

// A legacy host may acknowledge a cancellation after publishing an
// empty queue. The acknowledgement can settle its original pending
// message, never a different session copy or a recycled queue item.
function cancelReply(entry, frame, grant) {
  const { room, local, encrypted } = entry;
  if (frame.id !== entry.wireId || typeof frame.ok !== "boolean" ||
      ((encrypted || frame.room !== undefined) && frame.room !== room.id)) return safeFailure("invalid_response");
  if (room.local !== local || grant.hostRevision !== room.hostRevision ||
      grant.accountId !== room.accountId || grant.deviceId !== room.deviceId ||
      grant.instance !== room.instance || grant.epoch !== room.epoch || grant.generation !== room.generation) {
    return safeFailure("result_unknown");
  }
  if (!frame.ok) return encrypted ? safeFailure(frame.code) : null;
  if (frame.data?.ok !== true || frame.data.id !== grant.cancelId) return safeFailure("invalid_response");
  const cid = grant.cancelCid;
  if (cid) {
    const current = room.remoteQueue?.items?.find(item => item.id === grant.cancelId);
    if (current && (current.cid !== cid || current.status !== "pending")) return safeFailure("result_unknown");
    if (room.finalFrames?.get(cid)?.disposition !== "canceled" && !acceptsReceipt(room, cid, "canceled")) {
      return safeFailure("result_unknown");
    }
  }
  const data = { ok: true, id: grant.cancelId };
  if (!encrypted && Number.isSafeInteger(frame.data.rev) && frame.data.rev >= 0) data.rev = frame.data.rev;
  return { ok: true, data };
}

// Each reply is bound to the original request, including late replies.
// Never cache a copied plaintext body or raw exception in the dedupe map.
function commandReply(entry, frame, store, config) {
  const message = MESSAGE_COMMANDS.has(entry.command);
  // The send journal releases an ID on a definitive negative result.
  // A malformed reply, a different target or a positive result we
  // cannot safely return gives no such assurance. Older plaintext
  // hosts may omit the room and rely on the exact wire ID alone.
  if (message && (frame.id !== entry.wireId || typeof frame.ok !== "boolean" ||
      ((frame.room !== undefined || entry.protection?.binding) && frame.room !== entry.room.id))) {
    return safeFailure("result_unknown");
  }
  const result = protectedReply(entry, frame, store, config);
  return message && frame.ok && result?.ok === false ? safeFailure("result_unknown") : result;
}

function protectedReply(entry, frame, store, config) {
  const grant = entry.protection;
  if (grant?.terminal) return terminalReply(entry, frame, store);
  if (grant?.cancelId) return cancelReply(entry, frame, grant);
  if (grant?.plain) {
    if (entry.room.contentKeyHost || entry.room.sealing || store.encInfo(entry.room.id)) return safeFailure("crypto_required");
    if (entry.command === "get_approval_policy" || entry.command === "set_approval_policy") {
      if (entry.local !== entry.room.local || frame.room !== entry.room.id) return safeFailure("session_switched");
      if (frame.ok === false) return safeFailure(frame.code);
      const output = entry.command === "get_approval_policy" ? approvalPolicy : approvalReceipt;
      if (frame.ok !== true || !output.is(frame.data)) return safeFailure("invalid_response");
      const sent = grant.update;
      if (sent && (frame.data.scope !== sent.scope || frame.data.allowlist.length !== sent.allowlist.length ||
          frame.data.allowlist.some((item, index) => item !== sent.allowlist[index]))) return safeFailure("invalid_response");
      return { ok: true, data: frame.data };
    }
    return null;
  }
  if (!grant) {
    if (entry.encrypted && frame.ok !== true) return safeFailure(frame.ok === false ? frame.code : null);
    return null;
  }
  if (frame.room !== entry.room.id || typeof frame.ok !== "boolean") return safeFailure("invalid_response");
  if (!frame.ok) return safeFailure(frame.code);
  const data = frame.data;
  if (data?.enc !== 1 || data.binding !== grant.binding || Object.keys(data).length !== 3 ||
      !validCiphertext(data.ct, limits.roomCommandCtMax)) return safeFailure("invalid_response");
  if (data.ct.length + 512 > config.viewerMaxBufferBytes) return safeFailure("payload_too_large");
  return { ok: true, data };
}

module.exports = { commandProtection, commandReply, canDispatch, canSend, validPlainApproval };
