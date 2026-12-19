import type { PiSessionTone, PiSidebarGroup } from "../sidebar/types.ts"
import { t } from "../../i18n/index.ts"

const TONE_RANK: Record<PiSessionTone, number> = { idle: 0, running: 1, waiting: 2, error: 3 }

export const MOBILE_GROUP_TONE_LABEL: Record<Exclude<PiSessionTone, "idle">, string> = {
  running: t("Sessions running"),
  waiting: t("Sessions waiting for you"),
  error: t("Sessions have errors"),
}

/** Collapsed groups display their highest-priority status tone (error > waiting > running, matching desktop sidebar); none when all idle. Status dot only, not a count. */
export function mobileGroupToneOf(group: PiSidebarGroup): PiSessionTone {
  let tone: PiSessionTone = "idle"
  for (const session of group.sessions) if (TONE_RANK[session.status.tone] > TONE_RANK[tone]) tone = session.status.tone
  return tone
}
