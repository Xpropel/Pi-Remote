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
const path = require("node:path");
const { editProfileFiles, readProfileDocument, saveProfileProvider, profileKeyInfo, checkProfileRename, profileDiscoveryAccess, fetchProfileList, profileRuntimeOverrides, checkRuntimePatch } = require("./config-io.cjs");
const { pathToFileURL } = require("node:url");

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
const PI_REMOTE_LAUNCHERS = ["hidden", "tmux", "terminal", "console"];
const ATTACH_SETTINGS_NESTED = {
  compaction: new Set(["enabled", "reserveTokens", "keepRecentTokens"]),
  images: new Set(["blockImages", "autoResize"]),
  piRemote: new Set(["idleTimeoutMinutes", "launcher"]),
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
  if (!String(env?.PI_CODING_AGENT_DIR || "").trim() && fallbackDir) return fallbackDir;
  return require("./attach-env.cjs").agentDirectory(env);
}

function attachReadJsonObjectFile(filePath, fileLabel) {
  return readProfileDocument(filePath, fileLabel, fs, AttachCommandError);
}

function attachAtomicWrite0600(filePath, obj) {
  editProfileFiles([filePath], fs, AttachCommandError, tx => tx.write(filePath, obj));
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
  if (typeof raw !== "string") throw new AttachCommandError("bad_args", `${label} must be a string`);
  const text = raw.trim();
  if (!text || text.length > maxLen || /[\u0000-\u001f\u007f]/.test(text) || ATTACH_FORBIDDEN_KEYS.has(text)) {
    throw new AttachCommandError("bad_args", `${label} is invalid`);
  }
  return text;
}

function attachSafeUrl(raw, label) {
  if (typeof raw !== "string") throw new AttachCommandError("bad_args", `${label} must be a string`);
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new AttachCommandError("bad_args", `${label} has an invalid format`);
  }
  let parsed;
  try { parsed = new URL(text); } catch { throw new AttachCommandError("bad_args", `${label} is not a valid URL`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AttachCommandError("bad_args", `${label} only supports http/https`);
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
  if (!Array.isArray(value)) throw new AttachCommandError("bad_args", `Setting ${field} must be an array or null`);
  if (value.length > limit) throw new AttachCommandError("bad_args", `Setting ${field} has too many entries`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const clean = attachSafeId(item, `${field} item`, maxLen);
    if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
  }
  return out;
}

function attachValidateSetting(field, value) {
  switch (field) {
    case "steeringMode":
    case "followUpMode":
      if (typeof value !== "string" || !ATTACH_SETTINGS_DELIVERY.includes(value)) {
        throw new AttachCommandError("bad_args", `Setting ${field} must be one-at-a-time or all`);
      }
      return value;
    case "compaction.enabled":
    case "hideThinkingBlock":
    case "enableInstallTelemetry":
    case "enableSkillCommands":
    case "images.blockImages":
    case "images.autoResize":
      if (typeof value !== "boolean") throw new AttachCommandError("bad_args", `Setting ${field} must be a boolean`);
      return value;
    case "compaction.reserveTokens":
    case "compaction.keepRecentTokens":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new AttachCommandError("bad_args", `Setting ${field} must be a non-negative safe integer`);
      }
      return value;
    case "piRemote.idleTimeoutMinutes":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1440) {
        throw new AttachCommandError("bad_args", `Setting ${field} must be a safe integer between 0 and 1440`);
      }
      return value;
    case "piRemote.launcher":
      if (typeof value !== "string" || !PI_REMOTE_LAUNCHERS.includes(value)) {
        throw new AttachCommandError("bad_args", `Setting ${field} must be one of: ${PI_REMOTE_LAUNCHERS.join(", ")}`);
      }
      return value;
    case "defaultProjectTrust":
      if (typeof value !== "string" || !ATTACH_SETTINGS_TRUST.includes(value)) {
        throw new AttachCommandError("bad_args", "Setting defaultProjectTrust must be ask, always, or never");
      }
      return value;
    case "defaultThinkingLevel":
      if (value === null) return null;
      if (typeof value !== "string" || !ATTACH_SETTINGS_THINKING_LEVELS.includes(value)) {
        throw new AttachCommandError("bad_args", "Setting defaultThinkingLevel is invalid");
      }
      return value;
    case "defaultModel":
    case "defaultProvider":
      return attachSafeId(value, `Setting ${field}`, 200);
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
      if (!Array.isArray(value)) throw new AttachCommandError("bad_args", "Setting packages must be an array or null");
      if (value.length > 200) throw new AttachCommandError("bad_args", "Setting packages has too many entries");
      const out = [];
      const seen = new Set();
      for (const item of value) {
        if (typeof item === "string") {
          const clean = attachSafeId(item, "packages item", 500);
          if (!seen.has(clean)) { seen.add(clean); out.push(clean); }
          continue;
        }
        if (!attachIsObject(item)) throw new AttachCommandError("bad_args", "Setting packages array items must be strings or objects");
        for (const k of Object.keys(item)) {
          if (ATTACH_FORBIDDEN_KEYS.has(k)) throw new AttachCommandError("bad_args", "Setting packages contains a forbidden key");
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
      if (!attachIsObject(value)) throw new AttachCommandError("bad_args", "Setting modelThinkingLevels must be an object or null");
      const out = {};
      const keys = Object.keys(value);
      if (keys.length > 200) throw new AttachCommandError("bad_args", "modelThinkingLevels has too many entries");
      for (const k of keys) {
        const cleanKey = attachSafeId(k, "model key", 200);
        const lvl = value[k];
        if (lvl === null || lvl === undefined) continue;
        if (typeof lvl !== "string" || !ATTACH_SETTINGS_THINKING_LEVELS.includes(lvl)) {
          throw new AttachCommandError("bad_args", "modelThinkingLevels level is invalid");
        }
        out[cleanKey] = lvl;
      }
      return out;
    }
    default:
      throw new AttachCommandError("bad_args", `Setting ${field} is not in the write bridge allowlist`);
  }
}

