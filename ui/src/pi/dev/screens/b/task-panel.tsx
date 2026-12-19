import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import {
  CONVO_STREAMING,
  LIVE_EXPANDED,
  LIVE_RUNNING,
  LIVE_SUBAGENTS,
  NOW,
  TASKS,
  TRAY_CHANGES,
  TRAY_TASKS,
  TRAY_TERMINAL,
} from "@/pi/dev/fixtures/gallery/b"
import { PiTaskPanel, PiTaskRows, taskProgress } from "@/components/pi/conversation/PiTaskPanel"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot, PiSheet } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "task-panel",
  area: "b",
  title: "Task panel",
  states: ["All done (pill flashes briefly then stays)", "After turn ends (panel stays viewable)", "Empty array (pill hidden)"],
  notes:
    "F02 D13. Running r-s1 with 4 task_list_state items (2 done / 1 in progress / 1 pending) -> tray 'Tasks 2/4' active. Desktop: 360px popover above tray; phone: half-height PiSheet 'Tasks' with 48px rows. Panel layout inferred (run-brief #7: expanded tray panel unverified); removed the legacy blue progress bar.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const { done, total } = taskProgress(TASKS)
  const dock = (
    <PiComposerDock
      variant={variant}
      state="S3"
      model={C_MODEL_LABEL}
      tray={[{ ...TRAY_TASKS, active: true }, TRAY_TERMINAL, TRAY_CHANGES]}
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
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhoneChat
          roomId="r-s1"
          dock={dock}
          sheet={
            <PiSheet static title="Tasks" subtitle={`${done}/${total} done`} size="half">
              <PiTaskRows tasks={TASKS} variant="phone" />
            </PiSheet>
          }
        >
          {transcript}
        </BPhoneChat>
      ) : (
        <BDesktop roomId="r-s1" dock={dock}>
          {transcript}
          {/* Popover above tray: left-aligned with chat column (first tray pill is "Tasks") */}
          <div className="pointer-events-none absolute inset-x-0 bottom-2 z-20 px-(--cw-pi-chat-gutter)">
            <div className="mx-auto w-full max-w-(--cw-pi-chat-w)">
              <PiTaskPanel tasks={TASKS} className="pointer-events-auto" />
            </div>
          </div>
        </BDesktop>
      )}
    </PiRoot>
  )
}
