/**
 * Device-level config, settings, models, auth, MCP, and prevent-sleep bridge.
 *
 * Pure filesystem helpers shared by `deploy/attach.cjs` (and testable standalone
 * without instantiating `AttachController`). All mutations validate inputs
 * strictly, reject symlinks/prototype keys/control chars, and persist atomically
 * with 0600 permissions.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { fileURLToPath, pathToFileURL } = require("node:url");

/* ---------------- Device-level config & settings fallback helpers ---------------- */
const ATTACH_SETTINGS_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const ATTACH_SETTINGS_TRUST = ["ask", "always", "never"];
const ATTACH_SETTINGS_DELIVERY = ["one-at-a-time", "all"];
const ATTACH_SETTINGS_TOP_LEVEL = new Set([
  "steeringMode", "followUpMode", "hideThinkingBlock", "defaultProjectTrust",
  "enableInstallTelemetry", "enableSkillCommands", "defaultThinkingLevel", "defaultModel", "defaultProvider",
  "enabledModels", "modelThinkingLevels", "defaultTools",
  "skills", "prompts", "extensions", "packages",
]);
const ATTACH_SETTINGS_NULLABLE_FIELDS = new Set([
  "enabledModels", "modelThinkingLevels", "defaultTools", "defaultThinkingLevel",
  "skills", "prompts", "extensions", "packages",
]);
const ATTACH_PACKAGE_FILTER_KEYS = ["extensions", "skills", "prompts", "themes"];
const ATTACH_SETTINGS_NESTED = {
  compaction: new Set(["enabled", "reserveTokens", "keepRecentTokens"]),
  images: new Set(["blockImages", "autoResize"]),
};
const ATTACH_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ATTACH_SENSITIVE_KEY = /api[-_]?key|access[-_]?key|signing[-_]?key|private[-_]?key|session[-_]?key|client[-_]?secret|refresh[-_]?token|auth[-_]?token|jwt|passphrase|authorization|secret|password|passwd|credential|bearer|cookie|token$/i;
const ATTACH_MCP_TRANSPORTS = new Set(["stdio", "http", "sse"]);
const ATTACH_MCP_EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);

class AttachCommandError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function attachIsObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function resolveConfigAgentDir(env = process.env, fallbackDir = "", preferFallback = false) {
  if (preferFallback && fallbackDir) return fallbackDir;
  const raw = String((env && env.PI_CODING_AGENT_DIR) || "").trim();
  const home = os.homedir();
  if (!raw) return fallbackDir || path.join(home, ".pi", "agent");
  try {
    if (raw === "~") return home;
    if (/^~[\\/]/.test(raw)) return path.join(home, raw.slice(2));
    if (/^file:\/\//i.test(raw)) return fileURLToPath(raw);
    return path.resolve(raw);
  } catch {
    return fallbackDir || path.join(home, ".pi", "agent");
  }
}

function attachReadJsonObjectFile(filePath, fileLabel) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (e) {
    if (e && e.code === "ENOENT") return { data: {}, existed: false };
    throw new AttachCommandError("internal", `读取 ${fileLabel} 失败`);
  }
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) {
    throw new AttachCommandError("internal", `${fileLabel} 是符号链接；为不替换链接，本次未写入`);
  }
  if (!st.isFile()) {
    throw new AttachCommandError("internal", `${fileLabel} 不是普通文件；本次未写入`);
  }
  if (Number(st.size) > 1024 * 1024) {
    throw new AttachCommandError("internal", `${fileLabel} 过大；本次未写入`);
  }
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new AttachCommandError("internal", `读取 ${fileLabel} 失败`);
  }
  const body = String(text || "").replace(/^\uFEFF/, "");
  if (!body.trim()) return { data: {}, existed: true };
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new AttachCommandError("internal", `现有 ${fileLabel} 不是合法 JSON；为不破坏原文件，本次未写入`);
  }
  if (!attachIsObject(parsed)) {
    throw new AttachCommandError("internal", `现有 ${fileLabel} 顶层不是对象；本次未写入`);
  }
  return { data: parsed, existed: true };
}

function attachAtomicWrite0600(filePath, obj) {
  const dir = path.dirname(filePath);
  const json = JSON.stringify(obj, null, 2) + "\n";
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    throw new AttachCommandError("internal", "创建配置目录失败");
  }
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, json, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw new AttachCommandError("internal", "写入配置失败，原文件未改动");
  }
  try {
    const dfd = fs.openSync(dir, "r");
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch {}
}

function attachRedactDeep(v) {
  if (Array.isArray(v)) return v.map(attachRedactDeep);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, val] of Object.entries(v)) {
      if (ATTACH_SENSITIVE_KEY.test(k) && val !== null && val !== undefined) {
        o[k] = "***";
        continue;
      }
      o[k] = attachRedactDeep(val);
    }
    return o;
  }
  return v;
}

function attachSafeId(raw, label, maxLen = 120) {
  if (typeof raw !== "string") throw new AttachCommandError("bad_args", `${label} 必须是字符串`);
  const text = raw.trim();
  if (!text || text.length > maxLen || /[\u0000-\u001f\u007f]/.test(text) || ATTACH_FORBIDDEN_KEYS.has(text)) {
    throw new AttachCommandError("bad_args", `${label} 不合法`);
  }
  return text;
}

function attachSafeUrl(raw, label) {
  if (typeof raw !== "string") throw new AttachCommandError("bad_args", `${label} 必须是字符串`);
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new AttachCommandError("bad_args", `${label} 格式不合法`);
  }
  let parsed;
  try { parsed = new URL(text); } catch { throw new AttachCommandError("bad_args", `${label} 不是合法 URL`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AttachCommandError("bad_args", `${label} 仅支持 http/https`);
  }
  return text;
}

function attachRedactUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u.origin + (u.pathname && u.pathname !== "/" ? u.pathname : "");
  } catch { return undefined; }
}

