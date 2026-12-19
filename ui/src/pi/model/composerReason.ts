/**
 * Short composer placeholder and status-row reason text (design §1.6 table, §4.7 live regions, §6.4, §10; v1.2 D-02, v1.3 R2-D-01 / R2-M-11).
 * Pure functions loaded directly by node --test. Every container reads from here; nowhere else passes placeholder directly (D14).
 */
import type { ComposerStateId } from "../../chat/composerMachine.ts"
import type { PiBlockedBy } from "./composerButton.ts"
import { t, tpl } from "../../i18n/index.ts"

export const PI_PLACEHOLDER_DEFAULT = t("Continue asking…")
export const PI_PLACEHOLDER_QUEUE = t("Queue when ready")
export const PI_PLACEHOLDER_DISABLED = t("Input disabled")
export const PI_PLACEHOLDER_LAZY = t("Load when sending")

export type PiReasonTone = "default" | "warn"

export type PiComposerReason = {
  /** One of the four short placeholder strings */
  placeholder: string
  /** Status-row reason; null when none */
  note: string | null
  tone: PiReasonTone
  /** false = container omits status.device (note already includes device name) */
  showDevice: boolean
  /** false = visual only, not announced (PiStatusLine announces link state) */
  live: boolean
}

/** Link state kind from useLinkState / linkView; only "ok" counts as connected */
export type PiReasonLink = { kind: "ok" | "first" | "waiting" | "reconnecting" } | null | undefined
/** Current session device; null if unknown. platform = relay-normalized platform (macos / windows / linux, or legacy darwin / win32), used to display This Mac / This PC / This Linux */
export type PiReasonDevice = { name: string; online: boolean; platform?: string | null } | null | undefined
/**
 * State-machine id plus two facts outside composerMachine:
 * s7 = S7 block reason (ComposerUi blockReason: revoked / readonly); slowAck = S2 has waited > 200ms without ack (timed by container).
 */
export type PiReasonState = { state: ComposerStateId; s7?: "revoked" | "readonly" | null; slowAck?: boolean }

function reason(placeholder: string, note: string | null, tone: PiReasonTone, showDevice = true, live = true): PiComposerReason {
  return { placeholder, note, tone, showDevice, live }
}

/**
 * Priority: S7 (revoked / readonly) > approval block > server disconnected > device offline > not loaded > S2 slow ack > default.
 * - Disconnected: "Server disconnected · messages will be queued", warn, live false (announced by PiStatusLine).
 * - Device offline: "<device> disconnected · will send when online", warn, showDevice false.
 * - Not loaded: "<device> · Not loaded; will load when you send the first message", default, showDevice false.
 * When device name is missing, keep the honest fallback without inventing a name (showDevice does not matter).
 */
export function composerReasonOf(
  link: PiReasonLink,
  device: PiReasonDevice,
  composerState: PiReasonState,
  blockedBy: PiBlockedBy | undefined,
  loaded: boolean | null | undefined,
): PiComposerReason {
  const { state, s7, slowAck } = composerState
  if (state === "S7") {
    if (s7 === "revoked") return reason(PI_PLACEHOLDER_DISABLED, t("This device has been revoked · Re-pair it in Settings"), "warn")
    if (s7 === "readonly") return reason(PI_PLACEHOLDER_DISABLED, t("This session is read-only · You can only view history"), "warn")
    return reason(PI_PLACEHOLDER_DISABLED, null, "default")
  }
  if (blockedBy === "approval") return reason(PI_PLACEHOLDER_DISABLED, t("Answer the question above first"), "warn")
  if (link && link.kind !== "ok") return reason(PI_PLACEHOLDER_QUEUE, t("Server disconnected · messages will be queued"), "warn", true, false)
  const name = device?.name?.trim() ?? ""
  if (device && !device.online) return reason(PI_PLACEHOLDER_QUEUE, name ? tpl`${name} disconnected · will send when online` : t("Device is disconnected · Send when it’s online"), "warn", !name)
  if (loaded === false) return reason(PI_PLACEHOLDER_LAZY, name ? tpl`${name} · Not loaded; will load when you send the first message` : t("Not loaded; will load when you send the first message"), "default", !name)
  if (state === "S2" && slowAck) return reason(PI_PLACEHOLDER_DEFAULT, t("Sending…"), "default")
  return reason(PI_PLACEHOLDER_DEFAULT, null, "default")
}
