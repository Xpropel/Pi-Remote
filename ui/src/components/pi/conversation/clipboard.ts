import { nativeCopyText } from "../../../platform/android.ts"

/**
 * 复制到剪贴板（P5.4：代码块复制钮、回复操作行的"复制回复"真的写剪贴板，P4 交接）。
 * 原生安卓 App 优先走 Capacitor Clipboard；Web 走安全上下文 navigator.clipboard，局域网 http、file:// 下退回 execCommand("copy")。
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
