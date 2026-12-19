/**
 * Mobile settings · Shortcuts (whole page ○ local only).
 *
 * Web app's own keybinding system, unrelated to pi's keybindings.json.
 * Mainly for external keyboards on mobile; tap the shortcut on the right of a row to record a new combo and save to local preferences.
 */
import { useSettings } from "../../SettingsContext.tsx"
import { SETTINGS_SHORTCUT_ACTIONS, SETTINGS_SHORTCUT_GROUP_LABELS, type SettingsShortcutId } from "../../types.ts"
import { SettingsShortcutCapture } from "../../ui.tsx"
import { MobileGroup, MobilePageBody, MobileRow } from "../atoms.tsx"
import { t } from "../../../../i18n/index.ts"

const GROUP_ORDER = ["session", "navigation", "send", "model", "queue"] as const

export function ShortcutsPage() {
  const { prefs, act } = useSettings()

  const setKeys = (id: SettingsShortcutId, keys: string[]) => {
    act.setPref("shortcuts", { ...prefs.shortcuts, [id]: keys })
  }

  return (
    <MobilePageBody page="shortcuts">
      {GROUP_ORDER.map((group, index) => {
        const actions = SETTINGS_SHORTCUT_ACTIONS.filter((action) => action.group === group)
        if (actions.length === 0) return null
        return (
          <MobileGroup
            key={group}
            label={SETTINGS_SHORTCUT_GROUP_LABELS[group]}
            tooltip={index === 0 ? t("The following key bindings are available when using an external keyboard; click any row to change its binding.") : undefined}
          >
            {actions.map((action) => (
              <MobileRow key={action.id} title={action.label} className="sm-shortcut-row">
                <SettingsShortcutCapture
                  label={action.label}
                  keys={prefs.shortcuts[action.id]}
                  onChange={(keys) => setKeys(action.id, keys)}
                />
              </MobileRow>
            ))}
          </MobileGroup>
        )
      })}
    </MobilePageBody>
  )
}