function attachValidateStringList(field, value, limit, maxLen) {
  if (!Array.isArray(value)) throw new AttachCommandError("bad_args", `设置 ${field} 必须是数组或 null`);
  if (value.length > limit) throw new AttachCommandError("bad_args", `设置 ${field} 条目过多`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const clean = attachSafeId(item, `${field} 项`, maxLen);
    if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

function attachValidateSetting(field, value) {
  switch (field) {
    case "steeringMode":
    case "followUpMode":
      if (typeof value !== "string" || !ATTACH_SETTINGS_DELIVERY.includes(value)) {
        throw new AttachCommandError("bad_args", `设置 ${field} 只能是 one-at-a-time 或 all`);
      }
      return value;
    case "compaction.enabled":
    case "hideThinkingBlock":
    case "enableInstallTelemetry":
    case "enableSkillCommands":
    case "images.blockImages":
    case "images.autoResize":
      if (typeof value !== "boolean") throw new AttachCommandError("bad_args", `设置 ${field} 必须是布尔值`);
      return value;
    case "compaction.reserveTokens":
    case "compaction.keepRecentTokens":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new AttachCommandError("bad_args", `设置 ${field} 必须是非负安全整数`);
      }
      return value;
    case "defaultProjectTrust":
      if (typeof value !== "string" || !ATTACH_SETTINGS_TRUST.includes(value)) {
        throw new AttachCommandError("bad_args", "设置 defaultProjectTrust 只能是 ask、always 或 never");
      }
      return value;
    case "defaultThinkingLevel":
      if (value === null) return null;
      if (typeof value !== "string" || !ATTACH_SETTINGS_THINKING_LEVELS.includes(value)) {
        throw new AttachCommandError("bad_args", "设置 defaultThinkingLevel 不合法");
      }
      return value;
    case "defaultModel":
    case "defaultProvider":
      return attachSafeId(value, `设置 ${field}`, 200);
    case "enabledModels":
    case "defaultTools": {
      if (value === null) return null;
      return attachValidateStringList(field, value, field === "enabledModels" ? 200 : 100, 200);
    }
    case "skills":
    case "prompts":
    case "extensions": {
      if (value === null) return null;
      return attachValidateStringList(field, value, 200, 500);
    }
    case "packages": {
      if (value === null) return null;
      if (!Array.isArray(value)) throw new AttachCommandError("bad_args", "设置 packages 必须是数组或 null");
      if (value.length > 200) throw new AttachCommandError("bad_args", "设置 packages 条目过多");
      const out = [];
      const seen = new Set();
      for (const item of value) {
        if (typeof item === "string") {
          const clean = attachSafeId(item, "packages 项", 500);
          if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
          continue;
        }
        if (!attachIsObject(item)) throw new AttachCommandError("bad_args", "设置 packages 项必须是字符串或对象");
        for (const k of Object.keys(item)) {
          if (ATTACH_FORBIDDEN_KEYS.has(k)) throw new AttachCommandError("bad_args", "设置 packages 包含禁用键名");
        }
        const src = attachSafeId(item.source, "packages.source", 500);
        const normalizedObj = { source: src };
        for (const fk of ATTACH_PACKAGE_FILTER_KEYS) {
          if (item[fk] !== undefined) normalizedObj[fk] = attachValidateStringList(`packages.${fk}`, item[fk], 200, 500);
        }
        if (!seen.has(src)) { seen.add(src); out.push(normalizedObj); }
      }
      return out;
    }
    case "modelThinkingLevels": {
      if (value === null) return null;
      if (!attachIsObject(value)) throw new AttachCommandError("bad_args", "设置 modelThinkingLevels 必须是对象或 null");
      const out = {};
      const keys = Object.keys(value);
      if (keys.length > 200) throw new AttachCommandError("bad_args", "modelThinkingLevels 条目过多");
      for (const k of keys) {
        const cleanKey = attachSafeId(k, "模型键", 200);
        const lvl = value[k];
        if (lvl === null || lvl === undefined) continue;
        if (typeof lvl !== "string" || !ATTACH_SETTINGS_THINKING_LEVELS.includes(lvl)) {
          throw new AttachCommandError("bad_args", "modelThinkingLevels 档位不合法");
        }
        out[cleanKey] = lvl;
      }
      return out;
    }
    default:
      throw new AttachCommandError("bad_args", `设置 ${field} 不在写桥白名单`);
  }
}

function attachSettingsPatchFromArgs(args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "settings_set 需要对象参数");
  const hasS = Object.prototype.hasOwnProperty.call(args, "settings");
  const hasP = Object.prototype.hasOwnProperty.call(args, "patch");
  if (hasS && hasP) throw new AttachCommandError("bad_args", "settings_set 不能同时带 settings 与 patch");
  if (hasS) {
    if (!attachIsObject(args.settings)) throw new AttachCommandError("bad_args", "settings 必须是对象");
    return args.settings;
  }
  if (hasP) {
    if (!attachIsObject(args.patch)) throw new AttachCommandError("bad_args", "patch 必须是对象");
    return args.patch;
  }
  return args;
}

function attachWriteSettingsPatch(agentDir, args) {
  const rawPatch = attachSettingsPatchFromArgs(args);
  const keys = Object.keys(rawPatch);
  if (!keys.length) throw new AttachCommandError("bad_args", "settings_set 至少要有一个设置项");
  if (keys.length > 32) throw new AttachCommandError("bad_args", "settings_set 单次设置项过多");
  const flat = Object.create(null);
  const put = (field, val) => {
    if (Object.prototype.hasOwnProperty.call(flat, field)) throw new AttachCommandError("bad_args", `设置 ${field} 重复出现`);
    flat[field] = attachValidateSetting(field, val);
  };
  for (const key of keys) {
    if (ATTACH_FORBIDDEN_KEYS.has(key)) throw new AttachCommandError("bad_args", `设置 ${key} 不合法`);
    if (Object.prototype.hasOwnProperty.call(ATTACH_SETTINGS_NESTED, key)) {
      const sub = rawPatch[key];
      if (!attachIsObject(sub) || !Object.keys(sub).length) throw new AttachCommandError("bad_args", `设置 ${key} 必须是非空对象`);
      for (const sKey of Object.keys(sub)) {
        if (ATTACH_FORBIDDEN_KEYS.has(sKey) || !ATTACH_SETTINGS_NESTED[key].has(sKey)) {
          throw new AttachCommandError("bad_args", `设置 ${key}.${sKey} 不在写桥白名单`);
        }
        put(`${key}.${sKey}`, sub[sKey]);
      }
      continue;
    }
    if (key.includes(".")) {
      const parts = key.split(".");
      if (parts.length !== 2 || !Object.prototype.hasOwnProperty.call(ATTACH_SETTINGS_NESTED, parts[0]) || !ATTACH_SETTINGS_NESTED[parts[0]].has(parts[1])) {
        throw new AttachCommandError("bad_args", `设置 ${key} 不在写桥白名单`);
      }
      put(key, rawPatch[key]);
      continue;
    }
    if (!ATTACH_SETTINGS_TOP_LEVEL.has(key)) throw new AttachCommandError("bad_args", `设置 ${key} 不在写桥白名单`);
    put(key, rawPatch[key]);
  }
  if (Object.prototype.hasOwnProperty.call(flat, "defaultModel") !== Object.prototype.hasOwnProperty.call(flat, "defaultProvider")) {
    throw new AttachCommandError("bad_args", "defaultModel 与 defaultProvider 必须成对提供");
  }
  const filePath = path.join(agentDir, "settings.json");
  const cur = attachReadJsonObjectFile(filePath, "settings.json").data;
  const next = { ...cur };
  for (const field of Object.keys(flat)) {
    const val = flat[field];
    const dot = field.indexOf(".");
    if (dot < 0) {
      if (val === null && ATTACH_SETTINGS_NULLABLE_FIELDS.has(field)) delete next[field];
      else next[field] = val;
    } else {
      const parent = field.slice(0, dot);
      const child = field.slice(dot + 1);
      const currParent = next[parent];
      if (currParent === undefined) next[parent] = { [child]: val };
      else if (attachIsObject(currParent)) next[parent] = { ...currParent, [child]: val };
      else throw new AttachCommandError("internal", `现有 settings.json 的 ${parent} 不是对象；本次未写入`);
    }
  }
  attachAtomicWrite0600(filePath, next);
  const applied = {};
  for (const k of Object.keys(flat)) applied[k] = flat[k];
  return { applied };
}

