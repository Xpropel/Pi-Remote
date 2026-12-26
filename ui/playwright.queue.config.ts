import { defineConfig } from "@playwright/test"
import browser from "./playwright.i18n.config.ts"

export default defineConfig({
  ...browser,
  testMatch: ["outbox.spec.ts", "reconnect.spec.ts", "android-chat.spec.ts", "file-citations.spec.ts", "session-pages.spec.ts"],
  outputDir: "./node_modules/.tmp/queue-results",
  workers: 1,
})
