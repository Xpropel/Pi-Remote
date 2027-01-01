#!/usr/bin/env node
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { root, batches, testPlan } from "./test-plan.mjs"

function run(cwd, args, env) {
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true })
  if (result.error) throw result.error
  if (result.signal) throw new Error("Test process stopped by " + result.signal)
  return result.status ?? 1
}

function main() {
  const plan = testPlan()
  const args = process.argv.slice(2)
  const supplied = args.includes("--built-web")
  const flags = args.filter(arg => arg !== "--built-web")
  // Scope every child fixture to one disposable tree, even when the web
  // bundle is prebuilt. Keep the prefix short for Unix socket paths.
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "pr-")))
  const env = { ...process.env, PI_GALLERY: "0", TMPDIR: scratch, TEMP: scratch, TMP: scratch }
  const ui = join(root, "ui")
  try {
    // The production bundle is part of the UI contract. On a fresh
    // checkout build it away from the installed personal web app.
    if (supplied) {
      env.PI_REMOTE_TEST_WEB = join(root, "web")
      if (!existsSync(join(env.PI_REMOTE_TEST_WEB, "index.html"))) {
        throw new Error("Run npm --prefix ui run build before using --built-web")
      }
    } else {
      const vite = join(ui, "node_modules/vite/bin/vite.js")
      if (!existsSync(vite)) throw new Error("Install the UI dependencies first with npm --prefix ui ci")
      const fresh = join(scratch, "web")
      env.PI_REMOTE_TEST_WEB = fresh
      const status = run(ui, [vite, "build", "--outDir", fresh, "--logLevel", "warn"], env)
      if (status) return status
    }
    // Measure store responsiveness before unrelated compilers, browsers
    // or database workers can compete with the heartbeat probe.
    const testFlags = flags.some(arg => arg.startsWith("--test-timeout")) ? flags : ["--test-timeout=120000", ...flags]
    for (const files of [...plan.isolated.map(file => [file]), ...batches(plan.parallel)]) {
      const status = run(root, ["--test", ...testFlags, ...files], env)
      if (status) return status
    }
    return 0
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

try { process.exitCode = main() }
catch (error) {
  console.error("Test setup failed. " + error.message)
  process.exitCode = 1
}
