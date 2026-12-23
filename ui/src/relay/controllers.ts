/**
 * Remote control devices ("Pi Remote": Web / Phone / Tablet / Native App) client helpers
 * & deployment access URL resolution for the v2.2.2 "Devices" page and "Add controller" QR panel.
 *
 * Pure TypeScript (no React runtime dependency) so `node --test` can import directly.
 */
import { isAndroidNative, isIosNative, isNativeApp, relayHttpBaseFromUrl } from "./relayEndpoint.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { t, tpl } from "../i18n/index.ts"

export type RemoteControllerCategory = "web" | "phone" | "tablet"
export type RemoteControllerAppKind = "web" | "android_app" | "ios_app" | "pwa"
export type RemoteControllerPlatform = "macos" | "windows" | "linux" | "ios" | "ipados" | "android" | "unknown"

export interface RemoteController {
  id: string
  category: RemoteControllerCategory
  appKind: RemoteControllerAppKind
  platform: RemoteControllerPlatform
  browser: string
  label: string
  version: string
  connectedAt: number
  currentRoomId: string | null
  self: boolean
}

export interface RemoteControllersCounts {
  total: number
  web: number
  phone: number
  tablet: number
}

export interface DeploymentAccessInfo {
  publicUrl: string
  lanUrls: string[]
  tailscaleUrl?: string
  tailscaleUrls?: string[]
  ipv6Urls?: string[]
  viewerPort: number
  serverName: string
}

export interface RemoteControllersState {
  supported: boolean
  loaded: boolean
  controllers: RemoteController[]
  counts: RemoteControllersCounts
  access: DeploymentAccessInfo
}

export const EMPTY_DEPLOYMENT_ACCESS: DeploymentAccessInfo = {
  publicUrl: "",
  lanUrls: [],
  viewerPort: 7002,
  serverName: "",
}

export const EMPTY_CONTROLLERS_STATE: RemoteControllersState = {
  supported: false,
  loaded: false,
  controllers: [],
  counts: { total: 0, web: 0, phone: 0, tablet: 0 },
  access: EMPTY_DEPLOYMENT_ACCESS,
}

const INSTANCE_ID_KEY = "pi_remote_controller_instance_id"

function readOrCreateInstanceId(): string {
  try {
    if (typeof window === "undefined" || !window.localStorage) return ""
    const existing = window.localStorage.getItem(INSTANCE_ID_KEY)
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing
    const bytes = new Uint8Array(8)
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(bytes)
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
    }
    const created = "ci_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
    window.localStorage.setItem(INSTANCE_ID_KEY, created)
    return created
  } catch {
    return ""
  }
}

export interface LocalControllerClientMeta {
  deviceType: RemoteControllerCategory
  appKind: RemoteControllerAppKind
  platform: RemoteControllerPlatform
  browser: string
  label: string
  instanceId?: string
}

