import { MenuItem, MenuLabel, MenuSeparator, MenuSurface } from "@/components/kit"
import { Settings } from "@/components/kit/icons"
import { usePiMenuSurface, usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { PI_SHORTCUT_KEYS, piPlatformOf } from "@/pi/model/shortcuts"
import { DENSITY_OPTIONS, THEME_OPTIONS } from "./options"
import type { CPrefs } from "./types"
import { C_SECONDARY, SEGMENT_ITEM, SEGMENT_ITEM_PHONE, SEGMENT_ON, SEGMENT_TRACK, segmentTrackH, type CVariant } from "./styles"
import { t } from "../../../i18n/index.ts"

export interface PiSegmentsProps {
  variant: CVariant
  label: string
  options: { value: string; label: string }[]
  value: string
  className?: string
  /** P4: segment selected */
  onValueChange?: (value: string) => void
}

/** Segmented control (theme, font size, tool display; inferred, not present in Cursor reference frames) */
export function PiSegments({ variant, label, options, value, className, onValueChange }: PiSegmentsProps) {
  const phone = variant === "phone"
  return (
    <div role="radiogroup" aria-label={label} className={cn(SEGMENT_TRACK, segmentTrackH(variant), className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={cn(SEGMENT_ITEM, phone ? SEGMENT_ITEM_PHONE : "text-(length:--cw-text-sm)", o.value === value && SEGMENT_ON)}
          onClick={onValueChange ? () => onValueChange(o.value) : undefined}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}


export interface PiDisplayOptionsProps {
  variant: CVariant
  /** Current preferences (grouping, theme, tool display) */
  prefs: CPrefs
  /** Rendered inside PiSheet (phone): strips card chrome */
  bare?: boolean
  className?: string
  /** P4: true = static mode; defaults to PiStaticContext */
  static?: boolean
  /** P4: update a preference (grouping, theme, tool display) */
  onPrefsChange?: (patch: Partial<CPrefs>) => void
  /** P4: "All settings..." (= ⌘, / Ctrl+,) */
  onOpenSettings?: () => void
}

/**
 * Display options (K01 C03 H06; pending confirmation 6): opened from the account slider icon. Grouping
 * -- Theme (segmented) -- Tool display (segmented) -- All settings... ⌘, (keycaps from PI_SHORTCUT_KEYS, Ctrl+, on Windows/Linux; mac in static gallery). Entire popover layout inferred.
 * Desktop 260px wide, opens above slider aligned with left sidebar edge; phone renders inside PiSheet with 48px rows.
 * P4 interactive: desktop sits in an anchored menu (PiMenu: group / All settings... are Radix items, arrow-key navigable, close on select; segments clickable);
 * phone sheet items are clickable (caller decides whether to close the sheet).
 */
export function PiDisplayOptions({ variant, prefs, bare, className, static: staticProp, onPrefsChange, onOpenSettings }: PiDisplayOptionsProps) {
  const isStatic = usePiStatic(staticProp)
  const surface = usePiMenuSurface()
  const phone = variant === "phone"
  const sheet = phone || bare
  const radix = !isStatic && !sheet && surface.kind !== "static"
  const change = isStatic ? undefined : onPrefsChange
  const settingsKeys = PI_SHORTCUT_KEYS.settings[isStatic ? "mac" : piPlatformOf(typeof navigator === "undefined" ? null : navigator)]
  return (
    <MenuSurface
      {...(radix ? surface : undefined)}
      data-slot="pi-display-options"
      data-cw-id="pi-display-options"
      aria-label={t("Display options")}
      elevation="popover"
      className={cn(sheet ? "w-full bg-transparent p-0 shadow-none" : "w-[260px]", className)}
    >
      <MenuLabel className={C_SECONDARY}>{t("Group")}</MenuLabel>
      <MenuItem checked={prefs.grouping === "device"} onSelect={change && (() => change({ grouping: "device" }))}>{t("Devices and directories")}</MenuItem>
      <MenuItem checked={prefs.grouping === "flat"} onSelect={change && (() => change({ grouping: "flat" }))}>{t("No grouping (by recent activity)")}</MenuItem>
      <MenuSeparator />
      <MenuLabel className={C_SECONDARY}>{t("Theme")}</MenuLabel>
      <div className="px-2 pb-2">
        <PiSegments
          variant={variant}
          label={t("Theme")}
          options={THEME_OPTIONS}
          value={prefs.theme}
          onValueChange={change && ((v) => change({ theme: v as CPrefs["theme"] }))}
        />
      </div>
      <MenuLabel className={C_SECONDARY}>{t("Tool display")}</MenuLabel>
      <div className="px-2 pb-2">
        <PiSegments
          variant={variant}
          label={t("Tool display")}
          options={DENSITY_OPTIONS}
          value={prefs.density}
          onValueChange={change && ((v) => change({ density: v as CPrefs["density"] }))}
        />
      </div>
      <MenuSeparator />
      <MenuItem icon={<Settings />} shortcut={phone ? undefined : settingsKeys} chevron={phone} onSelect={isStatic ? undefined : onOpenSettings}>{t("All settings…")}</MenuItem>
    </MenuSurface>
  )
}
