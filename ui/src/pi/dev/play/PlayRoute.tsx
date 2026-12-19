import type { CSSProperties } from "react"
import { PiLayerProvider, PiRoot } from "@/components/pi/shared"
import { piLayoutOf } from "@/components/pi/shared/viewport"
import { usePiDevice } from "@/pi/hooks/usePiDevice"
import { PI_STAGE, PI_THEMES, PI_VIEWPORTS, type PiTheme, type PiStageSize } from "../registry"
import { ErrorBoundary } from "../ErrorBoundary"
import { stageVars, useReady, useStageHtml } from "../stage"
import { PlayApp } from "./PlayApp"
import { PLAY_PRESETS_A } from "./presets-a"
import { PLAY_PRESETS_B } from "./presets-b"
import { PLAY_PRESETS_C } from "./presets-c"
import { PlayPrimitives } from "./overlays"
import { PLAY_PRESETS, PLAY_PRIMITIVES_ID, type PlayPreset } from "./state"

/** Shell initial presets merged with the three tracks' presets (track overrides shell on id clash) */
const PRESETS: Record<string, PlayPreset> = { ...PLAY_PRESETS, ...PLAY_PRESETS_A, ...PLAY_PRESETS_B, ...PLAY_PRESETS_C }

/**
 * #/play/<id>?vp=1440x900|390x844&theme=light|dark (P4, R2/p4-lanes.md §4): interactive version of the same components, excluded from visual diffs.
 * Same stage setup as #/pi (pinned at (0,0), data-pi-stage / data-pi-ready so ui-interact's default ready selector works), without PiStaticProvider:
 * components run their interactive branch (Radix, focus management, layered Esc), and the shell wires usePiShellShortcuts inside PiLayerProvider.
 * id = initial preset (PLAY_PRESETS in state.ts and each track's PLAY_PRESETS_<track>, mostly matching screen names), plus overlays = overlay primitive test page.
 */
export function PlayRoute(props: { id: string; vp: string | null; theme: string | null }) {
  return props.vp === "device" ? <PlayDeviceRoute id={props.id} theme={props.theme} /> : <PlayStageRoute {...props} />
}

/**
 * Device mode (vp=device, P6, same as #/live device mode): skips the fixed-size stage and lets PiRoot fill the viewport (usePiDevice),
 * for R2/tools/ui-device.mjs to measure overlay primitives under Chrome device emulation (e.g. rename sheet meeting the keyboard on the overlays page).
 */
function PlayDeviceRoute({ id, theme }: { id: string; theme: string | null }) {
  const th = (theme ?? "light") as PiTheme
  const preset = PRESETS[id]
  const known = id === PLAY_PRIMITIVES_ID || preset != null
  const ok = known && (PI_THEMES as string[]).includes(th)
  const device = usePiDevice()
  const ready = useReady()
  if (!ok) {
    return (
      <div data-pi-missing="" className="p-8 text-(--cw-text-2)">
        <p className="mt-0 font-semibold">
          #/play/{id}: unknown preset or invalid parameters. Available: {[...Object.keys(PRESETS), PLAY_PRIMITIVES_ID].join(", ")}
        </p>
      </div>
    )
  }
  return (
    <div
      data-pi-stage={id}
      data-pi-play="device"
      data-pi-device-mode=""
      data-pi-layout={device.viewport}
      data-pi-theme={th}
      data-pi-ready={ready ? "" : undefined}
      data-frame-ready={ready ? "" : undefined}
    >
      <ErrorBoundary where={`play:${id}`}>
        <PiRoot viewport={device.viewport} theme={th} device={device.frame}>
          <PiLayerProvider>
            {id === PLAY_PRIMITIVES_ID ? (
              <PlayPrimitives viewport={device.viewport} />
            ) : (
              <PlayApp screen={id} preset={preset} viewport={device.viewport} />
            )}
          </PiLayerProvider>
        </PiRoot>
      </ErrorBoundary>
    </div>
  )
}

function PlayStageRoute({ id, vp, theme }: { id: string; vp: string | null; theme: string | null }) {
  const viewport = (vp ?? "1440x900") as PiStageSize
  const layout = piLayoutOf(viewport)
  const th = (theme ?? "light") as PiTheme
  const preset = PRESETS[id]
  const known = id === PLAY_PRIMITIVES_ID || preset != null
  const ok = known && (PI_VIEWPORTS as string[]).includes(viewport) && (PI_THEMES as string[]).includes(th)
  const ready = useReady()
  useStageHtml(ok, viewport, th, false)
  if (!ok) {
    return (
      <div data-pi-missing="" className="p-8 text-(--cw-text-2)">
        <p className="mt-0 font-semibold">
          #/play/{id}: unknown preset or invalid parameters. Available: {[...Object.keys(PRESETS), PLAY_PRIMITIVES_ID].join(", ")}
        </p>
        <a className="text-(--cw-link) underline" href="#/pi">
          Back to index
        </a>
      </div>
    )
  }
  const size = PI_STAGE[viewport]
  return (
    <div
      data-pi-stage={id}
      data-pi-play=""
      data-pi-layout={layout}
      data-pi-theme={th}
      data-pi-ready={ready ? "" : undefined}
      data-frame-ready={ready ? "" : undefined}
      style={
        {
          position: "relative",
          width: size.width,
          height: size.height,
          overflow: "hidden",
          contain: "layout paint",
          colorScheme: th,
          ...stageVars(viewport, false),
        } as CSSProperties
      }
    >
      <ErrorBoundary where={`play:${id}`}>
        <PiRoot viewport={layout} theme={th}>
          <PiLayerProvider>
            {id === PLAY_PRIMITIVES_ID ? <PlayPrimitives viewport={layout} /> : <PlayApp screen={id} preset={preset} viewport={layout} />}
          </PiLayerProvider>
        </PiRoot>
      </ErrorBoundary>
    </div>
  )
}
