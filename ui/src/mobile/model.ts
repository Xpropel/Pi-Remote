/**
 * Pure logic layer for Chapter 3 mobile P0 (zero React / DOM deps, directly testable in Node).
 *
 * Holds only dimensions/state shared across routing, viewport, and CSS:
 * - Breakpoints: desktop shell starts at 1024; < 1024 uses mobile shell (< 768 is phone width).
 * - Routing: /m and regular paths share ?device=&session= query params (server SPA fallback covers
 *   extensionless paths, so query params are the most deployment-agnostic).
 * - Dimensions: 52 top bar, 48 device bar, 52 session row, four page padding tiers (layout v2 final).
 * - Copy: SessionMeta allows only 5 statuses; timestamps use only real updatedAt/lastActivity.
 */

/** Desktop shell threshold: matches --bp-md in design-tokens and shell/breakpoints. */
import { t, tpl, getLanguage } from "../i18n/index.ts"
export const MOBILE_SHELL_MAX = 1023
/** Phone width threshold: Chapter 3 "CSS width < 768". */
export const PHONE_MAX = 767

/** Desktop vs mobile shell boundary (< 1024 uses mobile shell; 768-1023 uses tablet content column). */
export function isMobileShellWidth(width: number): boolean {
  return Number.isFinite(width) && width <= MOBILE_SHELL_MAX
}

export function isPhoneWidth(width: number): boolean {
  return Number.isFinite(width) && width <= PHONE_MAX
}

/** §3.8 four page padding tiers: 320-359:12 / 360-430:16 / 431-600:20 / 601+:24. */
export function pagePadding(width: number): number {
  if (!Number.isFinite(width) || width < 360) return 12
  if (width <= 430) return 16
  if (width <= 600) return 20
  return 24
}

/** Max content column width; widens to 760 in short landscape (§3.2.4). */
export function contentMaxWidth(height: number): number {
  return height <= 480 ? 760 : 720
}

/** Whether content column cap applies (<=600 is full width, uncapped). */
export function usesContentMax(width: number): boolean {
  return width > 600
}

export function isCompactHeight(height: number): boolean {
  return Number.isFinite(height) && height <= 620
}

export function isShortHeight(height: number): boolean {
  return Number.isFinite(height) && height <= 480
}

/** Top bar content height: fixed at 52 in layout v2 (touch targets forbid shrinking on short screens). */
export function topBarHeight(_height: number): number {
  return 52
}

/** Device context bar: fixed at 48 in layout v2. */
export function deviceBarHeight(_height: number): number {
  return 48
}

/** Minimum session row height: fixed at 52 in layout v2 (title 14/19 + subtitle 12/17 + 7x2 padding). */
export function sessionRowHeight(_height: number): number {
  return 52
}

export type MobileRoute =
  | { screen: "index"; deviceId?: string }
  | { screen: "conversation"; sessionId: string; deviceId?: string }

function clean(value: string | null): string {
  return (value || "").trim()
}

/** Parse location.search; no session means list view. */
export function parseMobileRoute(search: string): MobileRoute {
  const params = new URLSearchParams(search)
  const sessionId = clean(params.get("session"))
  const deviceId = clean(params.get("device"))
  if (sessionId) return deviceId ? { screen: "conversation", sessionId, deviceId } : { screen: "conversation", sessionId }
  return deviceId ? { screen: "index", deviceId } : { screen: "index" }
}

/**
 * Build route URL: preserves unrelated query params and updates/removes only device and session.
 * List view keeps device (so refresh returns to the same device); chat view writes both device and session.
 */
export function mobileRouteUrl(pathname: string, search: string, hash: string, route: MobileRoute): string {
  const params = new URLSearchParams(search)
  if (route.deviceId) params.set("device", route.deviceId)
  else params.delete("device")
  if (route.screen === "conversation") params.set("session", route.sessionId)
  else params.delete("session")
  const query = params.toString()
  return `${pathname}${query ? `?${query}` : ""}${hash || ""}`
}

