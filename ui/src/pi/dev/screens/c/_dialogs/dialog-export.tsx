import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiExportDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-export",
  area: "c",
  title: "Export session (G12, dev screen)",
  themes: ["light", "dark"],
  states: ["Loaded session (export_session, text only)", "Export truncated (full char count)", "Over 512KB (read failed · reason)", "Nothing to export yet"],
  notes: "Added in P5 lane c, layout inferred (design §2 H: text preview + copy / download .txt, <=512KB, 560px). Shows unloaded-session export (adds format segmented control). Mock text. Excluded from 80 screenshot diffs.",
}

const TEXT = [
  "# Fix composer jump when mobile keyboard closes",
  "",
  "## user",
  "The composer jumps when the keyboard closes — check useMobileViewport.",
  "",
  "## assistant",
  "visualViewport resize fires before scroll while closing the keyboard, so offsetTop hasn't returned to 0 yet...",
].join("\n")

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiExportDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} cold text={TEXT} sizeNote="Converted from active branch of this file, 38 KB / 12,040 chars total" />
    </DialogStage>
  )
}
