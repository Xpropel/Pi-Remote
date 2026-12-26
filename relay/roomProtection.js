"use strict";

const { cleanEncMeta, sameEncMeta, isEnvelope, remoteEnvelopeOf, cleanEchoH, cleanCid } = require("./store/codec");
const { hasCap } = require("./wire");
const { validCiphertext } = require("./protectedPayload");
const { limits } = require("./protocol.json");
const { checkShellOutput } = require("./terminal");

function declaration(value) {
  if (!value?.enc) return null;
  if (value.enc === 1) return cleanEncMeta(value);
  if (typeof value.enc !== "object" || value.ackFp != null || value.rckWrap != null) return null;
  return cleanEncMeta(value.enc);
}

function pendingHistory(info) {
  return !!(info.indexing || info.indexFailed || (!info.enc && (info.msgCount || info.seq)));
}

// Evaluate before touching a live owner, clearing an epoch, or taking a
// room online. A probe only reserves the writer. The next declaration
// confirms that the host has unwrapped the exact key returned by the
// probe. The host may have used an older account key it still holds.
function registration(socket, claim, store) {
  const keyed = socket._state.auth === "key";
  const meta = declaration(claim);
  if ((claim.enc && !meta) || (meta && !hasCap(socket, "crypto.content"))) return null;
  if (!keyed && !meta) return { sealing: false };
  if (keyed && meta && !/^[A-Za-z0-9+/]{80}$/.test(meta.rckWrap)) return null;
  const info = store.info(claim.id);
  const prior = info.enc ? store.encInfo(claim.id) : null;
  if (meta && prior && !sameEncMeta(prior, meta)) return null;
  if (keyed && meta && !prior && !info.indexing && meta.ackFp !== socket._state.ackFp) return null;
  const waiting = pendingHistory(info);
  return { sealing: keyed && (!meta || waiting), install: meta && !waiting ? meta : null, waiting };
}

const BODY_FIELDS = new Set(["role", "enc", "h", "ct", "echoH"]);
const REMOTE_FIELDS = new Set(["type", "enc", "h", "ct", "cid", "at"]);
function sealedMessage(message) {
  return isEnvelope(message) && (message.echoH === undefined || !!cleanEchoH(message.echoH)) &&
    Object.keys(message).every(key => BODY_FIELDS.has(key));
}

// Encrypted event frames are also broadcast directly. The storage layer
// projects envelopes onto known fields, but that alone cannot protect
// subscribers from a second, plaintext copy in the same live event.
function sealedTool(value) {
  return value === undefined || (value?.enc === 1 && Object.keys(value).length === 2 &&
    validCiphertext(value.ct, limits.roomCommandCtMax));
}

// Correlation only applies to completed user messages. The delivery
// proof binds the live event, never the Pi transcript or stored anchor.
function validDelivery(event, sealed) {
  if (event.cid === undefined && event.delivery === undefined) return true;
  if (event.type !== "message_end" || event.message?.role !== "user" || !cleanCid(event.cid)) return false;
  if (!sealed) return event.delivery === undefined;
  const proof = event.delivery;
  return proof?.enc === 1 && Object.keys(proof).length === 2 &&
    validCiphertext(proof.ct, limits.messageDeliveryCtMax);
}

function sealedEvent(event) {
  switch (event.type) {
    case "message_start":
    case "message_end":
      return sealedMessage(event.message) && validDelivery(event, true) &&
        Object.keys(event).every(key => key === "type" || key === "message" || key === "cid" || key === "delivery");
    case "message_update": {
      const delta = event.assistantMessageEvent;
      if (event.message !== undefined && !sealedMessage(event.message)) return false;
      if (!delta) return true;
      return delta.partial === undefined && delta.content === undefined && delta.toolCall === undefined &&
        (delta.delta === undefined || (delta.enc === 1 && typeof delta.delta === "string"));
    }
    case "remote_message":
      return !!remoteEnvelopeOf(event) && Object.keys(event).every(key => REMOTE_FIELDS.has(key));
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return sealedTool(event.args) && sealedTool(event.result) && sealedTool(event.partialResult) &&
        event.input === undefined && event.details === undefined && event.structuredContent === undefined;
    case "dialog_open":
      return ["title", "message", "options", "placeholder", "prefill"].every(key => event[key] === undefined);
    case "dialog_close":
      return !event.note;
    case "ui_prompt_start":
    case "ui_prompt_end":
      return !event.title;
    case "ext_notify":
      return !event.message;
    case "shell_output":
      return checkShellOutput(event);
    case "bash_execution_update":
      return event.enc === 1 && validCiphertext(event.delta, limits.roomCommandCtMax) &&
        Object.keys(event).every(key => key === "type" || key === "id" || key === "enc" || key === "delta");
    case "ext_status":
      return event.textEnc?.enc === 1 && Object.keys(event.textEnc).length === 2 &&
        validCiphertext(event.textEnc.ct, limits.sealedQueueCtMax) &&
        event.statuses && typeof event.statuses === "object" && !Array.isArray(event.statuses) &&
        Object.keys(event.statuses).length === 0 && Array.isArray(event.widgets) && !event.widgets.length;
    case "remote_queue_state":
      return event.enc === 1 && Number.isSafeInteger(event.rev) && event.rev >= 0 &&
        Object.keys(event).length === 4 && validCiphertext(event.ct, limits.sealedQueueCtMax);
    case "queue_update":
    case "entry_appended":
    case "provider_stream_event":
      return false;
    default:
      return true;
  }
}

module.exports = { declaration, pendingHistory, registration, sealedEvent, sealedMessage, validDelivery };
