import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { attachStatePath, attachWindowOpen, log, pidAlive } from "./diag";

export const AUTO_PROFILE_FILE_NAME = "pi-remote.json";
export const STANDALONE_ENV_FILE_NAME = "pi-remote.env";
export const AUTO_ATTACH_LOCK_SUFFIX = ".autostart.lock";
export const AUTO_ATTACH_LOCK_STALE_MS = 15_000;
export const AUTO_ATTACH_COOLDOWN_MS = 20_000;
const DEVICE_KEY_FILE_NAME = "pi-remote-device.key.json";

export interface AutoOnlineProfile {
  hydrated: boolean;
  source: string | null;
  profilePath: string;
  rootDir: string | null;
  envFile: string | null;
  attachScript: string | null;
  autoAttach: boolean;
}

export function agentDirOf(env: any = process.env, home: string = os.homedir()): string {
  const custom = env && typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (custom) return path.resolve(custom);
  return path.join(home, ".pi", "agent");
}

export function autoProfilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(agentDirOf(env, home), AUTO_PROFILE_FILE_NAME);
}

function unquoteEnvValue(raw: string): string {
  let v = String(raw ?? "").trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

/** Parse a `.env` file with the same rules as deploy/lib/attach-env.cjs (no shell evaluation). */
export function parseSimpleEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    if (!key || /\s/.test(key)) continue;
    out[key] = unquoteEnvValue(s.slice(eq + 1));
  }
  return out;
}

function isFalsyFlag(value: unknown): boolean {
  return /^(0|false|off|no)$/i.test(String(value ?? "").trim());
}

function isTruthyFlag(value: unknown): boolean {
  return /^(1|true|on|yes)$/i.test(String(value ?? "").trim());
}

function resolveNodeExecutable(execPath: string = process.execPath): string {
  const p = String(execPath || "").trim();
  if (p && /^node(?:\.exe)?$/i.test(path.basename(p))) return p;
  return "node";
}

export function readAutoProfileFile(
  env: any = process.env,
  opts: { home?: string; fsImpl?: any } = {},
): { path: string; data: Record<string, any> | null } {
  const fsImpl = opts.fsImpl || fs;
  const home = opts.home || os.homedir();
  const file = autoProfilePath(env, home);
  try {
    const raw = fsImpl.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { path: file, data: parsed };
    }
  } catch {}
  return { path: file, data: null };
}

/**
 * Hydrate missing `PI_REMOTE_*` env vars from the user's profile (`~/.pi/agent/pi-remote.json`
 * or `~/.pi/agent/pi-remote.env`) so simply running `pi` in any terminal works without a wrapper script.
 *
 * Isolation & precedence guarantees:
 * - Explicit `process.env` keys ALWAYS win and are never overwritten.
 * - `PI_REMOTE_NO_AUTO_ENV=1` completely disables profile discovery.
 * - If an explicit `PI_REMOTE_ATTACH_FILE` is already present in `env` and `PI_REMOTE_AUTO_ATTACH`
 *   is not explicitly truthy, skips reading `~/.pi/agent/pi-remote.json` so isolated tests and
 *   custom attach instances never pick up the user's global profile.
 */
