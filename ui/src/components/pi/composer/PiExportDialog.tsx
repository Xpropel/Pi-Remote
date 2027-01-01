import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiSegments } from "./PiDisplayOptions"
import { PiDialogError, PiDialogNote, PiDialogStatus, PiTextBlock, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t, tpl, getLanguage } from "../../../i18n/index.ts"

export interface PiExportDialogProps extends PiFamilyDialogProps {
  /** Exported text (from export_session / sessions.export) */
  text?: string
  phase?: PiDialogPhase
  loadError?: string | null
  onRetry?: () => void
  /** Truncated by extension (full character count in chars) */
  truncated?: boolean
  chars?: number | null
  /** Unloaded session export: choose text / JSONL, read directly from file */
  cold?: boolean
  format?: "text" | "jsonl"
  onFormatChange?: (format: "text" | "jsonl") => void
  /** Size note (e.g. "38 KB / 12,040 chars total"); the 512KB per-export cap note is rendered by the dialog */
  sizeNote?: string | null
  /** Downloaded file extension */
  ext?: string
  error?: string | null
  onCopy?: () => void
  onDownload?: () => void
  downloading?: boolean
  savedTo?: string
}

const FORMAT_OPTIONS = [
  { value: "text", label: t("Text (readable)") },
  { value: "jsonl", label: t("JSONL (raw)") },
]

/**
 * Export (G12, design section 2 H: PiDialog (text preview + copy / download .txt); <= 512KB per export). Desktop PiDialog 560; phone full-height sheet. Layout inferred.
 * Loaded: export_session text; unloaded (cold): sessions.export with text / JSONL option, errors when over limit instead of exporting half.
 */
export function PiExportDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  text = "",
  phase = "ready",
  loadError,
  onRetry,
  truncated,
  chars,
  cold,
  format = "text",
  onFormatChange,
  sizeNote,
  ext = "txt",
  error,
  onCopy,
  onDownload,
  downloading,
  savedTo,
}: PiExportDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  const footer = (
    <>
      <PiButton kind="outline" variant={v} className={cn(phone && "flex-1")} disabled={!text} onClick={isStatic ? undefined : onCopy}>{t("Copy")}</PiButton>
      <PiButton
        variant={v}
        className={cn(phone && "flex-1")}
        disabled={!text || !!downloading || phase !== "ready"}
        aria-busy={downloading}
        onClick={isStatic ? undefined : onDownload}
      >
        {t("Download .")}{ext}
      </PiButton>
    </>
  )
  return (
    <PiDialog
      title={cold ? t("Export session (not loaded)") : t("Export session")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={footer}
    >
      <div data-slot="pi-export-dialog" className="flex flex-col gap-3 pt-1">
        {cold && (
          <PiSegments
            variant={v}
            label={t("Export format")}
            options={FORMAT_OPTIONS}
            value={format}
            className={phone ? "w-full" : "w-[260px]"}
            onValueChange={isStatic ? undefined : (value) => onFormatChange?.(value as "text" | "jsonl")}
          />
        )}
        {cold && (
          <PiDialogNote variant={v}>
            {format === "jsonl"
              ? t("Raw JSONL contains all branches and may include tool output, attachments and private file paths.")
              : t("Text includes only the current branch’s conversation. Raw JSONL may contain private data.")}
          </PiDialogNote>
        )}
        <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry} empty={phase === "ready" && !text ? t("Nothing to export yet") : null}>
          {truncated && <PiDialogNote variant={v}>{t("Export truncated")}{chars != null ? tpl`(Full text: ${chars.toLocaleString(getLanguage())} characters)` : ""}{t(".")}</PiDialogNote>}
          {sizeNote && <PiDialogNote variant={v}>{sizeNote}</PiDialogNote>}
          <PiTextBlock variant={v} text={text} label={t("Exported session text")} maxHeight={phone ? 420 : 300} />
        </PiDialogStatus>
        {(downloading || savedTo) && (
          <div role="status" className="wrap-anywhere">
            <PiDialogNote variant={v}>{downloading ? t("Saving…") : savedTo}</PiDialogNote>
          </div>
        )}
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
