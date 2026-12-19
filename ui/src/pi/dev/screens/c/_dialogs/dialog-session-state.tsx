import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiSessionStateDialog } from "@/components/pi/composer"
import { sessionStateRowsOf } from "@/pi/model/dialogsData"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-session-state",
  area: "c",
  title: "Current state (G17, dev)",
  themes: ["light", "dark"],
  states: ["Loading", "Load failed · Retry"],
  notes: "Added in P5 track c; layout inferred (design §2 H: key-value rows, muted label / dark right-aligned value, 480). Mocked get_state payload formatted by sessionStateRowsOf. Excluded from 80 screenshot diffs.",
}

const STATE = {
  sessionName: "Fix composer jump when mobile keyboard dismisses",
  cwd: "/Users/dev/code/pi-remote",
  model: { provider: "anthropic", modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
  thinkingLevel: "medium",
  messageCount: 48,
  pendingMessageCount: 0,
  mode: "interactive",
  hasUI: true,
  projectTrusted: true,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  autoCompactionEnabled: true,
  isStreaming: false,
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiSessionStateDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} rows={sessionStateRowsOf(STATE)} />
    </DialogStage>
  )
}
