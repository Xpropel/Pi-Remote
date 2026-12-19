import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { RemoteError } from "./constants";

/* ================= Settings write bridge (settings_set) =================
 *
 * pi 1.3's extension API exposes only read-only `pi.getSettings()`; the running SettingsManager caches settings in memory,
 * without a setter or event-ctx reload. Importing SettingsManager via jiti alias only creates a separate instance.
 * So this write bridge does two things:
 *   1. Merge **allowlisted fields** into `~/.pi/agent/settings.json` (or agentDir from PI_CODING_AGENT_DIR);
 *   2. Honestly return restartRequired — the running process does not hot-reload.
 * See DOC/76-settings-write-bridge.md for details.
 *
 * Rules: write global agentDir only (never project-local `.pi/settings.json`); never return paths, full settings, or secrets;
 * reject unknown fields with bad_args; refuse to overwrite invalid JSON or non-object containers.
 * Atomic write: same-dir .tmp -> fsync -> chmod 0600 -> rename. */
export const SETTINGS_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const SETTINGS_DEFAULT_PROJECT_TRUST = ["ask", "always", "never"];

const SETTINGS_DELIVERY_MODES = ["one-at-a-time", "all"];

const SETTINGS_TOP_LEVEL_FIELDS = new Set([
  "steeringMode", "followUpMode", "hideThinkingBlock", "defaultProjectTrust",
  "enableInstallTelemetry", "enableSkillCommands", "defaultThinkingLevel", "defaultModel", "defaultProvider",
  "enabledModels", "modelThinkingLevels", "defaultTools",
  "skills", "prompts", "extensions", "packages",
]);

const PI_REMOTE_LAUNCHERS = ["hidden", "tmux", "terminal", "console"];

const SETTINGS_NESTED_FIELDS: Record<string, Set<string>> = {
  compaction: new Set(["enabled", "reserveTokens", "keepRecentTokens"]),
  images: new Set(["blockImages", "autoResize"]),
  piRemote: new Set(["idleTimeoutMinutes", "launcher"]),
};

const SETTINGS_PATCH_MAX_FIELDS = 32;

const SETTINGS_FILE_MAX_BYTES = 1024 * 1024;

const SETTINGS_STRING_MAX = 200;

const SETTINGS_RESOURCE_STRING_MAX = 500;

const SETTINGS_NULLABLE_TOP_LEVEL_FIELDS = new Set([
  "enabledModels", "modelThinkingLevels", "defaultTools", "defaultThinkingLevel",
  "skills", "prompts", "extensions", "packages",
]);

const PACKAGE_FILTER_KEYS = ["extensions", "skills", "prompts", "themes"] as const;

const SETTINGS_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MCP_VALID_EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);

const MCP_VALID_TRANSPORTS = new Set(["stdio", "http", "sse"]);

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

export function modelsFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "models.json");
}

export function authFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "auth.json");
}

export function mcpFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "mcp.json");
}

/** On I/O failure return only the error code, never raw fs paths. */
function settingsIoFailure(action: string, e: any): never {
  const code = e && typeof e.code === "string" && /^[A-Z0-9_]+$/.test(e.code) ? e.code : "";
  throw new RemoteError("internal", action + (code ? " (" + code + ")" : ""));
}

function settingsBadArg(field: string, detail: string): never {
  throw new RemoteError("bad_args", "Setting " + field + " " + detail);
}

function validateStringList(field: string, value: any, limit: number, maxLen: number): string[] {
  if (!Array.isArray(value)) settingsBadArg(field, "must be a string array or null");
  if (value.length > limit) settingsBadArg(field, "too many entries (limit: " + limit + ")");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") settingsBadArg(field, "array items must be strings");
    const text = item.trim();
    if (!text) settingsBadArg(field, "array items cannot be empty");
    if (text.length > maxLen) settingsBadArg(field, "array item is too long (limit: " + maxLen + " chars)");
    if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "array items cannot contain control characters");
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/** Type/range validation for a single allowlisted field, matching pi's settings schema. */
function validateSettingValue(field: string, value: any): any {
  switch (field) {
    case "steeringMode":
    case "followUpMode":
      if (typeof value !== "string" || SETTINGS_DELIVERY_MODES.indexOf(value) < 0) {
        settingsBadArg(field, "must be one-at-a-time or all");
      }
      return value;
    case "compaction.enabled":
    case "hideThinkingBlock":
    case "enableInstallTelemetry":
    case "enableSkillCommands":
    case "images.blockImages":
    case "images.autoResize":
      if (typeof value !== "boolean") settingsBadArg(field, "must be a boolean");
      return value;
    case "compaction.reserveTokens":
    case "compaction.keepRecentTokens":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        settingsBadArg(field, "must be a non-negative safe integer");
      }
      return value;
    case "piRemote.idleTimeoutMinutes":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1440) {
        settingsBadArg(field, "must be a safe integer between 0 and 1440");
      }
      return value;
    case "piRemote.launcher":
      if (typeof value !== "string" || PI_REMOTE_LAUNCHERS.indexOf(value) < 0) {
        settingsBadArg(field, "must be one of: " + PI_REMOTE_LAUNCHERS.join(", "));
      }
      return value;
    case "defaultProjectTrust":
      if (typeof value !== "string" || SETTINGS_DEFAULT_PROJECT_TRUST.indexOf(value) < 0) {
        settingsBadArg(field, "must be ask, always, or never");
      }
      return value;
    case "defaultThinkingLevel":
      if (value === null) return null;
      if (typeof value !== "string" || SETTINGS_THINKING_LEVELS.indexOf(value) < 0) {
        settingsBadArg(field, "is not a valid pi level (" + SETTINGS_THINKING_LEVELS.join("/") + ")");
      }
      return value;
    case "defaultModel":
    case "defaultProvider": {
      if (typeof value !== "string") settingsBadArg(field, "must be a string");
      const text = value.trim();
      if (!text) settingsBadArg(field, "cannot be empty");
      if (text.length > SETTINGS_STRING_MAX) settingsBadArg(field, "is too long (limit: " + SETTINGS_STRING_MAX + " chars)");
      if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "cannot contain control characters");
      return text;
    }
    case "enabledModels":
    case "defaultTools": {
      if (value === null) return null;
      return validateStringList(field, value, field === "enabledModels" ? 200 : 100, SETTINGS_STRING_MAX);
    }
    case "skills":
    case "prompts":
    case "extensions": {
      if (value === null) return null;
      return validateStringList(field, value, 200, SETTINGS_RESOURCE_STRING_MAX);
    }
    case "packages": {
      if (value === null) return null;
      if (!Array.isArray(value)) settingsBadArg(field, "must be an array or null");
      if (value.length > 200) settingsBadArg(field, "too many entries (limit: 200)");
      const seenSources = new Set<string>();
      const out: any[] = [];
      for (const item of value) {
        if (typeof item === "string") {
          const text = item.trim();
          if (!text) settingsBadArg(field, "package source cannot be empty");
          if (text.length > SETTINGS_RESOURCE_STRING_MAX) settingsBadArg(field, "package source is too long (limit: " + SETTINGS_RESOURCE_STRING_MAX + " chars)");
          if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "package source cannot contain control characters");
          if (!seenSources.has(text)) {
            seenSources.add(text);
            out.push(text);
          }
          continue;
        }
        if (!settingsIsObject(item)) settingsBadArg(field, "array items must be strings or objects");
        for (const k of Object.keys(item)) {
          if (SETTINGS_FORBIDDEN_KEYS.has(k)) settingsBadArg(field, "contains a forbidden key");
        }
        if (typeof item.source !== "string") settingsBadArg(field, "object items must include a string source");
        const src = item.source.trim();
        if (!src) settingsBadArg(field, "package source cannot be empty");
        if (src.length > SETTINGS_RESOURCE_STRING_MAX) settingsBadArg(field, "package source is too long (limit: " + SETTINGS_RESOURCE_STRING_MAX + " chars)");
        if (/[\u0000-\u001f\u007f]/.test(src)) settingsBadArg(field, "package source cannot contain control characters");
        const normalizedObj: Record<string, any> = { source: src };
        for (const fk of PACKAGE_FILTER_KEYS) {
          if (item[fk] !== undefined) {
            normalizedObj[fk] = validateStringList(`packages.${fk}`, item[fk], 200, SETTINGS_RESOURCE_STRING_MAX);
          }
        }
        if (!seenSources.has(src)) {
          seenSources.add(src);
          out.push(normalizedObj);
        }
      }
      return out;
    }
    case "modelThinkingLevels": {
      if (value === null) return null;
      if (!settingsIsObject(value)) settingsBadArg(field, "must be an object or null");
      const keys = Object.keys(value);
      if (keys.length > 200) settingsBadArg(field, "too many entries (limit: 200)");
      const out: Record<string, string> = {};
      for (const rawKey of keys) {
        if (SETTINGS_FORBIDDEN_KEYS.has(rawKey)) settingsBadArg(field, "contains a forbidden key");
        const k = String(rawKey).trim();
        if (!k || k.length > SETTINGS_STRING_MAX || /[\u0000-\u001f\u007f]/.test(k)) {
          settingsBadArg(field, "invalid model key");
        }
        const lvl = value[rawKey];
        if (lvl === null || lvl === undefined) continue;
        if (typeof lvl !== "string" || SETTINGS_THINKING_LEVELS.indexOf(lvl) < 0) {
          settingsBadArg(field, "invalid thinking level (" + SETTINGS_THINKING_LEVELS.join("/") + ")");
        }
        out[k] = lvl;
      }
      return out;
    }
    default:
      return settingsBadArg(field, "is not in the write bridge allowlist");
  }
}

