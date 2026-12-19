/**
 * Mobile settings · Appearance (four mobile groups).
 *
 * All local-only: writes pi_remote_pi_settings_v2 immediately on change.
 * Drops desktop-only "Content width" and "Fonts"; keeps theme / accent / font size / motion.
 * Density only applies to desktop (sidebar, menus, settings rows); mobile rows use fixed touch heights.
 *
 * Switching theme also notifies the shell to swap --st-* tokens immediately; preference persists across reloads.
 */
import type { CSSProperties } from "react"
import { useSettings } from "../../SettingsContext.tsx"
import {
  SETTINGS_ACCENT_LABELS,
  SETTINGS_ACCENTS,
  type SettingsAccent,
  type SettingsFontSize,
  type SettingsThemePref,
} from "../../types.ts"
import { MobileGroup, MobilePageBody, MobileRow, MobileSegmented, MobileSwitch } from "../atoms.tsx"
import "./appearance.css"
import { t } from "../../../../i18n/index.ts"

/**
 * Five design-book accent swatches (appearance samples; base UI colors still use --st-* only).
 * Literal hex values live in appearance.css --sm-* variables so TSX avoids hardcoded colors.
 */
const ACCENT_SWATCH: Record<SettingsAccent, string> = {
  violet: "var(--sm-accent-violet)",
  blue: "var(--sm-accent-blue)",
  clay: "var(--sm-accent-clay)",
  green: "var(--sm-accent-green)",
  graphite: "var(--sm-accent-graphite)",
}

const THEME_OPTIONS = [
  { value: "dark", label: t("Dark") },
  { value: "light", label: t("Light") },
  { value: "system", label: t("Follow system") },
] as const satisfies readonly { value: SettingsThemePref; label: string }[]

const FONT_OPTIONS = [
  { value: "small", label: t("Small") },
  { value: "standard", label: t("Standard") },
  { value: "large", label: t("Large") },
] as const satisfies readonly { value: SettingsFontSize; label: string }[]

export function AppearancePage({ onPreviewTheme }: { onPreviewTheme?: (theme: SettingsThemePref) => void }) {
  const { p, prefs, act } = useSettings()
  const themePref = p.ui.prefs.theme

  return (
    <MobilePageBody page="appearance">
      <MobileGroup label={t("Light / dark")}>
        <div className="sm-pad">
          <MobileSegmented
            label={t("Light / dark")}
            value={themePref}
            options={THEME_OPTIONS}
            onChange={(value) => {
              act.setPref("appearanceTheme", value)
              p.act.setPref("theme", value)
              onPreviewTheme?.(value)
            }}
          />
        </div>
      </MobileGroup>

      <MobileGroup label={t("Accent color")}>
        <div className="sm-accent-row">
          <div className="sm-accent-title">{t("Accent color")}</div>
          <div className="sm-accent-line">
            <div className="sm-accent-dots" role="radiogroup" aria-label={t("Accent color")}>
            {SETTINGS_ACCENTS.map((accent) => {
              const on = prefs.accent === accent
              return (
                <button
                  key={accent}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={SETTINGS_ACCENT_LABELS[accent]}
                  title={SETTINGS_ACCENT_LABELS[accent]}
                  className={on ? "sm-accent-dot is-on" : "sm-accent-dot"}
                  style={{ "--sm-dot": ACCENT_SWATCH[accent] } as CSSProperties}
                  onClick={() => act.setPref("accent", accent)}
                />
              )
            })}
            </div>
          </div>
        </div>
      </MobileGroup>

      <MobileGroup label={t("Font size")}>
        <div className="sm-pad">
          <MobileSegmented
            label={t("Font size")}
            value={prefs.fontSize}
            options={FONT_OPTIONS}
            onChange={(value) => act.setPref("fontSize", value)}
          />
        </div>
        <div className="sm-preview-row">
          <span className="sm-preview-label">{t("Preview")}</span>
          <span className="sm-preview-text" data-size={prefs.fontSize}>{t("Conversation text and code")}</span>
        </div>
      </MobileGroup>

      <MobileGroup label={t("Animations")}>
        <MobileRow title={t("Reduce animations")}>
          <MobileSwitch
            label={t("Reduce animations")}
            checked={prefs.reducedMotion}
            onChange={(checked) => act.setPref("reducedMotion", checked)}
          />
        </MobileRow>
      </MobileGroup>
    </MobilePageBody>
  )
}
