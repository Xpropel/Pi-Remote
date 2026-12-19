import { SendIcon } from "./icons"
import { t } from "../../../i18n/index.ts"

/** P11-SIDE-04 new session row (32px, radius 8, padding 0 10, gap 9); reveals shortcut on hover / focus. */
export function NewSessionPill({ label = t("New session"), shortcut, onClick }: { label?: string; shortcut?: string; onClick?: () => void }) {
  return (
    <button type="button" className="sb-newpill" data-p11-surface="P11-SIDE-04" onClick={onClick}>
      <SendIcon />
      <span className="sb-newpill-label">{label}</span>
      {shortcut ? <kbd className="sb-kbd sb-newpill-kbd" aria-hidden>{shortcut}</kbd> : null}
    </button>
  )
}
