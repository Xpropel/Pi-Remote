import { preloadAllowed } from "../team/mode"

export const loadDesktopSettings = () => import("@/pi/settings/SettingsPage")
export const loadMobileSettings = () => import("@/pi/settings/mobile/MobileSettingsPage")

/** Preload the lazy settings chunk ahead of navigation (e.g. from Device Hub) to eliminate cold-start blank frames. */
export function preloadSettingsPage(variant: "desktop" | "phone") {
  if (!preloadAllowed() || document.visibilityState !== "visible") return
  // A suspended tab may lose the speculative fetch. Actual navigation
  // still shows the loading and recovery controls within Settings.
  void (variant === "phone" ? loadMobileSettings() : loadDesktopSettings()).catch(() => {})
}
