import { useId, useLayoutEffect, useRef, useState } from "react"
import { t } from "@/i18n"
import type { Relay } from "@/relay/useRelay"
import { ADMIN_TOKEN_COPY } from "@/relay/devices"
import { AdminTokenForm } from "../ProfileAccess"
import { formatFingerprintText, VIEWERS_ADMIN_ONLY_TEXT, VIEWER_REVOKE_ACK_NOTICE, type AuthorizedViewerRow } from "./identityLogic"
import type { RosterState } from "./useViewerRegistry"

/** Network management is paused after a key rejection. Local backup
 * and recovery remain available with the currently stored identity. */
export function ViewerKeyAlert({ relay, phone }: { relay: Relay; phone: boolean }) {
  const identity = relay.viewerIdentity
  const message = !relay.authed && relay.authError && identity.registered
    ? identity.lastError === "device_revoked" ? t("Access for this viewer was revoked.") : t("The relay rejected this viewer’s identity.")
    : identity.keyMismatch ? t("Content keys differ. Your saved keys are unchanged. Check the fingerprints in Settings.") : ""
  if (!message) return null
  return <p role="alert" className={phone ? "sm-identity-error" : "settings-identity-error"}>{message}</p>
}

export function ViewerRegistryAccess({ relay, phone, phase, refresh }: {
  relay: Relay; phone: boolean; phase: RosterState["phase"]; refresh: () => Promise<void>
}) {
  const [edit, setEdit] = useState(false)
  const { mode } = relay.viewerGrant
  if (phase === "unsupported" || (phase === "loading" && mode !== "token")) return null
  const button = (text: string, run: () => void) => <button type="button" onClick={run}>{text}</button>
  const content = phase === "offline" ? <span>{t("Reconnect to manage viewers.")}</span>
    : phase === "admin-only" && mode === "signature" ? (
      <div className="profile-access-row">
        <span>{VIEWERS_ADMIN_ONLY_TEXT}</span>
        {button(t("Reconnect"), relay.retryViewerIdentityAuth)}
      </div>
    ) : phase === "admin-only" && (edit || mode === "token") ? (
      <>
        {mode === "token" && <span role="alert">{ADMIN_TOKEN_COPY.invalid}</span>}
        <AdminTokenForm phone={phone} relay={relay} prompt={VIEWERS_ADMIN_ONLY_TEXT} />
        {mode === "token" && button(t("Clear"), () => relay.setAdminToken(""))}
      </>
    ) : phase === "admin-only" ? (
      <div className="profile-access-row">
        <span>{VIEWERS_ADMIN_ONLY_TEXT}</span>
        {button(t("Manage viewers"), () => setEdit(true))}
      </div>
    ) : mode === "token" ? (
      <div className="profile-access-row">
        <span>{t("Admin token")} · {t("Available in this tab")}</span>
        {button(t("Clear"), () => relay.setAdminToken(""))}
      </div>
    ) : null
  if (!content && phase !== "error") return null
  return (
    <div data-viewer-access="" className={phone ? "profile-access is-phone" : "profile-access"}>
      {content}
      {phase === "error" && button(t("Retry"), () => void refresh())}
    </div>
  )
}

export function ViewerRegistryPages({ phone, roster, previousCursor, refresh, busy }: {
  phone: boolean
  roster: RosterState
  previousCursor?: string
  refresh: (cursor?: string) => Promise<void>
  busy: boolean
}) {
  if (roster.phase !== "ready") return null
  const blocked = busy || roster.refreshing
  const paged = !!roster.offset || !!roster.nextCursor
  return (
    <div data-viewer-pages="" className={phone ? "profile-access is-phone" : "profile-access"}>
      <div className="profile-access-row" aria-busy={roster.refreshing}>
        {paged && <>
          <button type="button" disabled={blocked || !roster.offset} onClick={() => void refresh(previousCursor)}>{t("Previous page")}</button>
          <span role="status">{roster.offset + 1}–{roster.offset + roster.rows.length} / {roster.total}</span>
          <button type="button" disabled={blocked || !roster.nextCursor} onClick={() => void refresh(roster.nextCursor ?? undefined)}>{t("Next page")}</button>
        </>}
        <button type="button" disabled={blocked} onClick={() => void refresh()}>{t("Refresh")}</button>
      </div>
    </div>
  )
}

/** Render beside the reviewed entry so the confirmation remains visible
 * even on a phone with a full page of viewers. Start on the safe action. */
export function ViewerRevocation({ phone, row, busy, cancel, confirm }: {
  phone: boolean
  row: AuthorizedViewerRow
  busy: string | null
  cancel: () => void
  confirm: () => void
}) {
  const title = useId()
  const warning = useId()
  const panel = useRef<HTMLDivElement>(null)
  const safe = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    safe.current?.focus({ preventScroll: true })
    panel.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [])
  return (
    <div ref={panel} role="group" data-settings-local-escape="" aria-labelledby={title} aria-describedby={warning}
      className={phone ? "sm-identity-panel" : "settings-identity-panel"}
      data-sm-identity-panel={phone ? "revoke" : undefined}
      data-settings-identity-panel={phone ? undefined : "revoke"}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return
        event.stopPropagation()
        event.preventDefault()
        if (!busy) cancel()
      }}>
      <p id={title}>{t("Revoke viewer “")}<bdi>{row.name}</bdi>{t("”? It will no longer be able to log in to this account.")}
        {row.keyFp && <> · <bdi dir="ltr" className={phone ? "sm-identity-fp" : "settings-identity-fp"}>{formatFingerprintText(row.keyFp)}</bdi></>}
      </p>
      <p id={warning} className={phone ? "sm-identity-warning" : "settings-identity-warning"}>{VIEWER_REVOKE_ACK_NOTICE}</p>
      <div className={phone ? "sm-device-actions" : "settings-identity-actions"}>
        <button ref={safe} type="button" className={phone ? "sm-device-action" : "settings-device-action"}
          disabled={busy !== null} onClick={cancel}>{t("Cancel")}</button>
        <button type="button" className={phone ? "sm-device-action sm-device-action--danger" : "settings-device-action is-danger"}
          disabled={busy !== null} onClick={confirm}>
          {busy === "revoke" ? t("Revoking…") : t("Confirm revocation")}
        </button>
      </div>
    </div>
  )
}
