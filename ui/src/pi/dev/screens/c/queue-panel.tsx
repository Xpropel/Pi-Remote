import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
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
import { PiComposerDock, type PiTrayItem } from "@/components/pi/composer"
import { CDesktop, CPhoneChat } from "@/pi/dev/frames/CFrames"
import { C_HOST_QUEUE, C_MODEL_LABEL, C_NOW, C_REMOTE_QUEUE, queueWaitingCount } from "@/pi/dev/fixtures/gallery/c"
import { PiQueuePanel } from "@/components/pi/composer/PiQueuePanel"
import { PiRoot, PiSheet } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "queue-panel",
  area: "c",
  title: "Queue panel",
  states: [
    "Editing (inline textarea + Save / Cancel; truncated entries first show 'Fetching full text...')",
    "Conflict ('Edited elsewhere just now · Keep mine / Use latest')",
    "Send now (per settings: 'Interrupt current action' or 'Wait for current tool')",
    "Send failed (red 'Failed to send · Retry')",
    "Offline outbox (first section 'Pending on this page · waiting to reconnect' with Cancel per row; failed replays show red 'Failed to send · Retry / Cancel'; tray pill reads 'Queued N · waiting to reconnect' including outbox)",
    "Phone edit sheet with keyboard (PiSheet keyboardOpen sized via sheetLayout in pi/model/phoneDock.ts: max height <= 508 - 47 - 24 = 437, Save / Cancel pinned above keyboard with 8px bottom padding, inner scroll)",
  ],
  notes:
    "F08 F09. Running r-s1: remote_queue_state rev 12 (q1 waiting for turn end, q2 injected into current turn) + local queue_update (1 read-only followUp); tray 'Queued 2' = pending entries (q1 + 1 local). Queue editing / cancellation is unverified (run-brief #7), layout inferred. Mock tweaks: q1 text and q2 timestamps (see c/mock.ts comments).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const queuePill: PiTrayItem = { kind: "queue", label: `Queued ${queueWaitingCount()}`, active: true }
  const dock = (
    <PiComposerDock static
      variant={variant}
      state="S3"
      model={C_MODEL_LABEL}
      tray={[TRAY_TASKS, queuePill, TRAY_TERMINAL, TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main", delivery: "steer", running: true }}
      panel={phone ? undefined : <PiQueuePanel static variant="desktop" remote={C_REMOTE_QUEUE} host={C_HOST_QUEUE} now={C_NOW} />}
    />
  )
  const transcript = (
    <PiTranscript
      items={CONVO_STREAMING}
      variant={variant}
      now={NOW}
      running={LIVE_RUNNING}
      subagents={LIVE_SUBAGENTS}
      expanded={LIVE_EXPANDED}
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat
          roomId="r-s1"
          dock={dock}
          sheet={
            <PiSheet static title="Queue" subtitle={`${queueWaitingCount()} waiting`} size="half" bodyClassName="px-4">
              <PiQueuePanel static variant="phone" remote={C_REMOTE_QUEUE} host={C_HOST_QUEUE} now={C_NOW} bare />
            </PiSheet>
          }
        >
          {transcript}
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock}>
          {transcript}
        </CDesktop>
      )}
    </PiRoot>
  )
}
