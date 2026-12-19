// CategoryNav (implementation plan D5, P2.2 / P3.1): copied from replica's ch5/marketplace.tsx MarketplaceNav, renamed only (MarketplaceNav -> CategoryNav; Group / Props unchanged).
// P3.1 (kit-requests pi c4): colors read kit tokens directly (title --cw-text-3, item --cw-text-2, hover / selected --cw-text, divider --cw-divider);
// chapter 5 mp-nav variables and category-nav.css have been removed.
import { useState, type ComponentProps, type ReactNode } from "react"
import { cn } from "@/lib/utils"


export interface CategoryNavGroup {
  items: { id: string; label: string }[]
}

export interface CategoryNavProps extends Omit<ComponentProps<"nav">, "onSelect" | "title"> {
  title?: ReactNode
  /** Extra class for section heading (default color --cw-text-3; Pi settings can switch readable headings to secondary, P3) */
  titleClassName?: string
  groups: CategoryNavGroup[]
  /** Row spacing (CSS px), default 27.6 (#29 28.2 source px) */
  rowHeight?: number
  /** Controlled selected item; null = none (#29 frame state: all items same color) */
  selectedId?: string | null
  /** Uncontrolled initial selected item, default null (frame state) */
  defaultSelectedId?: string | null
  onSelect?: (id: string) => void
}

/**
 * Middle-column text-only category nav: heading "Marketplace" -> sources -> divider -> categories -> divider -> Documentation.
 * No icons or borders; frame state has no selection (#29 all items same color). Hover and selection darken text (selected also adds weight 500, both inferred);
 * click callback onSelect (screen scrolls card stream to corresponding group, inferred). Item data-cw-id = root id + "-" + item id.
 */
export function CategoryNav({
  title = "Marketplace",
  titleClassName,
  groups,
  rowHeight = 27.6,
  selectedId,
  defaultSelectedId = null,
  onSelect,
  className,
  ...rest
}: CategoryNavProps) {
  const [inner, setInner] = useState<string | null>(defaultSelectedId)
  const current = selectedId !== undefined ? selectedId : inner
  const rootId = (rest as Record<string, unknown>)["data-cw-id"] as string | undefined
  return (
    <nav data-slot="marketplace-nav" className={cn("flex w-[181px] flex-col", className)} {...rest}>
      <div className={cn("flex h-[24px] items-center pl-[2px] text-[13px] leading-none text-(--cw-text-3)", titleClassName)}>{title}</div>
      {groups.map((g, gi) => (
        <div key={gi} className={cn("flex flex-col", gi === 0 ? "mt-[25px]" : "")}>
          {gi > 0 && <div aria-hidden className="my-[7.6px] h-px bg-(--cw-divider)" />}
          {g.items.map((it) => {
            const on = it.id === current
            return (
              <button
                key={it.id}
                type="button"
                data-cw-id={rootId ? `${rootId}-${it.id}` : undefined}
                data-selected={on ? "" : undefined}
                aria-current={on ? "true" : undefined}
                onClick={() => {
                  if (selectedId === undefined) setInner(it.id)
                  onSelect?.(it.id)
                }}
                className="flex items-center pl-[2px] text-left text-[13px] leading-none whitespace-nowrap text-(--cw-text-2) outline-none hover:text-(--cw-text) focus-visible:text-(--cw-text) data-[selected]:font-medium data-[selected]:text-(--cw-text)"
                style={{ height: rowHeight }}
              >
                {it.label}
              </button>
            )
          })}
        </div>
      ))}
    </nav>
  )
}
