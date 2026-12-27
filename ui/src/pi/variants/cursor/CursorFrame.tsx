import type { ReactNode } from "react"
import { PiLayerProvider } from "@/components/pi/shared/layers"
import { PiRoot } from "@/components/pi/shared/PiRoot"
import type { VariantAppProps } from "../types"

/**
 * UI entry: PiRoot + PiLayerProvider + PiAppBody.
 * Root data-pi-ui="cursor" (set via PiRoot's `ui` prop) must remain: product-mode width rules in pi-theme.css match it.
 */
export function CursorFrame({ keyboardOpen, theme, layout, device, children }:
  Pick<VariantAppProps, "keyboardOpen" | "theme" | "layout" | "device"> & { children: ReactNode }) {
  return (
    <PiRoot ui="cursor" viewport={layout} theme={theme} keyboard={keyboardOpen} device={device}>
      <PiLayerProvider>{children}</PiLayerProvider>
    </PiRoot>
  )
}
