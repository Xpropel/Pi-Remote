import { useLayoutEffect, useRef, type ReactNode } from "react"
import { ChevronLeft, ChevronRight } from "@/components/kit/icons"
import { PiButton } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { TREE_PAGE_ROWS } from "@/relay/branchTree"
import { C_SECONDARY } from "./styles"
import { t } from "../../../i18n/index.ts"

export type BranchPager = {
  offset: number
  count: number
  total: number
  focus: "first" | "current" | "last"
  move: (offset: number) => void
}

export function PiBranchPager({ pager, phone, disabled }: { pager?: BranchPager; phone: boolean; disabled?: boolean }) {
  if (!pager?.count || pager.total <= pager.count) return null
  const { offset, count, total, move } = pager
  const end = offset + count
  const variant = phone ? "phone" : "desktop"
  return (
    <div data-slot="pi-branch-pager" className="flex w-full items-center justify-between gap-2">
      <PiButton variant={variant} kind="outline" aria-label={t("Previous page")} disabled={disabled || !offset}
        onClick={() => move(Math.max(0, offset - TREE_PAGE_ROWS))}>
        <ChevronLeft aria-hidden className="size-4" />
      </PiButton>
      <span role="status" className={cn("text-(length:--cw-text-sm) tabular-nums", C_SECONDARY)}>
        {offset + 1}–{end} / {total}
      </span>
      <PiButton variant={variant} kind="outline" aria-label={t("Next page")} disabled={disabled || end >= total}
        onClick={() => move(end)}>
        <ChevronRight aria-hidden className="size-4" />
      </PiButton>
    </div>
  )
}

/** Keep controls reachable while reading a page. Position only this
 * scrollbox, never the underlying conversation or an open keyboard. */
export function PiBranchRows({ label, pager, children }: { label: string; pager?: BranchPager; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const focus = pager?.focus
  useLayoutEffect(() => {
    const root = ref.current
    if (!root || !focus) return
    if (focus === "last") root.scrollTop = root.scrollHeight
    else if (focus === "current") {
      const leaf = root.querySelector<HTMLElement>('[aria-current="true"]')
      if (leaf) root.scrollTop = leaf.offsetTop - (root.clientHeight - leaf.offsetHeight) / 2
    }
  }, [focus, pager?.offset])
  return (
    <div role="list" ref={ref} aria-label={label}
      className={cn("-mx-2 flex flex-col", pager && "relative max-h-[min(47dvh,420px)] overflow-y-auto overscroll-contain")}>
      {children}
    </div>
  )
}
