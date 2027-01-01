import { nativeCopyText } from "../../../platform/android.ts"

/**
 * Copy text to clipboard (P5.4: code block copy button and reply "Copy reply" action write directly to clipboard; P4 handoff).
 * Native Android App tries Capacitor Clipboard first; Web uses navigator.clipboard in secure contexts and falls back to execCommand("copy") on LAN http or file://.
 */
export async function piCopyText(text: string, currentSelection?: () => boolean): Promise<boolean> {
  if (!text) return false
  const nativeOk = await nativeCopyText(text)
  if (nativeOk !== null) return nativeOk
  if (currentSelection && !currentSelection()) return false
  try {
    if (typeof window !== "undefined" && window.isSecureContext && typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // No clipboard permission or blocked by user-gesture policy; fall back to synchronous execCommand.
  }
  if (typeof document === "undefined" || !document.body) return false
  if (currentSelection) {
    // A permission prompt may have outlived the selected reply. Copy
    // directly from the still-active range, never by moving it to a
    // temporary editor that would replace the user's selection.
    if (!currentSelection()) return false
    let copied = false
    const write = (event: ClipboardEvent) => {
      event.preventDefault()
      if (!event.clipboardData || !currentSelection()) return
      event.clipboardData.setData("text/plain", text)
      copied = true
    }
    document.addEventListener("copy", write, { once: true })
    try {
      return document.execCommand("copy") && copied
    } catch {
      return false
    } finally {
      document.removeEventListener("copy", write)
    }
  }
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
