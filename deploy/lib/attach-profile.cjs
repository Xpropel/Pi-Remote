"use strict";

// Settings belong to the computer, including when there is no running Pi.
// A workspace read also returns the device defaults on which it depends.
// Check both documents again while holding Pi's locks before publishing.
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, createHmac } = require("node:crypto");
const { samePinnedDir, normalizeDir } = require("./attach-env.cjs");
const { resolveLauncher } = require("./attach-launch.cjs");
const { sessionFileStamp } = require("./read-file.cjs");
const { requestId, isProfileData, isProfileUpdate, matchesProfileUpdate } = require("./contract.generated.mjs");
const { editProfileFiles, readProfileDocument, sessionProjectKey } = require("./config-io.cjs");
const {
  AttachCommandError, applyProfilePatch, validateProfilePatch, readProfileFields,
  profileRuntimeOverrides,
} = require("./config-bridge.cjs");

// Version tokens cannot be used to guess unexposed local settings.
// Restarting attach invalidates previous edits and forces a new read.
const revisionKey = randomBytes(32);
const invalid = () => new AttachCommandError("bad_args", "Invalid profile request");
const denied = () => new AttachCommandError("cwd_not_allowed", "Select a registered workspace");

function projectLocation(ctl, input, globalFile, name = "settings.json") {
  if (name !== "settings.json" && name !== "mcp.json") throw invalid();
  if (typeof input !== "string" || input.length > 4096 || input !== input.trim() ||
      /[\u0000-\u001f\u007f]/.test(input) || !path.isAbsolute(input)) throw invalid();
  // Compare with the pinned, registered path before doing any filesystem
  // calls. In particular, never resolve an arbitrary remote UNC address.
  const key = sessionProjectKey(input, ctl.platform);
  const workspace = key && ctl.projects.find(dir => sessionProjectKey(dir, ctl.platform) === key);
  if (!workspace) throw denied();
  const dir = path.join(workspace, ".pi");
  const file = path.join(dir, name);
  try {
    const root = fs.realpathSync.native(workspace);
    if (!samePinnedDir(workspace, root, ctl.platform) || !fs.lstatSync(root).isDirectory()) throw denied();
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || !samePinnedDir(dir, fs.realpathSync.native(dir), ctl.platform))) throw denied();
    const settings = fs.lstatSync(file, { throwIfNoEntry: false });
    if (settings && (!settings.isFile() || settings.nlink !== 1)) throw denied();
    const globalDir = path.dirname(globalFile);
    const globalReal = fs.existsSync(globalDir) ? fs.realpathSync.native(globalDir) : path.resolve(globalDir);
    if (samePinnedDir(dir, globalReal, ctl.platform)) throw denied();
  } catch { throw denied(); }
  return { workspace, file };
}

function snapshot(ctl, workspace, defaults, project) {
  const settings = readProfileFields(defaults);
  const saved = settings.piRemote;
  const override = profileRuntimeOverrides(ctl.runtimeEnv());
  settings.piRemote = {
    launcher: resolveLauncher(override.launcher || saved?.launcher || ctl.launcherDefault, ctl.platform).launcher,
    idleTimeoutMinutes: override.idleTimeoutMinutes ?? saved?.idleTimeoutMinutes ?? 0,
    ...(override.launcher ? { launcherLocked: true } : {}),
    ...(override.idleTimeoutMinutes !== undefined ? { idleTimeoutLocked: true } : {}),
  };
  const { deviceId } = ctl;
  const revision = createHmac("sha256", revisionKey)
    .update(JSON.stringify([deviceId, workspace, defaults, project, settings.piRemote]))
    .digest("hex").slice(0, 32);
  return {
    deviceId, workspace, revision, settings,
    projectOverride: project ? readProfileFields(project, true) : null,
  };
}

// Several viewers can open the same settings page at once. Share only
// a short-lived, bounded copy of the validated public projection. Never
// cache a source document or use this result to authorize a write.
const projections = new WeakMap();
const MAX_PROJECTED_BYTES = 256 * 1024;
const READ_BURST_MS = 1500;

function readIdentity(ctl, globalFile, project) {
  const stamp = file => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return "";
    if (stat.nlink !== 1n || !stat.isFile()) throw invalid();
    return sessionFileStamp(stat);
  };
  try {
    return JSON.stringify([
      ctl.accountId, ctl.deviceId, ctl.manifestBatch?.generation, ctl.platform, ctl.launcherDefault,
      profileRuntimeOverrides(ctl.runtimeEnv()), globalFile, stamp(globalFile), project?.file,
      project ? stamp(project.file) : null,
    ]);
  } catch { return null; }
}

