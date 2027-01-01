"use strict";
// This is shared by the launcher and by the interrupted-update recovery
// path. It must be loadable before any other files from a kit are present.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "../..");

/** @param {string} value */
function unescapeEnvValue(value) {
  let v = String(value ?? "").trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

/**
 * @param {string} text
 * @param {(key: string, value: string) => void} [assignment] Observe duplicates before the last value wins.
 */
function parseEnv(text, assignment) {
  /** @type {Record<string, string>} */
  const out = {};
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const i = s.indexOf("=");
    if (i <= 0) continue;
    const key = s.slice(0, i).trim();
    const value = unescapeEnvValue(s.slice(i + 1));
    assignment?.(key, value);
    out[key] = value;
  }
  return out;
}

/**
 * Resolve env file path: `--env <file>` > `ATTACH_ENV_FILE` > repo-root `.env`.
 * Returns { path, source, explicit } without reading files or touching the network.
 * @param {readonly string[]} [argv] @param {NodeJS.ProcessEnv} [environ] @param {string} [root]
 */
function resolveEnvFile(argv = [], environ = process.env, root = ROOT) {
  const args = Array.isArray(argv) ? argv : [];
  let fromCli = "";
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--env") {
      fromCli = String(args[i + 1] == null ? "" : args[i + 1]).trim();
      i++;
    } else if (a.startsWith("--env=")) fromCli = a.slice("--env=".length).trim();
  }
  const fromVar = String((environ && environ.ATTACH_ENV_FILE) || "").trim();
  if (fromCli) return { path: path.resolve(fromCli), source: "--env", explicit: true };
  if (fromVar) return { path: path.resolve(fromVar), source: "ATTACH_ENV_FILE", explicit: true };
  return { path: path.join(root, ".env"), source: "default root .env", explicit: false };
}

/** Same path forms as Pi. An invalid override must not fall through to
 * the default profile, particularly when starting a child in another cwd.
 * @param {string} value @param {string} [home] */
function piDirectory(value, home = os.homedir()) {
  const raw = String(value || "").trim();
  if (raw === "~") return home;
  if (/^~[\\/]/.test(raw)) return path.join(home, raw.slice(2));
  if (/^file:\/\//i.test(raw)) {
    try { return require("node:url").fileURLToPath(raw); }
    catch { throw new Error("Invalid Pi directory URL. Check PI_CODING_AGENT_DIR and PI_CODING_AGENT_SESSION_DIR."); }
  }
  return path.resolve(raw);
}

/** @param {NodeJS.ProcessEnv} [env] @param {string} [home] */
function agentDirectory(env = process.env, home = os.homedir()) {
  const raw = String(env?.PI_CODING_AGENT_DIR || "").trim();
  return raw ? piDirectory(raw, home) : path.join(home, ".pi", "agent");
}

/** @param {NodeJS.ProcessEnv} [environ] */
function defaultAttachFile(environ = process.env) {
  const override = environ.PI_REMOTE_ATTACH_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(agentDirectory(environ), "remote-attach.json");
}

/**
 * Attach window state file with loadConfig's precedence: env file (non-empty)
 * > process env > default path. A relative value from the env file resolves
 * against that file's directory (same rule as deviceKeyFilePath: the path
 * must not drift with the launch cwd); a relative process-env value resolves
 * against the cwd. defaultPath replaces only the built-in default location
 * (deploy/linux/device.cjs resolves its agent home through injected options).
 * @param {string} [envPath] @param {NodeJS.ProcessEnv} [environ] @param {string} [defaultPath]
 */
function resolveAttachFile(envPath, environ = process.env, defaultPath = "") {
  /** @type {Record<string, string>} */
  let fileVars = {};
  if (envPath && fs.existsSync(envPath)) {
    try {
      fileVars = parseEnv(fs.readFileSync(envPath, "utf8"));
    } catch {}
  }
  const fromFile = typeof fileVars.PI_REMOTE_ATTACH_FILE === "string" ? fileVars.PI_REMOTE_ATTACH_FILE.trim() : "";
  if (fromFile && envPath) return path.resolve(path.dirname(envPath), fromFile);
  const fromEnv = environ && typeof environ.PI_REMOTE_ATTACH_FILE === "string" ? environ.PI_REMOTE_ATTACH_FILE.trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  if (defaultPath) return path.resolve(defaultPath);
  return defaultAttachFile(environ);
}

module.exports = {
  unescapeEnvValue,
  parseEnv,
  resolveEnvFile,
  piDirectory,
  agentDirectory,
  defaultAttachFile,
  resolveAttachFile,
};
