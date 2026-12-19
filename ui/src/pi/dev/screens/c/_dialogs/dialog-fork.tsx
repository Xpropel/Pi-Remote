import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiForkDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-fork",
  area: "c",
  title: "Fork from message (G08, dev)",
  themes: ["light", "dark"],
  states: ["Cold fork (unloaded session: filename + \"Start fork\")", "No forkable user messages", "Load failed · Retry", "Forking (trailing \"Forking…\")"],
  notes: "Added in P5 track c; layout inferred (design §2 H: PiDialog + user message list, 480). Messages from get_fork_messages are mocked. Excluded from 80 screenshot diffs.",
}

const MESSAGES = [
  { id: "e-41a", text: "Also test landscape mode and keep the input pinned to the keyboard" },
  { id: "e-37c", text: "Check useMobileViewport values on iOS" },
  { id: "e-30f", text: "Fix composer jump when mobile keyboard dismisses" },
]

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiForkDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} messages={MESSAGES} />
    </DialogStage>
  )
}
