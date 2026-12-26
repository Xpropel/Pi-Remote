import type { PiScreenMeta } from "@/pi/dev/registry"

export default [
  {
    id: "lightbox",
    area: "b",
    title: "Image lightbox (dev screen)",
    states: [
      "Single image (hides '1 / 1')",
      "Loading original (centered Spinner)",
      "Load failed (centered 'Failed to load · Retry')",
      "Arrow keys / swipe to navigate",
      "Esc / backdrop click / phone back gesture to close",
    ],
    notes:
      "D15 (v1.2 D-09). Fullscreen var(--cw-pi-lightbox-bg, rgba(0,0,0,.85)); image scales proportionally (contain) with 16px inset, phone clears safe area and top close row, never upscaled beyond natural dimensions; top-right white 20px close icon in 48×48 hit target, aria-label 'Close image'; multi-image counter '2 / 3' bottom-right. Layout inferred.",
  },
] satisfies PiScreenMeta[]
