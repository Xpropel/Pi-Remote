import { useState, type ReactNode } from "react"
import { ChevronRight } from "@/components/kit/icons"
import { t, tpl } from "@/i18n"
import { cn } from "@/lib/utils"
import { scheduleDisplayText, type ScheduleEntry } from "@/relay/schedule"

export type FetchScheduleText = (id: string) => Promise<string | null>

/** Rows are keyed by schedule id. Full text stays in the expanded row and is discarded on collapse. */
export function ScheduleBody({ entry, fetchText, className, phone, children, review }: {
  entry: ScheduleEntry
  fetchText?: FetchScheduleText
  phone?: boolean
  children?: ReactNode
  review?: (text: string, close: () => void) => ReactNode
  className?: string
}) {
  const preview = scheduleDisplayText(entry)
  const [body, setBody] = useState<string | null>(null)
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle")
  const expandable = !!fetchText && entry.hasText
  const expanded = expandable && body !== null
  const toggle = async () => {
    if (!fetchText) return
    if (expanded) {
      setBody(null)
      return
    }
    if (status === "loading") return
    setStatus("loading")
    const text = await fetchText(entry.id).catch(() => null)
    setBody(text)
    setStatus(text == null ? "error" : "idle")
  }
  return (
    <div className={cn("min-w-0 flex-1 text-(--cw-text)", className)}>
      <div className="flex min-w-0 items-center gap-3">
        {expandable ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? tpl`Collapse scheduled message: ${preview}` : tpl`View scheduled message: ${preview}`}
            onClick={toggle}
            disabled={status === "loading"}
            className={cn("flex min-w-0 flex-1 items-center gap-1 rounded text-left hover:underline", phone ? "min-h-11" : "min-h-8")}
          >
            <ChevronRight aria-hidden className={cn("size-3.5 shrink-0", expanded && "rotate-90")} />
            <span className="truncate">{status === "loading" ? t("Fetching full text…") : expanded ? t("Collapse") : preview}</span>
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate">{preview}</span>
        )}
        {children}
      </div>
      {status === "error" && <span role="alert" className="text-(--cw-pi-error)">{t("Could not load the message. Select it to retry.")}</span>}
      {expanded && (review && entry.state === "held" && !entry.pendingAction ? review(body, () => setBody(null)) : (
        <div className="max-h-48 overflow-y-auto overscroll-contain rounded-md bg-(--cw-bg) p-2 whitespace-pre-wrap [overflow-wrap:anywhere] select-text" tabIndex={0}>
          {body}
        </div>
      ))}
    </div>
  )
}
