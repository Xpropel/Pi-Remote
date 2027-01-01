import { useSyncExternalStore } from "react"
import { t } from "@/i18n/index"
import { Dialog } from "./controls"
import type { DraftPhase, TeamDrafts } from "./drafts"

function label(phase: DraftPhase) {
  switch (phase) {
    case "draft": return t("Draft")
    case "sending": return t("Sending")
    case "unconfirmed": return t("Unconfirmed")
    case "failed": return t("Not sent")
  }
}

export function DraftTag({ phase, count, id }: { phase: DraftPhase; count?: number; id?: string }) {
  return <small id={id} className="pt-draft-state" data-phase={phase}>
    {label(phase)}{count !== undefined && <> · {count}</>}
  </small>
}

export function ProjectDrafts({ drafts, project, revision }: { drafts: TeamDrafts; project: string; revision: number }) {
  const counts = useSyncExternalStore(drafts.subscribeStatus, () => drafts.project(project, revision))
  return (
    <>
      {counts.unconfirmed > 0 && <DraftTag phase="unconfirmed" count={counts.unconfirmed} />}
      {counts.sending > 0 && <DraftTag phase="sending" count={counts.sending} />}
      {counts.draft > 0 && <DraftTag phase="draft" count={counts.draft} />}
    </>
  )
}

export function SignOutWarning({ drafts, leave, close }: { drafts: TeamDrafts; leave: () => void; close: () => void }) {
  const { draft, sending, unconfirmed } = useSyncExternalStore(drafts.subscribeStatus, drafts.counts)
  return (
    <Dialog title={t("Sign out")} className="pt-exit" close={close}>
      <div className="pt-stack">
        {draft > 0 && (
          <div className="pt-stack compact">
            <div className="pt-row">
              <strong>{t("Unsent drafts")}</strong><span className="pt-count">{draft}</span>
            </div>
            <small>{t("Signing out clears unsent drafts on this device.")}</small>
          </div>
        )}
        {/* If the last receipt arrives while open, keep the server-side
            warning and the user's choice. Never count that job as unsent. */}
        {(sending > 0 || unconfirmed > 0 || !draft) && (
          <div className="pt-stack compact">
            {sending > 0 && <div className="pt-row">
              <strong>{t("Sending")}</strong><span className="pt-count">{sending}</span>
            </div>}
            {unconfirmed > 0 && <div className="pt-row">
              <strong>{t("Unconfirmed requests")}</strong><span className="pt-count">{unconfirmed}</span>
            </div>}
            <small>{t("Signing out removes local retry details. Requests the server has received can still run.")}</small>
          </div>
        )}
        <div className="pt-row">
          <button type="button" className="pt-action" onClick={close}>{t("Cancel")}</button>
          <button type="button" className="pt-action destructive" onClick={leave}>{t("Sign out")}</button>
        </div>
      </div>
    </Dialog>
  )
}
