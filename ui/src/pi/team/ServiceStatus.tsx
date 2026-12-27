import { memo, useState } from "react"
import { CircleAlert, CircleCheck, Clock3, RefreshCw } from "lucide-react"
import { getLanguage, t } from "@/i18n/index"
import type { TeamClient } from "./api"
import { Dialog } from "./controls"
import type { Result } from "./generated/contract"
import { useTeamData } from "./useTeam"

type Status = Result<"serviceStatus">

// The activity feed can change on every turn. Opening the dialog or
// explicitly refreshing it is the only reason to request a snapshot.
export function ServiceStatus({ client, close }: { client: TeamClient; close: () => void }) {
  const [revision, refresh] = useState(0)
  const { data, error, generation } = useTeamData(client, client.resource("serviceStatus", {}), revision)
  const pending = generation !== revision
  const report = error ? undefined : data
  return (
    <Dialog title={t("Service status")} close={close} className="pt-usage-dialog">
      <div className="pt-stack pt-status">
        <div className="pt-row">
          <small role="status">
            {pending ? t("Refreshing…") : report && new Intl.DateTimeFormat(getLanguage(), {
              dateStyle: "medium", timeStyle: "medium",
            }).format(report.asOf)}
          </small>
          <button type="button" className="pt-link" disabled={pending} onClick={() => refresh(value => value + 1)}>
            <RefreshCw size={15} />{error ? t("Retry") : t("Refresh")}
          </button>
        </div>
        {error && <p role="alert" className="pt-error">{error}</p>}
        {report && <Snapshot report={report} />}
      </div>
    </Dialog>
  )
}

function timeUnit(ms: number): [number, "second" | "minute" | "hour" | "day"] {
  if (ms < 60_000) return [ms / 1000, "second"]
  if (ms < 3_600_000) return [ms / 60_000, "minute"]
  if (ms < 86_400_000) return [ms / 3_600_000, "hour"]
  return [ms / 86_400_000, "day"]
}

function duration(ms: number) {
  const [value, unit] = timeUnit(ms)
  return new Intl.NumberFormat(getLanguage(), { style: "unit", unit, maximumFractionDigits: 1 }).format(value)
}

function ago(ms: number) {
  if (ms < 1000) return t("Just now")
  const [value, unit] = timeUnit(ms)
  return new Intl.RelativeTimeFormat(getLanguage(), { style: "short" }).format(-Math.floor(value), unit)
}

function Check({ title, check }: { title: string; check: Status["expiry"] }) {
  const Icon = check.state === "ready" ? CircleCheck : check.state === "delayed" ? CircleAlert : Clock3
  return (
    <section className="pt-status-check" data-state={check.state}>
      <Icon size={19} />
      <div>
        <strong>{title}</strong>
        {check.state === "starting" && <small>{t("Waiting for the first check")}</small>}
        {check.state === "delayed" && (
          <small className="pt-error">
            {t("Delay")} · {duration(check.delayMs)}<br />
            {t("Failed checks")} · {check.failures.toLocaleString(getLanguage())}
          </small>
        )}
        {check.state !== "starting" && check.lastSuccessAgoMs !== null &&
          <small>{t("Last successful check")} · {ago(check.lastSuccessAgoMs)}</small>}
        {check.state === "ready" && check.recoveredAgoMs !== null &&
          <small>{t("Last recovery")} · {ago(check.recoveredAgoMs)}</small>}
      </div>
    </section>
  )
}

const Snapshot = memo(function Snapshot({ report }: { report: Status }) {
  const number = new Intl.NumberFormat(getLanguage()).format
  return (
    <>
      {(report.expiry.state === "delayed" || report.recovery.state === "delayed") && (
        <p role="alert">{t("The service is retrying. Check disk space and database write access.")}</p>
      )}
      <dl>
        <div><dt>{t("Online workers")}</dt><dd>{number(report.workers)}</dd></div>
        <div><dt>{t("Running tasks")}</dt><dd>{number(report.running)}</dd></div>
        <div><dt>{t("Connected pages")}</dt><dd>{number(report.viewers)}</dd></div>
        <div><dt>{t("Pending recoveries")}</dt><dd>{number(report.pendingInterruptions)}</dd></div>
        <div><dt>{t("Service uptime")}</dt><dd>{duration(report.uptimeMs)}</dd></div>
        <div><dt>{t("Viewer resets")}</dt><dd>{number(report.viewerResets)}</dd></div>
      </dl>
      {report.lastResetAgoMs !== null && <small>{t("Last reset")} · {ago(report.lastResetAgoMs)}</small>}
      <Check title={t("Task and invitation expiry")} check={report.expiry} />
      <Check title={t("Worker disconnect recovery")} check={report.recovery} />
    </>
  )
})
