import type { PiScreenProps } from "@/pi/dev/registry"
import { PiCompactDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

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