/** Validate patch and flatten to dotted keys. Accepts nested (compaction/images) and dotted forms;
 *  rejects unknown/duplicate keys, empty patches, and unpaired defaultModel/defaultProvider with bad_args. */
export function validateSettingsPatch(patch: any): Record<string, any> {
  if (!settingsIsObject(patch)) throw new RemoteError("bad_args", "settings_set requires a settings object");
  const keys = Object.keys(patch);
  if (!keys.length) throw new RemoteError("bad_args", "settings_set requires at least one setting");
  if (keys.length > SETTINGS_PATCH_MAX_FIELDS) {
    throw new RemoteError("bad_args", "settings_set accepts up to " + SETTINGS_PATCH_MAX_FIELDS + " settings at a time");
  }
  const out: Record<string, any> = Object.create(null);
  const add = (field: string, value: any) => {
    if (Object.prototype.hasOwnProperty.call(out, field)) settingsBadArg(field, "is duplicated");
    out[field] = validateSettingValue(field, value);
  };
  for (const key of keys) {
    if (SETTINGS_FORBIDDEN_KEYS.has(key)) settingsBadArg(key, "is not an allowed setting name");
    if (Object.prototype.hasOwnProperty.call(SETTINGS_NESTED_FIELDS, key)) {
      const nested = patch[key];
      if (!settingsIsObject(nested)) settingsBadArg(key, "must be an object");
      const subKeys = Object.keys(nested);
      if (!subKeys.length) settingsBadArg(key, "cannot be an empty object");
      for (const sub of subKeys) {
        if (SETTINGS_FORBIDDEN_KEYS.has(sub) || !SETTINGS_NESTED_FIELDS[key].has(sub)) {
          settingsBadArg(key + "." + sub, "is not in the write bridge allowlist");
        }
        add(key + "." + sub, nested[sub]);
      }
      continue;
    }
    if (key.indexOf(".") >= 0) {
      const parts = key.split(".");
      if (parts.length !== 2 || !Object.prototype.hasOwnProperty.call(SETTINGS_NESTED_FIELDS, parts[0]) ||
          !SETTINGS_NESTED_FIELDS[parts[0]].has(parts[1])) {
        settingsBadArg(key, "is not in the write bridge allowlist");
      }
      add(key, patch[key]);
      continue;
    }
    if (!SETTINGS_TOP_LEVEL_FIELDS.has(key)) settingsBadArg(key, "is not in the write bridge allowlist");
    add(key, patch[key]);
  }
  const hasModel = Object.prototype.hasOwnProperty.call(out, "defaultModel");
  const hasProvider = Object.prototype.hasOwnProperty.call(out, "defaultProvider");
  if (hasModel !== hasProvider) {
    throw new RemoteError("bad_args", "defaultModel and defaultProvider must be provided together (changing only one leaves a mismatched default model)");
  }
  return out;
}

/** Extract patch from command args: prefer args.settings, accept args.patch or flat args; reject passing both wrappers. */
export function settingsPatchFromArgs(args: any): any {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "settings_set requires a settings object");
  const hasSettings = Object.prototype.hasOwnProperty.call(args, "settings");
  const hasPatch = Object.prototype.hasOwnProperty.call(args, "patch");
  if (hasSettings && hasPatch) throw new RemoteError("bad_args", "settings_set cannot include both settings and patch");
  if (hasSettings) {
    if (!settingsIsObject(args.settings)) throw new RemoteError("bad_args", "settings_set settings must be an object");
    return args.settings;
  }
  if (hasPatch) {
    if (!settingsIsObject(args.patch)) throw new RemoteError("bad_args", "settings_set patch must be an object");
    return args.patch;
  }
  return args;
}

