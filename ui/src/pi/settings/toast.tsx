/**
 * In-page toast for settings (shared desktop / phone); state lives in useSettingsToast.ts.
 * Colors and placement come from platform stylesheets (.settings-toast* in settings.css, .sm-toast* in mobile.css).
 */
import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react"
import type { SettingsToastState } from "./useSettingsToast"

const TONE_ICON = { ok: CircleCheck, warn: TriangleAlert, bad: CircleAlert } as const

/** `prefix` picks class names (settings-toast desktop / sm-toast phone); outer live region stays mounted so screen readers announce later updates. */
export function SettingsToast({ toast, prefix }: { toast: SettingsToastState | null; prefix: "settings-toast" | "sm-toast" }) {
  const Icon = toast ? TONE_ICON[toast.tone] : null
  return (
    <div className={`${prefix}-region`} role="status" aria-live="polite" aria-atomic="true">
      {toast && Icon ? (
        <div key={toast.key} className={prefix} data-tone={toast.tone} data-leaving={toast.leaving ? "" : undefined}>
          <Icon size={15} strokeWidth={2} aria-hidden="true" className={`${prefix}-icon`} />
          <span className={`${prefix}-text`}>{toast.text}</span>
        </div>
      ) : null}
    </div>
  )
}