function attachMaskApiKey(raw, source) {
  if (typeof raw !== "string" || !raw.trim()) return { hasApiKey: false, apiKeySource: "none" };
  const text = raw.trim();
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return { hasApiKey: true, apiKeyHint: text, apiKeySource: "env" };
  if (text.startsWith("!")) return { hasApiKey: true, apiKeyHint: "命令解析", apiKeySource: source };
  const tail = text.length >= 8 ? text.slice(-4) : "";
  return { hasApiKey: true, apiKeyHint: tail ? `已配置（****${tail}）` : "已配置", apiKeySource: source };
}

function attachModelsReadConfig(agentDir) {
  const modelsData = attachReadJsonObjectFile(path.join(agentDir, "models.json"), "models.json").data;
  const authData = attachReadJsonObjectFile(path.join(agentDir, "auth.json"), "auth.json").data;
  const rawProviders = attachIsObject(modelsData.providers) ? modelsData.providers : {};
  const ids = new Set([...Object.keys(rawProviders), ...Object.keys(authData)]);
  const providers = [];
  for (const id of [...ids].sort()) {
    if (ATTACH_FORBIDDEN_KEYS.has(id)) continue;
    const cfg = attachIsObject(rawProviders[id]) ? rawProviders[id] : {};
    const authEntry = attachIsObject(authData[id]) ? authData[id] : null;
    const keyInfo = typeof cfg.apiKey === "string" && cfg.apiKey.trim()
      ? attachMaskApiKey(cfg.apiKey, "models.json")
      : authEntry && authEntry.type === "api_key" && typeof authEntry.key === "string"
        ? attachMaskApiKey(authEntry.key, "auth.json")
        : authEntry && authEntry.type === "oauth"
          ? { hasApiKey: true, apiKeyHint: "OAuth", apiKeySource: "auth.json" }
          : { hasApiKey: false, apiKeySource: "none" };
    const row = {
      id,
      inModelsJson: Object.prototype.hasOwnProperty.call(rawProviders, id),
      inAuthJson: !!authEntry,
      hasApiKey: keyInfo.hasApiKey,
      apiKeySource: keyInfo.apiKeySource,
      ...(keyInfo.apiKeyHint ? { apiKeyHint: keyInfo.apiKeyHint } : {}),
      models: Array.isArray(cfg.models) ? cfg.models.filter((m) => attachIsObject(m) && typeof m.id === "string").map((m) => {
        const entry = { id: String(m.id) };
        if (typeof m.name === "string" && m.name) entry.name = m.name;
        if (typeof m.api === "string" && m.api) entry.api = m.api;
        if (typeof m.baseUrl === "string" && m.baseUrl) entry.baseUrl = m.baseUrl;
        if (typeof m.reasoning === "boolean") entry.reasoning = m.reasoning;
        if (Array.isArray(m.input)) entry.input = m.input.filter((x) => typeof x === "string");
        if (typeof m.contextWindow === "number") entry.contextWindow = m.contextWindow;
        if (typeof m.maxTokens === "number") entry.maxTokens = m.maxTokens;
        if (attachIsObject(m.headers)) entry.headerKeys = Object.keys(m.headers);
        return entry;
      }) : [],
    };
    if (typeof cfg.name === "string" && cfg.name) row.name = cfg.name;
    if (typeof cfg.baseUrl === "string" && cfg.baseUrl) row.baseUrl = cfg.baseUrl;
    if (typeof cfg.api === "string" && cfg.api) row.api = cfg.api;
    if (typeof cfg.authHeader === "boolean") row.authHeader = cfg.authHeader;
    if (attachIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    providers.push(row);
  }
  return { providers };
}

const attachPiModuleCache = new Map();

async function attachLoadPiModule(entry) {
  if (attachPiModuleCache.has(entry)) {
    return attachPiModuleCache.get(entry);
  }
  const promise = import(pathToFileURL(entry).href).catch((err) => {
    attachPiModuleCache.delete(entry);
    throw err;
  });
  attachPiModuleCache.set(entry, promise);
  return promise;
}

function attachProjectRegistryModel(m) {
  if (!attachIsObject(m) || typeof m.id !== "string" || !m.id || typeof m.provider !== "string" || !m.provider) {
    return null;
  }
  const proj = {
    id: m.id,
    modelId: m.modelId || m.id,
    name: m.name || m.id,
    api: m.api,
    provider: m.provider,
    baseUrl: m.baseUrl,
    reasoning: m.reasoning,
    input: Array.isArray(m.input) ? m.input : ["text"],
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  };
  if (m.cost !== undefined) proj.cost = m.cost;
  if (m.type !== undefined) proj.type = m.type;
  if (typeof m.fast === "boolean") proj.fast = m.fast;
  if (typeof m.serviceTier === "string" && m.serviceTier) proj.serviceTier = m.serviceTier;
  return proj;
}

function attachReadDefaultModel(agentDir) {
  const settings = attachReadJsonObjectFile(path.join(agentDir, "settings.json"), "settings.json").data;
  const defProv = typeof settings.defaultProvider === "string" && settings.defaultProvider.trim() ? settings.defaultProvider.trim() : "";
  const defModel = typeof settings.defaultModel === "string" && settings.defaultModel.trim() ? settings.defaultModel.trim() : "";
  return defProv && defModel ? { provider: defProv, id: defModel, modelId: defModel } : null;
}

function attachReadThinkingSettings(agentDir) {
  const settings = attachReadJsonObjectFile(path.join(agentDir, "settings.json"), "settings.json").data;
  const out = {};
  if (typeof settings.defaultThinkingLevel === "string" && settings.defaultThinkingLevel.trim()) {
    out.defaultThinkingLevel = settings.defaultThinkingLevel.trim();
  }
  if (attachIsObject(settings.modelThinkingLevels)) {
    const clean = {};
    for (const [k, v] of Object.entries(settings.modelThinkingLevels)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        clean[k.trim()] = v.trim();
      }
    }
    if (Object.keys(clean).length) out.modelThinkingLevels = clean;
  }
  return out;
}

