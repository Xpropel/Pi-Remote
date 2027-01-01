"use strict";
const fs = require("node:fs");
const { isUtf8 } = require("node:buffer");
const path = require("node:path");
const { parseEnv, piDirectory } = require("./attach-env.cjs");
const { usableToken, MIN_TOKEN_LENGTH, resolveNetworkConfig } = require("../../relay/config.js");

/**
 * @typedef {Record<string, unknown>} Document
 * @typedef {Document & {
 *   localPort: number, viewerPort: number, localToken: string, viewerToken: string,
 *   dataDir?: string, accountsDir?: string, webRoot?: string
 * }} RelayConfig
 * @typedef {Record<string, string>} Variables
 * @typedef {{root: string, env: NodeJS.ProcessEnv, profileFile: string, write: (line: string) => void}} LocalOptions
 * @typedef {{config: RelayConfig, vars: Variables}} Pair
 * @typedef {{requireIdentity?: boolean}} Requirements
 * @typedef {{pair: Pair, prior: [Buffer, Buffer], files: [string, string]}} Snapshot
 */

/** @type {readonly ("dataDir" | "accountsDir" | "webRoot")[]} */
const relayPathKeys = ["dataDir", "accountsDir", "webRoot"];

class PathError extends Error {
  /** @param {typeof relayPathKeys[number]} key */
  constructor(key) {
    super("Invalid " + key + " in relay/config.json. Use a directory path or remove the field to use the default.");
    this.key = key;
  }
}

class EncodingError extends Error {
  /** @param {string} label */
  constructor(label) { super("Cannot read " + label + " as UTF-8. Preserve the original bytes and check the file encoding."); }
}

/** @param {Buffer} bytes @param {string} label */
function decodeText(bytes, label) {
  if (!isUtf8(bytes)) throw new EncodingError(label);
  return bytes.toString("utf8");
}

/** @param {string} file @param {string} label */
function regular(file, label) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error("Expected a regular file for " + label + ". Check the existing installation before continuing.");
  return !!st;
}

/** @param {string} file @param {string} label @returns {{value: Document, bytes: Buffer} | null} */
function readObjectFile(file, label) {
  if (!regular(file, label)) return null;
  try {
    const bytes = fs.readFileSync(file);
    const value = JSON.parse(decodeText(bytes, label).replace(/^\uFEFF/, ""));
    if (value && typeof value === "object" && !Array.isArray(value)) return { value, bytes };
  } catch (error) {
    if (error instanceof EncodingError) throw error;
    throw new Error("Cannot read " + label + ". Check the JSON and file permissions.");
  }
  throw new Error("Expected a JSON object in " + label + ".");
}

/** @param {string} file @param {string} label */
function readObject(file, label) {
  return readObjectFile(file, label)?.value ?? null;
}

/** @param {Document | null} profile @param {string} root @param {boolean} required */
function validateProfile(profile, root, required) {
  if (!profile) {
    if (required) throw new Error("Incomplete Pi profile. Run npm run personal to install it.");
    return;
  }
  /** @param {unknown} value @param {string} file */
  const pointsTo = (value, file) => typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === file;
  if (!pointsTo(profile.rootDir, root)) {
    throw new Error("The Pi profile belongs to another checkout. Use a separate PI_CODING_AGENT_DIR for a second installation. If you moved the entire checkout, run npm run personal -- --relocate.");
  }
  if (profile.version !== 1 || (profile.autoAttach != null && typeof profile.autoAttach !== "boolean")) {
    throw new Error("The Pi profile version or autoAttach setting is not supported. Existing settings were kept.");
  }
  for (const [key, file] of [["envFile", ".env"], ["attachScript", "deploy/attach.cjs"]]) {
    if (!pointsTo(profile[key], path.resolve(root, file))) {
      throw new Error("The Pi profile's " + key + " does not match this installation. Check pi-remote.json. No settings were replaced.");
    }
  }
}

/** @param {Document} config @returns {asserts config is RelayConfig} */
function validateRelay(config) {
  for (const key of relayPathKeys) {
    const value = config[key];
    if (value !== undefined && (typeof value !== "string" || value.includes("\0"))) throw new PathError(key);
  }
  for (const key of ["localPort", "viewerPort"]) {
    const port = config[key];
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port <= 0 || port > 65535) throw new Error("Invalid " + key + " in relay/config.json. Choose a port from 1 to 65535.");
  }
  if (config.localPort === config.viewerPort) throw new Error("localPort and viewerPort must be different in relay/config.json.");
  for (const key of ["localToken", "viewerToken"]) {
    if (!usableToken(config[key])) throw new Error("Missing or invalid " + key + " in relay/config.json. Restore the original token of at least " + MIN_TOKEN_LENGTH + " characters.");
  }
}

