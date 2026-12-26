/**
 * Unified relay speech-to-text (STT) client interface.
 *
 * Pure TypeScript (zero React deps), shared by Web, iOS App, and Android App:
 * - GET    /api/stt/config      fetch redacted speech provider list and active default
 * - PUT    /api/stt/config      switch default provider or add/update provider (keys go only to relay)
 * - DELETE /api/stt/config/:id  delete custom provider or clear saved key for a built-in provider
 * - POST   /api/stt/test        send a standard 16kHz WAV sample to test upstream connectivity and latency
 * - POST   /api/stt/transcribe  upload audio bytes (audio/wav recommended) and return recognized text
 */
import { readActiveRelayUrl, relayHttpBaseFromUrl } from "./relayEndpoint.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { t, tpl } from "../i18n/index.ts"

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
  /** Optional admin token for config writes and /api/stt/test; falls back to `token` when unset. */
  adminToken?: string | null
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

export function subscribeSttConfigChange(listener: SttConfigListener, scope?: Pick<SttAuthParams, "relayUrl" | "token">): () => void {
  // A previous server's in-flight request can settle after a switch.
  const scoped = scope ? (next: SttConfigSnapshot) => {
    if (readCachedSttConfig(scope) === next) listener(next)
  } : listener
  sttListeners.add(scoped)
  return () => { sttListeners.delete(scoped) }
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
 * Resolve the current relay server HTTP(S) base URL (no trailing slash).
 * Prefers the supplied relayUrl or saved custom server address, falling back to same-origin Web location.origin.
 */
export function resolveSttHttpBase(relayUrl?: string | null): string {
  // An explicit empty value means this tab's origin. Never send a bearer
  // credential or an audio upload to a server recently selected in another tab.
  const target = relayUrl ?? readActiveRelayUrl()
  if (target) return relayHttpBaseFromUrl(target)
  if (typeof window !== "undefined" && window.location?.origin && /^https?:/i.test(window.location.origin)) {
    return window.location.origin.replace(/\/+$/, "")
  }
  return ""
}

function authTokenOf(params: SttAuthParams): string | null {
  const admin = typeof params.adminToken === "string" ? params.adminToken.trim() : ""
  return admin || params.token || null
}

async function fetchWithAdminFallback(
  fn: typeof fetch,
  url: string,
  init: Omit<RequestInit, "headers">,
  params: SttAuthParams,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const primary = authTokenOf(params)
  const admin = typeof params.adminToken === "string" ? params.adminToken.trim() : ""
  const viewer = typeof params.token === "string" ? params.token.trim() : ""
  const res = await fn(url, { ...init, headers: authHeadersOf(primary, extraHeaders) })
  // If a stale adminToken failed with 401 and a distinct viewer token is present, retry once with the viewer token
  // so personal mode (requireAdminForStt: false) still works seamlessly.
  if (res.status === 401 && admin && viewer && admin !== viewer) {
    return fn(url, { ...init, headers: authHeadersOf(viewer, extraHeaders) })
  }
  return res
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
    const errMsg = rawErr ? localizeServerMessage(rawErr) : tpl`Request failed (HTTP ${res.status})`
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
  if (!base) throw new Error(t("Relay server address is not configured"))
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
  if (!base) throw new Error(t("Relay server address is not configured"))
  const fn = params.fetchImpl ?? fetch
  const payload: Record<string, unknown> = {}
  if (typeof params.activeProviderId === "string") payload.activeProviderId = params.activeProviderId
  if (params.provider) payload.provider = params.provider
  if (params.setActive === true) payload.setActive = true

  const res = await fetchWithAdminFallback(
    fn,
    `${base}/api/stt/config`,
    { method: "PUT", cache: "no-store", body: JSON.stringify(payload), signal: params.signal },
    params,
    { "Content-Type": "application/json" },
  )
  const data = await parseJsonResponse<Record<string, unknown>>(res)
  const snapshot = normalizeConfigSnapshot(data)
  notifySttConfigChanged(snapshot, params)
  return snapshot
}

export async function deleteSttProvider(params: SttAuthParams & { id: string }): Promise<SttConfigSnapshot> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error(t("Relay server address is not configured"))
  const fn = params.fetchImpl ?? fetch
  const res = await fetchWithAdminFallback(
    fn,
    `${base}/api/stt/config/${encodeURIComponent(params.id)}`,
    { method: "DELETE", cache: "no-store", signal: params.signal },
    params,
  )
  const data = await parseJsonResponse<Record<string, unknown>>(res)
  const snapshot = normalizeConfigSnapshot(data)
  notifySttConfigChanged(snapshot, params)
  return snapshot
}

export async function testSttProvider(params: SttAuthParams & { payload?: SttTestRequest }): Promise<SttTestResult> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error(t("Relay server address is not configured"))
  const fn = params.fetchImpl ?? fetch
  const res = await fetchWithAdminFallback(
    fn,
    `${base}/api/stt/test`,
    { method: "POST", cache: "no-store", body: JSON.stringify(params.payload ?? {}), signal: params.signal },
    params,
    { "Content-Type": "application/json" },
  )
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
  if (!base) throw new Error(t("Relay server address is not configured"))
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
  if (protocol === "dashscope_chat_audio") return t("Alibaba Cloud DashScope / Chat Audio")
  if (protocol === "deepseek_asr") return "DeepSeek ASR"
  return t("OpenAI Whisper compatible")
}