export function safeReadJsonObjectFile(filePath: string, fileLabel: string = "settings.json", fsImpl: any = fs): { data: any; existed: boolean } {
  let st: any;
  try {
    st = fsImpl.lstatSync(filePath);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return { data: {}, existed: false };
    settingsIoFailure("Failed to read " + (fileLabel === "settings.json" ? "settings file" : fileLabel), e);
  }
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) {
    throw new RemoteError("internal", fileLabel + " is a symlink; write bridge skipped writing to avoid replacing the link (convert to a regular file or edit manually)");
  }
  if (!st.isFile()) throw new RemoteError("internal", fileLabel + " is not a regular file; write bridge skipped writing");
  if (Number(st.size) > SETTINGS_FILE_MAX_BYTES) {
    throw new RemoteError("internal", fileLabel + " is too large (" + st.size + " bytes); write bridge skipped writing");
  }
  let text: string;
  try {
    text = fsImpl.readFileSync(filePath, "utf8");
  } catch (e: any) {
    settingsIoFailure("Failed to read " + (fileLabel === "settings.json" ? "settings file" : fileLabel), e);
  }
  const body = String(text || "").replace(/^\uFEFF/, "");
  if (!body.trim()) return { data: {}, existed: true };
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new RemoteError("internal", "Existing " + fileLabel + " is not valid JSON; skipped writing to avoid corrupting the original file");
  }
  if (!settingsIsObject(parsed)) {
    throw new RemoteError("internal", "Top-level value of existing " + fileLabel + " is not an object; skipped writing to avoid corrupting the original file");
  }
  return { data: parsed, existed: true };
}

/** Read existing global settings (missing or empty -> {}). Rejects invalid JSON, non-objects, symlinks, and special files. */
export function settingsReadFile(filePath: string, fsImpl: any = fs): { settings: any; existed: boolean } {
  const res = safeReadJsonObjectFile(filePath, "settings.json", fsImpl);
  return { settings: res.data, existed: res.existed };
}

/** Merge flattened patch into existing settings, preserving unrelated keys and unknown nested keys (e.g. modelOverrides). */
export function settingsApplyPatch(base: any, patch: Record<string, any>): any {
  const next: any = { ...(settingsIsObject(base) ? base : {}) };
  for (const field of Object.keys(patch)) {
    const value = patch[field];
    const dot = field.indexOf(".");
    if (dot < 0) {
      if (value === null && SETTINGS_NULLABLE_TOP_LEVEL_FIELDS.has(field)) {
        delete next[field];
      } else {
        next[field] = value;
      }
      continue;
    }
    const parent = field.slice(0, dot);
    const child = field.slice(dot + 1);
    const current = next[parent];
    if (current === undefined) next[parent] = { [child]: value };
    else if (settingsIsObject(current)) next[parent] = { ...current, [child]: value };
    else throw new RemoteError("internal", "Existing settings.json field " + parent + " is not an object; skipped writing to avoid corrupting the original file");
  }
  return next;
}

/** Atomic write: same-dir random .tmp (wx, 0600) -> write -> fsync -> close -> chmod 0600 -> rename.
 *  Cleans up tmp on failure leaving the original intact. Best-effort directory fsync (ignored on Windows). */
export function settingsAtomicWrite(filePath: string, settings: any, fsImpl: any = fs): { bytes: number } {
  const dir = path.dirname(filePath);
  const json = JSON.stringify(settings, null, 2) + "\n";
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e: any) {
    settingsIoFailure("Failed to create settings directory", e);
  }
  const tmp = path.join(dir, "." + path.basename(filePath) + ".tmp-" + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
  let fd: any = null;
  try {
    fd = fsImpl.openSync(tmp, "wx", 0o600);
    fsImpl.writeFileSync(fd, json, "utf8");
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    // umask may relax openSync's 0600; explicit chmod guarantees final mode 0600.
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, filePath);
  } catch (e: any) {
    if (fd !== null) {
      try { fsImpl.closeSync(fd); } catch {}
    }
    try { fsImpl.unlinkSync(tmp); } catch {}
    if (e instanceof RemoteError) throw e;
    settingsIoFailure("Failed to write settings; original file was not modified", e);
  }
  try {
    const dfd = fsImpl.openSync(dir, "r");
    try { fsImpl.fsyncSync(dfd); } finally { fsImpl.closeSync(dfd); }
  } catch {}
  return { bytes: Buffer.byteLength(json, "utf8") };
}

/** Read -> validate -> merge -> atomic write. Returns flattened applied map without paths or full settings. */
export function settingsWritePatch(filePath: string, rawPatch: any, options: { fs?: any } = {}): { applied: Record<string, any>; existed: boolean; bytes: number } {
  const fsImpl = options.fs || fs;
  const patch = validateSettingsPatch(rawPatch);
  const current = settingsReadFile(filePath, fsImpl);
  const next = settingsApplyPatch(current.settings, patch);
  const info = settingsAtomicWrite(filePath, next, fsImpl);
  const applied: Record<string, any> = {};
  for (const key of Object.keys(patch)) applied[key] = patch[key];
  return { applied, existed: current.existed, bytes: info.bytes };
}

/* ================= Model/Provider and MCP config read/write (models.json / auth.json / mcp.json) ================= */
function safeConfigId(raw: any, label: string, maxLen: number = 120): string {
  if (typeof raw !== "string") throw new RemoteError("bad_args", label + " must be a string");
  const text = raw.trim();
  if (!text) throw new RemoteError("bad_args", label + " cannot be empty");
  if (text.length > maxLen) throw new RemoteError("bad_args", label + " is too long (limit: " + maxLen + " chars)");
  if (/[\u0000-\u001f\u007f]/.test(text) || SETTINGS_FORBIDDEN_KEYS.has(text)) {
    throw new RemoteError("bad_args", label + " contains invalid characters");
  }
  return text;
}

function safeHttpUrl(raw: any, label: string): string {
  if (typeof raw !== "string") throw new RemoteError("bad_args", label + " must be a string");
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new RemoteError("bad_args", label + " has an invalid format");
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new RemoteError("bad_args", label + " is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RemoteError("bad_args", label + " only supports http/https");
  }
  return text;
}

function redactSafeUrl(raw: any): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u.origin + (u.pathname && u.pathname !== "/" ? u.pathname : "");
  } catch {
    return undefined;
  }
}

function maskApiKeyInfo(raw: any, sourceIfSet: "models.json" | "auth.json"): { hasApiKey: boolean; apiKeyHint?: string; apiKeySource: "models.json" | "auth.json" | "env" | "none" } {
  if (typeof raw !== "string" || !raw.trim()) return { hasApiKey: false, apiKeySource: "none" };
  const text = raw.trim();
  if (text.startsWith("$") && text.length <= 80 && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    return { hasApiKey: true, apiKeyHint: text, apiKeySource: "env" };
  }
  if (text.startsWith("!")) {
    return { hasApiKey: true, apiKeyHint: "Resolved via command", apiKeySource: sourceIfSet };
  }
  const tail = text.length >= 8 ? text.slice(-4) : "";
  return {
    hasApiKey: true,
    apiKeyHint: tail ? "Configured (****" + tail + ")" : "Configured",
    apiKeySource: sourceIfSet,
  };
}

function redactModelConfigEntry(m: any): any {
  const out: any = { id: String(m.id || "") };
  if (typeof m.name === "string" && m.name) out.name = m.name;
  if (typeof m.api === "string" && m.api) out.api = m.api;
  if (typeof m.baseUrl === "string" && m.baseUrl) out.baseUrl = m.baseUrl;
  if (typeof m.reasoning === "boolean") out.reasoning = m.reasoning;
  if (Array.isArray(m.input)) out.input = m.input.filter((x: any) => typeof x === "string");
  if (typeof m.contextWindow === "number") out.contextWindow = m.contextWindow;
  if (typeof m.maxTokens === "number") out.maxTokens = m.maxTokens;
  if (settingsIsObject(m.headers)) out.headerKeys = Object.keys(m.headers);
  return out;
}

