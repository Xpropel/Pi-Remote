import { settingsPageIdOf, type SettingsPageId } from "./types.ts"
import { mobilePageIdOf, type MobileSettingsPageId } from "./mobile/types.ts"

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
