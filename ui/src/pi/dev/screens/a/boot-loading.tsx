import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, AEmptyTopBar, APhoneList } from "@/pi/dev/frames/AFrames"
import { MOCK_RELAY_HOST, piLinkSummary } from "@/pi/dev/fixtures/gallery/shared"
import { PiCenteredState, PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "boot-loading",
  area: "a",
  title: "Initial loading",
  states: [
    "Snapshot pending after opening a session (centered \"Loading session from MacBook Pro…\" + Spinner, composer editable)",
    "Broken deep link (J08: PiCenteredState \"Session unavailable · Session not found or device offline\" + \"Back to sessions\", 5s rule unchanged)",
    "UI crash (error boundary: white card \"Something went wrong\" + muted reason line + black \"Reload\")",
  ],
  notes:
    "A06. This view = initial connect (LinkView first), devices / rooms empty: sidebar shows only brand row, two entry rows, and static skeleton rows (no shimmer), main area shows centered Spinner; no empty-session card before snapshot confirms (fixes U-12). Inferred: skeleton row styling.",
}

const LINK = piLinkSummary({ kind: "first" }, [])

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <APhoneList groups={[]} attention={[]} devices={[]} loading link={LINK} />
      ) : (
        <ADesktop groups={[]} attention={[]} devices={[]} loading link={LINK} topBar={<AEmptyTopBar />}>
          <div className="flex h-full items-center justify-center pb-16">
            <PiCenteredState
              spinner
              title={<span className="font-normal text-(--cw-pi-text-secondary)">Connecting to {MOCK_RELAY_HOST}…</span>}
            />
          </div>
        </ADesktop>
      )}
    </PiRoot>
  )
}
