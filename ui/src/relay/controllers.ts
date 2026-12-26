/**
 * Remote control devices ("Pi Remote": Web / Phone / Tablet / Native App) client helpers
 * and deployment address selection for Devices and the Add controller panel.
 *
 * Pure TypeScript (no React runtime dependency) so `node --test` can import directly.
 */
import { isAndroidNative, isIosNative, isNativeApp, relayHttpBaseFromUrl } from "./relayEndpoint.ts"
import type { ControllerUpdate } from "./data/contract.generated.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { t, tpl } from "../i18n/index.ts"

type ControllerRow = ControllerUpdate["controllers"][number]
export type RemoteControllerCategory = ControllerRow["category"]
export type RemoteControllerPlatform = ControllerRow["platform"]
export type RemoteControllerAppKind = ControllerRow["appKind"]
export type RemoteController = ControllerRow & { self: boolean }

export interface RemoteControllersCounts {
  total: number
  web: number
  phone: number
  tablet: number
}

export type DeploymentAccessInfo = ControllerUpdate["access"]

export interface RemoteControllersState {
  loaded: boolean
  refreshing: boolean
  error?: string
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
  loaded: false,
  refreshing: false,
  controllers: [],
  counts: { total: 0, web: 0, phone: 0, tablet: 0 },
  access: EMPTY_DEPLOYMENT_ACCESS,
}

export interface LocalControllerClientMeta {
  deviceType: RemoteControllerCategory
  appKind: RemoteControllerAppKind
  platform: RemoteControllerPlatform
  browser: string
  label: string
}

/** Detect this browser / phone / tablet / native App's own controller profile for the auth handshake. */
export function detectLocalControllerMeta(env?: {
  userAgent?: string
  maxTouchPoints?: number
  standalone?: boolean
  androidNative?: boolean
  iosNative?: boolean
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

  return {
    deviceType,
    appKind,
    platform,
    browser,
    label,
  }
}

/** Derive counts and the local badge from a validated account snapshot.
 * A malformed or stale roster must never label a different device as us. */
export function controllerView(snapshot: ControllerUpdate, selfId: string): RemoteControllersState | null {
  const counts = { total: snapshot.controllers.length, web: 0, phone: 0, tablet: 0 }
  const seen = new Set<string>()
  const controllers: RemoteController[] = []
  for (const row of snapshot.controllers) {
    if (seen.has(row.id)) return null
    seen.add(row.id)
    counts[row.category]++
    const item = { ...row, label: localizeServerMessage(row.label), self: row.id === selfId }
    if (item.self) controllers.unshift(item)
    else controllers.push(item)
  }
  if (!seen.has(selfId)) return null
  return { loaded: true, refreshing: false, controllers, counts, access: snapshot.access }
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
