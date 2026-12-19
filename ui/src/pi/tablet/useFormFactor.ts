/**
 * React hook wrapping the shared `PiWindowMetrics` bridge and 6-tier form factor
 * state machine (`tablet/SHARED-CONTRACT.md` §3).
 *
 * Applies `data-pi-platform`, `data-pi-form-factor`, `data-pi-window-mode`,
 * `data-pi-hw-keyboard`, `--pi-fold-*`, and `--pi-kb-inset` onto `document.documentElement`
 * with +/-16px hysteresis so Stage Manager / freeform drags never flicker.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  readWebWindowMetricsSnapshot,
  subscribeWindowMetrics,
  type WindowMetricsSnapshot,
} from "../../platform/windowMetrics.ts"
import {
  applyFormFactorToDocument,
  dualPaneSegmentsOf,
  resolveFormFactor,
  tabletopSegmentsOf,
  type DualPaneSegments,
  type FormFactor,
  type TabletopSegments,
} from "./formFactor.ts"

export interface FormFactorState {
  snapshot: WindowMetricsSnapshot
  formFactor: FormFactor
  dualPaneSegments: DualPaneSegments | null
  tabletopSegments: TabletopSegments | null
}

function readInitialSnapshot(): WindowMetricsSnapshot {
  return readWebWindowMetricsSnapshot()
}

export function useFormFactor(): FormFactorState {
  const [state, setState] = useState<{ snapshot: WindowMetricsSnapshot; formFactor: FormFactor }>(() => {
    const snapshot = readInitialSnapshot()
    return {
      snapshot,
      formFactor: resolveFormFactor({
        width: snapshot.width,
        foldingFeatures: snapshot.foldingFeatures,
        prev: null,
      }),
    }
  })

  const prevFormFactorRef = useRef<FormFactor>(state.formFactor)
  prevFormFactorRef.current = state.formFactor

  useLayoutEffect(() => {
    if (typeof document === "undefined") return
    applyFormFactorToDocument(document, state.snapshot, state.formFactor)
  }, [state.snapshot, state.formFactor])

  useEffect(() => {
    return subscribeWindowMetrics((nextSnapshot) => {
      const nextFormFactor = resolveFormFactor({
        width: nextSnapshot.width,
        foldingFeatures: nextSnapshot.foldingFeatures,
        prev: prevFormFactorRef.current,
      })
      prevFormFactorRef.current = nextFormFactor
      setState({ snapshot: nextSnapshot, formFactor: nextFormFactor })
    })
  }, [])

  return useMemo<FormFactorState>(
    () => ({
      snapshot: state.snapshot,
      formFactor: state.formFactor,
      dualPaneSegments: dualPaneSegmentsOf(state.snapshot),
      tabletopSegments: tabletopSegmentsOf(state.snapshot),
    }),
    [state.snapshot, state.formFactor],
  )
}