function readSettings(ctl, globalFile, target, read) {
  const source = readIdentity(ctl, globalFile, target);
  const workspace = target?.workspace ?? null;
  let memo = projections.get(ctl);
  const previous = memo?.entries.get(workspace);
  if (source && previous?.source === source) return JSON.parse(previous.body);
  const data = read();
  if (!isProfileData(data)) throw new AttachCommandError("internal", "Invalid profile response");
  if (!source || readIdentity(ctl, globalFile, target) !== source) return data;
  const body = JSON.stringify(data);
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_PROJECTED_BYTES) return data;
  if (!memo) {
    memo = { entries: new Map(), bytes: 0 };
    projections.set(ctl, memo);
  }
  if (!memo.timer) {
    memo.timer = setTimeout(() => {
      memo.entries.clear();
      memo.bytes = 0;
      memo.timer = null;
    }, READ_BURST_MS);
    memo.timer.unref?.();
  }
  if (previous) {
    memo.entries.delete(workspace);
    memo.bytes -= previous.bytes;
  }
  while (memo.entries.size >= 8 || memo.bytes + bytes > MAX_PROJECTED_BYTES) {
    const [key, item] = memo.entries.entries().next().value;
    memo.bytes -= item.bytes;
    memo.entries.delete(key);
  }
  memo.entries.set(workspace, { source, body, bytes });
  memo.bytes += bytes;
  return data;
}

function profile(ctl, frame) {
  const update = frame.type === "profile_update";
  const allowed = update ? ["type", "deviceId", "requestId", "workspace", "ifRevision", "patch"]
    : ["type", "deviceId", "requestId", "workspace"];
  if (Object.keys(frame).some(k => !allowed.includes(k)) ||
      (update && (typeof frame.ifRevision !== "string" || !/^[a-f0-9]{32}$/.test(frame.ifRevision)))) throw invalid();

  const globalFile = path.join(ctl.configAgentDir(), "settings.json");
  const target = Object.hasOwn(frame, "workspace") ? projectLocation(ctl, frame.workspace, globalFile) : null;
  const workspace = target?.workspace ?? null;
  const current = read => snapshot(
    ctl, workspace, read(globalFile, "settings.json").data,
    target ? read(target.file, "settings.json").data : null,
  );
  const read = () => current((file, label) => readProfileDocument(file, label, fs, AttachCommandError));
  if (!update) return readSettings(ctl, globalFile, target, read);
  const memo = projections.get(ctl);
  if (memo) {
    clearTimeout(memo.timer);
    projections.delete(ctl);
  }

  const patch = validateProfilePatch(frame.patch, ctl.runtimeEnv(), !!target);
  const launcher = patch["piRemote.launcher"];
  if (launcher && resolveLauncher(launcher, ctl.platform).launcher !== launcher) throw invalid();
  const compare = data => {
    if (data.revision !== frame.ifRevision) {
      throw new AttachCommandError("revision_conflict", "Settings changed. Refresh them and check your edit.");
    }
  };
  // Avoid creating .pi for an edit already known to be stale. The check
  // below under the file locks is still necessary for concurrent writers.
  if (target && !fs.existsSync(path.dirname(target.file))) compare(read());

  const files = target ? [globalFile, target.file] : [globalFile];
  const live = workspace
    ? ctl.onlineRooms.some(r => normalizeDir(r.cwd, ctl.platform) === normalizeDir(workspace, ctl.platform))
    : ctl.activeSessionCount() > 0;
  const result = editProfileFiles(files, fs, AttachCommandError, tx => {
    if (target) projectLocation(ctl, workspace, globalFile);
    const defaults = tx.read(globalFile, "settings.json").data;
    const project = target ? tx.read(target.file, "settings.json").data : null;
    const prior = snapshot(ctl, workspace, defaults, project);
    compare(prior);
    const previous = project || defaults;
    const next = applyProfilePatch(previous, patch);
    const data = target ? snapshot(ctl, workspace, defaults, next) : snapshot(ctl, workspace, next, null);
    if (data.revision !== prior.revision) tx.write(target?.file || globalFile, next);
    const nativeChanged = Object.keys(patch).some(field => {
      if (field.startsWith("piRemote.")) return false;
      const [key, child] = field.split(".");
      return child ? previous[key]?.[child] !== next[key]?.[child]
        : JSON.stringify(previous[key]) !== JSON.stringify(next[key]);
    });
    const response = { ...data, applied: { ...patch }, restartRequired: nativeChanged && live };
    // Validate the receipt before committing. A protocol error must never
    // be discovered after reporting an unconfirmed write to the viewer.
    if (!isProfileUpdate(response) || !matchesProfileUpdate(frame, response, prior)) {
      throw new AttachCommandError("internal", "Invalid profile response");
    }
    return response;
  });
  if (launcher) ctl.refreshLauncher({ launcher });
  return result;
}

function respond(ctl, frame) {
  if (!ctl.authed || frame.deviceId !== ctl.deviceId || !requestId.is(frame.requestId)) return;
  const ack = { type: "profile_result", requestId: frame.requestId, deviceId: ctl.deviceId };
  let data;
  try {
    data = profile(ctl, frame);
  } catch (e) {
    const code = e instanceof AttachCommandError ? e.code : "internal";
    ctl.send({ ...ack, ok: false, code });
    return;
  }
  ctl.send({ ...ack, ok: true, data });
}

module.exports = { respond, projectLocation };