export function hydrateAutoEnv(
  env: any = process.env,
  opts: { home?: string; fsImpl?: any } = {},
): AutoOnlineProfile {
  const fsImpl = opts.fsImpl || fs;
  const home = opts.home || os.homedir();
  const profileFile = autoProfilePath(env, home);
  const empty: AutoOnlineProfile = {
    hydrated: false,
    source: null,
    profilePath: profileFile,
    rootDir: null,
    envFile: null,
    attachScript: null,
    autoAttach: false,
  };
  if (!env || typeof env !== "object") return empty;
  if (String(env.PI_REMOTE_NO_AUTO_ENV || "").trim() === "1") return empty;

  const explicitAttachFile = typeof env.PI_REMOTE_ATTACH_FILE === "string" && env.PI_REMOTE_ATTACH_FILE.trim() !== "";
  const explicitAutoAttachOn = isTruthyFlag(env.PI_REMOTE_AUTO_ATTACH);
  if (explicitAttachFile && !explicitAutoAttachOn) {
    return empty;
  }

  const profileRes = readAutoProfileFile(env, { home, fsImpl });
  const profile = profileRes.data;
  const rootDir =
    profile && typeof profile.rootDir === "string" && profile.rootDir.trim()
      ? path.resolve(profile.rootDir.trim())
      : null;

  let attachScript: string | null = null;
  if (profile && typeof profile.attachScript === "string" && profile.attachScript.trim()) {
    attachScript = path.resolve(profile.attachScript.trim());
  } else if (rootDir) {
    attachScript = path.join(rootDir, "deploy", "attach.cjs");
  }

  // Candidate .env precedence: PI_REMOTE_PI_ENV_FILE > PI_REMOTE_ENV > ~/.pi/agent/pi-remote.env > profile.envFile > <rootDir>/.env
  const candidates: Array<{ file: string; source: string }> = [];
  const pushCandidate = (rawPath: unknown, source: string) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolved = path.resolve(rawPath.trim());
    if (!candidates.some((c) => c.file === resolved)) candidates.push({ file: resolved, source });
  };
  pushCandidate(env.PI_REMOTE_PI_ENV_FILE, "PI_REMOTE_PI_ENV_FILE");
  pushCandidate(env.PI_REMOTE_ENV, "PI_REMOTE_ENV");
  pushCandidate(path.join(agentDirOf(env, home), STANDALONE_ENV_FILE_NAME), STANDALONE_ENV_FILE_NAME);
  if (profile && typeof profile.envFile === "string") pushCandidate(profile.envFile, AUTO_PROFILE_FILE_NAME);
  if (rootDir) pushCandidate(path.join(rootDir, ".env"), "rootDir");

  let envFile: string | null = null;
  let source: string | null = null;
  for (const c of candidates) {
    try {
      if (fsImpl.existsSync(c.file) && fsImpl.statSync(c.file).isFile()) {
        envFile = c.file;
        source = c.source;
        break;
      }
    } catch {}
  }

  let hydrated = false;
  if (envFile) {
    try {
      const vars = parseSimpleEnv(fsImpl.readFileSync(envFile, "utf8"));
      const envDir = path.dirname(envFile);
      for (const [key, val] of Object.entries(vars)) {
        if (!key.startsWith("PI_REMOTE_")) continue;
        if (!val) continue;
        if (typeof env[key] === "string" && env[key].trim() !== "") continue;
        if (key === "PI_REMOTE_DEVICE_KEY_FILE" || key === "PI_REMOTE_ATTACH_FILE") {
          env[key] = path.resolve(envDir, val);
        } else {
          env[key] = val;
        }
        hydrated = true;
      }
      // Key-paired installs may place pi-remote-device.key.json right next to .env without setting PI_REMOTE_DEVICE_KEY_FILE.
      if (!(typeof env.PI_REMOTE_DEVICE_KEY_FILE === "string" && env.PI_REMOTE_DEVICE_KEY_FILE.trim())) {
        const siblingKey = path.join(envDir, DEVICE_KEY_FILE_NAME);
        try {
          if (fsImpl.existsSync(siblingKey) && fsImpl.statSync(siblingKey).isFile()) {
            env.PI_REMOTE_DEVICE_KEY_FILE = siblingKey;
            hydrated = true;
          }
        } catch {}
      }
    } catch (e: any) {
      log("Failed to read auto-config file:", envFile, e?.message || String(e));
    }
  }

  let attachExists = false;
  if (attachScript) {
    try {
      attachExists = fsImpl.existsSync(attachScript) && fsImpl.statSync(attachScript).isFile();
    } catch {
      attachExists = false;
    }
  }

  const disabledByEnv =
    isFalsyFlag(env.PI_REMOTE_AUTO_ATTACH) ||
    isTruthyFlag(env.PI_REMOTE_NO_AUTO_ATTACH) ||
    isTruthyFlag(env.PI_REMOTE_REQUIRE_ATTACH);
  const disabledByProfile = profile && profile.autoAttach === false && !explicitAutoAttachOn;
  const autoAttach = !disabledByEnv && !disabledByProfile && attachExists && !!envFile;

  return {
    hydrated,
    source,
    profilePath: profileFile,
    rootDir,
    envFile,
    attachScript: attachExists ? attachScript : null,
    autoAttach,
  };
}

/**
 * If `.env` initially lacked `PI_REMOTE_DEVICE_ID` and background attach auto-initialized it,
 * pick it up into `env` without requiring the user to restart `pi`.
 */
export function refreshDeviceIdFromEnvFile(
  env: any = process.env,
  envFile: string | null | undefined,
  fsImpl: any = fs,
): string {
  const existing = env && typeof env.PI_REMOTE_DEVICE_ID === "string" ? env.PI_REMOTE_DEVICE_ID.trim() : "";
  if (existing) return existing;
  if (!envFile) return "";
  try {
    const vars = parseSimpleEnv(fsImpl.readFileSync(envFile, "utf8"));
    const fresh = typeof vars.PI_REMOTE_DEVICE_ID === "string" ? vars.PI_REMOTE_DEVICE_ID.trim() : "";
    if (fresh) {
      env.PI_REMOTE_DEVICE_ID = fresh;
      return fresh;
    }
  } catch {}
  return "";
}