export function routeSession(route: MobileRoute): string {
  return route.screen === "conversation" ? route.sessionId : ""
}

/** SessionMeta allows only these 5 localized labels so internal terms never leak to the top bar. */
export type MobileStatus = string

export type MobileStatusInput = {
  online: boolean
  everConnected: boolean
  busy: boolean
  roomDown?: boolean
  hasDevice?: boolean
  deviceOnline?: boolean | null
}

export function mobileStatusText(input: MobileStatusInput): MobileStatus {
  if (input.hasDevice && input.deviceOnline === false) return t("Waiting for device to come online")
  if (input.roomDown) return t("Disconnected")
  if (!input.online) return input.everConnected ? t("Disconnected") : t("Connecting")
  if (input.busy) return t("Outputting")
  return t("Connected")
}

export type StatusTone = "ok" | "warn" | "bad"

export function mobileStatusTone(status: MobileStatus): StatusTone {
  if (status === t("Connected") || status === t("Outputting")) return "ok"
  if (status === t("Connecting")) return "warn"
  return "bad"
}

/** SessionMeta "device · status" format; falls back to "Local" when the device name is missing. */
export function mobileMetaText(deviceName: string | null | undefined, status: MobileStatus): string {
  return `${clean(deviceName || "") || t("Local")} · ${status}`
}

/** Second line of the device row: connection status and session count. */
export function deviceContextText(online: boolean, sessionCount: number): string {
  return tpl`${online ? t("Connected") : t("Not connected")} · ${sessionCount} sessions`
}

/** Home device bar session count: device roster in device mode, open rooms in local mode. */
export function deviceSessionCount(deviceMode: boolean, listedCount: number, roomCount: number): number {
  return deviceMode ? listedCount : roomCount
}

/**
 * Trailing timestamp on session row: uses only real updatedAt / lastActivity; returns empty string when absent.
 * Matches desktop sidebar relativeTime copy but stays a standalone pure fn so the mobile layer avoids importing
 * parts.tsx (source test forbids relativeTime in parts.tsx).
 */
export function mobileSessionTime(ts: number | null | undefined, now = Date.now()): string {
  const at = Number(ts) || 0
  if (!at) return ""
  const diff = now - at
  if (diff < 60_000) return t("Just now")
  if (diff < 3_600_000) return tpl`${Math.floor(diff / 60_000)} minutes ago`
  if (diff < 86_400_000) return tpl`${Math.floor(diff / 3_600_000)} hours ago`
  if (diff < 7 * 86_400_000) return tpl`${Math.floor(diff / 86_400_000)} days ago`
  const date = new Date(at)
  return tpl`${date.getMonth() + 1}/${date.getDate()}`
}

/** Routing check: treat current page as list or conversation. */
export function routeIsConversation(route: MobileRoute): route is Extract<MobileRoute, { screen: "conversation" }> {
  return route.screen === "conversation"
}

/** When visible height < 560, P1 Sheet/Peek merges with Half; P0 reserves the predicate for tests. */
export function sheetMiddleHeight(height: number): number {
  return height < 560 ? 0.64 : 0.56
}


/** Device switcher sheet ordering: current device pinned first, then online, then most recently seen. */
export type SwitcherDevice = {
  id: string
  name: string
  online: boolean
  lastAttachAt: number | null
}

export function sortDevicesForSwitcher<T extends SwitcherDevice>(devices: readonly T[], selectedId: string | null | undefined): T[] {
  const current = selectedId ? devices.find((device) => device.id === selectedId) || null : null
  const rest = devices.filter((device) => device.id !== current?.id).sort((a, b) => {
    const online = Number(b.online) - Number(a.online)
    if (online) return online
    const recent = (Number(b.lastAttachAt) || 0) - (Number(a.lastAttachAt) || 0)
    if (recent) return recent
    return a.name.localeCompare(b.name, getLanguage()) || a.id.localeCompare(b.id)
  })
  return current ? [current, ...rest] : rest
}
