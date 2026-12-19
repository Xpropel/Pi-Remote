import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiSystemPromptDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-system-prompt",
  area: "c",
  title: "System prompt (G15, dev)",
  themes: ["light", "dark"],
  states: ["Unsupported (shows reason only)", "Loading", "Load failed · Retry"],
  notes: "Added in P5 track c; layout inferred (design §2 H: full text + char count + truncation badge, 560). Mocked prompt showing the truncated state. Excluded from 80 screenshot diffs.",
}

const PROMPT = [
  "You are an expert coding assistant operating inside pi, a coding agent harness.",
  "You help users by reading files, executing commands, editing code, and writing new files.",
  "",
  "Available tools:",
  "- read: Read file contents",
  "- bash: Execute bash commands",
  "- edit: Make surgical edits to files",
  "- write: Create or overwrite files",
].join("\n")

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiSystemPromptDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} view={{ kind: "prompt", text: PROMPT, truncated: true, chars: 18240 }} chars={18240} />
    </DialogStage>
  )
}
