import type { PiScreenProps } from "@/pi/dev/registry"
import { PiToolsDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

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
