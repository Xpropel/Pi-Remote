/**
 * Settings > Appearance (design book section 7 / source settings-set-appearance.html).
 *
 * Entirely local: edits immediately write `pi_remote_pi_settings_v2` with no OK/Cancel.
 * Light/dark also writes host pref (theme); accent / font size / density / UI font / motion are mirrored to <html> by PiSettingsHost,
 * and pi-theme.css updates global tokens by attribute so switches apply immediately across the UI.
 * Content column width and monospace font aren't exposed here because they can't apply globally without altering defaults (pref fields retained).
 */
import type { KeyboardEvent as ReactKeyboardEvent } from "react"
import "@fontsource-variable/inter/wght.css"
import "@fontsource-variable/geist/wght.css"
import { nextEnabledOptionIndex, radioArrowStep } from "../radioNav.ts"
import { useSettings } from "../SettingsContext"
import {
  SETTINGS_ACCENT_LABELS,
  SETTINGS_DENSITIES,
  SETTINGS_DENSITY_LABELS,
  SETTINGS_FONT_SIZES,
  SETTINGS_MONO_FONTS,
  SETTINGS_UI_FONTS,
  type SettingsAccent,
  type SettingsDensity,
  type SettingsFontSize,
  type SettingsMonoFont,
  type SettingsThemePref,
  type SettingsUiFont,
} from "../types"
import {
  SettingsColorDots,
  SettingsGroup,
  SettingsPageTitle,
  SettingsRow,
  SettingsSegmented,
  SettingsSelect,
  SettingsSwitch,
} from "../ui"
import "./appearance.css"
import { t, tpl } from "../../../i18n/index.ts"

const ACCENT_SWATCHES = [
  { value: "violet", label: SETTINGS_ACCENT_LABELS.violet, color: "var(--ap-accent-violet)" },
  { value: "blue", label: SETTINGS_ACCENT_LABELS.blue, color: "var(--ap-accent-blue)" },
  { value: "clay", label: SETTINGS_ACCENT_LABELS.clay, color: "var(--ap-accent-clay)" },
  { value: "green", label: SETTINGS_ACCENT_LABELS.green, color: "var(--ap-accent-green)" },
  { value: "graphite", label: SETTINGS_ACCENT_LABELS.graphite, color: "var(--ap-accent-graphite)" },
] as const satisfies readonly { value: SettingsAccent; label: string; color: string }[]

const THEME_OPTIONS: readonly { value: SettingsThemePref; label: string; disabled?: boolean }[] = [
  { value: "system", label: t("Follow system") },
  { value: "light", label: t("Light") },
  { value: "dark", label: t("Dark") },
]

function ThemeWindowPreview({ variant }: { variant: "light" | "dark" }) {
  return (
    <span className={`settings-theme-window settings-theme-window--${variant}`} aria-hidden="true">
      <span className="settings-theme-frame">
        <span className="settings-theme-sidebar">
          <span className="settings-theme-dot" />
          <span className="settings-theme-rail-line" />
          <span className="settings-theme-rail-line is-short" />
        </span>
        <span className="settings-theme-canvas">
          <span className="settings-theme-lines">
            <span className="settings-theme-bar is-top" />
            <span className="settings-theme-bar is-mid" />
            <span className="settings-theme-bar is-accent" />
          </span>
          <span className="settings-theme-composer" />
        </span>
      </span>
    </span>
  )
}

const FONT_SIZE_OPTIONS = SETTINGS_FONT_SIZES.map((value) => ({
  value,
  label: value === "small" ? t("Small") : value === "large" ? t("Large") : t("Standard"),
})) as readonly { value: SettingsFontSize; label: string }[]

const DENSITY_OPTIONS = SETTINGS_DENSITIES.map((value) => ({ value, label: SETTINGS_DENSITY_LABELS[value] })) as readonly {
  value: SettingsDensity
  label: string
}[]

const CONTENT_WIDTH_PRESETS = [680, 768, 860, 980, 1120] as const

function contentWidthOptions(current: number): { value: string; label: string }[] {
  const values = new Set<number>(CONTENT_WIDTH_PRESETS)
  if (Number.isFinite(current) && current > 0) values.add(Math.round(current))
  return [...values]
    .sort((a, b) => a - b)
    .map((width) => ({
      value: String(width),
      label: width === 860 ? tpl`${width} px (default)` : `${width} px`,
    }))
}

const MONO_FONT_OPTIONS = SETTINGS_MONO_FONTS.map((value) => ({
  value,
  label: value === "jetbrains-mono" ? t("JetBrains Mono (default)") : t("System monospace font"),
})) as readonly { value: SettingsMonoFont; label: string }[]

const UI_FONT_LABELS: Record<SettingsUiFont, string> = {
  system: t("System default"),
  inter: "Inter",
  geist: "Geist",
}

