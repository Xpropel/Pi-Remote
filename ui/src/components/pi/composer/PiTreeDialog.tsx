import { MenuSearch } from "@/components/kit"
import { PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiSegments } from "./PiDisplayOptions"
import { PiDialogError, PiDialogListRow, PiDialogNote, PiDialogStatus, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { C_SECONDARY } from "./styles"
import { t } from "../../../i18n/index.ts"

/** One node in the tree (fields needed by UI from FlatNode in chat/treeFlatten.ts) */
export interface PiTreeNode {
  id: string
  label: string
  depth: number
  /** Current leaf (bold, trailing "Current leaf") */
  current: boolean
}

export interface PiTreeDialogProps extends PiFamilyDialogProps {
  /** Nodes already filtered by category / search */
  nodes?: PiTreeNode[]
  /** Tree itself is empty (not empty after filtering) */
  treeEmpty?: boolean
  phase?: PiDialogPhase
  loadError?: string | null
  onRetry?: () => void
  /** Jump mode: jump directly / jump and summarize (navigate_tree summarize) */
  jumpMode?: "direct" | "summarize"
  onJumpModeChange?: (mode: "direct" | "summarize") => void
  /** Filter (five modes from treeFlatten) */
  filter?: string
  filterOptions?: readonly { value: string; label: string }[]
  onFilterChange?: (value: string) => void
  query?: string
  onQueryChange?: (value: string) => void
  /** Node currently jumping to */
  pendingId?: string | null
  error?: string | null
  onJump?: (id: string) => void
}

const JUMP_OPTIONS = [
  { value: "direct", label: t("Jump directly") },
  { value: "summarize", label: t("Jump and summarize") },
]

/**
 * Session tree (G10, design §2 H: PiDialog + composed from kit MenuSearch; indentation mirrors ch5/TaskGroup; current path bold, inferred).
 * Desktop PiDialog 560; phone full-height sheet (positioned by sheetLayout when keyboard opens, P6.3).
 * Top: jump mode (segmented) → filter (segmented) → search; below: indented node rows, clicking a row calls navigate_tree.
 */
export function PiTreeDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  nodes = [],
  treeEmpty,
  phase = "ready",
  loadError,
  onRetry,
  jumpMode = "direct",
  onJumpModeChange,
  filter = "default",
  filterOptions = [],
  onFilterChange,
  query = "",
  onQueryChange,
  pendingId,
  error,
  onJump,
}: PiTreeDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  const ready = phase === "ready" && !treeEmpty
  return (
    <PiDialog
      title={t("Session tree")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    >
      <div data-slot="pi-tree-dialog" className="flex flex-col gap-3 pt-1">
        {ready && (
          <>
            <div className="flex flex-col gap-1.5">
              <span className={cn("text-(length:--cw-text-sm)", C_SECONDARY)}>{t("Navigation method")}</span>
              <PiSegments
                variant={v}
                label={t("Navigation method")}
                options={JUMP_OPTIONS}
                value={jumpMode}
                className={phone ? "w-full" : "w-[240px]"}
                onValueChange={isStatic ? undefined : (value) => onJumpModeChange?.(value as "direct" | "summarize")}
              />
              {jumpMode === "summarize" && <PiDialogNote variant={v}>{t("Summarizing takes a while; won’t navigate if it fails.")}</PiDialogNote>}
            </div>
            <PiSegments
              variant={v}
              label={t("Session tree filters")}
              options={[...filterOptions]}
              value={filter}
              className="w-full"
              onValueChange={isStatic ? undefined : onFilterChange}
            />
            <div className="rounded-(--cw-radius-card) border border-solid border-(--cw-border)">
              <MenuSearch
                placeholder={t("Search bookmarks, previews, types, roles, or IDs")}
                aria-label={t("Search session tree")}
                value={query}
                readOnly={isStatic}
                onValueChange={isStatic ? undefined : onQueryChange}
                // Phone: 44px tall, 16px font (prevents iOS focus zoom, §4.2 rule 8)
                className={phone ? "h-11 text-[16px]" : undefined}
              />
            </div>
          </>
        )}
        <PiDialogStatus
          variant={v}
          phase={phase}
          error={loadError}
          onRetry={onRetry}
          empty={phase === "ready" && nodes.length === 0 ? (treeEmpty ? t("No navigable nodes in this session yet") : t("No matching nodes")) : null}
        >
          <div role="list" aria-label={t("Session tree node")} className="-mx-2 flex flex-col">
            {nodes.map((n) => (
              <div role="listitem" key={`${n.id}-${n.depth}`}>
                <PiDialogListRow
                  variant={v}
                  title={n.label}
                  subtitle={n.id}
                  indent={n.depth}
                  current={n.current}
                  mark={pendingId === n.id ? (jumpMode === "summarize" ? t("Summarize and navigate…") : t("Navigating…")) : n.current ? t("Current leaf") : undefined}
                  disabled={!!pendingId}
                  onClick={isStatic ? undefined : () => onJump?.(n.id)}
                />
              </div>
            ))}
          </div>
        </PiDialogStatus>
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
