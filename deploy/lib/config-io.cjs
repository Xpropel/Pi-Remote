// Generated from extension/src/config-io.ts and config-providers.ts. Run npm run build:extension.
"use strict";
/** Provider access shared by the generated extension and attach kit.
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
  for (const name of Object.keys(entries)) {
    const entry = entries[name];
    if (!profileDictionary(entry)) throw invalid();
    if (key !== "providers" || entry.models === undefined) continue;
    if (!Array.isArray(entry.models)) throw invalid();
    const ids = new Set();
    for (const model of entry.models) {
      if (!profileDictionary(model) || typeof model.id !== "string" || !model.id || ids.has(model.id)) throw invalid();
      ids.add(model.id);
    }
  }
}

function checkProfileRename(exists, taken, ErrorType) {
  if (!exists) throw new ErrorType("not_found", "The item has changed or was deleted. Reload the list and try again.");
  if (taken) throw new ErrorType("bad_args", "This name or ID is already in use. Choose a different one.");
}

/** Stored credentials take priority in Pi. A command belongs to the local
 * operator and is never executed by model discovery or created remotely. */
function profileKeyInfo(cfg, auth, mask) {
  if (auth?.type === "oauth") return { hasApiKey: true, apiKeyHint: "OAuth", apiKeySource: "auth.json" };
  if (auth?.type === "api_key") return mask(auth.key, "auth.json");
  return mask(cfg.apiKey, "models.json");
}

function profileOrigin(value) {
  if (!value) return "";
  try { return new URL(value).origin; } catch { return ""; }
}

function saveProfileProvider(options) {
  const { tx, id, args, modelsPath, authPath, validateUrl, validateId, builtin, ErrorType } = options;
  const models = tx.read(modelsPath, "models.json").data;
  const auth = tx.read(authPath, "auth.json").data;
  const providers = { ...models.providers };
  const existing = Object.hasOwn(providers, id) ? providers[id] : null;
  const credential = Object.hasOwn(auth, id) ? auth[id] : null;
  const entry = { ...existing };
  const clear = args.clearApiKey === true;
  const key = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  const invalid = message => new ErrorType("bad_args", message);
  if ((args.apiKey != null && typeof args.apiKey !== "string") || key.length > 2000 || /[\u0000-\u001f\u007f]/.test(key) || (key && clear)) {
    throw invalid("Invalid API Key format");
  }
  if (key.startsWith("!")) throw invalid("Configure command-based keys directly on the computer.");
  if ((key || clear) && credential && credential.type !== "api_key") {
    throw invalid("Manage this sign-in in Pi on the computer. API key changes cannot replace it.");
  }
  const has = field => Object.hasOwn(args, field);
  for (const field of ["name", "baseUrl", "api"]) {
    if (!has(field)) continue;
    if (typeof args[field] !== "string" && args[field] !== null) throw invalid("Invalid provider configuration format");
    const value = args[field]?.trim();
    if (!value) delete entry[field];
    else if (field === "baseUrl") entry[field] = validateUrl(value, "baseUrl");
    else if (field === "api") entry[field] = validateId(value, "API protocol", 80);
    else entry[field] = validateId(value, "Provider name", 120);
  }
  if (has("authHeader")) {
    if (typeof args.authHeader === "boolean") entry.authHeader = args.authHeader;
    else if (args.authHeader === null) delete entry.authHeader;
    else throw invalid("Invalid provider configuration format");
  }
  const priorOrigin = profileOrigin(existing?.baseUrl || builtin?.baseUrl);
  const newOrigin = profileOrigin(entry.baseUrl || builtin?.baseUrl);
  if (has("baseUrl") && priorOrigin !== newOrigin) {
    const headers = Object.keys(entry.headers || {}).length || entry.models?.some(model => Object.keys(model.headers || {}).length);
    if (headers || (!(key || clear) && (entry.apiKey || credential))) {
      throw invalid("The provider address changed. Use a new provider or review its credentials and headers on the computer.");
    }
  }

  // Key-only changes to a built-in provider go to auth.json. For an existing
  // stored key, update that entry and remove a shadowed models.json copy.
  const inModels = !!(existing || entry.baseUrl || entry.api || entry.name || has("authHeader") || args.storage === "models");
  const inAuth = !!credential || !inModels;
  if (!inModels && !key && !clear) throw invalid("Please provide a Base URL or API Key");
  if (inModels) {
    if (clear || (key && inAuth)) delete entry.apiKey;
    else if (key) entry.apiKey = key;
    if (!existing || JSON.stringify(existing) !== JSON.stringify(entry)) {
      tx.write(modelsPath, { ...models, providers: { ...providers, [id]: entry } });
    }
  }
  if (inAuth && (key || clear)) {
    const updated = { ...auth };
    if (clear) delete updated[id];
    else updated[id] = { ...credential, type: "api_key", key };
    tx.write(authPath, updated);
  }
  return { ok: true, id };
}

