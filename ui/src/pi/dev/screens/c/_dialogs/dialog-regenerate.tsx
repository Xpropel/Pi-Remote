import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiRegenerateDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-regenerate",
  area: "c",
  title: "Regenerate (G03, dev screen)",
  themes: ["light", "dark"],
  states: ["Disabled while busy ('pi is streaming...')", "Running ('Regenerating...')", "Command failed (red text above buttons, dialog stays open)"],
  notes: "Added in P5 lane c, layout inferred (design §2 H: PiDialog confirm, 360px). Command: regenerate. Excluded from 80 screenshot diffs.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiRegenerateDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} />
    </DialogStage>
  )
}
