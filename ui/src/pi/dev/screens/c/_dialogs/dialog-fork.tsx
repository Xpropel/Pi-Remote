import type { PiScreenProps } from "@/pi/dev/registry"
import { PiForkDialog } from "@/components/pi/composer"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

const MESSAGES = [
  { id: "e-41a", text: "Also test landscape mode and keep the input pinned to the keyboard" },
  { id: "e-37c", text: "Check useMobileViewport values on iOS" },
  { id: "e-30f", text: "Fix composer jump when mobile keyboard dismisses" },
]

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiForkDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} messages={MESSAGES} />
    </DialogStage>
  )
}
