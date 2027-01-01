"use strict";

const {
  DATA_LIMITS, isMcpFrame, isMcpData, matchesSettingsPage, matchesSettingsRevision, matchesMcpScope, matchesMcpFields,
} = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { projectTarget, requireContentKey, publishChange } = require("./settings");

/**
 * @import { QueryFrame, MutationFrame, McpChange, McpData } from "./contract.mjs"
 * @import { Reader, Viewer } from "./queries"
 * @import { SettingsScope } from "./settings"
 * @typedef {QueryFrame<"mcp.servers">} Read
 * @typedef {MutationFrame<"mcp.update">} Write
 * @typedef {{deviceId: string, workspace: string | null}} Target
 * @typedef {Target & {ifRevision: string, name: string,
 *   change: Exclude<McpChange, {kind: "sealed"}> | {kind: "sealed"}}} Confirmation
 */

/** @param {Target} target @param {McpData} data */
function matchesTarget({ deviceId, workspace }, data) {
  if (data.deviceId !== deviceId || data.workspace !== workspace) return false;
  if (Buffer.byteLength(JSON.stringify(data)) > DATA_LIMITS.mcpBytes) throw new ReadFailure("payload_too_large");
  return true;
}

/** @param {Read["params"]} input @param {Target} target @param {unknown} data */
function acceptPage(input, target, data) {
  if (!isMcpData("mcp.servers", data) || !matchesTarget(target, data) || !matchesSettingsPage(input, data)) return null;
  const query = input.query?.toLowerCase();
  const names = new Set();
  for (const row of data.servers) {
    if (!matchesMcpScope(row, target.workspace !== null) || names.has(row.name) ||
        (query && !row.name.toLowerCase().includes(query))) return null;
    names.add(row.name);
  }
  return data;
}

// Only the computer and originating viewer can inspect a sealed edit or
// a new name. No sealed body is needed while waiting for the receipt.
/** @param {Confirmation} input @param {unknown} data */
function acceptUpdate(input, data) {
  if (!isMcpData("mcp.update", data) || !matchesTarget(input, data) ||
      !matchesSettingsRevision(input.ifRevision, data)) return null;
  const { change, name, workspace } = input;
  if ("removed" in data) {
    // Clearing the last property of a project override can remove it.
    const cleared = workspace && change.kind === "settings" && Object.values(change.patch).every(value => value === null);
    return data.changed && data.removed === name && (change.kind === "remove" || cleared) ? data : null;
  }
  if (change.kind === "remove" || !matchesMcpScope(data.server, workspace !== null)) return null;
  if (change.kind === "settings" && (data.server.name !== name || !matchesMcpFields(data.server, change.patch))) return null;
  return data;
}

/** @param {unknown} payload */
function check(payload) {
  // Include the routing metadata and a Unicode workspace in the
  // framing allowance in addition to the opaque ciphertext.
  if (Buffer.byteLength(JSON.stringify(payload)) > DATA_LIMITS.mcpBytes + 20480) throw new ReadFailure("payload_too_large");
  return isMcpFrame(payload);
}

/**
 * @param {SettingsScope} scope @param {Viewer} socket
 * @param {Read | Write} frame @param {Reader} reader
 */
function mcpRequest(scope, socket, frame, reader) {
  const { host, accountId, operations } = scope;
  const { op, params } = frame;
  const { deviceId } = params;
  if (op === "mcp.servers") {
    const device = host.select(accountId, deviceId);
    const workspace = projectTarget(device, params.workspace);
    const { accessRevision, ...fields } = params;
    if (workspace) fields.workspace = workspace;
    return host.request({
      device, type: "mcp_request", result: "mcp_result", params: { ...fields, op }, timeout: 8000, check,
    }, reader, data => acceptPage(params, { deviceId, workspace }, data));
  }
  operations.run(socket, frame, reader, result => {
    const device = host.select(accountId, deviceId);
    const workspace = projectTarget(device, params.workspace);
    const { change, name, ifRevision } = params;
    if (change.kind === "sealed") requireContentKey(socket, device);
    /** @type {Confirmation} */
    const proof = { deviceId, workspace, name, ifRevision, change: change.kind === "sealed" ? { kind: "sealed" } : change };
    // The relay sets process policy independently of the viewer request.
    const allowProcess = scope.config.allowRemoteBash !== false;
    host.request({
      device, type: "mcp_request", result: "mcp_result", write: true, timeout: 15000, check,
      params: { op, ...(workspace && { workspace }), name, ifRevision, change, allowProcess },
    }, {
      reply(data) {
        result.reply(data);
        if (data.changed) publishChange(scope, "mcp", data);
      },
      fail: result.fail,
    }, acceptUpdate.bind(null, proof));
  });
}

module.exports = { mcpRequest };
