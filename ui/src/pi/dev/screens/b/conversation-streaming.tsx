import type { PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import {
  CONVO_STREAMING,
  LIVE_EXPANDED,
  LIVE_RUNNING,
  LIVE_SUBAGENTS,
  NOW,
  TRAY_CHANGES,
  TRAY_TASKS,
  TRAY_TERMINAL,
} from "@/pi/dev/fixtures/gallery/b"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock
      variant={variant}
      state="S3"
      model={C_MODEL_LABEL}
      tray={[TRAY_TASKS, TRAY_TERMINAL, TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main", delivery: "steer", running: true }}
    />
  )
  const transcript = (
    <PiTranscript
      static
      items={CONVO_STREAMING}
      variant={variant}
      now={NOW}
      running={LIVE_RUNNING}
      subagents={LIVE_SUBAGENTS}
      expanded={LIVE_EXPANDED}
    />
  )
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
    </PiRoot>
  )
}
