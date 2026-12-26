"use strict";
const { allows, projectKey } = require("./sessionAccess");
const { sourceFor } = require("./sessionSources");
const { safeId } = require("./util");

// A room id identifies a Pi session, not its copy on a particular
// computer. A workspace key must not depend on the relay's OS.
function targetFor(accountId, deviceId, cwd, policy) {
  if (!safeId(deviceId) || !policy || !allows(policy, cwd)) return null;
  const platform = policy.platform;
  const project = projectKey(cwd, platform);
  if (!project) return null;
  const source = sourceFor(policy, project);
  return { accountId, deviceId, cwd, platform, project, ...(source && { source }) };
}

function bindWriter({ index, store }, accountId, deviceId, claim, existing, policy) {
  const restricted = policy?.fenced || index.hasProjectRestrictions(accountId);
  if (!policy && !restricted) return true;
  const target = targetFor(accountId, deviceId, claim.cwd, policy);
  if (!target) return !restricted;
  // Live registry entries hold prompts and dialog state independently of
  // the transcript store. Never transfer that state with the room name.
  if (existing && (existing.deviceId !== deviceId ||
      projectKey(existing.cwd, target.platform) !== target.project)) return false;
  return store.bindTranscript(claim.id, target, { allowLegacy: !restricted, replace: !existing });
}

// For a restricted library require three independent facts: a current
// grant, a visible observation, and the transcript for this exact copy.
// A catalog on a second device cannot vouch for the first device's file.
function coldTarget({ index, store, devices }, accountId, roomId, expectedDeviceId) {
  if (!safeId(roomId) || (expectedDeviceId !== undefined && !safeId(expectedDeviceId))) return null;
  const entries = expectedDeviceId
    ? [index.getDeviceRow(accountId, expectedDeviceId)]
    : index.listDevices(accountId);
  let found;
  for (const entry of entries) {
    if (!entry?.sessionPolicy || devices.get(entry.id)?.accessFailed) continue;
    const row = index.getSession(accountId, entry.id, roomId);
    if (!row || row.deleted) continue;
    const target = targetFor(accountId, entry.id, row.cwd, entry.sessionPolicy);
    if (!target || !store.hasTranscript(roomId, target)) continue;
    if (found) return null;
    found = target;
  }
  return found || null;
}

module.exports = { bindWriter, coldTarget };
