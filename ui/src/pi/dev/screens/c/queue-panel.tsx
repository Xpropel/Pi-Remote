import type { PiScreenProps } from "@/pi/dev/registry"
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

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
