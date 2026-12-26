import { createContext, useContext } from "react"
import type { FileRefOrigin } from "@/shell/filePreview"
import { dataUrlFor } from "@/conversation/remoteImage"
import type { PiAssistantItem, PiImagePart, PiUserItem } from "@/components/pi/shared/types"

/*
 * Click handlers for interactive elements in the transcript (P5.4): PiTranscript places `actions` in this context,
 * and leaf widgets (PiProse file chips, user card retry, action row, oversized image placeholder, error retry) read what they need.
 * Static mode (gallery) omits `actions`: leaves get null, attach no listeners, and preserve frozen DOM. Widgets stay relay-agnostic (D10).
 */

/** On-demand loading state for one image (`get_image`; mirrors RemoteImageState in conversation/remoteImage.ts). */
export type PiImageLoad = {
  phase: "idle" | "loading" | "ready" | "compressed" | "error"
  /** Data URL when ready. */
  src?: string
  /** Explanation for compressed / error state. */
  error?: string
}

export interface PiTranscriptActions {
  /** File reference inside prose (FileChip / path-like inline code): open file pane. */
  openFile?: (path: string, origin?: FileRefOrigin) => void
  /** A scoped viewer can restrict references to its explicitly shared files. */
  canOpenFile?: (path: string) => boolean
  /** User card "Send failed · Retry". */
  retrySend?: (item: PiUserItem) => void
  /** Queued-bubble actions (F4): the item is a remote-queue entry still
   *  waiting to be injected (item.queued / item.queueId). Send-now and
   *  cancel act on the queue entry directly; edit opens the queue panel,
   *  whose editor owns the full-text fetch and conflict handling. */
  queueSendNow?: (item: PiUserItem) => void
  queueCancel?: (item: PiUserItem) => void
  queueEdit?: (item: PiUserItem) => void
  /** Error-turn "Regenerate" and action-row retry icon. */
  regenerate?: () => void
  /** Action-row "Copy reply": resolve true = copied (checkmark for 1.5s). */
  copyReply?: (item: PiAssistantItem) => Promise<boolean>
  /** Action-row "Fork": fork a new session from this assistant reply's turn. */
  forkReply?: (item: PiAssistantItem) => Promise<void> | void
  /** Oversized placeholder "Load image" / "Retry" after failure. */
  loadImage?: (image: PiImagePart) => void
  /** On-demand load state for an image; undefined if not requested yet. */
  imageLoad?: (image: PiImagePart) => PiImageLoad | undefined
  /** Desktop selection toolbar "Quote & follow up": insert selected reply snippet into composer as a quote. */
  quoteSelection?: (text: string) => void
}

export const FileRefOriginContext = createContext<FileRefOrigin | undefined>(undefined)
export const PiTranscriptActionsContext = createContext<PiTranscriptActions | null>(null)

/** Read transcript callbacks inside leaf widgets; null in static mode or outside a transcript. */
export function usePiTranscriptActions(): PiTranscriptActions | null {
  return useContext(PiTranscriptActionsContext)
}

/** Directly displayable image URL: inline `data` if present, otherwise on-demand fetched URL; undefined for neutral mock placeholders. */
export function piImageSrcOf(image: PiImagePart, loaded?: PiImageLoad): string | undefined {
  if (image.data) return dataUrlFor(image.mimeType, image.data)
  return loaded?.phase === "ready" ? loaded.src : undefined
}
