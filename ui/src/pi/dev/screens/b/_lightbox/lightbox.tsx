import { useState } from "react"
import type { PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { CONVO_DONE, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiLightbox, type PiLightboxImage } from "@/components/pi/conversation/PiLightbox"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

/**
 * Underscore dev screen (excluded from gallery, 32 screens / 80 shots, design §6.4 / §12.2): PiLightbox layout (§2 D15).
 * Background = b/conversation; second of three images tapped in user card.
 */
/** Three images: portrait phone screenshot, landscape desktop screenshot, portrait phone screenshot; natural dimensions cap upscaling */
const IMAGES: PiLightboxImage[] = [
  { data: "", mimeType: "image/png", bytes: 182_400, aspect: 390 / 844, width: 1170, height: 2532 },
  { data: "", mimeType: "image/png", bytes: 412_800, aspect: 16 / 10, width: 2880, height: 1800 },
  { data: "", mimeType: "image/png", bytes: 176_100, aspect: 390 / 844, width: 1170, height: 2532 },
]

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const [index, setIndex] = useState(1)
  const [open, setOpen] = useState(true)
  const dock = (
    <PiComposerDock
      variant={variant}
      state="S0"
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
    />
  )
  const transcript = <PiTranscript static items={CONVO_DONE} variant={variant} now={NOW} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <BPhoneChat roomId="r-s1" dock={dock}>
          {transcript}
        </BPhoneChat>
      ) : (
        <BDesktop roomId="r-s1" dock={dock}>
          {transcript}
        </BDesktop>
      )}
      {open && (
        <PiLightbox static images={IMAGES} index={index} variant={variant} onIndexChange={setIndex} onClose={() => setOpen(false)} />
      )}
    </PiRoot>
  )
}
