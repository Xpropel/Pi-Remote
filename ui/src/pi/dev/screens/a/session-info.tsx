import type { PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, APhoneChat } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiSessionInfoCard } from "@/components/pi/shell"
import {
  aHead,
  MOCK_BRANCH,
  MOCK_DEVICES,
  MOCK_MODEL,
  MOCK_THINKING_LEVEL,
  MOCK_USAGE,
  mockSession,
} from "@/pi/dev/fixtures/gallery/shared"
import {
  PiButton,
  PiRoot,
  PiSheet,
  PiTopBar,
} from "@/components/pi/shared"

const ROOM = "r-s1"

function card(variant: "desktop" | "phone") {
  const s = mockSession(ROOM)
  const device = MOCK_DEVICES.find((d) => d.id === s?.deviceId) ?? MOCK_DEVICES[0]
  return (
    <PiSessionInfoCard
      variant={variant}
      title={s?.title ?? ROOM}
      device={device}
      branch={MOCK_BRANCH}
      cwd={s?.cwd ?? ""}
      model={`${MOCK_MODEL.name} · ${MOCK_THINKING_LEVEL}`}
      usage={MOCK_USAGE}
      sessionId={s?.sessionId ?? ROOM}
    />
  )
}

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const head = aHead(ROOM)
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <APhoneChat
          roomId={ROOM}
          dock={<ADock variant="phone" />}
          sheet={
            <PiSheet
              static
              title="Session info"
              footer={
                <>
                  <PiButton kind="outline" variant="phone" className="flex-1">
                    Rename
                  </PiButton>
                  <PiButton variant="phone" className="flex-1">
                    Usage details
                  </PiButton>
                </>
              }
            >
              {card("phone")}
            </PiSheet>
          }
        >
          <ATranscript variant="phone" />
        </APhoneChat>
      ) : (
        <ADesktop
          selectedId={ROOM}
          topBar={<PiTopBar static variant="desktop" title={head.title} platform={head.platform} hoverCard={card("desktop")} hoverCardOpen />}
          dock={<ADock variant="desktop" />}
        >
          <ATranscript variant="desktop" />
        </ADesktop>
      )}
    </PiRoot>
  )
}
