import { rowMarkerA11y } from "../model/rowMarker.ts"
import type { PiSessionTone, PiSidebarGroup, PiSidebarSession } from "../sidebar/types.ts"
import { t } from "../../i18n/index.ts"

const TONE_RANK: Record<PiSessionTone, number> = { idle: 0, running: 1, waiting: 2, error: 3 }

export const MOBILE_GROUP_TONE_LABEL: Record<Exclude<PiSessionTone, "idle">, string> = {
  running: t("Sessions running"),
  waiting: t("Sessions waiting for you"),
  error: t("Sessions have errors"),
}

/** A named button owns its status. Its decorative dot can disappear
 * from the accessibility tree when the row supplies an explicit name. */
export function mobileSessionMarkerOf({ status, unread }: PiSidebarSession) {
  const marker = status.tone === "idle" && unread ? "unread" : status.tone
  const description = rowMarkerA11y(marker)
  return { marker, label: description.hidden ? undefined : description.label }
}

/** Collapsed groups display their highest-priority status tone (error > waiting > running, matching desktop sidebar); none when all idle. Status dot only, not a count. */
export function mobileGroupToneOf(group: PiSidebarGroup): PiSessionTone {
  let tone: PiSessionTone = "idle"
  for (const session of group.sessions) if (TONE_RANK[session.status.tone] > TONE_RANK[tone]) tone = session.status.tone
  return tone
}