/** Pi supports $NAME, braced variables and escaped $ / ! characters.
 * Resolution here is confined to the supplied environment. Never run a
 * configured command or quietly switch to an unrelated fallback key. */
function profileSettingValue(raw, env, ErrorType) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const text = raw.trim();
  const fail = () => new ErrorType("bad_args", "A configured key or header could not be resolved. Check the environment on the computer.");
  if (text.startsWith("!")) throw new ErrorType("bad_args", "Model discovery cannot run a command. Add models manually or use an environment variable.");
  const value = text.replace(/\$(?:([$!])|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, literal, braced, bare) => {
    if (literal) return literal;
    const name = braced ?? bare;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return match;
    const replacement = env && Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof replacement !== "string" || !replacement.trim()) throw fail();
    return replacement;
  });
  if (/[\u0000-\u001f\u007f]/.test(value)) throw fail();
  return value.trim();
}

function profileDiscoveryAccess({ cfg, authEntry, args, builtin, baseUrl, env, ErrorType }) {
  const configured = profileOrigin(cfg.baseUrl || builtin?.baseUrl);
  const origin = profileOrigin(baseUrl);
  const moved = origin !== configured && (configured || authEntry || cfg.apiKey || cfg.headers);
  if (moved) throw new ErrorType("bad_args", "The provider address changed. Use a new provider or review its credentials and headers on the computer.");
  const override = typeof args.apiKey === "string" && args.apiKey.trim();
  let apiKey = "";
  if (override) apiKey = profileSettingValue(override, env, ErrorType);
  else if (authEntry?.type === "api_key") {
    // Credential-local environment values take precedence for this key.
    const vars = profileDictionary(authEntry.env) ? { ...env, ...authEntry.env } : env;
    apiKey = profileSettingValue(authEntry.key, vars, ErrorType);
    if (!apiKey) throw new ErrorType("bad_args", "A configured key or header could not be resolved. Check the environment on the computer.");
  } else if (authEntry?.type === "oauth") {
    if (!authEntry.access || (Number.isFinite(authEntry.expires) && authEntry.expires <= Date.now())) {
      throw new ErrorType("auth_failed", "Sign in again in Pi on the computer, then retry.");
    }
    apiKey = authEntry.access;
  } else if (cfg.apiKey) apiKey = profileSettingValue(cfg.apiKey, env, ErrorType);
  else if (builtin?.envVars && origin === profileOrigin(builtin.baseUrl)) {
    for (const name of builtin.envVars) {
      if (typeof env?.[name] === "string" && env[name].trim()) { apiKey = env[name].trim(); break; }
    }
  }
  const customHeaders = {};
  if (profileDictionary(cfg.headers)) {
    for (const [key, raw] of Object.entries(cfg.headers)) {
      if (["__proto__", "constructor", "prototype"].includes(key) || typeof raw !== "string") continue;
      const value = profileSettingValue(raw, env, ErrorType);
      if (value) customHeaders[key] = value;
    }
  }
  return { apiKey, customHeaders };
}

