import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiDialogError, PiDialogListRow, PiDialogStatus, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t } from "../../../i18n/index.ts"

export interface PiForkDialogProps extends PiFamilyDialogProps {
  /** pick = loaded session: pick a user message to fork from (`get_fork_messages`); cold = unloaded session cold fork (`fork_session_file`, copies current branch only). */
  mode?: "pick" | "cold"
  /** pick: forkable user messages (entryId + single-line text). */
  messages?: { id: string; text: string }[]
  phase?: PiDialogPhase
  /** Failure reason while loading (`get_fork_messages`). */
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
 * Loaded: click a user message -> fork (new branch includes it; original text returns to composer to edit and continue).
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
        ) : undefined
      }
    >
      <div data-slot="pi-fork-dialog" className="flex flex-col gap-3 pt-1">
        {cold ? (
          file ? (
            <p className="m-0 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) break-all text-(--cw-text-2)">{file}</p>
          ) : null
        ) : (
          <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry} empty={phase === "ready" && messages.length === 0 ? t("No user messages available to fork") : null}>
            <div role="list" aria-label={t("User messages available to fork")} className="-mx-2 flex flex-col">
              {messages.map((m) => (
                <div role="listitem" key={m.id}>
                  <PiDialogListRow
                    variant={v}
                    title={m.text}
                    mark={pendingId === m.id ? t("Forking…") : undefined}
                    disabled={!!pendingId}
                    onClick={isStatic ? undefined : () => onPick?.(m.id)}
                  />
                </div>
              ))}
            </div>
          </PiDialogStatus>
        )}
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
