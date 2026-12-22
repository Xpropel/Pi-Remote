/**
 * Pending mention file chips state & callbacks extracted from `useRelay.ts` (P3-4).
 */
import { useCallback, useRef, useState } from "react"
import { MAX_PENDING_FILES, type MentionFile } from "../chat/composer/mention.ts"
import { MAX_PENDING_IMAGES } from "../chat/composerTools.ts"
import type { SendImage } from "./transcript.ts"
import { withoutSentImages } from "./drafts.ts"
import { acceptPendingImages, acceptPendingFiles } from "./relayHelpers.ts"

export function useRelayPendingFiles() {
  const [pendingFiles, setPendingFilesState] = useState<MentionFile[]>([])
  const pendingFilesRef = useRef<MentionFile[]>([])
  const filesTicket = useRef(0)

  const commitPendingFiles = useCallback((next: MentionFile[]) => {
    const list = next.slice(0, MAX_PENDING_FILES)
    filesTicket.current += 1
    pendingFilesRef.current = list
    setPendingFilesState(list)
  }, [])

  const addPendingFiles = useCallback(
    (incoming: MentionFile[]) => {
      const current = pendingFilesRef.current
      const accepted = acceptPendingFiles(current, incoming)
      if (accepted.length) commitPendingFiles([...current, ...accepted])
      return accepted.length
    },
    [commitPendingFiles],
  )

  const removePendingFile = useCallback(
    (target: MentionFile | string) => {
      const path = typeof target === "string" ? target : target.path
      const current = pendingFilesRef.current
      if (!current.some((file) => file.path === path)) return
      commitPendingFiles(current.filter((file) => file.path !== path))
    },
    [commitPendingFiles],
  )

  const clearPendingFiles = useCallback(() => {
    if (!pendingFilesRef.current.length) return
    commitPendingFiles([])
  }, [commitPendingFiles])

  const dropSentPendingFiles = useCallback(
    (sent: readonly MentionFile[]) => {
      if (!sent.length) return
      // A user may re-add the same path while waiting for an earlier acknowledgement.
      const current = pendingFilesRef.current
      const next = current.filter((file) => !sent.includes(file))
      if (next.length !== current.length) commitPendingFiles(next)
    },
    [commitPendingFiles],
  )

  return {
    pendingFiles,
    pendingFilesRef,
    filesTicket,
    addPendingFiles,
    removePendingFile,
    clearPendingFiles,
    dropSentPendingFiles,
  }
}

/** Keep the image list and synchronous ownership ticket together across slow acknowledgements. */
export function useRelayPendingImages() {
  const [pendingImages, setPendingImagesState] = useState<SendImage[]>([])
  const pendingImagesRef = useRef<SendImage[]>([])
  const imageTicket = useRef(0)
  const commitPendingImages = useCallback((next: SendImage[]) => {
    const list = next.slice(0, MAX_PENDING_IMAGES)
    imageTicket.current += 1
    pendingImagesRef.current = list
    setPendingImagesState(list)
  }, [])
  const addPendingImages = useCallback((incoming: SendImage[]) => {
    const current = pendingImagesRef.current
    const accepted = acceptPendingImages(current, incoming)
    if (accepted.length) commitPendingImages([...current, ...accepted])
    return accepted.length
  }, [commitPendingImages])
  const removePendingImage = useCallback((target: SendImage | number) => {
    const current = pendingImagesRef.current
    const index = typeof target === "number" ? target : current.indexOf(target)
    if (index >= 0 && index < current.length) commitPendingImages(current.filter((_, i) => i !== index))
  }, [commitPendingImages])
  const clearPendingImages = useCallback(() => {
    if (pendingImagesRef.current.length) commitPendingImages([])
  }, [commitPendingImages])
  const dropSentPendingImages = useCallback((sent: readonly SendImage[]) => {
    if (!sent.length) return
    const next = withoutSentImages(pendingImagesRef.current, sent)
    if (next.length !== pendingImagesRef.current.length) commitPendingImages(next)
  }, [commitPendingImages])
  return { pendingImages, pendingImagesRef, imageTicket, addPendingImages, removePendingImage, clearPendingImages, dropSentPendingImages }
}
