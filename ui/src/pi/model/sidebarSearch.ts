import { searchSessions } from "../../shell/searchModel.ts"
import type { PiSidebarGroup, PiSidebarSearchResult, PiSidebarSession } from "../sidebar/types.ts"

/**
 * Sessions in search results (used by mobile search page; shared with desktop sidebar search data.search.results). Pure functions, node --test direct load.
 * - Matching follows shell/searchModel searchSessions: title / cwd / first message (host supplies first message per row since it is not on group rows);
 * - Order follows groups top-to-bottom (pinned first, original order within group, matching desktop search popover), deduplicated.
 */
export function sidebarSearchSessionsOf(
  groups: readonly PiSidebarGroup[],
  query: string,
  firstMessageOf: (session: PiSidebarSession) => string | undefined = () => undefined,
): PiSidebarSearchResult[] {
  if (!query.trim()) return []
  const seen = new Set<string>()
  const rows: { title: string; cwd: string; firstMessage?: string; result: PiSidebarSearchResult }[] = []
  for (const group of groups) {
    for (const session of group.sessions) {
      if (seen.has(session.key)) continue
      seen.add(session.key)
      rows.push({
        title: session.title,
        cwd: session.cwd,
        firstMessage: firstMessageOf(session),
        result: { kind: "session", id: session.key, label: session.title, detail: group.kind === "pinned" ? session.cwd : group.label },
      })
    }
  }
  return searchSessions(rows, query).map((row) => row.result)
}
