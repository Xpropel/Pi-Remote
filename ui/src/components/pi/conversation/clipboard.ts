import { nativeCopyText } from "../../../platform/android.ts"

/**
 * Copy text to clipboard (P5.4: code block copy button and reply "Copy reply" action write directly to clipboard; P4 handoff).
 * Native Android App tries Capacitor Clipboard first; Web uses navigator.clipboard in secure contexts and falls back to execCommand("copy") on LAN http or file://.
 */
export async function piCopyText(text: string): Promise<boolean> {
  if (!text) return false
  const nativeOk = await nativeCopyText(text)
  if (nativeOk !== null) return nativeOk
  try {
    if (typeof window !== "undefined" && window.isSecureContext && typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // No clipboard permission or blocked by user-gesture policy; fall back to synchronous execCommand.
  }
  if (typeof document === "undefined" || !document.body) return false
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const ta = document.createElement("textarea")
  try {
    ta.value = text
    ta.setAttribute("aria-hidden", "true")
    ta.style.position = "fixed"
    ta.style.left = "-9999px"
    ta.style.top = "0"
    ta.style.opacity = "0"
    ta.style.pointerEvents = "none"
    document.body.appendChild(ta)
    ta.focus({ preventScroll: true })
    ta.select()
    ta.setSelectionRange(0, ta.value.length)
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    ta.remove()
    try {
      prevFocus?.focus?.({ preventScroll: true })
    } catch {
      // ignore focus restoration failure
    }
  }
}

/** "Copied" ✓ feedback duration (ms). */
export const PI_COPIED_MS = 1500
