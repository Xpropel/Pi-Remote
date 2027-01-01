/**
 * Native mobile bridge (Capacitor v7 — Android & iOS) with zero-overhead no-op
 * fallbacks on standard Web browsers and Node test environments.
 *
 * All `@capacitor/*` plugins are lazily imported only when running inside the
 * native mobile shell (`isNativeApp()`), keeping the desktop/mobile Web
 * bootstrap fast and completely decoupled from native runtime globals.
 */
import { isAndroidNative, isIosNative, isNativeApp } from "../relay/relayEndpoint.ts"
import { setNativeAppActive } from "./appVisibility.ts"

export type AndroidBackAction =
  | "close-menu"
  | "close-sheet"
  | "close-dialog"
  | "close-palette"
  | "close-search"
  | "close-pair"
  | "close-settings"
  | "close-subview"
  | "close-overlay-pane"
  | "close-overlay-sidebar"
  | "close-pane"
  | "back-to-list"
  | "exit"

export interface AndroidBackState {
  hasPairEntry: boolean
  hasMenu: boolean
  hasSheet: boolean
  hasDialog: boolean
  paletteOpen: boolean
  hasSearch: boolean
  view: "session" | "new" | "settings" | "inbox"
  hasPane: boolean
  hasTabletOverlayPane?: boolean
  hasTabletOverlaySidebar?: boolean
  deviceHub: boolean
  phonePage: "list" | "chat"
  isPhone: boolean
}

/**
 * Pure priority stack for the Android system Back gesture / button.
 * Always peels off the topmost overlay/sub-view before stepping back from a
 * chat to the session list, and only returns `"exit"` when already at root.
 */
export function resolveAndroidBackAction(state: AndroidBackState): AndroidBackAction {
  if (state.hasPairEntry) return "close-pair"
  if (state.hasMenu) return "close-menu"
  if (state.hasSheet) return "close-sheet"
  if (state.hasDialog) return "close-dialog"
  if (state.paletteOpen) return "close-palette"
  if (state.hasSearch) return "close-search"
  if (state.view === "settings") return "close-settings"
  if (state.view === "new" || state.view === "inbox") return "close-subview"
  if (state.hasTabletOverlayPane) return "close-overlay-pane"
  if (state.hasTabletOverlaySidebar) return "close-overlay-sidebar"
  if (state.hasPane) return "close-pane"
  if (state.isPhone && !state.deviceHub && state.phonePage === "chat") return "back-to-list"
  return "exit"
}

/** Guard list row swipe-to-archive against accidental S Pen / stylus taps & drags. */
export function shouldSuppressPenSwipe(pointerType: string | null | undefined): boolean {
  return pointerType === "pen"
}

export type DeXShortcutAction =
  | "palette"
  | "new-session"
  | "toggle-sidebar"
  | "toggle-pane"
  | "tab-1"
  | "tab-2"
  | "tab-3"
  | "tab-4"
  | "abort"
  | "escape"

/**
 * Pure hardware-keyboard shortcut mapper for Samsung DeX and Android tablets
 * (`Ctrl+K`, `Ctrl+N`, `Ctrl+B`, `Ctrl+\`, `Ctrl+1..4`, `Ctrl+.`, `Esc`).
 */
export function resolveDeXShortcut(ev: {
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  key: string
}): DeXShortcutAction | null {
  if (ev.altKey) return null
  if (ev.key === "Escape") return "escape"
  if (!ev.ctrlKey && !ev.metaKey) return null
  const k = ev.key.toLowerCase()
  if (k === "k") return "palette"
  if (k === "n") return "new-session"
  if (k === "b") return "toggle-sidebar"
  if (ev.key === "\\") return "toggle-pane"
  if (k === "1") return "tab-1"
  if (k === "2") return "tab-2"
  if (k === "3") return "tab-3"
  if (k === "4") return "tab-4"
  if (ev.key === ".") return "abort"
  return null
}

export { isAndroidNative, isIosNative, isNativeApp }

export interface NativeSaveFileInput {
  name: string
  mimeType: string
  encoding: "utf8" | "base64"
  data: string
}

export interface NativeSaveFileResult {
  saved: boolean
  displayName?: string
  relativePath?: string
}

interface PiFileSaverBridge {
  saveFile(options: NativeSaveFileInput): Promise<NativeSaveFileResult>
}

let fileSaverLoad: Promise<PiFileSaverBridge | null> | undefined