async function fetchProfileList(fetcher, candidate, signal, ErrorType) {
  const configured = new URL(candidate.url);
  let endpoint = configured;
  for (let redirect = 0; redirect <= 3; redirect++) {
    const res = await fetcher(endpoint.href, { method: "GET", headers: candidate.headers, signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    try { await res.body?.cancel(); } catch { /* finished */ }
    const location = res.headers?.get?.("location");
    if (!location) break;
    endpoint = new URL(location, endpoint);
    if (endpoint.origin !== configured.origin || endpoint.username || endpoint.password) break;
  }
  throw new ErrorType("bad_args", "Model list redirected to a different address or too many times. Check the provider URL.");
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

function profileBytes(file, label, io, ErrorType) {
  let st;
  try {
    st = io.lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  }
  if (st.isSymbolicLink()) throw profileIoError(ErrorType, label + " is a symlink; write bridge skipped writing to avoid replacing the link (convert to a regular file or edit manually)");
  if (!st.isFile()) throw profileIoError(ErrorType, label + " is not a regular file; write bridge skipped writing");
  if (st.size > PROFILE_FILE_LIMIT) throw profileIoError(ErrorType, label + " is too large (" + st.size + " bytes); write bridge skipped writing");
  let bytes;
  try {
    bytes = io.readFileSync(file);
  } catch (e) {
    throw profileIoError(ErrorType, "Failed to read " + label, e);
  }
  if (bytes.length > PROFILE_FILE_LIMIT) throw profileIoError(ErrorType, label + " is too large (" + bytes.length + " bytes); write bridge skipped writing");
  return bytes;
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

function readProfileDocument(file, label, io, ErrorType) {
  const bytes = profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType);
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

function acquireProfileLock(file, io, ErrorType, start) {
  const name = file + ".lock";
  const busy = () => profileIoError(ErrorType, "Pi configuration is being edited. Try saving again.");
  try {
    io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch (e) { throw profileIoError(ErrorType, "Failed to create settings directory", e); }
  const timer = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      io.mkdirSync(name, { mode: 0o700 });
      const st = io.lstatSync(name);
      if (!st.isDirectory()) throw busy();
      return { name, ino: st.ino, dev: st.dev, birthtimeMs: st.birthtimeMs, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (e?.code !== "EEXIST") throw profileIoError(ErrorType, "Could not lock the Pi configuration", e);
      // Use the longest stale period used by Pi's own auth writer. Always
      // recheck identity. Never follow a link or recursively remove content.
      if (performance.now() - start >= 300) throw busy();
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
      Atomics.wait(timer, 0, 0, 4 + (process.pid % 5));
    }
  }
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

function publishProfileFiles(originals, updates, locks, io, ErrorType) {
  const staged = new Map();
  const published = Array(0);
  const verify = (file, expected) => {
    if (!ownsProfileLock(locks.get(file), io)) throw profileIoError(ErrorType, "Pi configuration is being edited. Try saving again.");
    const bytes = profileBytes(file, "configuration file", io, ErrorType);
    if (bytes === null ? expected !== null : !expected || !bytes.equals(expected)) {
      throw profileIoError(ErrorType, "Configuration changed during this edit. Reload it and try again.");
    }
  };
  try {
    for (const [file, bytes] of updates) staged.set(file, stageProfileFile(file, bytes, io, ErrorType));
    for (const [file, bytes] of originals) verify(file, bytes);
    for (const [file, tmp] of staged) {
      if (published.length) verify(file, originals.get(file));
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
function editProfileFiles(files, io, ErrorType, change) {
  const locks = new Map();
  const originals = new Map();
  const updates = new Map();
  try {
    const start = performance.now();
    for (const file of [...new Set(files)].sort()) locks.set(file, acquireProfileLock(file, io, ErrorType, start));
    const read = (file, label) => {
      if (!locks.has(file)) throw profileIoError(ErrorType, "Configuration file is not locked");
      if (!originals.has(file)) originals.set(file, profileBytes(file, label === "settings.json" ? "settings file" : label, io, ErrorType));
      const doc = profileDocument(originals.get(file), label, ErrorType);
      checkProfileShape(doc.data, label, ErrorType);
      return doc;
    };
    const write = (file, data) => {
      if (!originals.has(file)) read(file, "configuration file");
      const bytes = Buffer.from(JSON.stringify(data, null, 2) + "\n");
      if (bytes.length > PROFILE_FILE_LIMIT) throw profileIoError(ErrorType, "Configuration would exceed the 1 MiB file limit.");
      updates.set(file, bytes);
      return { bytes: bytes.length };
    };
    const result = change({ read, write });
    if (result && typeof result.then === "function") throw profileIoError(ErrorType, "Configuration change must be synchronous");
    if (updates.size) publishProfileFiles(originals, updates, locks, io, ErrorType);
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

module.exports = { readProfileDocument, editProfileFiles, saveProfileProvider, profileKeyInfo, checkProfileRename, profileDiscoveryAccess, fetchProfileList, profileRuntimeOverrides, checkRuntimePatch, profileDirectories };
