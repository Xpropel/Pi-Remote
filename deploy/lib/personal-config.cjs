"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv, piDirectory } = require("./attach-env.cjs");
const { usableToken, MIN_TOKEN_LENGTH, resolveNetworkConfig } = require("../../relay/config.js");

function regular(file, label) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error("Expected a regular file for " + label + ". Check the existing installation before continuing.");
  return !!st;
}

function readObject(file, label) {
  if (!regular(file, label)) return null;
  let value;
  try { value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch { throw new Error("Cannot read " + label + ". Check the JSON and file permissions."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object in " + label + ".");
  return value;
}

function validateProfile(profile, root, required) {
  if (!profile) {
    if (required) throw new Error("Incomplete Pi profile. Run npm run personal to install it.");
    return;
  }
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

function readPair(root, { requireIdentity = false } = {}) {
  const config = readObject(path.join(root, "relay", "config.json"), "relay/config.json");
  const file = path.join(root, ".env");
  if (!!config !== regular(file, ".env")) {
    throw new Error("Incomplete installation. Restore the missing .env or relay/config.json from the same installation. Existing files were kept.");
  }
  if (!config) return null;
  for (const key of ["localPort", "viewerPort"]) {
    const port = config[key];
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw new Error("Invalid " + key + " in relay/config.json. Choose a port from 1 to 65535.");
  }
  if (config.localPort === config.viewerPort) throw new Error("localPort and viewerPort must be different in relay/config.json.");
  for (const key of ["localToken", "viewerToken"]) {
    if (!usableToken(config[key])) throw new Error("Missing or invalid " + key + " in relay/config.json. Restore the original token of at least " + MIN_TOKEN_LENGTH + " characters.");
  }
  const text = fs.readFileSync(file, "utf8");
  const vars = parseEnv(text);
  for (const name of ["PI_REMOTE_RELAY", "PI_REMOTE_TOKEN", "PI_REMOTE_DEVICE_ID", "PI_REMOTE_ACCOUNT",
    "PI_REMOTE_PROJECTS", "PI_REMOTE_SESSION_ACCESS"]) {
    const values = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (line.split("=", 1)[0].trim() !== name) continue;
      const value = parseEnv(line)[name];
      if (value) values.add(value);
    }
    if (values.size > 1 || (values.size && !vars[name])) {
      throw new Error("Conflicting entries for " + name + " in .env. Keep the intended value on a single line.");
    }
  }
  if (vars.PI_REMOTE_RELAY !== "ws://127.0.0.1:" + config.localPort || usableToken(config.localToken) !== vars.PI_REMOTE_TOKEN) {
    throw new Error("The device and local relay configuration do not match. Check PI_REMOTE_RELAY and PI_REMOTE_TOKEN in .env against relay/config.json.");
  }
  if (requireIdentity && !vars.PI_REMOTE_DEVICE_ID) {
    throw new Error("Missing PI_REMOTE_DEVICE_ID in .env. Run npm run personal to initialize the device.");
  }
  return { config, vars };
}

// Pi and attach expand home paths and local file URLs before launch.
// A plain relative path can point at a different profile in each project.
function fixedPiDirectory(value) {
  const raw = String(value || "").trim();
  if (!path.isAbsolute(raw) && !/^~(?:[\\/]|$)|^file:\/\//i.test(raw)) return "";
  try { return piDirectory(raw); } catch { return ""; }
}

// Pi gives explicit environment variables and pi-remote.env precedence
// over the profile. Attach and the relay also accept process overrides.
// Check all three views before claiming a usable personal installation.
function validateEnvironment(root, profileFile, env, pair) {
  const conflict = name => {
    throw new Error(name + " overrides this installation. Check that setting or use a separate PI_CODING_AGENT_DIR before continuing.");
  };
  const file = path.join(root, ".env");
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
  const vars = pair?.vars || {};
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

function effectiveNetwork(config, env, getInterfaces) {
  return { ...config, ...resolveNetworkConfig(config, env, { getInterfaces, warn() {} }) };
}

// Read only the configured device's pairing state. A reachable relay and
// matching shared tokens cannot prove that this device is allowed to join.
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

function autoAttachEnabled(profile, vars, env) {
  const merged = { ...vars };
  for (const key of ["PI_REMOTE_AUTO_ATTACH", "PI_REMOTE_NO_AUTO_ATTACH", "PI_REMOTE_REQUIRE_ATTACH"]) {
    if (String(env[key] || "").trim()) merged[key] = env[key];
  }
  const yes = value => /^(1|on|yes|true)$/i.test(String(value || "").trim());
  if (yes(merged.PI_REMOTE_NO_AUTO_ATTACH) || yes(merged.PI_REMOTE_REQUIRE_ATTACH)) return false;
  if (/^(0|off|no|false)$/i.test(String(merged.PI_REMOTE_AUTO_ATTACH || "").trim())) return false;
  return profile?.autoAttach !== false || yes(env.PI_REMOTE_AUTO_ATTACH);
}

module.exports = { regular, readObject, readPair, validateProfile, validateEnvironment, autoAttachEnabled, effectiveNetwork, pairingIssue };
