import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { t, tpl } from "../../i18n/index.ts"
import type { NativeSaveFileInput } from "../../platform/android.ts"
import { saveDownload } from "../../platform/download.ts"

type Notify = (text: string, tone?: "bad") => void
type DownloadState = { token: symbol; busy?: boolean; error?: string; savedTo?: string }

/** Only the preview currently under review can change its status. A late
 * response from another format or an earlier session must not re-enable
 * the new download button, even if their filenames happen to match. */
export function useDownload(input: NativeSaveFileInput | null, notify?: Notify, source: unknown = input) {
  // Status must not retain an old file or transcript.
  const current = useMemo(() => ({ input, source, token: Symbol() }), [input, source])
  const pending = useRef<symbol | null>(null)
  const [state, setState] = useState<DownloadState>()
  useLayoutEffect(() => () => { pending.current = null }, [current])

  const result = state?.token === current.token ? state : undefined
  const download = async () => {
    const { token, input } = current
    if (!input || pending.current === token) return
    pending.current = token
    setState({ token, busy: true })
    const saved = await saveDownload(input)
    if (pending.current !== token) return
    pending.current = null
    if (!saved.ok) {
      const error = saved.reason === "decode" ? t("Download failed: error decoding file contents")
        : saved.reason === "storage" ? t("Download failed: could not save to device Downloads")
        : t("Unable to download export file")
      setState({ token, error })
      notify?.(error, "bad")
    } else {
      const savedTo = saved.path ? tpl`Saved to Downloads: ${saved.path}` : undefined
      setState({ token, savedTo })
      if (savedTo) notify?.(savedTo)
    }
  }
  return {
    downloading: !!result?.busy,
    error: result?.error,
    savedTo: result?.savedTo,
    onDownload: input ? () => void download() : undefined,
  }
}

export function useSessionDownload(source: unknown, name: string, text?: string, mimeType = "text/plain") {
  const input = useMemo(() => text ? { name, data: text, encoding: "utf8" as const, mimeType } : null, [name, text, mimeType])
  return useDownload(input, undefined, source)
}
