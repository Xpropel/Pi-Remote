import type { PiScreenProps } from "@/pi/dev/registry"
import { PiHostDiagDialog } from "@/components/pi/composer"
import { MOCK_NOW } from "@/pi/dev/fixtures/types"
import { hostDiagViewOf } from "@/pi/model/hostDiag"
import { DialogStage } from "./_frame"
const M = 60_000
/** Matches fixtures/live/settings.ts response shape for an open personal window */
const DIAG = {
  piVersion: "1.3.0",
  nodeVersion: "v22.18.0",
  platform: "darwin",
  arch: "arm64",
  extensionVersion: "4.0.0",
  attach: { active: true, expiresAt: null, deviceId: "d-mbp" },
  tap: { state: "ok", captures: 12, missed: 0, open: 0 },
  recentErrors: [{ at: MOCK_NOW - 40 * M, code: "timeout", message: "get_git_branch did not return within 5 seconds" }],
  logTail: ["[attach] Connection window open", "[relay] Connected to wss://relay.local", "[relay] token=fixture-local-token verified", "[pi] Session r-s1 loaded"].join("\n"),
}
export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiHostDiagDialog static viewport={viewport} subtitle="MacBook Pro" view={hostDiagViewOf({ unavailable: null, phase: "ready", data: DIAG })} />
    </DialogStage>
  )
}
