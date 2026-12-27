/** A suspended WebView can still report a visible document. The existing
 * Capacitor listener supplies the native signal for the whole app. */
let nativeActive = true
const changes = new EventTarget()

export function setNativeAppActive(active: boolean) {
  if (active === nativeActive) return
  nativeActive = active
  changes.dispatchEvent(new Event("change"))
}

export interface VisibilityHost {
  document?: {
    hidden?: boolean
    visibilityState?: string
    addEventListener?(type: "visibilitychange", listener: () => void): void
    removeEventListener?(type: "visibilitychange", listener: () => void): void
  }
  addEventListener?(type: "pagehide" | "pageshow", listener: () => void): void
  removeEventListener?(type: "pagehide" | "pageshow", listener: () => void): void
}

/** Publish once on subscribe and again only when all visibility signals
 * agree the app can resume, or any one of them suspends it. */
export function watchAppVisibility(
  listener: (visible: boolean) => void,
  host: VisibilityHost | null = typeof window === "undefined" ? null : window,
) {
  const doc = host?.document
  let pageHidden = false
  let visible: boolean | undefined
  const update = () => {
    const next = nativeActive && !pageHidden && !doc?.hidden && doc?.visibilityState !== "hidden"
    if (visible === next) return
    visible = next
    listener(next)
  }
  const hide = () => { pageHidden = true; update() }
  const show = () => { pageHidden = false; update() }
  changes.addEventListener("change", update)
  doc?.addEventListener?.("visibilitychange", update)
  host?.addEventListener?.("pagehide", hide)
  host?.addEventListener?.("pageshow", show)
  update()
  return () => {
    changes.removeEventListener("change", update)
    doc?.removeEventListener?.("visibilitychange", update)
    host?.removeEventListener?.("pagehide", hide)
    host?.removeEventListener?.("pageshow", show)
  }
}
