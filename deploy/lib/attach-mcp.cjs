"use strict";

// Saved MCP configuration belongs to this computer. Nothing on this path
// connects a server, invokes Pi, evaluates a value, or grants project trust.
const fs = require("node:fs");
const path = require("node:path");
const { createHmac, randomBytes } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { DATA_LIMITS, requestId, isMcpFrame, isMcpData, isMcpEnvelope } = require("./contract.generated.mjs");
const { AttachCommandError, attachReadJsonObjectFile } = require("./config-bridge.cjs");
const { editProfileFiles, sessionProjectKey } = require("./config-io.cjs");
const { sessionFileStamp } = require("./read-file.cjs");
const { openAckJson } = require("./attach-launch.cjs");
const { projectLocation } = require("./attach-profile.cjs");
const { samePinnedDir } = require("./attach-env.cjs");

const versionKey = randomBytes(32);
const NAME = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{1,120}$/;
const EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);
const PUBLIC = ["enabled", "exposure", "timeout"];
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const fail = code => new AttachCommandError(code, "Could not process the selected MCP configuration.");
const record = obj => !!obj && typeof obj === "object" && !Array.isArray(obj);
const field = (obj, name) => Object.hasOwn(obj, name) ? obj[name] : undefined;
const namespace = name => name.replace(/-/g, "_");
const exposure = value => value === "codemode-deferred" ? "codemode" : value;
const seconds = value => Number.isSafeInteger(value) && value >= 1 && value <= 86400;
const count = value => record(value) ? Object.keys(value).length : 0;
const mapOf = (obj, test) => obj === undefined || (record(obj) && Object.values(obj).every(test));
const text = value => typeof value === "string";
const signature = values => createHmac("sha256", versionKey).update(JSON.stringify(values));
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const editableOverride = cfg => record(cfg) && cfg.type === undefined && cfg.command === undefined && cfg.url === undefined;

