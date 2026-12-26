import type { PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, C_STATS } from "@/pi/dev/fixtures/gallery/c"
import { MOCK_USAGE } from "@/pi/dev/fixtures/gallery/shared"
import { PiUsageDialog } from "@/components/pi/composer/PiUsageDialog"
import { PiRoot } from "@/components/pi/shared"

/** Sample session title (r-s1): widget no longer ships a default example title, so gallery screens pass it explicitly (lane-requests/p5-c.md #4) */
const SAMPLE_SUBTITLE = "Fix composer jump when mobile keyboard closes"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static variant={variant} state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  )
  const dialog = <PiUsageDialog static viewport={viewport} usage={MOCK_USAGE} stats={C_STATS} subtitle={SAMPLE_SUBTITLE} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <CPhoneChat roomId="r-s1" dock={dock} sheet={dialog}>
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock} overlay={dialog}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
