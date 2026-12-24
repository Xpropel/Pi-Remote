"use strict";
/**
 * Speech-to-text (STT) relay layer: unified HTTP API and per-account provider config for Web / iOS / Android.
 *
 * Design notes:
 * - API keys live only on the relay (data/accounts/<account>/stt.json, mode 0600, atomic write); clients never see raw keys.
 * - Audio streams in memory directly to the upstream STT provider without persisting to disk or chat storage.
 * - Ships with two built-in providers (Alibaba Cloud Bailian / DashScope and DeepSeek Voice) plus custom providers
 *   (OpenAI Whisper compatible, DashScope Chat Audio, and DeepSeek ASR).
 * - `/api/stt/transcribe` accepts raw binary (audio/wav, etc.), JSON (audioBase64), and multipart/form-data (`file` field).
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { safeKey } = require("./index");
const { log, safeEqual } = require("./util");

const STT_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB (aligned with DeepSeek ASR cap; ~256s of 16kHz PCM WAV)
const STT_MAX_DURATION_SEC = 120;
const STT_MAX_JSON_BODY_BYTES = 12 * 1024 * 1024; // ~1.34x base64 overhead, leaving room for 8 MiB audio
const STT_MAX_CONFIG_BODY_BYTES = 64 * 1024;
const STT_MAX_PROVIDERS = 20;
const STT_UPSTREAM_TIMEOUT_MS = 30_000;
const STT_RATE_LIMIT_MAX = 30;
const STT_RATE_LIMIT_WINDOW_MS = 60_000;
const STT_RATE_SOURCES_MAX = 1000;

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const DEFAULT_OMNI_TRANSCRIBE_PROMPT =
  "Transcribe this audio accurately. Output only the transcribed text itself, preserving technical terms and punctuation, with no explanations, prefixes, or quotes.";

const STT_PROTOCOLS = Object.freeze([
  Object.freeze({
    id: "dashscope_chat_audio",
    label: "Alibaba Cloud DashScope / Chat Audio",
    endpointHint: "/chat/completions",
  }),
  Object.freeze({
    id: "deepseek_asr",
    label: "DeepSeek ASR",
    endpointHint: "/tools/asr",
  }),
  Object.freeze({
    id: "openai_whisper",
    label: "OpenAI Whisper compatible",
    endpointHint: "/audio/transcriptions",
  }),
]);

const STT_PROTOCOL_IDS = new Set(STT_PROTOCOLS.map((p) => p.id));

const BUILTIN_STT_PROVIDERS = Object.freeze([
  Object.freeze({
    id: "dashscope",
    name: "Alibaba Cloud Bailian",
    protocol: "dashscope_chat_audio",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.8-omni-flash",
    models: Object.freeze(["qwen3.8-omni-flash", "qwen3-asr-flash"]),
    prompt: "",
    builtin: true,
  }),
  Object.freeze({
    id: "deepseek",
    name: "DeepSeek Voice",
    protocol: "deepseek_asr",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-asr",
    models: Object.freeze(["deepseek-asr"]),
    prompt: "",
    builtin: true,
  }),
]);

const BUILTIN_MAP = new Map(BUILTIN_STT_PROVIDERS.map((p) => [p.id, p]));

function maskApiKey(key) {
  const s = typeof key === "string" ? key.trim() : "";
  if (!s) return null;
  if (s.length <= 10) return "••••";
  return `${s.slice(0, 6)}…${s.slice(-3)}`;
}

function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h === "127.0.0.1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function isBlockedMetadataHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "0.0.0.0" || h === "::" || h === "metadata.google.internal" || h === "metadata.goog") return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^fe80:/i.test(h)) return true;
  return false;
}

/**
 * Validate and normalize an upstream endpoint URL (SSRF guard: block metadata hosts, disallow embedded credentials,
 * and restrict http:// to loopback addresses).
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
function normalizeSttBaseUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { ok: false, error: "Endpoint URL cannot be empty" };
  if (/[\u0000-\u001f\u007f\s]/.test(text)) return { ok: false, error: "Endpoint URL cannot contain spaces or control characters" };
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: "Endpoint URL is not a valid URL" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Endpoint URL cannot contain a username or password" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "Endpoint URL only supports https:// (self-hosted local endpoints support http://127.0.0.1 or http://localhost)" };
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    return { ok: false, error: "Access to this target host address is not allowed" };
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, error: "Remote endpoints must use https:// (http:// is only allowed for loopback addresses)" };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${parsed.origin}${cleanPath}` };
}

function cleanStringList(list, fallback = []) {
  if (!Array.isArray(list)) return [...fallback];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > 120 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

function fsyncFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r+");
    fs.fsyncSync(fd);
    return true;
  } catch (err) {
    log("stt config fsync failed:", file, err && err.message ? err.message : String(err));
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function envFallbackKeyFor(id, env = process.env) {
  if (!env) return "";
  if (id === "dashscope") return String(env.PI_REMOTE_STT_DASHSCOPE_KEY || env.DASHSCOPE_API_KEY || "").trim();
  if (id === "deepseek") return String(env.PI_REMOTE_STT_DEEPSEEK_KEY || "").trim();
  return "";
}

/**
 * Per-account STT configuration persistence (data/accounts/<safeKey(accountId)>/stt.json).
 */
class SttStore {
  constructor(accountsDir, options = {}) {
    this.dir = accountsDir;
    this.env = options.env || process.env;
    this.cache = new Map();
  }

  _file(accountId) {
    return path.join(this.dir, safeKey(accountId), "stt.json");
  }

  _emptyRaw() {
    return { version: 1, activeProviderId: "", providers: {}, updatedAt: 0 };
  }

