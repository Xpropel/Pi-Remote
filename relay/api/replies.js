"use strict";

const { isQueryOp, isMutationOp, requestId, isResultFrame, isMutationResult, isUpdateFrame } = require("./contract.mjs");
const { errors } = require("../protocol.json");
const { errorFrame, send } = require("../wire");

// A valid v5 reference can always receive a correlated failure. For
// unrecognized operation names or untrusted IDs emit a protocol error
// without reflecting arbitrary text into the response.
class ReadFailure extends Error {
  constructor(code, retryAfterMs) {
    super(code);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

function validReference(frame) {
  return (isQueryOp(frame?.op) || isMutationOp(frame?.op)) && requestId.is(frame.id);
}
function failure({ id, op }, code, retryAfterMs) {
  const def = Object.hasOwn(errors, code) ? errors[code] : errors.internal;
  return {
    type: "result", id, op, ok: false,
    error: {
      code: Object.hasOwn(errors, code) ? code : "internal", message: def.message, retryable: def.retryable,
      ...(def.retryable && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? { retryAfterMs: Math.min(60000, Math.ceil(retryAfterMs)) } : {}),
    },
  };
}
function refuse(socket, ref, config, code, retryAfterMs) {
  const response = validReference(ref) ? failure(ref, code, retryAfterMs) :
    errorFrame(code, undefined, requestId.is(ref?.id) ? { id: ref.id } : undefined);
  return send(socket, response, config);
}
function success({ id, op }, data, type = "result") {
  return { type, id, op, ok: true, data };
}
function dataBudget(ref, config) {
  // Account for the entire envelope including the actual request ID.
  const envelope = Buffer.byteLength(JSON.stringify(success(ref, null))) - 4;
  return (config.viewerMaxBufferBytes || Infinity) - envelope;
}
function respond(socket, ref, config, data, type = "result") {
  const frame = success(ref, data, type);
  const valid = type === "result" ? isResultFrame(frame) || isMutationResult(frame) : isUpdateFrame(frame);
  if (!valid) return send(socket, { ...failure(ref, "server_error"), type }, config);
  const body = JSON.stringify(frame);
  if (config.viewerMaxBufferBytes && Buffer.byteLength(body) > config.viewerMaxBufferBytes) {
    return send(socket, { ...failure(ref, isMutationOp(ref.op) ? "already_applied" : "payload_too_large"), type }, config);
  }
  return send(socket, body, config);
}

module.exports = { ReadFailure, validReference, failure, refuse, success, dataBudget, respond };
