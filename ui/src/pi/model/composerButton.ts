/**
 * Black circle button and approval blocking (design §1.6 table, §6.4 blockedBy, §4.7 names, §10; v1.2 D-08). Pure functions, directly loadable with node --test.
 * State machine S0-S7 comes from deriveComposer in chat/composerMachine.ts and is not rewritten here.
 */
import type { ComposerStateId } from "../../chat/composerMachine.ts"
import { t } from "../../i18n/index.ts"

export type PiComposerButtonVariant = "send" | "send-muted" | "stop"
/** ghostStop = bare outline stop icon to the left of the black circle button in S4 */
export type PiComposerButton = { variant: PiComposerButtonVariant; disabled: boolean; ghostStop: boolean }
export type PiBlockedBy = "approval" | null

const IDLE: PiComposerButton = { variant: "send-muted", disabled: true, ghostStop: false }
const READY: PiComposerButton = { variant: "send", disabled: false, ghostStop: false }

/** S0-S7 → four states of the black circle button (replica convention plus hasContent: S5 / S6 check whether the box has content). */
export function composerButtonOf(state: ComposerStateId, hasContent: boolean): PiComposerButton {
  switch (state) {
    case "S0":
    case "S7":
      return { ...IDLE }
    case "S1":
      return { ...READY }
    case "S2":
      // Sending: briefly disabled (composer status row shows "Sending..." only after ack exceeds 200ms)
      return { variant: "send", disabled: true, ghostStop: false }
    case "S3":
      return { variant: "stop", disabled: false, ghostStop: false }
    case "S4":
      return { variant: "send", disabled: false, ghostStop: true }
    case "S5":
    case "S6":
      // S5 offline remains sendable (queued to outbox); S6 failure frame falls back to S0 / S1
      return hasContent ? { ...READY } : { ...IDLE }
  }
}

/** Accessible name of the black circle button (§4.7): Send / Stop / Send (unavailable) */
export function composerButtonLabel(button: PiComposerButton): string {
  if (button.variant === "stop") return t("Stop")
  return button.disabled ? t("Send (unavailable)") : t("Send")
}

export type PiComposerBlock = {
  button: PiComposerButton
  /** Input read-only (draft preserved) */
  readOnly: boolean
  /** Whether + / / / @ menus can open */
  menusEnabled: boolean
  /** Hide model selector on phone (S7, approval disabled) */
  hideModelOnPhone: boolean
}

/**
 * Layer blockedBy over composerButtonOf (D-08): during approval, S1 / S2 / S4 / S5 render as send-muted and disabled;
 * keep S3 black circle Stop and S4 ghost Stop. S7 is already fully disabled. When blockedBy is null, button matches composerButtonOf.
 * hasContent affects only S5 / S6, defaulting to false (two-arg calls stay supported).
 */
export function composerBlockOf(state: ComposerStateId, blockedBy: PiBlockedBy | undefined, hasContent = false): PiComposerBlock {
  const base = composerButtonOf(state, hasContent)
  const blocked = blockedBy === "approval"
  const button = blocked && base.variant !== "stop" ? { variant: "send-muted" as const, disabled: true, ghostStop: base.ghostStop } : base
  const readOnly = blocked || state === "S7"
  return { button, readOnly, menusEnabled: !readOnly, hideModelOnPhone: readOnly }
}
