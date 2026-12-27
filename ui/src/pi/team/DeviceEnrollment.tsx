import { useRef, useState } from "react"
import { Copy } from "lucide-react"
import { t } from "@/i18n/index"
import { nativeCopyText } from "@/platform/android"
import { has, hostSetupCommand, type Device, type TeamClient } from "./api"
import { Dialog, KeyField } from "./controls"
import type { Result } from "./generated/contract"
import { timedStatus, useTicketExpiry } from "./ticketExpiry"
import { useTeamData, type Channel } from "./useTeam"

type Ticket = Result<"registerProject">
type Status = Result<"device">

function matches({ project, enrollmentVersion }: Status, ticket: Ticket) {
  return enrollmentVersion === ticket.version && project.revision === ticket.projectRevision &&
    project.name === ticket.name && project.device === ticket.device
}

// Only a fresh administrator read may reveal the issued code. A delayed
// creation response may already refer to an enrolled or replaced device.
export function DeviceEnrollment({ client, channel, ticket, forget, close, open }: {
  client: TeamClient; channel: Channel; ticket: Ticket
  forget: () => void; close: () => void; open: (project: Device) => void
}) {
  const [ended, end] = useState(false)
  const [instructions, show] = useState(false)
  const [copied, setCopied] = useState<boolean>()
  const text = useRef<HTMLElement>(null)
  const { expired, check } = useTicketExpiry(forget)
  const status = useTeamData(client, channel.connected && !ended ? timedStatus(client.resource("device", { projectId: ticket.id })) : undefined,
    channel.directory, {
      connection: channel.connection, restart: channel.directory,
      // An unenrolled device has no worker. Only refresh online state
      // after enrollment, when the one-time code is already gone.
      refresh: ticket.code ? 0 : channel.workers,
      onMissing: () => { forget(); end(true) },
      onData: value => {
        if (!matches(value, ticket) || (!value.project.enrolled && value.project.expires !== ticket.expires)) {
          forget()
          end(true)
        } else if (value.project.enrolled) forget()
        else check(value, value.project.expires)
      },
    })
  const current = channel.connected && !status.error && status.generation === channel.directory ? status.data : undefined
  const ready = current && matches(current, ticket) && current.project.enrolled ? current.project : undefined
  const pending = !expired && current && !ready && matches(current, ticket) && current.project.expires === ticket.expires && !!ticket.code
  const error = status.error || (channel.disconnected && t("Connection lost. Reconnecting to your team…"))
  const allowed = current && ready && has(current.bits, "view") ? ready : undefined
  const command = pending ? hostSetupCommand(client.origin, ticket.id, ticket.version) : ""
  const setup = !!command && instructions
  const [before, after] = t("No one gets access by default. Add --grant-owner only to give this administrator all seven permissions.")
    .split("--grant-owner")
  const copy = async () => {
    try {
      const native = await nativeCopyText(command)
      if (native === null) await navigator.clipboard.writeText(command)
      if (native === false) throw new Error()
      setCopied(true)
    } catch {
      setCopied(false)
      if (text.current) document.getSelection()?.selectAllChildren(text.current)
    }
  }
  return (
    <Dialog title={setup ? t("Device setup command") : t("Device enrollment")} className="pt-choice-dialog pt-enrollment" close={close}>
      <div className="pt-stack compact pt-scroll" key={setup ? "command" : "status"}>
        <strong><bdi>{ticket.device}</bdi> · <bdi>{ticket.name}</bdi></strong>
        <small>{client.origin}</small>
        <small>{t("Requested by")} · <bdi>{client.account.name}</bdi></small>
        {ended || (expired && !ready) ? <p role="status">{t("This enrollment code is no longer valid. Check the project before issuing another one.")}</p>
          : error ? (
            <div className="pt-stack compact">
              <p role="alert">{error}</p>
              <button type="button" className="pt-link" onClick={channel.retry}>{t("Retry")}</button>
            </div>
          ) : ready ? (
            <>
              <strong role="status">{t("Device enrolled")} · {ready.online ? t("Online") : t("Offline")}</strong>
              {!allowed && <p>{t("Ask another administrator to grant you access to this project.")}</p>}
            </>
          ) : pending ? (
            <>
              {setup ? (
                <>
                  <p>{t("Run this in the Pi Remote folder with a POSIX shell or PowerShell.")}</p>
                  <code className="pt-enroll-command" ref={text}>{command}</code>
                  {["127.0.0.1", "localhost", "[::1]"].includes(new URL(client.origin).hostname) &&
                    <small>{t("On a different computer, use the team’s reachable HTTPS address.")}</small>}
                  {copied !== undefined && <small role="status">{copied ? t("Copied") : t("Select the text and copy it manually.")}</small>}
                </>
              ) : (
                <>
                  <KeyField label={t("Enrollment code")} value={ticket.code} readOnly />
                  <small>{t("Single use")} · {t("Expires")} {new Date(ticket.expires).toLocaleString()}</small>
                  <p>{t("Paste the code at the hidden terminal prompt. Check the requester and project before confirming.")}</p>
                </>
              )}
              <p>{before}<code className="pt-enroll-flag">--grant-owner</code>{after}</p>
            </>
          ) : <small role="status">{t("Loading…")}</small>}
        <small>{t("Project ID")} <code>{ticket.id}</code></small>
      </div>
      {setup ? (
        <div className="pt-row" key="tools">
          <button type="button" className="pt-action" onClick={() => show(false)}>{t("Back")}</button>
          <button type="button" className="pt-action primary" onClick={() => void copy()}>
            <Copy size={16} />{t("Copy command")}
          </button>
        </div>
      ) : (
        <div className="pt-row" key="actions">
          {command && (
            <button type="button" className="pt-action pt-setup-command" onClick={() => {
              setCopied(undefined); show(true)
            }}>{t("Device setup command")}</button>
          )}
          <button type="button" className={allowed ? "pt-action" : "pt-action primary"} onClick={close}>{t("Done")}</button>
          {allowed && <button type="button" className="pt-action primary" onClick={() => open(allowed)}>{t("Open project")}</button>}
        </div>
      )}
    </Dialog>
  )
}
