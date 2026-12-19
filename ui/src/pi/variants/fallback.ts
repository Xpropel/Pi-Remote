/**
 * Theme resolution for the error fallback screen (PiVariantBoundary).
 *
 * When rendering throws, PiRoot unmounts and its cleanup clears `<html data-pi-theme>`; the fallback sits outside PiRoot
 * where only `--cw-bg` (`:root` light value) is defined -> dark mode would flash solid white.
 *
 * Follows the same rules as the boot script and usePiTheme:
 *  1. Prefer `<html data-pi-theme>` (readable in the same render pass before old root cleanup);
 *  2. If cleared, read prefs (new key -> legacy key) and follow system;
 *  3. Fall back to `prefers-color-scheme`.
 * Pure function testable in Node with mock doc / storage; result sets only the fallback screen's own data-pi-theme.
 */
import type { PiTheme } from "../../components/pi/shared/viewport.ts"
import { LEGACY_THEME_KEY, PI_PREFS_KEY, piThemePrefOf, resolvePiTheme } from "../model/prefs.ts"

type DocLike = { documentElement?: { getAttribute(name: string): string | null } | null } | null | undefined
type StorageLike = { getItem(key: string): string | null } | null | undefined

function systemDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-color-scheme: dark)").matches === true
}

function browserStorage(): StorageLike {
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

function storedPref(storage: StorageLike): ReturnType<typeof piThemePrefOf> {
  if (!storage) return "system"
  try {
    return piThemePrefOf(storage.getItem(PI_PREFS_KEY), storage.getItem(LEGACY_THEME_KEY))
  } catch {
    return "system"
  }
}

/** Resolved theme for the fallback screen (light / dark). */
export function variantFallbackTheme(
  doc: DocLike = typeof document !== "undefined" ? document : null,
  storage: StorageLike = browserStorage(),
  prefersDark: boolean = systemDark(),
): PiTheme {
  const attr = doc?.documentElement?.getAttribute("data-pi-theme")
  if (attr === "light" || attr === "dark") return attr
  return resolvePiTheme(storedPref(storage), prefersDark)
}
