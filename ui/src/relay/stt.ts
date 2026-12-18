/**
 * 中转端语音转文字（STT）统一客户端接口。
 *
 * 纯 TypeScript（零 React 依赖），供 Web 端、iOS App 与 Android App 共用：
 * - GET    /api/stt/config      读取当前已脱敏的语音模型供应商列表与默认供应商
 * - PUT    /api/stt/config      切换默认供应商或新增 / 修改供应商（密钥仅发往中转端）
 * - DELETE /api/stt/config/:id  删除自定义供应商或清除内置供应商已保存密钥
 * - POST   /api/stt/test        发送标准 16kHz WAV 样本实测上游接口连通性与延迟
 * - POST   /api/stt/transcribe  上传音频二进制（推荐 audio/wav）并返回识别文字
 */
import { readActiveRelayUrl, relayHttpBaseFromUrl } from "./relayEndpoint.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"

export type SttProtocol = "dashscope_chat_audio" | "deepseek_asr" | "openai_whisper"

export interface SttProtocolInfo {
  id: SttProtocol
  label: string
  endpointHint: string
}

export interface SttProviderSummary {
  id: string
  name: string
  protocol: SttProtocol
  baseUrl: string
  model: string
  models: string[]
  prompt: string
  builtin: boolean
  hasApiKey: boolean
  apiKeyHint: string | null
  keySource: "config" | "env" | null
}

export interface SttConfigSnapshot {
  configured: boolean
  activeProviderId: string
  maxBytes: number
  maxDurationSec: number
  protocols: SttProtocolInfo[]
  updatedAt: number
  providers: SttProviderSummary[]
}

export interface SttUpsertProviderInput {
  id: string
  name?: string
  protocol: SttProtocol
  baseUrl: string
  model: string
  models?: string[]
  prompt?: string
  apiKey?: string
  clearApiKey?: boolean
}

export interface SttTestRequest {
  providerId?: string
  name?: string
  protocol?: SttProtocol
  baseUrl?: string
  model?: string
  prompt?: string
  apiKey?: string
}

export interface SttTestResult {
  ok: boolean
  providerId: string
  model: string
  latencyMs: number
  text?: string
  error?: string
}

export interface SttTranscribeResult {
  ok: true
  text: string
  providerId: string
  model: string
  latencyMs: number
  durationMs?: number
}

export interface SttAuthParams {
  relayUrl?: string | null
  token?: string | null
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

type SttConfigListener = (config: SttConfigSnapshot) => void
const sttListeners = new Set<SttConfigListener>()
let lastSttCache: { key: string; snapshot: SttConfigSnapshot } | null = null

function sttCacheKeyOf(relayUrl?: string | null, token?: string | null): string {
  const base = resolveSttHttpBase(relayUrl)
  const tok = typeof token === "string" ? token.trim() : ""
  return base && tok ? `${base}\0${tok}` : ""
}

export function readCachedSttConfig(params: { relayUrl?: string | null; token?: string | null }): SttConfigSnapshot | null {
  const key = sttCacheKeyOf(params.relayUrl, params.token)
  if (!key || !lastSttCache || lastSttCache.key !== key) return null
  return lastSttCache.snapshot
}

export function subscribeSttConfigChange(listener: SttConfigListener): () => void {
  sttListeners.add(listener)
  return () => {
    sttListeners.delete(listener)
  }
}

export function notifySttConfigChanged(config: SttConfigSnapshot, cacheParams?: { relayUrl?: string | null; token?: string | null }): void {
  if (cacheParams) {
    const key = sttCacheKeyOf(cacheParams.relayUrl, cacheParams.token)
    if (key) lastSttCache = { key, snapshot: config }
  }
  for (const listener of sttListeners) {
    try {
      listener(config)
    } catch {
      /* ignore subscriber errors */
    }
  }
}

/**
 * 解析当前中转服务器的 HTTP(S) 基地址（无尾斜杠）。
 * 优先使用传入的 relayUrl 或已保存的自定义服务器地址，其次退回当前 Web 同源 origin。
 */
export function resolveSttHttpBase(relayUrl?: string | null): string {
  const fromRelay = relayHttpBaseFromUrl(String(relayUrl || readActiveRelayUrl() || ""))
  if (fromRelay) return fromRelay
  if (typeof window !== "undefined" && window.location?.origin && /^https?:/i.test(window.location.origin)) {
    return window.location.origin.replace(/\/+$/, "")
  }
  return ""
}

function authHeadersOf(token?: string | null, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) }
  const cleaned = typeof token === "string" ? token.trim() : ""
  if (cleaned) headers.Authorization = `Bearer ${cleaned}`
  return headers
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const text = await res.text()
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null
  } catch {
    parsed = null
  }
  if (!res.ok || (parsed && parsed.ok === false)) {
    const rawErr =
      (parsed && typeof parsed.error === "string" && parsed.error.trim()) || ""
    const errMsg = rawErr ? localizeServerMessage(rawErr) : `请求失败（HTTP ${res.status}）`
    throw new Error(errMsg)
  }
  return (parsed ?? {}) as T
}

