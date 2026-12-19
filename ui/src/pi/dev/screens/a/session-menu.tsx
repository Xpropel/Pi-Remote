import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { AAnchored, PiSessionMenu, type PiSessionMenuSession } from "@/components/pi/shell"
import { ADesktop, APhoneList } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiRoot, PiSheet, piBaseName } from "@/components/pi/shared"
import { mockDevice, mockSession } from "@/pi/dev/fixtures/gallery/shared"

export const piScreen: PiScreenMeta = {
  id: "session-menu",
  area: "a",
  title: "Session menu",
  states: [
    "Unloaded session (first item \"Enable session\"; \"Fork from message…\" becomes \"Fork session (unloaded)…\")",
    "Disabled items while busy (muted text, hover tooltip explains: pi is busy, wait for turn to finish)",
    "Delete armed (\"Click again to delete\")",
    "Rename dialog (G11: PiDialog input + black \"Save\", non-empty after trim)",
    "Rename input focused with keyboard open (phone PiDialog = PiSheet keyboardOpen, anchored to visual viewport per §4.3 sheetLayout in pi/model/phoneDock.ts: height ≤ 508 − 47 − 24 = 437, \"Save / Cancel\" pinned above keyboard, 8px bottom padding, inner scroll; desktop unaffected)",
    "Delete confirmation (G13: PiDialog destructive confirm; disabled for active session)",
  ],
  notes:
    "C12 B04 G11 G13 J07. Opened for r-s4 \"Tidy up pairing steps in README\": desktop right-click (row stays highlighted, menu opens at cursor, 240px wide); phone long-press -> dimmed list + PiSheet (2-line header, 48px rows, red Delete last, no \"Open in new tab\"). Top bar … opens the same items + \"Copy working directory\" (B04, not captured). Inferred: menu item icons.",
}

const ROOM = "r-s4"

function menuSession(): PiSessionMenuSession {
  const s = mockSession(ROOM)
  return {
    title: s?.title ?? ROOM,
    messageCount: s?.messageCount ?? 0,
    sessionId: s?.sessionId ?? ROOM,
    openable: s?.openable ?? false,
    current: false,
    busy: s?.busy ?? false,
  }
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const session = menuSession()
  const s = mockSession(ROOM)
  const device = mockDevice(s?.deviceId)
  if (phone) {
    return (
      <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
        <APhoneList
          contextId={ROOM}
          sheet={
            <PiSheet static title={session.title} subtitle={`${device?.name ?? ""}/${piBaseName(s?.cwd ?? "")} · ${session.messageCount} messages`}>
              <PiSessionMenu static variant="phone" session={session} />
            </PiSheet>
          }
        />
      </PiRoot>
    )
  }
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      <ADesktop
        selectedId="r-s1"
        contextId={ROOM}
        dock={<ADock variant="desktop" />}
        overlay={
          <AAnchored
            selector={`[data-pi-row="${ROOM}"][data-context-target]`}
            place={(r) => ({ left: r.left + 128, top: r.top + 17 })}
          >
            <PiSessionMenu static variant="desktop" session={session} />
          </AAnchored>
        }
      >
        <ATranscript variant="desktop" />
      </ADesktop>
    </PiRoot>
  )
}
