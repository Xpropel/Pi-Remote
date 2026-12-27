import { settingsEditorKey } from "../settings/pages/settingsWrite.ts"
import { lazy, Suspense } from "react"
import { LoadFailure } from "@/components/pi/shared/LoadFailure"
import { PiButton, PiSpinner } from "@/components/pi/shared"
import { settingsThemeOf, type SettingsTheme } from "@/pi/settings/types"
import type { PiContainerProps } from "./types"
import { HostDiagContainer } from "./HostDiagContainer"
import { PairingContainer } from "./PairingContainer"
import { t } from "../../i18n/index.ts"
import { loadDesktopSettings, loadMobileSettings } from "../settings/load"

// A failed chunk fetch must not take the current session or the local
// identity recovery screen down with it. Render failures still propagate.
function SettingsFallback({ p, failed }: { p: PiContainerProps; failed?: boolean }) {
  const leave = p.act.closeSettings ?? p.act.openSession
  return (
    <section
      aria-label={t("Settings")}
      className="fixed inset-0 z-(--cw-pi-z-sheet) grid place-items-center overflow-auto bg-(--cw-bg)"
    >
      {failed ? <LoadFailure onLeave={leave} /> : (
        <div className="flex flex-col items-center gap-4">
          <PiSpinner live size={20} label={t("Loading…")} className="text-(--cw-text-3)" />
          <PiButton kind="outline" variant={p.variant} onClick={leave}>{t("Back")}</PiButton>
        </div>
      )}
    </section>
  )
}

const unavailable = () => ({ default: ({ p }: { p: PiContainerProps }) => <SettingsFallback p={p} failed /> })
const SettingsPage = lazy(() => loadDesktopSettings().then(m => ({ default: m.SettingsPage }), unavailable))
const MobileSettingsPage = lazy(() => loadMobileSettings().then(m => ({ default: m.MobileSettingsPage }), unavailable))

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
        <Suspense fallback={<SettingsFallback p={p} />}>
          <MobileSettingsPage key={settingsEditorKey(p.relay)} p={p} {...recovery} />
        </Suspense>
        {!identityOnly && <PairingContainer {...p} />}
        {!identityOnly && <HostDiagContainer {...p} />}
      </>
    )
  }
  return (
    <Suspense fallback={<SettingsFallback p={p} />}>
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
