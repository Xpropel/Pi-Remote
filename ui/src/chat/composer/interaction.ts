/** Pure logic and single numeric source of truth for Chapter 5 interaction feel.
 *
 *  No React/DOM dependencies here so Node can unit-test directly. Same-named CSS values must
 *  stay aligned (test/chapter5-composer.test.mjs asserts against source); components only consume
 *  constants to prevent hover, press, transition, and scroll-to-bottom timings from drifting.
 */

/** Hover show/hide: 120ms enter, 80ms leave. */
import { t, tpl } from "../../i18n/index.ts"
export const HOVER_REVEAL_IN_MS = 120
export const HOVER_REVEAL_OUT_MS = 80
/** Button press: scale 0.97 / 80ms; disabled state excluded. */
export const PRESS_SCALE = 0.97
export const PRESS_MS = 80
/** Session switch: 160ms opacity + 4px translation. */
export const SESSION_SWITCH_MS = 160
export const SESSION_SWITCH_OFFSET_PX = 4
/** Scroll-to-bottom button: shown when >120px from bottom, 32px tall; smooth if <=2000px, else instant. */
export const BACK_TO_BOTTOM_THRESHOLD_PX = 120
export const BACK_TO_BOTTOM_SIZE_PX = 32
export const BACK_TO_BOTTOM_SMOOTH_MAX_PX = 2000
export const BACK_TO_BOTTOM_SCROLL_MS = 240
/** Copy success checkmark holds 1.2s then reverts; only failures trigger a notice. */
export const COPY_FEEDBACK_HOLD_MS = 1200
/** Notice enter/exit: 200ms in / 150ms out. */
export const NOTICE_ENTER_MS = 200
export const NOTICE_EXIT_MS = 150
/** Shortcut tooltip: 500ms first hover; 0ms on re-hover within a 3s window. */
export const TOOLTIP_FIRST_DELAY_MS = 500
export const TOOLTIP_WARM_WINDOW_MS = 3000
/** Slash menu row height 30px (mobile 36px hit area added separately in CSS). */
export const SLASH_ROW_HEIGHT_PX = 30
/** Unified kbd specs. */
export const KBD_FONT_PX = 11
export const KBD_LINE_PX = 16
export const KBD_RADIUS_PX = 5
/** Concurrent looping animation budget: at most 2. Streaming cursor is never downgraded. */
export const MOTION_LOOP_BUDGET = 2

export type LoopKind = "caret" | "connection" | "spinner" | "skeleton"

export type LoopCandidate = {
  id: string
  kind: LoopKind
}

const LOOP_PRIORITY: Record<LoopKind, number> = {
  caret: 0,
  connection: 1,
  spinner: 2,
  skeleton: 3,
}

/**
 * Chapter 5 §2.4: allow at most 2 looping animations by descending priority.
 * Streaming cursor is never downgraded; callers downgrade excess items to static form.
 */
export function selectLoopBudget<T extends LoopCandidate>(
  loops: readonly T[],
  budget: number = MOTION_LOOP_BUDGET,
): { active: T[]; degraded: T[] } {
  const rank = (loop: T) => LOOP_PRIORITY[loop.kind]
  const sorted = [...loops].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))
  const carets = sorted.filter((loop) => loop.kind === "caret")
  const rest = sorted.filter((loop) => loop.kind !== "caret")
  const room = Math.max(0, Math.max(0, Math.floor(budget)) - carets.length)
  return { active: [...carets, ...rest.slice(0, room)], degraded: rest.slice(room) }
}

export function backToBottomVisible(distancePx: number, unread: number, streaming: boolean): boolean {
  return distancePx > BACK_TO_BOTTOM_THRESHOLD_PX && (unread > 0 || streaming)
}

export type BackToBottomPlan = {
  visible: boolean
  behavior: "smooth" | "instant"
  label: string
  unread: number
}

/** Display condition, scroll mode, and count text (capped at 99+) for the scroll-to-bottom button. */
export function backToBottomPlan(input: {
  distancePx: number
  unread?: number
  streaming?: boolean
}): BackToBottomPlan {
  const unread = Math.max(0, Math.floor(input.unread ?? 0))
  const visible = backToBottomVisible(input.distancePx, unread, input.streaming === true)
  return {
    visible,
    behavior: input.distancePx <= BACK_TO_BOTTOM_SMOOTH_MAX_PX ? "smooth" : "instant",
    label: unread > 99 ? t("99+ new messages") : unread > 0 ? tpl`${unread} new messages` : "",
    unread,
  }
}

/* ------------------------------------------------------------------ */
/* 6 connection states: one status dot + one short sentence, no banner  */
/* ------------------------------------------------------------------ */

export type ConnectionState =
  | "connecting"
  | "reconnecting"
  | "connected"
  | "offline"
  | "device-offline"
  | "device-busy"

export type ConnectionTone = "info" | "success" | "warning" | "error" | "muted"
export type ConnectionShape = "solid" | "ring"

export type ConnectionChip = {
  state: ConnectionState
  /** One-line message; from reconnect attempt 2 onward includes "Attempt n · Ns". */
  label: string
  tone: ConnectionTone
  shape: ConnectionShape
  breathing: boolean
  /** Reconnect countdown seconds; null when not reconnecting or on attempt 1. */
  countdownSeconds: number | null
  retryCount: number
  ariaLabel: string
}

