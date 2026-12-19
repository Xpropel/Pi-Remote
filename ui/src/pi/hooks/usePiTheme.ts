import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react"
import type { PiUiActions } from "@/pi/hooks/usePiUiState"
import { LEGACY_THEME_KEY, PI_PREFS_KEY, piThemePrefOf, resolvePiTheme, storedThemeOf, type PiThemePref } from "@/pi/model/prefs"
import { nativeSyncStatusBar } from "@/platform/android"

/*
 * Runtime theme (PLAN 6.4, lane a; R2/p6-lanes.md §2.6). ui/index.html writes the first frame using the same rule; React takes over here:
 *   preference = usePiUiState's prefs.theme (updated live by settings / display options); "system" follows matchMedia("(prefers-color-scheme: dark)");
 *   cross-tab theme changes (storage event) flow into prefs.theme via usePiUiState (theme only, without writing back to storage);
 *   result is applied to <html data-pi-theme> and style.colorScheme (PiRoot writes the same value),
 *   and only the matching theme-color meta remains active ("system" keeps original media queries; design §4.3 "status bar color follows theme").
 * Legacy pi-remote.theme migration: usePiUiState only reads the new key; if the new key lacks a valid theme and the legacy key is light / dark,
 * render with the legacy value on the first pass (matching first frame without flash) and write back to the new key via act.setPref.
 */

const DARK_QUERY = "(prefers-color-scheme: dark)"

function darkQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(DARK_QUERY) : null
}

function subscribeDark(onChange: () => void): () => void {
  const mql = darkQuery()
  if (!mql) return () => {}
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }
  // Legacy Safari (< 14)
  mql.addListener(onChange)
  return () => mql.removeListener(onChange)
}

const readDark = () => darkQuery()?.matches === true

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

/** Apply theme to document (matches the inline first-frame script) */
export function applyPiTheme(doc: Document, theme: "light" | "dark", pref: PiThemePref): void {
  const root = doc.documentElement
  root.setAttribute("data-pi-theme", theme)
  root.style.colorScheme = theme
  for (const meta of doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"][data-pi-theme-color]')) {
    const own = meta.getAttribute("data-pi-theme-color")
    meta.setAttribute("media", pref === "system" ? `(prefers-color-scheme: ${own})` : own === theme ? "all" : "not all")
  }
}

/** Whether to migrate legacy theme key: returns its value when new key lacks a valid theme and legacy is light / dark (matches piThemePrefOf) */
function legacyMigration(): PiThemePref | null {
  if (typeof window === "undefined") return null
  const stored = readStorage(PI_PREFS_KEY)
  if (storedThemeOf(stored)) return null
  const pref = piThemePrefOf(stored, readStorage(LEGACY_THEME_KEY))
  return pref === "system" ? null : pref
}

/** prefs.theme -> resolved theme ("light" / "dark"), taking over <html> theme attributes. act ref must be stable (usePiUiState's act is). */
export function usePiTheme(pref: PiThemePref, act?: Pick<PiUiActions, "setPref">): "light" | "dark" {
  // Read before usePiUiState writes defaults back to storage (first render); drop once written to the new key (pref is no longer default "system")
  const [migrating, setMigrating] = useState(legacyMigration)
  if (migrating && pref !== "system") setMigrating(null)
  useEffect(() => {
    if (migrating && pref === "system") act?.setPref("theme", migrating)
  }, [migrating, pref, act])
  const systemDark = useSyncExternalStore(subscribeDark, readDark, () => false)
  const effective = migrating ?? pref
  const theme = resolvePiTheme(effective, systemDark)
  useLayoutEffect(() => {
    applyPiTheme(document, theme, effective)
  }, [theme, effective])
  useEffect(() => {
    void nativeSyncStatusBar(theme)
  }, [theme])
  return theme
}
