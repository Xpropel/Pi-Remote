"use strict";
const { isProfileData, isProfileUpdate } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { send } = require("../wire");
const { canonicalJson } = require("../pairing");
const { projectTarget, publishChange } = require("./settings");
const { sameProject } = require("../fileTarget");

function flattened(patch) {
  const applied = {};
  for (const [key, value] of Object.entries(patch)) {
    if (["images", "compaction", "piRemote"].includes(key)) {
      for (const [name, field] of Object.entries(value)) applied[key + "." + name] = field;
    } else applied[key] = value;
  }
  return applied;
}

function changed({ rooms, config, accountId }, { deviceId, workspace, revision }) {
  const data = { deviceId, workspace, revision };
  publishChange({ rooms, config, accountId }, "profile", data);
  for (const room of rooms.map.values()) {
    if (!room.online || room.accountId !== accountId || room.deviceId !== deviceId) continue;
    if (workspace && !sameProject(workspace, room.cwd, room.platform)) continue;
    send(room.local, { type: "profile_changed", ...data }, config);
  }
}

// Validate against the exact scope before forwarding. A missing or
// removed workspace cannot turn a project edit into a global change.
function profileRequest(scope, input, reader, write = false) {
  const { host, accountId } = scope;
  const device = host.select(accountId, input.deviceId);
  const workspace = projectTarget(device, input.workspace);
  const params = workspace ? { workspace } : {};
  if (write) Object.assign(params, { ifRevision: input.ifRevision, patch: input.patch });
  const applied = write && canonicalJson(flattened(input.patch));
  host.request({
    device, type: write ? "profile_update" : "profile_read", result: "profile_result", params, write,
    timeout: write ? 15000 : 8000,
  }, reader, data => {
    if (!(write ? isProfileUpdate(data) : isProfileData(data))) return null;
    if (data.deviceId !== device.id || data.workspace !== workspace) return null;
    if (write && canonicalJson(data.applied) !== applied) return null;
    return data;
  });
}

function updateProfile(scope, socket, frame, reader) {
  const { operations } = scope;
  operations.run(socket, frame, reader, result => {
    const onChange = {
      reply(data) {
        result.reply(data);
        changed(scope, data);
      },
      fail: result.fail,
    };
    profileRequest(scope, frame.params, onChange, true);
  });
}

module.exports = { profileRequest, updateProfile };