function attachSettingsPatchFromArgs(args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "settings_set requires an object argument");
  const hasS = Object.prototype.hasOwnProperty.call(args, "settings");
  const hasP = Object.prototype.hasOwnProperty.call(args, "patch");
  if (hasS && hasP) throw new AttachCommandError("bad_args", "settings_set cannot include both settings and patch");
  if (hasS) {
    if (!attachIsObject(args.settings)) throw new AttachCommandError("bad_args", "settings must be an object");
    return args.settings;
  }
  if (hasP) {
    if (!attachIsObject(args.patch)) throw new AttachCommandError("bad_args", "patch must be an object");
    return args.patch;
  }
  return args;
}

function attachWriteSettingsPatch(agentDir, args, env = process.env) {
  const rawPatch = attachSettingsPatchFromArgs(args);
  const keys = Object.keys(rawPatch);
  if (!keys.length) throw new AttachCommandError("bad_args", "settings_set requires at least one setting");
  if (keys.length > 32) throw new AttachCommandError("bad_args", "settings_set has too many settings");
  const flat = Object.create(null);
  const put = (field, val) => {
    if (Object.prototype.hasOwnProperty.call(flat, field)) throw new AttachCommandError("bad_args", `Setting ${field} is duplicated`);
    flat[field] = attachValidateSetting(field, val);
  };
  for (const key of keys) {
    if (ATTACH_FORBIDDEN_KEYS.has(key)) throw new AttachCommandError("bad_args", `Setting ${key} is invalid`);
    if (Object.prototype.hasOwnProperty.call(ATTACH_SETTINGS_NESTED, key)) {
      const sub = rawPatch[key];
      if (!attachIsObject(sub) || !Object.keys(sub).length) throw new AttachCommandError("bad_args", `Setting ${key} must be a non-empty object`);
      for (const sKey of Object.keys(sub)) {
        if (ATTACH_FORBIDDEN_KEYS.has(sKey) || !ATTACH_SETTINGS_NESTED[key].has(sKey)) {
          throw new AttachCommandError("bad_args", `Setting ${key}.${sKey} is not in the write bridge allowlist`);
        }
        put(`${key}.${sKey}`, sub[sKey]);
      }
      continue;
    }
    if (key.includes(".")) {
      const parts = key.split(".");
      if (parts.length !== 2 || !Object.prototype.hasOwnProperty.call(ATTACH_SETTINGS_NESTED, parts[0]) || !ATTACH_SETTINGS_NESTED[parts[0]].has(parts[1])) {
        throw new AttachCommandError("bad_args", `Setting ${key} is not in the write bridge allowlist`);
      }
      put(key, rawPatch[key]);
      continue;
    }
    if (!ATTACH_SETTINGS_TOP_LEVEL.has(key)) throw new AttachCommandError("bad_args", `Setting ${key} is not in the write bridge allowlist`);
    put(key, rawPatch[key]);
  }
  if (Object.prototype.hasOwnProperty.call(flat, "defaultModel") !== Object.prototype.hasOwnProperty.call(flat, "defaultProvider")) {
    throw new AttachCommandError("bad_args", "defaultModel and defaultProvider must be provided together");
  }
  checkRuntimePatch(flat, env, AttachCommandError);
  const filePath = path.join(agentDir, "settings.json");
  return editProfileFiles([filePath], fs, AttachCommandError, tx => {
    const cur = tx.read(filePath, "settings.json").data;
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
        else throw new AttachCommandError("internal", `Existing settings.json field ${parent} is not an object; skipped writing`);
      }
    }
    tx.write(filePath, next);
    const applied = {};
    for (const k of Object.keys(flat)) applied[k] = flat[k];
    return { applied };
  });
}

