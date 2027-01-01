import { t } from "@/i18n/index"

/** Keep unrelated views usable when a lazy page could not be fetched. */
export function LoadFailure({ onLeave }: { onLeave?: () => void }) {
  return (
    <div className="pi-mode-issue" role="alert">
      <p>{t("This view couldn’t load. Check your connection and reload.")}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {onLeave && <button type="button" onClick={onLeave}>{t("Back")}</button>}
        <button type="button" onClick={() => location.reload()}>{t("Reload")}</button>
      </div>
    </div>
  )
}
