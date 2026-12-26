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
import { RequestReaders } from "./requestReaders.ts"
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
interface SttCacheEntry { key: string; snapshot: SttConfigSnapshot; write: number }
const sttListeners = new Map<string | null, Set<SttConfigListener>>()
const activeConfigReads = new Map<string, RequestReaders<SttConfigSnapshot>>()
const observedConfigs = new Map<string, SttCacheEntry>()
// Non-React callers can read before subscribing. Bound this to one entry
// without ever evicting the snapshot of a mounted reader on another relay.
let unobservedConfig: SttCacheEntry | undefined
let writeSequence = 0

function cachedEntry(key: string) {
  return observedConfigs.get(key) ?? (unobservedConfig?.key === key ? unobservedConfig : undefined)
}

function sttCacheKeyOf(relayUrl?: string | null, token?: string | null): string {
  const base = resolveSttHttpBase(relayUrl)
  const tok = typeof token === "string" ? token.trim() : ""
  return base && tok ? `${base}\0${tok}` : ""
}

export function readCachedSttConfig(params: { relayUrl?: string | null; token?: string | null }): SttConfigSnapshot | null {
  const key = sttCacheKeyOf(params.relayUrl, params.token)
  return cachedEntry(key)?.snapshot ?? null
}

export function subscribeSttConfigChange(listener: SttConfigListener, scope?: Pick<SttAuthParams, "relayUrl" | "token">): () => void {
  return subscribeByKey(listener, scope ? sttCacheKeyOf(scope.relayUrl, scope.token) : null)
}

/** Resolve the endpoint once per account change, not on every keystroke. */
export function sttConfigStore(relayUrl?: string | null, token?: string | null) {
  const key = token ? sttCacheKeyOf(relayUrl, token) : ""
  return {
    snapshot: () => cachedEntry(key)?.snapshot ?? null,
    subscribe: (listener: () => void) => key ? subscribeByKey(listener, key) : () => {},
  }
}

function subscribeByKey(listener: SttConfigListener, key: string | null) {
  const listeners = sttListeners.get(key) ?? new Set<SttConfigListener>()
  if (unobservedConfig?.key === key) {
    observedConfigs.set(key, unobservedConfig)
    unobservedConfig = undefined
  }
  // Two registrations of the same callback own independent lifetimes.
  const deliver = (next: SttConfigSnapshot) => listener(next)
  listeners.add(deliver)
  sttListeners.set(key, listeners)
  return () => {
    if (!listeners.delete(deliver) || listeners.size) return
    sttListeners.delete(key)
    if (key) observedConfigs.delete(key)
    if (!sttListeners.size) unobservedConfig = undefined
  }
}

/** Publish only validated snapshots. A successful write supersedes a slow
 * config GET and resolves its consumers directly, even on a native fetch
 * implementation that ignores abort. Do not retain stale reads on error. */
function publishConfig(config: SttConfigSnapshot, key: string, write = 0): SttConfigSnapshot {
  if (key) {
    const previous = cachedEntry(key)
    if (previous && write && previous.write > write && config.updatedAt <= previous.snapshot.updatedAt) {
      return previous.snapshot
    }
    const entry = { key, snapshot: config, write: Math.max(write, previous?.write ?? 0) }
    if (sttListeners.has(key)) observedConfigs.set(key, entry)
    else unobservedConfig = entry
    activeConfigReads.get(key)?.resolve(config)
  }
  for (const scope of [key, null]) {
    if (scope === "") continue
    for (const listener of sttListeners.get(scope) ?? []) {
      try { listener(config) } catch { /* isolate subscribers */ }
    }
  }
  return config
}

export function notifySttConfigChanged(config: SttConfigSnapshot, cacheParams?: Pick<SttAuthParams, "relayUrl" | "token">): void {
  publishConfig(config, sttCacheKeyOf(cacheParams?.relayUrl, cacheParams?.token), ++writeSequence)
}

function checkActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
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

