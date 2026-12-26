import { useState } from "react"
import { getLanguage, t } from "@/i18n/index"
import { has, type CurrentProject, type TeamClient } from "./api"
import { Dialog } from "./controls"
import type { UsageDay, UsageScope } from "./generated/models"
import { useTeamData, type Channel } from "./useTeam"

const total = (row: UsageDay) => row.input + row.output + row.cacheRead + row.cacheWrite

function summarize(items: UsageDay[]): UsageDay {
  const summary: UsageDay = {
    day: 0, replies: 0, reported: 0, priced: 0, estimatedUsdMicros: null,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
  }
  for (const item of items) {
    for (const field of ["replies", "reported", "priced", "input", "output", "cacheRead", "cacheWrite"] as const) {
      summary[field] += item[field]
    }
    if (item.estimatedUsdMicros !== null) summary.estimatedUsdMicros = (summary.estimatedUsdMicros ?? 0) + item.estimatedUsdMicros
  }
  return summary
}

type Props = { client: TeamClient; project: CurrentProject; channel: Channel; close: () => void }

// Read on demand. A stream of task and transcript updates must not trigger
// repeated report reads or change the period while a member is reading it.
export function Usage({ client, project, channel, close }: Props) {
  const canReadMine = has(project.bits, "prompt")
  const canReadAll = client.account.role === "admin"
  const [scope, choose] = useState<UsageScope>(canReadMine ? "mine" : "project")
  const [days, period] = useState<"7" | "30">("7")
  const [revision, refresh] = useState(0)
  const { data, error } = useTeamData(client,
    channel.connected ? client.resource("usage", { projectId: project.id }, { scope, days }) : undefined,
    revision + channel.connection)
  const valid = data?.projectRevision === project.revision
  const problem = error || (data && !valid ? t("The server changed. Review the latest details and try again.") : undefined)
  const report = valid && !problem ? data : undefined
  const lang = getLanguage()
  const number = new Intl.NumberFormat(lang).format
  const date = new Intl.DateTimeFormat(lang, { month: "short", day: "numeric", timeZone: "UTC" }).format
  const currency = new Intl.NumberFormat(lang, {
    style: "currency", currency: "USD", currencyDisplay: "code", minimumFractionDigits: 2, maximumFractionDigits: 6,
  }).format
  const stats = report && summarize(report.items)
  const amount = (row: UsageDay) => row.estimatedUsdMicros !== null ? currency(row.estimatedUsdMicros / 1_000_000) : t("Unavailable")
  const tokens = (row: UsageDay) => row.reported ? number(total(row)) : t("Unavailable")
  return (
    <Dialog title={t("Usage")} close={close} className="pt-usage-dialog">
      <div className="pt-stack pt-usage">
        <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>
        {canReadMine && canReadAll ? (
          <nav className="pt-tabs">
            <button type="button" aria-pressed={scope === "mine"} onClick={() => choose("mine")}>{t("My usage")}</button>
            <button type="button" aria-pressed={scope === "project"} onClick={() => choose("project")}>{t("Project usage")}</button>
          </nav>
        ) : <h3>{canReadMine ? t("My usage") : t("Project usage")}</h3>}
        <div className="pt-row pt-usage-tools">
          <button className="pt-action" type="button" aria-pressed={days === "7"} onClick={() => period("7")}>{t("7 days")}</button>
          <button className="pt-action" type="button" aria-pressed={days === "30"} onClick={() => period("30")}>{t("30 days")}</button>
          <button className="pt-link" type="button" onClick={() => refresh(n => n + 1)}>{t("Refresh")}</button>
        </div>
        {problem ? <p className="pt-error" role="alert">{problem}</p> : !report || !stats ? <small>{t("Loading…")}</small> : (
          <>
            <small>{date(report.from)} – {date(report.asOf)} · UTC</small>
            {!stats.replies ? <p>{t("No completed replies in this period.")}</p> : (
              <>
                <dl className="pt-usage-totals">
                  <div><dt>{t("Completed replies")}</dt><dd>{number(stats.replies)}</dd></div>
                  <div><dt>{t("Reported tokens")}</dt><dd>{tokens(stats)}</dd></div>
                  <div><dt>{t("Estimated cost")}</dt><dd>{amount(stats)}</dd></div>
                </dl>
                <div className="pt-stack compact">
                  <small>{t("Token reports")} · {number(stats.reported)} / {number(stats.replies)}</small>
                  <small>{t("Priced replies")} · {number(stats.priced)} / {number(stats.replies)}</small>
                </div>
                {!!stats.reported && (
                  <dl className="pt-usage-parts">
                    <div><dt>{t("Input")}</dt><dd>{number(stats.input)}</dd></div>
                    <div><dt>{t("Output")}</dt><dd>{number(stats.output)}</dd></div>
                    <div><dt>{t("Cache read")}</dt><dd>{number(stats.cacheRead)}</dd></div>
                    <div><dt>{t("Cache write")}</dt><dd>{number(stats.cacheWrite)}</dd></div>
                  </dl>
                )}
                <small>{t("Estimates cover only replies with a reported price. Check your provider for actual charges.")}</small>
                <details>
                  <summary>{t("Daily totals")}</summary>
                  {report.items.map(row => (
                    <div className="pt-usage-day" key={row.day}>
                      <strong>{date(row.day)}</strong>
                      <small>{t("Completed replies")} · {number(row.replies)}</small>
                      <small>{t("Reported tokens")} · {tokens(row)} ({number(row.reported)} / {number(row.replies)})</small>
                      <small>{t("Estimated cost")} · {amount(row)} ({number(row.priced)} / {number(row.replies)})</small>
                    </div>
                  ))}
                </details>
              </>
            )}
            <small>{t("Days start at 00:00 UTC. Deleting a session keeps its usage totals.")}{" "}
              {scope === "mine" ? t("Personal totals restart after a key or permission change.")
                : t("Project totals restart after replacing the worker.")}</small>
          </>
        )}
      </div>
    </Dialog>
  )
}
