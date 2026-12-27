/**
 * Cross-platform window metrics bridge (`PiWindowMetrics`) for phones, tablets,
 * foldables, and dual-screen devices.
 *
 * Strictly honors `tablet/SHARED-CONTRACT.md` §3:
 *   - Native plugin name: `PiWindowMetrics`
 *   - Method: `getMetrics(): Promise<WindowMetricsSnapshot>`
 *   - Event: `windowMetricsChange` (throttled <= 60Hz)
 *   - Seamless Web/PWA/Node fallback via `innerWidth`/`innerHeight`,
 *     `visualViewport`, Viewport Segments API, and `matchMedia` with zero throws.
 */
import { isAndroidNative, isIosNative } from "../relay/relayEndpoint.ts"

export type WindowPosture = "flat" | "half-opened"
export type FoldOrientation = "vertical" | "horizontal"
export type WindowOcclusion = "none" | "full"
export type WindowMode = "full" | "split" | "slide-over" | "stage-manager" | "freeform" | "dex"
export type WindowPlatform = "ios" | "android" | "web"
export type WindowDeviceClass = "phone" | "tablet" | "foldable" | "desktop"

export interface FoldSegmentRect {
  x: number
  y: number
  width: number
  height: number
}

export interface FoldingFeatureInfo {
  bounds: FoldSegmentRect
  isSeparating: boolean
  orientation: FoldOrientation
  state: WindowPosture
  occlusionType: WindowOcclusion
}

export interface WindowMetricsSnapshot {
  platform: WindowPlatform
  deviceClass: WindowDeviceClass
  width: number
  height: number
  windowMode: WindowMode
  foldingFeatures: FoldingFeatureInfo[]
  hardwareKeyboardConnected: boolean
  keyboardInsetBottom: number
}

export const PI_WINDOW_METRICS_PLUGIN_NAME = "PiWindowMetrics"
export const WINDOW_METRICS_CHANGE_EVENT = "windowMetricsChange"

const VALID_PLATFORMS = new Set<WindowPlatform>(["ios", "android", "web"])
const VALID_DEVICE_CLASSES = new Set<WindowDeviceClass>(["phone", "tablet", "foldable", "desktop"])
const VALID_WINDOW_MODES = new Set<WindowMode>(["full", "split", "slide-over", "stage-manager", "freeform", "dex"])
const VALID_POSTURES = new Set<WindowPosture>(["flat", "half-opened"])
const VALID_ORIENTATIONS = new Set<FoldOrientation>(["vertical", "horizontal"])
const VALID_OCCLUSIONS = new Set<WindowOcclusion>(["none", "full"])

export interface PiWindowMetricsListenerHandle {
  remove: () => void | Promise<void>
}

export interface PiWindowMetricsNativePlugin {
  getMetrics(): Promise<unknown>
  addListener?(
    eventName: typeof WINDOW_METRICS_CHANGE_EVENT,
    listener: (payload: unknown) => void,
  ): Promise<PiWindowMetricsListenerHandle> | PiWindowMetricsListenerHandle
}

type SegmentLike = {
  x?: number
  y?: number
  left?: number
  top?: number
  width?: number
  height?: number
}

interface MediaQueryLike {
  matches: boolean
  addEventListener?(type: "change", listener: () => void): void
  removeEventListener?(type: "change", listener: () => void): void
}

interface WindowMetricsGlobalLike {
  innerWidth?: number
  innerHeight?: number
  visualViewport?: {
    height?: number
    offsetTop?: number
    segments?: readonly SegmentLike[] | null
    addEventListener?(type: "resize" | "scroll", listener: () => void): void
    removeEventListener?(type: "resize" | "scroll", listener: () => void): void
  } | null
  document?: {
    hidden?: boolean
    addEventListener?(type: "visibilitychange", listener: () => void): void
    removeEventListener?(type: "visibilitychange", listener: () => void): void
  }
  getWindowSegments?: () => readonly SegmentLike[] | null
  matchMedia?(query: string): MediaQueryLike
  addEventListener?(type: "resize" | "orientationchange" | "pagehide" | "pageshow", listener: () => void): void
  removeEventListener?(type: "resize" | "orientationchange" | "pagehide" | "pageshow", listener: () => void): void
  requestAnimationFrame?(cb: () => void): number
  cancelAnimationFrame?(id: number): void
  Capacitor?: {
    Plugins?: Record<string, unknown>
  }
}