/** Safely read redacted projections of models.json and auth.json; never returns plaintext keys or header values. */
export function modelsReadConfig(env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { providers: any[] } {
  const modelsData = safeReadJsonObjectFile(modelsFilePath(env, home), "models.json", fsImpl).data;
  const authData = safeReadJsonObjectFile(authFilePath(env, home), "auth.json", fsImpl).data;
  const rawProviders = settingsIsObject(modelsData.providers) ? modelsData.providers : {};
  const ids = new Set<string>([...Object.keys(rawProviders), ...Object.keys(authData)]);
  const providers: any[] = [];
  for (const id of [...ids].sort()) {
    if (SETTINGS_FORBIDDEN_KEYS.has(id)) continue;
    const cfg = settingsIsObject(rawProviders[id]) ? rawProviders[id] : {};
    const authEntry = settingsIsObject(authData[id]) ? authData[id] : null;
    const keyInfo = typeof cfg.apiKey === "string" && cfg.apiKey.trim()
      ? maskApiKeyInfo(cfg.apiKey, "models.json")
      : authEntry && authEntry.type === "api_key" && typeof authEntry.key === "string"
        ? maskApiKeyInfo(authEntry.key, "auth.json")
        : authEntry && authEntry.type === "oauth"
          ? { hasApiKey: true, apiKeyHint: "OAuth", apiKeySource: "auth.json" as const }
          : { hasApiKey: false, apiKeySource: "none" as const };
    const row: any = {
      id,
      inModelsJson: Object.prototype.hasOwnProperty.call(rawProviders, id),
      inAuthJson: !!authEntry,
      hasApiKey: keyInfo.hasApiKey,
      apiKeySource: keyInfo.apiKeySource,
      ...(keyInfo.apiKeyHint ? { apiKeyHint: keyInfo.apiKeyHint } : {}),
      models: Array.isArray(cfg.models) ? cfg.models.filter((m: any) => settingsIsObject(m) && typeof m.id === "string").map(redactModelConfigEntry) : [],
    };
    if (typeof cfg.name === "string" && cfg.name) row.name = cfg.name;
    if (typeof cfg.baseUrl === "string" && cfg.baseUrl) row.baseUrl = cfg.baseUrl;
    if (typeof cfg.api === "string" && cfg.api) row.api = cfg.api;
    if (typeof cfg.authHeader === "boolean") row.authHeader = cfg.authHeader;
    if (settingsIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    providers.push(row);
  }
  return { providers };
}

export function upsertModelProviderConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; id: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_model_provider requires an object argument");
  const id = safeConfigId(args.id, "Provider ID", 120);
  const modelsPath = modelsFilePath(env, home);
  const authPath = authFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const authRead = safeReadJsonObjectFile(authPath, "auth.json", fsImpl);
  const modelsData: any = { ...modelsRead.data };
  const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existing = settingsIsObject(providers[id]) ? { ...providers[id] } : null;

  const hasName = Object.prototype.hasOwnProperty.call(args, "name");
  const hasBaseUrl = Object.prototype.hasOwnProperty.call(args, "baseUrl");
  const hasApi = Object.prototype.hasOwnProperty.call(args, "api");
  const hasAuthHeader = Object.prototype.hasOwnProperty.call(args, "authHeader");
  const clearApiKey = args.clearApiKey === true;
  const rawApiKey = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  if (rawApiKey && (rawApiKey.length > 2000 || /[\u0000-\u001f\u007f]/.test(rawApiKey))) {
    throw new RemoteError("bad_args", "Invalid API Key format");
  }

  const nextBaseUrl = hasBaseUrl ? (typeof args.baseUrl === "string" && args.baseUrl.trim() ? safeHttpUrl(args.baseUrl, "baseUrl") : "") : undefined;
  const nextApi = hasApi ? (typeof args.api === "string" && args.api.trim() ? safeConfigId(args.api, "API protocol", 80) : "") : undefined;
  const nextName = hasName ? (typeof args.name === "string" && args.name.trim() ? safeConfigId(args.name, "Provider name", 120) : "") : undefined;

  const writeToModelsJson = !!(existing || nextBaseUrl || nextApi || nextName || hasAuthHeader || args.storage === "models");

  if (writeToModelsJson) {
    const entry: any = existing ? { ...existing } : {};
    if (hasName) {
      if (nextName) entry.name = nextName;
      else delete entry.name;
    }
    if (hasBaseUrl) {
      if (nextBaseUrl) entry.baseUrl = nextBaseUrl;
      else delete entry.baseUrl;
    }
    if (hasApi) {
      if (nextApi) entry.api = nextApi;
      else delete entry.api;
    }
    if (hasAuthHeader) {
      if (typeof args.authHeader === "boolean") entry.authHeader = args.authHeader;
      else delete entry.authHeader;
    }
    if (clearApiKey) delete entry.apiKey;
    else if (rawApiKey) entry.apiKey = rawApiKey;
    providers[id] = entry;
    modelsData.providers = providers;
    settingsAtomicWrite(modelsPath, modelsData, fsImpl);

    if (clearApiKey && settingsIsObject(authRead.data[id])) {
      const nextAuth = { ...authRead.data };
      delete nextAuth[id];
      settingsAtomicWrite(authPath, nextAuth, fsImpl);
    }
  } else {
    const nextAuth: any = { ...authRead.data };
    if (clearApiKey) {
      delete nextAuth[id];
      settingsAtomicWrite(authPath, nextAuth, fsImpl);
    } else if (rawApiKey) {
      nextAuth[id] = { type: "api_key", key: rawApiKey };
      settingsAtomicWrite(authPath, nextAuth, fsImpl);
    } else {
      throw new RemoteError("bad_args", "Please provide a Base URL or API Key");
    }
  }
  return { ok: true, id };
}

export function deleteModelProviderConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; id: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_model_provider requires an object argument");
  const id = safeConfigId(args.id, "Provider ID", 120);
  const modelsPath = modelsFilePath(env, home);
  const authPath = authFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const authRead = safeReadJsonObjectFile(authPath, "auth.json", fsImpl);
  let deleted = false;
  if (settingsIsObject(modelsRead.data.providers) && Object.prototype.hasOwnProperty.call(modelsRead.data.providers, id)) {
    const nextProviders = { ...modelsRead.data.providers };
    delete nextProviders[id];
    settingsAtomicWrite(modelsPath, { ...modelsRead.data, providers: nextProviders }, fsImpl);
    deleted = true;
  }
  if (Object.prototype.hasOwnProperty.call(authRead.data, id)) {
    const nextAuth = { ...authRead.data };
    delete nextAuth[id];
    settingsAtomicWrite(authPath, nextAuth, fsImpl);
    deleted = true;
  }
  return { ok: true, id, deleted };
}

