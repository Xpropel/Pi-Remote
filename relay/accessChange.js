"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { ACCESS_FILE } = require("./access");
const { allows, nextPolicy, sourceChanged } = require("./sessionAccess");
const { hostDisconnected } = require("./commands");
const { send, errorFrame } = require("./wire");
const { log, safeEqual, safeId } = require("./util");

// The local installer changes .env while both listeners are stopped.
// Apply a narrower local policy before loading notifications or opening
// either port. A restart alone can never widen access to cached history.
// Standalone relays have no co-located device profile.
function localPolicy(index, config) {
  const file = config[ACCESS_FILE];
  if (!config.personalAccess || !file || path.basename(path.dirname(file)) !== "relay" ||
      path.basename(file) !== "config.json") return null;
  const root = path.dirname(path.dirname(file));
  const envFile = path.join(root, ".env");
  if (!fs.lstatSync(envFile, { throwIfNoEntry: false })) return null;
  const { readPair } = require("../deploy/lib/personal-config.cjs");
  const { loadConfig } = require("../deploy/lib/attach-env.cjs");
  const { pinnedSessionProjects } = require("../deploy/lib/config-io.cjs");
  const { vars } = readPair(root);
  const local = loadConfig(envFile);
  if (local.sessionAccess !== "projects") return null;
  if (!safeId(local.deviceId) || local.accountId !== config.accountId ||
      !safeEqual(vars.PI_REMOTE_TOKEN, config.localToken)) {
    throw new Error("The local project restriction has no matching device. Check the personal installation before starting.");
  }
  const projects = [...pinnedSessionProjects(local.projects, process.platform, fs).values()];
  const previous = index.getDeviceRow(local.accountId, local.deviceId);
  const result = index.upsertDevice(local.accountId, {
    id: local.deviceId, name: previous?.name || local.deviceName, lastAttachAt: previous?.lastAttachAt || 0,
    projects, platform: process.platform, sessionAccess: "projects",
  });
  if (!result.ok || !result.row?.sessionPolicy) throw new Error("Cannot activate local project sharing.");
  // Materialize the intersection even if the account currently has no
  // watchers, scheduled messages or pending notifications.
  index.sessionCatalog(local.accountId, local.deviceId);
  return { accountId: local.accountId, deviceId: local.deviceId, policy: result.row.sessionPolicy };
}

function sharedTarget(index, rooms, entry) {
  const { accountId, deviceId, roomId } = entry;
  if (!deviceId) return { shared: !index.hasProjectRestrictions(accountId) };
  const policy = index.sessionPolicy(accountId, deviceId);
  if (!policy) return { shared: !entry._accessRevision };
  const { revision, previous, fenced } = policy;
  if (!fenced) return { revision, shared: true };
  const current = rooms.peek(roomId);
  let shared;
  if (current?.online && current.accountId === accountId && current.deviceId === deviceId) {
    shared = allows(policy, current.cwd, current.platform);
  } else {
    const row = index.getSession(accountId, deviceId, roomId);
    shared = !!(row && !row.deleted && allows(policy, row.cwd));
  }
  return { revision, previous, shared, fenced };
}

