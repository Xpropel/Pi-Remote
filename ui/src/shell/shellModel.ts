/**
 * Pure display logic for the desktop shell (no React / DOM), shared by Sidebar / TopBar / tests.
 *
 * Data discipline: reads real relay fields only. ListedSession has no last-message preview,
 * so subtitles show cwd only; updatedAt falls back to room lastActivity, or stays empty when neither exists.
 */
import type { DesktopBreakpoint } from "./breakpoints.ts"
import { t, tpl } from "../i18n/index.ts"

export type SidebarMode = "expanded" | "rail"

export type SessionRowLike = {
  id: string
  title: string
  cwd: string
  openable: boolean
  busy: boolean
  updatedAt: number
}

export type RoomLike = {
  id: string
  lastActivity: number
}

/** md (1024-1279) defaults to rail; lg+ defaults to expanded. */
export function sidebarDefault(bp: DesktopBreakpoint): SidebarMode {
  return bp === "md" ? "rail" : "expanded"
}

/** Sidebar width matching layout CSS vars (for tests / a11y labels only, not layout calculation). */
export function sidebarWidth(bp: DesktopBreakpoint, mode: SidebarMode): number {
  if (mode === "rail") return 48
  return bp === "md" ? 240 : 256
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function hhmm(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * Four-tier session timestamp format (§2.5.3):
 * today -> HH:mm; yesterday -> Yesterday HH:mm; this year -> M/d; prior years -> yyyy/M/d.
 * Returns "" when no valid timestamp exists (0 / NaN / negative).
 */
export function sessionTimeLabel(updatedAt: number, now = Date.now()): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return ""
  const then = new Date(updatedAt)
  const current = new Date(now)
  if (!Number.isFinite(then.getTime()) || !Number.isFinite(current.getTime())) return ""
  const dayDelta = Math.round((startOfDay(current) - startOfDay(then)) / 86_400_000)
  if (dayDelta <= 0) return hhmm(then)
  if (dayDelta === 1) return tpl`Yesterday ${hhmm(then)}`
  if (then.getFullYear() === current.getFullYear()) return tpl`${then.getMonth() + 1}/${then.getDate()}`
  return `${then.getFullYear()}/${then.getMonth() + 1}/${then.getDate()}`
}

/** Subtitle fallback: cwd only; empty when missing (never impersonates last message with firstMessage). */
export function sessionPreview(row: Pick<SessionRowLike, "cwd">): string {
  return row.cwd || ""
}

/** Active rooms have updatedAt zeroed by mergeDeviceSessions; fill from relay lastActivity. */
export function sessionActivityAt(row: Pick<SessionRowLike, "id" | "updatedAt">, rooms: readonly RoomLike[]): number {
  if (Number.isFinite(row.updatedAt) && row.updatedAt > 0) return row.updatedAt
  const room = rooms.find((item) => item.id === row.id)
  return room && Number.isFinite(room.lastActivity) && room.lastActivity > 0 ? room.lastActivity : 0
}

export type LinkState = "connected" | "reconnecting" | "offline"

/** §2.7.2: after 30s disconnected, pill/dot degrades from "Reconnecting" to "Offline". */
export const LINK_DEGRADE_MS = 30_000
/** §2.7.2: turns green on recovery, then fades out in 200ms after 1.6s. */
export const LINK_RECOVERED_MS = 1_600
export const LINK_RECOVERED_FADE_MS = 200

/**
 * Link state mapping (avoids rendering raw relay.status prose).
 * useLinkState layers the 30s degradation and recovery states on top; this returns immediate three-state status.
 */
export function linkStateOf(input: { authed: boolean; everConnected: boolean; retryAt: number | null }): LinkState {
  if (input.authed) return "connected"
  if (input.everConnected || input.retryAt != null) return "reconnecting"
  return "offline"
}

/** Apply outage duration: degrades only "reconnecting" to "offline" (never flags initial connect as offline). */
export function degradedLinkState(state: LinkState, downForMs: number): LinkState {
  if (state !== "reconnecting") return state
  return Number.isFinite(downForMs) && downForMs >= LINK_DEGRADE_MS ? "offline" : "reconnecting"
}

export function linkLabel(state: LinkState): string {
  if (state === "connected") return t("Connected")
  if (state === "reconnecting") return t("Reconnecting")
  return t("Offline")
}

/** Status dot color is owned by CSS tokens; returns stable semantic tone only. */
export function linkTone(state: LinkState): "ok" | "warn" | "muted" {
  return state === "connected" ? "ok" : state === "reconnecting" ? "warn" : "muted"
}
