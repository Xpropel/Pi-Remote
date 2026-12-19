import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, APhoneChat, aHead } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiSessionInfoCard } from "@/components/pi/shell"
import {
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

export const piScreen: PiScreenMeta = {
  id: "session-info",
  area: "a",
  title: "Session info (title hover card)",
  states: [
    "No branch (get_git_branch returns none: row omitted)",
    "Unreliable window ('Context 61.8k tokens' only, no ring)",
    ">=70% (darker ring and label)",
    ">=90% (red ring)",
    "'Rename' inside phone sheet",
  ],
  notes:
    "B03 B06 K09 E13. Title hover card for r-s1 (320px wide): title -> device -> branch (get_git_branch) -> working directory -> model · thinking level -> context ring 30.9% · 61.8k / 200k -> $3.84 · cache hit 87% (cacheRead / (input + cacheRead)) -> session id -> usage details. Adds device, cost, and session id rows beyond ch2/SessionHoverCard, so composed locally following its geometry. Phone title tap opens a sheet with the same body plus outline 'Rename' / primary 'Usage details'. Inferred: icons and three ring thresholds.",
}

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

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const head = aHead(ROOM)
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
