import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiToolsDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-tools",
  area: "c",
  title: "Tools (G16, dev screen)",
  themes: ["light", "dark"],
  states: ["Full list unavailable (shows enabled only)", "Saving ('Saving...')", "Save failed (red text, dialog stays open)"],
  notes: "Added in P5 lane c, layout inferred (design §2 H: checkbox rows (kit Checkbox variant=menu) + Save, 560px). Mock tool list; `write` is unchecked so Save is enabled. Excluded from 80 screenshot diffs.",
}

const ROWS = [
  { name: "read", description: "Read the contents of a file" },
  { name: "bash", description: "Execute a bash command in the current working directory" },
  { name: "edit", description: "Edit a file by replacing exact text" },
  { name: "write", description: "Write content to a file" },
  { name: "grep", description: "Search file contents" },
]

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiToolsDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} rows={ROWS} selected={["read", "bash", "edit"]} dirty />
    </DialogStage>
  )
}
