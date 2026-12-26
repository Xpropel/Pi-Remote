import { Fragment, useId, useLayoutEffect, useRef, useState } from "react"
import { t, tpl } from "@/i18n"
import { ChevronLeft, ChevronRight, KeyRound, MonitorSmartphone, RefreshCw } from "lucide-react"
import { useSettings } from "../SettingsContext"
import { identityActions } from "./identityApi"
import type { Relay } from "@/relay/useRelay"
import { ADMIN_TOKEN_COPY, errorCode } from "@/relay/devices"
import { AdminTokenForm } from "../ProfileAccess"
import {
  formatFingerprintText, isSelfViewerRow, viewerStatusTextOf, VIEWERS_UNSUPPORTED_TEXT, VIEWERS_ADMIN_ONLY_TEXT,
  VIEWER_REVOKE_ACK_NOTICE, type AuthorizedViewerRow, type IdentityStateView,
} from "./identityLogic"
import { viewerLabel } from "@/relay/data/contract.generated"
import { useViewerRegistry, type RosterState } from "./useViewerRegistry"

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

function ViewerRegistryAccess({ relay, phone, phase, refresh }: {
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

function ViewerRegistryPages({ phone, roster, previousCursor, refresh, busy, footer = false }: {
  phone: boolean
  roster: RosterState
  previousCursor?: string
  refresh: (cursor?: string) => Promise<void>
  busy: boolean
  footer?: boolean
}) {
  if (roster.phase !== "ready") return null
  const blocked = busy || roster.refreshing
  const paged = !!roster.offset || !!roster.nextCursor
  if (footer && (!paged || roster.rows.length < 7)) return null
  const show = (button: HTMLButtonElement, cursor?: string) => {
    const top = button.closest("[data-pi-settings]")?.querySelector<HTMLElement>("[data-viewer-pages]")
    void refresh(cursor).then(() => {
      if (!footer || !top?.isConnected) return
      top.focus({ preventScroll: true })
      top.scrollIntoView({ block: "center" })
    })
  }
  return (
    <div data-viewer-pages={footer ? undefined : ""} data-viewer-footer={footer ? "" : undefined}
      className={phone ? "settings-viewer-pages is-phone" : "settings-viewer-pages"}
      tabIndex={-1} aria-busy={roster.refreshing}>
      {paged && <>
        <button type="button" disabled={blocked || !roster.offset} onClick={event => show(event.currentTarget, previousCursor)}
          aria-label={t("Previous page")} title={t("Previous page")}>
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
        <span role={footer ? undefined : "status"}>{roster.offset + 1}–{roster.offset + roster.rows.length} / {roster.total}</span>
        <button type="button" disabled={blocked || !roster.nextCursor} onClick={event => show(event.currentTarget, roster.nextCursor ?? undefined)}
          aria-label={t("Next page")} title={t("Next page")}>
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      </>}
      {!footer && <button type="button" disabled={blocked} onClick={() => void refresh()} className="settings-viewer-reload"
        aria-label={t("Refresh")} title={t("Refresh")}>
        <RefreshCw size={15} aria-hidden="true" />
        {!phone && t("Refresh")}
      </button>}
    </div>
  )
}

/** Render beside the reviewed entry so the confirmation remains visible
 * even on a phone with a full page of viewers. Start on the safe action. */
function ViewerRevocation({ phone, row, busy, cancel, confirm }: {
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
      <p id={title}>{t("Revoke viewer “")}<bdi>{row.displayName}</bdi>{t("”? It will no longer be able to log in to this account.")}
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

type ViewerChange = { name: string; admin: boolean }

function ViewerEdit({ row, phone, self, busy, cancel, submit }: {
  row: AuthorizedViewerRow
  phone: boolean
  self: boolean
  busy: string | null
  cancel: () => void
  submit: (change: ViewerChange) => Promise<void>
}) {
  const [draft, setDraft] = useState(row.name)
  const [admin, setAdmin] = useState(row.admin)
  const input = useRef<HTMLInputElement>(null)
  const title = useId()
  const hint = useId()
  const name = draft.trim()
  const changedRole = row.admin !== admin
  const valid = viewerLabel.is(name)
  const ready = valid && !busy && (name !== row.name || changedRole)
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.form?.scrollIntoView({ block: "nearest" })
  }, [])
  return (
    <form className="settings-viewer-editor" data-settings-local-escape="" aria-labelledby={title}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (!busy) cancel()
      }}
      onSubmit={event => {
        event.preventDefault()
        if (ready) void submit({ name, admin })
      }}>
      <strong id={title}><bdi>{row.displayName}</bdi> · <bdi dir="ltr">{formatFingerprintText(row.keyFp)}</bdi></strong>
      <label>{t("Display name")}
        <input ref={input} type="text" dir="auto" autoComplete="off" maxLength={64} value={draft} aria-invalid={!valid} disabled={!!busy}
          placeholder={row.viewerId} onChange={event => setDraft(event.target.value)} />
      </label>
      {!valid && <span role="alert">{t("Use a single line without control characters for the display name.")}</span>}
      {!self && <>
        <label className="settings-viewer-role">
          <input type="checkbox" checked={admin} aria-describedby={hint} disabled={!!busy} onChange={event => setAdmin(event.target.checked)} />
          {t("Administrator")}
        </label>
        <span id={hint}>{t("Administrators can manage viewers, pair computers and approve restricted actions on this personal relay.")}</span>
      </>}
      <div className={phone ? "sm-device-actions" : "settings-identity-actions"}>
        <button type="button" disabled={!!busy} className={phone ? "sm-device-action" : "settings-device-action"} onClick={cancel}>
          {t("Cancel")}
        </button>
        <button type="submit" className={phone ? "sm-device-action" : "settings-device-action is-primary"} disabled={!ready}>
          {busy === "edit" ? t("Saving…") : changedRole
            ? admin ? t("Grant administrator access") : t("Remove administrator access")
            : t("Apply changes")}
        </button>
      </div>
    </form>
  )
}

