import { useState } from "react"
import { t } from "@/i18n"
import type { Relay } from "@/relay/useRelay"
import { ADMIN_TOKEN_COPY } from "@/relay/devices"
import { AdminTokenForm } from "../ProfileAccess"
import { VIEWERS_ADMIN_ONLY_TEXT } from "./identityLogic"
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
