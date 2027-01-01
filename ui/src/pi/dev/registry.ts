import type { ComponentType } from "react"
import type { PiTheme, PiLayout, PiStageSize } from "@/components/pi/shared/viewport"

/**
 * Dev gallery screen registry (plan P2.4, D6, D7). Merged and rewritten from replica's src/app/registry/pi.ts (types, glob)
 * and piScreens.ts (validation, sorting); used only by gallery.html -> dev/main.tsx, excluded from prod builds. Conventions: R/pi/shell-changes.md §3–§4.
 *
 * Each directory pairs its _catalog.ts entries with <id>.tsx default components.
 * Keeping metadata out of the component modules preserves React Fast Refresh.
 * Paths containing an underscore-prefixed segment are dev-only screens, still
 * registered and routable. Files such as _frame.tsx are shared helpers.
 *
 * Route: #/pi/<screen-id>?vp=1440x900|390x844&theme=light|dark
 */

export type { PiTheme, PiLayout, PiStageSize }

/** Design area: a = shell & lists, b = transcript & right pane, c = composer, menus, dialogs, settings */
export type PiArea = "a" | "b" | "c"

/** One entry in a screen directory’s _catalog.ts. */
export interface PiScreenMeta {
  /** = filename (without .tsx), also used for route and screenshot filenames: alphanumeric joined by single - or _ (no --) */
  id: string
  area: PiArea
  /** Screen title shown in the gallery */
  title: string
  /** Themes to capture; defaults to ["light"]; include "dark" to emit --dark screenshots */
  themes?: PiTheme[]
  /** true: overlays a neutral on-screen keyboard placeholder (~336px, estimated) at the bottom of the 390×844 stage and sets --cw-pi-keyboard-h */
  keyboard?: boolean
  /** Design states covered by this screen (e.g. "S0", "P-08 keyboard open" from design.md): listed in the gallery and script summary only; creates no extra routes or screenshots */
  states?: string[]
  /** Notes: corresponding design IDs, inferred behaviors, etc., shown in the gallery */
  notes?: string
}

/** Props passed to a screen's default-export component */
export interface PiScreenProps {
  viewport: PiLayout
  theme: PiTheme
  keyboard: boolean
}

export interface PiScreenModule {
  default: ComponentType<PiScreenProps>
}

/** Registered meta with defaults populated (entry in window.__PI_GALLERY__.screens) */
export interface PiScreenInfo extends PiScreenMeta {
  themes: PiTheme[]
  keyboard: boolean
  states: string[]
  /** Path relative to src/pi/dev/screens/, e.g. "a/login.tsx" */
  file: string
  /** Path contains an underscore-prefixed segment (dev screen, excluded from the 32-screen count) */
  hidden: boolean
}

export interface PiGalleryProblem {
  where: string
  message: string
}

/** window.__PI_GALLERY__: lets R2/tools/ui-pi-shots.mjs and similar scripts enumerate screens */
export interface PiGalleryExpose {
  screens: PiScreenInfo[]
  /** Problems found during registration (console.warn only); non-empty fails the screenshot script */
  errors: PiGalleryProblem[]
  /** Render errors caught by ErrorBoundary (also console.error'd and marked with [data-render-error]) */
  renderErrors: PiGalleryProblem[]
}

declare global {
  interface Window {
    __PI_GALLERY__?: PiGalleryExpose
  }
}

export const PI_AREAS: readonly PiArea[] = ["a", "b", "c"]
export const PI_VIEWPORTS: readonly PiStageSize[] = ["1440x900", "390x844"]
export const PI_THEMES: readonly PiTheme[] = ["light", "dark"]

/** Stage: CSS dimensions and safe areas. 47 / 34 on 390×844 are iPhone 12–15 portrait status bar and Home indicator insets (estimated) */
export const PI_STAGE: Record<PiStageSize, { width: number; height: number; safeTop: number; safeBottom: number }> = {
  "1440x900": { width: 1440, height: 900, safeTop: 0, safeBottom: 0 },
  "390x844": { width: 390, height: 844, safeTop: 47, safeBottom: 34 },
}

