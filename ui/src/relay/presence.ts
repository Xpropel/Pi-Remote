/** Display semantics for connection and session state (pure logic, no React): shared by header status line, tab title, and disconnect banner.
 *  Keep three disconnect states distinct (DOC/40 §10): web-to-server = "Disconnected / Reconnecting", device without attach = "Not connected",
 *  stopped session = "Ended"; never show "Offline" to users. */
// test/ui-sync.test.mjs runs .ts sources directly in Node, so relative imports must include extensions
import { baseName } from "./devices.ts"
import type { AttentionKind } from "./attention.ts"
import { t, tpl } from "../i18n/index.ts"

export type LinkInput = {
  token: string
  authed: boolean
  /** Token has connected once before: subsequent disconnects count as "reconnecting", otherwise "can't connect" */
  everConnected: boolean
  /** Scheduled next reconnect timestamp; null while connecting or connected */
  retryAt: number | null
}

export type LinkView =
  | { kind: "ok" }
  | { kind: "first" }
  | { kind: "waiting"; seconds: number; first: boolean }
  | { kind: "reconnecting" }

/** ok = connected (or on login screen); first = initial connect; waiting = disconnected awaiting retry; reconnecting = disconnected actively retrying */
export function linkView(input: LinkInput, now: number): LinkView {
  if (!input.token || input.authed) return { kind: "ok" }
  if (input.retryAt != null) return { kind: "waiting", seconds: Math.max(0, Math.ceil((input.retryAt - now) / 1000)), first: !input.everConnected }
  return input.everConnected ? { kind: "reconnecting" } : { kind: "first" }
}

/**
 * Shared connection semantics across UI (account line 2, connection status, composer reason, tray): when browser reports navigator.onLine=false,
 * treat as "reconnecting" immediately instead of waiting for socket close. On real network loss WebSocket waits for heartbeat timeout (PING_INTERVAL_MS 25s, up to ~50s),
 * so authed-only checks would still claim "Connected" while composer says "Server disconnected" (integration test L16).
 */
export function pageLinkView(input: LinkInput & { browserOnline: boolean }, now: number): LinkView {
  return input.browserOnline ? linkView(input, now) : { kind: "reconnecting" }
}

/** Show loading bar only during initial connect (never connected, not awaiting retry); reconnect belongs to banner, never both */
export function firstConnecting(input: LinkInput): boolean {
  return linkView(input, 0).kind === "first"
}

export function linkBannerText(view: LinkView): string {
  if (view.kind === "waiting") return view.first ? tpl`Unable to connect to server; retrying in ${view.seconds} seconds` : tpl`Connection to server lost. Reconnecting in ${view.seconds} seconds`
  if (view.kind === "reconnecting") return t("Reconnecting to server…")
  return ""
}

export function roomStatusText(room: { online: boolean; busy: boolean }): string {
  return room.online ? (room.busy ? t("Running") : t("Online")) : t("Ended")
}

export type HeaderInput = {
  room: { cwd: string | null } | null
  authed: boolean
  everConnected: boolean
  online: boolean
  /** Local pi disconnect confirmed; omit "Ended" during the brief transition right after disconnect/switch to avoid flicker */
  roomDown: boolean
  busy: boolean
  /** Selected device when roster is active; null when no roster (old relay) */
  device: { name: string; online: boolean } | null
}

/** Header status line: shows connection status, directory, and device only; model/level/usage live above/below composer. */
export function headerMeta(input: HeaderInput): string[] {
  const status = !input.authed
    ? input.everConnected ? t("Server disconnected") : t("Connecting")
    : input.device && !input.device.online
      ? t("Device not connected")
      : input.room && (input.online || input.roomDown)
        ? roomStatusText(input)
        : ""
  return [status, input.room?.cwd ? baseName(input.room.cwd) : "", input.device?.name || ""].filter(Boolean)
}

export type TitleInput = {
  /** Current session name; empty string when none selected */
  room: string
  busy: boolean
  /** Turn finished while tab was in background and user hasn't returned yet */
  unseenDone: boolean
  /** Previously connected, now disconnected */
  linkLost: boolean
  /**
   * P9 fix line W (review-1 P2-2): any pending "waiting for your response" (kind==="waiting" in attentionItemsOf,
   * including waiting / waitingPrompt in other rooms). Title prefix "? " overrides "● " (running) and "✓".
   */
  waiting?: boolean
}

export type TitleTrack = { busy: boolean; roomId: string; unseen: boolean }

/** "Background done" flag: set when same session transitions running -> idle while hidden; cleared on re-run or session switch (also on tab focus, see usePageTitle) */
export function nextUnseen(prev: TitleTrack, next: { busy: boolean; roomId: string; hidden: boolean }): boolean {
  if (next.roomId !== prev.roomId || next.busy) return false
  if (prev.busy && next.hidden) return true
  return prev.unseen
}

/**
 * Tab title: prefix comes first so it stays visible on narrow tabs.
 * Priority (review-1 P2-2): disconnected > waiting "? " > running "● " > background done "✓".
 * Waiting overrides running and done (disconnect still stays first since web can't reply while disconnected).
 */
export function pageTitle(input: TitleInput): string {
  const base = input.room ? `${input.room} · pi` : "pi"
  if (input.linkLost) return tpl`Disconnected · ${base}`
  if (input.waiting) return `? ${base}`
  if (input.busy) return `● ${base}`
  if (input.unseenDone) return `✓ ${base}`
  return base
}

/* ---------------- Attention dot semantics (P3-6): shared by sidebar rows and pending list ---------------- */

export type AttentionDotTone = "success" | "warning" | "danger" | "muted"
export type AttentionDot = { tone: AttentionDotTone; pulse: boolean; label: string }

/**
 * Attention dot semantic table (pure function; separates concerns from linkView: linkView owns connectivity, this table owns
 * "does this session need attention"). Priority: attention item > running > online / ended.
 * tone is a semantic name mapped to CSS tokens; dot is always solid, pulse controls breathing -- no presentation details here.
 * Running rows render with the existing spinner, matching success + pulse (only one indicator slot per row).
 */
export function attentionDotOf(input: {
  /** attentionForRoom result; device-offline never attaches to a row, but pending items also query this table for dots */
  item: { kind: AttentionKind } | null
  busy: boolean
  online: boolean
}): AttentionDot {
  switch (input.item?.kind) {
    case "waiting":
      return { tone: "warning", pulse: true, label: t("Waiting for your response") }
    case "error":
      return { tone: "danger", pulse: false, label: t("Turn failed") }
    case "done":
      return { tone: "success", pulse: false, label: t("Completed, unread") }
    case "device-offline":
      return { tone: "danger", pulse: false, label: t("Device not connected") }
  }
  if (input.busy) return { tone: "success", pulse: true, label: t("Running") }
  if (!input.online) return { tone: "muted", pulse: false, label: t("Ended") }
  return { tone: "success", pulse: false, label: t("Online") }
}
