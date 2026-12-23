import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn } from "node:child_process";
import { profileDirectories } from "./config-io";
import { settingsAgentDir } from "./config-bridge";
import { attachStatePath, attachWindowOpen, log, pidAlive, piProcessIdentity, readWindowControl } from "./diag";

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
  return settingsAgentDir(env, home);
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
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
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
        if (["PI_REMOTE_LAUNCH_ID", "PI_REMOTE_LAUNCH_VALUES", "PI_REMOTE_PROFILE_BOUND", "PI_REMOTE_PID_FILE", "PI_REMOTE_EXIT_FILE", "PI_REMOTE_HIDDEN_SESSION"].includes(key)) continue;
        if (!key.startsWith("PI_REMOTE_")) continue;
        if (!val) continue;
        if (key === "PI_REMOTE_PROJECTS" && (!env[key]?.trim() || env[key] === val)) {
          env[key] = profileDirectories(val, process.platform, home, envDir).join(";");
          hydrated = true;
          continue;
        }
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

function tryAcquireAutoAttachLock(
  lockFile: string,
  now: number,
  id: string,
  fsImpl: any = fs,
  alive: (pid: number, birth?: string) => boolean = pidAlive,
): boolean {
  try {
    fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch {}
  const tryCreateAt = (target: string, token: string): string => {
    const birth = piProcessIdentity(process.pid)?.birth;
    const payload = JSON.stringify({ pid: process.pid, at: now, id: token, ...(birth ? { birth } : {}) });
    const tmp = target + "." + token + ".tmp";
    try {
      fsImpl.writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
      fsImpl.linkSync(tmp, target);
    } finally { try { fsImpl.unlinkSync(tmp); } catch {} }
    return payload;
  };
  const releaseIfOwned = (target: string, expectedRaw: string) => {
    try {
      if (fsImpl.readFileSync(target, "utf8") === expectedRaw) fsImpl.unlinkSync(target);
    } catch {}
  };
  const statOf = (target: string) => (fsImpl.lstatSync ? fsImpl.lstatSync(target) : fsImpl.statSync(target));
  type EntryState = { stale: boolean; raw: string | null; missing?: boolean; dev?: any; ino?: any; ctimeMs?: number; mtimeMs?: number };
  const isStale = (target: string): EntryState => {
    let st: any = null;
    try {
      st = statOf(target);
    } catch (statErr: any) {
      if (statErr?.code === "ENOENT") return { stale: true, raw: null, missing: true };
    }
    const idFields = st ? { dev: st.dev, ino: st.ino, ctimeMs: st.ctimeMs, mtimeMs: st.mtimeMs } : {};
    try {
      const raw = fsImpl.readFileSync(target, "utf8");
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
      const at = Number(parsed && parsed.at);
      const ownerPid = Number(parsed && parsed.pid);
      const birth = typeof parsed?.birth === "string" && /^\d{1,24}$/.test(parsed.birth) ? parsed.birth : undefined;
      const staleByTime = !Number.isFinite(at) || now - at > AUTO_ATTACH_LOCK_STALE_MS;
      const staleByPid = Number.isInteger(ownerPid) && ownerPid > 0 && !alive(ownerPid, birth);
      if (!staleByTime && !staleByPid && at <= now + AUTO_ATTACH_LOCK_STALE_MS) return { stale: false, raw, ...idFields };
      return { stale: true, raw, ...idFields };
    } catch (e: any) {
      if (e?.code === "ENOENT") return { stale: true, raw: null, missing: true };
      if (st && now - st.mtimeMs > AUTO_ATTACH_LOCK_STALE_MS) {
        return { stale: true, raw: null, ...idFields };
      }
      return { stale: false, raw: null, ...idFields };
    }
  };
  const sameIdentity = (a: EntryState, b: EntryState): boolean => {
    if (a.missing || b.missing) return false;
    if (a.raw !== null ? b.raw !== a.raw : b.raw !== null) return false;
    return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
  };
  const MAX_RECOVER_DEPTH = 6;
  const claimAt = (target: string, token: string, depth: number): string | null => {
    try {
      return tryCreateAt(target, token);
    } catch (e: any) {
      if (!e || e.code !== "EEXIST") return null;
    }
    const initial = isStale(target);
    if (!initial.stale) return null;
    if (initial.missing) {
      try { return tryCreateAt(target, token); } catch { return null; }
    }
    if (depth >= MAX_RECOVER_DEPTH) return null;
    // Serialize stale recovery recursively (matching relay/dirLock.js) so two
    // processes cannot race to unlink the same stale lock or .recover guard
    // and remove another live process's fresh entry.
    const guard = target + ".recover";
    const guardToken = token + "-r" + (depth + 1);
    const guardRaw = claimAt(guard, guardToken, depth + 1);
    if (guardRaw === null) return null;
    try {
      const current = isStale(target);
      if (!current.stale) return null;
      if (current.missing) return tryCreateAt(target, token);
      if (!sameIdentity(initial, current)) return null;
      try { fsImpl.unlinkSync(target); } catch (unlinkErr: any) {
        if (unlinkErr?.code !== "ENOENT") return null;
      }
      return tryCreateAt(target, token);
    } catch {
      return null;
    } finally {
      releaseIfOwned(guard, guardRaw);
    }
  };
  return claimAt(lockFile, id, 0) !== null;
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

  const begun = Math.round(Date.now() - process.uptime() * 1000);
  const intent = readWindowControl(attachFile, env, fsImpl);
  if (intent && intent.mode !== "open" && !(intent.mode === "closed" && begun > intent.at)) {
    return { spawned: false, reason: "paused" };
  }
  try {
    const owner = JSON.parse(fsImpl.readFileSync(attachFile + ".owner", "utf8"));
    if (owner && pidAlive(Number(owner.pid), owner.birth)) return { spawned: false, reason: "locked" };
  } catch {}
  const id = crypto.randomUUID();
  const lockFile = attachFile + AUTO_ATTACH_LOCK_SUFFIX;
  if (!tryAcquireAutoAttachLock(lockFile, now, id, fsImpl, alive)) {
    return { spawned: false, reason: "locked" };
  }

  const release = () => {
    try {
      if (JSON.parse(fsImpl.readFileSync(lockFile, "utf8")).id === id) fsImpl.unlinkSync(lockFile);
    } catch {}
  };
  try {
    // Re-check after acquiring lock in case another process just wrote remote-attach.json.
    if (attachWindowOpen(attachFile, env, now)) {
      release();
      return { spawned: false, reason: "already_open" };
    }
    const args = [profile.attachScript, "--env", profile.envFile, "--allow-remote", "--auto-background"];
    if (opts.cwd && typeof opts.cwd === "string" && opts.cwd.trim()) {
      args.push("--project", opts.cwd.trim());
    }
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) continue;
      if (["PI_REMOTE_PID_FILE", "PI_REMOTE_EXIT_FILE", "PI_REMOTE_SUPERVISED", "PI_REMOTE_WINDOW_VALUES", "PI_REMOTE_LAUNCH_VALUES",
        "PI_REMOTE_HIDDEN_SESSION", "PI_REMOTE_HIDDEN_LOG_FILE", "PI_REMOTE_CLOSE_ON_EXIT", "PI_REMOTE_LAUNCH_ID"].includes(k)) continue;
      childEnv[k] = String(v);
    }
    if (childEnv.PI_CODING_AGENT_DIR) childEnv.PI_CODING_AGENT_DIR = agentDirOf(env);
    if (childEnv.PI_CODING_AGENT_SESSION_DIR) {
      childEnv.PI_CODING_AGENT_SESSION_DIR = settingsAgentDir({ PI_CODING_AGENT_DIR: childEnv.PI_CODING_AGENT_SESSION_DIR });
    }
    childEnv.PI_REMOTE_AUTOSTART_ID = id;
    childEnv.PI_REMOTE_AUTOSTART_AT = String(begun);
    const nodeBin = resolveNodeExecutable(opts.execPath);
    const child = spawnImpl(nodeBin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv,
    });
    if (child && typeof child.once === "function") {
      child.once("error", () => { release(); log("Background attach could not be started. Check the Node executable."); });
      child.once("exit", release);
    }
    if (child && typeof child.unref === "function") child.unref();
    const pid = child && typeof child.pid === "number" ? child.pid : undefined;
    log("No active attach window detected; silently started background attach" + (pid ? ` (pid=${pid})` : ""));
    return { spawned: true, reason: "spawned", pid };
  } catch (e: any) {
    release();
    log("Failed to auto-start background attach:", e?.message || String(e));
    return { spawned: false, reason: "spawn_error" };
  }
}

