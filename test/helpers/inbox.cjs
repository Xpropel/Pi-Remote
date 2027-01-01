"use strict";
const { randomUUID } = require("node:crypto");

function inboxTarget(row) {
  return {
    ifAccountId: row.accountId, roomId: row.roomId, deviceId: row.deviceId ?? null, key: row.key,
    expectedAt: row.at, ifReceiptId: row.receiptId ?? "0".repeat(32),
  };
}

function inboxMutation(row, op = "inbox.dismiss", id = randomUUID(), patch = {}) {
  return { type: "mutation", id, idempotencyKey: randomUUID(), op, params: { ...inboxTarget(row), ...patch } };
}

module.exports = { inboxTarget, inboxMutation };
