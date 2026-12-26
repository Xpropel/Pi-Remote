// Generated from extension/src/config-io.ts and config-providers.ts. Run npm run build:extension.
"use strict";
/** File format checks shared by the generated extension and attach kit.
 * This module stays valid JavaScript for the standalone Node build. */
function profileDictionary(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function checkProfileShape(data, label, ErrorType) {
  const key = label === "models.json" ? "providers" : label === "mcp.json" ? "mcpServers" : "";
  if (!key || data[key] === undefined) return;
  const entries = data[key];
  const invalid = () => new ErrorType("internal", "Unexpected configuration format. Check the file on the computer before editing.");
  if (!profileDictionary(entries)) throw invalid();
  // Pi skips invalid MCP siblings. The MCP writer validates the selected
  // entry and preserves all other definitions, including malformed ones.
  if (key === "mcpServers") return;
  for (const name of Object.keys(entries)) {
    const entry = entries[name];
    if (!profileDictionary(entry)) throw invalid();
    if (entry.models === undefined) continue;
    if (!Array.isArray(entry.models)) throw invalid();
    const ids = new Set();
    for (const model of entry.models) {
      if (!profileDictionary(model) || typeof model.id !== "string" || !model.id || ids.has(model.id)) throw invalid();
      ids.add(model.id);
    }
  }
}

/**
 * Shared by the Pi extension and the standalone attach kit. Keep this file
 * valid JavaScript. build-extension.mjs generates deploy/lib/config-io.cjs.
 * All operations are synchronous. The caller must not run any asynchronous
 * work, providers, commands or network calls while holding a profile lock.
 */
const path = require("node:path");
const crypto = require("node:crypto");

const PROFILE_FILE_LIMIT = 1024 * 1024;

function profileIoError(ErrorType, message, error = { code: "" }) {
  const code = error && typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "";
  return new ErrorType("internal", message + (code ? " (" + code + ")" : ""));
}

function profileBytes(file, label, io, ErrorType, limit) {
  let st;
  try {
    st = io.lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  }
  if (st.isSymbolicLink()) throw profileIoError(ErrorType, label + " is a symlink; write bridge skipped writing to avoid replacing the link (convert to a regular file or edit manually)");
  if (!st.isFile() || st.nlink !== 1) throw profileIoError(ErrorType, label + " is not a regular file; write bridge skipped writing");
  if (st.size > limit) throw profileIoError(ErrorType, label + " is too large (" + st.size + " bytes); write bridge skipped writing");
  // Read the file we inspected, with a fixed memory bound even if Pi
  // replaces or extends it between the initial lstat and the last byte.
  const changed = () => new ErrorType("revision_conflict", "Configuration changed. Read it again before editing.");
  const match = current => current.isFile() && current.nlink === 1 && current.dev === st.dev && current.ino === st.ino &&
    current.size === st.size && current.ctimeMs === st.ctimeMs && current.mtimeMs === st.mtimeMs;
  let fd;
  try {
    const flags = io.constants.O_RDONLY | (io.constants.O_NOFOLLOW || 0) | (io.constants.O_NONBLOCK || 0);
    fd = io.openSync(file, flags);
    if (!match(io.fstatSync(fd))) throw changed();
    const bytes = Buffer.allocUnsafe(st.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = io.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) throw changed();
      offset += read;
    }
    if (!match(io.fstatSync(fd)) || !match(io.lstatSync(file))) throw changed();
    return bytes;
  } catch (e) {
    if (e instanceof ErrorType) throw e;
    if (e?.code === "ENOENT" || e?.code === "ELOOP") throw changed();
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  } finally {
    if (fd !== undefined) { try { io.closeSync(fd); } catch {} }
  }
}

function profileDocument(bytes, label, ErrorType) {
  if (bytes === null) return { data: {}, existed: false };
  let data;
  try {
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
    data = body.trim() ? JSON.parse(body) : {};
  } catch {
    throw profileIoError(ErrorType, "Existing " + label + " is not valid JSON; skipped writing to avoid corrupting the original file");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw profileIoError(ErrorType, "Top-level value of existing " + label + " is not an object; skipped writing to avoid corrupting the original file");
  }
  return { data, existed: true };
}

function readProfileDocument(file, label, io, ErrorType, limit = PROFILE_FILE_LIMIT) {
  const bytes = profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType, limit);
  return profileDocument(bytes, label, ErrorType);
}

// Pi uses proper-lockfile's directory convention for settings.json and
// auth.json. Use the same primitive without shipping another dependency.
// Empty directories only. A replaced lock never belongs to this writer.
function ownsProfileLock(lock, io) {
  try {
    const st = io.lstatSync(lock.name);
    return st.isDirectory() && st.ino === lock.ino && st.dev === lock.dev &&
      st.birthtimeMs === lock.birthtimeMs && st.mtimeMs === lock.mtimeMs;
  } catch { return false; }
}