// This transition has no authority to delete a Pi file, a stored room,
// a receipt or a draft. Revoke transport access before publishing the
// new device. Neither an outstanding query nor a coalesced command can
// carry previously visible data into the new selection.
function withdraw(context, entry, policy) {
  const { config, rooms, store, host, usage, fileCache } = context;
  const { id: deviceId, accountId } = entry;
  usage.withdraw(accountId, deviceId);
  rooms.archiveCache.drop(entry);
  fileCache.withdraw(accountId, deviceId);
  for (const viewer of rooms.viewers) {
    if (viewer._state?.accountId !== accountId) continue;
    if (viewer._viewerFlow?.pendingBytes) {
      // A queued roster can contain several devices and private prompts.
      // Invalidate that unsent frame. Reconnect with an exact snapshot.
      viewer._viewerFlow.stop();
      viewer.close(1013, "Shared projects changed");
    }
    viewer._dataQueries?.withdraw(deviceId);
    if (viewer._room?.deviceId !== deviceId) continue;
    viewer._viewerFlow?.leave();
    viewer._room.viewers.delete(viewer);
    viewer._room = null;
  }
  if (entry.conn) host.disconnect(entry.conn);
  for (const pending of rooms.commandWaiters.values()) {
    if ((pending.deviceId || pending.room?.deviceId) === deviceId) hostDisconnected(rooms, pending, config);
  }
  for (const [key, cached] of rooms.dedupe) {
    if (cached.accessDevice === deviceId) rooms.dedupe.delete(key);
  }
  for (const room of rooms.map.values()) {
    if (room.accountId !== accountId || room.deviceId !== deviceId) continue;
    if (policy && allows(policy, room.cwd, room.platform) && !sourceChanged(policy, room.cwd)) continue;
    const socket = room.local;
    room.local = null;
    room.online = false;
    if (socket?._room === room) {
      socket._room = null;
      send(socket, errorFrame("session_outside_root"), config);
      socket.close(4003, "Project is no longer shared");
    }
    rooms.reapShell(room.id);
    store.releaseCache?.(room.id);
  }
  if (policy) {
    rooms.schedule?.store.restrict(accountId, deviceId);
    // Inbox entries are notifications, not a permanent message archive.
    // Prune only those that no longer have a visible target.
    if (rooms.inbox?.purgeSessions(accountId, item =>
      (!item.deviceId || item.deviceId === deviceId) && !rooms.sharedTarget(item).shared)) rooms._flushInbox();
  }
  entry.activeRoomId = null;
  entry.libraryRev = (entry.libraryRev || 0) + 1;
}

// Validate and persist a policy before accepting this connection as the
// sole publisher. The public revision comes from the relay, never the
// frame. Only a new authenticated connection may change the project
// grant. The same publisher may update its effective history locations.
function register(context, socket, device, registration) {
  const { index, config, rooms } = context;
  const { accountId, id } = device;
  try {
    const prior = index.sessionPolicy(accountId, id);
    const proposed = nextPolicy(prior, registration);
    const pinned = context.localPolicy;
    if (pinned && pinned.accountId === accountId && pinned.deviceId === id &&
        (proposed.mode !== "projects" || proposed.platform !== pinned.policy.platform ||
         proposed.projects.some(cwd => !allows(pinned.policy, cwd)))) {
      send(socket, errorFrame("session_outside_root"), config);
      socket.close(4003, "The local profile restricts this device");
      return false;
    }
    // The installer pins project access, not the locations of the
    // project settings files. A source notification cannot widen it.
    if (device.conn === socket && prior !== proposed &&
        nextPolicy(prior, { ...registration, sessionSources: undefined }) !== prior) {
      send(socket, errorFrame("access_changed"), config);
      socket.close(4009, "Reconnect to change shared projects");
      return false;
    }
    index.touchAccount(accountId, registration.lastAttachAt);
    const result = index.upsertDevice(accountId, registration, registration.lastAttachAt);
    if (!result?.ok || result.stale || !result.row.sessionPolicy) throw new Error("policy_not_saved");
    const policy = result.row.sessionPolicy;
    if (device.accessFailed || (policy !== prior && (prior || policy.fenced))) {
      withdraw(context, device, policy);
    }
    device.sessionPolicy = policy;
    device.accessFailed = false;
    return true;
  } catch (error) {
    const malformed = error.code === "invalid_session_access";
    if (!malformed) {
      // Do not share a last-known-good grant after the computer tried
      // to tighten its settings but the replacement could not be saved.
      device.accessFailed = true;
      try { withdraw(context, device, null); } catch {}
      device.conn?.close(1011, "Sharing policy unavailable");
      rooms.broadcastRoomList();
    }
    log("Device registration rejected", error.code || "storage");
    send(socket, errorFrame(malformed ? "bad_args" : "server_error"), config);
    socket.close(malformed ? 4003 : 1011, "Session sharing policy unavailable");
    return false;
  }
}

module.exports = { register, withdraw, sharedTarget, localPolicy };