function normalizeConfigSnapshot(raw: Record<string, unknown>): SttConfigSnapshot {
  const providers = Array.isArray(raw.providers)
    ? (raw.providers as SttProviderSummary[]).map((p) =>
        p && typeof p === "object"
          ? {
              ...p,
              name: typeof p.name === "string" ? localizeServerMessage(p.name) : p.name,
              apiKeyHint: typeof p.apiKeyHint === "string" ? localizeServerMessage(p.apiKeyHint) : p.apiKeyHint,
            }
          : p,
      )
    : []
  const protocols = Array.isArray(raw.protocols)
    ? (raw.protocols as SttProtocolInfo[]).map((proto) =>
        proto && typeof proto === "object"
          ? {
              ...proto,
              label: typeof proto.label === "string" ? localizeServerMessage(proto.label) : proto.label,
            }
          : proto,
      )
    : []
  return {
    configured: Boolean(raw.configured),
    activeProviderId: typeof raw.activeProviderId === "string" ? raw.activeProviderId : "",
    maxBytes: typeof raw.maxBytes === "number" && Number.isFinite(raw.maxBytes) ? raw.maxBytes : 8 * 1024 * 1024,
    maxDurationSec: typeof raw.maxDurationSec === "number" && Number.isFinite(raw.maxDurationSec) ? raw.maxDurationSec : 120,
    protocols,
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    providers,
  }
}

export async function fetchSttConfig(params: SttAuthParams): Promise<SttConfigSnapshot> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error("尚未配置中转服务器地址")
  const fn = params.fetchImpl ?? fetch
  const res = await fn(`${base}/api/stt/config`, {
    method: "GET",
    cache: "no-store",
    headers: authHeadersOf(params.token),
    signal: params.signal,
  })
  const data = await parseJsonResponse<Record<string, unknown>>(res)
  const snapshot = normalizeConfigSnapshot(data)
  notifySttConfigChanged(snapshot, params)
  return snapshot
}

export async function saveSttConfig(
  params: SttAuthParams & {
    activeProviderId?: string
    provider?: SttUpsertProviderInput
    setActive?: boolean
  },
): Promise<SttConfigSnapshot> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error("尚未配置中转服务器地址")
  const fn = params.fetchImpl ?? fetch
  const payload: Record<string, unknown> = {}
  if (typeof params.activeProviderId === "string") payload.activeProviderId = params.activeProviderId
  if (params.provider) payload.provider = params.provider
  if (params.setActive === true) payload.setActive = true

  const res = await fn(`${base}/api/stt/config`, {
    method: "PUT",
    cache: "no-store",
    headers: authHeadersOf(params.token, { "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
    signal: params.signal,
  })
  const data = await parseJsonResponse<Record<string, unknown>>(res)
  const snapshot = normalizeConfigSnapshot(data)
  notifySttConfigChanged(snapshot, params)
  return snapshot
}

export async function deleteSttProvider(params: SttAuthParams & { id: string }): Promise<SttConfigSnapshot> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error("尚未配置中转服务器地址")
  const fn = params.fetchImpl ?? fetch
  const res = await fn(`${base}/api/stt/config/${encodeURIComponent(params.id)}`, {
    method: "DELETE",
    cache: "no-store",
    headers: authHeadersOf(params.token),
    signal: params.signal,
  })
  const data = await parseJsonResponse<Record<string, unknown>>(res)
  const snapshot = normalizeConfigSnapshot(data)
  notifySttConfigChanged(snapshot, params)
  return snapshot
}

export async function testSttProvider(params: SttAuthParams & { payload?: SttTestRequest }): Promise<SttTestResult> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error("尚未配置中转服务器地址")
  const fn = params.fetchImpl ?? fetch
  const res = await fn(`${base}/api/stt/test`, {
    method: "POST",
    cache: "no-store",
    headers: authHeadersOf(params.token, { "Content-Type": "application/json" }),
    body: JSON.stringify(params.payload ?? {}),
    signal: params.signal,
  })
  const data = await parseJsonResponse<SttTestResult>(res)
  return data
}

export async function transcribeAudioViaRelay(
  params: SttAuthParams & {
    audio: Blob | Uint8Array | ArrayBuffer
    mimeType?: string
    providerId?: string
    model?: string
    language?: string
    prompt?: string
  },
): Promise<SttTranscribeResult> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error("尚未配置中转服务器地址")
  const fn = params.fetchImpl ?? fetch

  const query = new URLSearchParams()
  if (params.providerId) query.set("provider", params.providerId)
  if (params.model) query.set("model", params.model)
  if (params.language) query.set("language", params.language)
  if (params.prompt) query.set("prompt", params.prompt)
  const qs = query.toString()
  const url = `${base}/api/stt/transcribe${qs ? `?${qs}` : ""}`

  const mime =
    params.mimeType ||
    (typeof Blob !== "undefined" && params.audio instanceof Blob && params.audio.type) ||
    "audio/wav"

  const body: BodyInit =
    params.audio instanceof Uint8Array
      ? (params.audio.buffer.slice(params.audio.byteOffset, params.audio.byteOffset + params.audio.byteLength) as ArrayBuffer)
      : params.audio

  const res = await fn(url, {
    method: "POST",
    cache: "no-store",
    headers: authHeadersOf(params.token, { "Content-Type": mime }),
    body,
    signal: params.signal,
  })
  return parseJsonResponse<SttTranscribeResult>(res)
}

export function sttProtocolLabelOf(protocol: SttProtocol): string {
  if (protocol === "dashscope_chat_audio") return "阿里云百炼 / Chat Audio"
  if (protocol === "deepseek_asr") return "DeepSeek ASR"
  return "OpenAI Whisper 兼容"
}
