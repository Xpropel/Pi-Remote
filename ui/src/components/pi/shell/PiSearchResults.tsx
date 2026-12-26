import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import { SidebarGroup } from "@/components/kit"
import { PiSessionRow, usePiStatic, type PiSessionRowData } from "@/components/pi/shared"

export interface PiSearchSection {
  key: string
  /** Section label: "Title matches 2", "Content matches 2 · MacBook Pro" */
  label: ReactNode
  rows: PiSessionRowData[]
  /** Optional footer note in the section (e.g. "Searched recent 50 sessions only", searching spinner, error text) */
  note?: ReactNode
}

export interface PiSearchResultsProps {
  variant: "desktop" | "phone"
  sections: PiSearchSection[]
  selectedId?: string
  /** P4: click a result row / press Enter (open session). Ignored in static mode */
  onOpenRow?: (row: PiSessionRowData) => void
  /** P4 contract: static mode (gallery screenshots). Defaults to PiStaticContext */
  static?: boolean
  className?: string
}

/**
 * Search results (design C10 / C11; composed from kit SidebarGroup header + PiSessionRow).
 * Placed inside PiSidebar's body slot: title matches (local filter) on top, content matches (sessions.searchContent after clicking "Search in bodies") below.
 * Matching snippets are bolded (row.highlight) without background fill (inferred).
 */
export function PiSearchResults({ variant, sections, selectedId, onOpenRow, static: staticProp, className }: PiSearchResultsProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = variant === "phone"
  const header = phone
    ? "h-9 pt-[13px] pb-[7px] pl-2"
    : "h-9 pt-[11px] pb-[9px]"
  return (
    <div data-pi-search-results="" className={cn("flex flex-col", className)}>
      {sections.map((section) => (
        <SidebarGroup
          key={section.key}
          data-pi-search-section={section.key}
          label={<span className="text-(--cw-pi-text-secondary)">{section.label}</span>}
          actions={false}
          headerClassName={header}
        >
          {section.rows.map((row) => (
            <PiSessionRow
              key={row.id}
              row={row}
              variant={variant}
              selected={row.id === selectedId}
              static={isStatic}
              onOpen={!isStatic && onOpenRow ? () => onOpenRow(row) : undefined}
            />
          ))}
          {section.note}
        </SidebarGroup>
      ))}
    </div>
  )
}
