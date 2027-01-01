import { useMemo, useSyncExternalStore } from "react"
import { sttConfigStore } from "@/relay/stt"

const empty = () => null

/** A disabled reader has no credentials and never sees the previous login's configuration. */
export function useSttConfig(relayUrl?: string | null, token?: string | null) {
  const store = useMemo(() => sttConfigStore(relayUrl, token), [relayUrl, token])
  return useSyncExternalStore(store.subscribe, store.snapshot, empty)
}