async function fetchWithSelectedCredential(
  fn: typeof fetch,
  url: string,
  init: Omit<RequestInit, "headers">,
  params: SttAuthParams,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  checkActive(params.signal)
  return fn(url, { ...init, redirect: "error", headers: authHeadersOf(authTokenOf(params), extraHeaders) })
}

function authHeadersOf(token?: string | null, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) }
  const cleaned = typeof token === "string" ? token.trim() : ""
  if (cleaned) headers.Authorization = `Bearer ${cleaned}`
  return headers
}

function invalidResponse(): never {
  throw new Error(t("Incomplete server response. Please try again."))
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

async function parseJsonResponse(res: Response, signal?: AbortSignal): Promise<Record<string, unknown>> {
  checkActive(signal)
  const text = await res.text()
  checkActive(signal)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { /* a proxy can answer with HTML */ }
  if (!res.ok || (record(parsed) && parsed.ok === false)) {
    const message = record(parsed) && typeof parsed.error === "string" && parsed.error.trim()
    throw new Error(message ? localizeServerMessage(message) : tpl`Request failed (HTTP ${res.status})`)
  }
  if (!record(parsed) || (parsed.ok !== undefined && parsed.ok !== true)) invalidResponse()
  return parsed
}

function checkedProtocol(value: unknown): SttProtocol {
  if (value !== "dashscope_chat_audio" && value !== "deepseek_asr" && value !== "openai_whisper") invalidResponse()
  return value
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function normalizeConfigSnapshot(raw: Record<string, unknown>): SttConfigSnapshot {
  if (!Array.isArray(raw.providers) || (raw.protocols !== undefined && !Array.isArray(raw.protocols)) ||
      (raw.configured !== undefined && typeof raw.configured !== "boolean")) invalidResponse()
  const ids = new Set<string>()
  // Copy only public fields. An old proxy adding an apiKey field must not
  // accidentally put it in the in-memory settings model or a subscriber.
  const providers = raw.providers.map((p): SttProviderSummary => {
    if (!record(p) || typeof p.id !== "string" || !p.id.trim() || ids.has(p.id) ||
        typeof p.baseUrl !== "string" || typeof p.model !== "string") invalidResponse()
    ids.add(p.id)
    return {
      id: p.id,
      name: typeof p.name === "string" ? localizeServerMessage(p.name) : p.id,
      protocol: checkedProtocol(p.protocol),
      baseUrl: p.baseUrl,
      model: p.model,
      models: Array.isArray(p.models) ? p.models.filter((m): m is string => typeof m === "string") : [],
      prompt: typeof p.prompt === "string" ? p.prompt : "",
      builtin: p.builtin === true,
      hasApiKey: p.hasApiKey === true,
      apiKeyHint: typeof p.apiKeyHint === "string" ? localizeServerMessage(p.apiKeyHint) : null,
      keySource: p.keySource === "config" || p.keySource === "env" ? p.keySource : null,
    }
  })
  const protocols = (raw.protocols ?? []).map((p): SttProtocolInfo => {
    if (!record(p) || typeof p.label !== "string") invalidResponse()
    return {
      id: checkedProtocol(p.id),
      label: localizeServerMessage(p.label),
      endpointHint: typeof p.endpointHint === "string" ? p.endpointHint : "",
    }
  })
  const activeProviderId = typeof raw.activeProviderId === "string" ? raw.activeProviderId : ""
  if (raw.configured && !ids.has(activeProviderId)) invalidResponse()
  return {
    configured: raw.configured === true,
    activeProviderId,
    maxBytes: positive(raw.maxBytes, 8 * 1024 * 1024),
    maxDurationSec: positive(raw.maxDurationSec, 120),
    protocols,
    updatedAt: positive(raw.updatedAt, 0),
    providers,
  }
}

export async function fetchSttConfig(params: SttAuthParams): Promise<SttConfigSnapshot> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error(t("Relay server address is not configured"))
  checkActive(params.signal)
  // Bind the exact base at dispatch. A different tab can change the saved
  // server while this request is in progress.
  const key = sttCacheKeyOf(base, params.token)
  const pending = key && activeConfigReads.get(key)
  if (pending) return pending.join(params.signal)
  const controller = new AbortController()
  const readers = new RequestReaders<SttConfigSnapshot>(() => {
    if (key) activeConfigReads.delete(key)
    controller.abort()
  })
  if (key) activeConfigReads.set(key, readers)
  const result = readers.join(params.signal)
  const run = async () => {
    const fn = params.fetchImpl ?? fetch
    const res = await fn(`${base}/api/stt/config`, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      headers: authHeadersOf(params.token),
      signal: controller.signal,
    })
    const data = await parseJsonResponse(res, controller.signal)
    checkActive(controller.signal)
    const snapshot = normalizeConfigSnapshot(data)
    readers.resolve(snapshot)
    publishConfig(snapshot, key)
  }
  void run().catch(error => readers.reject(error))
  return result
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
  const write = ++writeSequence
  const key = sttCacheKeyOf(base, params.token)
  const payload: Record<string, unknown> = {}
  if (typeof params.activeProviderId === "string") payload.activeProviderId = params.activeProviderId
  if (params.provider) payload.provider = params.provider
  if (params.setActive === true) payload.setActive = true

  const res = await fetchWithSelectedCredential(
    fn,
    `${base}/api/stt/config`,
    { method: "PUT", cache: "no-store", body: JSON.stringify(payload), signal: params.signal },
    params,
    { "Content-Type": "application/json" },
  )
  const data = await parseJsonResponse(res, params.signal)
  checkActive(params.signal)
  return publishConfig(normalizeConfigSnapshot(data), key, write)
}