function validateModelDefinitionInput(raw: any): any {
  if (!settingsIsObject(raw)) throw new RemoteError("bad_args", "model must be an object");
  const id = safeConfigId(raw.id, "Model ID", 160);
  const out: any = { id };
  if (typeof raw.name === "string" && raw.name.trim()) out.name = safeConfigId(raw.name, "Model name", 160);
  if (typeof raw.api === "string" && raw.api.trim()) out.api = safeConfigId(raw.api, "Model API", 80);
  if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) out.baseUrl = safeHttpUrl(raw.baseUrl, "Model baseUrl");
  if (typeof raw.reasoning === "boolean") out.reasoning = raw.reasoning;
  if (raw.contextWindow !== undefined && raw.contextWindow !== null) {
    const cw = Number(raw.contextWindow);
    if (!Number.isSafeInteger(cw) || cw <= 0 || cw > 10_000_000) throw new RemoteError("bad_args", "contextWindow must be a positive integer");
    out.contextWindow = cw;
  }
  if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
    const mt = Number(raw.maxTokens);
    if (!Number.isSafeInteger(mt) || mt <= 0 || mt > 2_000_000) throw new RemoteError("bad_args", "maxTokens must be a positive integer");
    out.maxTokens = mt;
  }
  if (Array.isArray(raw.input)) {
    const modalities = raw.input.filter((x: any) => x === "text" || x === "image");
    if (modalities.length) out.input = [...new Set(modalities)];
  }
  return out;
}

export function upsertProviderModelConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; modelId: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_provider_model requires an object argument");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const model = validateModelDefinitionInput(args.model);
  const originalId = typeof args.originalId === "string" && args.originalId.trim() ? safeConfigId(args.originalId, "Original model ID", 160) : model.id;

  const modelsPath = modelsFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const modelsData: any = { ...modelsRead.data };
  const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existingProvider = settingsIsObject(providers[provider]) ? { ...providers[provider] } : {};
  const list: any[] = Array.isArray(existingProvider.models) ? existingProvider.models.map((m: any) => ({ ...m })) : [];

  const idx = list.findIndex((m: any) => m && m.id === originalId);
  if (idx >= 0) {
    const rawM = settingsIsObject(args.model) ? args.model : {};
    const merged: any = { ...list[idx], ...model };
    if (Object.prototype.hasOwnProperty.call(rawM, "name") && !model.name) delete merged.name;
    if (Object.prototype.hasOwnProperty.call(rawM, "api") && !model.api) delete merged.api;
    if (Object.prototype.hasOwnProperty.call(rawM, "baseUrl") && !model.baseUrl) delete merged.baseUrl;
    if (Object.prototype.hasOwnProperty.call(rawM, "input") && !model.input) delete merged.input;
    if (Object.prototype.hasOwnProperty.call(rawM, "contextWindow") && (rawM.contextWindow === null || rawM.contextWindow === "")) {
      delete merged.contextWindow;
    }
    if (Object.prototype.hasOwnProperty.call(rawM, "maxTokens") && (rawM.maxTokens === null || rawM.maxTokens === "")) {
      delete merged.maxTokens;
    }
    list[idx] = merged;
  } else {
    list.push(model);
  }
  existingProvider.models = list;
  providers[provider] = existingProvider;
  modelsData.providers = providers;
  settingsAtomicWrite(modelsPath, modelsData, fsImpl);
  return { ok: true, provider, modelId: model.id };
}

export function upsertProviderModelsConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; added: number; existing: number; total: number } {
  if (!settingsIsObject(args) || !Array.isArray(args.models) || args.models.length === 0) {
    throw new RemoteError("bad_args", "upsert_provider_models requires provider and a non-empty models array");
  }
  if (args.models.length > 200) throw new RemoteError("bad_args", "You can batch-import up to 200 models at a time");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const incoming: any[] = [];
  const seenIds = new Set<string>();
  for (const rawM of args.models) {
    const validated = validateModelDefinitionInput(rawM);
    if (seenIds.has(validated.id)) continue;
    seenIds.add(validated.id);
    incoming.push(validated);
  }
  const modelsPath = modelsFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const modelsData: any = { ...modelsRead.data };
  const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existingProvider = settingsIsObject(providers[provider]) ? { ...providers[provider] } : {};
  const list: any[] = Array.isArray(existingProvider.models) ? existingProvider.models.map((m: any) => ({ ...m })) : [];
  const indexById = new Map<string, number>();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] && typeof list[i].id === "string") indexById.set(list[i].id, i);
  }
  let added = 0;
  let existing = 0;
  for (const model of incoming) {
    const idx = indexById.get(model.id);
    if (idx !== undefined) {
      existing += 1;
      const cur: any = { ...list[idx] };
      if (!cur.name && model.name) cur.name = model.name;
      if (cur.contextWindow === undefined && model.contextWindow !== undefined) cur.contextWindow = model.contextWindow;
      if (cur.maxTokens === undefined && model.maxTokens !== undefined) cur.maxTokens = model.maxTokens;
      if (cur.reasoning === undefined && model.reasoning !== undefined) cur.reasoning = model.reasoning;
      if (!cur.input && model.input) cur.input = model.input;
      list[idx] = cur;
    } else {
      indexById.set(model.id, list.length);
      list.push(model);
      added += 1;
    }
  }
  existingProvider.models = list;
  providers[provider] = existingProvider;
  modelsData.providers = providers;
  settingsAtomicWrite(modelsPath, modelsData, fsImpl);
  return { ok: true, provider, added, existing, total: list.length };
}

export const BUILTIN_PROVIDER_DEFAULTS: Record<string, { baseUrl: string; api: string; envVars: string[] }> = {
  openai: { baseUrl: "https://api.openai.com/v1", api: "openai-completions", envVars: ["OPENAI_API_KEY"] },
  anthropic: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages", envVars: ["ANTHROPIC_API_KEY"] },
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google-generative-ai", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", api: "openai-completions", envVars: ["DEEPSEEK_API_KEY"] },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions", envVars: ["OPENROUTER_API_KEY"] },
  groq: { baseUrl: "https://api.groq.com/openai/v1", api: "openai-completions", envVars: ["GROQ_API_KEY"] },
  xai: { baseUrl: "https://api.x.ai/v1", api: "openai-completions", envVars: ["XAI_API_KEY"] },
  mistral: { baseUrl: "https://api.mistral.ai/v1", api: "openai-completions", envVars: ["MISTRAL_API_KEY"] },
  together: { baseUrl: "https://api.together.xyz/v1", api: "openai-completions", envVars: ["TOGETHER_API_KEY"] },
  fireworks: { baseUrl: "https://api.fireworks.ai/inference/v1", api: "openai-completions", envVars: ["FIREWORKS_API_KEY"] },
  siliconflow: { baseUrl: "https://api.siliconflow.cn/v1", api: "openai-completions", envVars: ["SILICONFLOW_API_KEY"] },
  moonshot: { baseUrl: "https://api.moonshot.cn/v1", api: "openai-completions", envVars: ["MOONSHOT_API_KEY"] },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", envVars: [] },
};

const EXT_FETCH_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const EXT_FETCH_MODELS_MAX_ITEMS = 500;
const EXT_FETCH_MODELS_TIMEOUT_MS = 12000;