function getFileSaverPlugin(): Promise<PiFileSaverBridge | null> {
  if (!isAndroidNative()) return Promise.resolve(null)
  // Different exports can start while the first dynamic import is pending.
  // Share registration, while each request still has its own result.
  return fileSaverLoad ??= import("@capacitor/core")
    .then(({ registerPlugin }) => {
      const raw = registerPlugin<PiFileSaverBridge>("PiFileSaver")
      // Do not return a raw Capacitor proxy from a promise (then lookup).
      return { saveFile: (options: NativeSaveFileInput) => raw.saveFile(options) }
    })
    .catch(() => {
      fileSaverLoad = undefined
      return null
    })
}

/**
 * Save a file into Android's public Download/Pi-Remote/ folder via native MediaStore.
 * Returns null on Web/iOS so callers fall back to browser Blob `<a download>`.
 */
export async function nativeSaveFile(input: NativeSaveFileInput): Promise<NativeSaveFileResult | null> {
  if (!isAndroidNative()) return null
  const plugin = await getFileSaverPlugin()
  if (!plugin) return null
  try {
    return await plugin.saveFile(input)
  } catch {
    return { saved: false }
  }
}

/** Copy text via native Android Clipboard when running in Capacitor; returns null on Web. */
export async function nativeCopyText(text: string): Promise<boolean | null> {
  if (!isNativeApp() || !text) return null
  try {
    const { Clipboard } = await import("@capacitor/clipboard")
    await Clipboard.write({ string: text })
    return true
  } catch {
    return false
  }
}

/** Read text via native Android Clipboard when running in Capacitor; returns null on Web or empty. */
export async function nativeReadClipboardText(): Promise<string | null> {
  if (!isNativeApp()) return null
  try {
    const { Clipboard } = await import("@capacitor/clipboard")
    const result = await Clipboard.read()
    return typeof result?.value === "string" ? result.value : ""
  } catch {
    return null
  }
}

/**
 * Export / share a file natively on iOS via `UIActivityViewController` (Save to Files / AirDrop / Open In),
 * because iOS WKWebView silently ignores `<a href="blob:..." download>` clicks under `capacitor://localhost`.
 * Returns `{ handled: false, ok: false }` on Web and Android so callers fall back to standard Blob downloads.
 */