function attachAvailableThinkingLevels(model) {
  if (model && Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) return model.thinkingLevels;
  if (!model || model.reasoning === false) return ["off"];
  const map = model.thinkingLevelMap;
  const all = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  return all.filter((lvl) => {
    const mapped = map && map[lvl];
    if (mapped === null) return false;
    if (lvl === "xhigh" || lvl === "max") return mapped !== undefined;
    return true;
  });
}

function attachGetAvailableModelsFallback(agentDir) {
  const modelsData = attachReadJsonObjectFile(path.join(agentDir, "models.json"), "models.json").data;
  const authData = attachReadJsonObjectFile(path.join(agentDir, "auth.json"), "auth.json").data;
  const defaultModel = attachReadDefaultModel(agentDir);
  const thinkingPrefs = attachReadThinkingSettings(agentDir);
  const providers = attachIsObject(modelsData.providers) ? modelsData.providers : {};
  const models = [];
  const available = [];
  for (const [provider, cfg] of Object.entries(providers)) {
    if (!attachIsObject(cfg)) continue;
    const authEntry = attachIsObject(authData[provider]) ? authData[provider] : null;
    const hasAuth = (typeof cfg.apiKey === "string" && !!cfg.apiKey.trim()) ||
      !!(authEntry && ((authEntry.type === "api_key" && authEntry.key) || authEntry.type === "oauth"));
    const list = Array.isArray(cfg.models) ? cfg.models : [];
    for (const m of list) {
      if (!attachIsObject(m) || typeof m.id !== "string" || !m.id) continue;
      const proj = attachProjectRegistryModel({
        ...m,
        api: m.api || cfg.api,
        provider,
        baseUrl: m.baseUrl || cfg.baseUrl,
      });
      if (!proj) continue;
      models.push(proj);
      if (hasAuth) {
        available.push({ ...proj, thinkingLevels: attachAvailableThinkingLevels(m) });
      }
    }
  }
  return {
    models,
    available,
    ...(defaultModel ? { defaultModel } : {}),
    ...thinkingPrefs,
  };
}

function attachGetProviderAuthFallback(agentDir) {
  const cfg = attachModelsReadConfig(agentDir);
  return {
    providers: cfg.providers.map((p) => ({
      id: p.id,
      displayName: p.name || p.id,
      registered: p.inModelsJson,
      models: p.models.length,
      configured: p.hasApiKey,
      authSource: p.hasApiKey ? p.apiKeySource : null,
      status: { configured: p.hasApiKey, source: p.hasApiKey ? p.apiKeySource : null },
    })),
  };
}

function attachUpsertModelProvider(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "upsert_model_provider 需要对象参数");
  const id = attachSafeId(args.id, "Provider ID", 120);
  const modelsPath = path.join(agentDir, "models.json");
  const authPath = path.join(agentDir, "auth.json");
  const modelsData = { ...attachReadJsonObjectFile(modelsPath, "models.json").data };
  const authData = attachReadJsonObjectFile(authPath, "auth.json").data;
  const providers = attachIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existing = attachIsObject(providers[id]) ? { ...providers[id] } : null;

  const hasName = Object.prototype.hasOwnProperty.call(args, "name");
  const hasBaseUrl = Object.prototype.hasOwnProperty.call(args, "baseUrl");
  const hasApi = Object.prototype.hasOwnProperty.call(args, "api");
  const hasAuthHeader = Object.prototype.hasOwnProperty.call(args, "authHeader");
  const clearApiKey = args.clearApiKey === true;
  const rawApiKey = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  if (rawApiKey && (rawApiKey.length > 2000 || /[\u0000-\u001f\u007f]/.test(rawApiKey))) {
    throw new AttachCommandError("bad_args", "API Key 格式不合法");
  }
  const nextBaseUrl = hasBaseUrl ? (typeof args.baseUrl === "string" && args.baseUrl.trim() ? attachSafeUrl(args.baseUrl, "baseUrl") : "") : undefined;
  const nextApi = hasApi ? (typeof args.api === "string" && args.api.trim() ? attachSafeId(args.api, "API 协议", 80) : "") : undefined;
  const nextName = hasName ? (typeof args.name === "string" && args.name.trim() ? attachSafeId(args.name, "Provider 名称", 120) : "") : undefined;
  const writeToModelsJson = !!(existing || nextBaseUrl || nextApi || nextName || hasAuthHeader || args.storage === "models");

  if (writeToModelsJson) {
    const entry = existing ? { ...existing } : {};
    if (hasName) { if (nextName) entry.name = nextName; else delete entry.name; }
    if (hasBaseUrl) { if (nextBaseUrl) entry.baseUrl = nextBaseUrl; else delete entry.baseUrl; }
    if (hasApi) { if (nextApi) entry.api = nextApi; else delete entry.api; }
    if (hasAuthHeader) { if (typeof args.authHeader === "boolean") entry.authHeader = args.authHeader; else delete entry.authHeader; }
    if (clearApiKey) delete entry.apiKey;
    else if (rawApiKey) entry.apiKey = rawApiKey;
    providers[id] = entry;
    modelsData.providers = providers;
    attachAtomicWrite0600(modelsPath, modelsData);
    if (clearApiKey && attachIsObject(authData[id])) {
      const nextAuth = { ...authData };
      delete nextAuth[id];
      attachAtomicWrite0600(authPath, nextAuth);
    }
  } else {
    const nextAuth = { ...authData };
    if (clearApiKey) { delete nextAuth[id]; attachAtomicWrite0600(authPath, nextAuth); }
    else if (rawApiKey) { nextAuth[id] = { type: "api_key", key: rawApiKey }; attachAtomicWrite0600(authPath, nextAuth); }
    else throw new AttachCommandError("bad_args", "请提供 Base URL 或 API Key");
  }
  return { ok: true, id };
}