/** On-screen keyboard placeholder height (estimated: iPhone portrait system keyboard with suggestion bar is ~336pt including Home indicator area) */
export const PI_KEYBOARD_H = 336

export interface RegisteredPiScreen {
  meta: PiScreenInfo
  Component: ComponentType<PiScreenProps>
}

const modules = import.meta.glob<PiScreenModule>("./screens/**/*.tsx", { eager: true })
const catalogs = import.meta.glob<PiScreenMeta[]>("./screens/**/_catalog.ts", { eager: true, import: "default" })

/** Registration problems: console.warn only (dev/main.tsx); screenshot script reads window.__PI_GALLERY__.errors to fail */
export const piErrors: PiGalleryProblem[] = []

const NAME_RE = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/
const list: RegisteredPiScreen[] = []

const metadata = new Map<string, PiScreenMeta>()
for (const [catalog, entries] of Object.entries(catalogs)) {
  const where = catalog.replace(/^\.\//, "src/pi/dev/")
  for (const entry of entries) {
    const file = catalog.slice(0, -"_catalog.ts".length) + entry.id + ".tsx"
    if (!Object.hasOwn(modules, file)) {
      piErrors.push({ where, message: `No screen component for "${entry.id}" in this directory` })
    } else if (metadata.has(file)) {
      piErrors.push({ where, message: `Duplicate catalog entry for "${entry.id}"` })
    } else {
      metadata.set(file, entry)
    }
  }
}

for (const [file, mod] of Object.entries(modules)) {
  const rel = file.replace(/^\.\/screens\//, "")
  const segments = rel.split("/")
  const hidden = segments.some((s) => s.startsWith("_"))
  const dirArea = segments.length > 1 && (PI_AREAS as string[]).includes(segments[0]) ? (segments[0] as PiArea) : null
  const where = `src/pi/dev/screens/${rel}`
  const err = (message: string) => piErrors.push({ where, message })
  const filename = segments[segments.length - 1]
  const meta = metadata.get(file)
  if (!meta) {
    if (!filename.startsWith("_")) err("Add this screen to the adjacent _catalog.ts or prefix the helper filename with _")
    continue
  }
  if (typeof mod.default !== "function") {
    err("Missing `export default function Screen(props: PiScreenProps)`")
    continue
  }
  if (!NAME_RE.test(meta.id ?? "")) err(`Screen id "${meta.id}" must be alphanumeric joined by single - or _`)
  if (!(PI_AREAS as string[]).includes(meta.area)) {
    err(`Screen area "${meta.area}" is not a / b / c`)
    continue
  }
  if (dirArea && dirArea !== meta.area) err(`Screen area "${meta.area}" does not match directory ${dirArea}/`)
  if (!dirArea && !hidden) err("Screen files must live under src/pi/dev/screens/<a|b|c>/ (area filter uses directory)")
  if (!meta.title) err("Missing screen title")
  const themes = meta.themes?.length ? [...meta.themes] : (["light"] as PiTheme[])
  for (const t of themes) if (!(PI_THEMES as string[]).includes(t)) err(`themes entry "${t}" is not light / dark`)
  if (new Set(themes).size !== themes.length) err("themes contains duplicates")
  if (list.some((x) => x.meta.id === meta.id)) {
    err(`Duplicate screen id "${meta.id}"`)
    continue
  }
  list.push({
    meta: { ...meta, themes, states: meta.states ? [...meta.states] : [], keyboard: !!meta.keyboard, file: rel, hidden },
    Component: mod.default,
  })
}

list.sort((a, b) => a.meta.area.localeCompare(b.meta.area) || a.meta.id.localeCompare(b.meta.id))

export const piScreens = list

export function findPiScreen(id: string) {
  return list.find((s) => s.meta.id === id)
}

export function piGalleryExpose(): PiGalleryExpose {
  return { screens: list.map((s) => s.meta), errors: [...piErrors], renderErrors: [] }
}
