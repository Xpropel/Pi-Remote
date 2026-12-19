import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import {
  A_BODY_SEARCH,
  A_SEARCH_QUERY,
  aTitleMatches,
} from "@/pi/dev/fixtures/gallery/a"
import {
  ADesktop,
  APhoneList,
} from "@/pi/dev/frames/AFrames"
import {
  ADock,
  ATranscript,
} from "@/pi/dev/frames/AConversation"
import {
  ASearchField,
  ATextButton,
  PiSearchResults,
  type PiSearchSection,
} from "@/components/pi/shell"
import { MOCK_NOW, mockDevice, mockSession, piSessionRow } from "@/pi/dev/fixtures/gallery/shared"
import { PiRoot, PiTopBar } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "session-search",
  area: "a",
  title: "Session search",
  states: [
    "No results (\"No matching sessions\" + \"Clear search\")",
    "Body search running (Spinner + \"Searching on MacBook Pro…\")",
    "Body search error (device offline / no running session / timeout / unsupported extension + Retry)",
    "Truncated (\"Scanned 50/120 session files; results may be incomplete\")",
    "Query under 2 chars (title filter only; hides \"Search inside messages\")",
  ],
  notes:
    "C10 C11. Query \"keyboard\": 2 title matches (local filter on title / first message) + 2 content matches after clicking \"Search inside messages\" (search_session_bodies on MacBook Pro across 13 session files). Matched terms are bolded with no background highlight. Inferred: white bordered search input (design specifies borderless MenuSearch with bottom divider, which lacked contrast on the gray sidebar) and 2-line body match rows (title + snippet) with trailing \"N matches\".",
}

function sections(): PiSearchSection[] {
  const titles = aTitleMatches(A_SEARCH_QUERY).map((x) => ({ ...piSessionRow(x, MOCK_NOW), highlight: A_SEARCH_QUERY }))
  const device = mockDevice(mockSession(A_BODY_SEARCH.results[0]?.id ?? "")?.deviceId)
  const bodies = A_BODY_SEARCH.results.map((hit) => {
    const s = mockSession(hit.id)
    const base = s ? piSessionRow(s, MOCK_NOW) : { id: hit.id, title: hit.title, marker: "idle" as const }
    return {
      ...base,
      subtitle: hit.snippets[0]?.text ?? "",
      highlight: A_SEARCH_QUERY,
      trailingText: `${hit.matchCount} ${hit.matchCount === 1 ? "match" : "matches"}`,
    }
  })
  return [
    { key: "title", label: `Title matches ${titles.length}`, rows: titles },
    { key: "body", label: `Content matches ${bodies.length}${device ? ` · ${device.name}` : ""}`, rows: bodies },
  ]
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const results = sections()
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <APhoneList
          footer={null}
          topBar={
            <PiTopBar
              variant="phone-list"
              search={
                <>
                  <ASearchField variant="phone" value={A_SEARCH_QUERY} />
                  <ATextButton touch className="text-[16px] text-(--cw-text)">
                    Cancel
                  </ATextButton>
                </>
              }
            />
          }
          sidebarBody={<PiSearchResults variant="phone" sections={results} />}
        />
      ) : (
        <ADesktop
          selectedId="r-s1"
          navSelected="search"
          sidebarBody={
            <>
              <ASearchField variant="desktop" value={A_SEARCH_QUERY} className="mt-1.5 mr-0.5 ml-0.5" />
              <PiSearchResults variant="desktop" sections={results} selectedId="r-s1" />
            </>
          }
          dock={<ADock variant="desktop" />}
        >
          <ATranscript variant="desktop" />
        </ADesktop>
      )}
    </PiRoot>
  )
}
