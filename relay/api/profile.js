"use strict";
const { isProfileData, isProfileUpdate, matchesProfileUpdate } = require("./contract.mjs");
const { send } = require("../wire");
const { projectTarget, publishChange } = require("./settings");
const { sameProject } = require("../fileTarget");

/**
 * @import { QueryMap, MutationFrame, ProfileChanged } from "./contract.mjs"
 * @import { Reader, Viewer } from "./queries"
 * @import { SettingsScope } from "./settings"
 * @typedef {QueryMap["profile.read"]["params"]} Target
 */

/** @param {SettingsScope} scope @param {ProfileChanged} change */
function changed({ rooms, config, accountId }, { deviceId, workspace, revision }) {
  const data = { deviceId, workspace, revision };
  publishChange({ rooms, config, accountId }, "profile", data);
  for (const room of rooms.map.values()) {
    if (!room.online || room.accountId !== accountId || room.deviceId !== deviceId) continue;
    if (workspace && !sameProject(workspace, room.cwd, room.platform)) continue;
    send(room.local, { type: "profile_changed", ...data }, config);
  }
}

// Resolve the registered project for every dispatched request. A removed
// workspace cannot turn a project edit into a global change.
/** @param {SettingsScope} scope @param {Target} input */
function route({ host, accountId }, input) {
  const device = host.select(accountId, input.deviceId);
  const workspace = projectTarget(device, input.workspace);
  return { device, workspace, params: workspace ? { workspace } : {} };
}

/** @param {SettingsScope} scope @param {Target} input @param {Reader} reader */
function profileRequest(scope, input, reader) {
  const { device, workspace, params } = route(scope, input);
  scope.host.request({
    device, type: "profile_read", result: "profile_result", params, timeout: 8000,
  }, reader, data => isProfileData(data) && data.deviceId === device.id && data.workspace === workspace ? data : null);
}

/**
 * @param {SettingsScope} scope @param {Viewer} socket
 * @param {MutationFrame<"profile.update">} frame @param {Reader} reader
 */
function updateProfile(scope, socket, frame, reader) {
  scope.operations.run(socket, frame, reader, result => {
    const { device, workspace, params } = route(scope, frame.params);
    const { ifRevision, patch } = frame.params;
    const edit = { ...params, ifRevision, patch };
    scope.host.request({
      device, type: "profile_update", result: "profile_result", params: edit, write: true, timeout: 15000,
    }, {
      reply(data) {
        result.reply(data);
        if (data.revision !== ifRevision) changed(scope, data);
      },
      fail: result.fail,
    }, data => {
      if (!isProfileUpdate(data) || data.deviceId !== device.id || data.workspace !== workspace) return null;
      return matchesProfileUpdate(edit, data) ? data : null;
    });
  });
}

module.exports = { profileRequest, updateProfile };
