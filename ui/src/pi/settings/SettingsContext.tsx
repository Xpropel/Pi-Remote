/**
 * Settings v2 context and local preferences store.
 *
 * Provider only passes host inputs (p / theme / page / setPage / prefs / act) to pages;
 * pages never touch relay, overlays, or localStorage directly, calling only useSettings().
 *
 * Persistence: useSettingsLocalState() synchronously writes `pi_remote_pi_settings_v2` (never legacy keys)
 * after every setPref/mergePrefs/resetPrefs and dispatches SETTINGS_PREFS_EVENT so host consumers
 * (privacy / send key) adopt new prefs in the same frame. Settings has no "OK / Cancel".
 *
 * Multi-tab (MULTI-01): read latest storage before writing and merge only this patch,
 * never clobbering fields just changed in another tab; storage events sync other tabs into state (without echoing back).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  loadSettingsLocal,
  mergeSettingsPrefs,
  mergeSettingsShortcuts,
  resetSettingsPrefs,
  saveSettingsLocal,
  SETTINGS_PREFS_EVENT,
  SETTINGS_STORAGE_KEY,
  setSettingsPref,
  settingsPrefsEqual,
} from "./model.ts"
import type {
  SettingsContextValue,
  SettingsPrefs,
  SettingsPrefsActions,
  SettingsShortcutMap,
  SettingsStorage,
} from "./types.ts"
import { t } from "../../i18n/index.ts"

export interface SettingsProviderProps extends SettingsContextValue {
  children: ReactNode
}

const SettingsContext = createContext<SettingsContextValue | null>(null)

export function SettingsProvider({ p, theme, page, setPage, prefs, act, children }: SettingsProviderProps) {
  const value = useMemo<SettingsContextValue>(
    () => ({ p, theme, page, setPage, prefs, act }),
    [p, theme, page, setPage, prefs, act],
  )
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}

/** Single entry point for settings sub-pages; throwing outside Provider catches coding bugs rather than silently degrading. */
export function useSettings(): SettingsContextValue {
  const value = useContext(SettingsContext)
  if (!value) throw new Error(t("useSettings must be used inside <SettingsProvider>"))
  return value
}

/** Optional entry point for shared feedback/utility components; allows fallback without Provider in tests or standalone renders. */
export function useOptionalSettings(): SettingsContextValue | null {
  return useContext(SettingsContext)
}

function browserStorage(): SettingsStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

export interface UseSettingsLocalStateOptions {
  /** Injectable for tests / preview; defaults to window.localStorage. */
  storage?: SettingsStorage | null
  /** Override selected defaults on initial mount (affects first render only). */
  initial?: Partial<SettingsPrefs>
  /** Error callback when browser storage write fails (private mode / quota / disabled). */
  onPersistError?: (next: SettingsPrefs, prev: SettingsPrefs) => void
}

/**
 * Local pref state + persistence actions. Values mutate only here; pages get type-safe setPref.
 * Every write merges into the latest stored value so reloads restore immediately without overwriting other tabs.
 */
export function useSettingsLocalState(options: UseSettingsLocalStateOptions = {}): [SettingsPrefs, SettingsPrefsActions] {
  const { storage, initial, onPersistError } = options
  const target = useCallback(() => (storage === undefined ? browserStorage() : storage), [storage])
  const [prefs, setPrefs] = useState<SettingsPrefs>(() => {
    const stored = loadSettingsLocal(target()).prefs
    return initial ? mergeSettingsPrefs(stored, initial) : stored
  })
  // Event handlers need the value just written (state has not re-rendered on two clicks in the same tick).
  const latestPrefs = useRef(prefs)
  const onPersistErrorRef = useRef(onPersistError)
  onPersistErrorRef.current = onPersistError

  /** Write storage + broadcast within tab; reject update and notify on write failure so prefs never drift from storage/UI language. */
  const commit = useCallback(
    (next: SettingsPrefs) => {
      const memoryOnly = storage === null
      if (!memoryOnly && !saveSettingsLocal(target(), next)) {
        onPersistErrorRef.current?.(next, latestPrefs.current)
        return
      }
      latestPrefs.current = next
      setPrefs(next)
      if (!memoryOnly && typeof window !== "undefined") window.dispatchEvent(new Event(SETTINGS_PREFS_EVENT))
    },
    [storage, target],
  )

  /**
   * Read latest storage → merge patch → write back. setPref patches a single field; mergePrefs batches explicitly.
   * shortcuts merges per action so two tabs editing different actions do not revert each other.
   */
  const applyPatch = useCallback(
    (patch: Partial<SettingsPrefs>) => {
      const latest = loadSettingsLocal(target()).prefs
      let effective = patch
      if (patch.shortcuts) {
        effective = {
          ...patch,
          shortcuts: mergeSettingsShortcuts(latestPrefs.current.shortcuts, latest.shortcuts, patch.shortcuts),
        }
      }
      commit(mergeSettingsPrefs(latest, effective))
    },
    [commit, target],
  )

  // `initial` overrides only first render; still merge it into latest storage (another tab may have written earlier).
  const initialPatch = useRef(initial)
  useEffect(() => {
    const patch = initialPatch.current
    if (!patch) return
    initialPatch.current = undefined
    const latest = loadSettingsLocal(target()).prefs
    const next = mergeSettingsPrefs(latest, patch)
    if (!settingsPrefsEqual(next, latestPrefs.current)) commit(next)
  }, [commit, target])

  const setPref = useCallback(
    function setPrefValue<K extends keyof SettingsPrefs>(key: K, value: SettingsPrefs[K]) {
      if (key === "shortcuts") {
        const latest = loadSettingsLocal(target()).prefs
        const shortcuts = mergeSettingsShortcuts(
          latestPrefs.current.shortcuts,
          latest.shortcuts,
          value as SettingsShortcutMap,
        )
        commit(mergeSettingsPrefs(latest, { shortcuts }))
        return
      }
      const latest = loadSettingsLocal(target()).prefs
      commit(setSettingsPref(latest, key, value))
    },
    [commit, target],
  )

  const mergePrefs = useCallback((patch: Partial<SettingsPrefs>) => applyPatch(patch), [applyPatch])

  const resetPrefs = useCallback(() => {
    commit(resetSettingsPrefs())
  }, [commit])

  // Storage event from another tab: sync local state. Read-only, never write back (avoids cross-tab echo loop).
  useEffect(() => {
    if (typeof window === "undefined") return
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SETTINGS_STORAGE_KEY && event.key !== null) return
      const latest = loadSettingsLocal(target()).prefs
      if (settingsPrefsEqual(latest, latestPrefs.current)) return
      latestPrefs.current = latest
      setPrefs(latest)
      window.dispatchEvent(new Event(SETTINGS_PREFS_EVENT))
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [target])

  const actions = useMemo<SettingsPrefsActions>(
    () => ({ setPref, mergePrefs, resetPrefs }),
    [setPref, mergePrefs, resetPrefs],
  )

  return [prefs, actions]
}
