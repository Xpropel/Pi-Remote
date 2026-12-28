import { isAndroidNative, isIosNative, nativeSaveFile, nativeShareFile, type NativeSaveFileInput } from "./android.ts"

type SaveResult = { ok: false; reason?: "decode" | "storage" } | { ok: true; path?: string; shared?: boolean }

/** Trigger the browser handoff during the original click. Delayed revocation
 * lets the browser consume the URL, even after the dialog has closed. */
function downloadBlob(blob: Blob, name: string): boolean {
  const link = document.createElement("a")
  const url = URL.createObjectURL(blob)
  try {
    link.href = url
    link.download = name
    link.rel = "noopener"
    link.hidden = true
    document.body.appendChild(link)
    link.click()
    return true
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
}

/** Native WebViews cannot fetch a blob URL created by the renderer.
 * A rejected native operation ends this attempt. Only an explicit click
 * may retry it. A share sheet opening offers no confirmed storage path. */
export async function saveDownload(input: NativeSaveFileInput): Promise<SaveResult> {
  try {
    if (isAndroidNative()) {
      const result = await nativeSaveFile(input)
      return result?.saved === true ? { ok: true, path: result.relativePath } : { ok: false, reason: "storage" }
    }
    if (isIosNative()) {
      const result = await nativeShareFile(input)
      return result.handled && result.ok ? { ok: true, shared: true } : { ok: false }
    }
    if (input.encoding === "utf8") {
      return { ok: downloadBlob(new Blob([input.data], { type: `${input.mimeType};charset=utf-8` }), input.name) }
    }
    let decoded: string
    try { decoded = atob(input.data) } catch { return { ok: false, reason: "decode" } }
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    return { ok: downloadBlob(new Blob([bytes], { type: input.mimeType }), input.name) }
  } catch {
    return { ok: false }
  }
}

/** A generated PNG is already a browser Blob. Convert it to bridge
 * data only in native shells. An aborted reader must free the button. */
export async function savePng(blob: Blob, name: string): Promise<SaveResult> {
  if (!blob.size) return { ok: false }
  try {
    if (!isAndroidNative() && !isIosNative()) return { ok: downloadBlob(blob, name) }
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const value = reader.result
        const prefix = "data:image/png;base64,"
        if (typeof value === "string" && value.startsWith(prefix) && value.length > prefix.length) {
          resolve(value.slice(prefix.length))
        } else reject(new Error("Missing PNG data"))
      }
      reader.onabort = reader.onerror = () => reject(reader.error ?? new Error("Image read interrupted"))
      reader.readAsDataURL(blob)
    })
    return await saveDownload({ name, mimeType: "image/png", encoding: "base64", data })
  } catch {
    return { ok: false }
  }
}
