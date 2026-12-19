/**
 * Composer under-box status row and placeholder (plan §7.3 composer-keyboard, P5.5 lane c; design §1.6, §4.7, §6.4, D-02 / D-08 / K08 / decision 8).
 * Pure function loaded directly by node --test. ComposerContainer passes a slice of relay to get PiComposerDock placeholder and status.
 * Reason always comes from composerReasonOf (D14); placeholder uses four short phrases only; segments lacking data are omitted (§1.9).
 */
import type { ComposerStateId } from "../../chat/composerMachine.ts"
import type { PiBlockedBy } from "./composerButton.ts"
import { composerReasonOf, type PiReasonDevice, type PiReasonLink } from "./composerReason.ts"
import { t } from "../../i18n/index.ts"

/** Same shape as PiStatusRowData in components/pi/composer (lists only fields supplied by container) */
export type PiComposerStatus = {
  device?: string
  branch?: string | null
  delivery?: "steer" | "follow_up" | null
  running?: boolean
  context?: { percent: number; trusted: boolean } | null
  note?: string
  tone?: "default" | "warn" | "error"
  live?: boolean
  copy?: string
  extra?: string[]
  turnError?: boolean
}

export type PiComposerViewInput = {
  /** relay.composer.state (deriveComposer, unmodified) */
  state: ComposerStateId
  /** relay.composer.blockReason: S7 revoked / readonly goes into reason */
  blockReason?: string | null
  /** relay.composer.overLimit: red text "Too long" under box */
  overLimit?: boolean
  blockedBy: PiBlockedBy | undefined
  /** Link kind (linkView.kind; container passes reconnecting when browser is offline) */
  link: PiReasonLink
  /** Device for current session; null when not in device mode */
  device: PiReasonDevice
  /** false = selected only, session not loaded yet */
  loaded: boolean
  /** S2 exceeded 200ms without ack (timed by container) */
  slowAck?: boolean
  /** relay.busy: shows delivery selector and trailing Spinner while running */
  busy: boolean
  /** relay.sendMode (auto / steer / follow_up) */
  sendMode?: string | null
  /** get_git_branch branch; null if absent */
  branch?: string | null
  /** usage.contextUsage reading (after contextReadout): trusted only when state is ok with a ratio */
  context?: { state: "none" | "untrusted" | "ok"; percent: number | null } | null
  /** extStatus.statuses values (K08) */
  extra?: readonly string[] | null
  /** Full-width copy box from shell lane a (mobile, attach command, etc.) */
  copy?: string
  /** Previous turn ended in error (read by turn-end live region) */
  turnError?: boolean
}

export const PI_OVERLIMIT_NOTE = t("Too long; maximum 100000 characters")

/**
 * Device segment of the status row: a fixed English platform label instead of the
 * concrete device name (the name already appears in the sidebar / top bar).
 * Relay normalizes platform to macos / windows / linux; legacy values (darwin / win32)
 * are accepted too. Unknown or missing platform returns null and the caller falls
 * back to the device name, so no fake label is ever shown.
 */
export function thisDeviceLabelOf(platform: string | null | undefined): string | null {
  const key = (platform || "").trim().toLowerCase()
  if (key === "macos" || key === "darwin") return "This Mac"
  if (key === "windows" || key === "win32") return "This PC"
  if (key === "linux") return "This Linux"
  return null
}

/** Delivery selector value: "follow_up" when sendMode is follow_up (wait for turn end), else default "steer" (inject into current turn) (decision 10) */
export function deliveryOf(sendMode: string | null | undefined): "steer" | "follow_up" {
  return sendMode === "follow_up" ? "follow_up" : "steer"
}

/**
 * placeholder + status. Rules:
 * - reason (note / tone / live) comes from composerReasonOf; omit device when showDevice is false (reason already names it); branch follows device.
 * - When there is no other reason and input exceeds limit, show red text "Too long, max 100000 characters".
 * - Running: delivery selector + trailing Spinner.
 * - Context: provide percent (percentage points) only when window is trusted; status row shows warning ring only at >= 70% (decision 8).
 * - extra: pass extension statuses through verbatim; status row caps segment / char counts (K08); mobile status row hides itself when a reason is present.
 */
export function composerViewOf(input: PiComposerViewInput): { placeholder: string; status: PiComposerStatus } {
  const s7 = input.blockReason === "revoked" || input.blockReason === "readonly" ? input.blockReason : null
  const reason = composerReasonOf(input.link, input.device, { state: input.state, s7, slowAck: input.slowAck }, input.blockedBy, input.loaded)
  const status: PiComposerStatus = {}
  const deviceName = input.device?.name?.trim()
  // The device segment shows the platform label (This Mac / This PC / This Linux);
  // the concrete name is only the fallback for an unknown or missing platform.
  const deviceLabel = thisDeviceLabelOf(input.device?.platform) ?? deviceName
  if (reason.showDevice && deviceLabel) {
    status.device = deviceLabel
    if (input.branch) status.branch = input.branch
  }
  // Hide delivery selector and trailing Spinner while an approval card blocks input (D-08): input is read-only so delivery mode is irrelevant; running turn is shown by approval card and stop button (design b/approval-waiting)
  if (input.busy && input.blockedBy !== "approval") {
    status.delivery = deliveryOf(input.sendMode)
    status.running = true
  }
  if (reason.note) {
    status.note = reason.note
    status.tone = reason.tone
    if (!reason.live) status.live = false
  } else if (input.overLimit) {
    status.note = PI_OVERLIMIT_NOTE
    status.tone = "error"
  }
  const ctx = input.context
  if (ctx && ctx.state === "ok" && ctx.percent != null) status.context = { percent: Math.round(ctx.percent * 1000) / 10, trusted: true }
  const extra = (input.extra ?? []).map((s) => s.trim()).filter(Boolean)
  if (extra.length) status.extra = extra
  if (input.copy) status.copy = input.copy
  if (input.turnError) status.turnError = true
  return { placeholder: reason.placeholder, status }
}

/** S2 slow-ack threshold (design §1.6: show "Sending..." only after ack exceeds 200ms) */
export const PI_SLOW_ACK_MS = 200
