import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { t } from "../../../i18n/index.ts"
import type { ModelsData } from "../../../relay/data/contract.generated.ts"
import { extendCatalog, type ComputerModels, type ModelTarget } from "../../../relay/data/computerModels.ts"
import { deviceErrorText, errorCode } from "../../../relay/devices.ts"
import { useSettings } from "../useSettings.ts"
import { settingsSessionKey } from "./useSettingsOperationTarget.ts"

export type CatalogSource = { client: ComputerModels; target: ModelTarget; version: number }
type Pages = ModelsData<"models.providers" | "models.list">
type PageRequest = { signal: AbortSignal; query?: string; cursor?: string }
type PageReader<T extends Pages> = (source: CatalogSource, page: PageRequest) => Promise<T>
type PageState<T extends Pages> = {
  scope: object
  phase: "loading" | "ready" | "error"
  data?: T
  error?: string
}

export function useComputerModels(): CatalogSource | null {
  const { p: { relay } } = useSettings()
  const client = relay.models
  const id = relay.selectedDeviceId
  const owner = settingsSessionKey(relay)
  const active = !!id && relay.authed && relay.browserOnline && !!relay.selectedDevice?.online && !relay.selectedDevice.roomOnly
  const version = useSyncExternalStore(
    useCallback(listener => active ? client.observe(changed => { if (changed === id) listener() }) : () => {}, [client, active, id]),
    () => active ? client.version(id) : 0,
    () => 0,
  )
  // Refresh results in place on a new catalog revision. Disconnects and
  // account or device changes also retire the chooser's target.
  const connected = version !== 0
  const computer = useMemo(() => id && connected ? { client, target: { deviceId: id, owner } } : null,
    [client, id, owner, connected])
  return useMemo(() => computer && { ...computer, version }, [computer, version])
}

/** One query owns its exact filter and page sequence. Retiring an editor,
 * changing computers or typing a new filter withdraws stale reads. */
function useCatalogPage<T extends Pages>(source: CatalogSource | null, read: PageReader<T>) {
  const [text, setText] = useState("")
  const query = text.trim()
  const [attempt, setAttempt] = useState(0)
  const scope = useMemo(() => source && { source, query, read, attempt }, [source, query, read, attempt])
  const [result, setResult] = useState<PageState<T>>()
  const state = result?.scope === scope ? result : null
  const current = useRef<typeof scope>(null)
  const pending = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    current.current = scope
    return () => {
      current.current = null
      pending.current?.abort()
      pending.current = null
    }
  }, [scope])

  const load = useCallback(async (request: NonNullable<typeof scope>, before?: T) => {
    if (request !== current.current || pending.current) return
    const operation = new AbortController()
    pending.current = operation
    const { signal } = operation
    const { source, read, query } = request
    if (before) setResult({ scope: request, phase: "loading", data: before })
    try {
      const page = await read(source, {
        signal, ...(query && { query }), ...(before?.nextCursor && { cursor: before.nextCursor }),
      })
      if (signal.aborted || current.current !== request) return
      const data = before ? extendCatalog(before, page) : page
      setResult({ scope: request, phase: "ready", data })
    } catch (error) {
      if (signal.aborted || current.current !== request) return
      const changed = errorCode(error) === "stale_cursor"
      setResult({
        scope: request, phase: "error", data: changed ? undefined : before,
        error: changed ? t("The model catalog changed. Refresh before continuing.") : deviceErrorText(error),
      })
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }, [])

  useEffect(() => {
    if (!scope) return
    const timer = window.setTimeout(() => { void load(scope) }, scope.query ? 220 : 0)
    return () => window.clearTimeout(timer)
  }, [scope, load])
  const reload = () => setAttempt(n => n + 1)
  const more = () => {
    if (scope && state?.data?.nextCursor && state.phase !== "loading") void load(scope, state.data)
  }
  return {
    text, setText, reload, more,
    loading: !!scope && (!state || state.phase === "loading"),
    error: state?.error, page: state?.data,
    retry: state?.data?.nextCursor ? more : reload,
  }
}

const readProviders: PageReader<ModelsData<"models.providers">> = ({ client, target }, { signal, ...filter }) =>
  client.providers(target, { ...filter, limit: 50 }, { signal })

export function useProviderPage(source: CatalogSource | null) {
  return useCatalogPage(source, readProviders)
}

/** Omitting the provider opens the default picker. Only available
 * choices belong there. Explicit provider pages also include definitions. */
export function useModelPage(source: CatalogSource | null, provider?: string) {
  const read = useCallback<PageReader<ModelsData<"models.list">>>(({ client, target }, { signal, ...filter }) =>
    client.list(target, { ...filter, limit: 50, ...(provider ? { provider } : { availableOnly: true }) }, { signal }),
  [provider])
  return useCatalogPage(source, read)
}
