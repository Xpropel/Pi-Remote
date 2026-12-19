import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { CONVO_DONE, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "conversation",
  area: "b",
  title: "Conversation · completed",
  themes: ["light", "dark"],
  states: [
    "Reply action bar hover",
    "Code copy succeeded (checkmark 1.2s)",
    "Tap image to open PiLightbox (layout in §2 D15, dev screen b/_lightbox: #/pi/lightbox)",
    "Original image load failed (inside oversized placeholder: 'Failed to load · Retry', M-04)",
    "Density compact / detailed",
    "Extension statuses (K08, via status.extra: trailing muted text on status row, up to 2 segments <=24 chars each; hidden on phone when note is set)",
    "Regenerate confirmation (G03)",
  ],
  notes:
    "D03–D05 D08–D12 D14 D15 D17 D20 K10. Final turn of r-s1: user card (phone icon for web origin, 1 screenshot) -> duration -> thinking 6s -> viewed 3 files, searched twice -> read -> prose -> diff card (details.patch) -> terminal card -> closing prose -> action bar. Inferred: friendly terminal summary looked up from command table (pi bash has no description field), always-visible diff chevron, numbered soft-wrap on phone diff cards.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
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
    </PiRoot>
  )
}