function attachDeleteModelProvider(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "delete_model_provider 需要对象参数");
  const id = attachSafeId(args.id, "Provider ID", 120);
  const modelsPath = path.join(agentDir, "models.json");
  const authPath = path.join(agentDir, "auth.json");
  const modelsData = attachReadJsonObjectFile(modelsPath, "models.json").data;
  const authData = attachReadJsonObjectFile(authPath, "auth.json").data;
  let deleted = false;
  if (attachIsObject(modelsData.providers) && Object.prototype.hasOwnProperty.call(modelsData.providers, id)) {
    const nextProviders = { ...modelsData.providers };
    delete nextProviders[id];
    attachAtomicWrite0600(modelsPath, { ...modelsData, providers: nextProviders });
    deleted = true;
  }
  if (Object.prototype.hasOwnProperty.call(authData, id)) {
    const nextAuth = { ...authData };
    delete nextAuth[id];
    attachAtomicWrite0600(authPath, nextAuth);
    deleted = true;
  }
  return { ok: true, id, deleted };
}

function attachValidateModelDefinition(rawM) {
  if (!attachIsObject(rawM)) throw new AttachCommandError("bad_args", "model 必须是对象");
  const model = { id: attachSafeId(rawM.id, "模型 ID", 160) };
  if (typeof rawM.name === "string" && rawM.name.trim()) model.name = attachSafeId(rawM.name, "模型名称", 160);
  if (typeof rawM.api === "string" && rawM.api.trim()) model.api = attachSafeId(rawM.api, "模型 API", 80);
  if (typeof rawM.baseUrl === "string" && rawM.baseUrl.trim()) model.baseUrl = attachSafeUrl(rawM.baseUrl, "模型 baseUrl");
  if (typeof rawM.reasoning === "boolean") model.reasoning = rawM.reasoning;
  if (rawM.contextWindow !== undefined && rawM.contextWindow !== null) {
    const cw = Number(rawM.contextWindow);
    if (!Number.isSafeInteger(cw) || cw <= 0 || cw > 10_000_000) throw new AttachCommandError("bad_args", "contextWindow 不合法");
    model.contextWindow = cw;
  }
  if (rawM.maxTokens !== undefined && rawM.maxTokens !== null) {
    const mt = Number(rawM.maxTokens);
    if (!Number.isSafeInteger(mt) || mt <= 0 || mt > 2_000_000) throw new AttachCommandError("bad_args", "maxTokens 不合法");
    model.maxTokens = mt;
  }
  if (Array.isArray(rawM.input)) {
    const mods = rawM.input.filter((x) => x === "text" || x === "image");
    if (mods.length) model.input = [...new Set(mods)];
  }
  return model;
}

function attachUpsertProviderModel(agentDir, args) {
  if (!attachIsObject(args) || !attachIsObject(args.model)) throw new AttachCommandError("bad_args", "upsert_provider_model 参数不合法");
  const provider = attachSafeId(args.provider, "Provider ID", 120);
  const rawM = args.model;
  const model = attachValidateModelDefinition(rawM);
  const originalId = typeof args.originalId === "string" && args.originalId.trim() ? attachSafeId(args.originalId, "原模型 ID", 160) : model.id;
  const modelsPath = path.join(agentDir, "models.json");
  const modelsData = { ...attachReadJsonObjectFile(modelsPath, "models.json").data };
  const providers = attachIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existingProvider = attachIsObject(providers[provider]) ? { ...providers[provider] } : {};
  const list = Array.isArray(existingProvider.models) ? existingProvider.models.map((m) => ({ ...m })) : [];
  const idx = list.findIndex((m) => m && m.id === originalId);
  if (idx >= 0) {
    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    const merged = { ...list[idx], ...model };
    if (hasOwn(rawM, "name") && !model.name) delete merged.name;
    if (hasOwn(rawM, "api") && !model.api) delete merged.api;
    if (hasOwn(rawM, "baseUrl") && !model.baseUrl) delete merged.baseUrl;
    if (hasOwn(rawM, "input") && !model.input) delete merged.input;
    if (hasOwn(rawM, "contextWindow") && (rawM.contextWindow === null || rawM.contextWindow === "")) delete merged.contextWindow;
    if (hasOwn(rawM, "maxTokens") && (rawM.maxTokens === null || rawM.maxTokens === "")) delete merged.maxTokens;
    list[idx] = merged;
  } else {
    list.push(model);
  }
  existingProvider.models = list;
  providers[provider] = existingProvider;
  modelsData.providers = providers;
  attachAtomicWrite0600(modelsPath, modelsData);
  return { ok: true, provider, modelId: model.id };
}

function attachUpsertProviderModels(agentDir, args) {
  if (!attachIsObject(args) || !Array.isArray(args.models) || args.models.length === 0) {
    throw new AttachCommandError("bad_args", "upsert_provider_models 需要 provider 与非空 models 数组");
  }
  if (args.models.length > 200) throw new AttachCommandError("bad_args", "单次最多批量导入 200 个模型");
  const provider = attachSafeId(args.provider, "Provider ID", 120);
  const incoming = [];
  const seenIds = new Set();
  for (const rawM of args.models) {
    const validated = attachValidateModelDefinition(rawM);
    if (seenIds.has(validated.id)) continue;
    seenIds.add(validated.id);
    incoming.push(validated);
  }
  const modelsPath = path.join(agentDir, "models.json");
  const modelsData = { ...attachReadJsonObjectFile(modelsPath, "models.json").data };
  const providers = attachIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existingProvider = attachIsObject(providers[provider]) ? { ...providers[provider] } : {};
  const list = Array.isArray(existingProvider.models) ? existingProvider.models.map((m) => ({ ...m })) : [];
  const indexById = new Map();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] && typeof list[i].id === "string") indexById.set(list[i].id, i);
  }
  let added = 0;
  let existing = 0;
  for (const model of incoming) {
    const idx = indexById.get(model.id);
    if (idx !== undefined) {
      existing += 1;
      const cur = { ...list[idx] };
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
  attachAtomicWrite0600(modelsPath, modelsData);
  return { ok: true, provider, added, existing, total: list.length };
}

const ATTACH_BUILTIN_PROVIDER_DEFAULTS = {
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

const FETCH_PROVIDER_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const FETCH_PROVIDER_MODELS_MAX_ITEMS = 500;
const FETCH_PROVIDER_MODELS_TIMEOUT_MS = 12000;

function attachResolveSecretValue(raw, env) {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text || text.startsWith("!")) return "";
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    const val = env && env[text.slice(1)];
    return typeof val === "string" ? val.trim() : "";
  }
  return text;
}

function attachPositiveInt(value, max) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) return undefined;
  return value;
}