export async function deleteSttProvider(params: SttAuthParams & { id: string }): Promise<SttConfigSnapshot> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error(t("Relay server address is not configured"))
  const fn = params.fetchImpl ?? fetch
  const write = ++writeSequence
  const key = sttCacheKeyOf(base, params.token)
  const res = await fetchWithSelectedCredential(
    fn,
    `${base}/api/stt/config/${encodeURIComponent(params.id)}`,
    { method: "DELETE", cache: "no-store", signal: params.signal },
    params,
  )
  const data = await parseJsonResponse(res, params.signal)
  checkActive(params.signal)
  return publishConfig(normalizeConfigSnapshot(data), key, write)
}

function recognitionResult(data: Record<string, unknown>): SttTestResult {
  const { providerId, model, latencyMs } = data
  if (data.ok !== true || typeof providerId !== "string" || !providerId ||
      typeof model !== "string" || !model || typeof latencyMs !== "number" ||
      !Number.isFinite(latencyMs) || latencyMs < 0) invalidResponse()
  return { ok: true, providerId, model, latencyMs, ...(typeof data.text === "string" && { text: data.text }) }
}

export async function testSttProvider(params: SttAuthParams & { payload?: SttTestRequest }): Promise<SttTestResult> {
  const base = resolveSttHttpBase(params.relayUrl)
  if (!base) throw new Error(t("Relay server address is not configured"))
  const fn = params.fetchImpl ?? fetch
  const res = await fetchWithSelectedCredential(
    fn,
    `${base}/api/stt/test`,
    { method: "POST", cache: "no-store", body: JSON.stringify(params.payload ?? {}), signal: params.signal },
    params,
    { "Content-Type": "application/json" },
  )
  return recognitionResult(await parseJsonResponse(res, params.signal))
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

  checkActive(params.signal)
  const res = await fn(url, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: authHeadersOf(params.token, { "Content-Type": mime }),
    body,
    signal: params.signal,
  })
  const data = await parseJsonResponse(res, params.signal)
  if (typeof data.text !== "string") invalidResponse()
  const duration = data.durationMs
  return {
    ...recognitionResult(data), ok: true, text: data.text,
    ...(typeof duration === "number" && Number.isFinite(duration) && duration >= 0 && { durationMs: duration }),
  }
}

export function sttProtocolLabelOf(protocol: SttProtocol): string {
  if (protocol === "dashscope_chat_audio") return t("Alibaba Cloud DashScope / Chat Audio")
  if (protocol === "deepseek_asr") return "DeepSeek ASR"
  return t("OpenAI Whisper compatible")
}
