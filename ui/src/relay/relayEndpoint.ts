/**
 * Multi-server relay endpoint parser & localStorage profile store.
 *
 * Pure TypeScript (zero React dependencies) so Node unit tests can exercise
 * URL/link normalization, share/pair link extraction, and server profile CRUD
 * directly. Used by both Web (optional custom server) and the Capacitor Android
 * app (where there is no same-origin relay host).
 */
import { normalizePairCodeInput } from "./pairLink.ts"
import { t } from "../i18n/index.ts"

import { hasTeamCredential } from "./credentials.ts"
export { hasTeamCredential }
export const teamCredentialHint = () => t("Choose Team to use a member key or invitation.")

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
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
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
    const name = extractParamFromQueryOrHash(deep, ["name"]) || inner.name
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
      out.push({
        id: typeof rec.id === "string" && rec.id ? rec.id : parsed.wsUrl,
        name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim().slice(0, 64) : parsed.host,
        url: parsed.wsUrl,
        host: parsed.host,
        ...(typeof rec.token === "string" && rec.token.trim() && !hasTeamCredential(rec.token) ? { token: rec.token.trim() } : {}),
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
    name: (input.name && input.name.trim().slice(0, 64)) || prev?.name || parsed.host,
    url: parsed.wsUrl,
    host: parsed.host,
    ...(input.token && input.token.trim()
      ? { token: input.token.trim() }
      : prev?.token
        ? { token: prev.token }
        : {}),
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
        if (!token && cleaned && !/[\u0000-\u001f\u007f\s]/.test(cleaned)) {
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
