import type { PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { CONVO_ERRORS, NOW } from "@/pi/dev/fixtures/gallery/b"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock variant={variant} state="S0" model={C_MODEL_LABEL} status={{ device: "Mac Studio" }} />
  )
  const transcript = (
    <PiTranscript
      static
      items={CONVO_ERRORS}
      variant={variant}
      now={NOW}
      expanded={["toolu_03Bs1a"]}
      topLine={<PiStreamTopLine lines={[{ text: "Failed to load earlier messages", action: "Retry" }]} />}
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <BPhoneChat roomId="r-s6" dock={dock}>
          {transcript}
        </BPhoneChat>
      ) : (
        <BDesktop roomId="r-s6" dock={dock}>
          {transcript}
        </BDesktop>
      )}
    </PiRoot>
  )
}