/** Local-only user intent. The owning launcher acknowledges through its
 * watcher and performs graceful shutdown. Never signal an unverified PID. */
export function setWindowControl(env: any, mode: "paused" | "open", fsImpl: any = fs) {
  const file = attachStatePath(env);
  const deviceId = String(env.PI_REMOTE_DEVICE_ID || "").trim();
  if (!deviceId) return false;
  const control = readWindowControl(file, env, fsImpl);
  if (control?.mode === "invalid") return false;
  try {
    const state = JSON.parse(fsImpl.readFileSync(file, "utf8"));
    if (state.deviceId !== deviceId || (env.PI_REMOTE_RELAY && env.PI_REMOTE_RELAY !== state.relay)) return false;
    if (mode === "paused" && !state.windowId && pidAlive(Number(state.pid))) return false;
  } catch (error: any) { if (error?.code !== "ENOENT") return false; }
  const id = crypto.randomUUID();
  const tmp = file + "." + id + ".tmp";
  try {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(tmp, JSON.stringify({ v: 1, id, mode, deviceId, at: Date.now() }), { flag: "wx", mode: 0o600, flush: true });
    fsImpl.renameSync(tmp, file + ".control.json");
    return true;
  } catch { return false; }
  finally { try { fsImpl.unlinkSync(tmp); } catch {} }
}

export function stopAttachWindow(env: any = process.env, opts: { fsImpl?: any } = {}): { stopped: boolean; reason: string; pid?: number } {
  const paused = setWindowControl(env, "paused", opts.fsImpl || fs);
  return { stopped: paused, reason: paused ? "paused" : "not_verified" };
}