function resolveHostSecretValue(raw: any, env: any): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text || text.startsWith("!")) return "";
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    const val = env && env[text.slice(1)];
    return typeof val === "string" ? val.trim() : "";
  }
  return text;
}

function positiveSafeInt(value: any, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) return undefined;
  return value;
}

function parseFetchedProviderModels(payload: any, protocol: string): { models: any[]; totalFound: number; truncated: boolean } | null {
  let rawItems: any[] = [];
  if (Array.isArray(payload)) rawItems = payload;
  else if (settingsIsObject(payload)) {
    if (Array.isArray(payload.data)) rawItems = payload.data;
    else if (Array.isArray(payload.models)) rawItems = payload.models;
    else return null;
  } else {
    return null;
  }
  const seen = new Set<string>();
  const out: any[] = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      const id = item.trim().replace(/^models\//, "");
      if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/.test(id) || SETTINGS_FORBIDDEN_KEYS.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      continue;
    }
    if (!settingsIsObject(item)) continue;
    let rawId = typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.model === "string" && item.model.trim()
          ? item.model.trim()
          : "";
    if (!rawId) continue;
    if (protocol === "google-generative-ai" || rawId.startsWith("models/")) {
      rawId = rawId.replace(/^models\//, "");
    }
    if (!rawId || rawId.length > 160 || /[\u0000-\u001f\u007f]/.test(rawId) || SETTINGS_FORBIDDEN_KEYS.has(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const entry: any = { id: rawId };
    const displayRaw = typeof item.display_name === "string" ? item.display_name
      : typeof item.displayName === "string" ? item.displayName
        : typeof item.name === "string" && item.name.trim() !== rawId && !item.name.startsWith("models/") ? item.name : "";
    const display = displayRaw.trim();
    if (display && display !== rawId && display.length <= 160 && !/[\u0000-\u001f\u007f]/.test(display)) {
      entry.name = display;
    }
    const cw = positiveSafeInt(
      item.context_window ?? item.context_length ?? item.contextWindow ?? item.inputTokenLimit ?? (settingsIsObject(item.top_provider) ? item.top_provider.context_length : undefined),
      10_000_000,
    );
    if (cw !== undefined) entry.contextWindow = cw;
    const mt = positiveSafeInt(
      item.max_output_tokens ?? item.max_tokens ?? item.maxTokens ?? item.outputTokenLimit ?? (settingsIsObject(item.top_provider) ? item.top_provider.max_completion_tokens : undefined),
      2_000_000,
    );
    if (mt !== undefined) entry.maxTokens = mt;
    if (typeof item.reasoning === "boolean") entry.reasoning = item.reasoning;
    else if (typeof item.thinking === "boolean") entry.reasoning = item.thinking;
    else if (settingsIsObject(item.capabilities) && typeof item.capabilities.reasoning === "boolean") entry.reasoning = item.capabilities.reasoning;
    const rawMods = Array.isArray(item.input) ? item.input
      : settingsIsObject(item.architecture) && Array.isArray(item.architecture.input_modalities) ? item.architecture.input_modalities
        : settingsIsObject(item.capabilities) && item.capabilities.vision === true ? ["text", "image"] : null;
    if (rawMods) {
      const mods = [...new Set(rawMods.filter((x: any) => x === "text" || x === "image"))];
      if (mods.length) entry.input = mods;
    }
    out.push(entry);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  const totalFound = out.length;
  const truncated = totalFound > EXT_FETCH_MODELS_MAX_ITEMS;
  return { models: truncated ? out.slice(0, EXT_FETCH_MODELS_MAX_ITEMS) : out, totalFound, truncated };
}

async function readResponseTextCapped(res: any, maxBytes: number): Promise<string> {
  if (res && res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new RemoteError("internal", "Upstream model list response is too large (exceeds 4 MB)");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RemoteError("internal", "Upstream model list response is too large (exceeds 4 MB)");
  }
  return text;
}

export async function fetchProviderModelsConfig(
  args: any,
  env: any = process.env,
  home: string = os.homedir(),
  fsImpl: any = fs,
  opts: { fetch?: any; timeoutMs?: number } = {},
): Promise<{ ok: true; provider: string; endpoint: string; protocol: string; models: any[]; totalFound: number; truncated: boolean; existingIds: string[] }> {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "fetch_provider_models requires an object argument");
  const provider = safeConfigId(args.provider ?? args.id, "Provider ID", 120);
  const fetchImpl = opts.fetch || (globalThis as any).fetch;
  if (typeof fetchImpl !== "function") {
    throw new RemoteError("internal", "The current Node runtime does not support fetch");
  }
  const modelsData = safeReadJsonObjectFile(modelsFilePath(env, home), "models.json", fsImpl).data;
  const authData = safeReadJsonObjectFile(authFilePath(env, home), "auth.json", fsImpl).data;
  const providersMap = settingsIsObject(modelsData.providers) ? modelsData.providers : {};
  const cfg = settingsIsObject(providersMap[provider]) ? providersMap[provider] : {};
  const authEntry = settingsIsObject(authData[provider]) ? authData[provider] : null;
  const builtin = BUILTIN_PROVIDER_DEFAULTS[provider.toLowerCase()] || null;

  const baseUrlRaw = typeof args.baseUrl === "string" && args.baseUrl.trim()
    ? args.baseUrl.trim()
    : typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : builtin ? builtin.baseUrl : "";
  if (!baseUrlRaw) {
    throw new RemoteError("bad_args", "This provider has no Base URL configured. Configure the Base URL before fetching models.");
  }
  const baseUrl = safeHttpUrl(baseUrlRaw, "baseUrl").replace(/\/+$/, "");

  const apiRaw = typeof args.api === "string" && args.api.trim()
    ? args.api.trim()
    : typeof cfg.api === "string" && cfg.api.trim()
      ? cfg.api.trim()
      : builtin ? builtin.api : "";
  const protocol = apiRaw === "google-generative-ai" || (!apiRaw && /generativelanguage\.googleapis\.com/i.test(baseUrl))
    ? "google-generative-ai"
    : apiRaw === "anthropic-messages"
      ? "anthropic-messages"
      : "openai-compatible";

  let apiKey = "";
  if (typeof args.apiKey === "string" && args.apiKey.trim()) {
    apiKey = resolveHostSecretValue(args.apiKey, env);
  }
  if (!apiKey && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) {
    apiKey = resolveHostSecretValue(cfg.apiKey, env);
  }
  if (!apiKey && authEntry) {
    if (authEntry.type === "api_key" && typeof authEntry.key === "string") apiKey = resolveHostSecretValue(authEntry.key, env);
    else if (authEntry.type === "oauth" && typeof authEntry.access === "string") apiKey = resolveHostSecretValue(authEntry.access, env);
  }
  if (!apiKey && builtin && Array.isArray(builtin.envVars)) {
    for (const envName of builtin.envVars) {
      if (env && typeof env[envName] === "string" && env[envName].trim()) {
        apiKey = env[envName].trim();
        break;
      }
    }
  }

  const useAuthHeader = typeof args.authHeader === "boolean"
    ? args.authHeader
    : typeof cfg.authHeader === "boolean"
      ? cfg.authHeader
      : true;

  const customHeaders: Record<string, string> = {};
  if (settingsIsObject(cfg.headers)) {
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (SETTINGS_FORBIDDEN_KEYS.has(k) || typeof v !== "string") continue;
      const resolved = resolveHostSecretValue(v, env);
      if (resolved) customHeaders[k] = resolved;
    }
  }

  const candidates: Array<{ url: string; headers: Record<string, string>; protocol: string; retryOnAuthError?: boolean }> = [];
  if (protocol === "google-generative-ai") {
    const h: Record<string, string> = { Accept: "application/json", ...customHeaders };
    if (apiKey && !h["x-goog-api-key"]) h["x-goog-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1(beta)?(\/|$)/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1beta/models`, headers: h, protocol });
    }
  } else if (protocol === "anthropic-messages") {
    const hKey: Record<string, string> = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders };
    if (apiKey && !hKey["x-api-key"]) hKey["x-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl)
      ? baseUrl
      : /\/v1$/i.test(baseUrl)
        ? `${baseUrl}/models`
        : `${baseUrl}/v1/models`;
    candidates.push({ url: primary, headers: hKey, protocol });
    if (apiKey && useAuthHeader) {
      const hBearer: Record<string, string> = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders, Authorization: `Bearer ${apiKey}` };
      candidates.push({ url: primary, headers: hBearer, protocol, retryOnAuthError: true });
    }
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/models`, headers: hKey, protocol });
    }
  } else {
    const h: Record<string, string> = { Accept: "application/json", ...customHeaders };
    if (apiKey && useAuthHeader && !h.Authorization && !h.authorization) {
      h.Authorization = `Bearer ${apiKey}`;
    }
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1/models`, headers: h, protocol });
    }
    try {
      const u = new URL(baseUrl);
      if (provider.toLowerCase() === "ollama" || u.port === "11434" || /^(127\.0\.0\.1|localhost|::1)$/i.test(u.hostname)) {
        candidates.push({ url: `${u.origin}/api/tags`, headers: { Accept: "application/json", ...customHeaders }, protocol: "ollama" });
      }
    } catch {}
  }

  let lastStatus = 0;
  let lastErrorMsg = "";
  let gotNonJson = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand.retryOnAuthError && lastStatus !== 401 && lastStatus !== 403) continue;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || EXT_FETCH_MODELS_TIMEOUT_MS);
    let res: any;
    try {
      res = await fetchImpl(cand.url, { method: "GET", headers: cand.headers, signal: ac.signal });
    } catch (e: any) {
      clearTimeout(timer);
      const isAbort = e && (e.name === "AbortError" || e.code === "ABORT_ERR");
      lastErrorMsg = isAbort
        ? "Request for provider model list timed out. Check host network connectivity or the Base URL."
        : "Unable to connect to the provider endpoint. Check host network connectivity and the Base URL.";
      continue;
    }
    try {
      lastStatus = Number(res.status) || 0;
      if (lastStatus === 404 || lastStatus === 405) {
        lastErrorMsg = `This provider endpoint does not expose a model list endpoint (HTTP ${lastStatus}). Use "Add model" to enter models manually.`;
        continue;
      }
      if (lastStatus === 401 || lastStatus === 403) {
        lastErrorMsg = `Provider authentication failed (HTTP ${lastStatus}). Check your API Key or authentication method.`;
        continue;
      }
      if (!res.ok) {
        lastErrorMsg = `Provider returned an error (HTTP ${lastStatus}); unable to fetch model list`;
        break;
      }
      const text = await readResponseTextCapped(res, EXT_FETCH_MODELS_MAX_BYTES);
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        gotNonJson = true;
        lastErrorMsg = "Provider returned a non-JSON response. Check whether the Base URL points to the API root.";
        continue;
      }
      const parsed = parseFetchedProviderModels(json, cand.protocol);
      if (!parsed) {
        lastErrorMsg = "Provider returned an unrecognized model list format";
        continue;
      }
      const existingIds = Array.isArray(cfg.models)
        ? cfg.models.filter((m: any) => settingsIsObject(m) && typeof m.id === "string").map((m: any) => String(m.id))
        : [];
      return {
        ok: true,
        provider,
        endpoint: redactSafeUrl(cand.url) || redactSafeUrl(baseUrl) || "",
        protocol: cand.protocol,
        models: parsed.models,
        totalFound: parsed.totalFound,
        truncated: parsed.truncated,
        existingIds,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastStatus === 401 || lastStatus === 403) {
    throw new RemoteError("auth_failed", lastErrorMsg);
  }
  if (lastStatus === 404 || lastStatus === 405) {
    throw new RemoteError("unsupported", lastErrorMsg);
  }
  throw new RemoteError(gotNonJson ? "bad_args" : "internal", lastErrorMsg || "Failed to fetch provider models");
}