/** Detect this browser / phone / tablet / native App's own controller profile for the auth handshake. */
export function detectLocalControllerMeta(env?: {
  userAgent?: string
  maxTouchPoints?: number
  standalone?: boolean
  androidNative?: boolean
  iosNative?: boolean
  instanceId?: string
}): LocalControllerClientMeta {
  const ua = env?.userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent || "" : "")
  const touchPoints = env?.maxTouchPoints ?? (typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0)
  const androidApp = env?.androidNative ?? isAndroidNative()
  const iosApp = env?.iosNative ?? isIosNative()
  const standalone =
    env?.standalone ??
    (typeof window !== "undefined" &&
      (window.matchMedia?.("(display-mode: standalone)")?.matches ||
        Boolean((navigator as { standalone?: boolean } | undefined)?.standalone)))

  const isIpad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1)
  const isIphone = /iPhone|iPod/i.test(ua)
  const isAndroid = /Android/i.test(ua) || androidApp

  let platform: RemoteControllerPlatform = "unknown"
  if (isIpad) platform = "ipados"
  else if (isIphone || iosApp) platform = "ios"
  else if (isAndroid) platform = "android"
  else if (/Macintosh|Mac OS X/i.test(ua)) platform = "macos"
  else if (/Windows/i.test(ua)) platform = "windows"
  else if (/Linux|X11|CrOS/i.test(ua)) platform = "linux"

  let deviceType: RemoteControllerCategory = "web"
  if (isIpad || (isAndroid && !/Mobile/i.test(ua) && /Tablet|Pad|SM-T|SM-X/i.test(ua)) || /Tablet|PlayBook|Silk/i.test(ua)) {
    deviceType = "tablet"
  } else if (isIphone || (isAndroid && (/Mobile/i.test(ua) || androidApp)) || iosApp) {
    deviceType = "phone"
  } else if (isAndroid) {
    deviceType = "tablet"
  }

  let appKind: RemoteControllerAppKind = "web"
  if (androidApp) appKind = "android_app"
  else if (iosApp) appKind = "ios_app"
  else if (standalone) appKind = "pwa"

  let browser = "Browser"
  if (androidApp || iosApp) browser = "Pi-Remote App"
  else if (/EdgA?|EdgiOS|Edge\//i.test(ua)) browser = "Edge"
  else if (/Firefox|FxiOS/i.test(ua)) browser = "Firefox"
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera"
  else if (/Chrome|CriOS/i.test(ua)) browser = "Chrome"
  else if (/Safari/i.test(ua) && (platform === "macos" || platform === "ios" || platform === "ipados")) browser = "Safari"

  let label = t("Web Browser")
  if (appKind === "ios_app") label = deviceType === "tablet" ? "iPad · iOS App" : "iPhone · iOS App"
  else if (appKind === "android_app") label = deviceType === "tablet" ? t("Android Tablet · App") : t("Android Phone · App")
  else {
    const platName =
      platform === "macos"
        ? "macOS"
        : platform === "windows"
          ? "Windows"
          : platform === "linux"
            ? "Linux"
            : platform === "ipados"
              ? "iPad"
              : platform === "ios"
                ? "iPhone"
                : platform === "android"
                  ? deviceType === "tablet"
                    ? t("Android Tablet")
                    : t("Android Phone")
                  : deviceType === "phone"
                    ? t("Phone")
                    : deviceType === "tablet"
                      ? t("Tablet")
                      : "Web"
    label = appKind === "pwa" ? `${platName} · PWA` : browser !== "Browser" ? `${platName} · ${browser}` : tpl`${platName} · Web`
  }

  const instanceId = env?.instanceId !== undefined ? env.instanceId : readOrCreateInstanceId()
  return {
    deviceType,
    appKind,
    platform,
    browser,
    label,
    ...(instanceId ? { instanceId } : null),
  }
}

function cleanCategory(raw: unknown): RemoteControllerCategory {
  return raw === "phone" || raw === "tablet" || raw === "web" ? raw : "web"
}

function cleanAppKind(raw: unknown): RemoteControllerAppKind {
  return raw === "android_app" || raw === "ios_app" || raw === "pwa" || raw === "web" ? raw : "web"
}

function cleanPlatform(raw: unknown): RemoteControllerPlatform {
  return raw === "macos" || raw === "windows" || raw === "linux" || raw === "ios" || raw === "ipados" || raw === "android"
    ? raw
    : "unknown"
}

