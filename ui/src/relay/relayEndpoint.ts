import { cleanServerName, hasAsciiControl } from "../lib/plainText.ts"
import type { ViewerEndpoints } from "./data/contract.generated.ts"
/**
 * Multi-server relay endpoint parser & localStorage profile store.
 *
 * Pure TypeScript (zero React dependencies) so Node unit tests can exercise
 * URL/link normalization, share/pair link extraction, and server profile CRUD
 * directly. Used by both Web (optional custom server) and the Capacitor Android
 * app (where there is no same-origin relay host).
 */
import { normalizePairCodeInput } from "./pairEntry.ts"
import { t } from "../i18n/index.ts"

import { hasTeamCredential } from "./credentials.ts"
export { hasTeamCredential }
export const teamCredentialHint = () => t("Choose Team to use a member key or invitation.")

/** Obsolete storage location, used only to remove a previously saved credential. */
export const ADMIN_TOKEN_STORAGE_KEY = "pi_remote_admin_token"

/** Banner copy when opened over a Cloudflare tunnel (serverless mode §4.3). */
export const TUNNEL_COPY = {
  badge: t("Connected through a Cloudflare tunnel"),
} as const

/**
 * Whether the current page is loaded via a Cloudflare quick tunnel: quick tunnel URLs are always
 * https://<random>.trycloudflare.com, so hostname ending in .trycloudflare.com matches.
 * Pure frontend check, zero backend change; excludes bare trycloudflare.com and spoofed suffixes.
 */
export function isViaTunnelHostname(hostname: string): boolean {
  return typeof hostname === "string" && hostname.toLowerCase().endsWith(".trycloudflare.com")
}

export const RELAY_SERVERS_STORAGE_KEY = "pi_remote_relay_servers_v1"
export const RELAY_ACTIVE_URL_KEY = "pi_remote_relay_active_url_v1"
export const MAX_SAVED_SERVERS = 12
const DEFAULT_FALLBACK_WS = "ws://127.0.0.1:7002/"

export interface RelayServerProfile {
  id: string
  name: string
  url: string
  host: string
  token?: string
  /** Non-secret persistent relay instance ID from /healthz (binds fallbackUrls to the same server). */
  relayId?: string
  /** Discovered alternate ws:// or wss:// URLs for the same relay instance (LAN / IPv6 / Tailscale / public). */
  fallbackUrls?: string[]
  lastUsedAt: number
}

export interface ParsedRelayInput {
  wsUrl: string
  host: string
  token?: string
  pairCode?: string
  name?: string
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Adapt `{ get, set, remove }` storage wrappers (such as `safeStore`) to `StorageLike`. */
export function adaptStorage(store: { get(k: string): string | null; set(k: string, v: string): unknown; remove(k: string): unknown }): StorageLike {
  return { getItem: (k) => store.get(k), setItem: (k, v) => { store.set(k, v) }, removeItem: (k) => { store.remove(k) } }
}

interface CapacitorGlobal {
  location?: {
    protocol?: string
  }
  androidBridge?: unknown
  webkit?: {
    messageHandlers?: {
      bridge?: unknown
    }
  }
  Capacitor?: {
    isNativePlatform?: () => boolean
    getPlatform?: () => string
  }
}

function runtimeGlobal(): CapacitorGlobal {
  return (typeof window !== "undefined" ? window : globalThis) as unknown as CapacitorGlobal
}

export function isNativeApp(): boolean {
  try {
    const g = runtimeGlobal()
    if (g.androidBridge || g.webkit?.messageHandlers?.bridge) return true
    if (g.location?.protocol === "capacitor:") return true
    const cap = g.Capacitor
    return typeof cap?.isNativePlatform === "function" && cap.isNativePlatform() === true
  } catch {
    return false
  }
}

export function isAndroidNative(): boolean {
  try {
    const g = runtimeGlobal()
    if (g.androidBridge) return true
    const cap = g.Capacitor
    return isNativeApp() && typeof cap?.getPlatform === "function" && cap.getPlatform() === "android"
  } catch {
    return false
  }
}

export function isIosNative(): boolean {
  try {
    const g = runtimeGlobal()
    if (g.webkit?.messageHandlers?.bridge) return true
    const cap = g.Capacitor
    if (isNativeApp() && typeof cap?.getPlatform === "function") {
      return cap.getPlatform() === "ios"
    }
    return g.location?.protocol === "capacitor:"
  } catch {
    return false
  }
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

function isLocalOrIpHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (!h) return false
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home") || h.endsWith(".internal")) {
    return true
  }
  // IPv4 address
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true
  // IPv6 literal
  if (h.includes(":")) return true
  return false
}

