import type { PiScreenProps } from "@/pi/dev/registry"
import { PiTreeDialog } from "@/components/pi/composer"
import { TREE_FILTER_OPTIONS } from "@/pi/model/dialogsData"
import { DIALOG_SESSION_TITLE, DialogStage } from "./_frame"

const NODES = [
  { id: "u-01", label: "user: Fix composer jump when mobile keyboard dismisses", depth: 0, current: false },
  { id: "a-02", label: "assistant: Check useMobileViewport values first", depth: 0, current: false },
  { id: "u-07", label: "user: Also test landscape mode", depth: 0, current: false },
  { id: "a-08", label: "assistant: Run landscape tests", depth: 1, current: true },
  { id: "u-09", label: "user: Try another approach: change visualViewport listener", depth: 1, current: false },
  { id: "a-10", label: "assistant: Split into resize + scroll listeners", depth: 2, current: false },
]

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiTreeDialog static viewport={viewport} subtitle={DIALOG_SESSION_TITLE} nodes={NODES} filterOptions={TREE_FILTER_OPTIONS} />
    </DialogStage>
  )
}