function attachMaskApiKey(raw, source) {
  if (typeof raw !== "string" || !raw.trim()) return { hasApiKey: false, apiKeySource: "none" };
  const text = raw.trim();
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return { hasApiKey: true, apiKeyHint: text, apiKeySource: "env" };
  if (text.startsWith("!")) return { hasApiKey: true, apiKeyHint: "Resolved via command", apiKeySource: source };
  const tail = text.length >= 8 ? text.slice(-4) : "";
  return { hasApiKey: true, apiKeyHint: tail ? `Configured (****${tail})` : "Configured", apiKeySource: source };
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
    const keyInfo = profileKeyInfo(cfg, authEntry, attachMaskApiKey);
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
        if (typeof m.baseUrl === "string" && m.baseUrl && !/[?#@]/.test(m.baseUrl)) entry.baseUrl = m.baseUrl;
        if (typeof m.reasoning === "boolean") entry.reasoning = m.reasoning;
        if (Array.isArray(m.input)) entry.input = m.input.filter((x) => typeof x === "string");
        if (typeof m.contextWindow === "number") entry.contextWindow = m.contextWindow;
        if (typeof m.maxTokens === "number") entry.maxTokens = m.maxTokens;
        if (attachIsObject(m.headers)) entry.headerKeys = Object.keys(m.headers);
        return entry;
      }) : [],
    };
    if (typeof cfg.name === "string" && cfg.name) row.name = cfg.name;
    if (typeof cfg.baseUrl === "string" && cfg.baseUrl && !/[?#@]/.test(cfg.baseUrl)) row.baseUrl = cfg.baseUrl;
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
    baseUrl: typeof m.baseUrl === "string" && !/[?#@]/.test(m.baseUrl) ? m.baseUrl : undefined,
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
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "upsert_model_provider requires an object argument");
  const id = attachSafeId(args.id, "Provider ID", 120);
  const modelsPath = path.join(agentDir, "models.json");
  const authPath = path.join(agentDir, "auth.json");
  return editProfileFiles([modelsPath, authPath], fs, AttachCommandError, tx => saveProfileProvider({
    tx, id, args, modelsPath, authPath, validateUrl: attachSafeUrl, validateId: attachSafeId,
    builtin: ATTACH_BUILTIN_PROVIDER_DEFAULTS[id.toLowerCase()], ErrorType: AttachCommandError,
  }));
}

function attachDeleteModelProvider(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "delete_model_provider requires an object argument");
  const id = attachSafeId(args.id, "Provider ID", 120);
  const modelsPath = path.join(agentDir, "models.json");
  const authPath = path.join(agentDir, "auth.json");
  return editProfileFiles([modelsPath, authPath], fs, AttachCommandError, tx => {
    const modelsData = tx.read(modelsPath, "models.json").data;
    const authData = tx.read(authPath, "auth.json").data;
    let deleted = false;
    if (attachIsObject(modelsData.providers) && Object.prototype.hasOwnProperty.call(modelsData.providers, id)) {
      const nextProviders = { ...modelsData.providers };
      delete nextProviders[id];
      tx.write(modelsPath, { ...modelsData, providers: nextProviders });
      deleted = true;
    }
    if (Object.prototype.hasOwnProperty.call(authData, id)) {
      const nextAuth = { ...authData };
      delete nextAuth[id];
      tx.write(authPath, nextAuth);
      deleted = true;
    }
    return { ok: true, id, deleted };
  });
}