function httpTarget(raw) {
  try {
    const target = new URL(raw);
    if (/^https?:\/\//i.test(raw) && !target.username && !target.password && !/[\s\\\x00-\x1f\x7f]/.test(raw)) return target;
  } catch {}
  return null;
}

function secure(target) {
  return target.protocol === "https:" || LOOPBACK.has(target.hostname);
}

function transport(cfg, project) {
  if (!record(cfg) || (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean") ||
      (cfg.timeout !== undefined && !seconds(cfg.timeout)) ||
      (cfg.exposure !== undefined && !EXPOSURES.has(exposure(cfg.exposure))) ||
      (cfg.description !== undefined && !text(cfg.description)) ||
      (cfg.protocol !== undefined && !["auto", "2026-07-28"].includes(cfg.protocol)) ||
      !mapOf(cfg.toolExposure, item => EXPOSURES.has(exposure(item)))) return "unknown";
  if (text(cfg.command) && cfg.command.trim() && (cfg.type === undefined || cfg.type === "stdio") &&
      cfg.url === undefined && cfg.headers === undefined && cfg.oauth === undefined && cfg.auth === undefined &&
      (cfg.cwd === undefined || text(cfg.cwd)) && mapOf(cfg.env, text) &&
      (cfg.args === undefined || (Array.isArray(cfg.args) && cfg.args.every(text)))) return "stdio";
  if (text(cfg.url) && [undefined, "http", "streamable-http"].includes(cfg.type) &&
      cfg.command === undefined && cfg.env === undefined && cfg.cwd === undefined && cfg.args === undefined &&
      mapOf(cfg.headers, text)) {
    const target = httpTarget(cfg.url);
    if (!target || (cfg.oauth !== undefined && !record(cfg.oauth)) ||
        (cfg.auth !== undefined && (project || !record(cfg.auth) || !text(cfg.auth.provider) ||
          !cfg.auth.provider || !secure(target)))) return "unknown";
    return "http";
  }
  return "unknown";
}

function catalog(global, project, logins = new Set()) {
  const inherited = global.mcpServers ?? {};
  const own = project ? project.mcpServers ?? {} : inherited;
  const names = new Set([...Object.keys(inherited), ...Object.keys(own)]);
  const claimed = new Map();
  for (const name of names) {
    const id = namespace(name);
    claimed.set(id, claimed.has(id) ? null : name);
  }
  return { project: !!project, inherited, own, names, claimed, logins };
}

// Pi can have an implicit OAuth login even when the server definition
// contains no oauth field. Use only the existing index keys, including
// Pi's URL-only records. Never transfer, delete or claim a login here.
function hasLogin(list, name, raw) {
  if (!list.logins.size || !text(raw)) return false;
  const target = httpTarget(raw);
  if (!target) return false;
  const key = String(target);
  return list.logins.has("mcp__" + namespace(name) + "|" + key) || list.logins.has(key);
}

/** Build only a bounded public projection. No URL parts, command lines,
 * locations, descriptions, map keys or diagnostic text may leave the host. */
function describe(list, name) {
  const { inherited, own, project } = list;
  const local = Object.hasOwn(own, name);
  const base = field(inherited, name);
  const item = field(own, name);
  const override = project && local && editableOverride(item);
  const source = !project ? "global" : !local ? "inherited" : override ? "override" : "project";
  const cfg = override ? { ...base, ...item } : local ? item : base;
  const unsupported = !record(cfg) || list.claimed.get(namespace(name)) !== name ||
    (override && (transport(base, false) === "unknown" ||
      Object.keys(item).some(key => !["enabled", "exposure", "toolExposure"].includes(key))));
  const kind = unsupported ? "unknown" : transport(cfg, source === "project");
  return {
    name, source, transport: kind, editable: kind !== "unknown",
    shadowsGlobal: project && local && Object.hasOwn(inherited, name),
    enabled: kind !== "unknown" && cfg.enabled !== false,
    exposure: kind === "unknown" ? "hidden" : exposure(cfg.exposure ?? "codemode"),
    ...(seconds(cfg?.timeout) && { timeout: cfg.timeout }),
    hasCommand: !!cfg?.command, hasArgs: Array.isArray(cfg?.args) && !!cfg.args.length,
    hasUrl: !!cfg?.url, hasCwd: !!cfg?.cwd, hasDescription: !!cfg?.description,
    envCount: count(cfg?.env), headerCount: count(cfg?.headers), toolExposureCount: count(cfg?.toolExposure),
    hasManagedAuth: !!(cfg?.oauth || cfg?.auth) || hasLogin(list, name, cfg?.url),
  };
}

function page(frame, state) {
  const { workspace, revision, list } = state;
  const { deviceId, limit = DATA_LIMITS.settingsPageDefault, cursor } = frame;
  const query = frame.query?.toLowerCase() || "";
  const position = offset =>
    signature([deviceId, workspace, revision, query, offset]).digest("base64url").slice(0, 16) + "." + offset;
  const offset = cursor ? Number(cursor.slice(17)) : 0;
  if (cursor && position(offset) !== cursor) throw fail("stale_cursor");
  const servers = [];
  let total = 0, invalidCount = 0;
  for (const name of [...list.names].sort()) {
    if (!NAME.test(name)) { invalidCount++; continue; }
    const row = describe(list, name);
    if (!row.editable) invalidCount++;
    if (query && !name.toLowerCase().includes(query)) continue;
    if (total++ >= offset && servers.length < limit) servers.push(row);
  }
  if (cursor && offset >= total) throw fail("stale_cursor");
  const end = offset + servers.length;
  return { deviceId, workspace, revision, total, invalidCount, servers, nextCursor: end < total ? position(end) : null };
}

function privateEdit(ctl, frame, workspace) {
  if (frame.change.kind !== "sealed") return null;
  const key = ctl.authMode === "key" && ctl.archiveAckKey();
  if (!key) throw fail("crypto_required");
  const { binding, body } = frame.change;
  if (Buffer.byteLength(body.ct, "base64") > DATA_LIMITS.mcpEditBytes + 28) throw fail("payload_too_large");
  let envelope;
  try { envelope = openAckJson(key, body.ct); }
  catch { throw fail("key_mismatch"); }
  if (!isMcpEnvelope(envelope) || envelope.deviceId !== frame.deviceId || envelope.workspace !== workspace ||
      envelope.binding !== binding || envelope.name !== frame.name || envelope.ifRevision !== frame.ifRevision) {
    throw fail("bad_args");
  }
  return envelope.edit;
}

function literal(value) {
  // Pi will later interpret !command and environment references itself.
  // A remote edit may keep a local binding but never introduce one.
  if (value.trimStart().startsWith("!") || /[$\p{Cc}]/u.test(value)) throw fail("bad_args");
  return value;
}

function setPublic(cfg, patch) {
  for (const field of PUBLIC) {
    if (!Object.hasOwn(patch, field)) continue;
    if (patch[field] === null) delete cfg[field];
    else cfg[field] = patch[field];
  }
}

/** Preserve untouched keys and original spelling. A target change must
 * explicitly clear or replace every old value, including hidden ones. */
function patchMap(cfg, key, patch, retarget, platform) {
  const headers = key === "headers";
  const normalize = headers || platform === "win32" ? k => k.toLowerCase() : k => k;
  const previous = cfg[key] || {};
  if (patch === null) { delete cfg[key]; return; }
  if (patch === undefined) {
    if (retarget && count(previous)) throw fail("credential_locked");
    return;
  }
  const names = new Map(Object.keys(previous).map(k => [normalize(k), k]));
  if (names.size !== count(previous)) throw fail("credential_locked");
  const edited = new Set();
  const values = { ...previous };
  for (const [name, value] of Object.entries(patch)) {
    const valid = headers ? /^[A-Za-z0-9!#%&'*+.^_|~-]+$/.test(name) : /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
    const id = normalize(name);
    if (!valid || edited.has(id) || (headers &&
        ["host", "content-length", "transfer-encoding", "connection", "proxy-authorization"].includes(id))) {
      throw fail("bad_args");
    }
    edited.add(id);
    const field = names.get(id) ?? name;
    if (value === null) delete values[field];
    else values[field] = literal(value);
  }
  if (retarget && [...names.keys()].some(id => !edited.has(id))) throw fail("credential_locked");
  if (count(values)) cfg[key] = values;
  else delete cfg[key];
}

function applyPrivate(ctl, cfg, edit) {
  const create = edit.kind === "create";
  if (create && (edit.newName || typeof edit.enabled !== "boolean")) throw fail("bad_args");
  if (create) cfg.type = edit.transport;
  if (edit.transport === "stdio") {
    if (edit.url !== undefined || edit.headers !== undefined || (create && !edit.command)) throw fail("bad_args");
    const command = edit.command === undefined ? cfg.command : literal(edit.command);
    if (!command || command !== command.trim()) throw fail("bad_args");
    const moved = !create && command !== cfg.command;
    if (moved && cfg.args?.length && edit.args === undefined) throw fail("credential_locked");
    const argsChanged = edit.args !== undefined && !isDeepStrictEqual(cfg.args || [], edit.args);
    patchMap(cfg, "env", edit.env, moved || argsChanged, ctl.platform);
    cfg.command = command;
    if (edit.args !== undefined) {
      if (edit.args.length) cfg.args = edit.args.map(literal);
      else delete cfg.args;
    }
  } else {
    if (edit.command !== undefined || edit.args !== undefined || edit.env !== undefined || (create && !edit.url)) {
      throw fail("bad_args");
    }
    const url = edit.url === undefined ? cfg.url : literal(edit.url);
    const target = httpTarget(url);
    if (!target) throw fail("bad_args");
    const moved = !create && cfg.url !== url;
    if ((cfg.auth || cfg.oauth) && (moved || edit.newName || edit.headers !== undefined)) throw fail("credential_locked");
    patchMap(cfg, "headers", edit.headers, moved, ctl.platform);
    if (count(cfg.headers) && !secure(target) && (edit.headers !== undefined || moved)) throw fail("bad_args");
    cfg.url = url;
  }
  if (edit.description === null) delete cfg.description;
  else if (edit.description !== undefined) cfg.description = literal(edit.description);
  setPublic(cfg, edit);
}

// The disabled shell policy must not be bypassed via a process definition
// which Pi will run automatically the next time it loads this configuration.
function checkExecutionPolicy(ctl, before, after, edit, allowProcess) {
  const env = ctl.childEnv || {};
  const disabled = allowProcess !== true || (env.PI_REMOTE_DISABLE_SHELL ?? ctl.env.PI_REMOTE_DISABLE_SHELL) === "1" ||
    /^(?:0|false|off|no)$/i.test(String(env.PI_REMOTE_ALLOW_BASH ?? ctl.env.PI_REMOTE_ALLOW_BASH ?? "").trim());
  if (!disabled || after?.transport !== "stdio") return;
  if (edit?.kind === "create" || edit?.command !== undefined || edit?.args !== undefined || edit?.env !== undefined ||
      (after.enabled && (before?.transport !== "stdio" || !before.enabled || before.name !== after.name ||
        (before.source === "project" && after.source === "inherited")))) throw fail("unsupported");
}

function plan(ctl, state, frame, edit) {
  const { list, global, project, workspace } = state;
  const { name, change } = frame;
  const exists = list.names.has(name);
  const before = exists ? describe(list, name) : null;
  const local = Object.hasOwn(list.own, name);
  const create = edit?.kind === "create";
  const resultName = edit?.newName || name;
  const conflict = list.claimed.get(namespace(resultName));
  if (create && local) throw fail("name_conflict");
  if (!create && !exists) throw fail("not_found");
  if (!create && !before.editable) throw fail("unsupported");
  if (create || resultName !== name) {
    if (conflict !== undefined && (conflict !== name || (create && !project))) throw fail("name_conflict");
  }

  const servers = { ...list.own };
  const cfg = local ? { ...list.own[name] } : {};
  let removed = change.kind === "remove";
  if (removed) {
    if (!local) throw fail("not_found");
  } else if (change.kind === "settings") {
    const override = before.source === "inherited" || before.source === "override";
    if (override && Object.hasOwn(change.patch, "timeout")) throw fail("unsupported");
    setPublic(cfg, change.patch);
    if (override && !count(cfg)) removed = local;
  } else {
    if (!create && (!local || before.source === "override" || edit.transport !== before.transport)) throw fail("unsupported");
    if (before?.hasManagedAuth && !create &&
        (edit.newName || edit.url !== undefined || edit.headers !== undefined)) throw fail("credential_locked");
    applyPrivate(ctl, cfg, edit);
    if ((create || edit.newName || edit.url !== undefined) && hasLogin(list, resultName, cfg.url)) {
      throw fail("credential_locked");
    }
  }

  if (removed || name !== resultName) delete servers[name];
  if (!removed && (local || create || count(cfg))) servers[resultName] = cfg;
  const changed = !isDeepStrictEqual(servers, list.own);
  const updated = { ...(project || global), mcpServers: servers };
  const next = project ? catalog(global, updated, list.logins) : catalog(updated, null, list.logins);
  const after = next.names.has(resultName) ? describe(next, resultName) : null;
  if (!removed && !after?.editable) throw fail("bad_args");
  checkExecutionPolicy(ctl, before, after, edit, frame.allowProcess);
  const live = workspace
    ? ctl.onlineRooms.some(room => sessionProjectKey(room?.cwd, ctl.platform) === sessionProjectKey(workspace, ctl.platform))
    : ctl.activeSessionCount() > 0;
  const receipt = { deviceId: ctl.deviceId, workspace, revision: state.revision,
    changed, restartRequired: changed && live, ...(removed ? { removed: name } : { server: after }) };
  checkResult(frame.op, receipt);
  return { changed, updated, receipt, global };
}

function checkResult(op, data) {
  if (!isMcpData(op, data)) throw fail("invalid_response");
  if (bytes(data) > DATA_LIMITS.mcpBytes) throw fail("payload_too_large");
}

// The revision covers both layers, including private or unsupported
// fields. File identity detects an intervening edit followed by a restore.
function snapshot(ctl, target, read, addingHttp = false) {
  const { globalFile, file, workspace } = target;
  const marks = [];
  const inspect = source => {
    const status = () => {
      const st = fs.lstatSync(source, { bigint: true, throwIfNoEntry: false });
      if (st && (!st.isFile() || st.nlink !== 1n)) throw fail("fs_denied");
      return st ? sessionFileStamp(st) : null;
    };
    const before = status();
    const { data } = read(source, "mcp.json");
    if (data.mcpServers !== undefined && !record(data.mcpServers)) throw fail("unsupported");
    if (before !== status()) throw fail("revision_conflict");
    marks.push(before);
    return data;
  };
  const global = inspect(globalFile);
  const project = workspace ? inspect(file) : null;
  const list = catalog(global, project);
  const hasHttp = [...list.names].some(name => text(list.inherited[name]?.url) || text(list.own[name]?.url));
  if (hasHttp || addingHttp) {
    const metadata = read(target.authFile, "mcp-auth.json");
    list.logins = new Set(Object.keys(metadata.data));
  }
  // A routine token refresh does not invalidate unrelated edits. A changed
  // sign-in binding does, without including token data in the revision.
  const registered = hasHttp ? [...list.logins].sort() : null;
  const revision = signature([ctl.deviceId, workspace, marks, global, project, registered]).digest("hex").slice(0, 32);
  return { workspace, revision, global, project, list };
}

function select(ctl, frame) {
  const profile = ctl.configAgentDir();
  const globalFile = path.join(profile, "mcp.json");
  const dir = fs.lstatSync(profile, { throwIfNoEntry: false });
  if (dir && (!dir.isDirectory() || !samePinnedDir(profile, fs.realpathSync.native(profile), ctl.platform))) throw fail("fs_denied");
  const project = frame.workspace !== undefined ? projectLocation(ctl, frame.workspace, globalFile, "mcp.json") : null;
  return { globalFile, workspace: project?.workspace ?? null, file: project?.file || globalFile,
    authFile: path.join(profile, "mcp-auth.json") };
}

function execute(ctl, frame) {
  const target = select(ctl, frame);
  const { globalFile, file, workspace } = target;
  const edit = frame.op === "mcp.update" ? privateEdit(ctl, frame, workspace) : null;
  const addingHttp = edit?.transport === "http";
  const current = () => snapshot(ctl, target, attachReadJsonObjectFile, addingHttp);
  if (frame.op === "mcp.servers") return page(frame, current());
  const prepare = state => {
    if (frame.ifRevision !== state.revision) throw fail("revision_conflict");
    return plan(ctl, state, frame, edit);
  };
  const validate = () => {
    const check = select(ctl, frame);
    if (check.file !== file || check.globalFile !== globalFile) throw fail("revision_conflict");
  };
  const files = workspace ? [globalFile, file, target.authFile] : [globalFile, target.authFile];
  // A rejected first edit must not create a project configuration folder.
  if (files.some(source => !fs.existsSync(path.dirname(source)))) {
    const result = prepare(current());
    if (!result.changed) return result.receipt;
  }
  const result = editProfileFiles(files, fs, AttachCommandError, tx => {
    validate();
    const planned = prepare(snapshot(ctl, target, tx.read, addingHttp));
    if (planned.changed) tx.write(file, planned.updated);
    return planned;
  }, validate);
  if (!result.changed) return result.receipt;
  // Return the actual installed revision. A concurrent local replacement
  // after the commit must not be reported as our successful save.
  try {
    validate();
    const saved = current();
    if (saved.revision === frame.ifRevision || (workspace && !isDeepStrictEqual(saved.global, result.global)) ||
        !isDeepStrictEqual(saved.project || saved.global, result.updated)) {
      throw fail("result_unknown");
    }
    return { ...result.receipt, revision: saved.revision };
  } catch { throw fail("result_unknown"); }
}

function handle(ctl, frame) {
  const { requestId: id, deviceId, op } = frame;
  if (!ctl.authed || ctl.closing || ctl.deviceId !== deviceId || !requestId.is(id)) return;
  const ack = { type: "mcp_result", requestId: id, deviceId };
  try {
    if (!isMcpFrame(frame)) throw fail("bad_args");
    const data = execute(ctl, frame);
    checkResult(op, data);
    ctl.send({ ...ack, ok: true, data });
  } catch (error) {
    const code = error instanceof AttachCommandError ? error.code :
      ["EPERM", "EACCES"].includes(error?.code) ? "fs_denied" : "internal";
    ctl.send({ ...ack, ok: false, code });
  }
}

module.exports = { handle };
