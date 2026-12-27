import { t } from "@/i18n/index"

/** Keep unrelated views usable when a lazy page could not be fetched. */
export function LoadFailure() {
  return (
    <div className="pi-mode-issue" role="alert">
      <p>{t("This view couldn’t load. Check your connection and reload.")}</p>
      <button type="button" onClick={() => location.reload()}>{t("Reload")}</button>
    </div>
  )
}