const uniqueSettings = new Set(["PI_REMOTE_RELAY", "PI_REMOTE_TOKEN", "PI_REMOTE_DEVICE_ID",
  "PI_REMOTE_ACCOUNT", "PI_REMOTE_PROJECTS", "PI_REMOTE_SESSION_ACCESS"]);

/** @param {string} name @returns {never} */
function conflictInFile(name) {
  throw new Error("Conflicting entries for " + name + " in .env. Keep the intended value on a single line.");
}

// Use the same parser as the launcher, checking duplicate definitions
// during that pass. A trailing empty assignment can clear a real setting.
/** @param {string} text */
function readVariables(text) {
  /** @type {Map<string, string>} */
  const seen = new Map();
  const vars = parseEnv(text, (name, value) => {
    if (!value || !uniqueSettings.has(name)) return;
    const first = seen.get(name);
    if (first === undefined) seen.set(name, value);
    else if (first !== value) conflictInFile(name);
  });
  for (const name of seen.keys()) if (!vars[name]) conflictInFile(name);
  return vars;
}

/** Return exactly the bytes used to validate the proposed edit. Writers
 * check these bytes again before publishing or rolling anything back.
 * @param {string} root @param {Requirements} [options] @returns {Snapshot | null} */
function readPairSnapshot(root, { requireIdentity = false } = {}) {
  const relay = path.join(root, "relay", "config.json");
  const source = readObjectFile(relay, "relay/config.json");
  const file = path.join(root, ".env");
  if (!!source !== regular(file, ".env")) {
    throw new Error("Incomplete installation. Restore the missing .env or relay/config.json from the same installation. Existing files were kept.");
  }
  if (!source) return null;
  const config = source.value;
  validateRelay(config);
  const bytes = fs.readFileSync(file);
  const vars = readVariables(decodeText(bytes, ".env"));
  if (vars.PI_REMOTE_RELAY !== "ws://127.0.0.1:" + config.localPort || usableToken(config.localToken) !== vars.PI_REMOTE_TOKEN) {
    throw new Error("The device and local relay configuration do not match. Check PI_REMOTE_RELAY and PI_REMOTE_TOKEN in .env against relay/config.json.");
  }
  if (requireIdentity && !vars.PI_REMOTE_DEVICE_ID) {
    throw new Error("Missing PI_REMOTE_DEVICE_ID in .env. Run npm run personal to initialize the device.");
  }
  return { pair: { config, vars }, files: [relay, file], prior: [source.bytes, bytes] };
}

/** @param {string} root @param {Requirements} [options] */
function readPair(root, options) {
  return readPairSnapshot(root, options)?.pair ?? null;
}

