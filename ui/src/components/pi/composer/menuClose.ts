import { createContext, useContext } from "react"

/**
 * Context function for menu content to close itself (P4). Provided by the host: PiCMenu in area c (desktop anchored menu) or interactive PiSheet caller (phone).
 * Non-Radix selections (listbox + aria-activedescendant rows such as model/folder lists) call this after selecting;
 * Radix Item onSelect closes the menu automatically. Null when no host is present (static mode, gallery).
 */
export const PiMenuCloseContext = createContext<(() => void) | null>(null)

export function usePiMenuClose(): (() => void) | null {
  return useContext(PiMenuCloseContext)
}
