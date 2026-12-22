import { getLanguage, t, tpl } from "./index.ts"

const formatter = new Intl.RelativeTimeFormat(getLanguage(), { numeric: "always" })

/** Keep badges, session names and accessible labels on the same clock. */
export function elapsedText(ms: number, showSeconds = false): string {
  if (!Number.isFinite(ms)) return ""
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return showSeconds ? formatter.format(-seconds, "second") : t("Just now")
  if (seconds < 3600) return formatter.format(-Math.floor(seconds / 60), "minute")
  if (seconds < 86400) return formatter.format(-Math.floor(seconds / 3600), "hour")
  return formatter.format(-Math.floor(seconds / 86400), "day")
}

export function sessionTime(ts: number | null | undefined, now = Date.now()): string {
  const at = Number(ts)
  if (!at || !Number.isFinite(at)) return ""
  const diff = now - at
  if (diff < 7 * 86400000) return elapsedText(diff)
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? tpl`${date.getMonth() + 1}/${date.getDate()}` : ""
}
