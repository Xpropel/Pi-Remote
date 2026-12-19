import type { ComponentProps } from "react"
import { Search } from "@/components/kit/icons"
import { cn } from "@/lib/utils"

/**
 * Search box at the top of mobile sheets (shared by model/folder pickers, same layout as mobile command palette): 44px light-gray rounded fill + magnifier,
 * 16px font to prevent iOS focus zoom; focus indicator is a 1px inset neutral ring (no blue outer ring on text inputs).
 */
export function PiSheetSearch({ className, ...rest }: Omit<ComponentProps<"input">, "type">) {
  return (
    <label
      data-slot="pi-sheet-search"
      className={cn(
        "flex h-11 shrink-0 items-center gap-2 rounded-[10px] bg-(--cw-chip-bg) px-3 focus-within:[box-shadow:inset_0_0_0_1px_var(--cw-pi-field-focus-border)]",
        className,
      )}
    >
      <Search aria-hidden strokeWidth={1.5} className="size-[18px] shrink-0 text-(--cw-text-4)" />
      <input
        type="search"
        autoComplete="off"
        spellCheck={false}
        className="min-w-0 flex-1 self-stretch border-0 bg-transparent p-0 text-[16px] text-(--cw-text) outline-none placeholder:text-(--cw-text-4)"
        {...rest}
      />
    </label>
  )
}