function acquireProfileLock(file, io, ErrorType) {
  const name = file + ".lock";
  const busy = () => new ErrorType("busy", "Pi configuration is being edited. Try saving again.");
  try {
    io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch (e) { throw profileIoError(ErrorType, "Failed to create settings directory", e); }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      io.mkdirSync(name, { mode: 0o700 });
      const st = io.lstatSync(name);
      if (!st.isDirectory()) throw busy();
      return { name, ino: st.ino, dev: st.dev, birthtimeMs: st.birthtimeMs, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (e?.code !== "EEXIST") throw profileIoError(ErrorType, "Could not lock the Pi configuration", e);
      // Use the longest stale period used by Pi's own auth writer. Always
      // recheck identity. Never follow a link or recursively remove content.
      try {
        const st = io.lstatSync(name);
        if (!st.isDirectory()) throw busy();
        if (st.mtimeMs < Date.now() - 30000 && ownsProfileLock({ name, ...st }, io)) {
          io.rmdirSync(name);
          continue;
        }
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw busy();
      }
      // Never freeze the attach or Pi event loop while an external editor holds a lock.
      throw busy();
    }
  }
  throw busy();
}

function stageProfileFile(file, bytes, io, ErrorType) {
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + ".tmp-" + process.pid + "-" + crypto.randomBytes(8).toString("hex"));
  let fd = null;
  let created = false;
  try {
    fd = io.openSync(tmp, "wx", 0o600);
    created = true;
    io.writeFileSync(fd, bytes);
    if (io.fstatSync(fd).size !== bytes.length) throw new Error("Short write");
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    io.chmodSync(tmp, 0o600);
    return tmp;
  } catch (e) {
    if (fd !== null) { try { io.closeSync(fd); } catch {} }
    if (created) { try { io.unlinkSync(tmp); } catch {} }
    throw profileIoError(ErrorType, "Failed to write settings; original file was not modified", e);
  }
}

function syncProfileDirectory(file, io) {
  let fd;
  try {
    fd = io.openSync(path.dirname(file), "r");
    io.fsyncSync(fd);
  } catch (e) {
    if (!["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(e?.code) &&
        !(process.platform === "win32" && ["EPERM", "EACCES"].includes(e?.code))) throw e;
  } finally { if (fd !== undefined) io.closeSync(fd); }
}

function publishProfileFiles(originals, updates, locks, io, ErrorType, validate, limit) {
  const staged = new Map();
  const published = Array(0);
  const verify = (file, expected) => {
    if (!ownsProfileLock(locks.get(file), io)) throw new ErrorType("busy", "Pi configuration is being edited. Try saving again.");
    const bytes = profileBytes(file, "configuration file", io, ErrorType, limit);
    if (bytes === null ? expected !== null : !expected || !bytes.equals(expected)) {
      throw new ErrorType("revision_conflict", "Configuration changed during this edit. Reload it and try again.");
    }
  };
  try {
    validate();
    for (const [file, bytes] of updates) staged.set(file, stageProfileFile(file, bytes, io, ErrorType));
    for (const [file, bytes] of originals) verify(file, bytes);
    for (const [file, tmp] of staged) {
      if (published.length) verify(file, originals.get(file));
      validate();
      io.renameSync(tmp, file);
      staged.delete(file);
      published.push(file);
    }
    for (const file of published) verify(file, updates.get(file));
  } catch (err) {
    // Two-file provider edits can fail on the second rename. Restore only
    // bytes that are still ours. Never undo another program's later edit.
    let restored = true;
    for (const file of published.reverse()) {
      try {
        verify(file, updates.get(file));
        const prior = originals.get(file);
        if (prior === null) io.unlinkSync(file);
        else {
          const tmp = stageProfileFile(file, prior, io, ErrorType);
          staged.set(file, tmp);
          verify(file, updates.get(file));
          io.renameSync(tmp, file);
          staged.delete(file);
        }
        syncProfileDirectory(file, io);
      } catch { restored = false; }
    }
    if (!restored) throw new ErrorType("result_unknown", "Configuration may be partially saved. Check the files on the computer before retrying.");
    if (err instanceof ErrorType) throw err;
    throw profileIoError(ErrorType, "Failed to write settings; original file was not modified", err);
  } finally {
    for (const tmp of staged.values()) { try { io.unlinkSync(tmp); } catch {} }
  }
  if (published.length) {
    try { syncProfileDirectory(published[0], io); }
    catch { throw new ErrorType("result_unknown", "Configuration saved. Disk synchronization could not be confirmed."); }
  }
}

/** Lock before reading, in one order for all callers. Stage every output
 * before publishing any. Paths and raw bytes must stay inside the host. */
function editProfileFiles(files, io, ErrorType, change, validate = () => {}, limit = PROFILE_FILE_LIMIT) {
  const locks = new Map();
  const originals = new Map();
  const updates = new Map();
  try {
    for (const file of [...new Set(files)].sort()) locks.set(file, acquireProfileLock(file, io, ErrorType));
    const read = (file, label) => {
      if (!locks.has(file)) throw profileIoError(ErrorType, "Configuration file is not locked");
      if (!originals.has(file)) originals.set(file, profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType, limit));
      const doc = profileDocument(originals.get(file), label, ErrorType);
      checkProfileShape(doc.data, label, ErrorType);
      return doc;
    };
    const write = (file, data) => {
      if (!originals.has(file)) read(file, "configuration file");
      const bytes = Buffer.from(JSON.stringify(data, null, 2) + "\n");
      if (bytes.length > limit) throw profileIoError(ErrorType, "Configuration would exceed the " + (limit / 1048576) + " MiB file limit.");
      updates.set(file, bytes);
      return { bytes: bytes.length };
    };
    const result = change({ read, write });
    if (result && typeof result.then === "function") throw profileIoError(ErrorType, "Configuration change must be synchronous");
    if (updates.size) publishProfileFiles(originals, updates, locks, io, ErrorType, validate, limit);
    return result;
  } finally {
    for (const lock of [...locks.values()].reverse()) {
      if (ownsProfileLock(lock, io)) { try { io.rmdirSync(lock.name); } catch {} }
    }
  }
}

