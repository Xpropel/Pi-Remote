import { lazy, Suspense } from "react"
import { PiSpinner } from "@/components/pi/shared"
import { settingsThemeOf, type SettingsTheme } from "@/pi/settings/types"
import type { PiContainerProps } from "./types"
import { HostDiagContainer } from "./HostDiagContainer"
import { PairingContainer } from "./PairingContainer"

const loadDesktopSettings = () => import("@/pi/settings/SettingsPage")
const loadMobileSettings = () => import("@/pi/settings/mobile/MobileSettingsPage")

const SettingsPage = lazy(() => loadDesktopSettings().then((m) => ({ default: m.SettingsPage })))
const MobileSettingsPage = lazy(() => loadMobileSettings().then((m) => ({ default: m.MobileSettingsPage })))

/** Preload the lazy settings chunk ahead of navigation (e.g. from Device Hub) to eliminate cold-start blank frames. */
export function preloadSettingsPage(variant: "desktop" | "phone") {
  void (variant === "phone" ? loadMobileSettings() : loadDesktopSettings())
}

function SettingsLoadingFallback() {
  return (
    <div className="fixed inset-0 z-(--cw-pi-z-sheet) flex items-center justify-center bg-(--cw-bg)">
      <PiSpinner size={20} label="加载中…" className="text-(--cw-text-3)" />
    </div>
  )
}

/**
 * Cursor 宿主的统一设置页 v2 路由（桌面 / 手机共用）。
 *
 * - 桌面：整页覆盖层 SettingsPage（左栏 260 + 11 页），theme 由 CursorApp 传入；
 * - 手机：独立系统 MobileSettingsPage（13 页，单列触控），主题由 mobile 壳自己解析
 *   （读 <html data-pi-theme>），这里补挂配对 / 主机诊断浮层——
 *   设置页是整页推入，手机外壳的 sheet 槽不在这一页（避免「配对新设备」「诊断」点了没反应）。
 *
 * 设置页内部实现不改；本文件只做宿主接线。
 */
export function SettingsRoute({ p, theme }: { p: PiContainerProps; theme?: SettingsTheme }) {
  if (p.variant === "phone") {
    return (
      <>
        <Suspense fallback={<SettingsLoadingFallback />}>
          <MobileSettingsPage p={p} />
        </Suspense>
        <PairingContainer {...p} />
        <HostDiagContainer {...p} />
      </>
    )
  }
  return (
    <Suspense fallback={<SettingsLoadingFallback />}>
      <SettingsPage p={p} theme={theme ?? themeFromDocument()} />
    </Suspense>
  )
}

/** 产品入口由 CursorApp 显式传 theme；开发画廊 / 静态预览没传时读宿主写在 <html> 上的主题，再退系统偏好。 */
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
