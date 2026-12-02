/**
 * Cross-platform tactile feedback bridge for Android / iOS Capacitor Apps & mobile browsers.
 *
 * - Prefers Capacitor Haptics plugin when available on Android/iOS native builds.
 * - Falls back gently to `navigator.vibrate` on Android WebView / mobile browsers when supported.
 * - Automatically no-ops on desktop browsers or when `prefers-reduced-motion` is active.
 */

type CapacitorHapticsPlugin = {
  impact?: (options: { style?: "LIGHT" | "MEDIUM" | "HEAVY" }) => Promise<void> | void
  selectionStart?: () => Promise<void> | void
  selectionChanged?: () => Promise<void> | void
  selectionEnd?: () => Promise<void> | void
  notification?: (options: { type?: "SUCCESS" | "WARNING" | "ERROR" }) => Promise<void> | void
}

type AndroidPiHapticsPlugin = {
  selection?: () => Promise<void> | void
  impact?: (options: { style?: "LIGHT" | "MEDIUM" | "HEAVY" }) => Promise<void> | void
  notification?: (options: { type?: "SUCCESS" | "WARNING" | "ERROR" }) => Promise<void> | void
}

let selectionPrimed = false
let selectionVisListenerAttached = false

function ensureSelectionResetOnBackground(): void {
  if (selectionVisListenerAttached || typeof document === "undefined") return
  selectionVisListenerAttached = true
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") selectionPrimed = false
  })
}

function getAndroidPiHaptics(): AndroidPiHapticsPlugin | null {
  if (typeof window === "undefined") return null
  const cap = (window as unknown as { Capacitor?: { Plugins?: { PiHaptics?: AndroidPiHapticsPlugin } } }).Capacitor
  const plugin = cap?.Plugins?.PiHaptics
  return plugin && typeof plugin === "object" ? plugin : null
}

function getCapacitorHaptics(): CapacitorHapticsPlugin | null {
  if (typeof window === "undefined") return null
  const cap = (window as unknown as { Capacitor?: { Plugins?: { Haptics?: CapacitorHapticsPlugin } } }).Capacitor
  const plugin = cap?.Plugins?.Haptics
  return plugin && typeof plugin === "object" ? plugin : null
}

function isReducedMotionPreferred(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  } catch {
    return false
  }
}

function tryVibrate(pattern: number | number[]): void {
  if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return
  try {
    navigator.vibrate(pattern)
  } catch {
    /* ignore restricted vibration calls */
  }
}

/** Ultra-light selection tick: Segmented Control, model select, tag chips. */
export function hapticSelection(): void {
  if (isReducedMotionPreferred()) return
  const piHaptics = getAndroidPiHaptics()
  if (piHaptics?.selection) {
    try {
      void piHaptics.selection()
      return
    } catch {
      /* fall through */
    }
  }
  const plugin = getCapacitorHaptics()
  if (plugin?.selectionChanged) {
    try {
      // On iOS/Android Capacitor Haptics, `selectionChanged()` is a no-op until `selectionStart()`
      // primes the session. Prime once per active foreground session.
      if (plugin.selectionStart && !selectionPrimed) {
        selectionPrimed = true
        ensureSelectionResetOnBackground()
        void Promise.resolve(plugin.selectionStart())
          .then(() => plugin.selectionChanged?.())
          .catch(() => {
            selectionPrimed = false
          })
      } else {
        void plugin.selectionChanged()
      }
      return
    } catch {
      selectionPrimed = false
      /* fall through */
    }
  }
  tryVibrate(6)
}

/** Subtle physical impact: send message, switch device, open drawer, start hold-confirm. */
export function hapticImpact(style: "light" | "medium" = "light"): void {
  if (isReducedMotionPreferred()) return
  const piHaptics = getAndroidPiHaptics()
  if (piHaptics?.impact) {
    try {
      void piHaptics.impact({ style: style === "medium" ? "MEDIUM" : "LIGHT" })
      return
    } catch {
      /* fall through */
    }
  }
  const plugin = getCapacitorHaptics()
  if (plugin?.impact) {
    try {
      void plugin.impact({ style: style === "medium" ? "MEDIUM" : "LIGHT" })
      return
    } catch {
      /* fall through */
    }
  }
  tryVibrate(style === "medium" ? 16 : 10)
}

/** Distinct notification feedback for success / warning / error outcomes. */
export function hapticNotification(kind: "success" | "warning" | "error"): void {
  if (isReducedMotionPreferred()) return
  const piHaptics = getAndroidPiHaptics()
  if (piHaptics?.notification) {
    try {
      void piHaptics.notification({ type: kind.toUpperCase() as "SUCCESS" | "WARNING" | "ERROR" })
      return
    } catch {
      /* fall through */
    }
  }
  const plugin = getCapacitorHaptics()
  if (plugin?.notification) {
    try {
      void plugin.notification({ type: kind.toUpperCase() as "SUCCESS" | "WARNING" | "ERROR" })
      return
    } catch {
      /* fall through */
    }
  }
  if (kind === "success") tryVibrate([10, 40, 14])
  else if (kind === "warning") tryVibrate([14, 30, 14])
  else tryVibrate([20, 35, 20, 35, 24])
}

export const hapticSuccess = () => hapticNotification("success")
export const hapticWarning = () => hapticNotification("warning")
export const hapticError = () => hapticNotification("error")
