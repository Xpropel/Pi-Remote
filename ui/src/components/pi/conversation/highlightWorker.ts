import { highlightToLines, loadShiki } from "../../../pi/model/highlight.ts"

// Source code never leaves the page's origin. Only structured text tokens
// cross the worker boundary, with the original request's local identifier.
self.onmessage = async ({ data }: MessageEvent<{ id: number; code: string; lang: string }>) => {
  const { id, code, lang } = data
  try {
    await loadShiki()
  } catch {
    self.postMessage({ id, lines: null, unsupported: true })
    return
  }
  self.postMessage({ id, lines: await highlightToLines(code, lang) })
}