  _readRaw(accountId) {
    if (this.cache.has(accountId)) return this.cache.get(accountId);
    const file = this._file(accountId);
    let loaded = this._emptyRaw();
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") {
        const providers = {};
        if (raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)) {
          for (const [key, entry] of Object.entries(raw.providers)) {
            if (!PROVIDER_ID_RE.test(key) || !entry || typeof entry !== "object") continue;
            providers[key] = { ...entry, id: key };
          }
        }
        loaded = {
          version: 1,
          activeProviderId: typeof raw.activeProviderId === "string" ? raw.activeProviderId.trim() : "",
          providers,
          updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
        };
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        log("stt config read failed; falling back to defaults:", file, err && err.message ? err.message : String(err));
      }
    }
    this.cache.set(accountId, loaded);
    return loaded;
  }

  _writeRaw(accountId, record) {
    const file = this._file(accountId);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    fsyncFile(tmp);
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
    this.cache.set(accountId, record);
  }

  /**
   * Merge built-in providers, persisted settings, and env fallback keys (never exposed externally).
   */
  resolveAccount(accountId) {
    const raw = this._readRaw(accountId);
    const list = [];
    const seen = new Set();

    for (const def of BUILTIN_STT_PROVIDERS) {
      const saved = raw.providers[def.id] || {};
      const storedKey = typeof saved.apiKey === "string" ? saved.apiKey.trim() : "";
      const baseCheck = typeof saved.baseUrl === "string" && saved.baseUrl.trim() ? normalizeSttBaseUrl(saved.baseUrl) : null;
      const baseUrl = baseCheck && baseCheck.ok ? baseCheck.url : def.baseUrl;
      // Only fall back to env keys when the effective baseUrl matches the built-in default endpoint.
      const envKey = !storedKey && baseUrl === def.baseUrl ? envFallbackKeyFor(def.id, this.env) : "";
      const apiKey = storedKey || envKey;
      const keySource = storedKey ? "config" : envKey ? "env" : null;
      const model = typeof saved.model === "string" && saved.model.trim() ? saved.model.trim() : def.model;
      const models = cleanStringList(saved.models, def.models);
      if (model && !models.includes(model)) models.unshift(model);
      list.push({
        id: def.id,
        name: typeof saved.name === "string" && saved.name.trim() ? saved.name.trim().slice(0, 60) : def.name,
        protocol: STT_PROTOCOL_IDS.has(saved.protocol) ? saved.protocol : def.protocol,
        baseUrl,
        model,
        models,
        prompt: typeof saved.prompt === "string" ? saved.prompt.slice(0, 500) : "",
        builtin: true,
        apiKey,
        keySource,
      });
      seen.add(def.id);
    }

    const customIds = Object.keys(raw.providers)
      .filter((id) => !seen.has(id))
      .sort();
    for (const id of customIds) {
      const saved = raw.providers[id];
      if (!saved) continue;
      const baseCheck = normalizeSttBaseUrl(saved.baseUrl);
      if (!baseCheck.ok) continue;
      const protocol = STT_PROTOCOL_IDS.has(saved.protocol) ? saved.protocol : "openai_whisper";
      const model = typeof saved.model === "string" ? saved.model.trim() : "";
      const models = cleanStringList(saved.models, model ? [model] : []);
      if (model && !models.includes(model)) models.unshift(model);
      const apiKey = typeof saved.apiKey === "string" ? saved.apiKey.trim() : "";
      list.push({
        id,
        name: typeof saved.name === "string" && saved.name.trim() ? saved.name.trim().slice(0, 60) : id,
        protocol,
        baseUrl: baseCheck.url,
        model,
        models,
        prompt: typeof saved.prompt === "string" ? saved.prompt.slice(0, 500) : "",
        builtin: false,
        apiKey,
        keySource: apiKey ? "config" : null,
      });
    }

    const byId = new Map(list.map((p) => [p.id, p]));
    const envActive = String((this.env && this.env.PI_REMOTE_STT_PROVIDER) || "").trim();
    const explicitId = raw.activeProviderId && byId.has(raw.activeProviderId)
      ? raw.activeProviderId
      : envActive && byId.has(envActive)
        ? envActive
        : "";
    const firstConfigured = list.find((p) => Boolean(p.apiKey));
    const activeProvider =
      (explicitId && byId.get(explicitId) && byId.get(explicitId).apiKey ? byId.get(explicitId) : null) ||
      firstConfigured ||
      (explicitId ? byId.get(explicitId) : null) ||
      list[0] ||
      null;

    return {
      configured: Boolean(firstConfigured),
      activeProviderId: activeProvider ? activeProvider.id : "",
      selectedProviderId: explicitId || (activeProvider ? activeProvider.id : ""),
      updatedAt: raw.updatedAt || 0,
      providers: list,
      byId,
    };
  }

  publicConfig(accountId) {
    const resolved = this.resolveAccount(accountId);
    return {
      configured: resolved.configured,
      activeProviderId: resolved.activeProviderId,
      maxBytes: STT_MAX_BYTES,
      maxDurationSec: STT_MAX_DURATION_SEC,
      protocols: STT_PROTOCOLS,
      updatedAt: resolved.updatedAt,
      providers: resolved.providers.map((p) => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        model: p.model,
        models: p.models,
        prompt: p.prompt,
        builtin: p.builtin,
        hasApiKey: Boolean(p.apiKey),
        apiKeyHint: maskApiKey(p.apiKey),
        keySource: p.keySource,
      })),
    };
  }

  setActiveProvider(accountId, providerId) {
    const id = typeof providerId === "string" ? providerId.trim() : "";
    const resolved = this.resolveAccount(accountId);
    if (id && !resolved.byId.has(id)) {
      return { ok: false, error: `Unknown speech provider: ${id}` };
    }
    const raw = this._readRaw(accountId);
    const next = {
      ...raw,
      providers: { ...raw.providers },
      activeProviderId: id,
      updatedAt: Date.now(),
    };
    this._writeRaw(accountId, next);
    return { ok: true, config: this.publicConfig(accountId) };
  }

  upsertProvider(accountId, input, opts = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, error: "Invalid provider configuration format" };
    }
    const rawId = typeof input.id === "string" ? input.id.trim().toLowerCase() : "";
    if (!PROVIDER_ID_RE.test(rawId)) {
      return { ok: false, error: "Provider ID must start with a lowercase letter or digit and contain only lowercase letters, digits, '-', and '_' (1-48 chars)" };
    }
    const builtin = BUILTIN_MAP.get(rawId) || null;
    const raw = this._readRaw(accountId);
    const existing = raw.providers[rawId] || null;

    if (!builtin && !existing) {
      const customCount = Object.keys(raw.providers).filter((k) => !BUILTIN_MAP.has(k)).length;
      if (customCount >= STT_MAX_PROVIDERS) {
        return { ok: false, error: `Up to ${STT_MAX_PROVIDERS} custom speech providers are supported` };
      }
    }

    const name = typeof input.name === "string" && input.name.trim()
      ? input.name.trim().slice(0, 60)
      : (existing && existing.name) || (builtin ? builtin.name : rawId);

    const protocolRaw = typeof input.protocol === "string" && input.protocol.trim()
      ? input.protocol.trim()
      : (existing && existing.protocol) || (builtin ? builtin.protocol : "openai_whisper");
    if (!STT_PROTOCOL_IDS.has(protocolRaw)) {
      return { ok: false, error: `Unsupported speech recognition protocol: ${protocolRaw}` };
    }

    const baseUrlCandidate = typeof input.baseUrl === "string" && input.baseUrl.trim()
      ? input.baseUrl.trim()
      : (existing && existing.baseUrl) || (builtin ? builtin.baseUrl : "");
    const baseCheck = normalizeSttBaseUrl(baseUrlCandidate);
    if (!baseCheck.ok) return { ok: false, error: baseCheck.error };

    const model = typeof input.model === "string"
      ? input.model.trim().slice(0, 120)
      : (existing && existing.model) || (builtin ? builtin.model : "");
    if (!model && protocolRaw !== "deepseek_asr") {
      return { ok: false, error: "Enter the speech recognition model name" };
    }

    const prompt = typeof input.prompt === "string"
      ? input.prompt.trim().slice(0, 500)
      : (existing && typeof existing.prompt === "string" ? existing.prompt : "");

    const models = input.models !== undefined
      ? cleanStringList(input.models, builtin ? builtin.models : model ? [model] : [])
      : cleanStringList(existing && existing.models, builtin ? builtin.models : model ? [model] : []);
    if (model && !models.includes(model)) models.unshift(model);

    const hasSuppliedKey = typeof input.apiKey === "string" && Boolean(input.apiKey.trim());
    const previousBaseCheck = existing && typeof existing.baseUrl === "string" && existing.baseUrl.trim()
      ? normalizeSttBaseUrl(existing.baseUrl)
      : null;
    const previousBaseUrl = previousBaseCheck && previousBaseCheck.ok
      ? previousBaseCheck.url
      : (builtin ? builtin.baseUrl : "");
    const existingKey = existing && typeof existing.apiKey === "string" ? existing.apiKey.trim() : "";
    if (existingKey && baseCheck.url !== previousBaseUrl && !hasSuppliedKey && input.clearApiKey !== true) {
      return { ok: false, error: "Provide a new apiKey or set clearApiKey: true when changing baseUrl" };
    }

    let apiKey = existing && typeof existing.apiKey === "string" ? existing.apiKey : "";
    if (input.clearApiKey === true) {
      apiKey = "";
    } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      const cleaned = input.apiKey.trim();
      if (/[\r\n\u0000-\u001f\u007f]/.test(cleaned)) {
        return { ok: false, error: "API key cannot contain newlines or control characters" };
      }
      if (cleaned.length > 512) {
        return { ok: false, error: "API key is too long" };
      }
      apiKey = cleaned;
    }

    const entry = {
      id: rawId,
      name,
      protocol: protocolRaw,
      baseUrl: baseCheck.url,
      model: model || (protocolRaw === "deepseek_asr" ? "deepseek-asr" : ""),
      models,
      prompt,
      builtin: Boolean(builtin),
      ...(apiKey ? { apiKey } : {}),
    };

    const nextProviders = { ...raw.providers, [rawId]: entry };
    let nextActive = raw.activeProviderId;
    if (opts.setActive === true) {
      nextActive = rawId;
    } else if (!nextActive && apiKey) {
      nextActive = rawId;
    }

    this._writeRaw(accountId, {
      version: 1,
      activeProviderId: nextActive,
      providers: nextProviders,
      updatedAt: Date.now(),
    });
    return { ok: true, config: this.publicConfig(accountId) };
  }

  deleteProvider(accountId, providerId) {
    const id = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
    if (!PROVIDER_ID_RE.test(id)) return { ok: false, error: "Invalid provider ID" };
    const raw = this._readRaw(accountId);
    const builtin = BUILTIN_MAP.get(id) || null;
    const nextProviders = { ...raw.providers };

    if (builtin) {
      // Deleting a built-in provider clears its saved API key and restores defaults
      delete nextProviders[id];
    } else {
      if (!nextProviders[id]) return { ok: false, error: `Custom provider not found: ${id}` };
      delete nextProviders[id];
    }

    let nextActive = raw.activeProviderId;
    if (nextActive === id && !builtin) {
      nextActive = "";
    }
    this._writeRaw(accountId, {
      version: 1,
      activeProviderId: nextActive,
      providers: nextProviders,
      updatedAt: Date.now(),
    });
    return { ok: true, config: this.publicConfig(accountId) };
  }
}

