import type { PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, AEmptyTopBar, APhoneList } from "@/pi/dev/frames/AFrames"
import { MOCK_RELAY_HOST, piLinkSummary } from "@/pi/dev/fixtures/gallery/shared"
import { PiCenteredState, PiRoot } from "@/components/pi/shared"

const LINK = piLinkSummary({ kind: "first" }, [])

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
