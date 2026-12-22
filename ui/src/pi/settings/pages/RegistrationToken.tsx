import { useState } from "react"
import { ATokenInput } from "@/components/pi/shell/parts"
import { t } from "@/i18n"

/** Registration needs administrator approval. Never save an ad-hoc token
 * to this browser, and allow immediate correction of a rejected saved one. */
export function useRegistrationToken(saved: string, phone = false) {
  const [draft, setDraft] = useState("")
  const [rejected, setRejected] = useState(false)
  const required = rejected || !saved.trim()
  const token = required ? draft.trim() : ""
  return {
    token, rejected,
    missing: required && !token,
    clear: () => { setDraft(""); setRejected(false) },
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
