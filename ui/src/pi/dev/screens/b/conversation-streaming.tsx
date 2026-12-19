import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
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

export const piScreen: PiScreenMeta = {
  id: "conversation-streaming",
  area: "b",
  title: "Conversation · Running",
  themes: ["light", "dark"],
  states: [
    "S4 (draft present: black circle ↑ + bare stop square on left)",
    "Scrolled up (scroll-to-bottom button on right of tray with \"3 new messages\")",
    "Compacting (inline \"Compacting context…\" + Spinner)",
    "Auto-retrying (\"Auto-retry 2/3 · in 5s\")",
    "No agent_state (subagent row hidden)",
    "Esc to stop (K06)",
    "Thinking (live: \"Thinking ∨\" + step heading + body, see notes)",
    "Streaming text (matches final appearance, no blinking caret)",
  ],
  notes:
    "D06 D10 D13 D21 F01 F03 F04 B13 E03 E04. Captures mid-tool execution: while pi runs a tool the model is paused, so thinking is finished (Thought 5s) but stays expanded while running (inferred); terminal card is running and shows the last 4 lines; text precedes bash. Subagent row comes from agent_state (1 mock entry, startedAt NOW−36s). Terminal card states inferred (run-brief ⑦).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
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
