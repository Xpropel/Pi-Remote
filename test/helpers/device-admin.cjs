// Build the same protocol 5 mutation documents that a viewer sends.
// Each call starts a new intent. Tests of retries retain the original key.
const { randomUUID } = require("node:crypto");

function deviceAdmin(relay, id, op, adminToken, params) {
  return {
    type: "mutation", op, id, idempotencyKey: randomUUID(), ...(adminToken !== undefined && { adminToken }),
    params: { ifAccountId: relay.cfg.accountId || "admin", ifBoot: relay.rooms.boot, ...params },
  };
}
function issuePairing(relay, id, token, params = {}) {
  return deviceAdmin(relay, id, "pairings.create", token, params);
}
function revokeRegistration(relay, id, token, deviceId, ifPairRef) {
  if (ifPairRef === undefined) {
    const snapshot = relay.rooms.deviceSnapshot(relay.cfg.accountId || "admin");
    ifPairRef = snapshot.find(device => device.id === deviceId)?.pairRef ?? null;
  }
  return deviceAdmin(relay, id, "devices.revoke", token, { deviceId, ifPairRef });
}

module.exports = { issuePairing, revokeRegistration };