/** Share the environment rules between a running extension and attach. */
function profileRuntimeOverrides(env) {
  const value = String(env?.PI_REMOTE_IDLE_TIMEOUT_MINUTES ?? "").trim();
  const minutes = value ? Number(value) : NaN;
  const launcher = String(env?.PI_REMOTE_LAUNCHER || "").trim().toLowerCase();
  return {
    idleTimeoutMinutes: Number.isSafeInteger(minutes) && minutes >= 0 && minutes <= 1440 ? minutes : undefined,
    launcher: ["hidden", "terminal", "console", "tmux"].includes(launcher) ? launcher : undefined,
  };
}

function checkRuntimePatch(flat, env, ErrorType) {
  const override = profileRuntimeOverrides(env);
  if ((override.launcher && Object.hasOwn(flat, "piRemote.launcher")) ||
      (override.idleTimeoutMinutes !== undefined && Object.hasOwn(flat, "piRemote.idleTimeoutMinutes"))) {
    throw new ErrorType("bad_args", "The computer environment controls this setting. Change the override on the computer first.");
  }
}

/** A file-defined project path is relative to that file, independent of
 * which project the user's terminal was in when it started Pi. */
function profileDirectories(raw, platform, home, base) {
  const api = platform === "win32" ? path.win32 : path.posix;
  const directories = new Map();
  for (const part of String(raw || "").split(";")) {
    const item = part.trim();
    if (!item || /[\x00-\x1f\x7f]/.test(item)) continue;
    const relativeHome = item.startsWith("~/") || (platform === "win32" && item.startsWith("~\\"));
    const absolute = item === "~" ? home : relativeHome ? api.join(home, item.slice(2)) : api.resolve(base, item);
    // The project list crosses process boundaries as a semicolon-separated
    // value. Never turn a literal semicolon in the base into two roots.
    if (!absolute || absolute.includes(";")) continue;
    const key = platform === "win32" || platform === "darwin" ? absolute.toLowerCase() : absolute;
    if (!directories.has(key)) directories.set(key, absolute);
  }
  return [...directories.values()];
}

/** The access decision is independent of folder browser configuration.
 * Resolve only trusted, pinned project paths. An unverified session header
 * must never trigger a network drive lookup or resolve an arbitrary link. */
function sessionProjectKey(raw, platform) {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || /[;\x00-\x1f\x7f]/.test(raw)) return "";
  if (platform === "win32") {
    const text = raw.replace(/\//g, "\\");
    if (!/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(text) || /["&|<>^%?*]/.test(text) ||
        text.split("\\").some(segment => segment.endsWith(".") || segment.endsWith(" "))) return "";
    return path.win32.normalize(text).replace(/\\+$/, "").toLowerCase();
  }
  if (!raw.startsWith("/") || raw.split("/").some(segment => segment === "." || segment === "..")) return "";
  const value = path.posix.normalize(raw).replace(/\/+$/, "") || "/";
  return platform === "darwin" && /^\/(?:tmp|var|etc)(?:$|\/)/.test(value) ? "/private" + value : value;
}

function pinnedSessionProjects(projects, platform, io) {
  const allowed = new Map();
  if (!Array.isArray(projects)) return allowed;
  for (const project of projects) {
    const key = sessionProjectKey(project, platform);
    if (!key || allowed.has(key)) continue;
    if (platform !== process.platform) { allowed.set(key, project); continue; }
    try {
      const real = io.realpathSync.native(project);
      if (sessionProjectKey(real, platform) === key && io.lstatSync(real).isDirectory()) allowed.set(key, real);
    } catch {}
  }
  return allowed;
}

module.exports = { readProfileDocument, editProfileFiles, checkProfileShape, profileRuntimeOverrides, checkRuntimePatch, profileDirectories, sessionProjectKey, pinnedSessionProjects };
