"use strict";

const { isQueryOp, isMutationOp, requestId, isResultFrame, isMutationResult, isUpdateFrame } = require("./contract.mjs");
const { errors } = require("../protocol.json");
const { DEFAULT_CONFIG } = require("../config");
const { errorFrame, prepareText, send, sendPrepared } = require("../wire");

/**
 * @import { QueryOp, MutationOp, QueryError } from "./contract.mjs"
 * @import { Outbound, WireLimits } from "../wire"
 * @typedef {{ id: string, op: QueryOp | MutationOp }} Reference
 * @typedef {{ id?: unknown, op?: unknown } | null | undefined} Incoming
 * @typedef {"result" | "update"} ReplyType
 * @typedef {{readonly op: Reference["op"], readonly value: unknown, prefix?: ReturnType<typeof prepareText>}} ReplyBatch
 */

class ReadFailure extends Error {
  /** @param {string} code @param {number} [retryAfterMs] */
  constructor(code, retryAfterMs) {
    super(code);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

// For unrecognized operations or untrusted IDs emit a protocol error
// without reflecting arbitrary text into the response.
/** @param {Incoming} frame @returns {frame is Reference} */
function validReference(frame) {
  return !!frame && (isQueryOp(frame.op) || isMutationOp(frame.op)) && requestId.is(frame.id);
}

/** @param {Reference} ref @param {string} code @param {number} [retryAfterMs]
 * @returns {Reference & { type: "result", ok: false, error: QueryError }}
 */
function failure({ id, op }, code, retryAfterMs) {
  /** @type {Readonly<Record<string, {message: string, retryable: boolean}>>} */
  const table = errors;
  const safe = typeof code === "string" && Object.hasOwn(table, code) ? code : "internal";
  const def = table[safe];
  return {
    type: "result", id, op, ok: false,
    error: {
      code: safe, message: def.message, retryable: def.retryable,
      ...(def.retryable && typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? { retryAfterMs: Math.min(60000, Math.ceil(retryAfterMs)) } : {}),
    },
  };
}

/** @param {Outbound} socket @param {Incoming} ref @param {WireLimits} config @param {string} code @param {number} [retryAfterMs] */
function refuse(socket, ref, config, code, retryAfterMs) {
  const response = validReference(ref) ? failure(ref, code, retryAfterMs) :
    errorFrame(code, undefined, ref && requestId.is(ref.id) ? { id: ref.id } : undefined);
  return send(socket, response, config);
}

/** @param {Reference} ref @param {unknown} data @param {ReplyType} [type] */
function success({ id, op }, data, type = "result") {
  return { type, id, op, ok: true, data };
}

/** @param {Reference} ref @param {WireLimits} config */
function dataBudget(ref, config) {
  // Account for the entire envelope including the actual request ID.
  const envelope = Buffer.byteLength(JSON.stringify(success(ref, null))) - 4;
  return (config.viewerMaxBufferBytes || DEFAULT_CONFIG.viewerMaxBufferBytes) - envelope;
}

/**
 * A batch lives only for the synchronous delivery of one result.
 * The body is identical across readers but IDs and byte limits are not.
 * @param {ReturnType<typeof success>} frame @param {ReplyBatch} [batch]
 */
function encode(frame, batch) {
  try {
    if (batch && frame.type === "result" && batch.op === frame.op && batch.value === frame.data) {
      if (!requestId.is(frame.id)) return null;
      if (!batch.prefix) {
        if (!isResultFrame(frame) && !isMutationResult(frame)) return null;
        const body = JSON.stringify({ ...frame, id: undefined });
        batch.prefix = prepareText(body.slice(0, -1) + ',"id":');
      }
      const suffix = JSON.stringify(frame.id) + "}";
      return { data: batch.prefix.data + suffix, bytes: batch.prefix.bytes + Buffer.byteLength(suffix) };
    }
    const valid = frame.type === "result" ? isResultFrame(frame) || isMutationResult(frame) : isUpdateFrame(frame);
    return valid ? prepareText(JSON.stringify(frame)) : null;
  } catch {
    // Capability-specific row extensions can still fail serialization.
    return null;
  }
}

/**
 * Only a successful data delivery establishes a live subscription. Sending
 * a fallback error retires that reader, even when the error itself fits.
 * @param {Outbound} socket @param {Reference} ref @param {WireLimits} config @param {unknown} data @param {ReplyType} [type]
 * @param {ReplyBatch} [batch]
 */
function respond(socket, ref, config, data, type = "result", batch) {
  const payload = encode(success(ref, data, type), batch);
  if (payload && payload.bytes <= (config.viewerMaxBufferBytes || DEFAULT_CONFIG.viewerMaxBufferBytes)) {
    return sendPrepared(socket, payload, config);
  }
  // A malformed receipt cannot establish whether a write committed.
  const code = isMutationOp(ref.op)
    ? (payload ? "already_applied" : "result_unknown")
    : (payload ? "payload_too_large" : "server_error");
  send(socket, { ...failure(ref, code), type }, config);
  return false;
}

module.exports = { ReadFailure, validReference, failure, refuse, success, dataBudget, respond };
