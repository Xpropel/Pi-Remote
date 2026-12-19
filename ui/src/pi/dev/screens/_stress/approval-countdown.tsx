import { useEffect, useState } from "react"
import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { APPROVAL_DIALOG, CONVO_APPROVAL } from "@/pi/dev/fixtures/gallery/b"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiApprovalCard } from "@/components/pi/conversation/PiApprovalCard"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { PiRoot } from "@/components/pi/shared"
import type { PiDialogCard } from "@/components/pi/shared/types"

/**
 * Underscore dev screen (excluded from the 32 screens and screenshot diffing): screen-reader announcements for the approval card (design §4.7, PLAN 4.5).
 * Clock ticks every second, starting with 13s remaining: announces title and question once on appear, announces "10 seconds remaining" upon crossing 10s, then stays quiet;
 * collapses into a "Timed out" receipt at 0. Screen-reader text lives in [data-pi-part="approval-live"]; probe-approval in R2/logs/p4/lane-b logs every change over time.
 */
export const piScreen: PiScreenMeta = {
  id: "approval-countdown",
  area: "b",
  title: "Approval card countdown announcements (dev screen)",
  states: ["Appear: announce title and question", "10s left: announce '10 seconds remaining'", "Timeout: muted single-line receipt"],
  notes: "PLAN 4.5 / design §4.7 live region. Starts with 13s remaining (APPROVAL_DIALOG 120s timeout shifted backward).",
}

/** Milliseconds remaining when card mounts */
const START_REMAINING_MS = 13_000

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const [dialog] = useState<PiDialogCard>(() => ({
    ...APPROVAL_DIALOG,
    dialogId: "dlg-countdown",
    startedAt: Date.now() - ((APPROVAL_DIALOG.timeout ?? 120_000) - START_REMAINING_MS),
  }))
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])
  const expired = dialog.timeout != null && now >= dialog.startedAt + dialog.timeout
  const dock = (
    <PiComposerDock
      variant={variant}
      state="S3"
      blockedBy={expired ? null : "approval"}
      model={C_MODEL_LABEL}
      status={{ device: "MacBook Pro", branch: "main", note: expired ? undefined : "Answer the question above first", tone: "warn" }}
      approval={<PiApprovalCard dialog={dialog} now={now} variant={variant} state={expired ? "expired" : "open"} maxHeight={phone ? 264 : undefined} />}
    />
  )
  const transcript = <PiTranscript static items={CONVO_APPROVAL} variant={variant} now={now} running={{ since: dialog.startedAt, line: false }} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhoneChat roomId="r-s3" dock={dock}>
          {transcript}
        </BPhoneChat>
      ) : (
        <BDesktop roomId="r-s3" dock={dock}>
          {transcript}
        </BDesktop>
      )}
    </PiRoot>
  )
}
