import { PiLayerProvider } from "@/components/pi/shared/layers"
import { PiRoot } from "@/components/pi/shared/PiRoot"
import { PiAppBody } from "@/pi/containers/PiAppBody"
import type { VariantAppProps } from "../types"

/**
 * UI entry: PiRoot + PiLayerProvider + PiAppBody.
 * Root data-pi-ui="cursor" (set via PiRoot's `ui` prop) must remain: product-mode width rules in pi-theme.css match it.
 */
export function CursorApp(props: VariantAppProps) {
  const { relay, ui, act, keyboardOpen, theme, layout, device } = props
  return (
    <PiRoot ui="cursor" viewport={layout} theme={theme} keyboard={keyboardOpen} device={device}>
      <PiLayerProvider>
        <PiAppBody relay={relay} ui={ui} act={act} variant={layout} keyboardOpen={keyboardOpen} theme={theme}
          onReviewPair={props.onReviewPair} />
      </PiLayerProvider>
    </PiRoot>
  )
}
