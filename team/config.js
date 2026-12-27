"use strict";
/** Private team server config: defaults, <dataDir>/config.json (or --config), and PI_REMOTE_TEAM_* env vars.
 *  Server-only settings; web and mobile clients cannot modify them. */
const fs = require("node:fs");
const path = require("node:path");
const { parseBoolEnv } = require("../relay/config");
const { TeamError } = require("./access");

/**
 * @typedef {{
 *   deploymentMode: string, host: string, port: number, tlsCert: string, tlsKey: string,
 *   publicOrigin: string, allowedOrigins: string[], trustProxy: boolean, securityHeaders: boolean,
 *   requireAdminProof: boolean, rateLimitMax: number, rateLimitWindowMs: number
 * }} TeamConfig
 */

/** @type {Readonly<TeamConfig>} */
const DEFAULT_TEAM_CONFIG = Object.freeze({
  deploymentMode: "direct", // "direct" | "tailscale"
  host: "127.0.0.1",
  port: 8443,
  tlsCert: "",
  tlsKey: "",
  publicOrigin: "",
  allowedOrigins: [],
  trustProxy: false,
  securityHeaders: true,
  // Recheck the acting member's key on admin writes and thread deletion.
  // Host replacement always needs fresh proof, even with an explicit opt-out.
  requireAdminProof: true,
  rateLimitMax: 20,
  rateLimitWindowMs: 60_000,
});

/**
 * An absent default file is normal on first use. Errors reading an existing
 * file must not silently replace the operator's settings with defaults.
 * @param {string} file
 * @param {boolean} explicit
 * @returns {Record<string, unknown> | null}
 */
function readSettings(file, explicit) {
  if (!file) return null;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      if (!explicit) return null;
      throw new TeamError("team_config_missing");
    }
    throw new TeamError("team_config_unreadable");
  }
  let parsed;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new TeamError("team_config_invalid"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TeamError("team_config_invalid");
  return parsed;
}

const labels = /** @type {const} */ (["deploymentMode", "host", "tlsCert", "tlsKey", "publicOrigin"]);
const paths = /** @type {const} */ (["tlsCert", "tlsKey"]);
const switches = /** @type {const} */ (["trustProxy", "securityHeaders", "requireAdminProof"]);
const limits = /** @type {const} */ ([["rateLimitMax", 10000], ["rateLimitWindowMs", 3600_000]]);

/**
 * @param {{dataDir?: string, configPath?: string, env?: NodeJS.ProcessEnv, warn?: (message: string) => void}} [options]
 */
