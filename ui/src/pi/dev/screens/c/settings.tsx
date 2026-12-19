import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { CDesktop } from "@/pi/dev/frames/CFrames"
import { PiSettingsPage } from "@/components/pi/composer/PiSettingsPage"
import { PiPhonePage, PiRoot, PiTopBar } from "@/components/pi/shared"
import { C_NOW, C_PREFS } from "@/pi/dev/fixtures/gallery/c"
import { MOCK_DEVICES, MOCK_RELAY_HOST } from "@/pi/dev/fixtures/gallery/shared"

export const piScreen: PiScreenMeta = {
  id: "settings",
  area: "c",
  title: "Settings",
  states: [
    "Devices section (H02: device card, command copy, expiring window warning, 'Pair new device')",
    "Connection & help section (B07 / B08: relay URL copy, protocol v4, capabilities, reconnect now, 3-step setup, shortcuts table)",
    "About section (version, two-step sign out A02: first click turns into 'Click again to sign out')",
    "Preference sync unsupported (footnote changes to 'This relay does not support sync')",
  ],
  notes:
    "H01–H05 H08 H09 B07 B08 A02 I03 K13. Sidebar unchanged (account gear pressed), main area replaced by settings: middle category nav reuses ch5/MarketplaceNav (200px wide), right white card groups (560px wide). Drops skins, 11 palettes, and fonts (pending confirmation 1), keeping 3-way theme, 3 font sizes, and 3 tool display densities (segmented controls inferred). External notifications show explanation only (K13). Phone: pushed page where category nav becomes inline groups with 52px rows. Mock version number.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
