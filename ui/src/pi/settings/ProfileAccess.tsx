import { useState } from "react"
import type { Relay } from "../../relay/useRelay.ts"
import { ATokenInput } from "@/components/pi/shell/parts"
import { t } from "../../i18n/index.ts"
import { ADMIN_TOKEN_COPY, adminTokenReady } from "../../relay/devices.ts"
import { useSettings } from "./SettingsContext.tsx"
import { settingsSessionKey } from "./pages/useSettingsOperationTarget.ts"
import { useSettingsDocument } from "./pages/settingsWriteHooks.ts"
import "./profileAccess.css"

const PROFILE_PAGES = new Set(["general", "model", "approval", "privacy", "extensions"])

/** Remount on account or device change so a typed credential cannot
 * follow a settings form to another computer or sign-in. */
export function ProfileAccess({ page, phone = false }: { page: string; phone?: boolean }) {
  const { p: { relay } } = useSettings()
  const read = PROFILE_PAGES.has(page)
  if ((!read && page !== "devices") || !relay.authed || !relay.selectedDeviceId) return null
  const key = JSON.stringify([settingsSessionKey(relay), relay.selectedDeviceId, relay.requireAdminForCommands])
  return <AccessForm key={key} phone={phone} read={read} />
}

function AccessForm({ phone, read }: { phone: boolean; read: boolean }) {
  const { p: { relay } } = useSettings()
  const document = useSettingsDocument(relay, { deviceId: read ? relay.selectedDeviceId : null })
  const required = relay.requireAdminForCommands && relay.adminAccess === "required"
  const granted = relay.adminAccess === "token"
  const failed = document.phase === "error"
  if (!required && !granted && !failed) return null
  return (
    <div data-profile-access="" className={phone ? "profile-access is-phone" : "profile-access"}>
      {failed && (
        <div className="profile-access-row" role="alert">
          <span>{t("Failed to read settings. Read-only for now")}</span>
          <button type="button" onClick={document.reload}>{t("Retry")}</button>
        </div>
      )}
      {required && (
        <AdminTokenForm phone={phone} relay={relay} prompt={t("Admin access is required to change computer settings.")} />
      )}
      {granted && (
        <div className="profile-access-row">
          <span>{t("Admin token")} · {t("Available in this tab")}</span>
          <button type="button" onClick={() => relay.setAdminToken("")}>{t("Clear")}</button>
        </div>
      )}
    </div>
  )
}


export function AdminTokenForm({ phone, relay, prompt }: { phone: boolean; relay: Relay; prompt: string }) {
  const [draft, setDraft] = useState("")
  return (
    <form onSubmit={event => {
      event.preventDefault()
      if (!adminTokenReady(draft)) return
      relay.setAdminToken(draft.trim())
      setDraft("")
    }}>
      <strong>{prompt}</strong>
      <div className="profile-access-row">
        <ATokenInput
          label={t("Admin token")}
          placeholder={t("Enter admin token")}
          scale={phone ? "lg" : "md"}
          autoComplete="off"
          value={draft}
          onValueChange={setDraft}
          className="min-w-0 flex-1"
        />
        <button type="submit" disabled={!adminTokenReady(draft)}>{t("Use in this tab")}</button>
      </div>
      <small>{ADMIN_TOKEN_COPY.hint}</small>
    </form>
  )
}
