import type { PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, PALETTE_COMMANDS, PALETTE_SESSIONS } from "@/pi/dev/fixtures/gallery/c"
import { PiCommandPalette } from "@/components/pi/composer/PiCommandPalette"
import { PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static variant={variant} state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
