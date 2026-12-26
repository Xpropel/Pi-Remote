import { useId, useState } from "react"
import { ATokenInput } from "@/components/pi/shell/parts"
import { t } from "@/i18n"
import { viewerLabel } from "@/relay/data/contract.generated"

/** Registration needs administrator approval. Never save an ad-hoc token
 * to this browser, and allow immediate correction of a rejected saved one. */
export function useRegistrationToken(saved: string, phone = false) {
  const [draft, setDraft] = useState("")
  const [name, setName] = useState("")
  const [admin, setAdmin] = useState(false)
  const hint = useId()
  const [rejected, setRejected] = useState(false)
  const required = rejected || !saved.trim()
  const valid = viewerLabel.is(name.trim())
  const token = required ? draft.trim() : ""
  return {
    token, rejected, options: { name, admin },
    missing: !valid || (required && !token),
    clear: () => { setDraft(""); setRejected(false); setName(""); setAdmin(false) },
    enrollment: (
      <div className="settings-viewer-editor" data-viewer-enrollment="">
        <label>{t("Display name (optional)")}
          <input type="text" dir="auto" maxLength={64} autoComplete="off" aria-invalid={!valid} value={name} onChange={event => setName(event.target.value)} />
        </label>
        {!valid && <span role="alert">{t("Use a single line without control characters for the display name.")}</span>}
        <label className="settings-viewer-role">
          <input type="checkbox" checked={admin} aria-describedby={hint} onChange={event => setAdmin(event.target.checked)} />
          {t("Administrator")}
        </label>
        <span id={hint}>{t("Administrators can manage viewers, pair computers and approve restricted actions on this personal relay.")}</span>
      </div>
    ),
    reject: () => { setDraft(""); setRejected(true) },
    field: required ? (
      <div className="flex min-w-0 flex-col gap-2 py-2" data-pi-registration="">
        <span className="text-sm font-medium">{t("Admin token")}</span>
        <ATokenInput
          label={t("Admin token")}
          placeholder={t("Enter admin token")}
          scale={phone ? "lg" : "md"}
          value={draft}
          onValueChange={setDraft}
          autoComplete="off"
          invalid={rejected && !draft}
        />
        {rejected && !draft && <p className="m-0 text-sm text-(--cw-pi-error)" role="alert">{t("Check the admin token for this server and try again.")}</p>}
        <p className="m-0 text-sm text-(--cw-pi-text-secondary)">{t("Use adminToken from relay/config.json on your computer. It is used only for this registration.")}</p>
      </div>
    ) : null,
  }
}
