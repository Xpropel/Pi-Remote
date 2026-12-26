import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "./tests",
  testMatch: ["team.spec.ts", "team-reading.spec.ts"],
  workers: 1,
  timeout: 45_000,
  reporter: "list",
  outputDir: "./node_modules/.tmp/team-results",
  use: {
    locale: "en-US",
    serviceWorkers: "block",
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
    },
  },
})