function attachValidateModelDefinition(rawM) {
  if (!attachIsObject(rawM)) throw new AttachCommandError("bad_args", "model must be an object");
  const model = { id: attachSafeId(rawM.id, "Model ID", 160) };
  if (typeof rawM.name === "string" && rawM.name.trim()) model.name = attachSafeId(rawM.name, "Model name", 160);
  if (typeof rawM.api === "string" && rawM.api.trim()) model.api = attachSafeId(rawM.api, "Model API", 80);
  if (typeof rawM.baseUrl === "string" && rawM.baseUrl.trim()) model.baseUrl = attachSafeUrl(rawM.baseUrl, "Model baseUrl");
  if (typeof rawM.reasoning === "boolean") model.reasoning = rawM.reasoning;
  if (rawM.contextWindow !== undefined && rawM.contextWindow !== null) {
    const cw = Number(rawM.contextWindow);
    if (!Number.isSafeInteger(cw) || cw <= 0 || cw > 10_000_000) throw new AttachCommandError("bad_args", "Invalid contextWindow");
    model.contextWindow = cw;
  }
  if (rawM.maxTokens !== undefined && rawM.maxTokens !== null) {
    const mt = Number(rawM.maxTokens);
    if (!Number.isSafeInteger(mt) || mt <= 0 || mt > 2_000_000) throw new AttachCommandError("bad_args", "Invalid maxTokens");
    model.maxTokens = mt;
  }
  if (Array.isArray(rawM.input)) {
    const mods = rawM.input.filter((x) => x === "text" || x === "image");
    if (mods.length) model.input = [...new Set(mods)];
  }
  return model;
}

function attachUpsertProviderModel(agentDir, args) {
  if (!attachIsObject(args) || !attachIsObject(args.model)) throw new AttachCommandError("bad_args", "Invalid upsert_provider_model arguments");
  const provider = attachSafeId(args.provider, "Provider ID", 120);
  const rawM = args.model;
  const model = attachValidateModelDefinition(rawM);
  const originalId = typeof args.originalId === "string" && args.originalId.trim() ? attachSafeId(args.originalId, "Original model ID", 160) : model.id;
  const modelsPath = path.join(agentDir, "models.json");
  return editProfileFiles([modelsPath], fs, AttachCommandError, tx => {
    const modelsData = { ...tx.read(modelsPath, "models.json").data };
    const providers = attachIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
    const existingProvider = attachIsObject(providers[provider]) ? { ...providers[provider] } : {};
    const list = Array.isArray(existingProvider.models) ? existingProvider.models.map((m) => ({ ...m })) : [];
    const idx = list.findIndex((m) => m && m.id === originalId);
    if (originalId !== model.id) {
      checkProfileRename(idx >= 0, list.some(m => m.id === model.id), AttachCommandError);
    }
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
    tx.write(modelsPath, modelsData);
    return { ok: true, provider, modelId: model.id };
  });
}

function attachUpsertProviderModels(agentDir, args) {
  if (!attachIsObject(args) || !Array.isArray(args.models) || args.models.length === 0) {
    throw new AttachCommandError("bad_args", "upsert_provider_models requires provider and a non-empty models array");
  }
  if (args.models.length > 200) throw new AttachCommandError("bad_args", "You can batch-import up to 200 models at a time");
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
  return editProfileFiles([modelsPath], fs, AttachCommandError, tx => {
    const modelsData = { ...tx.read(modelsPath, "models.json").data };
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
    tx.write(modelsPath, modelsData);
    return { ok: true, provider, added, existing, total: list.length };
  });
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
  atlascloud: { baseUrl: "https://api.atlascloud.ai/v1", api: "openai-completions", envVars: ["ATLASCLOUD_API_KEY"] },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", envVars: [] },
};

const FETCH_PROVIDER_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const FETCH_PROVIDER_MODELS_MAX_ITEMS = 500;
const FETCH_PROVIDER_MODELS_TIMEOUT_MS = 12000;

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
        throw new AttachCommandError("internal", "Upstream model list response is too large (exceeds 4 MB)");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new AttachCommandError("internal", "Upstream model list response is too large (exceeds 4 MB)");
  }
  return text;
}

