import type { ChangeEvent, ClipboardEvent } from "react"
import { t } from "@/i18n/index"
import { hasTeamCredential } from "./generated/models"
import type { TeamProblem } from "./api"

// Safari can clear isComposing before the Enter that accepts a candidate.
export function isImeKey(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229
}

// Inspect paste data before maxLength can cut off a key. Check the proposed
// value too for autofill, drag-and-drop, and a key split over several edits.
type TextField = HTMLInputElement | HTMLTextAreaElement
export function sharedInput(write: (value: string) => void, report: (problem?: TeamProblem) => void) {
  function safe(value: string) {
    if (!hasTeamCredential(value)) return true
    report({ message: t("Remove team keys and codes before sharing this text."), privateText: true })
    return false
  }
  return {
    onPaste(event: ClipboardEvent<TextField>) {
      if (!event.currentTarget.readOnly && !safe(event.clipboardData.getData("text/plain"))) event.preventDefault()
    },
    onChange(event: ChangeEvent<TextField>) {
      const value = event.currentTarget.value
      if (!safe(value)) return false
      report()
      write(value)
      return true
    },
  }
}
