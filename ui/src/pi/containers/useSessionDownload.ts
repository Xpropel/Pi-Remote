import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { t, tpl } from "../../i18n/index.ts"
import { saveDownload } from "../../platform/download.ts"

/** Only the export currently under review can change the dialog. A late
 * response from another format or an earlier session must not re-enable
 * the new download button, even if their filenames happen to match. */
export function useSessionDownload(source: unknown, name: string, text?: string, mimeType = "text/plain") {
  // A status contains no copy or reference to a previous transcript.
  const { token } = useMemo(() => ({ source, name, mimeType, token: Symbol() }), [source, name, mimeType])
  const pending = useRef<symbol | null>(null)
  const [result, setResult] = useState<{ token: symbol; busy?: boolean; failed?: boolean; path?: string }>()
  useLayoutEffect(() => () => { pending.current = null }, [token])

  const current = result?.token === token ? result : undefined
  const download = async () => {
    if (!text || pending.current === token) return
    pending.current = token
    setResult({ token, busy: true })
    const saved = await saveDownload({ name, data: text, encoding: "utf8", mimeType })
    if (pending.current !== token) return
    pending.current = null
    setResult(saved.ok ? { token, path: saved.path } : { token, failed: true })
  }
  return {
    downloading: !!current?.busy,
    error: current?.failed ? t("Unable to download export file") : undefined,
    savedTo: current?.path ? tpl`Saved to Downloads: ${current.path}` : undefined,
    onDownload: text ? () => void download() : undefined,
  }
}
