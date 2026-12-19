import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiAttachMenu } from "@/components/pi/composer/PiComposerMenu"
import { PiRoot, PiSheet } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "attach-menu",
  area: "c",
  title: "+ menu",
  states: [
    "When keyboard is open (switches to popover above input)",
    "Image rejected (warning \"This image couldn't fit under 128 KB\", deduped count)",
    "Desktop drop overlay (\"Release to add image\")",
    "Unloaded session (\"Commands…\" disabled)",
  ],
  notes:
    "E05 E06 E07. Menu items: Image… (png / jpeg / gif / webp, max 5), Text file… (UTF-8 up to 64 KB, inserted into input) — Commands…, Usage & cost — @ mention footnote (replaces the old \"@ mentions unsupported\" error footer). Desktop opens above + at 280px wide; phone uses bottom PiSheet with 52px rows when keyboard is closed.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static
      variant={variant}
      state="S0"
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
      plusOpen
      menu={phone ? undefined : <PiAttachMenu variant={variant} className="w-[280px]" />}
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat
          roomId="r-s1"
          dock={dock}
          sheet={
            <PiSheet static title="Add" bodyClassName="px-2">
              <PiAttachMenu variant={variant} bare />
            </PiSheet>
          }
        >
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
