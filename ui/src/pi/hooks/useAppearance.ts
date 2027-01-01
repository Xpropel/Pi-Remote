import { useEffect, useLayoutEffect, useRef } from "react"
import type { PiUi, PiUiActions } from "./usePiUiState"
import { appearanceAttrsOf, PI_APPEARANCE_ATTRS } from "@/pi/model/settingsHost"
import { SETTINGS_CONTENT_WIDTH_DEFAULT, type SettingsPrefs } from "@/pi/settings/types.ts"
import "@fontsource-variable/inter/wght.css"
import "@fontsource-variable/geist/wght.css"
import "@fontsource/jetbrains-mono/400.css"
import "@fontsource/jetbrains-mono/500.css"

/** Mirror user appearance before and after connecting the personal relay. */
export function useAppearance(ui: PiUi, act: PiUiActions, prefs: SettingsPrefs) {
  // Sync host theme when prefs.appearanceTheme changes (reset, import, or cross-tab sync).
  const prevAppearanceTheme = useRef(prefs.appearanceTheme)
  useEffect(() => {
    if (prevAppearanceTheme.current === prefs.appearanceTheme) return
    prevAppearanceTheme.current = prefs.appearanceTheme
    if (ui.prefs.theme !== prefs.appearanceTheme) {
      act.setPref("theme", prefs.appearanceTheme)
    }
  }, [prefs.appearanceTheme, ui.prefs.theme, act])

  // Reduce motion (settings v2 pref -> app root): mirror the pref onto <html> so the
  // pi-theme.css kill switch keyed on [data-pi-reduced-motion="on"] stills the whole app,
  // including the signed-out form. Preferences come from usePiSettingsPrefs, so toggling
  // the Appearance setting lands here on the same frame it is written. The JS gates read
  // the same pref through useReducedMotion (OR with the OS preference).
  useLayoutEffect(() => {
    const el = document.documentElement
    if (prefs.reducedMotion) el.setAttribute("data-pi-reduced-motion", "on")
    else el.removeAttribute("data-pi-reduced-motion")
    return () => {
      if (el.getAttribute("data-pi-reduced-motion") === "on") el.removeAttribute("data-pi-reduced-motion")
    }
  }, [prefs.reducedMotion])

  // Mirror appearance attrs (accent / font size / density / UI font) onto <html>: pi-theme.css §5 updates tokens by attribute
  // so portaled menus, sidebar, and settings update together; default values omit the attribute
  const { accent, fontSize, density, uiFont } = prefs
  useLayoutEffect(() => {
    const el = document.documentElement
    const attrs = appearanceAttrsOf({ accent, fontSize, density, uiFont })
    for (const name of PI_APPEARANCE_ATTRS) {
      const value = attrs[name]
      if (value) el.setAttribute(name, value)
      else el.removeAttribute(name)
    }
    return () => {
      for (const name of PI_APPEARANCE_ATTRS) el.removeAttribute(name)
    }
  }, [accent, fontSize, density, uiFont])

  // Apply monospace font and content width globally: defaults are JetBrains Mono / 860px; overrides sync to <html> and CSS var
  const { monoFont, contentWidth } = prefs
  useLayoutEffect(() => {
    const el = document.documentElement
    if (monoFont === "system") el.setAttribute("data-pi-mono-font", "system")
    else el.removeAttribute("data-pi-mono-font")
    if (contentWidth !== SETTINGS_CONTENT_WIDTH_DEFAULT) {
      el.setAttribute("data-pi-content-width", "custom")
      el.style.setProperty("--cw-pi-user-content-w", `${contentWidth}px`)
    } else {
      el.removeAttribute("data-pi-content-width")
      el.style.removeProperty("--cw-pi-user-content-w")
    }
    return () => {
      el.removeAttribute("data-pi-mono-font")
      el.removeAttribute("data-pi-content-width")
      el.style.removeProperty("--cw-pi-user-content-w")
    }
  }, [monoFont, contentWidth])
}
