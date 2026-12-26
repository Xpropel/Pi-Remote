import type { PiScreenProps } from "@/pi/dev/registry"
import { CDesktop } from "@/pi/dev/frames/CFrames"
import { PiSettingsPage } from "@/components/pi/composer/PiSettingsPage"
import { PiPhonePage, PiRoot, PiTopBar } from "@/components/pi/shared"
import { C_NOW, C_PREFS } from "@/pi/dev/fixtures/gallery/c"
import { MOCK_DEVICES, MOCK_RELAY_HOST } from "@/pi/dev/fixtures/gallery/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <PiPhonePage topBar={<PiTopBar variant="phone-page" title="Settings" />} scrollTop={0}>
          <PiSettingsPage static variant="phone" prefs={C_PREFS} devices={MOCK_DEVICES} relayHost={MOCK_RELAY_HOST} now={C_NOW} />
        </PiPhonePage>
      ) : (
        <CDesktop footerPressed="settings">
          <PiSettingsPage static variant="desktop" prefs={C_PREFS} devices={MOCK_DEVICES} relayHost={MOCK_RELAY_HOST} now={C_NOW} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
