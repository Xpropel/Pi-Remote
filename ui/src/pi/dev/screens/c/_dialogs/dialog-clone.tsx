import type { PiScreenProps } from "@/pi/dev/registry"
import { PiCloneDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiCloneDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} error="Clone failed: pi is busy, try again later" />
    </DialogStage>
  )
}
