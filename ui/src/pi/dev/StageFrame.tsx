/**
 * Dev gallery "diff stage" frame (R5 P1 fix, dev tooling only, excluded from product bundle).
 *
 * Background: `#/pi` `#/play` `#/p4` `#/live` diff stages are fixed at 1440×900 / 390×844 (design spec CSS pixels).
 * When the browser window grows larger, the stage does not widen -> large blank margins appear around it, misleading users into thinking product responsiveness broke.
 * This only changes how the stage is presented: when the window is larger than the stage, center the stage with a neutral dot grid + size/purpose badge + hint bar;
 * when the window matches the stage size exactly (screenshot lines 1440×900 / 390×844), **no frame/labels are shown**, keeping diff output pixel-identical.
 * The product UI is responsive via `index.html` (dev server `/`), unrelated to this stage.
 */
import { useSyncExternalStore, type ReactNode } from "react"
import { PI_STAGE, type PiStageSize } from "./registry"

const STAGE_NOTE = "Not responsive product UI"

function vpLabelOf(vp: string | null | undefined): string {
  return vp && vp in PI_STAGE ? vp : "1440x900"
}

function subscribeResize(cb: () => void) {
  window.addEventListener("resize", cb)
  return () => window.removeEventListener("resize", cb)
}

function viewportSize(): number {
  return window.innerWidth * 100000 + window.innerHeight
}

/** Stage frame: only shows background/labels when the window is larger than the stage (by at least 1px in either axis); renders bare stage when exact match. */
export function PiDevStageFrame({ vp, children }: { vp: string | null | undefined; children: ReactNode }) {
  const label = vpLabelOf(vp)
  const size = PI_STAGE[label as PiStageSize]
  const vpCode = useSyncExternalStore(subscribeResize, viewportSize, () => 0)
  const winW = Math.floor(vpCode / 100000)
  const winH = vpCode % 100000
  const hasViewport = vpCode !== 0
  // Exact match to stage dimensions (screenshot lines 1440×900 / 390×844) -> bare stage so diffs stay pixel-identical
  const chromeShown = hasViewport && (winW !== size.width || winH !== size.height)
  const fits = hasViewport && winW >= size.width && winH >= size.height
  return (
    <div
      data-pi-stage-frame=""
      data-pi-stage-frame-chrome={chromeShown ? "" : undefined}
      className={`relative flex w-full overflow-auto ${chromeShown ? "min-h-screen bg-neutral-300/70 p-10" : "min-h-screen p-0"} ${fits ? "items-center justify-center" : "items-start justify-start"}`}
      style={
        chromeShown
          ? {
              backgroundImage: "radial-gradient(circle at 1px 1px, rgba(0,0,0,0.16) 1px, transparent 0)",
              backgroundSize: "24px 24px",
            }
          : undefined
      }
    >
      <div
        data-pi-stage-holder=""
        className={`relative shrink-0 bg-(--cw-bg) ${chromeShown ? "rounded-md shadow-[0_24px_80px_rgba(0,0,0,0.35)] ring-1 ring-black/20" : ""}`}
        style={{ width: size.width, height: size.height }}
      >
        {children}
      </div>
      {chromeShown ? (
        <>
          <div
            data-pi-stage-chrome="size"
            className="pointer-events-none fixed top-4 right-4 z-50 rounded-md bg-neutral-900/85 px-3 py-1.5 font-mono text-[12px] leading-4 text-white shadow-lg"
          >
            Diff stage {size.width}×{size.height} · {STAGE_NOTE}
          </div>
          <div
            data-pi-stage-chrome="hint"
            className="pointer-events-none fixed inset-x-0 bottom-0 z-50 bg-neutral-900/80 px-4 py-2 text-center text-[12px] leading-4 text-white"
          >
            Diff tooling only: stage is fixed at {size.width}×{size.height} (design spec CSS pixels); surrounding space is stage backdrop.
            <span className="mx-1 opacity-60">·</span>
            Product UI is responsive — open <span className="font-mono">index.html</span> (dev server <span className="font-mono">/</span>).
          </div>
        </>
      ) : null}
    </div>
  )
}