function finiteNonNegative(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
}

function finiteRoundedPx(value: unknown, fallback = 0): number {
  return Math.round(finiteNonNegative(value, fallback))
}

function rectOf(value: unknown): FoldSegmentRect | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Record<string, unknown>
  const x = finiteNonNegative(raw.x, NaN)
  const y = finiteNonNegative(raw.y, NaN)
  const width = finiteNonNegative(raw.width, NaN)
  const height = finiteNonNegative(raw.height, NaN)
  if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(width) || Number.isNaN(height)) return null
  return { x, y, width, height }
}

/** Validate and normalize a single `FoldingFeatureInfo` entry; returns null when malformed. */
export function sanitizeFoldingFeature(value: unknown): FoldingFeatureInfo | null {
  if (!value || typeof value !== "object") return null
  const raw = value as Record<string, unknown>
  const bounds = rectOf(raw.bounds)
  if (!bounds) return null
  const orientation = VALID_ORIENTATIONS.has(raw.orientation as FoldOrientation)
    ? (raw.orientation as FoldOrientation)
    : null
  const state = VALID_POSTURES.has(raw.state as WindowPosture)
    ? (raw.state as WindowPosture)
    : null
  if (!orientation || !state) return null
  const occlusionType = VALID_OCCLUSIONS.has(raw.occlusionType as WindowOcclusion)
    ? (raw.occlusionType as WindowOcclusion)
    : "none"
  return {
    bounds,
    isSeparating: raw.isSeparating === true,
    orientation,
    state,
    occlusionType,
  }
}

/** Validate and normalize an untrusted native or web snapshot into a safe `WindowMetricsSnapshot`. */
export function sanitizeWindowMetricsSnapshot(
  raw: unknown,
  fallback: WindowMetricsSnapshot,
): WindowMetricsSnapshot {
  if (!raw || typeof raw !== "object") return fallback
  const obj = raw as Record<string, unknown>
  const platform = VALID_PLATFORMS.has(obj.platform as WindowPlatform)
    ? (obj.platform as WindowPlatform)
    : fallback.platform
  const deviceClass = VALID_DEVICE_CLASSES.has(obj.deviceClass as WindowDeviceClass)
    ? (obj.deviceClass as WindowDeviceClass)
    : fallback.deviceClass
  const width = finiteRoundedPx(obj.width, fallback.width)
  const height = finiteRoundedPx(obj.height, fallback.height)
  const windowMode = VALID_WINDOW_MODES.has(obj.windowMode as WindowMode)
    ? (obj.windowMode as WindowMode)
    : fallback.windowMode
  const foldingFeatures: FoldingFeatureInfo[] = []
  if (Array.isArray(obj.foldingFeatures)) {
    for (const item of obj.foldingFeatures) {
      const feature = sanitizeFoldingFeature(item)
      if (feature) foldingFeatures.push(feature)
    }
  }
  const hardwareKeyboardConnected =
    typeof obj.hardwareKeyboardConnected === "boolean"
      ? obj.hardwareKeyboardConnected
      : fallback.hardwareKeyboardConnected
  const keyboardInsetBottom = finiteRoundedPx(obj.keyboardInsetBottom, fallback.keyboardInsetBottom)
  return {
    platform,
    deviceClass,
    width,
    height,
    windowMode,
    foldingFeatures,
    hardwareKeyboardConnected,
    keyboardInsetBottom,
  }
}

/** Detect current runtime platform label (`ios` | `android` | `web`). */
export function detectWindowPlatform(): WindowPlatform {
  if (isIosNative()) return "ios"
  if (isAndroidNative()) return "android"
  return "web"
}

