import { MenuSearch } from "@/components/kit"
import { TREE_QUERY_MAX } from "@/relay/branchTree"
import { PiBranchPager, PiBranchRows, type BranchPager } from "./PiBranchPage"
import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiDialogNote, PiDialogError, PiDialogListRow, PiDialogStatus, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t } from "../../../i18n/index.ts"

export interface PiForkDialogProps extends PiFamilyDialogProps {
  /** pick = loaded session: pick a user message to fork from from the active branch; cold = unloaded session cold fork (`sessions.fork`, copies current branch only). */
  mode?: "pick" | "cold"
  /** pick: forkable user messages (entryId + single-line text). */
  messages?: { id: string; text: string; subtitle?: string }[]
  pager?: BranchPager
  query?: string
  onQueryChange?: (value: string) => void
  phase?: PiDialogPhase
  /** Failure reason while loading from the active branch. */
  loadError?: string | null
  onRetry?: () => void
  /** Entry currently being forked (pick) / cold fork in progress (cold). */
  pendingId?: string | null
  /** cold: session filename. */
  file?: string
  /** Command error (red text above action row; dialog stays open). */
  error?: string | null
  onPick?: (entryId: string) => void
  onColdFork?: () => void
}

/**
 * Fork dialog (G08, design §2 H: PiDialog + user message list; forked message prefills the composer). Desktop PiDialog 480; phone full-height sheet. Layout inferred.
 * Loaded: branch before the selected message and return its original text to the composer.
 * Unloaded: cold fork confirmation (reads session file in background to copy current branch without spawning pi or switching sessions).
 */
export function PiForkDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  mode = "pick",
  messages = [],
  pager,
  query,
  onQueryChange,
  phase = "ready",
  loadError,
  onRetry,
  pendingId,
  file,
  error,
  onPick,
  onColdFork,
}: PiForkDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  const cold = mode === "cold"
  return (
    <PiDialog
      title={cold ? t("Fork session (not loaded)") : t("Fork from message")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={480}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={
        cold ? (
          <PiButton variant={v} className={cn(phone && "flex-1")} disabled={!!pendingId} onClick={isStatic ? undefined : onColdFork}>
            {pendingId ? t("Forking…") : t("Start fork")}
          </PiButton>
        ) : pager && pager.total > pager.count && <PiBranchPager phone={phone} pager={pager} disabled={!!pendingId} />
      }
    >
      <div data-slot="pi-fork-dialog" className="flex flex-col gap-3 pt-1">
        {!cold && onQueryChange && (
          <>
            <PiDialogNote variant={v}>{t("The new branch starts before the selected message. You can edit it before sending.")}</PiDialogNote>
            <MenuSearch
              placeholder={t("Search message previews")}
              aria-label={t("Search message previews")}
              value={query ?? ""}
              readOnly={isStatic || !!pendingId}
              maxLength={TREE_QUERY_MAX}
              onValueChange={onQueryChange}
              className={cn("mb-0", phone && "h-11 text-[16px]")}
            />
          </>
        )}
        {cold ? (
          file ? (
            <p className="m-0 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) break-all text-(--cw-text-2)">{file}</p>
          ) : null
        ) : (
          <PiDialogStatus refreshOnly variant={v} phase={phase} error={loadError} onRetry={onRetry} empty={phase === "ready" && messages.length === 0 ? (query?.trim() ? t("No matching messages") : t("No user messages available to fork")) : null}>
            <PiBranchRows label={t("User messages available to fork")} pager={pager}>
              {messages.map((m) => (
                <div role="listitem" key={m.id}>
                  <PiDialogListRow
                    variant={v}
                    title={m.text}
                    subtitle={m.subtitle}
                    mark={pendingId === m.id ? t("Forking…") : undefined}
                    disabled={!!pendingId}
                    onClick={isStatic ? undefined : () => onPick?.(m.id)}
                  />
                </div>
              ))}
            </PiBranchRows>
          </PiDialogStatus>
        )}
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
