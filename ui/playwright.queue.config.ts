import { defineConfig } from "@playwright/test"
import browser from "./playwright.i18n.config.ts"

export default defineConfig({
  ...browser,
  testMatch: ["startup.spec.ts", "qr-login.spec.ts", "native-login.spec.ts", "outbox.spec.ts", "reconnect.spec.ts", "android-chat.spec.ts", "file-citations.spec.ts", "session-pages.spec.ts", "session-tree.spec.ts", "profiles.spec.ts", "usage.spec.ts", "privacy.spec.ts", "live-privacy.spec.ts", "inbox.spec.ts", "controllers.spec.ts", "device-registration.spec.ts", "web-deployment.spec.ts", "lifecycle.spec.ts", "layout.spec.ts", "presence.spec.ts", "vendor.spec.ts", "input.spec.ts", "schedule-recovery.spec.ts", "session-files.spec.ts", "computer-models.spec.ts", "computer-mcp.spec.ts", "session-access.spec.ts", "viewer-keys.spec.ts", "shell-input.spec.ts"],
  outputDir: "./node_modules/.tmp/queue-results",
  workers: 1,
})
