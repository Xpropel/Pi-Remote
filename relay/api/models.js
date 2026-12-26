"use strict";

const { DATA_LIMITS, isModelsFrame, isModelsData } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { checkPage, requireContentKey, publishChange } = require("./settings");

const byteLength = value => Buffer.byteLength(JSON.stringify(value));

function publicEndpoint(value) {
  if (value === undefined) return true;
  if (/[?#\\\s]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !!parsed.hostname && !parsed.username && !parsed.password;
  } catch { return false; }
}

function safeService(row) {
  return !(row.baseUrlHidden && row.baseUrl) && publicEndpoint(row.baseUrl);
}

// Check operation-specific invariants in addition to the wire schema.
// A valid but unrelated page, endpoint or confirmation must never replace
// a viewer selection. Unknown provider response fields are not forwarded.
function accepted(op, input, data) {
  if (!isModelsData(op, data) || data.deviceId !== input.deviceId) return null;
  if (byteLength(data) > DATA_LIMITS.modelBytes) throw new ReadFailure("payload_too_large");
  switch (op) {
    case "models.providers": {
      const rows = data.providers;
      if (!checkPage(input, data, rows) || new Set(rows.map(x => x.id)).size !== rows.length) return null;
      if (!rows.every(x => safeService(x) && x.modelCount >= x.availableCount)) return null;
      if (rows.reduce((sum, row) => sum + row.availableCount, 0) > data.availableCount) return null;
      break;
    }
    case "models.list": {
      const rows = data.models;
      if (!checkPage(input, data, rows) ||
          new Set(rows.map(x => JSON.stringify([x.provider, x.id]))).size !== rows.length) return null;
      if (!rows.every(x => safeService(x) && (!input.provider || x.provider === input.provider) &&
          (!input.availableOnly || x.available))) return null;
      break;
    }
    case "models.discover": {
      if (data.provider !== input.provider || data.revision !== input.ifRevision || !publicEndpoint(data.endpoint)) return null;
      const ids = new Set(data.models.map(x => x.id));
      if (ids.size !== data.models.length || data.totalFound < ids.size ||
          data.truncated !== (data.totalFound !== ids.size) || data.existingIds.some(x => !ids.has(x)) ||
          data.existingIds.length !== new Set(data.existingIds).size) return null;
      break;
    }
    case "models.update": {
      if (data.provider !== input.provider || (data.changed && data.revision === input.ifRevision)) return null;
      const importing = input.change.kind === "models.import";
      if (importing !== Object.hasOwn(data, "added")) return null;
      if (importing && data.added + data.existing !== input.change.models.length) return null;
      break;
    }
    default: return null;
  }
  return data;
}

function validateChange(input, socket, device) {
  const change = input.change;
  if (change.kind === "models.import" && new Set(change.models.map(x => x.id)).size !== change.models.length) {
    throw new ReadFailure("bad_args");
  }
  const url = change.model?.baseUrl ?? change.patch?.baseUrl;
  if (url != null && !publicEndpoint(url)) throw new ReadFailure("bad_args");
  if (change.credential?.action !== "replace") return;
  requireContentKey(socket, device);
}

function modelRequest(scope, socket, frame, reader) {
  const { host, accountId, operations } = scope;
  const { op, params } = frame;
  const write = op === "models.update";
  const target = { ...params, op };
  if (byteLength(target) > DATA_LIMITS.modelBytes) throw new ReadFailure("payload_too_large");
  const execute = result => {
    const device = host.select(accountId, params.deviceId);
    if (write) validateChange(params, socket, device);
    const finish = write ? {
      reply(data) {
        result.reply(data);
        if (data.changed) publishChange(scope, "models", data);
      },
      fail: result.fail,
    } : result;
    host.request({
      device, type: "models_request", result: "models_result", cancel: write ? undefined : "models_cancel",
      timeout: op === "models.discover" ? 15000 : 10000, write, params: target,
      check(payload) {
        if (byteLength(payload) > DATA_LIMITS.modelBytes) throw new ReadFailure("payload_too_large");
        return isModelsFrame(payload);
      },
    }, finish, data => accepted(op, params, data));
  };
  if (write) operations.run(socket, frame, reader, execute);
  else execute(reader);
}

module.exports = { modelRequest };