/** Normalize a relay `controllers_state` or `controllers_update` payload safely. */
export function normalizeControllersPayload(msg: Record<string, unknown>): RemoteControllersState {
  const rawList = Array.isArray(msg.controllers) ? msg.controllers : []
  const controllers: RemoteController[] = []
  const counts: RemoteControllersCounts = { total: 0, web: 0, phone: 0, tablet: 0 }
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `ctrl_${controllers.length}`
    const category = cleanCategory(rec.category)
    const appKind = cleanAppKind(rec.appKind)
    const platform = cleanPlatform(rec.platform)
    const browser = typeof rec.browser === "string" ? rec.browser.trim() : ""
    const rawLabel = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : t("Web Browser")
    const label = localizeServerMessage(rawLabel)
    const version = typeof rec.version === "string" ? rec.version.trim() : ""
    const connectedAt = typeof rec.connectedAt === "number" && Number.isFinite(rec.connectedAt) ? rec.connectedAt : 0
    const currentRoomId = typeof rec.currentRoomId === "string" && rec.currentRoomId ? rec.currentRoomId : null
    const self = rec.self === true
    counts.total += 1
    counts[category] += 1
    controllers.push({ id, category, appKind, platform, browser, label, version, connectedAt, currentRoomId, self })
  }
  const rawAccess = msg.access && typeof msg.access === "object" ? (msg.access as Record<string, unknown>) : {}
  const publicUrl = typeof rawAccess.publicUrl === "string" ? rawAccess.publicUrl.trim() : ""
  const urlList = (raw: unknown) => Array.isArray(raw)
    ? raw.filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u.trim())).map((u) => u.trim())
    : []
  const lanUrls = urlList(rawAccess.lanUrls)
  const tailscaleUrl = typeof rawAccess.tailscaleUrl === "string" ? rawAccess.tailscaleUrl.trim() : ""
  const tailscaleUrls = urlList(rawAccess.tailscaleUrls)
  const ipv6Urls = urlList(rawAccess.ipv6Urls)
  const viewerPort = typeof rawAccess.viewerPort === "number" && Number.isFinite(rawAccess.viewerPort) ? rawAccess.viewerPort : 7002
  const serverName = typeof rawAccess.serverName === "string" ? rawAccess.serverName.trim() : ""
  return {
    supported: true,
    loaded: true,
    controllers,
    counts,
    access: {
      publicUrl,
      lanUrls,
      ...(tailscaleUrl ? { tailscaleUrl } : {}),
      ...(tailscaleUrls.length ? { tailscaleUrls } : {}),
      ...(ipv6Urls.length ? { ipv6Urls } : {}),
      viewerPort,
      serverName,
    },
  }
}

/** Honest fallback showing at least this client when talking to an older relay (< v2.2.2). */
export function buildLocalFallbackControllersState(now = Date.now()): RemoteControllersState {
  const local = detectLocalControllerMeta()
  const selfItem: RemoteController = {
    id: local.instanceId || "self",
    category: local.deviceType,
    appKind: local.appKind,
    platform: local.platform,
    browser: local.browser,
    label: local.label,
    version: "",
    connectedAt: now,
    currentRoomId: null,
    self: true,
  }
  return {
    supported: false,
    loaded: true,
    controllers: [selfItem],
    counts: {
      total: 1,
      web: local.deviceType === "web" ? 1 : 0,
      phone: local.deviceType === "phone" ? 1 : 0,
      tablet: local.deviceType === "tablet" ? 1 : 0,
    },
    access: EMPTY_DEPLOYMENT_ACCESS,
  }
}

export function normalizeOriginUrl(raw: string): string {
  const trimmed = String(raw || "").trim()
  if (!trimmed) return ""
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return ""
    if (!parsed.host || parsed.username || parsed.password || ["0.0.0.0", "[::]"].includes(parsed.hostname)) return ""
    const cleanPath = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") + "/" : "/"
    return `${parsed.protocol}//${parsed.host}${cleanPath}`
  } catch {
    return ""
  }
}

export function isLoopbackOrigin(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "")
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.startsWith("127.") || host.endsWith(".localhost")
  } catch {
    return false
  }
}

export interface ControllerAccessOption {
  url: string
  kind: "public" | "tailscale" | "current" | "lan" | "ipv6" | "loopback"
  title: string
  badge: string
}

/**
 * Merge relay deployment access URLs (`publicUrl`, `lanUrls`) with the active relay/browser URL
 * so even when opened on `http://127.0.0.1:7002/`, the QR panel defaults to a real phone-reachable URL.
 */
