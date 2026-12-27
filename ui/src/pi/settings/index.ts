/**
 * Unified entry point for Settings v2.
 *
 * Phase 1 frozen:
 *   - Page ids / metadata / pref types / status contract -> types.ts
 *   - Local storage & pure helpers -> model.ts
 *   - Provider and hooks -> SettingsContext.tsx, useSettings.ts, useSettingsLocalState.ts
 *   - Shared atomic components -> ui.tsx
 *   - Desktop shell -> SettingsPage.tsx
 * Phase 2 implements each page under pages/*.tsx without modifying shell or interfaces.
 */
export * from "./types.ts"
export * from "./model.ts"
export * from "./ui.tsx"
export { SettingsPage, SettingsPage as default } from "./SettingsPage.tsx"
export { rememberSettingsPage } from "./SettingsPage.tsx"
export type { SettingsPageProps } from "./SettingsPage.tsx"
export { SettingsProvider, type SettingsProviderProps } from "./SettingsContext.tsx"
export { useSettings } from "./useSettings.ts"
export { useSettingsLocalState, type UseSettingsLocalStateOptions } from "./useSettingsLocalState.ts"
export { GeneralPage } from "./pages/GeneralPage.tsx"
export { ModelPage } from "./pages/ModelPage.tsx"
export { ApprovalPage } from "./pages/ApprovalPage.tsx"
export { ExtensionsPage } from "./pages/ExtensionsPage.tsx"
export { AppearancePage } from "./pages/AppearancePage.tsx"
export { DevicesPage } from "./pages/DevicesPage.tsx"
export { NotificationsPage } from "./pages/NotificationsPage.tsx"
export { ShortcutsPage } from "./pages/ShortcutsPage.tsx"
export { PrivacyPage } from "./pages/PrivacyPage.tsx"
export { UsagePage } from "./pages/UsagePage.tsx"
export { AboutPage } from "./pages/AboutPage.tsx"
