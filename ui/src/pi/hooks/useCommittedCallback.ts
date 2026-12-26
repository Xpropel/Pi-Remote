import { useCallback, useLayoutEffect, useRef } from "react"

/** Let a delayed completion reach only the currently mounted control.
 * A concurrent render must not redirect work before it commits. */
export function useCommittedCallback<Args extends unknown[]>(callback: (...args: Args) => void) {
  const current = useRef<typeof callback | null>(null)
  useLayoutEffect(() => {
    current.current = callback
    return () => { current.current = null }
  }, [callback])
  return useCallback((...args: Args) => { current.current?.(...args) }, [])
}