async function attachFetchProviderModels(agentDir, args, opts = {}) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "fetch_provider_models requires an object argument");
  const provider = attachSafeId(args.provider ?? args.id, "Provider ID", 120);
  const env = opts.env || process.env;
  const fetchImpl = opts.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new AttachCommandError("internal", "The current Node runtime does not support fetch");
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
    throw new AttachCommandError("bad_args", "This provider has no Base URL configured. Configure the Base URL before fetching models.");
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

  const { apiKey, customHeaders } = profileDiscoveryAccess({
    cfg, authEntry, args, builtin, baseUrl, env, ErrorType: AttachCommandError,
  });

  const useAuthHeader = typeof args.authHeader === "boolean"
    ? args.authHeader
    : typeof cfg.authHeader === "boolean"
      ? cfg.authHeader
      : true;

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
      res = await fetchProfileList(fetchImpl, cand, ac.signal, AttachCommandError);
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof AttachCommandError) throw e;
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
      const text = await attachReadResponseTextCapped(res, FETCH_PROVIDER_MODELS_MAX_BYTES);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        gotNonJson = true;
        lastErrorMsg = "Provider returned a non-JSON response. Check whether the Base URL points to the API root.";
        continue;
      }
      const parsed = attachParseFetchedModelList(json, cand.protocol);
      if (!parsed) {
        lastErrorMsg = "Provider returned an unrecognized model list format";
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
      if (res?.body && !res.bodyUsed) {
        try { await res.body.cancel(); } catch { /* response was already closed */ }
      }
    }
  }
  if (lastStatus === 401 || lastStatus === 403) {
    throw new AttachCommandError("auth_failed", lastErrorMsg);
  }
  if (lastStatus === 404 || lastStatus === 405) {
    throw new AttachCommandError("unsupported", lastErrorMsg);
  }
  throw new AttachCommandError(gotNonJson ? "bad_args" : "internal", lastErrorMsg || "Failed to fetch provider models");
}

function attachDeleteProviderModel(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "delete_provider_model requires an object argument");
  const provider = attachSafeId(args.provider, "Provider ID", 120);
  const modelId = attachSafeId(args.modelId, "Model ID", 160);
  const modelsPath = path.join(agentDir, "models.json");
  return editProfileFiles([modelsPath], fs, AttachCommandError, tx => {
    const modelsData = tx.read(modelsPath, "models.json").data;
    const providers = attachIsObject(modelsData.providers) ? modelsData.providers : null;
    if (!providers || !attachIsObject(providers[provider]) || !Array.isArray(providers[provider].models)) {
      return { ok: true, provider, modelId, deleted: false };
    }
    const after = providers[provider].models.filter((m) => !m || m.id !== modelId);
    if (after.length === providers[provider].models.length) return { ok: true, provider, modelId, deleted: false };
    tx.write(modelsPath, { ...modelsData, providers: { ...providers, [provider]: { ...providers[provider], models: after } } });
    return { ok: true, provider, modelId, deleted: true };
  });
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
  if (!attachIsObject(raw)) throw new AttachCommandError("bad_args", `${label} must be an object`);
  const keys = Object.keys(raw);
  if (keys.length > 64) throw new AttachCommandError("bad_args", `${label} has too many keys`);
  const out = {};
  for (const k of keys) {
    const cleanKey = attachSafeId(k, `${label} key`, 120);
    const val = raw[k];
    if (typeof val !== "string" || val.length > 2000 || /[\u0000-\u001f\u007f]/.test(val)) {
      throw new AttachCommandError("bad_args", `${label} has an invalid value`);
    }
    out[cleanKey] = val;
  }
  return out;
}

