import type { PiScreenProps } from "@/pi/dev/registry"
import { PiLoginCard } from "@/components/pi/shell"
import { MOCK_RELAY_HOST } from "@/pi/dev/fixtures/gallery/shared"
import { PiPhonePage, PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <PiPhonePage contentClassName="px-4 pt-24">
          <PiLoginCard variant="phone" relayHost={MOCK_RELAY_HOST} />
        </PiPhonePage>
      ) : (
        <div className="absolute inset-0 flex items-center justify-center pb-20">
          <PiLoginCard variant="desktop" relayHost={MOCK_RELAY_HOST} />
        </div>
      )}
    </PiRoot>
  )
}