const UI_FONT_OPTIONS = SETTINGS_UI_FONTS.map((value) => ({ value, label: UI_FONT_LABELS[value] })) as readonly {
  value: SettingsUiFont
  label: string
}[]

function systemTheme(): "light" | "dark" {
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  } catch {
    return "light"
  }
}

function resolvedTheme(pref: SettingsThemePref): "light" | "dark" {
  return pref === "system" ? systemTheme() : pref
}

export function AppearancePage() {
  const { p, prefs, act } = useSettings()

  const themePref = p.ui.prefs.theme
  const selectTheme = (next: SettingsThemePref) => {
    if (!act.setPref("appearanceTheme", next)) return
    p.act.setPref("theme", next)
    const root = document.querySelector<HTMLElement>("[data-pi-settings]")
    if (root) root.dataset.piTheme = resolvedTheme(next)
  }

  const handleThemeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = radioArrowStep(event.key)
    if (!step) return
    const current = THEME_OPTIONS.findIndex((option) => option.value === themePref)
    const next = nextEnabledOptionIndex(THEME_OPTIONS, current, step)
    if (next < 0) return
    event.preventDefault()
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    buttons[next]?.focus()
    selectTheme(THEME_OPTIONS[next].value)
  }

  return (
    <div
      className="settings-page settings-appearance"
      data-settings-page="appearance"
      data-font-size={prefs.fontSize}
      data-reduced-motion={prefs.reducedMotion ? "true" : undefined}
    >
      <SettingsPageTitle title={t("Appearance")} />

      <SettingsGroup label={t("Theme")} first>
        <SettingsRow title={t("Light / dark")}>
          <div
            className="settings-theme-cards"
            role="radiogroup"
            aria-label={t("Light / dark")}
            onKeyDown={handleThemeKeyDown}
          >
            {THEME_OPTIONS.map((option) => {
              const on = themePref === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={option.label}
                  title={option.label}
                  className={on ? "settings-theme-card is-on" : "settings-theme-card"}
                  onClick={() => {
                    if (!on) selectTheme(option.value)
                  }}
                >
                  <span className={`settings-theme-thumb settings-theme-thumb--${option.value}`} aria-hidden="true">
                    {option.value === "system" ? (
                      <>
                        <ThemeWindowPreview variant="light" />
                        <span className="settings-theme-split">
                          <ThemeWindowPreview variant="dark" />
                        </span>
                      </>
                    ) : (
                      <ThemeWindowPreview variant={option.value} />
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </SettingsRow>
        <SettingsRow title={t("Accent color")}>
          <SettingsColorDots
            value={prefs.accent}
            options={ACCENT_SWATCHES}
            onChange={(value) => act.setPref("accent", value as SettingsAccent)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t("Text & layout")}>
        <SettingsRow
          title={t("Font size")}
          description={
            <span className="settings-appearance-preview">
              <span className="settings-appearance-preview-tag">{t("Preview")}</span>
              <span className="settings-appearance-preview-text">{t("Aa Body text & code")}</span>
            </span>
          }
        >
          <SettingsSegmented
            label={t("Font size")}
            value={prefs.fontSize}
            options={FONT_SIZE_OPTIONS}
            onChange={(value) => act.setPref("fontSize", value)}
          />
        </SettingsRow>
        <SettingsRow title={t("Interface density")} tooltip={t("Affects line height and spacing in the sidebar, menus, and settings panels")}>
          <SettingsSegmented
            label={t("Interface density")}
            value={prefs.density}
            options={DENSITY_OPTIONS}
            onChange={(value) => act.setPref("density", value)}
          />
        </SettingsRow>
        <SettingsSelect
          label={t("Content column width")}
          tooltip={t("Adjust the maximum width of the session body area (default 860 px)")}
          value={String(prefs.contentWidth)}
          options={contentWidthOptions(prefs.contentWidth)}
          onChange={(value) => act.setPref("contentWidth", Number(value))}
        />
      </SettingsGroup>

      <SettingsGroup label={t("Fonts")}>
        <SettingsSelect
          label={t("Interface font")}
          value={prefs.uiFont}
          options={UI_FONT_OPTIONS}
          onChange={(value) => act.setPref("uiFont", value)}
        />
        <SettingsSelect
          label={t("Monospace font")}
          value={prefs.monoFont}
          options={MONO_FONT_OPTIONS}
          onChange={(value) => act.setPref("monoFont", value)}
        />
      </SettingsGroup>

      <SettingsGroup label={t("Animations")}>
        <SettingsRow title={t("Reduce animations")}>
          <SettingsSwitch
            label={t("Reduce animations")}
            checked={prefs.reducedMotion}
            onChange={(checked) => act.setPref("reducedMotion", checked)}
          />
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}
