import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "react"

type Dismiss = () => void
type Register = (dismiss: Dismiss) => () => void

/** The product shell owns browser history. Standalone previews keep the
 * same controls without adding entries to the host page. */
export const MobileLayerContext = createContext<Register | null>(null)

export function useMobileLayers() {
  const [layers, setLayers] = useState<readonly Dismiss[]>([])
  const register = useCallback<Register>(dismiss => {
    setLayers(current => [...current, dismiss])
    return () => setLayers(current => current.filter(layer => layer !== dismiss))
  }, [])
  return { layers, register }
}

/** Register once per open layer, independent of streamed updates or a
 * changing callback identity. Returning from a menu keeps its parent open. */
export function useMobileLayer(open: boolean, dismiss: Dismiss) {
  const register = useContext(MobileLayerContext)
  const latest = useRef(dismiss)
  useLayoutEffect(() => { latest.current = dismiss }, [dismiss])
  useLayoutEffect(() => {
    if (open && register) return register(() => latest.current())
  }, [open, register])
}