/* ---------------- Audio format sniffing and WAV test sample ---------------- */

function detectAudioInfo(mimeRaw, buffer, filename = "") {
  const mime = String(mimeRaw || "").split(";")[0].trim().toLowerCase();
  const ext = path.extname(String(filename || "")).toLowerCase();

  if (mime === "audio/wav" || mime === "audio/wave" || mime === "audio/x-wav" || ext === ".wav") {
    return { format: "wav", mime: "audio/wav", ext: "wav" };
  }
  if (mime === "audio/ogg" || mime === "audio/opus" || ext === ".ogg" || ext === ".opus") {
    return { format: "ogg", mime: "audio/ogg", ext: "ogg" };
  }
  if (mime === "audio/webm" || ext === ".webm") {
    return { format: "webm", mime: "audio/webm", ext: "webm" };
  }
  if (mime === "audio/mp4" || mime === "audio/m4a" || mime === "audio/x-m4a" || mime === "audio/aac" || ext === ".m4a" || ext === ".mp4") {
    return { format: "mp4", mime: "audio/mp4", ext: "m4a" };
  }
  if (mime === "audio/mpeg" || mime === "audio/mp3" || ext === ".mp3") {
    return { format: "mp3", mime: "audio/mpeg", ext: "mp3" };
  }
  if (mime === "audio/flac" || ext === ".flac") {
    return { format: "flac", mime: "audio/flac", ext: "flac" };
  }

  // Magic-byte sniffing (fallback for application/octet-stream)
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer.slice(0, 4).toString("ascii") === "RIFF" && buffer.slice(8, 12).toString("ascii") === "WAVE") {
      return { format: "wav", mime: "audio/wav", ext: "wav" };
    }
    if (buffer.slice(0, 4).toString("ascii") === "OggS") {
      return { format: "ogg", mime: "audio/ogg", ext: "ogg" };
    }
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
      return { format: "webm", mime: "audio/webm", ext: "webm" };
    }
    if (buffer.slice(4, 8).toString("ascii") === "ftyp") {
      return { format: "mp4", mime: "audio/mp4", ext: "m4a" };
    }
    if (buffer.slice(0, 4).toString("ascii") === "fLaC") {
      return { format: "flac", mime: "audio/flac", ext: "flac" };
    }
    if ((buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) {
      return { format: "mp3", mime: "audio/mpeg", ext: "mp3" };
    }
  }
  return null;
}