function attachParseFetchedModelList(payload, protocol) {
  let rawItems = [];
  if (Array.isArray(payload)) rawItems = payload;
  else if (attachIsObject(payload)) {
    if (Array.isArray(payload.data)) rawItems = payload.data;
    else if (Array.isArray(payload.models)) rawItems = payload.models;
    else return null;
  } else {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      const id = item.trim().replace(/^models\//, "");
      if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/.test(id) || ATTACH_FORBIDDEN_KEYS.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      continue;
    }
    if (!attachIsObject(item)) continue;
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
    if (!rawId || rawId.length > 160 || /[\u0000-\u001f\u007f]/.test(rawId) || ATTACH_FORBIDDEN_KEYS.has(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const entry = { id: rawId };
    const displayRaw = typeof item.display_name === "string" ? item.display_name
      : typeof item.displayName === "string" ? item.displayName
        : typeof item.name === "string" && item.name.trim() !== rawId && !item.name.startsWith("models/") ? item.name : "";
    const display = displayRaw.trim();
    if (display && display !== rawId && display.length <= 160 && !/[\u0000-\u001f\u007f]/.test(display)) {
      entry.name = display;
    }
    const cw = attachPositiveInt(
      item.context_window ?? item.context_length ?? item.contextWindow ?? item.inputTokenLimit ?? (attachIsObject(item.top_provider) ? item.top_provider.context_length : undefined),
      10_000_000,
    );
    if (cw !== undefined) entry.contextWindow = cw;
    const mt = attachPositiveInt(
      item.max_output_tokens ?? item.max_tokens ?? item.maxTokens ?? item.outputTokenLimit ?? (attachIsObject(item.top_provider) ? item.top_provider.max_completion_tokens : undefined),
      2_000_000,
    );
    if (mt !== undefined) entry.maxTokens = mt;
    if (typeof item.reasoning === "boolean") entry.reasoning = item.reasoning;
    else if (typeof item.thinking === "boolean") entry.reasoning = item.thinking;
    else if (attachIsObject(item.capabilities) && typeof item.capabilities.reasoning === "boolean") entry.reasoning = item.capabilities.reasoning;
    const rawMods = Array.isArray(item.input) ? item.input
      : attachIsObject(item.architecture) && Array.isArray(item.architecture.input_modalities) ? item.architecture.input_modalities
        : attachIsObject(item.capabilities) && item.capabilities.vision === true ? ["text", "image"] : null;
    if (rawMods) {
      const mods = [...new Set(rawMods.filter((x) => x === "text" || x === "image"))];
      if (mods.length) entry.input = mods;
    }
    out.push(entry);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  const totalFound = out.length;
  const truncated = totalFound > FETCH_PROVIDER_MODELS_MAX_ITEMS;
  return { models: truncated ? out.slice(0, FETCH_PROVIDER_MODELS_MAX_ITEMS) : out, totalFound, truncated };
}

async function attachReadResponseTextCapped(res, maxBytes) {
  if (res && res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new AttachCommandError("internal", "上游模型列表响应过大（超过 4 MB）");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new AttachCommandError("internal", "上游模型列表响应过大（超过 4 MB）");
  }
  return text;
}

async function attachFetchProviderModels(agentDir, args, opts = {}) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "fetch_provider_models 需要对象参数");
  const provider = attachSafeId(args.provider ?? args.id, "Provider ID", 120);
  const env = opts.env || process.env;
  const fetchImpl = opts.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new AttachCommandError("internal", "当前 Node 运行时不支持 fetch");
  }
  const modelsData = attachReadJsonObjectFile(path.join(agentDir, "models.json"), "models.json").data;
  const authData = attachReadJsonObjectFile(path.join(agentDir, "auth.json"), "auth.json").data;
  const providersMap = attachIsObject(modelsData.providers) ? modelsData.providers : {};
  const cfg = attachIsObject(providersMap[provider]) ? providersMap[provider] : {};
  const authEntry = attachIsObject(authData[provider]) ? authData[provider] : null;
  const builtin = ATTACH_BUILTIN_PROVIDER_DEFAULTS[provider.toLowerCase()] || null;

  const baseUrlRaw = typeof args.baseUrl === "string" && args.baseUrl.trim()
    ? args.baseUrl.trim()
    : typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : builtin ? builtin.baseUrl : "";
  if (!baseUrlRaw) {
    throw new AttachCommandError("bad_args", "该供应商未配置接口地址（Base URL），请先配置接口地址后再拉取模型");
  }
  const baseUrl = attachSafeUrl(baseUrlRaw, "baseUrl").replace(/\/+$/, "");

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
    apiKey = attachResolveSecretValue(args.apiKey, env);
  }
  if (!apiKey && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) {
    apiKey = attachResolveSecretValue(cfg.apiKey, env);
  }
  if (!apiKey && authEntry) {
    if (authEntry.type === "api_key" && typeof authEntry.key === "string") apiKey = attachResolveSecretValue(authEntry.key, env);
    else if (authEntry.type === "oauth" && typeof authEntry.access === "string") apiKey = attachResolveSecretValue(authEntry.access, env);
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

  const customHeaders = {};
  if (attachIsObject(cfg.headers)) {
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (ATTACH_FORBIDDEN_KEYS.has(k) || typeof v !== "string") continue;
      const resolved = attachResolveSecretValue(v, env);
      if (resolved) customHeaders[k] = resolved;
    }
  }

  const candidates = [];
  if (protocol === "google-generative-ai") {
    const h = { Accept: "application/json", ...customHeaders };
    if (apiKey && !h["x-goog-api-key"]) h["x-goog-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1(beta)?(\/|$)/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1beta/models`, headers: h, protocol });
    }
  } else if (protocol === "anthropic-messages") {
    const hKey = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders };
    if (apiKey && !hKey["x-api-key"]) hKey["x-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl)
      ? baseUrl
      : /\/v1$/i.test(baseUrl)
        ? `${baseUrl}/models`
        : `${baseUrl}/v1/models`;
    candidates.push({ url: primary, headers: hKey, protocol });
    if (apiKey && useAuthHeader) {
      const hBearer = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders, Authorization: `Bearer ${apiKey}` };
      candidates.push({ url: primary, headers: hBearer, protocol, retryOnAuthError: true });
    }
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/models`, headers: hKey, protocol });
    }
  } else {
    const h = { Accept: "application/json", ...customHeaders };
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
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || FETCH_PROVIDER_MODELS_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(cand.url, { method: "GET", headers: cand.headers, signal: ac.signal });
    } catch (e) {
      clearTimeout(timer);
      const isAbort = e && (e.name === "AbortError" || e.code === "ABORT_ERR");
      lastErrorMsg = isAbort
        ? "请求供应商模型列表超时，请检查宿主机网络或接口地址"
        : "无法连接到供应商接口，请检查宿主机网络与 Base URL";
      continue;
    }
    try {
      lastStatus = Number(res.status) || 0;
      if (lastStatus === 404 || lastStatus === 405) {
        lastErrorMsg = `该供应商接口未提供模型列表端点（HTTP ${lastStatus}），请使用「添加模型」手动录入`;
        continue;
      }
      if (lastStatus === 401 || lastStatus === 403) {
        lastErrorMsg = `供应商鉴权失败（HTTP ${lastStatus}），请检查 API Key 或鉴权方式`;
        continue;
      }
      if (!res.ok) {
        lastErrorMsg = `供应商返回错误（HTTP ${lastStatus}），无法拉取模型列表`;
        break;
      }
      const text = await attachReadResponseTextCapped(res, FETCH_PROVIDER_MODELS_MAX_BYTES);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        gotNonJson = true;
        lastErrorMsg = "供应商返回了非 JSON 响应，请检查 Base URL 是否指向 API 根路径";
        continue;
      }
      const parsed = attachParseFetchedModelList(json, cand.protocol);
      if (!parsed) {
        lastErrorMsg = "供应商返回了无法识别的模型列表结构";
        continue;
      }
      const existingIds = Array.isArray(cfg.models)
        ? cfg.models.filter((m) => attachIsObject(m) && typeof m.id === "string").map((m) => String(m.id))
        : [];
      return {
        ok: true,
        provider,
        endpoint: attachRedactUrl(cand.url) || attachRedactUrl(baseUrl) || "",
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
    throw new AttachCommandError("auth_failed", lastErrorMsg);
  }
  if (lastStatus === 404 || lastStatus === 405) {
    throw new AttachCommandError("unsupported", lastErrorMsg);
  }
  throw new AttachCommandError(gotNonJson ? "bad_args" : "internal", lastErrorMsg || "拉取供应商模型列表失败");
}

function attachDeleteProviderModel(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "delete_provider_model 需要对象参数");
  const provider = attachSafeId(args.provider, "Provider ID", 120);
  const modelId = attachSafeId(args.modelId, "模型 ID", 160);
  const modelsPath = path.join(agentDir, "models.json");
  const modelsData = attachReadJsonObjectFile(modelsPath, "models.json").data;
  const providers = attachIsObject(modelsData.providers) ? modelsData.providers : null;
  if (!providers || !attachIsObject(providers[provider]) || !Array.isArray(providers[provider].models)) {
    return { ok: true, provider, modelId, deleted: false };
  }
  const after = providers[provider].models.filter((m) => !m || m.id !== modelId);
  if (after.length === providers[provider].models.length) return { ok: true, provider, modelId, deleted: false };
  attachAtomicWrite0600(modelsPath, { ...modelsData, providers: { ...providers, [provider]: { ...providers[provider], models: after } } });
  return { ok: true, provider, modelId, deleted: true };
}

function attachMcpReadConfigList(agentDir) {
  const data = attachReadJsonObjectFile(path.join(agentDir, "mcp.json"), "mcp.json").data;
  const servers = attachIsObject(data.mcpServers) ? data.mcpServers : {};
  const out = [];
  for (const name of Object.keys(servers).sort()) {
    if (ATTACH_FORBIDDEN_KEYS.has(name)) continue;
    const cfg = servers[name];
    if (!attachIsObject(cfg)) continue;
    const transport = typeof cfg.transport === "string" && cfg.transport ? cfg.transport : (typeof cfg.url === "string" && cfg.url ? "http" : "stdio");
    const row = {
      name,
      id: name,
      transport,
      enabled: cfg.enabled !== false,
      exposure: typeof cfg.exposure === "string" && cfg.exposure ? cfg.exposure : "codemode",
      source: "config",
      editable: true,
      connected: false,
      status: cfg.enabled === false ? "disabled" : "configured",
    };
    if (typeof cfg.command === "string" && cfg.command) row.command = cfg.command;
    if (Array.isArray(cfg.args)) row.args = cfg.args.filter((a) => typeof a === "string").slice(0, 64);
    const safeUrl = attachRedactUrl(cfg.url);
    if (safeUrl) {
      row.url = safeUrl;
      try {
        if (new URL(String(cfg.url)).search) row.hasUrlQuery = true;
      } catch {}
    }
    if (typeof cfg.description === "string" && cfg.description) row.description = cfg.description;
    if (typeof cfg.timeout === "number") row.timeout = cfg.timeout;
    if (attachIsObject(cfg.env)) row.envKeys = Object.keys(cfg.env);
    if (attachIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    out.push(row);
  }
  return out;
}

function attachValidateStringMap(raw, label) {
  if (!attachIsObject(raw)) throw new AttachCommandError("bad_args", `${label} 必须是对象`);
  const keys = Object.keys(raw);
  if (keys.length > 64) throw new AttachCommandError("bad_args", `${label} 键过多`);
  const out = {};
  for (const k of keys) {
    const cleanKey = attachSafeId(k, `${label} 键`, 120);
    const val = raw[k];
    if (typeof val !== "string" || val.length > 2000 || /[\u0000-\u001f\u007f]/.test(val)) {
      throw new AttachCommandError("bad_args", `${label} 值不合法`);
    }
    out[cleanKey] = val;
  }
  return out;
}

function attachUpsertMcpServer(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "upsert_mcp_server 需要对象参数");
  const name = attachSafeId(args.name, "MCP 名称", 120);
  const originalName = typeof args.originalName === "string" && args.originalName.trim() ? attachSafeId(args.originalName, "原 MCP 名称", 120) : name;
  const mcpPath = path.join(agentDir, "mcp.json");
  const root = { ...attachReadJsonObjectFile(mcpPath, "mcp.json").data };
  const servers = attachIsObject(root.mcpServers) ? { ...root.mcpServers } : {};
  const existing = attachIsObject(servers[originalName]) ? { ...servers[originalName] } : {};
  let transport = typeof args.transport === "string" ? args.transport.trim().toLowerCase() : "";
  if (!transport) transport = args.url ? "http" : args.command ? "stdio" : (existing.url ? "http" : "stdio");
  if (!ATTACH_MCP_TRANSPORTS.has(transport)) throw new AttachCommandError("bad_args", "MCP transport 只能是 stdio、http 或 sse");
  const nextEntry = { ...existing, transport };
  if (transport === "stdio") {
    const cmd = Object.prototype.hasOwnProperty.call(args, "command") ? args.command : existing.command;
    if (typeof cmd !== "string" || !cmd.trim() || cmd.trim().length > 500 || /[\u0000-\u001f\u007f]/.test(cmd)) {
      throw new AttachCommandError("bad_args", "stdio 类型 MCP 需要合法 command");
    }
    nextEntry.command = cmd.trim();
    if (Object.prototype.hasOwnProperty.call(args, "args")) {
      if (Array.isArray(args.args)) {
        nextEntry.args = args.args.slice(0, 64).map((a) => {
          if (typeof a !== "string" || a.length > 1000 || /[\u0000-\u001f\u007f]/.test(a)) throw new AttachCommandError("bad_args", "MCP args 不合法");
          return a;
        });
      } else if (args.args == null) delete nextEntry.args;
      else throw new AttachCommandError("bad_args", "MCP args 必须是字符串数组");
    }
    delete nextEntry.url;
  } else {
    const urlRaw = Object.prototype.hasOwnProperty.call(args, "url") ? args.url : existing.url;
    nextEntry.url = attachSafeUrl(urlRaw, "MCP URL");
    delete nextEntry.command;
    delete nextEntry.args;
  }
  if (Object.prototype.hasOwnProperty.call(args, "enabled")) {
    if (typeof args.enabled !== "boolean") throw new AttachCommandError("bad_args", "enabled 必须是布尔值");
    nextEntry.enabled = args.enabled;
  } else if (nextEntry.enabled === undefined) nextEntry.enabled = true;
  if (Object.prototype.hasOwnProperty.call(args, "exposure")) {
    const exp = String(args.exposure || "").trim();
    if (exp) {
      if (!ATTACH_MCP_EXPOSURES.has(exp)) throw new AttachCommandError("bad_args", "exposure 不合法");
      nextEntry.exposure = exp;
    } else delete nextEntry.exposure;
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
      if (!Number.isSafeInteger(t) || t < 100 || t > 600000) throw new AttachCommandError("bad_args", "timeout 需为 100~600000 整数");
      nextEntry.timeout = t;
    }
  }
  if (args.clearEnv === true) delete nextEntry.env;
  else if (Object.prototype.hasOwnProperty.call(args, "env") && args.env != null) nextEntry.env = attachValidateStringMap(args.env, "MCP env");
  if (args.clearHeaders === true) delete nextEntry.headers;
  else if (Object.prototype.hasOwnProperty.call(args, "headers") && args.headers != null) nextEntry.headers = attachValidateStringMap(args.headers, "MCP headers");
  if (originalName !== name) delete servers[originalName];
  servers[name] = nextEntry;
  root.mcpServers = servers;
  attachAtomicWrite0600(mcpPath, root);
  return { ok: true, name };
}

function attachToggleMcpServer(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "toggle_mcp_server 需要对象参数");
  const name = attachSafeId(args.name, "MCP 名称", 120);
  if (typeof args.enabled !== "boolean") throw new AttachCommandError("bad_args", "enabled 必须是布尔值");
  const mcpPath = path.join(agentDir, "mcp.json");
  const data = attachReadJsonObjectFile(mcpPath, "mcp.json").data;
  const servers = attachIsObject(data.mcpServers) ? { ...data.mcpServers } : {};
  if (!attachIsObject(servers[name])) throw new AttachCommandError("not_found", "mcp.json 中不存在该 MCP 服务");
  servers[name] = { ...servers[name], enabled: args.enabled };
  attachAtomicWrite0600(mcpPath, { ...data, mcpServers: servers });
  return { ok: true, name, enabled: args.enabled };
}

function attachDeleteMcpServer(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "delete_mcp_server 需要对象参数");
  const name = attachSafeId(args.name, "MCP 名称", 120);
  const mcpPath = path.join(agentDir, "mcp.json");
  const data = attachReadJsonObjectFile(mcpPath, "mcp.json").data;
  if (!attachIsObject(data.mcpServers) || !Object.prototype.hasOwnProperty.call(data.mcpServers, name)) {
    return { ok: true, name, deleted: false };
  }
  const servers = { ...data.mcpServers };
  delete servers[name];
  attachAtomicWrite0600(mcpPath, { ...data, mcpServers: servers });
  return { ok: true, name, deleted: true };
}

function readPreventSleepPref(agentDir) {
  try {
    const filePath = path.join(agentDir, "remote-prevent-sleep.json");
    if (!fs.existsSync(filePath)) return null;
    const data = attachReadJsonObjectFile(filePath, "remote-prevent-sleep.json").data;
    if (typeof data.enabled === "boolean") return { enabled: data.enabled };
    return null;
  } catch { return null; }
}

function writePreventSleepPref(agentDir, enabled) {
  try {
    attachAtomicWrite0600(path.join(agentDir, "remote-prevent-sleep.json"), { enabled: !!enabled, updatedAt: Date.now() });
    return true;
  } catch { return false; }
}

module.exports = {
  ATTACH_SETTINGS_THINKING_LEVELS,
  ATTACH_SETTINGS_TRUST,
  ATTACH_SETTINGS_DELIVERY,
  ATTACH_SETTINGS_TOP_LEVEL,
  ATTACH_SETTINGS_NULLABLE_FIELDS,
  ATTACH_PACKAGE_FILTER_KEYS,
  ATTACH_SETTINGS_NESTED,
  ATTACH_FORBIDDEN_KEYS,
  ATTACH_SENSITIVE_KEY,
  ATTACH_MCP_TRANSPORTS,
  ATTACH_MCP_EXPOSURES,
  AttachCommandError,
  attachIsObject,
  resolveConfigAgentDir,
  attachReadJsonObjectFile,
  attachAtomicWrite0600,
  attachRedactDeep,
  attachSafeId,
  attachSafeUrl,
  attachRedactUrl,
  attachValidateStringList,
  attachValidateSetting,
  attachSettingsPatchFromArgs,
  attachWriteSettingsPatch,
  attachMaskApiKey,
  attachModelsReadConfig,
  attachLoadPiModule,
  attachProjectRegistryModel,
  attachReadDefaultModel,
  attachReadThinkingSettings,
  attachAvailableThinkingLevels,
  attachGetAvailableModelsFallback,
  attachGetProviderAuthFallback,
  attachUpsertModelProvider,
  attachDeleteModelProvider,
  attachUpsertProviderModel,
  attachUpsertProviderModels,
  attachDeleteProviderModel,
  attachFetchProviderModels,
  ATTACH_BUILTIN_PROVIDER_DEFAULTS,
  attachMcpReadConfigList,
  attachValidateStringMap,
  attachUpsertMcpServer,
  attachToggleMcpServer,
  attachDeleteMcpServer,
  readPreventSleepPref,
  writePreventSleepPref,
};
