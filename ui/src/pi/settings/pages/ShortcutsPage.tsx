/**
 * Settings > Shortcuts (design doc §10, source settings-set-shortcuts-v3.html).
 *
 * Fully web-app-local keymap, independent from pi's keybindings.json.
 * Five groups / 16 actions matching design; clicking a binding records a new combo and persists immediately.
 * Esc cancels recording; collisions highlight both conflicting actions without silently swallowing them.
 *
 * Action routing lives in `SHORTCUT_ACTION_ROUTES` (shortcutsLogic.ts); this page only records / validates / persists,
 * and global dispatch reads the same `prefs.shortcuts` in the shell.
 */
import { useMemo, useState, type KeyboardEvent } from "react"
import { Pencil, Search } from "lucide-react"
import { useSettings } from "../SettingsContext"
import {
  SETTINGS_SHORTCUT_ACTIONS,
  SETTINGS_SHORTCUT_GROUP_LABELS,
  type SettingsShortcutAction,
  type SettingsShortcutGroupId,
  type SettingsShortcutId,
} from "../types"
import { SettingsGroup, SettingsKeycaps, SettingsPageTitle } from "../ui"
import {
  SHORTCUT_ACTION_ROUTES,
  chordOf,
  isModifierKey,
  matchesShortcutQuery,
  shortcutConflictTextOf,
  shortcutConflictsOf,
} from "./shortcutsLogic"
import "./shortcuts.css"
import { t, tpl } from "../../../i18n/index.ts"

const ACTION_LABELS = Object.fromEntries(
  SETTINGS_SHORTCUT_ACTIONS.map((action) => [action.id, action.label]),
) as Record<string, string>

function groupIdsOf(actions: readonly SettingsShortcutAction[]): SettingsShortcutGroupId[] {
  const seen = new Set<SettingsShortcutGroupId>()
  const out: SettingsShortcutGroupId[] = []
  for (const action of actions) {
    if (seen.has(action.group)) continue
    seen.add(action.group)
    out.push(action.group)
  }
  return out
}

export function ShortcutsPage() {
  const { prefs, act } = useSettings()
  const [query, setQuery] = useState("")
  const [recording, setRecording] = useState<SettingsShortcutId | null>(null)
  const conflicts = useMemo(() => shortcutConflictsOf(prefs.shortcuts), [prefs.shortcuts])
  const visible = useMemo(
    () =>
      SETTINGS_SHORTCUT_ACTIONS.filter((action) =>
        matchesShortcutQuery(
          action.label,
          SETTINGS_SHORTCUT_GROUP_LABELS[action.group],
          prefs.shortcuts[action.id],
          query,
        ),
      ),
    [prefs.shortcuts, query],
  )
  const groupIds = useMemo(() => groupIdsOf(visible), [visible])

  const restart = (id: SettingsShortcutId) => {
    setRecording((current) => (current === id ? null : id))
  }

  const capture = (event: KeyboardEvent<HTMLButtonElement>, id: SettingsShortcutId) => {
    if (recording !== id) return
    // Stop keydown from bubbling to shell shortcuts while recording; Esc only cancels without saving.
    event.preventDefault()
    event.stopPropagation()
    if (event.key === "Escape") {
      setRecording(null)
      return
    }
    if (isModifierKey(event.key)) return
    const keys = chordOf(event)
    if (!keys) return
    setRecording(null)
    act.setPref("shortcuts", { ...prefs.shortcuts, [id]: keys })
  }

  return (
    <div className="settings-page settings-shortcuts" data-settings-page="shortcuts">
      <SettingsPageTitle title={t("Keyboard shortcuts")} tooltip={t("Click the keybinding on the right of any row to change it")} />

      <div className="settings-shortcut-search">
        <Search size={15} strokeWidth={1.9} aria-hidden="true" className="settings-shortcut-search-icon" />
        <input
          className="settings-shortcut-search-input"
          aria-label={t("Search keyboard shortcuts")}
          placeholder={t("Search keyboard shortcuts")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setRecording(null)
          }}
        />
      </div>
      {visible.length === 0 ? <p className="settings-shortcut-empty">{t("No matching keyboard shortcuts")}</p> : null}

      {groupIds.map((groupId, index) => {
        const actions = visible.filter((action) => action.group === groupId)
        return (
          <SettingsGroup key={groupId} label={SETTINGS_SHORTCUT_GROUP_LABELS[groupId]} first={index === 0}>
            {actions.map((action) => {
              const active = recording === action.id
              const conflictLabels = (conflicts[action.id] ?? []).map((id) => ACTION_LABELS[id]).filter(Boolean)
              return (
                <div
                  className="settings-shortcut-item"
                  key={action.id}
                  data-shortcut-action={action.id}
                  data-shortcut-route={SHORTCUT_ACTION_ROUTES[action.id]}
                >
                  <div className="settings-shortcut-row">
                    <span className="settings-shortcut-name">{action.label}</span>
                    <button
                      type="button"
                      className={
                        active
                          ? "settings-keycap-capture settings-shortcut-keys is-recording"
                          : "settings-keycap-capture settings-shortcut-keys"
                      }
                      aria-label={active ? t("Press a new keyboard shortcut; Esc to cancel") : tpl`${action.label}, click to change keybinding`}
                      aria-pressed={active}
                      onClick={() => restart(action.id)}
                      onBlur={() => {
                        if (active) setRecording(null)
                      }}
                      onKeyDown={(event) => capture(event, action.id)}
                    >
                      {active ? (
                        <span className="settings-keycap-recording">{t("Press a new key… · Esc to cancel")}</span>
                      ) : (
                        <>
                          <SettingsKeycaps keys={prefs.shortcuts[action.id]} />
                          <Pencil size={13} strokeWidth={1.8} aria-hidden="true" className="settings-shortcut-pen" />
                        </>
                      )}
                    </button>
                  </div>
                  {conflictLabels.length > 0 ? (
                    <p className="settings-shortcut-conflict" role="status">
                      {shortcutConflictTextOf(conflictLabels)}
                    </p>
                  ) : null}
                </div>
              )
            })}
          </SettingsGroup>
        )
      })}
    </div>
  )
}
