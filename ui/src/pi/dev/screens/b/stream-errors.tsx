import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { CONVO_ERRORS, NOW } from "@/pi/dev/fixtures/gallery/b"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "stream-errors",
  area: "b",
  title: "Errors in conversation",
  states: [
    "Stopped (muted 'Generation stopped')",
    "Reached length limit",
    "No text reply",
    "Compaction failed ('Context compaction failed: ...')",
    "extension_error (PiTurnError 'Extension error: ...')",
    "Auto-retrying ('Auto-retry 2/3 · in 5s' + Spinner)",
    "8s unconfirmed (PiNoticeCard warning 'Send confirmation timed out')",
    "Stop failed (PiNoticeCard error + Retry)",
  ],
  notes:
    "D02 D18 F11 F12 F13. r-s6 (Mac Studio/billing-service) showcases multiple errors on one screen: backfill failure, failed terminal card (expanded with red stderr), denied / timeout muted rows, auto-retry receipt, turn error (overloaded_error) + regenerate, failed user send + retry. Opening the session clears its error dot. Retry receipt displays final state '3/3 failed' (transient '2/3 · in 5s' listed in states). Failed terminal card layout inferred (run-brief #7).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
