import { createContext, useCallback, useContext } from "react"

interface SidebarSelection {
  selectedId: string | undefined
  select: (id: string) => void
}

export const SidebarSelectionContext = createContext<SidebarSelection | null>(null)

/**
 * Row selection state: explicit selected takes priority; otherwise checks whether the outer Sidebar's selectedId matches rowId.
 * Clicking a row calls select() to move Sidebar selection (does not switch main pane content).
 */
export function useSidebarSelection(rowId?: string, selected?: boolean) {
  const ctx = useContext(SidebarSelectionContext)
  const isSelected = selected ?? (rowId != null && ctx?.selectedId === rowId)
  const select = useCallback(() => {
    if (rowId != null) ctx?.select(rowId)
  }, [ctx, rowId])
  return { isSelected, select }
}