export function deleteProviderModelConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; modelId: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_provider_model requires an object argument");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const modelId = safeConfigId(args.modelId, "Model ID", 160);
  const modelsPath = modelsFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const providers = settingsIsObject(modelsRead.data.providers) ? modelsRead.data.providers : null;
  if (!providers || !settingsIsObject(providers[provider]) || !Array.isArray(providers[provider].models)) {
    return { ok: true, provider, modelId, deleted: false };
  }
  const before = providers[provider].models;
  const after = before.filter((m: any) => !m || m.id !== modelId);
  if (after.length === before.length) return { ok: true, provider, modelId, deleted: false };
  const nextProviders = { ...providers, [provider]: { ...providers[provider], models: after } };
  settingsAtomicWrite(modelsPath, { ...modelsRead.data, providers: nextProviders }, fsImpl);
  return { ok: true, provider, modelId, deleted: true };
}

function validateStringMap(raw: any, label: string): Record<string, string> {
  if (!settingsIsObject(raw)) throw new RemoteError("bad_args", label + " must be a key-value object");
  const keys = Object.keys(raw);
  if (keys.length > 64) throw new RemoteError("bad_args", label + " has too many keys");
  const out: Record<string, string> = {};
  for (const k of keys) {
    const key = safeConfigId(k, label + " key name", 120);
    const val = raw[k];
    if (typeof val !== "string" || val.length > 2000 || /[\u0000-\u001f\u007f]/.test(val)) {
      throw new RemoteError("bad_args", label + " has an invalid value");
    }
    out[key] = val;
  }
  return out;
}

