/**
 * Settings page v2 · host reader for local preferences (React wiring).
 *
 * Settings page writes `pi_remote_pi_settings_v2` to localStorage; settings page and host live in separate React
 * trees, so the host observes the same key via "same-tab event + storage event + interaction events + light polling":
 *   - Same tab: settings dispatches SETTINGS_PREFS_EVENT right after write; host reads synchronously (privacy / send key take effect this frame);
 *   - Cross tab: storage event;
 *   - Fallback: 1s polling (compares raw string only, skips setState if unchanged).
 *
 * Read-only: host never mutates the settings preference object; defaults / bad-value validation live in settings/model.ts.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { readPiSettingsPrefs } from "../model/settingsHost.ts"
import { SETTINGS_PREFS_EVENT, SETTINGS_STORAGE_KEY } from "../settings/model.ts"
import type { SettingsPrefs, SettingsStorage } from "../settings/types.ts"

function browserStorage(): SettingsStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

interface PrefsSnapshot {
  raw: string | null
  prefs: SettingsPrefs
}

function readRaw(storage: SettingsStorage | null): string | null {
  if (!storage) return null
  try {
    return storage.getItem(SETTINGS_STORAGE_KEY)
  } catch {
    return null
  }
}

function snapshotOf(storage: SettingsStorage | null): PrefsSnapshot {
  const raw = readRaw(storage)
  return { raw, prefs: readPiSettingsPrefs(storage) }
}

export interface UsePiSettingsPrefsOptions {
  /** Injectable for tests / previews; defaults to window.localStorage. */
  storage?: SettingsStorage | null
  /** Polling interval (ms); 0 = disable polling (cross-tab / interaction events still work). */
  pollMs?: number
}

export function usePiSettingsPrefs(options: UsePiSettingsPrefsOptions = {}): SettingsPrefs {
  const { storage, pollMs = 1000 } = options
  const target = useCallback(() => (storage === undefined ? browserStorage() : storage), [storage])
  const [snapshot, setSnapshot] = useState<PrefsSnapshot>(() => snapshotOf(target()))
  const latest = useRef(snapshot)
  useLayoutEffect(() => {
    latest.current = snapshot
  }, [snapshot])

  useEffect(() => {
    const refresh = () => {
      const storage = target()
      const raw = readRaw(storage)
      if (raw === latest.current.raw) return
      const next = { raw, prefs: readPiSettingsPrefs(storage) }
      latest.current = next
      setSnapshot(next)
    }
    document.addEventListener("click", refresh, true)
    document.addEventListener("keydown", refresh, true)
    document.addEventListener("input", refresh, true)
    document.addEventListener("change", refresh, true)
    // Broadcast immediately after settings writes storage: no need to wait for poll; privacy attrs / send key switch in the same frame.
    window.addEventListener(SETTINGS_PREFS_EVENT, refresh)
    window.addEventListener("storage", refresh)
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    const timer = pollMs > 0 ? window.setInterval(refresh, pollMs) : null
    return () => {
      document.removeEventListener("click", refresh, true)
      document.removeEventListener("keydown", refresh, true)
      document.removeEventListener("input", refresh, true)
      document.removeEventListener("change", refresh, true)
      window.removeEventListener(SETTINGS_PREFS_EVENT, refresh)
      window.removeEventListener("storage", refresh)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
      if (timer != null) window.clearInterval(timer)
    }
  }, [target, pollMs])

  return snapshot.prefs
}
