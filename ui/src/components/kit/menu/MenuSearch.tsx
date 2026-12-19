import type { ChangeEvent, ComponentProps, KeyboardEvent } from "react"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"

export interface MenuSearchProps extends Omit<ComponentProps<"input">, "size"> {
  /** Receives the plain string value when input changes */
  onValueChange?: (value: string) => void
  forced?: Forced
}

/**
 * Top search row inside a menu: inset soft-edged rounded pill input instead of a harsh full-width hairline.
 * The root element is <input> itself so data-cw-id attaches directly for interaction scripts to type into.
 * Inside a Radix menu: character keys stop propagation (preventing typeahead from stealing focus); ↑↓ / Esc / Tab pass through normally.
 */
export function MenuSearch({ className, onValueChange, onChange, onKeyDown, forced, ...rest }: MenuSearchProps) {
  return (
    <input
      type="text"
      data-slot="menu-search"
      data-forced={forced}
      autoComplete="off"
      spellCheck={false}
      className={cn(
        "mb-1.5 block h-8 w-full min-w-0 shrink-0 appearance-none rounded-[12px] border border-solid border-transparent bg-(--cw-chip-bg)/65 px-3 py-0 [font-family:inherit] text-(length:--cw-text-md) text-(--cw-text) outline-none transition-colors placeholder:text-(--cw-text-4) focus-visible:border-(--cw-pi-field-focus-border) focus-visible:bg-(--cw-surface)",
        className,
      )}
      onChange={(event: ChangeEvent<HTMLInputElement>) => {
        onChange?.(event)
        onValueChange?.(event.currentTarget.value)
      }}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        onKeyDown?.(event)
        const k = event.key
        if (k.length === 1 || k === "Backspace" || k === "Delete" || k === "Home" || k === "End") {
          event.stopPropagation()
        }
      }}
      {...rest}
    />
  )
}