export async function nativeShareFile(input: {
  name: string
  data: string
  encoding: "utf8" | "base64"
  mimeType?: string
}): Promise<{ handled: boolean; ok: boolean; error?: string }> {
  if (!isIosNative()) return { handled: false, ok: false }
  try {
    const cap = (globalThis as { Capacitor?: { Plugins?: { PiFileShare?: { shareFile?: (opts: unknown) => Promise<{ ok?: boolean; error?: string }> } } } }).Capacitor
    const plugin = cap?.Plugins?.PiFileShare
    if (!plugin?.shareFile) return { handled: false, ok: false }
    const res = await plugin.shareFile({
      name: input.name,
      data: input.data,
      encoding: input.encoding,
      mimeType: input.mimeType || "",
    })
    return { handled: true, ok: res?.ok === true, error: res?.error }
  } catch (err) {
    return { handled: true, ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Pick an image from iOS Photos via `PHPickerViewController` (zero camera/library permission prompt)
 * and decode any QR code inside it using Apple's native `Vision` framework.
 * Returns `{ handled: false, ok: false }` on Web and Android so callers use `<input type="file">`.
 */
export async function nativePickAndScanQrPhoto(): Promise<{
  handled: boolean
  ok: boolean
  text?: string
  cancelled?: boolean
  notFound?: boolean
  error?: string
}> {
  if (!isIosNative()) return { handled: false, ok: false }
  try {
    const cap = (
      globalThis as {
        Capacitor?: {
          Plugins?: {
            PiQrPhoto?: {
              pickAndScanQr?: () => Promise<{
                ok?: boolean
                text?: string
                cancelled?: boolean
                notFound?: boolean
                error?: string
              }>
            }
          }
        }
      }
    ).Capacitor
    const plugin = cap?.Plugins?.PiQrPhoto
    if (!plugin?.pickAndScanQr) return { handled: false, ok: false }
    const res = await plugin.pickAndScanQr()
    return {
      handled: true,
      ok: res?.ok === true && typeof res.text === "string" && res.text.trim().length > 0,
      text: typeof res?.text === "string" ? res.text.trim() : undefined,
      cancelled: res?.cancelled === true,
      notFound: res?.notFound === true,
      error: res?.error,
    }
  } catch (err) {
    return { handled: true, ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

let statusBarRevision = 0

async function syncAndroidCanvas(theme: "light" | "dark") {
  const cap = (
    globalThis as {
      Capacitor?: { Plugins?: { PiSystemUi?: { setTheme?: (opts: { theme: "light" | "dark" }) => Promise<void> | void } } }
    }
  ).Capacitor
  await cap?.Plugins?.PiSystemUi?.setTheme?.({ theme })
}

async function syncNativeBars(theme: "light" | "dark", revision: number) {
  const { StatusBar, Style } = await import("@capacitor/status-bar")
  if (revision !== statusBarRevision) return
  if (isAndroidNative()) {
    // Android queues these in order on the UI thread. An unsupported or slow
    // overlay reply must not block styling or trigger stale writes later.
    await Promise.allSettled([
      StatusBar.setOverlaysWebView({ overlay: false }),
      StatusBar.setStyle({ style: theme === "dark" ? Style.Dark : Style.Light }),
      StatusBar.setBackgroundColor({ color: theme === "dark" ? "#111111" : "#F5F6F8" }),
    ])
  } else if (isIosNative()) {
    await StatusBar.setOverlaysWebView({ overlay: true })
    if (revision !== statusBarRevision) return
    await StatusBar.setStyle({ style: theme === "dark" ? Style.Dark : Style.Light })
    const { Keyboard, KeyboardStyle } = await import("@capacitor/keyboard")
    if (revision !== statusBarRevision) return
    await Keyboard.setStyle({ style: theme === "dark" ? KeyboardStyle.Dark : KeyboardStyle.Light })
  }
}

/** Sync native status bar (and iOS keyboard theme) with the active light/dark theme. */
export async function nativeSyncStatusBar(theme: "light" | "dark"): Promise<void> {
  if (!isNativeApp()) return
  // The Android edge-to-edge canvas is available even without the StatusBar plugin.
  await Promise.allSettled([
    syncNativeBars(theme, ++statusBarRevision),
    isAndroidNative() ? syncAndroidCanvas(theme) : undefined,
  ])
}

/** Light haptic tap (ticks: segmented control, switch, QR scan, PTY key). */
export async function nativeHapticTap(): Promise<void> {
  if (!isNativeApp()) return
  try {
    if (isAndroidNative()) {
      const cap = (globalThis as { Capacitor?: { Plugins?: { PiHaptics?: { selection?: () => Promise<void> | void } } } }).Capacitor
      if (cap?.Plugins?.PiHaptics?.selection) {
        await cap.Plugins.PiHaptics.selection()
        return
      }
    }
    const { Haptics, ImpactStyle } = await import("@capacitor/haptics")
    await Haptics.impact({ style: ImpactStyle.Light })
  } catch {
    /* ignore */
  }
}

/** Medium haptic confirm (send message, approve gate, hold-to-confirm complete). */
export async function nativeHapticConfirm(): Promise<void> {
  if (!isNativeApp()) return
  try {
    if (isAndroidNative()) {
      const cap = (globalThis as { Capacitor?: { Plugins?: { PiHaptics?: { impact?: (opts: { style: string }) => Promise<void> | void } } } }).Capacitor
      if (cap?.Plugins?.PiHaptics?.impact) {
        await cap.Plugins.PiHaptics.impact({ style: "MEDIUM" })
        return
      }
    }
    const { Haptics, ImpactStyle } = await import("@capacitor/haptics")
    await Haptics.impact({ style: ImpactStyle.Medium })
  } catch {
    /* ignore */
  }
}

/** Warning / soft notification haptic (validation error, undo toast, long-press menu). */
export async function nativeHapticWarn(): Promise<void> {
  if (!isNativeApp()) return
  try {
    if (isAndroidNative()) {
      const cap = (globalThis as { Capacitor?: { Plugins?: { PiHaptics?: { notification?: (opts: { type: string }) => Promise<void> | void } } } }).Capacitor
      if (cap?.Plugins?.PiHaptics?.notification) {
        await cap.Plugins.PiHaptics.notification({ type: "WARNING" })
        return
      }
    }
    const { Haptics, NotificationType } = await import("@capacitor/haptics")
    await Haptics.notification({ type: NotificationType.Warning })
  } catch {
    /* ignore */
  }
}

let notificationPermChecked = false
let notificationPermGranted = false

function stableNotificationId(seed: string): number {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0
  }
  const positive = Math.abs(hash) % 2_000_000_000
  return positive === 0 ? 1 : positive
}

/** Request Android 13+ notification permission gracefully when the user opts in. */
export async function nativeRequestNotificationPermission(): Promise<boolean> {
  if (!isNativeApp()) return false
  try {
    const { LocalNotifications } = await import("@capacitor/local-notifications")
    const perm = await LocalNotifications.requestPermissions()
    notificationPermChecked = true
    notificationPermGranted = perm.display === "granted"
    return notificationPermGranted
  } catch {
    return false
  }
}

/** Deliver a native Android system notification (no-op on Web). */
export async function nativeFireNotification(title: string, body: string, tag: string): Promise<boolean> {
  if (!isNativeApp()) return false
  try {
    const { LocalNotifications } = await import("@capacitor/local-notifications")
    if (!notificationPermChecked) {
      const check = await LocalNotifications.checkPermissions()
      if (check.display === "granted") {
        notificationPermChecked = true
        notificationPermGranted = true
      } else {
        const req = await LocalNotifications.requestPermissions()
        notificationPermChecked = true
        notificationPermGranted = req.display === "granted"
      }
    }
    if (!notificationPermGranted) return false
    await LocalNotifications.schedule({
      notifications: [
        {
          id: stableNotificationId(tag || body),
          title: title || "Pi-Remote",
          body,
          schedule: { at: new Date(Date.now() + 50) },
          ...(isAndroidNative() ? { smallIcon: "ic_stat_pi" } : {}),
        },
      ],
    })
    return true
  } catch {
    return false
  }
}

// Capacitor can return the same launch intent for the life of the webview.
// A newer scan, explicit form edit or mode choice owns that visit. Keep only
// the eligibility bit here, never the key or URL itself.
let acceptLaunchLink = true

export function dismissNativeLaunchLink() {
  acceptLaunchLink = false
}

/**
 * Subscribe to Android hardware/gesture Back button, foreground resume, and
 * deep-link opens (`pi-remote://...`). Returns an async-safe cleanup callback.
 */
export function attachAndroidAppListeners(handlers: {
  onBack: () => boolean
  onExitWarn?: () => void
  onResume?: () => void
  onDeepLink?: (url: string) => void
}): () => void {
  if (!isNativeApp()) return () => {}
  let disposed = false
  if (!handlers.onDeepLink) dismissNativeLaunchLink()
  let readingLaunch = false
  let lastRootBackAt = 0
  const handles: Array<{ remove: () => Promise<void> }> = []
  let iosEdgeBackHandler: (() => void) | null = null

  if (isIosNative() && typeof window !== "undefined") {
    iosEdgeBackHandler = () => {
      if (!disposed) handlers.onBack()
    }
    window.addEventListener("pi:ios-edge-back", iosEdgeBackHandler)
  }

  void (async () => {
    try {
      const { App } = await import("@capacitor/app")
      if (disposed) return

      // Register independently. A slow keyboard or Back bridge must not
      // keep the listener for a freshly opened link from reaching the app.
      const keep = async (registration: Promise<{ remove: () => Promise<void> }>) => {
        try {
          const handle = await registration
          if (disposed) await handle.remove()
          else handles.push(handle)
        } catch {
          /* this plugin event is unavailable */
        }
      }

      if (handlers.onDeepLink) {
        void keep(App.addListener("appUrlOpen", ({ url }) => {
          if (disposed || !url) return
          dismissNativeLaunchLink()
          handlers.onDeepLink?.(url)
        }))
      }
      if (handlers.onResume) {
        let receivedEvent = false
        const activity = App.addListener("appStateChange", ({ isActive }) => {
          if (disposed || typeof isActive !== "boolean") return
          receivedEvent = true
          setNativeAppActive(isActive)
          if (isActive) handlers.onResume?.()
        })
        void keep(activity)
        // Capacitor doesn't replay a suspension that predates registration.
        // Seed presentation state only. A snapshot is never a reconnect event.
        void activity.then(async () => {
          if (disposed || receivedEvent) return
          const state = await App.getState()
          if (!disposed && !receivedEvent && typeof state?.isActive === "boolean") setNativeAppActive(state.isActive)
        }).catch(() => { /* an older bridge may only support events */ })
      }
      if (isAndroidNative()) {
        void keep(App.addListener("backButton", () => {
          if (disposed) return
          if (handlers.onBack()) {
            lastRootBackAt = 0
            return
          }
          const now = Date.now()
          if (now - lastRootBackAt < 2000) {
            void App.exitApp()
            return
          }
          lastRootBackAt = now
          handlers.onExitWarn?.()
        }))
      }
      if (isIosNative()) {
        void import("@capacitor/keyboard").then(({ Keyboard }) => {
          if (!disposed) return Keyboard.setAccessoryBarVisible({ isVisible: false })
        }).catch(() => {})
      }
      if (handlers.onDeepLink && acceptLaunchLink) {
        readingLaunch = true
        const launch = await App.getLaunchUrl()
        if (disposed || !acceptLaunchLink) return
        dismissNativeLaunchLink()
        if (launch?.url) handlers.onDeepLink(launch.url)
      }
    } catch {
      /* ignore plugin init failure */
    }
  })()

  return () => {
    disposed = true
    if (readingLaunch) dismissNativeLaunchLink()
    if (iosEdgeBackHandler && typeof window !== "undefined") {
      window.removeEventListener("pi:ios-edge-back", iosEdgeBackHandler)
      iosEdgeBackHandler = null
    }
    for (const h of handles) {
      void h.remove().catch(() => {})
    }
    handles.length = 0
  }
}