export type ConnectionInput = {
  authed: boolean
  everConnected: boolean
  retryAt: number | null
  now?: number
  /** Reconnect attempt count starting at 1; attempt 1 hides the countdown. */
  retryCount?: number
  device?: { name?: string | null; online?: boolean | null } | null
  /** Current session is generating; online-but-busy device shows "Running" and counts as stable. */
  busy?: boolean
  /** Selecting an unloaded session alone does not affect connection state. */
  lazySession?: boolean
  /** Elapsed duration of current disconnect in ms; provided by useLinkState. */
  downFor?: number
  /** Dialing / waiting for auth_result (socket CONNECTING or mapped transient state); not treated as disconnected. */
  trying?: boolean
  /** How long reconnecting lasts before downgrading to "Disconnected"; default 30s. */
  offlineAfter?: number
}

/** §2.7.2: after 30s of continuous reconnecting, dot / capsule / connection view all downgrade to "Disconnected". */
export const CONNECTION_OFFLINE_AFTER_MS = 30_000

function retrySuffix(countdown: number | null, retryCount: number): string {
  return countdown == null ? "" : tpl` · Attempt ${retryCount} · ${countdown}s`
}

/** Only the reconnecting state downgrades on timeout; initial connect and device states do not. */
function degradedByTime(input: ConnectionInput): boolean {
  if (typeof input.downFor !== "number" || !Number.isFinite(input.downFor)) return false
  const limit =
    typeof input.offlineAfter === "number" && Number.isFinite(input.offlineAfter) && input.offlineAfter > 0
      ? input.offlineAfter
      : CONNECTION_OFFLINE_AFTER_MS
  return input.downFor >= limit
}

function offlineChip(retryCount: number): ConnectionChip {
  return {
    state: "offline",
    label: t("Disconnected"),
    tone: "error",
    shape: "ring",
    breathing: false,
    countdownSeconds: null,
    retryCount,
    ariaLabel: t("Connection status: Disconnected"),
  }
}

/**
 * Priority across the 6 states: auto-reconnecting after disconnect > initial connect > device offline > device busy >
 * connected; offline is the stable state after disconnect when no next reconnect is scheduled.
 */
export function connectionChip(input: ConnectionInput): ConnectionChip {
  const now = input.now ?? Date.now()
  const deviceName = input.device?.name?.trim() || t("Device")
  const retryCount = Math.max(1, Math.floor(input.retryCount ?? 1))

  if (!input.authed) {
    if (!input.everConnected) {
      return {
        state: "connecting",
        label: t("Connecting…"),
        tone: "info",
        shape: "solid",
        breathing: true,
        countdownSeconds: null,
        retryCount: 0,
        ariaLabel: t("Connection status: Connecting"),
      }
    }
    // 30s downgrade overrides reconnect countdown: keep the Retry Now button, only collapse display state to "Disconnected".
    if (degradedByTime(input)) return offlineChip(retryCount)
    // Dialing / authenticating: no failure verdict yet, so don't jump to offline when connect() clears retryAt.
    // Unify this tier as "Reconnecting..." without countdown (countdown belongs to the wait between attempts).
    if (input.trying) {
      return {
        state: "reconnecting",
        label: t("Reconnecting…"),
        tone: "warning",
        shape: "solid",
        breathing: true,
        countdownSeconds: null,
        retryCount,
        ariaLabel: t("Connection status: Reconnecting"),
      }
    }
    if (input.retryAt != null) {
      const seconds = Math.max(0, Math.ceil((input.retryAt - now) / 1000))
      // Attempt 1 shows only "Reconnecting..."; report attempt count and countdown from attempt 2 onward.
      const countdown = retryCount >= 2 ? seconds : null
      const label = retryCount >= 2 ? tpl`Reconnecting${retrySuffix(countdown, retryCount)}` : t("Reconnecting…")
      return {
        state: "reconnecting",
        label,
        tone: "warning",
        shape: "solid",
        breathing: true,
        countdownSeconds: countdown,
        retryCount,
        ariaLabel: tpl`Connection status: ${label}`,
      }
    }
    return offlineChip(retryCount)
  }

  if (input.device && input.device.online === false) {
    return {
      state: "device-offline",
      label: tpl`${deviceName} offline`,
      tone: "muted",
      shape: "ring",
      breathing: false,
      countdownSeconds: null,
      retryCount,
      ariaLabel: tpl`Connection status: ${deviceName} offline`,
    }
  }

  if (input.busy) {
    return {
      state: "device-busy",
      label: t("Running"),
      tone: "warning",
      shape: "solid",
      breathing: false,
      countdownSeconds: null,
      retryCount,
      ariaLabel: t("Connection status: Running"),
    }
  }

  return {
    state: "connected",
    label: t("Connected"),
    tone: "success",
    shape: "solid",
    breathing: false,
    countdownSeconds: null,
    retryCount,
    ariaLabel: t("Connection status: Connected"),
  }
}

/* ------------------------------------------------------------------ */
/* Delayed reveal while sending                                         */
/* ------------------------------------------------------------------ */

/** When ack arrives within 200ms, the "Sending" indicator never appears. */
export const SENDING_HINT_DELAY_MS = 200

export function sendingHintVisible(elapsedMs: number): boolean {
  return Number.isFinite(elapsedMs) && elapsedMs > SENDING_HINT_DELAY_MS
}

/* ------------------------------------------------------------------ */
/* Copy feedback                                                        */
/* ------------------------------------------------------------------ */

export type CopyFeedback = "idle" | "pending" | "copied" | "failed"

/** Copy success morphs in place; only copied/failed outcomes are allowed, and failures explain via notice. */
export function copyFeedbackAfter(ok: boolean): CopyFeedback {
  return ok ? "copied" : "failed"
}
