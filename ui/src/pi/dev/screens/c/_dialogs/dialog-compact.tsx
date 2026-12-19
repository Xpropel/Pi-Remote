import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiCompactDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-compact",
  area: "c",
  title: "Compact context (G04, dev)",
  themes: ["light", "dark"],
  states: ["Compacting (\"Compacting…\")", "Done (shows before/after tokens + \"Done\")", "Command failed (\"Compact failed: pi is busy\", button re-enabled)"],
  notes: "Added in P5 track c; layout inferred (design §2 H: optional instructions + black \"Start compact\", 480). Depicts filled instructions and command failure. Excluded from 80 screenshot diffs.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiCompactDialog
        static
        viewport={viewport}
        subtitle={DIALOG_SESSION_TITLE}
        instructions="Keep modified files and unresolved issues"
        error="Compact failed: pi is busy"
      />
    </DialogStage>
  )
}
