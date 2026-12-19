import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, PALETTE_COMMANDS, PALETTE_SESSIONS } from "@/pi/dev/fixtures/gallery/c"
import { PiCommandPalette } from "@/components/pi/composer/PiCommandPalette"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "command-palette",
  area: "c",
  title: "Command palette",
  states: [
    "With query (adds \"Suggestions\" group: \"New session: \\\"…\\\"\")",
    "No results",
    "Offline (command rows disabled with muted reason)",
    "↑↓ moves selected row",
  ],
  notes:
    "G01 G07 B14. Opened with ⌘K (no longer focuses search). Layout mirrors ch1/ActionsPalette (680px wide, 120px from top, radius 16, --cw-palette-bg, scope pill), composed with Pi's \"Commands / Sessions\" groups; trailing keycaps reuse ch1/KeycapGroup with only browser-triggerable bindings (New session is ⇧⌘O, not ⌘N). Sessions group = 4 most recent (status marker + muted group name). Phone: full-height PiSheet, no keycaps or shortcut rows.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static variant={variant} state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat roomId="r-s1" dock={dock} sheet={<PiCommandPalette static variant="phone" commands={PALETTE_COMMANDS} sessions={PALETTE_SESSIONS} />}>
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock} overlay={<PiCommandPalette static variant="desktop" commands={PALETTE_COMMANDS} sessions={PALETTE_SESSIONS} />}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