/**
 * Generate a 0.6s 16kHz 16-bit mono PCM WAV (~19 KB) in pure Node for /api/stt/test connectivity checks.
 */
function createTestWavBuffer(durationSec = 0.6, sampleRate = 16000) {
  const numSamples = Math.max(1600, Math.floor(sampleRate * durationSec));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  // Soft tone with fade-in/out so endpoints that reject all-zero silence still accept it
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const env = Math.sin(Math.PI * Math.min(1, i / numSamples));
    const sample = Math.round(Math.sin(2 * Math.PI * 440 * t) * 1200 * env);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function shortIsoLanguage(lang) {
  const s = String(lang || "").trim().toLowerCase();
  if (!s) return "";
  const primary = s.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(primary) ? primary : "";
}

function redactSecretText(text, apiKey = "") {
  let out = String(text || "");
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (key.length >= 6) {
    out = out.split(key).join("[redacted]");
  }
  return out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9._-]{8,}/gi, "[redacted]");
}

function assertNoUpstreamRedirect(res) {
  if (res && res.status >= 300 && res.status < 400) {
    const err = new Error(`Upstream speech endpoint returned HTTP ${res.status} redirect, which is not followed`);
    err.statusCode = 502;
    err.upstreamStatus = res.status;
    err.code = "upstream_redirect";
    throw err;
  }
}

function extractUpstreamError(status, bodyText, apiKey = "") {
  let msg = "";
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
        msg = parsed.error.message;
      } else if (typeof parsed.error === "string") {
        msg = parsed.error;
      } else if (typeof parsed.message === "string") {
        msg = parsed.message;
      } else if (typeof parsed.detail === "string") {
        msg = parsed.detail;
      }
    }
  } catch {
    msg = String(bodyText || "").trim();
  }
  msg = redactSecretText(msg, apiKey).replace(/\s+/g, " ").trim().slice(0, 260);
  if (status === 401 || status === 403) {
    return msg ? `Upstream authentication failed (HTTP ${status}): ${msg}` : `Upstream API key is invalid or unauthorized (HTTP ${status})`;
  }
  return msg ? `Upstream recognition failed (HTTP ${status}): ${msg}` : `Upstream recognition failed (HTTP ${status})`;
}

