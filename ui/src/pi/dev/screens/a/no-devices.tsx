import type { PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, AEmptyTopBar, APhoneList } from "@/pi/dev/frames/AFrames"
import { PiNoDevices } from "@/components/pi/shell"
import { MOCK_LINK, piLinkSummary } from "@/pi/dev/fixtures/gallery/shared"
import { PiRoot } from "@/components/pi/shared"

const LINK = piLinkSummary(MOCK_LINK, [])

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <APhoneList groups={[]} attention={[]} devices={[]} link={LINK} contentClassName="flex min-h-full items-center px-6 pb-10">
          <PiNoDevices variant="phone" className="w-full px-0" />
        </APhoneList>
      ) : (
        <ADesktop groups={[]} attention={[]} devices={[]} link={LINK} listNote="No devices yet" topBar={<AEmptyTopBar />}>
          <div className="flex h-full items-center justify-center pb-16">
            <PiNoDevices variant="desktop" />
          </div>
        </ADesktop>
      )}
    </PiRoot>
  )
}
