import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiCloneDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-clone",
  area: "c",
  title: "Clone to new session (G09, dev)",
  themes: ["light", "dark"],
  states: ["Disabled while busy", "In progress (\"Cloning…\")", "Command failed (red text, dialog stays open)"],
  notes: "Added in P5 track c; layout inferred (design §2 H: PiDialog confirm, 360). Command: clone. Depicts command failure. Excluded from 80 screenshot diffs.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiCloneDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} error="Clone failed: pi is busy, try again later" />
    </DialogStage>
  )
}
