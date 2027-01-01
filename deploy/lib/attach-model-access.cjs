"use strict";

// Computer-only access to saved model providers. Never evaluate a shell
// command, refresh OAuth or accept a discovery URL from a remote caller.
const { DATA_LIMITS } = require("./contract.generated.mjs");
const { AttachCommandError, attachIsObject } = require("./config-bridge.cjs");
const fail = code => new AttachCommandError(code, code);
const field = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
const valid = (s, n = 160) => typeof s === "string" && s.length <= n &&
  /^(?!(?:__proto__|constructor|prototype)$)(?!.*[\x00-\x1f\x7f])\S(?:.*\S)?$/.test(s);

const DEFAULTS = {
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

// Pi's installation may have many more provider IDs than the list of
// known discovery endpoints. These providers can still have saved models.
const ENVIRONMENT = {
  "amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK"], "ant-ling": ["ANT_LING_API_KEY"],
  anthropic: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  azure: ["AZURE_OPENAI_API_KEY"], baseten: ["BASETEN_API_KEY"], cerebras: ["CEREBRAS_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN"], "google-vertex": ["GOOGLE_CLOUD_API_KEY"],
  huggingface: ["HF_TOKEN"], "kimi-coding": ["KIMI_API_KEY"], minimax: ["MINIMAX_API_KEY"],
  "minimax-cn": ["MINIMAX_CN_API_KEY"], moonshotai: ["MOONSHOT_API_KEY"],
  "moonshotai-cn": ["MOONSHOT_API_KEY"], nvidia: ["NVIDIA_API_KEY"], opencode: ["OPENCODE_API_KEY"],
  "opencode-go": ["OPENCODE_GO_API_KEY"], "vercel-ai-gateway": ["AI_GATEWAY_API_KEY"],
  zai: ["ZAI_API_KEY"], "zai-coding-cn": ["ZAI_API_KEY"],
};

