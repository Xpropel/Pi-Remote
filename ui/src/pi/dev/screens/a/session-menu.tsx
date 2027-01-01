import type { PiScreenProps } from "@/pi/dev/registry"
import { AAnchored, PiSessionMenu, type PiSessionMenuSession } from "@/components/pi/shell"
import { ADesktop, APhoneList } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiRoot, PiSheet, piBaseName } from "@/components/pi/shared"
import { mockDevice, mockSession } from "@/pi/dev/fixtures/gallery/shared"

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

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const session = menuSession()
  const s = mockSession(ROOM)
  const device = mockDevice(s?.deviceId)
  if (phone) {
    return (
      <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
