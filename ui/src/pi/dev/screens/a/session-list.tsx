import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, APhoneList } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "session-list",
  area: "a",
  title: "Session list (home)",
  themes: ["light", "dark"],
  states: [
    "rail mode (B02: 48px wide, keeping only New, Search, and a column of leading markers)",
    "Filtered (top chip \"MacBook Pro only ×\", group header shows directory name only)",
    "Over 200 items (muted footer \"Showing most recent 200 sessions\")",
    "Empty after filter",
    "Expand more N (v1.2 M-08: click \"… 7 more\" to expand all 12 rows inline; last row becomes \"Show less\" at 44px height; tracked per group in usePiUiState and cleared when grouping changes; same on phone. piSessionGroups({ expanded: [\"d-mbp:/Users/dev/code/pi-remote\"] }))",
    "Flat / ungrouped (v1.2 D-07: choose \"Flat (recent activity)\" in Display options: Needs-attention stays on top; remaining sessions sorted by updatedAt desc without headers, fold rows, or folder rows, still capped at 200; two-line rows (46 desktop, 64 phone) with \"Device/folder\" on line 2, offline rows dim marker only and show \"ThinkPad/game-tools · offline\"; device filter still applies. PiSidebar grouping=\"flat\" + piSessionGroups({ grouping: \"flat\" }))",
  ],
  notes:
    "C07 C08 C09 C01 B01 B02 J01 J02 J03 K12. All devices merged into one list grouped by Device/folder, up to 5 rows + more per group; Needs-attention on top (waiting / error / device offline / unread done). Desktop selects r-s1 and hovers r-s2 (trailing time turns into …). Main area = b's PiTranscript (CONVO_SHORT) + c's PiComposerDock. Inferred: blue question ring, red dot, 36px group header, no selected row on phone list.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <APhoneList />
      ) : (
        <ADesktop selectedId="r-s1" hoverId="r-s2" dock={<ADock variant="desktop" />}>
          <ATranscript variant="desktop" />
        </ADesktop>
      )}
    </PiRoot>
  )
}
