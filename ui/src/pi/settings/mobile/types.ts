/**
 * Mobile settings standalone contract (pure types / constants; no React, no DOM).
 *
 * Design source: Settings v2 mobile spec + Variants & Mobile section.
 *
 * 13 screens = settings index + 11 pages matching desktop + mobile-only "Interaction".
 * Desktop and mobile are distinct systems: no desktop left rail and no squeezed desktop pages.
 * Page status follows desktop legend: existing / local / bridge / reserved.
 *
 * Boundary: imported only by settings/mobile/** and node --test; no React / relay imports.
 */
import { SETTINGS_PAGE_IDS, SETTINGS_PAGE_META, type SettingsPageId } from "../types.ts"
import { PI_MOBILE_NAV_DEFAULT, PI_MOBILE_NAV_MODES, type PiMobileNavMode } from "../../mobile/types.ts"
import { t } from "../../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* 13-page IA                                                        */
/* ------------------------------------------------------------------ */

/** Page IDs for index and mobile-only Interaction; the other 11 reuse desktop IDs. */
export const MOBILE_ONLY_PAGE_IDS = ["index", "interaction"] as const
export type MobileSettingsPageId = "index" | "interaction" | SettingsPageId

/** All destinations listed on the index (12 targets -> 12 content screens). */
export const MOBILE_SETTINGS_DESTINATIONS = [...SETTINGS_PAGE_IDS, "interaction"] as const
export type MobileSettingsDestination = (typeof MOBILE_SETTINGS_DESTINATIONS)[number]

/** 13 screens: index + 11 content pages + interaction. */
export const MOBILE_SETTINGS_PAGE_IDS = ["index", ...SETTINGS_PAGE_IDS, "interaction"] as const

/** Page titles match the mobile spec: index = "Settings", others match desktop. */
export const MOBILE_SETTINGS_PAGE_LABELS: Record<MobileSettingsPageId, string> = {
  index: t("Settings"),
  interaction: t("Interaction"),
  ...(Object.fromEntries(SETTINGS_PAGE_IDS.map((id) => [id, SETTINGS_PAGE_META[id].label])) as Record<
    SettingsPageId,
    string
  >),
}

export function isMobileSettingsPageId(value: unknown): value is MobileSettingsPageId {
  return typeof value === "string" && (MOBILE_SETTINGS_PAGE_IDS as readonly string[]).includes(value)
}

/** Any value -> valid mobile page id; invalid values fall back to index (back button / deep link / tests). */
export function mobilePageIdOf(value: unknown): MobileSettingsPageId {
  return isMobileSettingsPageId(value) ? value : "index"
}

/** Accepts only the 11 desktop-equivalent content pages; returns null for index / interaction. */
export function mobileContentPageOf(value: unknown): SettingsPageId | null {
  return value === "index" || value === "interaction" ? null : isMobileSettingsPageId(value) ? (value as SettingsPageId) : null
}

/* ------------------------------------------------------------------ */
/* Index list groups (3 cards from board-mobile.png + mobile group)  */
/* ------------------------------------------------------------------ */

export interface MobileIndexGroup {
  id: "mobile" | "session" | "experience" | "data"
  /** Only the first group renders a section header; subsequent cards stack directly. */
  label?: string
  entries: readonly MobileSettingsDestination[]
}

export const MOBILE_INDEX_GROUPS: readonly MobileIndexGroup[] = [
  { id: "mobile", label: t("Mobile"), entries: ["interaction"] },
  { id: "session", entries: ["general", "model", "approval", "extensions"] },
  { id: "experience", entries: ["appearance", "devices", "notifications", "shortcuts", "privacy"] },
  { id: "data", entries: ["usage", "about"] },
] as const

/** 12 index entries (no duplicates or missing pages); guarded by tests. */
export const MOBILE_INDEX_ENTRIES: readonly MobileSettingsDestination[] = MOBILE_INDEX_GROUPS.flatMap(
  (group) => group.entries,
)

/* ------------------------------------------------------------------ */
/* Mobile geometry / copy                                              */
/* ------------------------------------------------------------------ */

export const MOBILE_SETTINGS_METRICS = {
  /** Single full-width column, no max content width. */
  singleColumn: true,
  /** Minimum touch row height (design target >= 44). */
  touchMin: 44,
  topBarH: 54,
  rowMinH: 48,
  cardRadius: 14,
  contentPaddingX: 16,
  /** Bottom safe area: prefers env(safe-area-inset-bottom) with CSS fallback. */
  safeAreaBottom: 30,
  /** Usage heatmap displays the last 26 weeks (52 on desktop). */
  heatmapWeeks: 26,
} as const

export const MOBILE_SETTINGS_COPY = {
  back: t("Back"),
  exit: t("Exit settings"),
  heatmapWeeksNote: t("Show the last 26 weeks, depending on screen width"),
  appearanceFootnote: t("Changes apply to the entire interface immediately."),
  interactionFootnote: t("Takes effect immediately after switching; only affects mobile."),
  shortcutsFootnote: t("The following key bindings are available when using an external keyboard; click any row to change its binding."),
  privacyFootnote: t("Pi-Remote only mirrors sessions on your device to your browser. The relay server does not store session content."),
  notificationsFootnote: t("Currently supports in-app alerts only; no notifications are sent when you leave the page."),
  reservedFootnote: t("Items marked “Design placeholder” are visual placeholders and are not yet available."),
} as const

/* ------------------------------------------------------------------ */
/* Mobile navigation (shares desktop mobileNav preference)           */
/* ------------------------------------------------------------------ */

export const MOBILE_NAV_DEFAULT: PiMobileNavMode = PI_MOBILE_NAV_DEFAULT
export const MOBILE_NAV_MODES = PI_MOBILE_NAV_MODES
