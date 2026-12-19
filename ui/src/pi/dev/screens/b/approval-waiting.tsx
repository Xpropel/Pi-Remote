import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { APPROVAL_DIALOG, BACKFILL_TEST, CONVO_APPROVAL, NOW } from "@/pi/dev/fixtures/gallery/b"
import { contentToRows } from "@/components/pi/conversation/patch"
import { PiApprovalCard } from "@/components/pi/conversation/PiApprovalCard"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "approval-waiting",
  area: "b",
  title: "Waiting for your answer",
  themes: ["light", "dark"],
  states: [
    "confirm type (black \"Allow\" + outlined \"Deny\")",
    "input / editor type (input + black \"Submit\")",
    "Deny with reason (expands input)",
    "Sending (Spinner at option row end)",
    "Send failed (red error inside card + Retry)",
    "Answered elsewhere (collapses to muted line then clears)",
    "Read-only observer (answerable empty: answer on desktop)",
    "Legacy signal (F07: single-line PiPromptSignal)",
    "Denial receipt (F06: muted line, 8s)",
    "Expired (state \"expired\": collapses to muted line \"Timed out, pi used the default\", clears after 8s or on next card; composer blockedBy resets to null)",
  ],
  notes:
    "F05 F06 F07 M-06 D-08. DialogCard for r-s3 (select, timeout 120s, startedAt NOW−38s -> 1:22 remaining). Approval card layout inferred; sits in dock's approval slot (above tray). Approval block is not S7: state = S3 (turn running, empty input) + blockedBy \"approval\", placeholder \"Input disabled\", status note \"Answer the question above first\" (warn), filled button stays stop. Card has role=group and aria-labelledby pointing at its header; announces title and prompt politely on arrival and again at 10s left. Blocked bash row uses ToolState waiting_approval to show trailing blue \"Waiting for approval\" (inferred: current protocol leaves it in input-available / running). Waiting state is shown only in the approval card, with no running row at stream bottom.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const added = contentToRows(BACKFILL_TEST).length
  const dock = (
    <PiComposerDock
      variant={variant}
      state="S3"
      blockedBy="approval"
      model={C_MODEL_LABEL}
      tray={[{ kind: "changes", label: "Changes", added }]}
      status={{ device: "MacBook Pro", branch: "main", note: "Answer the question above first", tone: "warn" }}
      // Phone dock max height ≤ 50% of visual viewport (422, §3.4 / §4.2): rest of dock (top 8 + below card 8 + tray 36 + 8 + composer 52 + 4 + status 32) ≈ 148,
      // so cap card at 264 with inner scroll ("First answer wins / Deny with reason…" requires scrolling to see)
      approval={<PiApprovalCard dialog={APPROVAL_DIALOG} now={NOW} variant={variant} maxHeight={phone ? 264 : undefined} />}
    />
  )
  // Turn is still running (busy: hides elapsed time and action row), but "Waiting for you" appears only on the approval card (§5), omitting the bottom "Working" row
  const turnStart = CONVO_APPROVAL[0].timestamp ?? APPROVAL_DIALOG.startedAt
  const transcript = (
    <PiTranscript static items={CONVO_APPROVAL} variant={variant} now={NOW} running={{ since: turnStart, line: false }} />
  )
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