export function buildControllerAccessOptions(
  access: DeploymentAccessInfo | null | undefined,
  ctx?: { relayUrl?: string; pageOrigin?: string; native?: boolean },
): ControllerAccessOption[] {
  const out: ControllerAccessOption[] = []
  const seen = new Set<string>()
  const push = (rawUrl: string, kind: ControllerAccessOption["kind"], title: string, badge: string) => {
    const url = normalizeOriginUrl(rawUrl)
    if (!url || seen.has(url)) return
    seen.add(url)
    out.push({ url, kind, title, badge })
  }

  // 1. Deployment-advertised public / temporary tunnel URL (highest priority for cross-network phone scan)
  if (access?.publicUrl) {
    const isTunnel = /\.trycloudflare\.com$/i.test(new URL(normalizeOriginUrl(access.publicUrl) || "http://x").hostname)
    push(access.publicUrl, "public", isTunnel ? t("Temporary random tunnel domain") : t("Deployed public URL"), t("Public"))
  }

  // 2. Current active server / page origin if it is NOT loopback (e.g. cloud IP, custom domain, tunnel browser tab)
  const relayHttp = ctx?.relayUrl ? relayHttpBaseFromUrl(ctx.relayUrl) : ""
  const native = ctx?.native ?? isNativeApp()
  const pageOrigin = !native ? ctx?.pageOrigin ?? (typeof location !== "undefined" ? location.origin : "") : ""
  const currentCandidate = normalizeOriginUrl(relayHttp || pageOrigin)
  if (currentCandidate && !isLoopbackOrigin(currentCandidate)) {
    const isPrivateIp = /^https?:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      currentCandidate,
    )
    push(currentCandidate, isPrivateIp ? "lan" : "current", t("Current URL"), isPrivateIp ? t("LAN") : t("Current"))
  }

  // 3. Deployment-detected LAN IPv4 addresses (same Wi-Fi scan when desktop is on 127.0.0.1)
  for (const lan of access?.lanUrls ?? []) {
    push(lan, "lan", t("LAN URL (same Wi-Fi)"), t("LAN"))
  }

  // 3b. Tailscale Serve HTTPS URL & direct tailnet IPv4 URLs (separate from plain LAN candidates)
  if (access?.tailscaleUrl) {
    push(access.tailscaleUrl, "tailscale", "Tailscale Serve (HTTPS)", "Tailscale")
  }
  for (const ts of access?.tailscaleUrls ?? []) {
    push(ts, "tailscale", "Tailscale", "Tailscale")
  }

  // 3c. Opt-in same-/64 IPv6 LAN addresses
  for (const v6 of access?.ipv6Urls ?? []) {
    push(v6, "ipv6", "IPv6 LAN", "IPv6")
  }

  // 4. Last-resort loopback fallback (UI displays a warning when only loopback is available)
  if (out.length === 0 && currentCandidate) {
    push(currentCandidate, "loopback", t("Local loopback only"), t("Local"))
  }
  return out
}

export type ControllerQrMode = "join" | "app" | "url"

/** Build the exact QR payload string for "Add controller" (matches deploy/lib/local-qr.cjs & parseRelayInput). */
export function buildControllerJoinPayload(
  rawOrigin: string,
  options: { mode: ControllerQrMode; viewerToken?: string; serverName?: string },
): string {
  const clean = normalizeOriginUrl(rawOrigin)
  if (!clean || isLoopbackOrigin(clean)) return ""
  const token = String(options.viewerToken || "").trim()
  if (options.mode === "url") return clean
  if (options.mode === "app") {
    const baseNoSlash = clean.endsWith("/") && new URL(clean).pathname === "/" ? clean.slice(0, -1) : clean
    const params = new URLSearchParams()
    params.set("url", baseNoSlash)
    if (token) params.set("token", token)
    const name = String(options.serverName || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64)
    if (name) params.set("name", name)
    return `pi-remote://connect?${params.toString()}`
  }
  return token ? `${clean}#t=${encodeURIComponent(token)}` : clean
}

/** Send `controllers_get` over an authenticated viewer WebSocket. */
export function sendControllersGetFrame(ws: WebSocket | null): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false
  try {
    ws.send(JSON.stringify({ type: "controllers_get" }))
    return true
  } catch {
    return false
  }
}
