import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { readProfileDocument } from "./config-io";
import { fileURLToPath } from "node:url";
import { RemoteError } from "./constants";

// Settings mutations are owned by the computer's profile endpoint.
const SETTINGS_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function settingsIsObject(v: any): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Resolve agentDir: PI_CODING_AGENT_DIR takes precedence, otherwise ~/.pi/agent. Never return absolute paths remotely. */
export function settingsAgentDir(env: any = process.env, home: string = os.homedir()): string {
  const raw = String((env && env.PI_CODING_AGENT_DIR) || "").trim();
  let dir: string;
  try {
    if (!raw) dir = path.join(home, ".pi", "agent");
    else if (raw === "~") dir = home;
    else if (/^~[\\/]/.test(raw)) dir = path.join(home, raw.slice(2));
    else if (/^file:\/\//i.test(raw)) dir = fileURLToPath(raw);
    else dir = path.resolve(raw);
  } catch {
    // Do not echo the path/URL from env back to the caller
    throw new RemoteError("internal", "Unable to resolve settings directory (check PI_CODING_AGENT_DIR)");
  }
  return dir;
}

/** Global settings file path (matches pi's getAgentDir()). Injectable home for tests; never reads project-local settings. */
export function settingsFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "settings.json");
}

export function safeReadJsonObjectFile(filePath: string, fileLabel: string = "settings.json", fsImpl: any = fs): { data: any; existed: boolean } {
  return readProfileDocument(filePath, fileLabel, fsImpl, RemoteError);
}

/** Read existing global settings (missing or empty -> {}). Rejects invalid JSON, non-objects, symlinks, and special files. */
export function settingsReadFile(filePath: string, fsImpl: any = fs): { settings: any; existed: boolean } {
  const res = safeReadJsonObjectFile(filePath, "settings.json", fsImpl);
  return { settings: res.data, existed: res.existed };
}

/**
 * Preferences for the next session in this process. A running model lives
 * in ctx.model. The picker and a new session must agree even if another
 * process replaced settings.json with an older modification timestamp.
 */
export function modelPreferences(bridge: any): {
  defaultModel?: { provider: string; id: string };
  defaultThinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
} {
  try {
    const global = settingsReadFile(settingsFilePath());
    let project: any;
    if (bridge.ctx?.isProjectTrusted?.() === true) {
      // Only Pi's trusted host cwd can supply overrides. A session header
      // is a data record, not permission to read a different workspace.
      const cwd = bridge.ctx.cwd;
      if (typeof cwd === "string" && path.isAbsolute(cwd)) {
        const dir = path.join(cwd, ".pi");
        const info = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (info?.isDirectory()) project = settingsReadFile(path.join(dir, "settings.json"));
      }
    }
    const base = global.existed || project?.existed ? global.settings : (bridge.pi?.getSettings?.() ?? {});
    const overrides = project?.settings ?? {};
    const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const field = (key: string) => text(Object.hasOwn(overrides, key) ? overrides[key] : base[key]);
    const provider = field("defaultProvider");
    const id = field("defaultModel");
    const defaultThinkingLevel = field("defaultThinkingLevel");
    const levels: Record<string, string> = {};
    for (const source of [base.modelThinkingLevels, overrides.modelThinkingLevels]) {
      if (!settingsIsObject(source)) continue;
      for (const [key, value] of Object.entries(source)) {
        if (key.trim() && text(value) && !SETTINGS_FORBIDDEN_KEYS.has(key.trim())) levels[key.trim()] = text(value);
      }
    }
    return {
      ...(provider && id ? { defaultModel: { provider, id } } : {}),
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
      ...(Object.keys(levels).length ? { modelThinkingLevels: levels } : {}),
    };
  } catch {
    // An unreadable profile is not evidence that a particular model is
    // configured. Keep this session's actual running model unchanged.
    return {};
  }
}
