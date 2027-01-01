import type { PiScreenProps } from "@/pi/dev/registry"
import { PiExportDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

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
