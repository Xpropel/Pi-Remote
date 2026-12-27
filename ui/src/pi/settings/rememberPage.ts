import { settingsPageIdOf, type SettingsPageId } from "./types.ts"
import { mobilePageIdOf, type MobileSettingsPageId } from "./mobile/types.ts"

// A deep link and the shell's own navigation seed the same next mount.
// Desktop and phone have different destinations and keep independent histories.
let lastSettingsPage: SettingsPageId | null = null
let lastMobileSettingsPage: MobileSettingsPageId | null = null

export function getRememberedSettingsPage(): SettingsPageId | null {
  return lastSettingsPage
}

export function rememberSettingsPage(page: SettingsPageId): void {
  lastSettingsPage = settingsPageIdOf(page)
}

export function getRememberedMobileSettingsPage(): MobileSettingsPageId | null {
  return lastMobileSettingsPage
}

export function rememberMobileSettingsPage(page: MobileSettingsPageId): void {
  lastMobileSettingsPage = mobilePageIdOf(page)
}