function checkedUrl(raw) {
  if (!valid(raw, 1000) || !/^https?:\/\//i.test(raw) || /[\s\\?#@$]/.test(raw)) throw fail("bad_args");
  let url;
  try { url = new URL(raw); } catch { throw fail("bad_args"); }
  if (!url.hostname || url.username || url.password) throw fail("bad_args");
  return url;
}

// Paths can contain credentials too. Only display familiar API base paths.
// An editor must preserve a hidden address if the user edits other fields.
function visibleUrl(raw) {
  if (!raw) return;
  try {
    const url = checkedUrl(raw);
    if (raw !== url.origin && raw !== url.href) return;
    if (/^\/(?:api\/|openai\/)?(?:v[0-9]{1,2}(?:beta)?\/?)?$/i.test(url.pathname) ||
        /^\/(?:api|openai)$/i.test(url.pathname)) return raw;
  } catch {}
}

// Only absence can be rechecked without retaining any configuration
// value. A populated environment dependency disables read sharing.
function environmentField(env, name, observe) {
  observe?.(name, Object.hasOwn(env, name));
  return field(env, name);
}

function resolveSetting(raw, env, observe) {
  if (!valid(raw, 16384) || raw.startsWith("!")) return;
  let missing = false;
  const value = raw.replace(/\$(?:([$!])|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, literal, braced, bare) => {
    if (literal) return literal;
    const key = braced ?? bare;
    const resolved = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && environmentField(env, key, observe);
    if (typeof resolved !== "string" || !resolved.trim()) { missing = true; return ""; }
    return resolved;
  });
  if (!missing && valid(value, 16384)) return value;
}

function credential(id, cfg, stored, env, observe) {
  if (stored !== undefined) {
    if (stored?.type === "oauth") {
      const active = !!stored.access && typeof stored.access === "string" &&
        (!Number.isFinite(stored.expires) || stored.expires > Date.now());
      return { source: "oauth", active };
    }
    if (stored?.type !== "api_key") return { source: "unknown" };
  }
  const raw = stored ? stored.key : cfg.apiKey;
  if (raw !== undefined || stored) {
    if (typeof raw !== "string" || !raw.trim()) return { source: "unknown" };
    if (raw.trimStart().startsWith("!")) return { source: "command" };
    const source = raw.includes("$") ? "env" : stored ? "auth" : "models";
    const vars = attachIsObject(stored?.env) ? { ...env, ...stored.env } : env;
    return { source, value: resolveSetting(raw, vars, observe) };
  }
  for (const name of field(ENVIRONMENT, id) || field(DEFAULTS, id)?.envVars || []) {
    const value = environmentField(env, name, observe);
    if (valid(value, 16384)) return { source: "env", value, implicit: true };
  }
  return { source: "none" };
}

function access(id, cfg, stored, env, observe) {
  const builtin = field(DEFAULTS, id);
  const key = credential(id, cfg, stored, env, observe);
  const target = cfg.baseUrl || builtin?.baseUrl;
  const hidden = !visibleUrl(target);
  // A built-in environment credential belongs to the built-in service.
  // A saved override is not permission to forward that credential.
  const foreign = key.implicit && cfg.baseUrl && (!builtin || cfg.baseUrl !== builtin.baseUrl);
  const plain = key.source === "none";
  const headers = Object.create(null);
  let supported = !foreign && (plain || !!key.value);
  if (cfg.headers !== undefined) {
    if (!attachIsObject(cfg.headers) || Object.keys(cfg.headers).length > 32) supported = false;
    else for (const [name, raw] of Object.entries(cfg.headers)) {
      const value = resolveSetting(raw, env, observe);
      if (!value || !/^[A-Za-z0-9_-]+$/.test(name) ||
          /^(?:host|proxy-.*|connection|content-length|transfer-encoding|__proto__|prototype|constructor)$/i.test(name)) {
        supported = false;
        continue;
      }
      headers[name.toLowerCase()] = value;
    }
  }
  const enabled = !!key.value;
  const canDiscover = !!(supported && !hidden && (cfg.baseUrl || key.value));
  const secrets = [key.value, ...Object.values(headers)].filter(Boolean);
  for (const value of Object.values(headers)) {
    if (/^(?:bearer|basic) /i.test(value)) secrets.push(value.slice(value.indexOf(" ") + 1));
  }
  return {
    source: key.source, configured: !!(key.active || (enabled && supported)), canDiscover, target,
    key: key.value, headers, secrets, api: cfg.api || builtin?.api,
    authHeader: cfg.authHeader !== false,
  };
}

function endpoints(id, granted) {
  const { api, key, authHeader } = granted;
  const base = granted.target.replace(/\/+$/, "");
  const headers = { accept: "application/json", ...granted.headers };
  const items = [];
  function add(suffix, protocol, extra = {}) {
    items.push({ url: base + suffix, protocol, headers: { ...headers, ...extra } });
  }
  if (api === "google-generative-ai") {
    if (key) headers["x-goog-api-key"] ??= key;
    add("/models", "google-generative-ai");
    if (!/\/v\d+(?:beta)?$/i.test(base)) add("/v1beta/models", "google-generative-ai");
  } else if (api === "anthropic-messages") {
    headers["anthropic-version"] ??= "2023-06-01";
    if (key) headers["x-api-key"] ??= key;
    add(/\/v1$/i.test(base) ? "/models" : "/v1/models", "anthropic-messages");
  } else {
    if (key && authHeader) headers.authorization ??= "Bearer " + key;
    add("/models", "openai-compatible");
    if (!/\/v1$/i.test(base)) add("/v1/models", "openai-compatible");
    const host = new URL(base);
    if (id === "ollama" || host.port === "11434") {
      items.push({ url: host.origin + "/api/tags", protocol: "ollama", headers });
    }
  }
  return items;
}

async function readBody(response) {
  const limit = 4 * 1024 * 1024;
  const reader = response.body?.getReader();
  if (!reader) throw fail("provider_unavailable");
  let size = 0;
  const chunks = [];
  try {
    if (Number(response.headers.get("content-length")) > limit) throw fail("payload_too_large");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw fail("payload_too_large");
      chunks.push(value);
    }
  } finally { try { await reader.cancel(); } catch {} }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
}

