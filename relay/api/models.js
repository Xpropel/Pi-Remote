"use strict";

const { DATA_LIMITS, isModelsFrame, isModelsData, matchesSettingsPage, modelReceiptCheck } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { requireContentKey, publishChange } = require("./settings");

/**
 * @import { QueryFrame, MutationFrame, ModelChange } from "./contract.mjs"
 * @import { Reader, Viewer } from "./queries"
 * @import { Connected } from "./host"
 * @import { SettingsScope } from "./settings"
 * @typedef {QueryFrame<"models.providers" | "models.list" | "models.discover">} Read
 * @typedef {MutationFrame<"models.update">} Write
 */

/** @param {unknown} value */
const byteLength = value => Buffer.byteLength(JSON.stringify(value));

/** @param {string | undefined} value */
function publicEndpoint(value) {
  if (value === undefined) return true;
  if (/[?#\\\s]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !!parsed.hostname && !parsed.username && !parsed.password;
  } catch { return false; }
}

/** @param {{baseUrl?: string, baseUrlHidden?: boolean}} row */
function safeService(row) {
  return !(row.baseUrlHidden && row.baseUrl) && publicEndpoint(row.baseUrl);
}

// Check operation-specific invariants in addition to the wire schema.
// A valid but unrelated page, endpoint or confirmation must never replace
// a viewer selection. Unknown provider response fields are not forwarded.
/** @param {Read} frame @param {unknown} data */
function accepted({ op, params: input }, data) {
  switch (op) {
    case "models.providers": {
      if (!isModelsData(op, data)) return null;
      const rows = data.providers;
      if (!matchesSettingsPage(input, data) || new Set(rows.map(x => x.id)).size !== rows.length) return null;
      if (!rows.every(safeService)) return null;
      break;
    }
    case "models.list": {
      if (!isModelsData(op, data)) return null;
      const rows = data.models;
      if (!matchesSettingsPage(input, data) ||
          new Set(rows.map(x => JSON.stringify([x.provider, x.id]))).size !== rows.length) return null;
      if (!rows.every(x => safeService(x) && (!input.provider || x.provider === input.provider) &&
          (!input.availableOnly || x.available))) return null;
      break;
    }
    case "models.discover": {
      if (!isModelsData(op, data)) return null;
      if (data.provider !== input.provider || data.revision !== input.ifRevision || !publicEndpoint(data.endpoint)) return null;
      const ids = new Set(data.models.map(x => x.id));
      if (ids.size !== data.models.length || data.totalFound < ids.size ||
          data.truncated !== (data.totalFound !== ids.size) || data.existingIds.some(x => !ids.has(x)) ||
          data.existingIds.length !== new Set(data.existingIds).size) return null;
      break;
    }
    default: return null;
  }
  if (data.deviceId !== input.deviceId) return null;
  if (byteLength(data) > DATA_LIMITS.modelBytes) throw new ReadFailure("payload_too_large");
  return data;
}

/** @param {ModelChange} change @param {Viewer} socket @param {Connected} device */
function validateChange(change, socket, device) {
  if (change.kind === "models.import" && new Set(change.models.map(x => x.id)).size !== change.models.length) {
    throw new ReadFailure("bad_args");
  }
  const url = change.kind === "model.save" ? change.model.baseUrl :
    change.kind === "provider.save" ? change.patch.baseUrl : undefined;
  if (url != null && !publicEndpoint(url)) throw new ReadFailure("bad_args");
  if (change.kind === "provider.save" && change.credential.action === "replace") requireContentKey(socket, device);
}

/** @param {unknown} payload */
function check(payload) {
  if (byteLength(payload) > DATA_LIMITS.modelBytes) throw new ReadFailure("payload_too_large");
  return isModelsFrame(payload);
}

/**
 * @param {SettingsScope} scope @param {Viewer} socket
 * @param {Read | Write} frame @param {Reader} reader
 */
function modelRequest(scope, socket, frame, reader) {
  const { host, accountId, operations } = scope;
  const { op, params } = frame;
  const target = { ...params, op };
  if (byteLength(target) > DATA_LIMITS.modelBytes) throw new ReadFailure("payload_too_large");
  if (frame.op !== "models.update") {
    const device = host.select(accountId, params.deviceId);
    return host.request({
      device, type: "models_request", result: "models_result", cancel: "models_cancel",
      timeout: op === "models.discover" ? 15000 : 10000, params: target, check,
    }, reader, data => accepted(frame, data));
  }
  operations.run(socket, frame, reader, result => {
    const device = host.select(accountId, frame.params.deviceId);
    validateChange(frame.params.change, socket, device);
    const confirms = modelReceiptCheck(frame.params);
    host.request({
      device, type: "models_request", result: "models_result", write: true, params: target, check,
    }, {
      reply(data) {
        result.reply(data);
        if (data.changed) publishChange(scope, "models", data);
      },
      fail: result.fail,
    }, data => isModelsData("models.update", data) && confirms(data) ? data : null);
  });
}

module.exports = { modelRequest };