function invalidLinkText(value: string): boolean {
  return /\s/.test(value) || hasAsciiControl(value)
}

function extractParamFromQueryOrHash(url: URL, keys: readonly string[]): string {
  for (const key of keys) {
    const q = url.searchParams.get(key)
    if (q && q.trim()) return q.trim()
  }
  const hash = (url.hash || "").replace(/^#/, "")
  if (hash) {
    for (const part of hash.split("&")) {
      const eq = part.indexOf("=")
      if (eq < 0) continue
      const k = part.slice(0, eq).trim()
      if (!keys.includes(k)) continue
      let val = part.slice(eq + 1)
      try {
        val = decodeURIComponent(val)
      } catch {
        /* keep raw */
      }
      if (val.trim()) return val.trim()
    }
  }
  return ""
}

/**
 * Parse a user-typed server address or pasted Pi-Remote share/pair link into a
 * canonical `ws://` or `wss://` endpoint plus any embedded viewer token or
 * pairing code.
 *
 * Accepted examples:
 *   - `192.168.1.10:7002`               -> `ws://192.168.1.10:7002/`
 *   - `relay.example.com`               -> `wss://relay.example.com/`
 *   - `http://192.168.1.10:7002/#t=abc` -> `ws://192.168.1.10:7002/` + token
 *   - `https://xxx.trycloudflare.com/#pair=K7Q4MX2P` -> `wss://.../` + pairCode
 *   - `pi-remote://connect?url=...&token=...`
 */
export function parseRelayInput(raw: string): ParsedRelayInput | { error: string } {
  const trimmed = String(raw || "").trim()
  if (hasTeamCredential(trimmed)) return { error: teamCredentialHint() }
  if (!trimmed) return { error: t("Enter a relay server address") }
  if (invalidLinkText(trimmed)) {
    return { error: t("Server address cannot contain spaces or line breaks") }
  }

  // Handle custom app deep link: pi-remote://connect?url=...&token=...&pair=...&name=...
  if (/^pi-remote:\/\//i.test(trimmed)) {
    let deep: URL
    try {
      deep = new URL(trimmed)
    } catch {
      return { error: t("Invalid link format") }
    }
    const targetUrl = extractParamFromQueryOrHash(deep, ["url", "relay", "server"])
    if (!targetUrl) return { error: t("Link is missing a server address") }
    if (/^pi-remote:\/\//i.test(targetUrl)) return { error: t("Invalid link format") }
    const inner = parseRelayInput(targetUrl)
    if ("error" in inner) return inner
    const token = extractParamFromQueryOrHash(deep, ["token", "t"]) || inner.token
    const rawPair = extractParamFromQueryOrHash(deep, ["pair"])
    const pairCode = normalizePairCodeInput(rawPair) || inner.pairCode
    const name = cleanServerName(extractParamFromQueryOrHash(deep, ["name"]) || inner.name)
    if (token && hasTeamCredential(token)) return { error: teamCredentialHint() }
    if (token && invalidLinkText(token)) return { error: t("Invalid link format") }
    return {
      ...inner,
      ...(token ? { token } : {}),
      ...(pairCode ? { pairCode } : {}),
      ...(name ? { name } : {}),
    }
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed)
  let candidate = trimmed
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme !== "http" && scheme !== "https" && scheme !== "ws" && scheme !== "wss") {
      return { error: t("Only http://, https://, ws://, or wss:// addresses are supported") }
    }
  } else {
    // Reject non-URL schemes like `javascript:alert(1)` or `file:///etc/passwd`
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^(\[|[0-9a-zA-Z.-]+:\d{1,5}(\/|$|\?|#))/.test(trimmed)) {
      return { error: t("Only http://, https://, ws://, or wss:// addresses are supported") }
    }
    // Infer protocol: LAN/IP/explicit non-443 port -> ws://, public domain -> wss://
    const hostPortPart = trimmed.split(/[/?#]/, 1)[0]
    const hostOnly = hostPortPart.startsWith("[")
      ? hostPortPart.slice(0, hostPortPart.indexOf("]") + 1)
      : hostPortPart.split(":")[0]
    const portMatch = /:\d+$/.exec(hostPortPart)
    const explicitPort = portMatch ? Number(portMatch[0].slice(1)) : 0
    const useWs = isLocalOrIpHostname(hostOnly) || (explicitPort > 0 && explicitPort !== 443)
    candidate = `${useWs ? "ws" : "wss"}://${trimmed}`
  }

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { error: t("Invalid server address (e.g. 192.168.1.10:7002 or https://relay.example.com)") }
  }
  if (parsed.username || parsed.password || trimmed.includes("\\")) return { error: t("Invalid link format") }
  if (!parsed.hostname) {
    return { error: t("Server address is missing a hostname") }
  }

  const wsProto = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:"
  // Keep path prefix if a reverse proxy mounts Pi-Remote under a sub-path, default "/"
  const cleanPath = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") + "/" : "/"
  const wsUrl = `${wsProto}//${parsed.host}${cleanPath}`

  const token = extractParamFromQueryOrHash(parsed, ["token", "t"])
  if (hasTeamCredential(token)) return { error: teamCredentialHint() }
  if (invalidLinkText(token)) return { error: t("Invalid link format") }
  const rawPair = extractParamFromQueryOrHash(parsed, ["pair"])
  const pairCode = normalizePairCodeInput(rawPair)

  return {
    wsUrl,
    host: parsed.host,
    ...(token ? { token } : {}),
    ...(pairCode ? { pairCode } : {}),
  }
}

export function relayDisplayHostFromUrl(url: string): string {
  const s = String(url || "").trim()
  if (!s) return ""
  try {
    return new URL(s).host || s
  } catch {
    return s
  }
}

/** Convert a canonical ws:// or wss:// relay URL into an http(s):// base URL (no trailing slash) for REST health probes. */
export function relayHttpBaseFromUrl(url: string): string {
  const s = String(url || "").trim()
  if (!s) return ""
  try {
    const parsed = new URL(s)
    const proto =
      parsed.protocol === "wss:" || parsed.protocol === "https:"
        ? "https:"
        : parsed.protocol === "ws:" || parsed.protocol === "http:"
          ? "http:"
          : ""
    if (!proto || !parsed.host) return ""
    const cleanPath = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : ""
    return `${proto}//${parsed.host}${cleanPath}`
  } catch {
    return ""
  }
}

export function readActiveRelayUrl(storage: StorageLike | null = defaultStorage()): string {
  if (!storage) return ""
  try {
    const raw = storage.getItem(RELAY_ACTIVE_URL_KEY)
    if (!raw) return ""
    const parsed = parseRelayInput(raw)
    return "error" in parsed ? "" : parsed.wsUrl
  } catch {
    return ""
  }
}

export function writeActiveRelayUrl(url: string, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return
  try {
    const trimmed = String(url || "").trim()
    if (!trimmed) {
      storage.removeItem(RELAY_ACTIVE_URL_KEY)
      return
    }
    const parsed = parseRelayInput(trimmed)
    if (!("error" in parsed)) {
      storage.setItem(RELAY_ACTIVE_URL_KEY, parsed.wsUrl)
    }
  } catch {
    /* ignore storage failures */
  }
}

export function loadSavedServers(storage: StorageLike | null = defaultStorage()): RelayServerProfile[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(RELAY_SERVERS_STORAGE_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    const out: RelayServerProfile[] = []
    const seen = new Set<string>()
    for (const item of arr) {
      if (!item || typeof item !== "object") continue
      const rec = item as Record<string, unknown>
      const parsed = typeof rec.url === "string" ? parseRelayInput(rec.url) : { error: "bad" }
      if ("error" in parsed) continue
      if (seen.has(parsed.wsUrl)) continue
      seen.add(parsed.wsUrl)
      const rawFallbacks = Array.isArray(rec.fallbackUrls) ? rec.fallbackUrls : []
      const fallbackUrls: string[] = []
      for (const f of rawFallbacks) {
        if (typeof f !== "string") continue
        const fp = parseRelayInput(f)
        if ("error" in fp || fp.wsUrl === parsed.wsUrl || fallbackUrls.includes(fp.wsUrl)) continue
        fallbackUrls.push(fp.wsUrl)
        if (fallbackUrls.length >= 8) break
      }
      const relayId = typeof rec.relayId === "string" && /^[a-f0-9]{32}$/.test(rec.relayId) ? rec.relayId : undefined
      out.push({
        id: typeof rec.id === "string" && rec.id ? rec.id : parsed.wsUrl,
        name: cleanServerName(typeof rec.name === "string" ? rec.name : null) || parsed.host,
        url: parsed.wsUrl,
        host: parsed.host,
        ...(typeof rec.token === "string" && rec.token.trim() && !hasTeamCredential(rec.token) ? { token: rec.token.trim() } : {}),
        ...(relayId ? { relayId } : {}),
        ...(fallbackUrls.length ? { fallbackUrls } : {}),
        lastUsedAt: typeof rec.lastUsedAt === "number" && Number.isFinite(rec.lastUsedAt) ? rec.lastUsedAt : 0,
      })
      if (out.length >= MAX_SAVED_SERVERS) break
    }
    out.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    return out
  } catch {
    return []
  }
}

export function saveServerProfile(
  input: { url: string; name?: string; token?: string },
  storage: StorageLike | null = defaultStorage(),
): RelayServerProfile[] {
  if ((input.token && hasTeamCredential(input.token)) || (input.name && hasTeamCredential(input.name))) return loadSavedServers(storage)
  const parsed = parseRelayInput(input.url)
  if ("error" in parsed) return loadSavedServers(storage)
  const existing = loadSavedServers(storage)
  const prev = existing.find((s) => s.url === parsed.wsUrl)
  const nextProfile: RelayServerProfile = {
    id: prev?.id ?? parsed.wsUrl,
    name: cleanServerName(input.name) || prev?.name || parsed.host,
    url: parsed.wsUrl,
    host: parsed.host,
    ...(input.token && input.token.trim()
      ? { token: input.token.trim() }
      : prev?.token
        ? { token: prev.token }
        : {}),
    ...(prev?.relayId ? { relayId: prev.relayId } : {}),
    ...(prev?.fallbackUrls?.length ? { fallbackUrls: prev.fallbackUrls } : {}),
    lastUsedAt: Date.now(),
  }
  const merged = [nextProfile, ...existing.filter((s) => s.url !== parsed.wsUrl)].slice(0, MAX_SAVED_SERVERS)
  if (storage) {
    try {
      storage.setItem(RELAY_SERVERS_STORAGE_KEY, JSON.stringify(merged))
    } catch {
      /* ignore */
    }
  }
  return merged
}

/** Clear a rejected or signed-out credential without deleting the address,
 * renaming the server, or erasing a different, previously verified token. */
export function forgetServerToken(url: string, token: string, storage: StorageLike | null = defaultStorage()): RelayServerProfile[] {
  const list = loadSavedServers(storage)
  const profile = token && list.find(item => item.url === url && item.token === token)
  if (!profile) return list
  delete profile.token
  try {
    storage?.setItem(RELAY_SERVERS_STORAGE_KEY, JSON.stringify(list))
  } catch {
    // When storage is full, release the old value before retrying. Never
    // leave a signed-out credential if the browser still permits removal.
    try {
      storage?.removeItem(RELAY_SERVERS_STORAGE_KEY)
      storage?.setItem(RELAY_SERVERS_STORAGE_KEY, JSON.stringify(list))
    } catch { /* private mode */ }
  }
  return list
}

export function removeServerProfile(
  idOrUrl: string,
  storage: StorageLike | null = defaultStorage(),
): RelayServerProfile[] {
  const next = loadSavedServers(storage).filter((s) => s.id !== idOrUrl && s.url !== idOrUrl)
  if (storage) {
    try {
      storage.setItem(RELAY_SERVERS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* ignore */
    }
  }
  return next
}

/** Update verified relayId and/or alternate endpoint URLs for an existing saved server profile. */
export function updateServerProfileCandidates(
  primaryUrl: string,
  update: { relayId?: string; fallbackUrls?: string[] },
  storage: StorageLike | null = defaultStorage(),
): RelayServerProfile[] {
  const parsedPrimary = parseRelayInput(primaryUrl)
  if ("error" in parsedPrimary) return loadSavedServers(storage)
  const list = loadSavedServers(storage)
  const target = list.find((s) => s.url === parsedPrimary.wsUrl)
  if (!target) return list
  const before = target.fallbackUrls
  const previousId = target.relayId
  if (typeof update.relayId === "string" && /^[a-f0-9]{32}$/.test(update.relayId)) {
    target.relayId = update.relayId
  }
  if (Array.isArray(update.fallbackUrls)) {
    const cleaned: string[] = []
    for (const raw of update.fallbackUrls) {
      const p = parseRelayInput(raw)
      if ("error" in p || p.wsUrl === target.url || cleaned.includes(p.wsUrl)) continue
      try {
        const h = new URL(p.wsUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "")
        if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h.startsWith("127.")) continue
      } catch {
        continue
      }
      cleaned.push(p.wsUrl)
      if (cleaned.length >= 8) break
    }
    target.fallbackUrls = cleaned
    if (cleaned.length === 0) delete target.fallbackUrls
  }
  if (previousId === target.relayId && before?.length === target.fallbackUrls?.length &&
      (!before || before.every((value, index) => value === target.fallbackUrls?.[index]))) return list
  if (storage) {
    try {
      storage.setItem(RELAY_SERVERS_STORAGE_KEY, JSON.stringify(list))
    } catch {
      /* ignore */
    }
  }
  return list
}

/**
 * Priority tier for multi-endpoint racing (lower is preferred):
 *   0 = private LAN IPv4 / ULA IPv6 / .local mDNS
 *   1 = direct global IPv6 literal (e.g. campus same-/64)
 *   2 = Tailscale (100.64.0.0/10, fd7a:115c:a1e0::, *.ts.net)
 *   3 = public domain / tunnel / other
 */
export function classifyEndpointTier(wsUrl: string): number {
  let host = ""
  try {
    host = new URL(wsUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "")
  } catch {
    return 3
  }
  if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) return 0
  if (/^f[cd][0-9a-f]{2}:/.test(host) && !/^fd7a:115c:a1e0:/i.test(host)) return 0
  if (host.endsWith(".local")) return 0
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || /^fd7a:115c:a1e0:/i.test(host) || host.endsWith(".ts.net")) return 2
  if (host.includes(":")) return 1
  return 3
}

/**
 * Race `/healthz` across candidate endpoints belonging to the SAME relay instance
 * (`expectedRelayId` must match before switching), preferring LAN > IPv6 > Tailscale > Public
 * and breaking ties by latency. Skips insecure ws:// candidates on HTTPS browser pages.
 * Note: `relayId` is a non-secret routing hint only (never an authentication factor);
 * session security relies on token / identity-key auth and E2EE.
 */
type ProbeOptions = {
  primaryUrl: string
  candidates?: string[]
  expectedRelayId?: string
  pageProtocol?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

async function probeRelayEndpoints(options: ProbeOptions) {
  const {
    primaryUrl,
    candidates = [],
    expectedRelayId = "",
    pageProtocol = typeof window !== "undefined" ? window.location?.protocol || "" : "",
    timeoutMs = 700,
    fetchImpl = typeof fetch === "function" ? fetch : undefined,
  } = options
  if (!fetchImpl || !candidates.length) {
    return []
  }
  const unique: string[] = []
  for (const raw of [primaryUrl, ...candidates]) {
    const parsed = parseRelayInput(raw)
    if ("error" in parsed) continue
    if (pageProtocol === "https:" && parsed.wsUrl.startsWith("ws://")) continue
    if (!unique.includes(parsed.wsUrl)) unique.push(parsed.wsUrl)
  }
  if (unique.length <= 1) {
    return []
  }

  const results = await Promise.all(unique.map(async (wsUrl) => {
    const base = relayHttpBaseFromUrl(wsUrl)
    if (!base) return null
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    const started = Date.now()
    try {
      const res = await fetchImpl(`${base}/healthz`, { method: "GET", cache: "no-store", redirect: "error", signal: ctrl.signal })
      if (!res.ok) return null
      const data = await res.json() as Record<string, unknown>
      if (!data || data.ok !== true) return null
      const id = typeof data.relayId === "string" ? data.relayId : ""
      if (expectedRelayId && id !== expectedRelayId) return null
      return { url: wsUrl, tier: classifyEndpointTier(wsUrl), latencyMs: Date.now() - started, relayId: id }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }))

  const valid = results.filter((r): r is NonNullable<typeof r> => r !== null)
  return valid.sort((a, b) => a.tier - b.tier || a.latencyMs - b.latencyMs)
}

export async function probeFastestRelayEndpoint(options: ProbeOptions) {
  const [best] = await probeRelayEndpoints(options)
  return best
    ? { url: best.url, latencyMs: best.latencyMs, relayId: best.relayId }
    : { url: options.primaryUrl, latencyMs: null, relayId: options.expectedRelayId || "" }
}

/** A healthy HTTP endpoint can reject WebSocket upgrades. Try every
 * verified address before recycling any failed one, even if probes finish
 * before the socket closes or the ranking changes between dials. */
export class RelayEndpointRotation {
  private primary = ""
  private ranked: string[] = []
  private failed = new Set<string>()

  probed(urls: string[]): string | undefined {
    this.ranked = urls
    return this.best()
  }

  private best() {
    return this.ranked.find(url => !this.failed.has(url))
  }

  next(primary: string): string {
    if (this.primary && this.primary !== primary) {
      this.ranked = []
      this.failed.clear()
    }
    this.primary = primary
    const next = this.best()
    if (next) return next
    this.failed.clear()
    return primary
  }

  disconnected(url: string, state: { signedIn: boolean; authUnavailable: boolean; verifying: boolean }) {
    // Only a failed connection warrants trying the next address. A registry
    // outage or a local proof in progress is not evidence of a bad route.
    if (!state.signedIn && !state.authUnavailable && !state.verifying) this.failedBeforeAuth(url)
  }

  failedBeforeAuth(url: string) {
    this.failed.add(url)
  }

  authenticated(url: string) {
    this.ranked = [url]
    this.failed.clear()
  }
}

/** The authenticated connection identifies the relay. A fresh empty
 * advertisement revokes stale alternate addresses. Each alternative still
 * has to pass its own relay-id check during endpoint selection. */
export function recordDiscoveredRelayEndpoints(primaryUrl: string, update: ViewerEndpoints, storage: StorageLike) {
  const { access, relayId } = update
  const fallbackUrls = [
    ...access.lanUrls,
    ...(access.tailscaleUrl ? [access.tailscaleUrl] : []),
    ...(access.tailscaleUrls ?? []),
    ...(access.ipv6Urls ?? []),
    ...(access.publicUrl ? [access.publicUrl] : []),
  ]
  updateServerProfileCandidates(primaryUrl, { relayId, fallbackUrls }, storage)
}

/** Report the full ranked list. The fastest candidate may speak only HTTP. */
export function scheduleEndpointProbe(params: {
  primaryUrl: string
  storage: StorageLike
  isActive: () => boolean
  onCandidates: (urls: string[]) => void
}): void {
  const { primaryUrl, storage, isActive, onCandidates } = params
  if (!primaryUrl || typeof fetch !== "function") return
  const saved = loadSavedServers(storage).find((s) => s.url === primaryUrl)
  if (!saved?.relayId || !saved.fallbackUrls?.length) return
  void probeRelayEndpoints({
    primaryUrl,
    candidates: saved.fallbackUrls,
    expectedRelayId: saved.relayId,
  }).then((ranked) => {
    if (isActive()) onCandidates(ranked.map(candidate => candidate.url))
  }).catch(() => {})
}

/**
 * Resolve the effective WebSocket URL for `useRelay`.
 * Priority:
 *   1. User-selected custom server saved in localStorage (used by Android app & optional Web switch)
 *   2. Build-time `VITE_RELAY_URL`
 *   3. Same-origin `location.host` when running in a standard Web browser
 *   4. Empty string `""` when running inside the native Android app with no server configured yet
 *   5. `ws://127.0.0.1:7002/` fallback for non-HTTP dev/test environments
 */
export function resolveRelayWsUrl(
  envUrl?: string | null,
  loc?: { host: string; protocol: string } | null,
  storage: StorageLike | null = defaultStorage(),
  native: boolean = isNativeApp(),
): string {
  const custom = readActiveRelayUrl(storage)
  if (custom) return custom
  if (envUrl) return String(envUrl)
  if (!native && loc?.host && loc.protocol.startsWith("http")) {
    const proto = loc.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${loc.host}/`
  }
  if (native) return ""
  return DEFAULT_FALLBACK_WS
}

export function resolveRelayDisplayHost(
  envUrl?: string | null,
  loc?: { host: string; protocol: string } | null,
  storage: StorageLike | null = defaultStorage(),
  native: boolean = isNativeApp(),
): string {
  const custom = readActiveRelayUrl(storage)
  if (custom) return relayDisplayHostFromUrl(custom)
  if (envUrl) return relayDisplayHostFromUrl(String(envUrl))
  if (!native && loc?.host && loc.protocol.startsWith("http")) return loc.host
  if (native) return ""
  return "127.0.0.1:7002"
}

/**
 * Extract an embedded viewer token from a QR join URL fragment (`#t=<token>` or `#token=<token>`).
 * Ignores SPA hash routes (e.g. `#/live`) and preserves any sibling fragment params (e.g. `pair=...`).
 */
export function extractViewerTokenFromHash(hash: string): { token: string; restHash: string } {
  const body = String(hash || "").replace(/^#/, "")
  if (!body || body.startsWith("/")) return { token: "", restHash: body }
  let token = ""
  const kept: string[] = []
  for (const part of body.split("&")) {
    if (!part) continue
    const eq = part.indexOf("=")
    if (eq > 0) {
      const key = part.slice(0, eq).trim()
      if (key === "t" || key === "token") {
        let raw = part.slice(eq + 1)
        try {
          raw = decodeURIComponent(raw)
        } catch {
          /* keep raw */
        }
        const cleaned = raw.trim()
        if (!token && cleaned && !invalidLinkText(cleaned) && !hasTeamCredential(cleaned)) {
          token = cleaned
        }
        continue
      }
    }
    kept.push(part)
  }
  return { token, restHash: kept.join("&") }
}

type HashLocationLike = { hash: string; pathname: string; search: string }
type HashHistoryLike = { replaceState: (data: unknown, unused: string, url?: string | null) => void }

let takenViewerHashToken: string | undefined

/**
 * Consume `#t=<viewerToken>` once on page boot and immediately scrub it from
 * `window.location.hash` via `history.replaceState` so the token never lingers
 * in the address bar or browser history (and fragment `#` is never sent over HTTP).
 */
export function takeViewerTokenFromLocation(loc?: HashLocationLike, hist?: HashHistoryLike): string {
  if (!loc && takenViewerHashToken !== undefined) return takenViewerHashToken
  const l = loc ?? (typeof window !== "undefined" ? window.location : null)
  const h = hist ?? (typeof window !== "undefined" ? window.history : null)
  if (!l) return ""
  const { token, restHash } = extractViewerTokenFromHash(l.hash || "")
  if (h && restHash !== (l.hash || "").replace(/^#/, "")) {
    try {
      const nextUrl = `${l.pathname || "/"}${l.search || ""}${restHash ? `#${restHash}` : ""}`
      h.replaceState(null, "", nextUrl)
    } catch {
      /* ignore replaceState errors in restricted frames */
    }
  }
  if (!loc) takenViewerHashToken = token
  return token
}

/** Release the StrictMode boot cache once the first render has consumed it. */
export function releaseViewerLink(): void {
  takenViewerHashToken = undefined
}