function modelSpecs(raw, granted) {
  const items = Array.isArray(raw) ? raw : raw?.data ?? raw?.models;
  if (!Array.isArray(items)) throw fail("provider_unavailable");
  const safe = value => valid(value) && !granted.secrets.some(secret => value.includes(secret)) &&
    !/https?:\/\/|(?:bearer|basic)\s+|[?&](?:token|key|auth)=/i.test(value);
  const models = new Map();
  for (let item of items) {
    if (typeof item === "string") item = { id: item };
    if (!attachIsObject(item)) continue;
    const name = item.id || item.name || item.model;
    if (typeof name !== "string") continue;
    const id = name.trim().replace(/^models\//, "");
    if (!safe(id) || models.has(id)) continue;
    const row = { id };
    const display = item.display_name ?? item.displayName ?? item.name;
    if (display && display !== id && !/^models\//.test(display) && safe(display)) row.name = display;
    const context = item.context_window ?? item.context_length ?? item.contextWindow ?? item.inputTokenLimit ??
      item.top_provider?.context_length;
    const output = item.max_output_tokens ?? item.max_tokens ?? item.maxTokens ?? item.outputTokenLimit ??
      item.top_provider?.max_completion_tokens;
    if (Number.isSafeInteger(context) && context > 0 && context <= 10000000) row.contextWindow = context;
    if (Number.isSafeInteger(output) && output > 0 && output <= 2000000) row.maxTokens = output;
    const reasoning = item.reasoning ?? item.thinking ?? item.capabilities?.reasoning;
    if (typeof reasoning === "boolean") row.reasoning = reasoning;
    const inputs = item.input ?? item.architecture?.input_modalities ?? (item.capabilities?.vision ? ["text", "image"] : null);
    if (Array.isArray(inputs)) {
      const clean = [...new Set(inputs.filter(x => x === "text" || x === "image"))];
      if (clean.length) row.input = clean;
    }
    models.set(id, row);
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function discover(frame, state, cancellation) {
  const { provider, deviceId } = frame;
  const { revision } = state;
  const entry = state.entries.get(provider);
  if (!entry) throw fail("not_found");
  const granted = entry.access;
  if (!granted.canDiscover) throw fail(granted.source === "none" ? "provider_unavailable" : "credential_locked");
  const saved = new Set((entry.cfg.models || []).map(m => m.id));
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(12000)]);
  try {
    for (const { url, protocol, headers } of endpoints(provider, granted)) {
      if (url.length > 1000) throw fail("provider_unavailable");
      const res = await fetch(url, { method: "GET", headers, redirect: "manual", signal });
      if (!res.ok) {
        try { await res.body?.cancel(); } catch {}
        if (res.status === 401 || res.status === 403) throw fail("provider_denied");
        if (res.status === 404 || res.status === 405) continue;
        throw fail("provider_unavailable");
      }
      const all = modelSpecs(await readBody(res), granted);
      const models = [];
      const existingIds = [];
      let space = DATA_LIMITS.modelBytes - 2048;
      for (const model of all) {
        if (models.length === DATA_LIMITS.modelImport) break;
        const exists = saved.has(model.id);
        space -= Buffer.byteLength(JSON.stringify(model)) + (exists ? Buffer.byteLength(JSON.stringify(model.id)) : 0) + 2;
        if (space < 0) break;
        models.push(model);
        if (exists) existingIds.push(model.id);
      }
      return { deviceId, revision, provider, endpoint: url, protocol, models, totalFound: all.length,
        truncated: models.length < all.length, existingIds };
    }
  } catch (error) {
    if (signal.aborted) throw fail("timeout");
    if (error instanceof AttachCommandError) throw error;
  }
  throw fail("provider_unavailable");
}

module.exports = { valid, checkedUrl, visibleUrl, field, access, discover, fail };
