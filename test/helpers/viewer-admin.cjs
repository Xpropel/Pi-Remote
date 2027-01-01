"use strict";
const { randomUUID } = require("node:crypto");

function managementScope(connection) {
  const { accountId: ifAccountId, boot: ifBoot } = connection.frames.find(f => f.type === "auth_result" && f.ok);
  return { ifAccountId, ifBoot };
}
function viewerList(connection, id, adminToken, options = {}) {
  return { type: "query", op: "viewers.list", id, adminToken, params: { ...managementScope(connection), ...options } };
}
function viewerChange(connection, op, id, adminToken, data) {
  return { type: "mutation", op, id, adminToken, idempotencyKey: randomUUID(),
    params: { ...managementScope(connection), ...data } };
}

function reviewed(connection, viewerId) {
  return connection.frames.findLast(f => f.ok && (f.op === "viewers.register" || f.op === "viewers.update") && f.data?.viewerId === viewerId)?.data.registration;
}
function revokeViewer(connection, id, adminToken, viewerId, ifRegistration = reviewed(connection, viewerId)) {
  return viewerChange(connection, "viewers.revoke", id, adminToken, { viewerId, ifRegistration });
}
module.exports = { viewerList, viewerChange, revokeViewer, reviewed };