/** The phone and desktop use the same reviewed registration, access
 * boundaries and submission path. Only the row layout is different. */
export function ViewerRegistry({ phone, view, now, busy, setBusy }: {
  phone: boolean
  view: IdentityStateView
  now: number
  busy: string | null
  setBusy: (value: string | null) => void
}) {
  const { p, act } = useSettings()
  const { roster, refreshRoster, previousCursor, target, setSelected, isCurrent } = useViewerRegistry(p.relay)
  const bridge = identityActions(p.relay)
  const cancel = () => {
    setSelected(null)
    target?.button.focus()
  }
  const submit = async (change?: ViewerChange) => {
    if (!target || busy || !isCurrent() || (target.kind === "edit") !== !!change) return
    const { viewerId, registration, displayName } = target.row
    setBusy(target.kind)
    try {
      if (change) await bridge.updateViewer(viewerId, registration, change.name, change.admin)
      else await bridge.revokeViewer(viewerId, registration)
      if (!isCurrent()) return
      setSelected(null)
      await refreshRoster()
      if (!isCurrent()) return
      act.notify(change ? t("Saved") : tpl`Sign-in access revoked for viewer “${displayName}”`)
    } catch (error) {
      if (!isCurrent()) return
      const code = errorCode(error)
      const stale = code === "access_changed" || code === "not_found"
      if (stale || !change || code === "result_unknown" || code === "admin_required") {
        setSelected(null)
        await refreshRoster()
      }
      if (!isCurrent()) return
      const reason = error instanceof Error ? error.message : t("Request failed")
      act.notify(stale ? t("This registration changed. Review the current viewer before trying again.")
        : change ? reason : tpl`Revocation failed: ${reason}`, "bad")
    } finally {
      setBusy(null)
    }
  }
  const note = (message: string, error = false) => phone
    ? <div className={error ? "sm-identity-error" : "sm-identity-line"}>{message}</div>
    : <div className="settings-row"><span className={error ? "settings-identity-error" : "settings-device-empty"}>{message}</span></div>
  return (
    <>
      {roster.phase === "loading" && note(t("Reading viewer registry…"))}
      {roster.phase === "unsupported" && note(VIEWERS_UNSUPPORTED_TEXT)}
      <ViewerRegistryAccess key={p.relay.viewerGrant.owner} relay={p.relay} phone={phone} phase={roster.phase} refresh={refreshRoster} />
      <ViewerRegistryPages phone={phone} roster={roster} previousCursor={previousCursor} refresh={refreshRoster} busy={busy !== null} />
      {roster.phase === "error" && note(t("Failed to read viewer registry:") + " " + roster.text, true)}
      {roster.phase === "ready" && !roster.rows.length && note(t("No viewer identities have been registered yet"))}
      {roster.phase === "ready" && roster.rows.map(row => {
        const self = isSelfViewerRow(row, view)
        const Icon = row.admin ? KeyRound : MonitorSmartphone
        const expanded = target?.row === row ? target.kind : null
        const action = (kind: "edit" | "revoke", label: string) => (
          <button type="button" disabled={!!busy || roster.refreshing || !row.registration}
            className={phone ? "sm-device-action" + (kind === "revoke" ? " sm-device-action--danger" : "")
              : "settings-device-action" + (kind === "revoke" ? " is-danger" : "")}
            aria-expanded={expanded === kind}
            onClick={event => setSelected(expanded === kind ? null : { row, kind, button: event.currentTarget })}>
            {label}
          </button>
        )
        const actions = !row.revoked && (
          <span className={phone ? "sm-device-actions" : "settings-device-actions"}>
            {action("edit", t("Edit"))}
            {!self && action("revoke", t("Revoke"))}
          </span>
        )
        const badge = self && <span className={phone ? "sm-tag" : "settings-device-default"}>{t("Current browser")}</span>
        const status = <>
          <span>{viewerStatusTextOf(row, now)}</span>
          <bdi dir="ltr" className={phone ? "sm-identity-fp" : "settings-identity-fp"}>{formatFingerprintText(row.keyFp)}</bdi>
        </>
        return (
          <Fragment key={row.viewerId}>
            {phone ? (
              <div className="sm-identity-block" data-sm-viewer={row.viewerId}>
                <div className="sm-device-head">
                  <Icon size={19} strokeWidth={1.7} aria-hidden="true" />
                  <bdi className="sm-device-name">{row.displayName}</bdi>
                  {badge}
                </div>
                <div className="sm-identity-meta">{status}</div>
                {actions}
              </div>
            ) : (
              <div className="settings-device-row" data-settings-viewer={row.viewerId}>
                <span className="settings-device-icon" aria-hidden="true"><Icon size={19} strokeWidth={1.7} /></span>
                <span className="settings-device-meta">
                  <span className="settings-device-name"><bdi>{row.displayName}</bdi>{badge}</span>
                  <span className="settings-device-status">{status}</span>
                </span>
                {actions}
              </div>
            )}
            {expanded === "revoke" && <ViewerRevocation phone={phone} row={row} busy={busy} cancel={cancel} confirm={() => void submit()} />}
            {expanded === "edit" && <ViewerEdit row={row} phone={phone} self={self} busy={busy} cancel={cancel} submit={submit} />}
          </Fragment>
        )
      })}
      <ViewerRegistryPages phone={phone} roster={roster} previousCursor={previousCursor} refresh={refreshRoster}
        busy={busy !== null} footer />
    </>
  )
}
