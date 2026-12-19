import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, AEmptyTopBar, APhoneList } from "@/pi/dev/frames/AFrames"
import { PiNoDevices } from "@/components/pi/shell"
import { MOCK_LINK, piLinkSummary } from "@/pi/dev/fixtures/gallery/shared"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "no-devices",
  area: "a",
  title: "No devices yet",
  states: [
    "Devices exist but all offline (dimmed groups in list, main area shows '2 devices disconnected')",
    "Relay does not support device tokens (hides 'Pair new device', shows setup instructions only)",
  ],
  notes:
    "Empty state, C01. room_list.devices = [], rooms empty: sidebar shows only entry rows plus muted 'No devices yet'; main area centers PiMark -> heading -> two-step instructions -> ch4/SuggestionPills (primary 'Pair new device' + outline 'View setup guide'). Phone centers the same block inside the list with stacked full-width pills. Inferred copy and layout (no equivalent empty state in Cursor).",
}

const LINK = piLinkSummary(MOCK_LINK, [])

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
