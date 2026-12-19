/**
 * Mobile Settings unified entry (standalone system).
 *
 * Host (mobile shell / settings container) mounts only <MobileSettingsPage p={p} />, e.g.:
 *   if (ui.view === "settings") return <MobileSettingsPage p={p} />;
 * Pass `theme` to pin light/dark; pass `page` / `onPageChange` for deep linking.
 * Back from index defaults to p.act.openSession(), returning to the previous session (without creating a new one).
 *
 * Scoped to adding mobile/** only without altering PhoneApp or desktop SettingsPage;
 * host wiring happens in the mobile settings route.
 */
import "./mobile.css"

export { MobileSettingsPage, MobileSettingsPage as default } from "./MobileSettingsPage.tsx"
export { rememberMobileSettingsPage } from "./MobileSettingsPage.tsx"
export type { MobileSettingsPageProps } from "./MobileSettingsPage.tsx"
export * from "./types.ts"
export * from "./model.ts"
export { MobileIndexPage } from "./pages/IndexPage.tsx"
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
export { InteractionPage } from "./pages/InteractionPage.tsx"