function loadTeamConfig({ dataDir, configPath, env = process.env, warn = console.error } = {}) {
  const resolvedPath = configPath
    ? path.resolve(configPath)
    : dataDir
      ? path.join(path.resolve(dataDir), "config.json")
      : "";
  /** @type {TeamConfig} */
  const cfg = { ...DEFAULT_TEAM_CONFIG, allowedOrigins: [] };
  const parsed = readSettings(resolvedPath, Boolean(configPath));
  if (parsed) {
    for (const key of labels) {
      if (!Object.hasOwn(parsed, key)) continue;
      if (typeof parsed[key] === "string") cfg[key] = parsed[key].trim();
      else warn(`[team] invalid config.json field ${key} (expected string); reverted to default.`);
    }
    const cfgDir = path.dirname(resolvedPath);
    for (const key of paths) {
      if (cfg[key] && !path.isAbsolute(cfg[key])) cfg[key] = path.resolve(cfgDir, cfg[key]);
    }
    for (const key of switches) {
      if (!Object.hasOwn(parsed, key)) continue;
      if (typeof parsed[key] === "boolean") cfg[key] = parsed[key];
      else warn(`[team] invalid config.json field ${key} (expected boolean); reverted to default ${DEFAULT_TEAM_CONFIG[key]}.`);
    }
    if (Object.hasOwn(parsed, "port")) {
      if (typeof parsed.port === "number" && Number.isSafeInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535) cfg.port = parsed.port;
      else warn(`[team] invalid config.json field port (expected integer 1..65535); reverted to ${DEFAULT_TEAM_CONFIG.port}.`);
    }
    for (const [key, max] of limits) {
      if (!Object.hasOwn(parsed, key)) continue;
      const value = parsed[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max) cfg[key] = value;
      else warn(`[team] invalid config.json field ${key}; reverted to ${DEFAULT_TEAM_CONFIG[key]}.`);
    }
    if (Object.hasOwn(parsed, "allowedOrigins")) {
      if (Array.isArray(parsed.allowedOrigins) && parsed.allowedOrigins.every((v) => typeof v === "string")) {
        cfg.allowedOrigins = parsed.allowedOrigins.map((v) => v.trim()).filter(Boolean);
      } else {
        warn(`[team] invalid config.json field allowedOrigins (expected string array); reverted to [].`);
      }
    }
  }

  const modeEnv = env.PI_REMOTE_TEAM_MODE;
  if (modeEnv != null && String(modeEnv).trim() !== "") cfg.deploymentMode = String(modeEnv).trim().toLowerCase();
  else cfg.deploymentMode = String(cfg.deploymentMode || "direct").trim().toLowerCase();
  if (cfg.deploymentMode !== "direct" && cfg.deploymentMode !== "tailscale") {
    warn(`[team] invalid deploymentMode (expected "direct" or "tailscale"); reverted to "direct".`);
    cfg.deploymentMode = "direct";
  }

  if (env.PI_REMOTE_TEAM_HOST) cfg.host = String(env.PI_REMOTE_TEAM_HOST).trim();
  if (env.PI_REMOTE_TEAM_PORT != null && String(env.PI_REMOTE_TEAM_PORT).trim() !== "") {
    const rawPort = String(env.PI_REMOTE_TEAM_PORT).trim();
    const p = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
    if (Number.isSafeInteger(p) && p >= 1 && p <= 65535) cfg.port = p;
    else warn(`[team] Invalid PI_REMOTE_TEAM_PORT. Keeping port ${cfg.port}.`);
  }
  if (env.PI_REMOTE_TEAM_TLS_CERT != null && String(env.PI_REMOTE_TEAM_TLS_CERT).trim() !== "") cfg.tlsCert = String(env.PI_REMOTE_TEAM_TLS_CERT).trim();
  if (env.PI_REMOTE_TEAM_TLS_KEY != null && String(env.PI_REMOTE_TEAM_TLS_KEY).trim() !== "") cfg.tlsKey = String(env.PI_REMOTE_TEAM_TLS_KEY).trim();
  if (env.PI_REMOTE_TEAM_PUBLIC_ORIGIN != null) cfg.publicOrigin = String(env.PI_REMOTE_TEAM_PUBLIC_ORIGIN).trim();
  if (env.PI_REMOTE_TEAM_ALLOW_ORIGINS != null && String(env.PI_REMOTE_TEAM_ALLOW_ORIGINS).trim() !== "") {
    cfg.allowedOrigins = String(env.PI_REMOTE_TEAM_ALLOW_ORIGINS).split(",").map((s) => s.trim()).filter(Boolean);
  }
  cfg.trustProxy = parseBoolEnv(env.PI_REMOTE_TEAM_TRUST_PROXY, cfg.trustProxy === true);
  cfg.securityHeaders = parseBoolEnv(env.PI_REMOTE_TEAM_SECURITY_HEADERS, cfg.securityHeaders !== false);
  cfg.requireAdminProof = parseBoolEnv(env.PI_REMOTE_TEAM_REQUIRE_ADMIN_PROOF, cfg.requireAdminProof === true);

  return { ...cfg, configPath: parsed ? resolvedPath : null };
}

module.exports = { DEFAULT_TEAM_CONFIG, loadTeamConfig };
