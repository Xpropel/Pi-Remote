/**
 * Pending mention file chips state & callbacks extracted from `useRelay.ts` (P3-4).
 */
import { useCallback, useRef, useState } from "react"
import { MAX_PENDING_FILES, type MentionFile } from "../chat/composer/mention.ts"
import { acceptPendingFiles } from "./relayHelpers.ts"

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
      const sentPaths = new Set(sent.map((file) => file.path))
      const current = pendingFilesRef.current
      const next = current.filter((file) => !sentPaths.has(file.path))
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