function extractChatContentText(payload) {
  const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

/**
 * Call the upstream speech-to-text endpoint (supports three standard protocols).
 */
async function transcribeWithProvider({
  provider,
  audioBuffer,
  audioInfo,
  modelOverride,
  language,
  promptOverride,
  timeoutMs = STT_UPSTREAM_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
}) {
  if (!provider) {
    const err = new Error("No speech recognition provider configured");
    err.statusCode = 503;
    err.code = "stt_not_configured";
    throw err;
  }
  if (!provider.apiKey) {
    const err = new Error(`Speech recognition provider "${provider.name}" has no API key configured`);
    err.statusCode = 503;
    err.code = "stt_key_missing";
    throw err;
  }
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    const err = new Error("Audio data is empty");
    err.statusCode = 400;
    err.code = "empty_audio";
    throw err;
  }
  if (!audioInfo) {
    const err = new Error("Unsupported audio format (supported: wav / ogg / webm / mp4 / m4a / mp3 / flac)");
    err.statusCode = 400;
    err.code = "unsupported_audio_format";
    throw err;
  }

  const baseCheck = normalizeSttBaseUrl(provider.baseUrl);
  if (!baseCheck.ok) {
    const err = new Error(baseCheck.error);
    err.statusCode = 400;
    err.code = "invalid_base_url";
    throw err;
  }
  const baseUrl = baseCheck.url;
  const model = (typeof modelOverride === "string" && modelOverride.trim()) || provider.model || "";
  const prompt = (typeof promptOverride === "string" && promptOverride.trim()) || provider.prompt || "";
  const lang = shortIsoLanguage(language);

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  try {
    if (provider.protocol === "dashscope_chat_audio") {
      if (!model) {
        const err = new Error("Please specify an Alibaba Cloud Bailian speech model name");
        err.statusCode = 400;
        err.code = "missing_model";
        throw err;
      }
      const dataUri = `data:${audioInfo.mime};base64,${audioBuffer.toString("base64")}`;
      const isPureAsr = /(?:^|[-_/])asr(?:[-_/]|$)/i.test(model);
      let body;
      if (isPureAsr) {
        const messages = [];
        if (prompt) messages.push({ role: "system", content: [{ type: "text", text: prompt }] });
        messages.push({
          role: "user",
          content: [{ type: "input_audio", input_audio: { data: dataUri } }],
        });
        const asrOptions = { enable_itn: true };
        if (lang) asrOptions.language = lang;
        body = { model, messages, asr_options: asrOptions };
      } else {
        body = {
          model,
          modalities: ["text"],
          messages: [
            {
              role: "user",
              content: [
                { type: "input_audio", input_audio: { data: dataUri, format: audioInfo.format } },
                { type: "text", text: prompt || DEFAULT_OMNI_TRANSCRIBE_PROMPT },
              ],
            },
          ],
        };
      }

      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      assertNoUpstreamRedirect(res);
      const rawText = await res.text();
      if (!res.ok) {
        const err = new Error(extractUpstreamError(res.status, rawText, provider.apiKey));
        err.statusCode = res.status >= 400 && res.status < 500 ? 502 : 502;
        err.upstreamStatus = res.status;
        err.code = "upstream_error";
        throw err;
      }
      let json;
      try { json = JSON.parse(rawText); } catch { json = null; }
      const text = extractChatContentText(json);
      return {
        text,
        providerId: provider.id,
        model,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }

    if (provider.protocol === "deepseek_asr") {
      if (audioInfo.format !== "wav" && audioInfo.format !== "ogg") {
        const err = new Error("DeepSeek Voice API only supports WAV (16-bit PCM) or Ogg Opus; please upload as audio/wav");
        err.statusCode = 400;
        err.code = "unsupported_audio_format";
        throw err;
      }
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: audioInfo.mime }), `voice.${audioInfo.ext}`);
      const res = await fetchImpl(`${baseUrl}/tools/asr`, {
        method: "POST",
        redirect: "manual",
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        body: form,
        signal: controller.signal,
      });
      assertNoUpstreamRedirect(res);
      const rawText = await res.text();
      if (!res.ok) {
        const err = new Error(extractUpstreamError(res.status, rawText, provider.apiKey));
        err.statusCode = 502;
        err.upstreamStatus = res.status;
        err.code = "upstream_error";
        throw err;
      }
      let json;
      try { json = JSON.parse(rawText); } catch { json = null; }
      const text = json && typeof json.text === "string" ? json.text.trim() : "";
      const out = {
        text,
        providerId: provider.id,
        model: model || "deepseek-asr",
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
      if (json && typeof json.duration_ms === "number" && Number.isFinite(json.duration_ms)) {
        out.durationMs = json.duration_ms;
      }
      return out;
    }

    if (provider.protocol === "openai_whisper") {
      if (!model) {
        const err = new Error("Please specify a speech recognition model name");
        err.statusCode = 400;
        err.code = "missing_model";
        throw err;
      }
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: audioInfo.mime }), `voice.${audioInfo.ext}`);
      form.append("model", model);
      if (lang) form.append("language", lang);
      if (prompt) form.append("prompt", prompt);
      const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, {
        method: "POST",
        redirect: "manual",
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        body: form,
        signal: controller.signal,
      });
      assertNoUpstreamRedirect(res);
      const rawText = await res.text();
      if (!res.ok) {
        const err = new Error(extractUpstreamError(res.status, rawText, provider.apiKey));
        err.statusCode = 502;
        err.upstreamStatus = res.status;
        err.code = "upstream_error";
        throw err;
      }
      let text = "";
      try {
        const json = JSON.parse(rawText);
        if (json && typeof json.text === "string") text = json.text.trim();
      } catch {
        text = rawText.trim();
      }
      return {
        text,
        providerId: provider.id,
        model,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }

    const err = new Error(`Unsupported speech recognition protocol: ${provider.protocol}`);
    err.statusCode = 400;
    err.code = "unsupported_protocol";
    throw err;
  } catch (err) {
    if (err && err.name === "AbortError") {
      const timeoutErr = new Error("Upstream speech recognition request timed out");
      timeoutErr.statusCode = 504;
      timeoutErr.code = "upstream_timeout";
      throw timeoutErr;
    }
    if (err && typeof err.statusCode === "number") throw err;
    const netErr = new Error(`Failed to connect to speech recognition service: ${err && err.message ? err.message : String(err)}`);
    netErr.statusCode = 502;
    netErr.code = "upstream_network_error";
    throw netErr;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- HTTP request body and multipart parsing ---------------- */

function readRequestBuffer(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(buf);
    };
    request.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`Request body exceeds limit (max ${Math.round(maxBytes / (1024 * 1024))} MB)`);
        err.statusCode = 413;
        err.code = "payload_too_large";
        try { request.resume(); } catch {}
        finish(err);
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => finish(null, Buffer.concat(chunks)));
    request.on("error", (err) => finish(err));
    request.on("aborted", () => {
      const err = new Error("Request aborted");
      err.statusCode = 400;
      err.code = "aborted";
      finish(err);
    });
  });
}

