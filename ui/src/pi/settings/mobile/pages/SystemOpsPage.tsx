/**
 * Mobile Settings · Devices · System operations (per-device page opened from device list).
 *
 * Shares state and semantics with the desktop expanded panel (useSystemOps / systemOpsLogic), rearranged for
 * mobile atoms: back row -> version block -> result row -> four action rows. Entire page is gated by device.ops
 * capability; shows offline notice when offline, except while an operation is in flight (restarts temporarily
 * disconnect the device and the page stays mounted to report outcome). Confirm dialog uses PiDialog phone sheet.
 */
import { ChevronLeft } from "lucide-react"
import type { Device } from "@/relay/devices"
import { useNow } from "@/pi/hooks/useNow"
import { deviceNameOf } from "../../pages/devicesLogic.ts"
import {
  compactSystemOpLabelOf,
  compactSystemOpsSummaryOf,
  deviceOpsSupportedOf,
  operationResultOf,
  operationRowsOf,
  SYSTEM_OPS_OFFLINE_TEXT,
  SYSTEM_OPS_UNSUPPORTED_TEXT,
  versionCellsOf,
  type RoomBusyLike,
  type SystemOpsFacts,
} from "../../pages/systemOpsLogic.ts"
import { SystemOpsConfirm } from "../../pages/SystemOpsConfirm.tsx"
import { systemOpsKey, useSystemOps, type SystemOpsRelayLike } from "../../pages/useSystemOps.ts"
import { MobileCard, MobileGroup, MobileNote, MobilePageBody } from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

export interface MobileSystemOpsPageProps {
  relay: SystemOpsRelayLike
  device: Device
  rooms: readonly RoomBusyLike[]
  onBack: () => void
}

export function MobileSystemOpsPage(props: MobileSystemOpsPageProps) {
  return <Operations key={systemOpsKey(props.relay, props.device)} {...props} />
}

function Operations({ relay, device, rooms, onBack }: MobileSystemOpsPageProps) {
  const ops = useSystemOps(relay, device, rooms)
  const now = useNow(1000)
  const running = ops.status.state === "running"
  const name = deviceNameOf(device)

  const confirmDialog = ops.confirmKind ? (
    <SystemOpsConfirm
      key={`${device.id}-${ops.confirmKind}`}
      viewport="phone"
      open
      onOpenChange={(open) => {
        if (!open) ops.setConfirmKind(null)
      }}
      kind={ops.confirmKind}
      deviceName={name}
      busy={ops.busy}
      update={ops.update}
      onConfirm={() => ops.startOperation(ops.confirmKind as NonNullable<typeof ops.confirmKind>)}
    />
  ) : null

  let content: React.ReactNode
  if (!device.online && !running) {
    content = <MobileNote>{SYSTEM_OPS_OFFLINE_TEXT}</MobileNote>
  } else if (!deviceOpsSupportedOf(device)) {
    content = <MobileNote>{SYSTEM_OPS_UNSUPPORTED_TEXT}</MobileNote>
  } else if (ops.loadPhase === "loading") {
    content = <MobileNote>{t("Reading device information…")}</MobileNote>
  } else if (ops.loadPhase === "error" || !ops.diag) {
    content = (
      <>
        <p className="sm-ops-note is-error">{ops.loadError || t("Failed to read device information")}</p>
        <div className="sm-ops-actions">
          <button type="button" className="sm-device-action" onClick={ops.reload}>{t("Retry")}</button>
        </div>
      </>
    )
  } else {
    const facts: SystemOpsFacts = {
      device,
      diag: ops.diag,
      update: ops.update,
      updateCheckError: ops.updateCheckError,
      busy: ops.busy,
    }
    const cells = versionCellsOf(ops.diag, ops.update)
    const rows = operationRowsOf(facts, ops.status, now)
    const result = operationResultOf(ops.status, now)
    const summary = compactSystemOpsSummaryOf(rows, result)
    content = (
      <>
        <div className="sm-ops-ver">
          {cells.map((cell) => (
            <div className="sm-ops-ver-cell" key={cell.label}>
              <span className="sm-ops-ver-k">{cell.label}</span>
              <span className="sm-ops-ver-v">
                {cell.value}
                {cell.tag ? <span className="sm-ops-ver-tag">{cell.tag}</span> : null}
              </span>
            </div>
          ))}
        </div>
        <div className="sm-ops-bar">
          {rows.map((row) => (
            <button
              key={row.kind}
              type="button"
              data-settings-op={row.kind}
              className={`sm-device-action${row.buttonPrimary ? " is-primary" : ""}`}
              disabled={!row.buttonEnabled}
              title={[row.warningText, row.description].filter(Boolean).join("") || undefined}
              onClick={() => {
                if (row.buttonAction === "recheck") ops.recheckUpdate()
                else if (row.buttonAction === "run" || row.buttonAction === "retry") ops.setConfirmKind(row.kind)
              }}
            >
              {row.phaseText ? <span className="sm-ops-spinner" aria-hidden="true" /> : null}
              <span>{compactSystemOpLabelOf(row)}</span>
            </button>
          ))}
          <button type="button" className="sm-device-action sm-ops-refresh" disabled={running} onClick={ops.reload}>{t("Refresh")}</button>
        </div>
        {summary.runningRow ? (
          <div className="sm-ops-foot">
            <span className="sm-ops-spinner" aria-hidden="true" />
            <span>
              {summary.runningRow.title} · {summary.runningRow.phaseText} · {summary.runningRow.description}
            </span>
          </div>
        ) : summary.failedRow ? (
          <div className="sm-op-error">
            {summary.failedRow.title}{t(":")}{summary.failedRow.errorText || summary.failedRow.description}
          </div>
        ) : summary.okText || summary.warnText || summary.mutedText ? (
          <div className="sm-ops-foot">
            {summary.okText ? <span className="sm-ops-ok">✓ {summary.okText}</span> : null}
            {summary.warnText ? <span className="sm-op-warn">{summary.warnText}</span> : null}
            {summary.mutedText ? <span>{summary.mutedText}</span> : null}
          </div>
        ) : null}
      </>
    )
  }

  return (
    <MobilePageBody page="devices-ops">
      <button type="button" className="sm-ops-back" onClick={onBack}>
        <ChevronLeft size={16} strokeWidth={2} aria-hidden="true" />{t("Device")}</button>
      <MobileGroup label={tpl`System action · ${name}`} stacked>
        <MobileCard>{content}</MobileCard>
      </MobileGroup>
      {confirmDialog}
    </MobilePageBody>
  )
}
