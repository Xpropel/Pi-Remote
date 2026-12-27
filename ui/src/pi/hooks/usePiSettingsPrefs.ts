/**
 * Settings page v2 · host reader for local preferences (React wiring).
 *
 * Settings page writes `pi_remote_pi_settings_v2` to localStorage; settings page and host live in separate React
 * trees. The signed-in app relies on event-driven invalidation:
 *   - Same tab: settings dispatches SETTINGS_PREFS_EVENT right after write; host reads synchronously (privacy / send key take effect this frame);
 *   - Cross tab: storage event;
 *   - Recheck on foreground return, before a click or a keyboard shortcut.
 *     Typing ordinary prose must not fetch preferences on every character.
 *
 * Read-only: host never mutates the settings preference object; defaults / bad-value validation live in settings/model.ts.
 */
import { useMemo, useSyncExternalStore } from "react"
import { createDefaultSettingsPrefs, liveSettingsPrefs, SETTINGS_PREFS_EVENT, SETTINGS_STORAGE_KEY } from "../settings/model.ts"
import type { SettingsPrefs, SettingsStorage } from "../settings/types.ts"

function browserStorage(): SettingsStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

interface PrefsSnapshot {
  raw: string | null | undefined
  prefs: SettingsPrefs
}

function readRaw(storage: SettingsStorage | null): string | null | undefined {
  if (!storage) return undefined
  try { return storage.getItem(SETTINGS_STORAGE_KEY) } catch { return undefined }
}

function snapshotOf(storage: SettingsStorage | null): PrefsSnapshot {
  const raw = readRaw(storage)
  return { raw, prefs: liveSettingsPrefs(raw) ?? createDefaultSettingsPrefs() }
}

export interface UsePiSettingsPrefsOptions {
  /** Injectable for tests / previews; defaults to window.localStorage. */
  storage?: SettingsStorage | null
}

function createReader(storage: SettingsStorage | null | undefined) {
  const target = () => storage === undefined ? browserStorage() : storage
  const readers = new Set<() => void>()
  let current: PrefsSnapshot | null = null
  let unsubscribe: (() => void) | undefined
  const getSnapshot = () => (current ??= snapshotOf(target())).prefs

  function refresh() {
    const raw = readRaw(target())
    if (current && raw === current.raw) return
    const prefs = liveSettingsPrefs(raw)
    // A malformed write or a blocked read must not undo privacy or the send shortcut.
    if (!prefs) return
    current = { raw, prefs }
    for (const reader of Array.from(readers)) reader()
  }

  function onStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== SETTINGS_STORAGE_KEY) return
    if (event.storageArea && event.storageArea !== target()) return
    refresh()
  }

  function observe() {
    const resume = () => {
      if (!document.hidden) refresh()
    }
    const shortcut = (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.ctrlKey || event.metaKey || event.altKey) refresh()
    }
    document.addEventListener("click", refresh, true)
    document.addEventListener("change", refresh, true)
    document.addEventListener("keydown", shortcut, true)
    window.addEventListener(SETTINGS_PREFS_EVENT, refresh)
    window.addEventListener("storage", onStorage)
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("pageshow", resume)
    return () => {
      document.removeEventListener("click", refresh, true)
      document.removeEventListener("change", refresh, true)
      document.removeEventListener("keydown", shortcut, true)
      window.removeEventListener(SETTINGS_PREFS_EVENT, refresh)
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("pageshow", resume)
    }
  }

  function subscribe(reader: () => void) {
    if (storage === null || typeof window === "undefined") return () => {}
    readers.add(reader)
    if (readers.size === 1) {
      unsubscribe = observe()
      refresh() // catch writes between the first render and subscription
    }
    return () => {
      readers.delete(reader)
      if (readers.size) return
      unsubscribe?.()
      unsubscribe = undefined
      current = null
    }
  }
  return { subscribe, getSnapshot }
}

const defaults = createDefaultSettingsPrefs()
const serverSnapshot = () => defaults
const shared = createReader(undefined)

/** All default consumers in a document read one validated snapshot. Keep
 * preview storage independent of the signed-in app. */
export function usePiSettingsPrefs(options: UsePiSettingsPrefsOptions = {}): SettingsPrefs {
  const { storage } = options
  const source = useMemo(() => storage === undefined ? shared : createReader(storage), [storage])
  return useSyncExternalStore(source.subscribe, source.getSnapshot, serverSnapshot)
}

const reducedMotion = () => shared.getSnapshot().reducedMotion
export function useAppReducedMotion(): boolean {
  return useSyncExternalStore(shared.subscribe, reducedMotion, () => false)
}