/**
 * Lightweight pure-Buffer multipart/form-data parser (for /api/stt/transcribe file + fields), zero dependencies.
 */
function parseMultipartFormData(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(contentType || ""));
  if (!match) return null;
  const boundary = match[1] || match[2];
  if (!boundary) return null;
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");

  const fields = {};
  let file = null;

  let pos = body.indexOf(delimiter);
  while (pos !== -1) {
    pos += delimiter.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // -- closing
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
    const nextPos = body.indexOf(delimiter, pos);
    if (nextPos === -1) break;
    let partEnd = nextPos;
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) partEnd -= 2;

    const sepIdx = body.indexOf(headerSep, pos);
    if (sepIdx !== -1 && sepIdx < partEnd) {
      const headerStr = body.slice(pos, sepIdx).toString("utf8");
      const contentBuf = body.slice(sepIdx + 4, partEnd);
      const dispMatch = /content-disposition:\s*[^\r\n]*\bname="([^"]+)"/i.exec(headerStr);
      const fieldName = dispMatch ? dispMatch[1] : "";
      const fileMatch = /\bfilename="([^"]*)"/i.exec(headerStr);
      const typeMatch = /content-type:\s*([^\r\n;]+)/i.exec(headerStr);
      if (fieldName) {
        if (fileMatch || fieldName === "file" || fieldName === "audio") {
          file = {
            name: fieldName,
            filename: fileMatch ? fileMatch[1] : "",
            mimeType: typeMatch ? typeMatch[1].trim() : "",
            buffer: contentBuf,
          };
        } else {
          fields[fieldName] = contentBuf.toString("utf8").trim();
        }
      }
    }
    pos = nextPos;
  }
  return { fields, file };
}

const STT_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function corsHeadersFor(config) {
  const sec = config && config.securityHeaders === false ? {} : STT_SECURITY_HEADERS;
  return {
    ...sec,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Pi-Viewer-Token, X-Stt-Provider, X-Stt-Model, X-Stt-Language",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
  };
}

function writeSttJson(response, statusCode, payload, config) {
  if (response.headersSent || response.writableEnded) return;
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    ...corsHeadersFor(config),
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(body);
}

function writeSttError(response, statusCode, message, errCode, config) {
  writeSttJson(response, statusCode, { ok: false, error: message, code: errCode }, config);
}

function extractRequestToken(request) {
  const auth = String(request.headers.authorization || "").trim();
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, "").trim();
  }
  const alt = request.headers["x-pi-viewer-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return "";
}

/**
 * Create the `/api/stt/*` HTTP handler mounted on the viewer server.
 * Returns true if the request was handled, or false to fall through to static asset serving.
 */
