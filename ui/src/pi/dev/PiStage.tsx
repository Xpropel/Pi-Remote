import { useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react"
import { PiStaticProvider } from "@/components/pi/shared/layers"
import { piLayoutOf } from "@/components/pi/shared/viewport"
import {
  findPiScreen,
  PI_AREAS,
  PI_STAGE,
  PI_THEMES,
  PI_VIEWPORTS,
  piErrors,
  piScreens,
  type PiTheme,
  type PiStageSize,
  type RegisteredPiScreen,
} from "./registry"
import { ErrorBoundary } from "./ErrorBoundary"
import { KeyboardPlaceholder } from "./KeyboardPlaceholder"
import { LiveRoute } from "./LiveRoute"
import { PlayRoute } from "./play/PlayRoute"
import { PiDevStageFrame } from "./StageFrame"
import { usagePreviewParamsOf } from "./usage/UsagePreview.tsx"
import { stageVars, useReady, useStageHtml } from "./stage"

/*
 * Dev gallery stage and index (implementation plan P2.4, D7). Modeled on replica's src/app/PiRoute.tsx; stage contract unchanged (R/pi/shell-changes.md §3–§4):
 *   #/ or #/pi                                       Design screen index (including dev screens)
 *   #/pi/<id>?vp=1440x900|390x844&theme=light|dark  Single design screen: stage anchored at top-left (0,0) at the exact CSS size of that viewport
 *   #/play/<id>?vp=...&theme=...                    P4: interactive version of the same widgets (PlayRoute, R2/p4-lanes.md §4), excluded from screenshot diffing
 *   #/live/<id>?vp=...&theme=...[&interactive]      P5: real container tree + fake relay (LiveRoute, plan P5.2), L2 screenshot diffing
 * Also ports replica's useReady (fonts ready + two rAF frames) and ErrorBoundary (leaves [data-render-error] on render error), moved to ./stage as of P4.
 * Design screens are always static (P4 contract): stage wraps the whole screen in PiStaticProvider, widgets skip Radix and are non-interactive, L1 pixels unchanged.
 * Chapter sections, component catalog, and token pages from the replica gallery are not ported.
 */

// ------------------------------------------------------------------ Routing (hash, without react-router)

type Route =
  | { kind: "index" }
  | { kind: "pi"; id: string; vp: string | null; theme: string | null }
  | { kind: "play"; id: string; vp: string | null; theme: string | null }
  | { kind: "live"; id: string; vp: string | null; theme: string | null; interactive: boolean }
  | { kind: "usage"; vp: string | null; theme: string | null; fixture: string | null; usage: string | null; metric: string | null; view: string | null }
  | { kind: "p11"; surface: "sidebar" | "sidebar-mobile"; query: string; vp: string | null }
  | { kind: "not-found"; hash: string }

function parseHash(rawHash: string): Route {
  const hash = rawHash.replace(/^#/, "")
  const [pathPart, query = ""] = hash.split("?")
  const params = new URLSearchParams(query)
  const parts = pathPart
    .split("/")
    .filter(Boolean)
    .map((p) => decodeURIComponent(p))
  if (parts.length === 0) return { kind: "index" }
  if (parts[0] === "pi") {
    if (parts.length === 1) return { kind: "index" }
    // P11 unified sidebar / mobile dual-mode preview: `#/pi/sidebar?...`, `#/pi/sidebar-mobile?...` (dev-only iframe host)
    if (parts.length === 2 && (parts[1] === "sidebar" || parts[1] === "sidebar-mobile")) {
      return { kind: "p11", surface: parts[1], query, vp: params.get("vp") }
    }
    // P10 "Usage activity" mode H full-window preview: `#/pi/usage-activity?fixture=&usage=&theme=&vp=&metric=&view=`
    if (parts.length === 2 && parts[1] === "usage-activity") {
      return {
        kind: "usage",
        vp: params.get("vp"),
        theme: params.get("theme"),
        fixture: params.get("fixture"),
        usage: params.get("usage"),
        metric: params.get("metric"),
        view: params.get("view"),
      }
    }
    if (parts.length === 2) return { kind: "pi", id: parts[1], vp: params.get("vp"), theme: params.get("theme") }
  }
  if (parts[0] === "play" && parts.length === 2) return { kind: "play", id: parts[1], vp: params.get("vp"), theme: params.get("theme") }
  if (parts[0] === "live" && parts.length === 2) {
    return { kind: "live", id: parts[1], vp: params.get("vp"), theme: params.get("theme"), interactive: params.has("interactive") }
  }
  return { kind: "not-found", hash: rawHash }
}

function subscribeHash(cb: () => void) {
  window.addEventListener("hashchange", cb)
  return () => window.removeEventListener("hashchange", cb)
}

function useHash() {
  return useSyncExternalStore(subscribeHash, () => window.location.hash)
}

const href = {
  piIndex: () => "#/pi",
  pi: (id: string, vp: string, theme: string) => `#/pi/${encodeURIComponent(id)}?vp=${vp}&theme=${theme}`,
}

// ------------------------------------------------------------------ Stage

const THEME_LABEL: Record<PiTheme, string> = { light: "Light", dark: "Dark" }

function PiMessage({ kind, children }: { kind: "missing" | "bad-param"; children: ReactNode }) {
  return (
    <div
      data-pi-missing={kind === "missing" ? "" : undefined}
      data-pi-bad-param={kind === "bad-param" ? "" : undefined}
      className="p-8 text-(--cw-text-2)"
    >
      <p className="mt-0 text-(length:--cw-text-lg) font-semibold">{children}</p>
      <p>
        <a className="text-(--cw-link) underline" href={href.piIndex()}>
          Pi-Remote Design Screen Index
        </a>
      </p>
    </div>
  )
}

/** P10: `#/pi/usage-activity` hosts the dev preview in an iframe (separate document so 420px media queries follow the iframe viewport) */
function UsageActivityRoute({ route }: { route: Extract<Route, { kind: "usage" }> }) {
  const [ready, setReady] = useState(false)
  const inner = new URLSearchParams()
  for (const key of ["fixture", "usage", "theme", "metric", "view"] as const) {
    const value = route[key]
    if (value) inner.set(key, value)
  }
  const params = usagePreviewParamsOf(inner)
  const [width, height] = params.vp.split("x").map(Number)
  return (
    <div
      data-pi-usage-route=""
      data-pi-ready={ready ? "" : undefined}
      style={{ position: "relative", width, height, overflow: "hidden", background: params.theme === "light" ? "#f6f4f1" : "#0e0e10" }}
    >
      <iframe
        title="P10 usage-activity dev preview"
        src={`/src/pi/dev/usage/dev-preview.html?${inner.toString()}`}
        onLoad={() => setReady(true)}
        style={{ width: "100%", height: "100%", border: 0, display: "block" }}
      />
    </div>
  )
}

/** P11: `#/pi/sidebar` / `#/pi/sidebar-mobile` hosts the dev preview in an iframe (separate document so media queries and viewport match) */
function P11PreviewRoute({ route }: { route: Extract<Route, { kind: "p11" }> }) {
  const [ready, setReady] = useState(false)
  const base = route.surface === "sidebar" ? "/src/pi/dev/sidebar/dev-preview.html" : "/src/pi/dev/sidebar/mobile-dev-preview.html"
  const fallbackVp = route.surface === "sidebar" ? "1440x900" : "390x844"
  const vp = route.vp && /^\d{3,4}x\d{3,4}$/.test(route.vp) ? route.vp : fallbackVp
  const [width, height] = vp.split("x").map(Number)
  const src = `${base}?${route.query}`
  return (
    <div data-pi-p11-route="" data-pi-p11-surface={route.surface} data-pi-ready={ready ? "" : undefined} style={{ width, height, overflow: "hidden", background: "#101012" }}>
      <iframe title={`P11 ${route.surface} dev preview`} src={src} onLoad={() => setReady(true)} style={{ width: "100%", height: "100%", border: 0, display: "block" }} />
    </div>
  )
}

/**
 * #/pi/<id>?vp=...&theme=...: stage anchored at top-left (0,0) at the exact CSS size of the viewport, clipping overflow (also acts as the containing block for fixed descendants).
 * Sets data-pi-ready once fonts are ready (awaited by screenshot scripts; also sets data-frame-ready like replica).
 * Theme and --cw-pi-* variables are also attached to <html> (data-pi-theme / data-pi-layout) so portaled overlays can read them.
 */
function PiStageRoute({ id, vp, theme }: { id: string; vp: string | null; theme: string | null }) {
  const s = findPiScreen(id)
  const viewport = (vp ?? "1440x900") as PiStageSize
  const layout = piLayoutOf(viewport)
  const th = (theme ?? "light") as PiTheme
  const ok = !!s && (PI_VIEWPORTS as string[]).includes(viewport) && (PI_THEMES as string[]).includes(th)
  const keyboard = ok && !!s?.meta.keyboard && layout === "phone"
  const ready = useReady()
  useStageHtml(ok, viewport, th, keyboard)

  if (!s) return <PiMessage kind="missing">No Pi-Remote design screen with id "{id}"</PiMessage>
  if (!ok) {
    return (
      <PiMessage kind="bad-param">
        {id}: invalid params (vp = {PI_VIEWPORTS.join(" | ")}; theme = {PI_THEMES.join(" | ")})
      </PiMessage>
    )
  }
  const size = PI_STAGE[viewport]
  const { Component: Screen } = s
  return (
    <div
      data-pi-stage={id}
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
      <ErrorBoundary where={`pi:${id}`}>
        <PiStaticProvider>
          <Screen viewport={layout} theme={th} keyboard={keyboard} />
        </PiStaticProvider>
      </ErrorBoundary>
      {keyboard ? <KeyboardPlaceholder viewport={viewport} theme={th} /> : null}
    </div>
  )
}

// ------------------------------------------------------------------ Index

function ScreenLinks({ s }: { s: RegisteredPiScreen }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {PI_VIEWPORTS.map((vp) =>
        s.meta.themes.map((th) => (
          <a
            key={`${vp}/${th}`}
            data-gallery-pi-link={`${s.meta.id}/${vp}/${th}`}
            className="text-(--cw-link) underline"
            href={href.pi(s.meta.id, vp, th)}
          >
            {vp.replace("x", "×")} · {THEME_LABEL[th]}
          </a>
        )),
      )}
    </div>
  )
}

/** #/pi: grouped by area with one link per viewport × theme; dev screens (path segments starting with _) are also listed and labeled "Dev screen" */
function PiIndex() {
  const main = piScreens.filter((s) => !s.meta.hidden).length
  const dev = piScreens.length - main
  return (
    <div data-pi-index="" className="min-h-screen bg-(--cw-bg) text-(--cw-text)">
      <header className="sticky top-0 z-10 flex flex-wrap items-baseline gap-x-6 gap-y-2 border-b border-(--cw-divider) bg-(--cw-bg) px-8 py-3">
        <h1 className="m-0 text-(length:--cw-text-xl) font-semibold">Pi-Remote Design Screens (Dev Gallery)</h1>
        <div className="ml-auto text-(length:--cw-text-sm) text-(--cw-text-3)">
          {main} screens + {dev} dev screens · route #/pi/&lt;id&gt;?vp=1440x900|390x844&amp;theme=light|dark
        </div>
      </header>
      <p
        data-pi-stage-note=""
        className="m-0 border-b border-(--cw-divider) bg-(--cw-chip-bg) px-8 py-2 text-(length:--cw-text-sm) text-(--cw-text-2)"
      >
        Diff stage is fixed at <span className="font-mono">1440×900</span> / <span className="font-mono">390×844</span> (design spec CSS pixels),{" "}
        <strong>not responsive product UI</strong>; when the window is larger the stage is centered and the surrounding whitespace is stage backdrop. The product UI is responsive — open
        <a className="mx-1 text-(--cw-link) underline" href="/index.html">index.html</a>(dev server <span className="font-mono">/</span>).
      </p>
      <main className="px-8 py-6">
        {piErrors.length ? (
          <div data-gallery-pi-errors="" className="mb-4 rounded-md border border-yellow-300 bg-yellow-50 p-3 text-(length:--cw-text-sm)">
            <p className="m-0 font-semibold">{piErrors.length} registration error(s)</p>
            <ul className="mb-0">
              {piErrors.map((e, i) => (
                <li key={i}>
                  <span className="font-mono">{e.where}</span>: {e.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="flex flex-col gap-6">
          {PI_AREAS.map((area) => {
            const rows = piScreens.filter((s) => s.meta.area === area)
            return (
              <div key={area} data-gallery-pi-area={area}>
                <h3 className="mt-0 mb-2 text-(length:--cw-text-md) font-semibold text-(--cw-text-3)">
                  Area {area} · {rows.filter((s) => !s.meta.hidden).length} screens
                </h3>
                {rows.length === 0 ? (
                  <p className="m-0 text-(length:--cw-text-sm) text-(--cw-text-3)">No screens yet</p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-3 p-0">
                    {rows.map((s) => (
                      <li key={s.meta.id} data-gallery-pi-screen={s.meta.id} className="grid grid-cols-[minmax(0,18rem)_1fr] gap-x-6">
                        <div>
                          <div className="text-(length:--cw-text-base) font-medium">{s.meta.title}</div>
                          <div className="font-mono text-(length:--cw-text-sm) text-(--cw-text-3)">
                            {s.meta.id}
                            {s.meta.keyboard ? " · keyboard" : ""}
                            {s.meta.hidden ? " · dev screen (not counted in 32)" : ""}
                          </div>
                        </div>
                        <div className="text-(length:--cw-text-md)">
                          <ScreenLinks s={s} />
                          {s.meta.states.length ? (
                            <p className="mt-1 mb-0 text-(length:--cw-text-sm) text-(--cw-text-2)">States: {s.meta.states.join(", ")}</p>
                          ) : null}
                          {s.meta.notes ? <p className="mt-1 mb-0 text-(length:--cw-text-sm) text-(--cw-text-3)">{s.meta.notes}</p> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )
          })}
        </div>
      </main>
    </div>
  )
}

/** Gallery root component: routes by hash to the index or an individual design screen */
export function PiGallery() {
  const route = parseHash(useHash())
  switch (route.kind) {
    case "index":
      return <PiIndex />
    case "pi":
      return (
        <PiDevStageFrame vp={route.vp} key={`${route.id}?${route.vp}&${route.theme}`}>
          <PiStageRoute id={route.id} vp={route.vp} theme={route.theme} />
        </PiDevStageFrame>
      )
    case "p11":
      return <P11PreviewRoute route={route} />
    case "usage":
      return <UsageActivityRoute route={route} />
    case "play":
      return (
        <PiDevStageFrame vp={route.vp} key={`${route.id}?${route.vp}&${route.theme}`}>
          <PlayRoute id={route.id} vp={route.vp} theme={route.theme} />
        </PiDevStageFrame>
      )
    case "live":
      if (route.vp === "device") {
        return <LiveRoute key={`${route.id}?${route.vp}&${route.theme}&${route.interactive}`} id={route.id} vp={route.vp} theme={route.theme} interactive={route.interactive} />
      }
      return (
        <PiDevStageFrame vp={route.vp} key={`live:${route.id}?${route.vp}`}>
          <LiveRoute id={route.id} vp={route.vp} theme={route.theme} interactive={route.interactive} />
        </PiDevStageFrame>
      )
    default:
      return (
        <div className="p-8">
          Unknown route {route.hash}.{" "}
          <a className="underline" href={href.piIndex()}>
            Back to index
          </a>
        </div>
      )
  }
}