function attachUpsertMcpServer(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "upsert_mcp_server requires an object argument");
  const name = attachSafeId(args.name, "MCP name", 120);
  const originalName = typeof args.originalName === "string" && args.originalName.trim() ? attachSafeId(args.originalName, "Original MCP name", 120) : name;
  const mcpPath = path.join(agentDir, "mcp.json");
  return editProfileFiles([mcpPath], fs, AttachCommandError, tx => {
    const root = { ...tx.read(mcpPath, "mcp.json").data };
    const servers = attachIsObject(root.mcpServers) ? { ...root.mcpServers } : {};
    if (originalName !== name) {
      checkProfileRename(Object.hasOwn(servers, originalName), Object.hasOwn(servers, name), AttachCommandError);
    }
    const existing = attachIsObject(servers[originalName]) ? { ...servers[originalName] } : {};
    let transport = typeof args.transport === "string" ? args.transport.trim().toLowerCase() : "";
    if (!transport) transport = args.url ? "http" : args.command ? "stdio" : (existing.url ? "http" : "stdio");
    if (!ATTACH_MCP_TRANSPORTS.has(transport)) throw new AttachCommandError("bad_args", "MCP transport must be stdio, http, or sse");
    const nextEntry = { ...existing, transport };
    if (transport === "stdio") {
      const cmd = Object.prototype.hasOwnProperty.call(args, "command") ? args.command : existing.command;
      if (typeof cmd !== "string" || !cmd.trim() || cmd.trim().length > 500 || /[\u0000-\u001f\u007f]/.test(cmd)) {
        throw new AttachCommandError("bad_args", "stdio MCP servers require a valid command");
      }
      nextEntry.command = cmd.trim();
      if (Object.prototype.hasOwnProperty.call(args, "args")) {
        if (Array.isArray(args.args)) {
          nextEntry.args = args.args.slice(0, 64).map((a) => {
            if (typeof a !== "string" || a.length > 1000 || /[\u0000-\u001f\u007f]/.test(a)) throw new AttachCommandError("bad_args", "Invalid MCP args");
            return a;
          });
        } else if (args.args == null) delete nextEntry.args;
        else throw new AttachCommandError("bad_args", "MCP args must be an array of strings");
      }
      delete nextEntry.url;
    } else {
      const urlRaw = Object.prototype.hasOwnProperty.call(args, "url") ? args.url : existing.url;
      nextEntry.url = attachSafeUrl(urlRaw, "MCP URL");
      delete nextEntry.command;
      delete nextEntry.args;
    }
    if (Object.prototype.hasOwnProperty.call(args, "enabled")) {
      if (typeof args.enabled !== "boolean") throw new AttachCommandError("bad_args", "enabled must be a boolean");
      nextEntry.enabled = args.enabled;
    } else if (nextEntry.enabled === undefined) nextEntry.enabled = true;
    if (Object.prototype.hasOwnProperty.call(args, "exposure")) {
      const exp = String(args.exposure || "").trim();
      if (exp) {
        if (!ATTACH_MCP_EXPOSURES.has(exp)) throw new AttachCommandError("bad_args", "Invalid exposure");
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
        if (!Number.isSafeInteger(t) || t < 100 || t > 600000) throw new AttachCommandError("bad_args", "timeout must be an integer between 100 and 600000");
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
    tx.write(mcpPath, root);
    return { ok: true, name };
  });
}

function attachToggleMcpServer(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "toggle_mcp_server requires an object argument");
  const name = attachSafeId(args.name, "MCP name", 120);
  if (typeof args.enabled !== "boolean") throw new AttachCommandError("bad_args", "enabled must be a boolean");
  const mcpPath = path.join(agentDir, "mcp.json");
  return editProfileFiles([mcpPath], fs, AttachCommandError, tx => {
    const data = tx.read(mcpPath, "mcp.json").data;
    const servers = attachIsObject(data.mcpServers) ? { ...data.mcpServers } : {};
    if (!attachIsObject(servers[name])) throw new AttachCommandError("not_found", "This MCP server does not exist in mcp.json");
    servers[name] = { ...servers[name], enabled: args.enabled };
    tx.write(mcpPath, { ...data, mcpServers: servers });
    return { ok: true, name, enabled: args.enabled };
  });
}

function attachDeleteMcpServer(agentDir, args) {
  if (!attachIsObject(args)) throw new AttachCommandError("bad_args", "delete_mcp_server requires an object argument");
  const name = attachSafeId(args.name, "MCP name", 120);
  const mcpPath = path.join(agentDir, "mcp.json");
  return editProfileFiles([mcpPath], fs, AttachCommandError, tx => {
    const data = tx.read(mcpPath, "mcp.json").data;
    if (!attachIsObject(data.mcpServers) || !Object.prototype.hasOwnProperty.call(data.mcpServers, name)) {
      return { ok: true, name, deleted: false };
    }
    const servers = { ...data.mcpServers };
    delete servers[name];
    tx.write(mcpPath, { ...data, mcpServers: servers });
    return { ok: true, name, deleted: true };
  });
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
  profileRuntimeOverrides,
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
