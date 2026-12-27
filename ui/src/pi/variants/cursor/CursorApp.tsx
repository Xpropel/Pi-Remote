import { PiAppBody } from "@/pi/containers/PiAppBody"
import type { VariantAppProps } from "../types"
import { CursorFrame } from "./CursorFrame"

export function CursorApp(props: VariantAppProps) {
  const { relay, ui, act, keyboardOpen, theme, layout, device } = props
  return (
    <CursorFrame layout={layout} theme={theme} keyboardOpen={keyboardOpen} device={device}>
      <PiAppBody relay={relay} ui={ui} act={act} variant={layout} keyboardOpen={keyboardOpen} theme={theme}
        onReviewPair={props.onReviewPair} />
    </CursorFrame>
  )
}