function tryAcquireAutoAttachLock(lockFile: string, now: number, fsImpl: any = fs, alive: (pid: number) => boolean = pidAlive): boolean {
  try {
    fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch {}
  const tryCreate = () => {
    const payload = JSON.stringify({ pid: process.pid, at: now });
    const fd = fsImpl.openSync(lockFile, "wx", 0o600);
    try {
      fsImpl.writeSync(fd, payload, null, "utf8");
    } finally {
      try { fsImpl.closeSync(fd); } catch {}
    }
    return true;
  };
  try {
    return tryCreate();
  } catch (e: any) {
    if (!e || e.code !== "EEXIST") return false;
  }
  // Check whether the existing lock is stale (expired or owner dead).
  try {
    const raw = fsImpl.readFileSync(lockFile, "utf8");
    const parsed = JSON.parse(raw);
    const at = Number(parsed && parsed.at);
    const ownerPid = Number(parsed && parsed.pid);
    const staleByTime = !Number.isFinite(at) || now - at > AUTO_ATTACH_LOCK_STALE_MS;
    const staleByPid = Number.isInteger(ownerPid) && ownerPid > 0 && !alive(ownerPid);
    if (!staleByTime && !staleByPid) return false;
    try { fsImpl.unlinkSync(lockFile); } catch {}
    return tryCreate();
  } catch {
    try {
      const st = fsImpl.statSync(lockFile);
      if (now - st.mtimeMs > AUTO_ATTACH_LOCK_STALE_MS) {
        try { fsImpl.unlinkSync(lockFile); } catch {}
        return tryCreate();
      }
    } catch {}
    return false;
  }
}

export interface AutoAttachSpawnResult {
  spawned: boolean;
  reason: string;
  pid?: number;
}

/**
 * Silently spawn `deploy/attach.cjs --auto-background` when plain `pi` starts without an active
 * attach window. Uses an atomic lockfile so concurrent `pi` terminals only spawn a single daemon.
 */
export function maybeSpawnAutoAttach(opts: {
  profile: AutoOnlineProfile | null | undefined;
  env?: any;
  cwd?: string | null;
  now?: number;
  fsImpl?: any;
  spawnImpl?: any;
  alive?: (pid: number) => boolean;
  execPath?: string;
}): AutoAttachSpawnResult {
  const env = opts.env || process.env;
  const fsImpl = opts.fsImpl || fs;
  const spawnImpl = opts.spawnImpl || spawn;
  const alive = opts.alive || pidAlive;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const profile = opts.profile;

  if (!profile || !profile.autoAttach || !profile.attachScript || !profile.envFile) {
    return { spawned: false, reason: "disabled" };
  }
  if (String(env.PI_REMOTE_ALWAYS_ONLINE || "").trim() === "1") {
    return { spawned: false, reason: "always_online" };
  }
  const attachFile = attachStatePath(env);
  if (attachWindowOpen(attachFile, env, now)) {
    return { spawned: false, reason: "already_open" };
  }

  const lockFile = attachFile + AUTO_ATTACH_LOCK_SUFFIX;
  if (!tryAcquireAutoAttachLock(lockFile, now, fsImpl, alive)) {
    return { spawned: false, reason: "locked" };
  }

  try {
    // Re-check after acquiring lock in case another process just wrote remote-attach.json.
    if (attachWindowOpen(attachFile, env, now)) {
      return { spawned: false, reason: "already_open" };
    }
    const args = [profile.attachScript, "--env", profile.envFile, "--allow-remote", "--auto-background"];
    if (opts.cwd && typeof opts.cwd === "string" && opts.cwd.trim()) {
      args.push("--project", opts.cwd.trim());
    }
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) continue;
      if (k === "PI_REMOTE_PID_FILE" || k === "PI_REMOTE_CLOSE_ON_EXIT") continue;
      childEnv[k] = String(v);
    }
    const nodeBin = resolveNodeExecutable(opts.execPath);
    const child = spawnImpl(nodeBin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv,
    });
    if (child && typeof child.unref === "function") child.unref();
    const pid = child && typeof child.pid === "number" ? child.pid : undefined;
    log("No active attach window detected; silently started background attach" + (pid ? ` (pid=${pid})` : ""));
    return { spawned: true, reason: "spawned", pid };
  } catch (e: any) {
    try { fsImpl.unlinkSync(lockFile); } catch {}
    log("Failed to auto-start background attach:", e?.message || String(e));
    return { spawned: false, reason: "spawn_error" };
  }
}

/** Cleanly stop the currently active attach window (used by `/pi-remote offline`). */
export function stopAttachWindow(
  env: any = process.env,
  opts: { fsImpl?: any; killImpl?: (pid: number, sig?: string | number) => void; alive?: (pid: number) => boolean } = {},
): { stopped: boolean; reason: string; pid?: number } {
  const fsImpl = opts.fsImpl || fs;
  const alive = opts.alive || pidAlive;
  const killImpl = opts.killImpl || ((pid: number, sig?: any) => process.kill(pid, sig));
  const attachFile = attachStatePath(env);
  let state: any = null;
  try {
    state = JSON.parse(fsImpl.readFileSync(attachFile, "utf8"));
  } catch {
    return { stopped: false, reason: "missing" };
  }
  const pid = Number(state && state.pid);
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) {
    try { fsImpl.unlinkSync(attachFile); } catch {}
    return { stopped: false, reason: "not_running" };
  }
  try {
    killImpl(pid, "SIGTERM");
    return { stopped: true, reason: "signaled", pid };
  } catch (e: any) {
    return { stopped: false, reason: e?.message || "kill_failed", pid };
  }
}
