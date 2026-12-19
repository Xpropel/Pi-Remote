import { useState } from "react"
import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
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
export const piScreen: PiScreenMeta = {
  // Lives under underscore folder _lightbox/ (excluded from gallery): id must not start with _ (registry NAME_RE), route #/pi/lightbox
  id: "lightbox",
  area: "b",
  title: "Image lightbox (dev screen)",
  states: [
    "Single image (hides '1 / 1')",
    "Loading original (centered Spinner)",
    "Load failed (centered 'Failed to load · Retry')",
    "Arrow keys / swipe to navigate",
    "Esc / backdrop click / phone back gesture to close",
  ],
  notes:
    "D15 (v1.2 D-09). Fullscreen var(--cw-pi-lightbox-bg, rgba(0,0,0,.85)); image scales proportionally (contain) with 16px inset, phone clears safe area and top close row, never upscaled beyond natural dimensions; top-right white 20px close icon in 48×48 hit target, aria-label 'Close image'; multi-image counter '2 / 3' bottom-right. Layout inferred.",
}

/** Three images: portrait phone screenshot, landscape desktop screenshot, portrait phone screenshot; natural dimensions cap upscaling */
const IMAGES: PiLightboxImage[] = [
  { data: "", mimeType: "image/png", bytes: 182_400, aspect: 390 / 844, width: 1170, height: 2532 },
  { data: "", mimeType: "image/png", bytes: 412_800, aspect: 16 / 10, width: 2880, height: 1800 },
  { data: "", mimeType: "image/png", bytes: 176_100, aspect: 390 / 844, width: 1170, height: 2532 },
]

export default function Screen({ viewport, theme }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
