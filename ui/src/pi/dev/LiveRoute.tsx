import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react"
import { PiRoot } from "@/components/pi/shared"
import { PiLayerProvider, PiStaticProvider } from "@/components/pi/shared/layers"
import { piLayoutOf } from "@/components/pi/shared/viewport"
import { noticeStore } from "@/chat/composer/noticeStore"
import { useNoticeSnapshot } from "@/chat/composer/useNotices"
import { PiAppBody } from "@/pi/containers/PiAppBody"
import type { PiVariant } from "@/pi/containers/types"
import { PiSettingsHost } from "@/pi/hooks/PiSettingsHost"
import { usePiDevice } from "@/pi/hooks/usePiDevice"
import { PiNowProvider } from "@/pi/hooks/useNow"
import { usePiUiState, type PiUiSeed } from "@/pi/hooks/usePiUiState"
import "@/pi/styles/privacy.css"
import { ErrorBoundary } from "./ErrorBoundary"
import { makeFakeRelay } from "./fakeRelay"
import { liveRelayOf } from "./fixtures/derive"
import type { PiLiveFixture } from "./fixtures/types"
import { KeyboardPlaceholder } from "./KeyboardPlaceholder"
import { LIVE_SEEDS, type PiLiveSeed } from "./live/seeds"
import { LIVE_SEEDS_A } from "./live/seeds-a"
import { LIVE_SEEDS_B } from "./live/seeds-b"
import { LIVE_SEEDS_C } from "./live/seeds-c"
import { findPiScreen, PI_STAGE, PI_THEMES, PI_VIEWPORTS, type PiTheme, type PiStageSize } from "./registry"
import { stageVars, useReady, useStageHtml } from "./stage"

/*
 * #/live/<id>?vp=1440x900|390x844&theme=light|dark (plan P5.2, §8.2 L2): real container tree + fake relay.
 * fixture (fixtures/live/<id>.ts, raw relay fields only) -> liveRelayOf (fills derived useRelay fields using real functions) -> makeFakeRelay -> PiAppBody,
 * taking the same branch as the product entry PiApp (no token -> login, otherwise DesktopApp / PhoneApp by viewport).
 * `now` is pinned to the fixture's `now` (PiNowProvider); initial UI state comes from live/seeds*.ts (usePiUiState seed, no storage read/write).
 * The stage matches #/pi (anchored at (0,0), data-pi-stage / data-pi-ready, keyboard placeholder overlaid on keyboard screens at 390), plus data-pi-live;
 * L2 compares static appearance, so by default the entire tree is wrapped in PiStaticProvider (P4 contract §1.1). Screenshots: ui-pi-shots --route live.
 * With &interactive, PiStaticProvider is replaced with PiLayerProvider (same as #/play): widgets take the interactive branch for ui-interact clicks on real containers
 * (e.g., lightbox cases in plan 5.4); fake relay actions are no-ops, only UI state changes. data-pi-live="interactive", excluded from screenshot diffing. Owned by p5-base.
 * The only exception is draft (P5 round 2): in interactive mode draft / setDraft live here (composer recomputes S0 / S1 via real functions),
 * so the input accepts typing and ↑ / ↓ prompt history (K04) can swap drafts; other function members remain the same fixture / fake relay references (stable refs so fetches don't re-run on every keystroke).
 * P6 (p6-base): vp=device is device mode — no fixed-size stage is drawn; PiRoot runs in product mode (same usePiDevice as PiApp: 1024 breakpoint,
 * useMobileViewport keyboard, env() safe areas, 100dvh), always interactive; measured by R2/tools/ui-device.mjs under Chrome device emulation (tablet 820×1180, etc.).
 * data-pi-live="device", excluded from screenshot diffing.
 */

const FIXTURES = import.meta.glob<PiLiveFixture>("./fixtures/live/*.ts", { eager: true, import: "default" })

