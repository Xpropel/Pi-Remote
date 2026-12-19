/** c/settings: settings page (preferences section), left sidebar unchanged; preferences live in localStorage, relay only supplies devices, capabilities, and diagnostics. */
import { BASE, MBP } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"
const M = 60_000
/**
 * get_host_diag response (matches extension cmdGetHostDiag shape: piVersion / nodeVersion / platform / arch / extensionVersion / attach / tap / recentErrors / logTail).
 * Device row opens host diagnostics (design B07, P5 round 2): MacBook Pro returns this payload; Mac Studio's extension is too old (unknown_command -> "Unsupported"); ThinkPad is offline so no command is sent.
 * Intentionally leaves a token=… in logTail so the dialog masks it via redactSecrets. Not part of the 80 screenshot comparisons (static settings screenshot keeps dialog closed).
 */
const HOST_DIAG = {
  piVersion: "1.3.0",
  nodeVersion: "v22.18.0",
  platform: "darwin",
  arch: "arm64",
  extensionVersion: "4.0.0",
  attach: { active: true, expiresAt: MBP.windowExpiresAt, deviceId: MBP.id },
  tap: { state: "ok", captures: 12, missed: 0, open: 0 },
  recentErrors: [{ at: MOCK_NOW - 40 * M, code: "timeout", message: "get_git_branch did not return within 5 seconds" }],
  logTail: ["[attach] connection window opened, expires in 5h 12m", "[relay] connected to wss://relay.local", "[relay] token=fixture-local-token verified", "[pi] session r-s1 loaded"].join("\n"),
}
const coded = (code: string, message: string) => Object.assign(new Error(message), { code })
const fixture: PiLiveFixture = {
  id: "settings",
  now: MOCK_NOW,
  note: "Preferences (theme / density / default send mode / notification sound) live in pi_remote_pi_prefs, not relay; migratePiPrefs provides defaults on empty storage. Replica's 3-step font size has no field in model/prefs.ts yet (local pref, not a relay gap; see report). Device row opens host diagnostics via runDeviceCommand (device-level read-only command).",
  relay: {
    ...BASE,
    runDeviceCommand: async (deviceId: string, command: string) => {
      if (command !== "get_host_diag") throw coded("unknown_command", `Unknown command ${command}`)
      if (deviceId === "d-studio") throw coded("unknown_command", "unknown command: get_host_diag")
      if (deviceId !== MBP.id) throw coded("device_offline", "Device disconnected")
      return HOST_DIAG
    },
  },
}
export default fixture
