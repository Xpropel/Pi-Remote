/**
 * Three legacy keys in pi_remote_style still read/written by the new UI (PiLegacyStylePrefs in model/settingsView.ts): completion sound, web answer dialogs,
 * and queue "Send now" mode. Still consumed by legacy code (useCompletionSound reads at play time, useRelay subscribes); replaced together in P7 B4 pref migration.
 * New UI directory must not import @/style/* (test/pi-structure), so handle only these three keys using style/prefs.ts storage rules:
 * - Read: same validation as loadStyle (non-boolean / invalid steer or interrupt falls back to default; bad JSON falls back to default);
 * - Write: merge these three keys into existing JSON preserving all other fields (loadStyle fills defaults/migrates on next read); dispatch "pi-style"
 *   so style/prefs.ts cache and other listeners refresh (same as saveStyle).
 * test/pi-p5-c.test.mjs checks each item against style/prefs.ts loadStyle / defaultStyle. Pure functions, directly loadable with node --test.
 */
import type { PiApprovalGateTier, PiLegacyStylePrefs } from "./settingsView.ts"

export const LEGACY_STYLE_KEY = "pi_remote_style"
/** Same event dispatched by saveStyle in style/prefs.ts */
export const LEGACY_STYLE_EVENT = "pi-style"

/** Effective shape of the three legacy keys (locked to three fields by pi-p5-c parity test; G1/G2 switches are separate, see askGatePrefsOf below) */
export type PiLegacyStyle = { completionSound: boolean; dialogRemoteAnswer: boolean; queueSend: "steer" | "interrupt" }

/** Matches those three fields in style/prefs.ts defaultStyle (dialogRemoteAnswer defaults on, matching device bridge default) */
export const LEGACY_STYLE_DEFAULTS: Readonly<PiLegacyStyle> = Object.freeze({ completionSound: false, dialogRemoteAnswer: true, queueSend: "interrupt" })

function parsed(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Raw string from legacy key → effective values for the three fields */
export function legacyStyleOf(raw: string | null | undefined): PiLegacyStyle {
  const p = parsed(raw)
  if (!p) return { ...LEGACY_STYLE_DEFAULTS }
  return {
    completionSound: typeof p.completionSound === "boolean" ? p.completionSound : LEGACY_STYLE_DEFAULTS.completionSound,
    dialogRemoteAnswer: typeof p.dialogRemoteAnswer === "boolean" ? p.dialogRemoteAnswer : LEGACY_STYLE_DEFAULTS.dialogRemoteAnswer,
    queueSend: p.queueSend === "steer" || p.queueSend === "interrupt" ? p.queueSend : LEGACY_STYLE_DEFAULTS.queueSend,
  }
}

/** String written back to legacy key: merge provided patch fields over existing JSON (treating corrupt JSON as empty) */
export function legacyStyleWrite(raw: string | null | undefined, patch: PiLegacyStylePrefs): string {
  const next: Record<string, unknown> = { ...(parsed(raw) ?? {}) }
  if (patch.completionSound !== undefined) next.completionSound = patch.completionSound
  if (patch.dialogRemoteAnswer !== undefined) next.dialogRemoteAnswer = patch.dialogRemoteAnswer
  if (patch.queueSend !== undefined) next.queueSend = patch.queueSend
  if (patch.askUserEnabled !== undefined) next.askUserEnabled = patch.askUserEnabled
  if (patch.approvalGateEnabled !== undefined) next.approvalGateEnabled = patch.approvalGateEnabled
  if (patch.approvalGateTier !== undefined) next.approvalGateTier = patch.approvalGateTier
  return JSON.stringify(next)
}

/** Effective values of G1/G2 switches in legacy key (read by useRelay for ask_user_switch / approval_gate_switch, same path as dialogRemoteAnswer).
 *  Not merged into legacyStyleOf: those three fields are locked by a parity test, so keep a separate reader to avoid coupling. */
export type PiAskGatePrefs = { askUserEnabled: boolean; approvalGateEnabled: boolean; approvalGateTier: PiApprovalGateTier }

// askUserEnabled defaults ON (fix wave 2026-10-30, ruling D): it must agree
// with the device-side gate default, because useRelay re-sends this value on
// every room entry. A stored explicit false still wins in askGatePrefsOf.
export const ASK_GATE_DEFAULTS: Readonly<PiAskGatePrefs> = Object.freeze({ askUserEnabled: true, approvalGateEnabled: false, approvalGateTier: "high-risk" })

/** Raw string from legacy key → effective G1/G2 values (same validation as legacyStyleOf: non-boolean / invalid tier falls back to default) */
export function askGatePrefsOf(raw: string | null | undefined): PiAskGatePrefs {
  const p = parsed(raw)
  if (!p) return { ...ASK_GATE_DEFAULTS }
  return {
    askUserEnabled: typeof p.askUserEnabled === "boolean" ? p.askUserEnabled : ASK_GATE_DEFAULTS.askUserEnabled,
    approvalGateEnabled: typeof p.approvalGateEnabled === "boolean" ? p.approvalGateEnabled : ASK_GATE_DEFAULTS.approvalGateEnabled,
    approvalGateTier: p.approvalGateTier === "high-risk" || p.approvalGateTier === "all-non-readonly" || p.approvalGateTier === "list" ? p.approvalGateTier : ASK_GATE_DEFAULTS.approvalGateTier,
  }
}

/**
 * The full legacy-key preference set settings surfaces read (the three
 * legacyStyleOf fields PLUS the G1/G2 switch fields), with every field
 * resolved to a concrete value. settingsPrefsOf treats the legacy
 * object as the operative copy for these fields (legacy ?? prefs), so
 * any field missing here silently falls back to the PiPrefs copy --
 * which device-report adoption never rewrites. The switch fields must
 * therefore come from askGatePrefsOf, not be left undefined: adoption
 * writes them into this key, and this merge is what makes the settings
 * page display the adopted (device) value for the ask_user switch and
 * the approval gate, not the stale local PiPrefs copy.
 */
export function legacyPrefsOf(raw: string | null | undefined): Required<PiLegacyStylePrefs> {
  return { ...legacyStyleOf(raw), ...askGatePrefsOf(raw) }
}
