"use strict";

const { DATA_LIMITS, isMcpFrame, isMcpData, matchesSettingsPage } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { projectTarget, requireContentKey, publishChange } = require("./settings");

function inScope(row, workspace) {
  if ((workspace === null) !== (row.source === "global")) return false;
  if (row.transport === "unknown" && row.editable) return false;
  return !row.shadowsGlobal || row.source === "project" || row.source === "override";
}

// Validate what the relay can independently observe. Only the computer
// and the originating viewer can inspect the sealed edit or new name.
function accept(op, params, workspace, data) {
  if (!isMcpData(op, data) || data.deviceId !== params.deviceId || data.workspace !== workspace) return null;
  if (Buffer.byteLength(JSON.stringify(data)) > DATA_LIMITS.mcpBytes) throw new ReadFailure("payload_too_large");
  if (op === "mcp.servers") {
    const rows = data.servers;
    if (!matchesSettingsPage(params, data)) return null;
    if (new Set(rows.map(row => row.name)).size !== rows.length) return null;
    const query = params.query?.toLowerCase();
    if (rows.some(row => !inScope(row, workspace) || (query && !row.name.toLowerCase().includes(query)))) return null;
    return data;
  }
  if (data.changed === (data.revision === params.ifRevision)) return null;
  const { change, name } = params;
  if (change.kind === "remove") return data.changed && data.removed === name ? data : null;
  if (data.removed) {
    // Clearing the last property of a project override can remove it.
    return workspace && change.kind === "settings" && data.removed === name &&
      data.changed && Object.values(change.patch).every(field => field === null) ? data : null;
  }
  if (!inScope(data.server, workspace)) return null;
  if (change.kind === "settings") {
    if (data.server.name !== name) return null;
    for (const [key, value] of Object.entries(change.patch)) {
      if (value !== null && data.server[key] !== value) return null;
    }
  }
  return data;
}

function mcpRequest(scope, socket, frame, reader) {
  const { host, accountId, operations } = scope;
  const { op, params } = frame;
  const write = op === "mcp.update";
  function execute(result) {
    const device = host.select(accountId, params.deviceId);
    const workspace = projectTarget(device, params.workspace);
    const { accessRevision, ...fields } = params;
    if (workspace) fields.workspace = workspace;
    if (write && params.change.kind === "sealed") requireContentKey(socket, device);
    // Only the computer can inspect a sealed edit. Bind the relay's
    // execution policy outside the viewer-supplied mutation.
    if (write) fields.allowProcess = scope.config.allowRemoteBash !== false;
    const proof = fields.change?.kind === "sealed" ? { ...fields, change: { kind: "sealed" } } : fields;
    const finish = write ? {
      reply(data) {
        result.reply(data);
        if (data.changed) publishChange(scope, "mcp", data);
      },
      fail: result.fail,
    } : result;
    host.request({
      device, type: "mcp_request", result: "mcp_result", write, params: { ...fields, op },
      timeout: write ? 15000 : 8000,
      check(payload) {
        // Include the routing metadata and a Unicode workspace in the
        // framing allowance in addition to the opaque ciphertext.
        if (Buffer.byteLength(JSON.stringify(payload)) > DATA_LIMITS.mcpBytes + 20480) throw new ReadFailure("payload_too_large");
        return isMcpFrame(payload);
      },
    }, finish, accept.bind(null, op, proof, workspace));
  }
  if (write) operations.run(socket, frame, reader, execute);
  else execute(reader);
}

module.exports = { mcpRequest };