/** Derive `FoldingFeatureInfo[]` from CSS Viewport Segments (`visualViewport.segments` / `getWindowSegments()`). */
export function inferWebFoldingFeatures(
  segments: readonly SegmentLike[] | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): FoldingFeatureInfo[] {
  if (!Array.isArray(segments) || segments.length < 2) return []
  const normalize = (seg: SegmentLike): FoldSegmentRect | null => {
    if (!seg || typeof seg !== "object") return null
    const x = typeof seg.x === "number" ? seg.x : seg.left
    const y = typeof seg.y === "number" ? seg.y : seg.top
    const width = seg.width
    const height = seg.height
    if (
      typeof x !== "number" || !Number.isFinite(x) ||
      typeof y !== "number" || !Number.isFinite(y) ||
      typeof width !== "number" || !Number.isFinite(width) || width <= 0 ||
      typeof height !== "number" || !Number.isFinite(height) || height <= 0
    ) {
      return null
    }
    return { x, y, width, height }
  }
  const first = normalize(segments[0])
  const second = normalize(segments[1])
  if (!first || !second) return []

  const verticalSplit = second.x >= first.x + first.width - 1 || first.x >= second.x + second.width - 1
  if (verticalSplit) {
    const [left, right] = first.x <= second.x ? [first, second] : [second, first]
    const hingeX = left.x + left.width
    const hingeWidth = Math.max(0, right.x - hingeX)
    return [
      {
        bounds: { x: hingeX, y: 0, width: hingeWidth, height: Math.max(0, viewportHeight) },
        isSeparating: true,
        orientation: "vertical",
        state: "flat",
        occlusionType: hingeWidth > 0 ? "full" : "none",
      },
    ]
  }

  const horizontalSplit = second.y >= first.y + first.height - 1 || first.y >= second.y + second.height - 1
  if (horizontalSplit) {
    const [top, bottom] = first.y <= second.y ? [first, second] : [second, first]
    const hingeY = top.y + top.height
    const hingeHeight = Math.max(0, bottom.y - hingeY)
    return [
      {
        bounds: { x: 0, y: hingeY, width: Math.max(0, viewportWidth), height: hingeHeight },
        isSeparating: true,
        orientation: "horizontal",
        state: "half-opened",
        occlusionType: hingeHeight > 0 ? "full" : "none",
      },
    ]
  }

  return []
}

/** Heuristic device-class fallback when no native `PiWindowMetrics` plugin is registered. */
export function inferWebDeviceClass(
  width: number,
  height: number,
  platform: WindowPlatform,
  hasFinePointer: boolean,
  hasFoldingFeature: boolean,
): WindowDeviceClass {
  if (hasFoldingFeature) return "foldable"
  if (platform === "web" && hasFinePointer && Math.max(width, height) >= 1024) return "desktop"
  return Math.min(width, height) >= 600 || Math.max(width, height) >= 1000 ? "tablet" : "phone"
}

function defaultGlobal(): WindowMetricsGlobalLike | null {
  return typeof window === "undefined" ? null : (window as unknown as WindowMetricsGlobalLike)
}

function matchMediaSafe(win: WindowMetricsGlobalLike | null, query: string): boolean {
  try {
    return Boolean(win?.matchMedia?.(query)?.matches)
  } catch {
    return false
  }
}

/** Synchronous Web/PWA/Node snapshot fallback (never throws). */
export function readWebWindowMetricsSnapshot(
  win: WindowMetricsGlobalLike | null = defaultGlobal(),
  platform: WindowPlatform = detectWindowPlatform(),
): WindowMetricsSnapshot {
  const width = finiteRoundedPx(win?.innerWidth, 1280)
  const height = finiteRoundedPx(win?.innerHeight, 800)
  let foldingFeatures: FoldingFeatureInfo[] = []
  try {
    const segments = win?.visualViewport?.segments ?? win?.getWindowSegments?.()
    foldingFeatures = inferWebFoldingFeatures(segments, width, height)
  } catch {
    // Some WebViews expose the experimental API but reject the call.
  }
  const hasFinePointer = matchMediaSafe(win, "(any-pointer: fine)")
  const hasHover = matchMediaSafe(win, "(hover: hover)")
  const vvHeight = finiteNonNegative(win?.visualViewport?.height, height)
  const vvOffsetTop = finiteNonNegative(win?.visualViewport?.offsetTop, 0)
  const keyboardInsetBottom = Math.max(0, Math.round(height - vvHeight - vvOffsetTop))
  return {
    platform,
    deviceClass: inferWebDeviceClass(width, height, platform, hasFinePointer && hasHover, foldingFeatures.length > 0),
    width,
    height,
    windowMode: "full",
    foldingFeatures,
    hardwareKeyboardConnected: hasFinePointer && hasHover && platform !== "web",
    keyboardInsetBottom,
  }
}