const BY_ID = new Map(Object.values(FIXTURES).map((fx) => [fx.id, fx]))

/** Shell initial state + each of the three lanes (lane overrides shell on matching id; each layer applies ui first, then overlays current viewport) */

/** dev-only: `?mobileNav=drawer|list` presets initial preference (gallery seed persist:false, localStorage ignored), preview layer only. */
function liveSeedWithDevPrefs(id: string, variant: PiVariant): PiUiSeed {
  const seed = liveSeedOf(id, variant)
  // Read both search and hash query; hash overrides search
  const params = new URLSearchParams(window.location.search)
  const hashQuery = window.location.hash.includes("?") ? window.location.hash.slice(window.location.hash.indexOf("?") + 1) : ""
  for (const [key, value] of new URLSearchParams(hashQuery)) params.set(key, value)
  const mobileNav = params.get("mobileNav")
  if (mobileNav !== "drawer" && mobileNav !== "list") return seed
  return { ...seed, prefs: { ...seed.prefs, mobileNav } }
}

/**
 * dev-only: `&notify=done|error|waiting|waiting-stop` injects a real-shaped notification signal into the fake relay.
 * done / error = a turnEnd on the current room; waiting = opens a new ui_prompt 600ms after mount,
 * sending the host through the dynamic "new waiting item added" path (rather than a pre-existing wait); waiting-stop closes it 3s later (like stopping the turn),
 * so we can observe the waiting notice retracting by scope instead of lingering the full 8s.
 * Interactive mode only (static screenshot diffing runs no notification side effects); used to verify settings v2 notification toggles without real turns.
 */
function liveDevNotificationKind(interactive: boolean): "done" | "error" | "waiting" | "waiting-stop" | null {
  if (!interactive) return null
  const params = new URLSearchParams(window.location.search)
  const hashQuery = window.location.hash.includes("?") ? window.location.hash.slice(window.location.hash.indexOf("?") + 1) : ""
  for (const [key, value] of new URLSearchParams(hashQuery)) params.set(key, value)
  const kind = params.get("notify")
  return kind === "done" || kind === "error" || kind === "waiting" || kind === "waiting-stop" ? kind : null
}

function liveSeedOf(id: string, variant: PiVariant): PiUiSeed {
  const layers: (PiLiveSeed | undefined)[] = [LIVE_SEEDS[id], LIVE_SEEDS_A[id], LIVE_SEEDS_B[id], LIVE_SEEDS_C[id]]
  const seed: PiUiSeed = {}
  for (const layer of layers) Object.assign(seed, layer?.ui, layer?.[variant])
  return seed
}

/**
 * fixture -> fake relay; in interactive mode draft / device selection live here (see file header).
 * Device selection must write back to renderable state, otherwise clicking "auto-select default device" in settings v2 shows no effect in the gallery.
 */