function createSttHttpHandler({
  config,
  sttStore,
  accountIdOf,
  requestSourceOf,
  authLockLeft,
  noteAuthFailure,
  noteAuthSuccess,
  noteLockedReject,
  fetchImpl,
}) {
  const sendJson = (response, statusCode, payload) => writeSttJson(response, statusCode, payload, config);
  const sendSttError = (response, statusCode, message, errCode) => writeSttError(response, statusCode, message, errCode, config);
  const rateBuckets = new Map(); // source -> number[]

  function checkRateLimit(source) {
    const now = Date.now();
    let times = rateBuckets.get(source);
    if (!times) times = [];
    else rateBuckets.delete(source);
    times = times.filter((t) => t > now - STT_RATE_LIMIT_WINDOW_MS);
    if (times.length >= STT_RATE_LIMIT_MAX) {
      rateBuckets.set(source, times);
      return false;
    }
    times.push(now);
    rateBuckets.set(source, times);
    while (rateBuckets.size > STT_RATE_SOURCES_MAX) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest === undefined) break;
      rateBuckets.delete(oldest);
    }
    return true;
  }

  function verifyAuth(request, response, { adminOnly = false } = {}) {
    const source = requestSourceOf(request);
    const lockLeft = typeof authLockLeft === "function" ? authLockLeft(source) : 0;
    if (lockLeft > 0) {
      if (typeof noteLockedReject === "function") noteLockedReject(source, lockLeft);
      sendSttError(response, 429, "Too many failed authentication attempts. Please try again later.", "rate_limited");
      return false;
    }
    const token = extractRequestToken(request);
    const validViewer = Boolean(config && config.viewerToken && token && safeEqual(token, config.viewerToken));
    const validAdmin = Boolean(config && config.adminToken && token && safeEqual(token, config.adminToken));
    if (!validViewer && !validAdmin) {
      if (typeof noteAuthFailure === "function") noteAuthFailure(source);
      sendSttError(response, 401, "A valid access token is required", "auth_required");
      return false;
    }
    // Optional server-side privilege separation (off by default in personal mode for convenience).
    if (adminOnly && config && config.requireAdminForStt === true && !validAdmin) {
      sendSttError(response, 403, "Admin token is required for this STT operation (requireAdminForStt is enabled)", "admin_required");
      return false;
    }
    if (typeof noteAuthSuccess === "function") noteAuthSuccess(source);
    return true;
  }

  return function handleSttHttp(request, response) {
    let url;
    try {
      url = new URL(request.url, "http://127.0.0.1");
    } catch {
      return false;
    }
    const pathname = url.pathname;
    if (pathname !== "/api/stt" && !pathname.startsWith("/api/stt/")) return false;

    if (request.method === "OPTIONS") {
      response.writeHead(204, corsHeadersFor(config));
      response.end();
      return true;
    }

    const adminOnly =
      (pathname === "/api/stt/config" && request.method === "PUT") ||
      (pathname.startsWith("/api/stt/config/") && request.method === "DELETE") ||
      (pathname === "/api/stt/test" && request.method === "POST");
    if (!verifyAuth(request, response, { adminOnly })) return true;

    const accountId = accountIdOf();
    const source = requestSourceOf(request);

    (async () => {
      try {
        // GET /api/stt/config
        if (pathname === "/api/stt/config" && request.method === "GET") {
          sendJson(response, 200, { ok: true, ...sttStore.publicConfig(accountId) });
          return;
        }

        // PUT /api/stt/config
        if (pathname === "/api/stt/config" && request.method === "PUT") {
          const rawBuf = await readRequestBuffer(request, STT_MAX_CONFIG_BODY_BYTES);
          let body;
          try {
            body = JSON.parse(rawBuf.toString("utf8") || "{}");
          } catch {
            sendSttError(response, 400, "Request body is not valid JSON", "invalid_json");
            return;
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            sendSttError(response, 400, "Configuration request body must be a JSON object", "invalid_body");
            return;
          }

          let latestConfig = null;
          if (body.provider !== undefined) {
            const res = sttStore.upsertProvider(accountId, body.provider, {
              setActive: body.setActive === true,
            });
            if (!res.ok) {
              sendSttError(response, 400, res.error, "invalid_config");
              return;
            }
            latestConfig = res.config;
          }
          if (typeof body.activeProviderId === "string") {
            const res = sttStore.setActiveProvider(accountId, body.activeProviderId);
            if (!res.ok) {
              sendSttError(response, 400, res.error, "invalid_config");
              return;
            }
            latestConfig = res.config;
          }
          if (!latestConfig) latestConfig = sttStore.publicConfig(accountId);
          sendJson(response, 200, { ok: true, ...latestConfig });
          return;
        }

        // DELETE /api/stt/config/:id
        if (pathname.startsWith("/api/stt/config/") && request.method === "DELETE") {
          let id = "";
          try {
            id = decodeURIComponent(pathname.slice("/api/stt/config/".length));
          } catch {
            sendSttError(response, 400, "Invalid provider ID encoding", "invalid_config");
            return;
          }
          const res = sttStore.deleteProvider(accountId, id);
          if (!res.ok) {
            sendSttError(response, 400, res.error, "invalid_config");
            return;
          }
          sendJson(response, 200, { ok: true, ...res.config });
          return;
        }

        // POST /api/stt/test
        if (pathname === "/api/stt/test" && request.method === "POST") {
          if (!checkRateLimit(source)) {
            sendSttError(response, 429, "Too many speech test requests. Please try again later.", "rate_limited");
            return;
          }
          const rawBuf = await readRequestBuffer(request, STT_MAX_CONFIG_BODY_BYTES);
          let body = {};
          if (rawBuf.length > 0) {
            try {
              body = JSON.parse(rawBuf.toString("utf8"));
            } catch {
              sendSttError(response, 400, "Request body is not valid JSON", "invalid_json");
              return;
            }
          }
          const resolved = sttStore.resolveAccount(accountId);
          const targetId = typeof body.providerId === "string" && body.providerId.trim()
            ? body.providerId.trim().toLowerCase()
            : resolved.activeProviderId;
          const baseProvider = (targetId && resolved.byId.get(targetId)) || null;
          const rawBodyBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
          const rawBodyApiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
          let testBaseUrl = (baseProvider && baseProvider.baseUrl) || "";
          if (rawBodyBaseUrl) {
            const overrideCheck = normalizeSttBaseUrl(rawBodyBaseUrl);
            if (!overrideCheck.ok) {
              sendSttError(response, 400, overrideCheck.error, "invalid_base_url");
              return;
            }
            testBaseUrl = overrideCheck.url;
          }
          // Never forward a saved or env API key to a different baseUrl supplied in the test request.
          if (!rawBodyApiKey && baseProvider && baseProvider.apiKey && testBaseUrl !== baseProvider.baseUrl) {
            sendSttError(response, 400, "Provide apiKey when testing a different baseUrl", "api_key_required_for_base_url");
            return;
          }
          const candidate = {
            id: (baseProvider && baseProvider.id) || targetId || "custom",
            name: (typeof body.name === "string" && body.name.trim()) || (baseProvider && baseProvider.name) || targetId || "Custom provider",
            protocol: (typeof body.protocol === "string" && body.protocol.trim()) || (baseProvider && baseProvider.protocol) || "openai_whisper",
            baseUrl: testBaseUrl,
            model: (typeof body.model === "string" && body.model.trim()) || (baseProvider && baseProvider.model) || "",
            prompt: typeof body.prompt === "string" ? body.prompt : (baseProvider && baseProvider.prompt) || "",
            apiKey: rawBodyApiKey || (baseProvider && baseProvider.apiKey) || "",
          };
          // Do not force "en" or "zh" on connectivity probes so single-language models are not rejected.
          const probeLanguage = typeof body.language === "string" ? body.language.trim() : "";
          const testWav = createTestWavBuffer();
          const result = await transcribeWithProvider({
            provider: candidate,
            audioBuffer: testWav,
            audioInfo: { format: "wav", mime: "audio/wav", ext: "wav" },
            language: probeLanguage,
            fetchImpl,
          });
          sendJson(response, 200, {
            ok: true,
            providerId: result.providerId,
            model: result.model,
            latencyMs: result.latencyMs,
            text: result.text,
          });
          return;
        }

        // POST /api/stt/transcribe (and alias POST /api/stt)
        if ((pathname === "/api/stt/transcribe" || pathname === "/api/stt") && request.method === "POST") {
          if (!checkRateLimit(source)) {
            sendSttError(response, 429, "Too many speech recognition requests. Please try again later.", "rate_limited");
            return;
          }
          const ct = String(request.headers["content-type"] || "").toLowerCase();
          let audioBuffer = null;
          let mimeType = "";
          let filename = "";
          let providerId = url.searchParams.get("provider") || String(request.headers["x-stt-provider"] || "");
          let modelOverride = url.searchParams.get("model") || String(request.headers["x-stt-model"] || "");
          let language = url.searchParams.get("language") || String(request.headers["x-stt-language"] || "");
          let promptOverride = url.searchParams.get("prompt") || "";

          if (ct.includes("application/json")) {
            const rawBuf = await readRequestBuffer(request, STT_MAX_JSON_BODY_BYTES);
            let body;
            try {
              body = JSON.parse(rawBuf.toString("utf8") || "{}");
            } catch {
              sendSttError(response, 400, "Request body is not valid JSON", "invalid_json");
              return;
            }
            const b64Raw = typeof body.audioBase64 === "string" ? body.audioBase64.trim() : "";
            if (!b64Raw) {
              sendSttError(response, 400, "Missing audioBase64 audio field", "empty_audio");
              return;
            }
            let b64 = b64Raw;
            const dataUriMatch = /^data:([^;,]+);base64,(.+)$/i.exec(b64Raw);
            if (dataUriMatch) {
              mimeType = dataUriMatch[1];
              b64 = dataUriMatch[2];
            }
            if (typeof body.mimeType === "string" && body.mimeType.trim()) mimeType = body.mimeType.trim();
            if (typeof body.filename === "string" && body.filename.trim()) filename = body.filename.trim();
            if (typeof body.providerId === "string" && body.providerId.trim()) providerId = body.providerId.trim();
            if (typeof body.model === "string" && body.model.trim()) modelOverride = body.model.trim();
            if (typeof body.language === "string" && body.language.trim()) language = body.language.trim();
            if (typeof body.prompt === "string" && body.prompt.trim()) promptOverride = body.prompt.trim();
            audioBuffer = Buffer.from(b64, "base64");
          } else if (ct.includes("multipart/form-data")) {
            const rawBuf = await readRequestBuffer(request, STT_MAX_BYTES + 256 * 1024);
            const parsed = parseMultipartFormData(rawBuf, request.headers["content-type"]);
            if (!parsed || !parsed.file) {
              sendSttError(response, 400, "multipart form is missing the audio file field", "empty_audio");
              return;
            }
            audioBuffer = parsed.file.buffer;
            mimeType = parsed.file.mimeType;
            filename = parsed.file.filename;
            if (parsed.fields.providerId || parsed.fields.provider) providerId = parsed.fields.providerId || parsed.fields.provider;
            if (parsed.fields.model) modelOverride = parsed.fields.model;
            if (parsed.fields.language) language = parsed.fields.language;
            if (parsed.fields.prompt) promptOverride = parsed.fields.prompt;
          } else {
            audioBuffer = await readRequestBuffer(request, STT_MAX_BYTES);
            mimeType = ct;
          }

          if (!audioBuffer || audioBuffer.length === 0) {
            sendSttError(response, 400, "Audio data is empty", "empty_audio");
            return;
          }
          if (audioBuffer.length > STT_MAX_BYTES) {
            sendSttError(response, 413, `Audio size exceeds limit (max ${Math.round(STT_MAX_BYTES / (1024 * 1024))} MB)`, "payload_too_large");
            return;
          }

          const audioInfo = detectAudioInfo(mimeType, audioBuffer, filename);
          const resolved = sttStore.resolveAccount(accountId);
          const chosenId = providerId ? providerId.trim().toLowerCase() : resolved.activeProviderId;
          const provider = chosenId ? resolved.byId.get(chosenId) || null : null;
          if (providerId && !provider) {
            sendSttError(response, 400, `Speech recognition provider not found: ${providerId}`, "unknown_provider");
            return;
          }

          const result = await transcribeWithProvider({
            provider,
            audioBuffer,
            audioInfo,
            modelOverride,
            language,
            promptOverride,
            fetchImpl,
          });
          sendJson(response, 200, { ok: true, ...result });
          return;
        }

        if (pathname === "/api/stt/config" || pathname === "/api/stt/test" || pathname === "/api/stt/transcribe" || pathname === "/api/stt") {
          sendSttError(response, 405, "Unsupported request method", "method_not_allowed");
          return;
        }
        sendSttError(response, 404, "Unknown speech API path", "not_found");
      } catch (err) {
        const status = err && typeof err.statusCode === "number" ? err.statusCode : 500;
        const errCode = (err && typeof err.code === "string" && err.code) || "internal_error";
        const message = (err && typeof err.message === "string" && err.message) || "Speech service processing failed";
        if (status >= 500) log("STT request failed:", pathname, errCode, message);
        sendSttError(response, status, message, errCode);
      }
    })();

    return true;
  };
}

module.exports = {
  STT_MAX_BYTES,
  STT_MAX_DURATION_SEC,
  STT_PROTOCOLS,
  BUILTIN_STT_PROVIDERS,
  DEFAULT_OMNI_TRANSCRIBE_PROMPT,
  maskApiKey,
  normalizeSttBaseUrl,
  detectAudioInfo,
  createTestWavBuffer,
  parseMultipartFormData,
  SttStore,
  transcribeWithProvider,
  createSttHttpHandler,
};