/** Resolve the native Capacitor `PiWindowMetrics` plugin if registered, otherwise null. */
export function getPiWindowMetricsPlugin(
  win: WindowMetricsGlobalLike | null = defaultGlobal(),
): PiWindowMetricsNativePlugin | null {
  const candidate = win?.Capacitor?.Plugins?.[PI_WINDOW_METRICS_PLUGIN_NAME]
  if (!candidate || typeof candidate !== "object") return null
  if (typeof (candidate as { getMetrics?: unknown }).getMetrics !== "function") return null
  return candidate as PiWindowMetricsNativePlugin
}

function sameRect(a: FoldSegmentRect, b: FoldSegmentRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function sameFeature(a: FoldingFeatureInfo, b: FoldingFeatureInfo): boolean {
  return (
    a.isSeparating === b.isSeparating &&
    a.orientation === b.orientation &&
    a.state === b.state &&
    a.occlusionType === b.occlusionType &&
    sameRect(a.bounds, b.bounds)
  )
}

/** Value equality check used to suppress redundant renders and DOM writes. */
export function windowMetricsEqual(a: WindowMetricsSnapshot, b: WindowMetricsSnapshot): boolean {
  if (a === b) return true
  if (
    a.platform !== b.platform ||
    a.deviceClass !== b.deviceClass ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.windowMode !== b.windowMode ||
    a.hardwareKeyboardConnected !== b.hardwareKeyboardConnected ||
    a.keyboardInsetBottom !== b.keyboardInsetBottom ||
    a.foldingFeatures.length !== b.foldingFeatures.length
  ) {
    return false
  }
  for (let i = 0; i < a.foldingFeatures.length; i += 1) {
    if (!sameFeature(a.foldingFeatures[i], b.foldingFeatures[i])) return false
  }
  return true
}

/** Fetch the latest metrics snapshot (prefers native `PiWindowMetrics`, falls back cleanly to Web). */
export async function getWindowMetrics(
  win: WindowMetricsGlobalLike | null = defaultGlobal(),
): Promise<WindowMetricsSnapshot> {
  const fallback = readWebWindowMetricsSnapshot(win)
  const plugin = getPiWindowMetricsPlugin(win)
  if (!plugin) return fallback
  try {
    const raw = await plugin.getMetrics()
    return sanitizeWindowMetricsSnapshot(raw, fallback)
  } catch {
    return fallback
  }
}

const WEB_MEDIA_QUERIES = [
  "(any-pointer: fine)",
  "(hover: hover)",
  "(horizontal-viewport-segments: 2)",
  "(vertical-viewport-segments: 2)",
] as const

export interface SubscribeWindowMetricsOptions {
  /** Override global window object (for isolated tests). */
  win?: WindowMetricsGlobalLike | null
  /** Whether to immediately fetch an initial snapshot (default true). */
  emitInitial?: boolean
}

/**
 * Subscribe to `windowMetricsChange` (native Capacitor plugin) plus Web viewport,
 * Viewport Segments, and pointer capability changes. Coalesces bursts via rAF (`<= 60Hz`).
 * Returns an idempotent unsubscribe callback.
 */
export function subscribeWindowMetrics(
  listener: (snapshot: WindowMetricsSnapshot) => void,
  options: SubscribeWindowMetricsOptions = {},
): () => void {
  const win = options.win === undefined ? defaultGlobal() : options.win
  const plugin = getPiWindowMetricsPlugin(win)
  let disposed = false
  let pageHidden = false
  let paused = !!win?.document?.hidden
  let last: WindowMetricsSnapshot | null = null
  let rafId: number | null = null
  let nativeHandle: PiWindowMetricsListenerHandle | null = null
  let nativeRead = 0
  let hasNativeSnapshot = false
  let webRevision = 0
  let pendingNative: { value: object; webRevision: number } | null = null

  const emit = (next: WindowMetricsSnapshot) => {
    if (disposed || (last && windowMetricsEqual(last, next))) return
    last = next
    listener(next)
  }

  // Coalesce the measurements themselves. A viewport event can arrive
  // after a native fold, keyboard or split change in the same frame.
  const flush = () => {
    rafId = null
    if (disposed || paused) return
    if (pendingNative) {
      const pending = pendingNative
      pendingNative = null
      const web = readWebWindowMetricsSnapshot(win)
      const next = sanitizeWindowMetricsSnapshot(pending.value, web)
      hasNativeSnapshot = true
      emit(pending.webRevision !== webRevision ? { ...next, width: web.width, height: web.height } : next)
    } else if (hasNativeSnapshot && last) {
      // Between native events, only the WebView's dimensions can change.
      const width = finiteRoundedPx(win?.innerWidth, last.width)
      const height = finiteRoundedPx(win?.innerHeight, last.height)
      if (width !== last.width || height !== last.height) emit({ ...last, width, height })
    } else {
      emit(readWebWindowMetricsSnapshot(win))
    }
  }

  const schedule = () => {
    if (disposed || paused || rafId !== null) return
    if (typeof win?.requestAnimationFrame === "function") rafId = win.requestAnimationFrame(flush)
    else flush()
  }
  const cancelFrame = () => {
    if (rafId !== null) win?.cancelAnimationFrame?.(rafId)
    rafId = null
  }
  const onWebChange = () => {
    webRevision++
    schedule()
  }
  const onNativeChange = (raw: unknown, boundsAtRead: number) => {
    if (disposed || !raw || typeof raw !== "object") return
    // Retire an older getMetrics() even if it resolves before this frame.
    nativeRead++
    pendingNative = { value: raw, webRevision: boundsAtRead }
    schedule()
  }
  const readNative = async () => {
    if (!plugin || paused) return
    const request = ++nativeRead
    const boundsAtRead = webRevision
    try {
      const raw = await plugin.getMetrics()
      if (request === nativeRead) onNativeChange(raw, boundsAtRead)
    } catch {
      // The browser fallback stays live if a bridge method is unavailable.
    }
  }
  const listenNative = async () => {
    if (!plugin?.addListener) return
    try {
      const handle = await plugin.addListener(WINDOW_METRICS_CHANGE_EVENT, value => onNativeChange(value, webRevision))
      if (disposed) await handle.remove()
      else nativeHandle = handle
    } catch {
      // Registration can fail independently of getMetrics().
    }
  }

  const visibility = () => {
    const inactive = pageHidden || !!win?.document?.hidden
    if (disposed || paused === inactive) return
    paused = inactive
    if (paused) {
      nativeRead++
      cancelFrame()
      return
    }
    // Recover events missed while the activity or page was suspended.
    if (!pendingNative) void readNative()
    schedule()
  }
  const hide = () => { pageHidden = true; visibility() }
  const show = () => { pageHidden = false; visibility() }

  if (options.emitInitial !== false) emit(readWebWindowMetricsSnapshot(win))
  void readNative()
  void listenNative()
  win?.document?.addEventListener?.("visibilitychange", visibility)
  win?.addEventListener?.("pagehide", hide)
  win?.addEventListener?.("pageshow", show)
  win?.addEventListener?.("resize", onWebChange)
  win?.addEventListener?.("orientationchange", onWebChange)
  win?.visualViewport?.addEventListener?.("resize", onWebChange)
  win?.visualViewport?.addEventListener?.("scroll", onWebChange)

  const mediaCleanup: Array<() => void> = []
  if (typeof win?.matchMedia === "function") {
    for (const query of WEB_MEDIA_QUERIES) {
      try {
        const mq = win.matchMedia(query)
        if (typeof mq?.addEventListener === "function") {
          mq.addEventListener("change", onWebChange)
          mediaCleanup.push(() => mq.removeEventListener?.("change", onWebChange))
        }
      } catch {
        // Ignore unsupported media queries.
      }
    }
  }

  return () => {
    if (disposed) return
    disposed = true
    pendingNative = null
    cancelFrame()
    if (nativeHandle) {
      const handle = nativeHandle
      nativeHandle = null
      void Promise.resolve().then(() => handle.remove()).catch(() => undefined)
    }
    win?.document?.removeEventListener?.("visibilitychange", visibility)
    win?.removeEventListener?.("pagehide", hide)
    win?.removeEventListener?.("pageshow", show)
    win?.removeEventListener?.("resize", onWebChange)
    win?.removeEventListener?.("orientationchange", onWebChange)
    win?.visualViewport?.removeEventListener?.("resize", onWebChange)
    win?.visualViewport?.removeEventListener?.("scroll", onWebChange)
    for (const off of mediaCleanup) off()
  }
}