function useLiveRelay(fixture: PiLiveFixture | undefined, variant: PiVariant, interactive: boolean, notify: LiveNotification) {
  const waits = notify === "waiting" || notify === "waiting-stop"
  // waiting follows the dynamic "open dialog after mount" path to avoid mistaking a pre-seeded wait for a new event.
  const [waitingEvent, setWaitingEvent] = useState(false)
  useEffect(() => {
    if (!waits || !fixture) return
    const open = window.setTimeout(() => setWaitingEvent(true), 600)
    const stop = notify === "waiting-stop" ? window.setTimeout(() => setWaitingEvent(false), 3600) : undefined
    return () => {
      window.clearTimeout(open)
      window.clearTimeout(stop)
    }
  }, [waits, notify, fixture])
  const noticeState = useNoticeSnapshot()
  const fake = useMemo(() => {
    if (!fixture) return null
    const derived = liveRelayOf(fixture, { mobile: variant === "phone" })
    // dev-only notification signal: in production useRelay consumes real turns / real dialogs.
    const turnEnd =
      notify === "done" || notify === "error"
        ? { turnEnd: { seq: 1, at: fixture.now, roomId: derived.roomId ?? fixture.relay.roomId ?? "", error: notify === "error" } }
        : {}
    const waiting =
      waits && waitingEvent
        ? { uiPrompt: { kind: "confirm", title: "Waiting for your confirmation (gallery controlled event)", startedAt: fixture.now } }
        : {}
    return makeFakeRelay({ ...derived, ...turnEnd, ...waiting })
  }, [fixture, variant, notify, waits, waitingEvent])
  // Draft in interactive mode (null = nothing typed yet, use fixture value); untouched in static diff mode
  const [draft, setDraft] = useState<string | null>(null)
  const [devicePick, setDevicePick] = useState<string | null>(null)
  /** Simulate selectDevice in gallery: updates selectedDeviceId / selectedDevice while keeping other fixture fields intact */
  const selectDevice = useCallback((id: string) => {
    setDevicePick(id)
  }, [])
  return useMemo(() => {
    if (!fake || !fixture) return fake
    const selectedDeviceId = devicePick ?? fake.selectedDeviceId
    const selectedDevice = fake.devices.find((device) => device.id === selectedDeviceId) ?? fake.selectedDevice
    const withDevice = { ...fake, selectedDeviceId, selectedDevice, selectDevice }
    if (!interactive) return withDevice
    const withNotices = {
      ...withDevice,
      notices: noticeState.visible,
      noticeQueue: noticeState.queue.length,
      pushNotice: noticeStore.push,
      dismissNotice: noticeStore.dismiss,
      dismissTopNotice: noticeStore.dismissTop,
      pauseNotice: noticeStore.pause,
      resumeNotice: noticeStore.resume,
      runNoticeAction: noticeStore.runAction,
      clearNotices: noticeStore.clear,
      retractNoticeScope: noticeStore.retract,
    }
    if (draft === null) return { ...withNotices, setDraft }
    const composer = liveRelayOf({ ...fixture, relay: { ...fixture.relay, draft } }, { mobile: variant === "phone" }).composer ?? fake.composer
    return { ...withNotices, draft, setDraft, composer }
  }, [fixture, fake, interactive, draft, variant, devicePick, selectDevice, noticeState.visible, noticeState.queue.length])
}

function LiveMissing({ id }: { id: string }) {
  return (
    <div data-pi-missing="" className="p-8 text-(--cw-text-2)">
      <p className="mt-0 font-semibold">
        #/live/{id}: fixture not found or invalid params (vp = {PI_VIEWPORTS.join(" | ")} | device; theme = {PI_THEMES.join(" | ")}). Available:{" "}
        {[...BY_ID.keys()].sort().join(", ")}
      </p>
      <a className="text-(--cw-link) underline" href="#/pi">
        Back to index
      </a>
    </div>
  )
}

type LiveNotification = ReturnType<typeof liveDevNotificationKind>
type LiveRouteProps = { id: string; vp: string | null; theme: string | null; interactive?: boolean }

export function LiveRoute(props: LiveRouteProps) {
  const device = props.vp === "device"
  const notify = liveDevNotificationKind(device || !!props.interactive)
  // A new fixture or notification scenario owns its timers, draft and
  // selected device. Do not replay those when only the theme changes.
  const key = JSON.stringify([props.id, !!props.interactive, notify])
  return device
    ? <LiveDeviceRoute key={key} id={props.id} theme={props.theme} notify={notify} />
    : <LiveStageRoute key={key} {...props} notify={notify} />
}

