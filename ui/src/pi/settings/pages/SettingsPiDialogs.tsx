import { SystemOpsConfirm } from "./SystemOpsConfirm.tsx"
import type { UseSettingsPiRestartResult } from "./useSettingsPiRestart.ts"
import type { UseSettingsPiUpdateResult } from "./useSettingsPiUpdate.ts"

// A confirmation owns its pending state and errors for one opening only.
export function SettingsPiRestartDialog({
  viewport,
  restart,
}: {
  viewport: "desktop" | "phone"
  restart: Pick<UseSettingsPiRestartResult, "confirmOpen" | "setConfirmOpen" | "target" | "confirmRestart">
}) {
  if (!restart.confirmOpen) return null
  return (
    <SystemOpsConfirm
      viewport={viewport}
      key={restart.target.deviceId}
      open
      onOpenChange={restart.setConfirmOpen}
      kind="harness_restart"
      deviceName={restart.target.deviceName}
      busy={restart.target.busy}
      update={null}
      onConfirm={restart.confirmRestart}
    />
  )
}

export function SettingsPiUpdateDialog({
  viewport,
  piUpdate,
}: {
  viewport: "desktop" | "phone"
  piUpdate: Pick<UseSettingsPiUpdateResult, "confirmOpen" | "setConfirmOpen" | "target" | "update" | "confirmUpdate">
}) {
  if (!piUpdate.confirmOpen) return null
  return (
    <SystemOpsConfirm
      viewport={viewport}
      key={piUpdate.target.deviceId}
      open
      onOpenChange={piUpdate.setConfirmOpen}
      kind="update_pi"
      deviceName={piUpdate.target.deviceName}
      busy={piUpdate.target.busy}
      update={piUpdate.update}
      onConfirm={piUpdate.confirmUpdate}
    />
  )
}
