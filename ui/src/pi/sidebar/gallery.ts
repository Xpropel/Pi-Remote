/**
 * P11 gallery injection interface (frozen by arch; dev gallery/verification captures both themes from this).
 * Holds only style x theme presets and token-independent metadata; **no mock session data** (dev fixtures live under pi/dev, task-37).
 */
import { PI_SIDEBAR_STYLES, PI_SIDEBAR_THEMES, type PiSidebarStyle, type PiSidebarTheme } from "./types.ts"
import { t } from "../../i18n/index.ts"

export interface PiSidebarGalleryPreset {
  id: string
  style: PiSidebarStyle
  theme: PiSidebarTheme
  label: string
}

export const PI_SIDEBAR_GALLERY_PRESETS: readonly PiSidebarGalleryPreset[] = PI_SIDEBAR_STYLES.flatMap((style) =>
  PI_SIDEBAR_THEMES.map((theme) => ({
    id: `${style}-${theme}`,
    style,
    theme,
    label: `Cursor · ${theme === "dark" ? t("Dark") : t("Light")}`,
  })),
)

export function piSidebarGalleryPresetOf(id: string): PiSidebarGalleryPreset | null {
  const key = String(id || "").trim()
  return PI_SIDEBAR_GALLERY_PRESETS.find((preset) => preset.id === key || preset.style === key) ?? null
}
