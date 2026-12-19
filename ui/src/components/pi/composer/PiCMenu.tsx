import { PiMenu, usePiControllableOpen, type PiMenuProps } from "@/components/pi/shared"
import { PiMenuCloseContext } from "./menuClose"

export type PiCMenuProps = Omit<PiMenuProps, "kind">

/**
 * Anchored menu for section c (P4, design §4.7 focus table row 1): shared PiMenu (dropdown) + controlled/uncontrolled open,
 * plus a self-close callback via PiMenuCloseContext so listbox rows (model list, folder list) that aren't Radix Items can close the menu after selection.
 * Like PiMenu, static mode renders only the trigger element.
 */
export function PiCMenu({ open, onOpenChange, children, ...rest }: PiCMenuProps) {
  const [isOpen, setOpen] = usePiControllableOpen(open, onOpenChange)
  return (
    <PiMenu {...rest} open={isOpen} onOpenChange={setOpen}>
      <PiMenuCloseContext.Provider value={() => setOpen(false)}>{children}</PiMenuCloseContext.Provider>
    </PiMenu>
  )
}