// Pi and attach expand home paths and local file URLs before launch.
// A plain relative path can point at a different profile in each project.
/** @param {string | undefined} value */
function fixedPiDirectory(value) {
  const raw = String(value || "").trim();
  if (!path.isAbsolute(raw) && !/^~(?:[\\/]|$)|^file:\/\//i.test(raw)) return "";
  try { return piDirectory(raw); } catch { return ""; }
}

// Pi gives explicit environment variables and pi-remote.env precedence
// over the profile. Attach and the relay also accept process overrides.
// Check all three views before claiming a usable personal installation.
/** @param {string} root @param {string} profileFile @param {NodeJS.ProcessEnv} env @param {Pair | null} pair */
function validateEnvironment(root, profileFile, env, pair) {
  /** @param {string} name */
  const conflict = name => {
    throw new Error(name + " overrides this installation. Check that setting or use a separate PI_CODING_AGENT_DIR before continuing.");
  };
  const file = path.join(root, ".env");
  /** @param {unknown} value */
  const trim = value => String(value ?? "").trim();
  if (trim(env.PI_REMOTE_NO_AUTO_ENV) === "1") conflict("PI_REMOTE_NO_AUTO_ENV");
  if (trim(env.PI_REMOTE_ATTACH_FILE) && !/^(1|on|yes|true)$/i.test(trim(env.PI_REMOTE_AUTO_ATTACH))) {
    conflict("PI_REMOTE_ATTACH_FILE");
  }
  for (const key of ["PI_REMOTE_PI_ENV_FILE", "PI_REMOTE_ENV", "pi-remote.env"]) {
    const candidate = key === "pi-remote.env" ? path.join(path.dirname(profileFile), key) : trim(env[key]);
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (!path.relative(file, resolved)) break;
    if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
    if (fs.existsSync(file) && fs.realpathSync(file) === fs.realpathSync(resolved)) break;
    conflict(key);
  }
  /** @type {Variables} */
  const vars = pair?.vars || {};
  /** @type {Document} */
  const config = pair?.config || {};
  for (const key of ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"]) {
    if (!trim(vars[key])) continue;
    const stored = fixedPiDirectory(vars[key]);
    const selected = fixedPiDirectory(env[key]);
    if (!stored || !selected || path.relative(stored, selected)) conflict(key);
  }
  for (const key of ["PI_REMOTE_RELAY", "PI_REMOTE_TOKEN", "PI_REMOTE_DEVICE_ID", "PI_REMOTE_DEVICE_TOKEN", "PI_REMOTE_ACCOUNT"]) {
    const expected = trim(vars[key]) || (key === "PI_REMOTE_ACCOUNT" ? "admin" : "");
    if (trim(env[key]) && trim(env[key]) !== expected) conflict(key);
  }
  if ((trim(vars.PI_REMOTE_ACCOUNT) || "admin") !== (trim(config.accountId) || "admin")) {
    throw new Error("PI_REMOTE_ACCOUNT and relay/config.json accountId must refer to the same account.");
  }
  const fields = {
    LOCAL_HOST: "localHost", VIEWER_HOST: "viewerHost", LOCAL_PORT: "localPort", VIEWER_PORT: "viewerPort",
    LOCAL_TOKEN: "localToken", VIEWER_TOKEN: "viewerToken", ADMIN_TOKEN: "adminToken",
    DATA_DIR: "dataDir", ACCOUNTS_DIR: "accountsDir", RELAY_ACCOUNT: "accountId",
  };
  for (const [suffix, field] of Object.entries(fields)) {
    const key = "PI_REMOTE_" + suffix;
    const value = trim(env[key]) || trim(vars[key]);
    if (value && value !== trim(config[field] ?? (field === "accountId" ? "admin" : ""))) conflict(key);
  }
}

/** @param {RelayConfig} config @param {NodeJS.ProcessEnv} env
 * @param {typeof import("node:os").networkInterfaces} [getInterfaces] @returns {RelayConfig} */
function effectiveNetwork(config, env, getInterfaces) {
  return { ...config, ...resolveNetworkConfig(config, env, { getInterfaces, warn() {} }) };
}

// Read only the configured device's pairing state. A reachable relay and
// matching shared tokens cannot prove that this device is allowed to join.
/** @param {string} root @param {RelayConfig} config @param {Variables} vars @param {NodeJS.ProcessEnv} env */
function pairingIssue(root, config, vars, env) {
  if (config.allowLegacyLocal !== false) return "";
  const { deviceKeyState } = require("./attach-keys.cjs");
  const keys = deviceKeyState(path.join(root, ".env"), { env, deviceId: vars.PI_REMOTE_DEVICE_ID });
  if (keys.state === "corrupt" || keys.state === "mismatch") {
    return "Check the device identity file with node deploy/attach.cjs --doctor before pairing again.";
  }
  if (vars.PI_REMOTE_DEVICE_ID && (vars.PI_REMOTE_DEVICE_TOKEN?.trim() || keys.state === "ok")) return "";
  return "This relay requires a paired device. Run node deploy/attach.cjs --link, approve the device, then rerun npm run personal -- --check.";
}

/** @param {Document | null} profile @param {Variables} vars @param {NodeJS.ProcessEnv} env */
function autoAttachEnabled(profile, vars, env) {
  /** @type {NodeJS.ProcessEnv} */
  const merged = { ...vars };
  for (const key of ["PI_REMOTE_AUTO_ATTACH", "PI_REMOTE_NO_AUTO_ATTACH", "PI_REMOTE_REQUIRE_ATTACH"]) {
    if (String(env[key] || "").trim()) merged[key] = env[key];
  }
  /** @param {unknown} value */
  const yes = value => /^(1|on|yes|true)$/i.test(String(value || "").trim());
  if (yes(merged.PI_REMOTE_NO_AUTO_ATTACH) || yes(merged.PI_REMOTE_REQUIRE_ATTACH)) return false;
  if (/^(0|off|no|false)$/i.test(String(merged.PI_REMOTE_AUTO_ATTACH || "").trim())) return false;
  return profile?.autoAttach !== false || yes(env.PI_REMOTE_AUTO_ATTACH);
}

module.exports = { regular, readObject, readObjectFile, EncodingError, relayPathKeys, PathError, decodeText, readPair, readPairSnapshot, validateProfile, validateEnvironment, autoAttachEnabled, effectiveNetwork, pairingIssue };
