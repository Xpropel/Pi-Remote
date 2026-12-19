import type { ReactNode } from "react"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { PiComposerDock } from "@/components/pi/composer"
import { PiRoot } from "@/components/pi/shared"
import type { PiTheme, PiLayout } from "@/pi/dev/registry"

/*
 * Shared stage for P5 lane-c dialog family dev screens (underscore file without piScreen: ignored as helper by registry).
 * Desktop: area-c session shell with dialog in overlay slot (same as c/dialog-usage); phone: chat page with dialog in sheet slot (PiDialog 390 = full-height sheet).
 * Excluded from the 80 screenshot diffs (R2/dialogs-review.md tracks manual light/dark inspection).
 */
export const DIALOG_SESSION_TITLE = "Fix composer jump when mobile keyboard closes"

export function DialogStage({ viewport, theme, children }: { viewport: PiLayout; theme: PiTheme; children: ReactNode }) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = <PiComposerDock static variant={variant} state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  return (
    <PiRoot viewport={viewport} theme={theme}>
      {phone ? (
        <CPhoneChat roomId="r-s1" dock={dock} sheet={children}>
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock} overlay={children}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
