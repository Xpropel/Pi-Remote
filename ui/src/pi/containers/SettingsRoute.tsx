import { settingsEditorKey } from "../settings/pages/settingsWrite.ts"
import { lazy, Suspense } from "react"
import { PiSpinner } from "@/components/pi/shared"
import { settingsThemeOf, type SettingsTheme } from "@/pi/settings/types"
import type { PiContainerProps } from "./types"
import { HostDiagContainer } from "./HostDiagContainer"
import { PairingContainer } from "./PairingContainer"
import { t } from "../../i18n/index.ts"

const loadDesktopSettings = () => import("@/pi/settings/SettingsPage")
const loadMobileSettings = () => import("@/pi/settings/mobile/MobileSettingsPage")

const SettingsPage = lazy(() => loadDesktopSettings().then((m) => ({ default: m.SettingsPage })))
const MobileSettingsPage = lazy(() => loadMobileSettings().then((m) => ({ default: m.MobileSettingsPage })))

/** Preload the lazy settings chunk ahead of navigation (e.g. from Device Hub) to eliminate cold-start blank frames. */
export function preloadSettingsPage(variant: "desktop" | "phone") {
  // A suspended tab may lose the speculative fetch. Actual navigation
  // still uses Suspense and the normal error boundary.
  void (variant === "phone" ? loadMobileSettings() : loadDesktopSettings()).catch(() => {})
}

function SettingsLoadingFallback() {
  return (
    <div className="fixed inset-0 z-(--cw-pi-z-sheet) flex items-center justify-center bg-(--cw-bg)">
      <PiSpinner size={20} label={t("Loading…")} className="text-(--cw-text-3)" />
    </div>
  )
}

/**
 * Unified settings v2 route for Cursor host (shared by desktop / phone).
 *
 * - Desktop: full-page overlay SettingsPage (left rail 260 + 11 pages), theme passed from CursorApp;
 * - Phone: standalone MobileSettingsPage (13 pages, single-column touch), theme resolved by mobile shell
 *   (reads <html data-pi-theme>), mounting pairing / host-diagnostics overlays here --
 *   settings is a full-page push, outside the phone shell sheet slot (so "Pair new device" / "Diagnostics" still work).
 *
 * Settings internals are unchanged; this file handles host wiring only.
 */
export function SettingsRoute({ p, theme, identityOnly = false }: { p: PiContainerProps; theme?: SettingsTheme; identityOnly?: boolean }) {
  // A denied viewer may manage the local key. No cached workspace pages,
  // remote actions or pair/diagnostic overlays are reachable in that mode.
  const recovery = identityOnly ? { identityOnly, page: "devices" as const } : {}
  if (p.variant === "phone") {
    return (
      <>
        <Suspense fallback={<SettingsLoadingFallback />}>
          <MobileSettingsPage key={settingsEditorKey(p.relay)} p={p} {...recovery} />
        </Suspense>
        {!identityOnly && <PairingContainer {...p} />}
        {!identityOnly && <HostDiagContainer {...p} />}
      </>
    )
  }
  return (
    <Suspense fallback={<SettingsLoadingFallback />}>
      <SettingsPage key={settingsEditorKey(p.relay)} p={p} theme={theme ?? themeFromDocument()} {...recovery} />
    </Suspense>
  )
}

/** Product entry passes theme explicitly from CursorApp; dev gallery / static preview falls back to <html data-pi-theme>, then system preference. */
function themeFromDocument(): SettingsTheme {
  try {
    return (
      settingsThemeOf(document.documentElement.dataset.piTheme) ??
      (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    )
  } catch {
    return "light"
  }
}
