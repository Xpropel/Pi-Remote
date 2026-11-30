/**
 * Native Android bridge (Capacitor v7) with zero-overhead no-op fallbacks on
 * standard Web browsers and Node test environments.
 *
 * All `@capacitor/*` plugins are lazily imported only when running inside the
 * native Android shell (`isNativeApp()`), keeping the desktop/mobile Web
 * bootstrap fast and completely decoupled from native runtime globals.
 */
import { isAndroidNative, isNativeApp } from "../relay/relayEndpoint.ts"

export type AndroidBackAction =
  | "close-menu"
  | "close-sheet"
  | "close-dialog"
  | "close-palette"
  | "close-search"
  | "close-pair"
  | "close-settings"
  | "close-subview"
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
  if (state.hasPane) return "close-pane"
  if (state.isPhone && !state.deviceHub && state.phonePage === "chat") return "back-to-list"
  return "exit"
}

export { isAndroidNative, isNativeApp }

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

/** Sync Android native status bar background and light/dark icons with the active theme. */
export async function nativeSyncStatusBar(theme: "light" | "dark"): Promise<void> {
  if (!isNativeApp()) return
  try {
    const { StatusBar, Style } = await import("@capacitor/status-bar")
    await StatusBar.setOverlaysWebView({ overlay: false })
    await StatusBar.setStyle({ style: theme === "dark" ? Style.Dark : Style.Light })
    if (isAndroidNative()) {
      await StatusBar.setBackgroundColor({ color: theme === "dark" ? "#161617" : "#F7F7F7" })
    }
  } catch {
    /* ignore unsupported environments */
  }
}

/** Light haptic tap for mobile PTY accessory keys on Android. */
export async function nativeHapticTap(): Promise<void> {
  if (!isNativeApp()) return
  try {
    const { Haptics, ImpactStyle } = await import("@capacitor/haptics")
    await Haptics.impact({ style: ImpactStyle.Light })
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
          smallIcon: "ic_stat_pi",
        },
      ],
    })
    return true
  } catch {
    return false
  }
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
  let lastRootBackAt = 0
  const handles: Array<{ remove: () => Promise<void> }> = []

  void (async () => {
    try {
      const { App } = await import("@capacitor/app")
      if (disposed) return

      const backHandle = await App.addListener("backButton", () => {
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
      })
      if (disposed) {
        void backHandle.remove()
        return
      }
      handles.push(backHandle)

      if (handlers.onResume) {
        const stateHandle = await App.addListener("appStateChange", ({ isActive }) => {
          if (isActive) handlers.onResume?.()
        })
        if (disposed) {
          void stateHandle.remove()
          return
        }
        handles.push(stateHandle)
      }

      if (handlers.onDeepLink) {
        const urlHandle = await App.addListener("appUrlOpen", ({ url }) => {
          if (url) handlers.onDeepLink?.(url)
        })
        if (disposed) {
          void urlHandle.remove()
          return
        }
        handles.push(urlHandle)

        const launch = await App.getLaunchUrl()
        if (!disposed && launch?.url) {
          handlers.onDeepLink(launch.url)
        }
      }
    } catch {
      /* ignore plugin init failure */
    }
  })()

  return () => {
    disposed = true
    for (const h of handles) {
      void h.remove().catch(() => {})
    }
    handles.length = 0
  }
}
