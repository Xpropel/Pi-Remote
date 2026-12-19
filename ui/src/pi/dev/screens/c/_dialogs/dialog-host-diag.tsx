import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiHostDiagDialog } from "@/components/pi/composer"
import { MOCK_NOW } from "@/pi/dev/fixtures/types"
import { hostDiagViewOf } from "@/pi/model/hostDiag"
import { DialogStage } from "./_frame"
const M = 60_000
export const piScreen: PiScreenMeta = {
  id: "dialog-host-diag",
  area: "c",
  title: "Host diagnostics (B07, dev screen)",
  themes: ["light", "dark"],
  states: ["Loading", "Device offline (command skipped)", "Unsupported (legacy extension unknown_command / no displayable fields)", "Load failed · Retry", "Refresh failed (keeps previous result)"],
  notes:
    "Added in P5 round 2 (review P5-R1-1), layout inferred (design B07: Settings > Devices > device > Diagnostics, PiDialog 560px). Follows legacy HostDiagView: versions / Attach / recent errors / log tail, missing fields show 'Not provided'. Mock get_host_diag response (matches #/live/settings). Excluded from 80 screenshot diffs.",
}
/** Matches fixtures/live/settings.ts response shape (expires in 5h 12m for MacBook Pro; displayed in local timezone) */
const DIAG = {
  piVersion: "1.3.0",
  nodeVersion: "v22.18.0",
  platform: "darwin",
  arch: "arm64",
  extensionVersion: "4.0.0",
  attach: { active: true, expiresAt: MOCK_NOW + 312 * M, deviceId: "d-mbp" },
  tap: { state: "ok", captures: 12, missed: 0, open: 0 },
  recentErrors: [{ at: MOCK_NOW - 40 * M, code: "timeout", message: "get_git_branch did not return within 5 seconds" }],
  logTail: ["[attach] Connection window open, expires in 5h 12m", "[relay] Connected to wss://relay.local", "[relay] token=fixture-local-token verified", "[pi] Session r-s1 loaded"].join("\n"),
}
export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiHostDiagDialog static viewport={viewport} subtitle="MacBook Pro" view={hostDiagViewOf({ unavailable: null, phase: "ready", data: DIAG })} />
    </DialogStage>
  )
}
