/**
 * Preference mapping for settings page and display options (plan §7.3 settings / quick-settings, P5.5 lane c; design §1.13, decision 10). Pure functions tested with node --test.
 * New UI prefs live in model/prefs.ts (pi_remote_pi_prefs); several active readers still use legacy key pi_remote_style (style/prefs.ts) without touching those hooks:
 *   - Completion sound: useCompletionSound reads loadStyle().completionSound live when playing (reused as-is in P5.7);
 *   - Remote dialog answers: useRelay sends dialog_answer_switch from useStylePrefs().dialogRemoteAnswer;
 *   - G1/G2 switches: useRelay sends ask_user_switch / approval_gate_switch from legacy askUserEnabled / approvalGateEnabled / approvalGateTier (same path);
 *   - Queue "Send now" interrupt vs wait for tool: legacy queueSend (steer = after current tool, interrupt = interrupt).
 * So these read the legacy key (the live effective value) and write both keys on change. Default busy delivery reads/writes relay.sendMode (same as composer selector).
 */
import type { PiUiVariant } from "../variants/types.ts"
import type { PiApprovalGateTier, PiPrefs } from "./prefs.ts"

export type { PiApprovalGateTier }

/** Same shape as CPrefs in components/pi/composer */
export type PiSettingsPrefs = {
  /** UI variant: only Cursor remains, always "cursor" (kept for CPrefs shape; editing writes nothing) */
  ui: PiUiVariant
  theme: "system" | "light" | "dark"
  fontSize: "small" | "standard" | "large"
  density: "compact" | "balanced" | "detailed"
  busyDelivery: "steer" | "follow_up"
  sendNow: "interrupt" | "after_tool"
  dialogRemote: boolean
  /** G1: allow agent to ask the user via ask_user tool (default off) */
  askUser: boolean
  /** G2: tool execution approval gate (default off; separate from remote answer toggle) */
  approvalGate: boolean
  /** G2 approval tier (default: high-risk only) */
  approvalGateTier: PiApprovalGateTier
  sound: boolean
  grouping: "device" | "flat"
}

/** Active legacy-key fields (three original items + G1/G2 switches read by useRelay for bridge commands) */
export type PiLegacyStylePrefs = {
  completionSound?: boolean
  dialogRemoteAnswer?: boolean
  queueSend?: "steer" | "interrupt"
  askUserEnabled?: boolean
  approvalGateEnabled?: boolean
  approvalGateTier?: PiApprovalGateTier
}

/** Font size has no field in model/prefs.ts yet (lane-requests/p5-c.md): fixed to "standard" for now */
export const PI_FONT_SIZE_DEFAULT = "standard" as const

export function settingsPrefsOf(prefs: PiPrefs, legacy: PiLegacyStylePrefs, sendMode: string | null | undefined): PiSettingsPrefs {
  return {
    ui: "cursor",
    theme: prefs.theme,
    fontSize: PI_FONT_SIZE_DEFAULT,
    density: prefs.density,
    busyDelivery: sendMode === "follow_up" ? "follow_up" : "steer",
    sendNow: legacy.queueSend === "steer" ? "after_tool" : "interrupt",
    dialogRemote: legacy.dialogRemoteAnswer ?? prefs.dialogRemoteAnswer,
    askUser: legacy.askUserEnabled ?? prefs.askUserEnabled,
    approvalGate: legacy.approvalGateEnabled ?? prefs.approvalGateEnabled,
    approvalGateTier: legacy.approvalGateTier ?? prefs.approvalGateTier,
    sound: legacy.completionSound ?? prefs.completionSound,
    grouping: prefs.grouping,
  }
}

export type PiSettingsWrite =
  | { kind: "pref"; key: Exclude<keyof PiPrefs, "v">; value: PiPrefs[Exclude<keyof PiPrefs, "v">] }
  | { kind: "legacy"; patch: PiLegacyStylePrefs }
  | { kind: "sendMode"; value: "steer" | "follow_up" }

/** Targets written for a settings patch (some items write two places); fontSize has no target and produces none */
export function settingsWritesOf(patch: Partial<PiSettingsPrefs>): PiSettingsWrite[] {
  const out: PiSettingsWrite[] = []
  if (patch.theme) out.push({ kind: "pref", key: "theme", value: patch.theme })
  if (patch.density) out.push({ kind: "pref", key: "density", value: patch.density })
  if (patch.grouping) out.push({ kind: "pref", key: "grouping", value: patch.grouping })
  if (patch.busyDelivery) {
    out.push({ kind: "pref", key: "delivery", value: patch.busyDelivery })
    out.push({ kind: "sendMode", value: patch.busyDelivery })
  }
  if (patch.sendNow) out.push({ kind: "legacy", patch: { queueSend: patch.sendNow === "after_tool" ? "steer" : "interrupt" } })
  if (patch.sound !== undefined) {
    out.push({ kind: "pref", key: "completionSound", value: patch.sound })
    out.push({ kind: "legacy", patch: { completionSound: patch.sound } })
  }
  if (patch.dialogRemote !== undefined) {
    out.push({ kind: "pref", key: "dialogRemoteAnswer", value: patch.dialogRemote })
    out.push({ kind: "legacy", patch: { dialogRemoteAnswer: patch.dialogRemote } })
  }
  if (patch.askUser !== undefined) {
    out.push({ kind: "pref", key: "askUserEnabled", value: patch.askUser })
    out.push({ kind: "legacy", patch: { askUserEnabled: patch.askUser } })
  }
  if (patch.approvalGate !== undefined) {
    out.push({ kind: "pref", key: "approvalGateEnabled", value: patch.approvalGate })
    out.push({ kind: "legacy", patch: { approvalGateEnabled: patch.approvalGate } })
  }
  if (patch.approvalGateTier !== undefined) {
    out.push({ kind: "pref", key: "approvalGateTier", value: patch.approvalGateTier })
    out.push({ kind: "legacy", patch: { approvalGateTier: patch.approvalGateTier } })
  }
  return out
}
