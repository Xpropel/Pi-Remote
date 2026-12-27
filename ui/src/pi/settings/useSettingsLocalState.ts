import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  loadSettingsLocal,
  mergeSettingsPrefs,
  mergeSettingsShortcuts,
  resetSettingsPrefs,
  editSettingsLocal,
  liveSettingsPrefs,
  SETTINGS_PREFS_EVENT,
  SETTINGS_STORAGE_KEY,
  settingsPrefsEqual,
} from "./model.ts"
import type {
  SettingsPrefs,
  SettingsPrefsActions,
  SettingsStorage,
} from "./types.ts"
import type { PreferenceFailure } from "../model/localPreferences.ts"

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
  onPersistError?: (next: SettingsPrefs, prev: SettingsPrefs, reason: PreferenceFailure) => void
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
  useLayoutEffect(() => { onPersistErrorRef.current = onPersistError }, [onPersistError])

  /** Update memory and notify same-tab readers only after a successful save. */
  const commit = useCallback(
    (change: (latest: SettingsPrefs) => SettingsPrefs, reviewed?: SettingsPrefs): boolean => {
      const result = storage === null
        ? { ok: true as const, prefs: change(latestPrefs.current) }
        : reviewed ? editSettingsLocal(target(), change, Date.now(), reviewed) : editSettingsLocal(target(), change)
      if (!result.ok) {
        if (reviewed && result.reason === "busy") {
          let latest: SettingsPrefs | null = null
          try { latest = liveSettingsPrefs(target()?.getItem(SETTINGS_STORAGE_KEY)) } catch { /* keep the last valid values */ }
          if (latest) {
            latestPrefs.current = latest
            setPrefs(latest)
            if (typeof window !== "undefined") window.dispatchEvent(new Event(SETTINGS_PREFS_EVENT))
          }
        }
        onPersistErrorRef.current?.(change(latestPrefs.current), latestPrefs.current, result.reason)
        return false
      }
      const next = result.prefs
      latestPrefs.current = next
      setPrefs(next)
      if (storage !== null && typeof window !== "undefined") window.dispatchEvent(new Event(SETTINGS_PREFS_EVENT))
      return true
    },
    [storage, target],
  )

  const applyPatch = useCallback(
    (patch: Partial<SettingsPrefs>) => commit(latest => {
      let effective = patch
      if (patch.shortcuts) {
        effective = {
          ...patch,
          shortcuts: mergeSettingsShortcuts(latestPrefs.current.shortcuts, latest.shortcuts, patch.shortcuts),
        }
      }
      return mergeSettingsPrefs(latest, effective)
    }),
    [commit],
  )

  const initialPatch = useRef(initial)
  useEffect(() => {
    const patch = initialPatch.current
    if (!patch) return
    initialPatch.current = undefined
    applyPatch(patch)
  }, [applyPatch])

  const setPref = useCallback(
    function setPrefValue<K extends keyof SettingsPrefs>(key: K, value: SettingsPrefs[K]) {
      return applyPatch({ [key]: value } as Partial<SettingsPrefs>)
    },
    [applyPatch],
  )

  const mergePrefs = useCallback((patch: Partial<SettingsPrefs>, reviewed?: SettingsPrefs) =>
    reviewed ? commit(latest => mergeSettingsPrefs(latest, patch), reviewed) : applyPatch(patch),
  [applyPatch, commit])
  const resetPrefs = useCallback(() => commit(resetSettingsPrefs), [commit])

  // Storage event from another tab: sync local state. Read-only, never write back (avoids cross-tab echo loop).
  useEffect(() => {
    if (storage === null || typeof window === "undefined") return
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SETTINGS_STORAGE_KEY && event.key !== null) return
      const source = target()
      if (!source || (event.storageArea && event.storageArea !== source)) return
      let latest: SettingsPrefs | null
      try { latest = liveSettingsPrefs(source.getItem(SETTINGS_STORAGE_KEY)) } catch { return }
      if (!latest || settingsPrefsEqual(latest, latestPrefs.current)) return
      latestPrefs.current = latest
      setPrefs(latest)
      window.dispatchEvent(new Event(SETTINGS_PREFS_EVENT))
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [storage, target])

  const actions = useMemo<SettingsPrefsActions>(
    () => ({ setPref, mergePrefs, resetPrefs }),
    [setPref, mergePrefs, resetPrefs],
  )

  return [prefs, actions]
}