export function mcpReadConfigList(env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): any[] {
  const mcpData = safeReadJsonObjectFile(mcpFilePath(env, home), "mcp.json", fsImpl).data;
  const servers = settingsIsObject(mcpData.mcpServers) ? mcpData.mcpServers : {};
  const list: any[] = [];
  for (const name of Object.keys(servers).sort()) {
    if (SETTINGS_FORBIDDEN_KEYS.has(name)) continue;
    const cfg = servers[name];
    if (!settingsIsObject(cfg)) continue;
    const transport = typeof cfg.transport === "string" && cfg.transport
      ? cfg.transport
      : typeof cfg.url === "string" && cfg.url
        ? "http"
        : "stdio";
    const row: any = {
      name,
      id: name,
      transport,
      enabled: cfg.enabled !== false,
      exposure: typeof cfg.exposure === "string" && cfg.exposure ? cfg.exposure : "codemode",
      source: "config",
      editable: true,
    };
    if (typeof cfg.command === "string" && cfg.command) row.command = cfg.command;
    if (Array.isArray(cfg.args)) row.args = cfg.args.filter((a: any) => typeof a === "string").slice(0, 64);
    const safeUrl = redactSafeUrl(cfg.url);
    if (safeUrl) {
      row.url = safeUrl;
      try {
        if (new URL(String(cfg.url)).search) row.hasUrlQuery = true;
      } catch {}
    }
    if (typeof cfg.description === "string" && cfg.description) row.description = cfg.description;
    if (typeof cfg.timeout === "number") row.timeout = cfg.timeout;
    if (settingsIsObject(cfg.env)) row.envKeys = Object.keys(cfg.env);
    if (settingsIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    list.push(row);
  }
  return list;
}

export function upsertMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_mcp_server requires an object argument");
  const name = safeConfigId(args.name, "MCP name", 120);
  const originalName = typeof args.originalName === "string" && args.originalName.trim()
    ? safeConfigId(args.originalName, "Original MCP name", 120)
    : name;
  const mcpPath = mcpFilePath(env, home);
  const read = safeReadJsonObjectFile(mcpPath, "mcp.json", fsImpl);
  const root: any = { ...read.data };
  const servers: any = settingsIsObject(root.mcpServers) ? { ...root.mcpServers } : {};
  const existing = settingsIsObject(servers[originalName]) ? { ...servers[originalName] } : {};

  let transport = typeof args.transport === "string" ? args.transport.trim().toLowerCase() : "";
  if (!transport) transport = args.url ? "http" : args.command ? "stdio" : (existing.url ? "http" : "stdio");
  if (!MCP_VALID_TRANSPORTS.has(transport)) throw new RemoteError("bad_args", "MCP transport must be stdio, http, or sse");

  const nextEntry: any = { ...existing, transport };
  if (transport === "stdio") {
    const cmdRaw = Object.prototype.hasOwnProperty.call(args, "command") ? args.command : existing.command;
    if (typeof cmdRaw !== "string" || !cmdRaw.trim() || cmdRaw.trim().length > 500 || /[\u0000-\u001f\u007f]/.test(cmdRaw)) {
      throw new RemoteError("bad_args", "stdio MCP servers require a valid command");
    }
    nextEntry.command = cmdRaw.trim();
    if (Object.prototype.hasOwnProperty.call(args, "args")) {
      if (Array.isArray(args.args)) {
        nextEntry.args = args.args.slice(0, 64).map((a: any) => {
          if (typeof a !== "string" || a.length > 1000 || /[\u0000-\u001f\u007f]/.test(a)) {
            throw new RemoteError("bad_args", "Invalid MCP args entry");
          }
          return a;
        });
      } else if (args.args == null) {
        delete nextEntry.args;
      } else {
        throw new RemoteError("bad_args", "MCP args must be an array of strings");
      }
    }
    delete nextEntry.url;
  } else {
    const urlRaw = Object.prototype.hasOwnProperty.call(args, "url") ? args.url : existing.url;
    nextEntry.url = safeHttpUrl(urlRaw, "MCP URL");
    delete nextEntry.command;
    delete nextEntry.args;
  }

  if (Object.prototype.hasOwnProperty.call(args, "enabled")) {
    if (typeof args.enabled !== "boolean") throw new RemoteError("bad_args", "enabled must be a boolean");
    nextEntry.enabled = args.enabled;
  } else if (nextEntry.enabled === undefined) {
    nextEntry.enabled = true;
  }
  if (Object.prototype.hasOwnProperty.call(args, "exposure")) {
    const exp = String(args.exposure || "").trim();
    if (exp) {
      if (!MCP_VALID_EXPOSURES.has(exp)) throw new RemoteError("bad_args", "Invalid exposure");
      nextEntry.exposure = exp;
    } else {
      delete nextEntry.exposure;
    }
  }
  if (Object.prototype.hasOwnProperty.call(args, "description")) {
    const desc = typeof args.description === "string" ? args.description.trim() : "";
    if (desc) nextEntry.description = desc.slice(0, 500);
    else delete nextEntry.description;
  }
  if (Object.prototype.hasOwnProperty.call(args, "timeout")) {
    if (args.timeout === null || args.timeout === "") delete nextEntry.timeout;
    else {
      const t = Number(args.timeout);
      if (!Number.isSafeInteger(t) || t < 100 || t > 600000) throw new RemoteError("bad_args", "timeout must be an integer between 100 and 600000");
      nextEntry.timeout = t;
    }
  }
  if (args.clearEnv === true) delete nextEntry.env;
  else if (Object.prototype.hasOwnProperty.call(args, "env") && args.env != null) {
    nextEntry.env = validateStringMap(args.env, "MCP env");
  }
  if (args.clearHeaders === true) delete nextEntry.headers;
  else if (Object.prototype.hasOwnProperty.call(args, "headers") && args.headers != null) {
    nextEntry.headers = validateStringMap(args.headers, "MCP headers");
  }

  if (originalName !== name) delete servers[originalName];
  servers[name] = nextEntry;
  root.mcpServers = servers;
  settingsAtomicWrite(mcpPath, root, fsImpl);
  return { ok: true, name };
}

export function toggleMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string; enabled: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "toggle_mcp_server requires an object argument");
  const name = safeConfigId(args.name, "MCP name", 120);
  if (typeof args.enabled !== "boolean") throw new RemoteError("bad_args", "enabled must be a boolean");
  const mcpPath = mcpFilePath(env, home);
  const read = safeReadJsonObjectFile(mcpPath, "mcp.json", fsImpl);
  const servers = settingsIsObject(read.data.mcpServers) ? { ...read.data.mcpServers } : {};
  if (!settingsIsObject(servers[name])) {
    throw new RemoteError("not_found", "This MCP server does not exist in mcp.json");
  }
  servers[name] = { ...servers[name], enabled: args.enabled };
  settingsAtomicWrite(mcpPath, { ...read.data, mcpServers: servers }, fsImpl);
  return { ok: true, name, enabled: args.enabled };
}

export function deleteMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_mcp_server requires an object argument");
  const name = safeConfigId(args.name, "MCP name", 120);
  const mcpPath = mcpFilePath(env, home);
  const read = safeReadJsonObjectFile(mcpPath, "mcp.json", fsImpl);
  if (!settingsIsObject(read.data.mcpServers) || !Object.prototype.hasOwnProperty.call(read.data.mcpServers, name)) {
    return { ok: true, name, deleted: false };
  }
  const servers = { ...read.data.mcpServers };
  delete servers[name];
  settingsAtomicWrite(mcpPath, { ...read.data, mcpServers: servers }, fsImpl);
  return { ok: true, name, deleted: true };
}
