"use strict";
/** Private team server config: defaults, <dataDir>/config.json (or --config), and PI_REMOTE_TEAM_* env vars.
 *  Server-only settings; web and mobile clients cannot modify them. */
const fs = require("node:fs");
const path = require("node:path");
const { parseBoolEnv } = require("../relay/config");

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
  // Optional extra admin key re-verification (default false for convenience).
  // When false, admin mutations omit proof safely (if proof IS supplied, it is still strictly verified).
  // When true, every admin mutation must include a valid proof matching the acting admin's key.
  requireAdminProof: false,
  rateLimitMax: 20,
  rateLimitWindowMs: 60_000,
});

function loadTeamConfig({ dataDir, configPath, env = process.env, warn = console.error } = {}) {
  const resolvedPath = configPath
    ? path.resolve(configPath)
    : dataDir
      ? path.join(path.resolve(dataDir), "config.json")
      : "";
  const cfg = {
    ...DEFAULT_TEAM_CONFIG,
    allowedOrigins: [],
  };
  const explicitFile = Boolean(configPath);
  if (resolvedPath && fs.existsSync(resolvedPath)) {
    let text;
    try {
      text = fs.readFileSync(resolvedPath, "utf8");
    } catch (readErr) {
      throw new Error(`failed to read team config.json (${resolvedPath}): ${readErr.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(`failed to parse team config.json (${resolvedPath}): invalid JSON.`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`team config.json must be a JSON object (${resolvedPath})`);
    }
    for (const key of ["deploymentMode", "host", "tlsCert", "tlsKey", "publicOrigin"]) {
      if (!Object.hasOwn(parsed, key)) continue;
      if (typeof parsed[key] === "string") cfg[key] = parsed[key].trim();
      else warn(`[team] invalid config.json field ${key} (expected string); reverted to default.`);
    }
    const cfgDir = path.dirname(resolvedPath);
    for (const key of ["tlsCert", "tlsKey"]) {
      if (cfg[key] && !path.isAbsolute(cfg[key])) cfg[key] = path.resolve(cfgDir, cfg[key]);
    }
    for (const key of ["trustProxy", "securityHeaders", "requireAdminProof"]) {
      if (!Object.hasOwn(parsed, key)) continue;
      if (typeof parsed[key] === "boolean") cfg[key] = parsed[key];
      else warn(`[team] invalid config.json field ${key} (expected boolean); reverted to default ${DEFAULT_TEAM_CONFIG[key]}.`);
    }
    if (Object.hasOwn(parsed, "port")) {
      if (Number.isSafeInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535) cfg.port = parsed.port;
      else warn(`[team] invalid config.json field port (expected integer 1..65535); reverted to ${DEFAULT_TEAM_CONFIG.port}.`);
    }
    for (const [key, max] of [["rateLimitMax", 10000], ["rateLimitWindowMs", 3600_000]]) {
      if (!Object.hasOwn(parsed, key)) continue;
      if (Number.isSafeInteger(parsed[key]) && parsed[key] >= 1 && parsed[key] <= max) cfg[key] = parsed[key];
      else warn(`[team] invalid config.json field ${key}; reverted to ${DEFAULT_TEAM_CONFIG[key]}.`);
    }
    if (Object.hasOwn(parsed, "allowedOrigins")) {
      if (Array.isArray(parsed.allowedOrigins) && parsed.allowedOrigins.every((v) => typeof v === "string")) {
        cfg.allowedOrigins = parsed.allowedOrigins.map((v) => v.trim()).filter(Boolean);
      } else {
        warn(`[team] invalid config.json field allowedOrigins (expected string array); reverted to [].`);
      }
    }
  } else if (explicitFile) {
    throw new Error(`team config file not found: ${resolvedPath}`);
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
    else warn(`[team] invalid PI_REMOTE_TEAM_PORT (${rawPort}); keeping ${cfg.port}.`);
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

  return { ...cfg, configPath: resolvedPath && fs.existsSync(resolvedPath) ? resolvedPath : null };
}

module.exports = { DEFAULT_TEAM_CONFIG, loadTeamConfig };
