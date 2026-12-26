import { describe, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  PI_REMOTE_IDLE_DEFAULT_MINUTES,
  idleKillStatusText,
  idleTimeoutOptionsFor,
  parsePiRemoteSettings,
  piRemoteIdleTimeoutPatch,
  piRemoteLauncherOptionsFor,
  piRemoteLauncherPatch,
} from "../ui/src/pi/settings/pages/piRemoteSettings.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("piRemoteSettings pure helpers", () => {
  test("a device profile and explicit room status are distinct inputs", () => {
    assert.equal(parsePiRemoteSettings({ settings: {} }), null)
    assert.equal(parsePiRemoteSettings(null), null)

    const room = parsePiRemoteSettings({
      settings: {
        piRemote: {
          idleTimeoutMinutes: 45,
          launcher: "tmux",
        },
      },
    }, { piRemote: { idleKillAt: 1766138400000, managed: true } })
    assert.deepEqual(room, {
      idleTimeoutMinutes: 45,
      launcher: "tmux",
      idleKillAt: 1766138400000,
      managed: true,
    })

    const device = parsePiRemoteSettings({
      settings: { piRemote: { idleTimeoutMinutes: 0, launcher: "console" } },

    })
    assert.deepEqual(device, {
      idleTimeoutMinutes: 0,
      launcher: "console",
      idleKillAt: null,
      managed: null,
    })

    const sanitized = parsePiRemoteSettings({
      settings: { piRemote: { idleTimeoutMinutes: 9999, launcher: "bogus", idleKillAt: -1 } },
    })
    assert.equal(sanitized, null)
    const noLiveState = parsePiRemoteSettings({
      settings: { piRemote: { launcher: "console", idleTimeoutMinutes: 0, managed: true, idleKillAt: 17 } },
    })
    assert.equal(noLiveState.managed, null)
    assert.equal(noLiveState.idleKillAt, null)
  })

  test("patch builders validate bounds and enums strictly", () => {
    assert.deepEqual(piRemoteIdleTimeoutPatch(0), { piRemote: { idleTimeoutMinutes: 0 } })
    assert.deepEqual(piRemoteIdleTimeoutPatch(1440), { piRemote: { idleTimeoutMinutes: 1440 } })
    assert.equal(piRemoteIdleTimeoutPatch(-1), null)
    assert.equal(piRemoteIdleTimeoutPatch(1441), null)
    assert.equal(piRemoteIdleTimeoutPatch(15.5), null)
    assert.equal(piRemoteIdleTimeoutPatch(Number.NaN), null)

    assert.deepEqual(piRemoteLauncherPatch("hidden"), { piRemote: { launcher: "hidden" } })
    assert.deepEqual(piRemoteLauncherPatch("terminal"), { piRemote: { launcher: "terminal" } })
    assert.equal(piRemoteLauncherPatch("powershell"), null)
  })

  test("platform launcher options and custom idle timeout preservation", () => {
    assert.deepEqual(piRemoteLauncherOptionsFor("windows").map((o) => o.value), ["hidden", "console"])
    assert.deepEqual(piRemoteLauncherOptionsFor("win32").map((o) => o.value), ["hidden", "console"])
    assert.deepEqual(piRemoteLauncherOptionsFor("macos").map((o) => o.value), ["hidden", "terminal", "tmux"])
    assert.deepEqual(piRemoteLauncherOptionsFor("darwin").map((o) => o.value), ["hidden", "terminal", "tmux"])
    assert.deepEqual(piRemoteLauncherOptionsFor("linux").map((o) => o.value), ["hidden", "tmux"])
    assert.deepEqual(piRemoteLauncherOptionsFor(null).map((o) => o.value), ["hidden", "tmux", "terminal", "console"])
    assert.deepEqual(piRemoteLauncherOptionsFor("linux", "console").map((o) => o.value), ["hidden", "tmux", "console"])

    const opts = idleTimeoutOptionsFor(45)
    assert.ok(opts.some((o) => o.value === "45" && o.label === "45 min"))
    assert.ok(opts.some((o) => o.value === "60" && o.label === "1 hr"))
    assert.ok(opts.some((o) => o.value === "0" && o.label === "Never auto-stop"))
  })

  test("idleKillStatusText formats managed, unmanaged, disabled, scheduled, and fallback states", () => {
    assert.equal(
      idleKillStatusText({ idleTimeoutMinutes: 30, launcher: "hidden", idleKillAt: null, managed: false }, 1000),
      "Interactive terminal session (not auto-stopped)",
    )
    assert.equal(
      idleKillStatusText({ idleTimeoutMinutes: 0, launcher: "hidden", idleKillAt: null, managed: true }, 1000),
      "Idle auto-stop disabled",
    )
    assert.equal(
      idleKillStatusText({ idleTimeoutMinutes: 30, launcher: "hidden", idleKillAt: 1000 + 12 * 60_000 - 10_000, managed: true }, 1000),
      "Auto-stops in about 12 min if idle",
    )
    assert.equal(
      idleKillStatusText({ idleTimeoutMinutes: 30, launcher: "hidden", idleKillAt: null, managed: true }, 1000),
      "Auto-stops after 30 min idle",
    )
    assert.equal(
      idleKillStatusText({ idleTimeoutMinutes: 30, launcher: "hidden", idleKillAt: null, managed: null }, 1000),
      "New background sessions auto-stop after 30 min idle",
    )
  })

  test("desktop and mobile GeneralPage wire PiRemoteRuntimeGroup via the shared profile writer", () => {
    const desktop = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/pages/GeneralPage.tsx"), "utf8")
    const mobile = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/mobile/pages/GeneralPage.tsx"), "utf8")
    const section = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/pages/PiRemoteRuntimeSection.tsx"), "utf8")

    assert.match(desktop, /<DesktopPiRemoteRuntimeGroup[\s\S]*?platform=\{relay\.selectedDevice\?\.platform \?\? null\}/)
    assert.match(mobile, /<MobilePiRemoteRuntimeGroup[\s\S]*?platform=\{relay\.selectedDevice\?\.platform \?\? null\}/)
    assert.match(section, /writer\.save\("piRemote\.launcher"/)
    assert.match(section, /writer\.save\("piRemote\.idleTimeoutMinutes"/)
    assert.match(section, /useSettingsCommand\(relay, "get_state", connected/)
    assert.doesNotMatch(section, /document\.reload\(\)/)
  })
})

test("idle stop defaults off and explicit environment overrides are visible", () => {
  assert.equal(PI_REMOTE_IDLE_DEFAULT_MINUTES,0)
  assert.equal(parsePiRemoteSettings({settings:{piRemote:{launcher:"hidden"}}}),null)
  const row = { launcher:"tmux", idleTimeoutMinutes:35, launcherLocked:true, idleTimeoutLocked:true }
  assert.deepEqual(parsePiRemoteSettings({settings:{piRemote:row}}),{...row,managed:null,idleKillAt:null})
})