function LiveStageRoute({ id, vp, theme, interactive = false, notify }: LiveRouteProps & { notify: LiveNotification }) {
  const fixture = BY_ID.get(id)
  const viewport = (vp ?? "1440x900") as PiStageSize
  const layout = piLayoutOf(viewport)
  const th = (theme ?? "light") as PiTheme
  const ok = !!fixture && (PI_VIEWPORTS as string[]).includes(viewport) && (PI_THEMES as string[]).includes(th)
  const variant: PiVariant = layout
  const keyboard = ok && !!findPiScreen(id)?.meta.keyboard && variant === "phone"
  const relay = useLiveRelay(fixture, variant, interactive, notify)
  const [uiState, act] = usePiUiState({ seed: liveSeedWithDevPrefs(id, variant), persist: false })
  const ready = useReady()
  useStageHtml(ok, viewport, th, keyboard)
  if (!ok || !fixture || !relay) return <LiveMissing id={id} />
  const size = PI_STAGE[viewport]
  const body = (
    <PiNowProvider now={fixture.now}>
      <PiAppBody relay={relay} ui={uiState} act={act} variant={variant} keyboardOpen={keyboard} theme={th} />
    </PiNowProvider>
  )
  return (
    <PiSettingsHost
      relay={relay}
      ui={uiState}
      act={act}
      keyboardOpen={keyboard}
      notifications={interactive}
      shortcuts={interactive}
      defaultDevice={interactive}
    >
      <div
        data-pi-stage={id}
        data-pi-live={interactive ? "interactive" : ""}
        data-pi-layout={layout}
        data-pi-theme={th}
        data-pi-keyboard={keyboard ? "" : undefined}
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
            ...stageVars(viewport, keyboard),
          } as CSSProperties
        }
      >
        <ErrorBoundary where={`live:${id}`}>
          <PiRoot viewport={layout} theme={th} keyboard={keyboard}>
            {interactive ? <PiLayerProvider>{body}</PiLayerProvider> : <PiStaticProvider>{body}</PiStaticProvider>}
          </PiRoot>
        </ErrorBoundary>
        {keyboard ? <KeyboardPlaceholder viewport={viewport} theme={th} /> : null}
      </div>
    </PiSettingsHost>
  )
}

/**
 * Device mode (vp=device, P6): outer div is just a non-layout marker box (data-pi-stage / data-pi-ready kept as-is so ui-device readiness selectors don't need changes);
 * no `contain`, no stage vars; PiRoot (product mode, fixed) fills the window directly. Desktop / phone switches by window width (≥ 1024 desktop).
 */
function LiveDeviceRoute({ id, theme, notify }: Pick<LiveRouteProps, "id" | "theme"> & { notify: LiveNotification }) {
  const fixture = BY_ID.get(id)
  const th = (theme ?? "light") as PiTheme
  const ok = !!fixture && (PI_THEMES as string[]).includes(th)
  const device = usePiDevice()
  const variant: PiVariant = device.desktop ? "desktop" : "phone"
  const relay = useLiveRelay(fixture, variant, true, notify)
  const [uiState, act] = usePiUiState({ seed: liveSeedWithDevPrefs(id, variant), persist: false })
  const ready = useReady()
  if (!ok || !fixture || !relay) return <LiveMissing id={id} />
  return (
    <PiSettingsHost relay={relay} ui={uiState} act={act} keyboardOpen={device.frame.keyboard}>
      <div
        data-pi-stage={id}
        data-pi-live="device"
        data-pi-device-mode=""
        data-pi-layout={device.viewport}
        data-pi-theme={th}
        data-pi-ready={ready ? "" : undefined}
        data-frame-ready={ready ? "" : undefined}
      >
        <ErrorBoundary where={`live:${id}`}>
          <PiRoot viewport={device.viewport} theme={th} device={device.frame}>
            <PiLayerProvider>
              <PiNowProvider now={fixture.now}>
                <PiAppBody relay={relay} ui={uiState} act={act} variant={variant} keyboardOpen={device.frame.keyboard} theme={th} />
              </PiNowProvider>
            </PiLayerProvider>
          </PiRoot>
        </ErrorBoundary>
      </div>
    </PiSettingsHost>
  )
}
