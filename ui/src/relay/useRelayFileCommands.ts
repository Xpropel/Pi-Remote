import { useCallback, type MutableRefObject } from "react"
import { RelayError, devicePlatformOf, roomDeviceId, samePath, type SessionEntry } from "./devices.ts"
import { applySessionRenameToList, sessionFileRow } from "./relayHelpers.ts"
import { parseRenameFileReply } from "./relayFrameParsers.ts"
import type { UseRelaySessionOpsArgs } from "./useRelaySessionOps.ts"
import { t } from "../i18n/index.ts"

type FileCommands = Pick<UseRelaySessionOpsArgs, "devicesRef" | "setRooms" | "setSessionsByDevice"> & {
  requireFileDevice: () => string
  runDeviceCommand: (deviceId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>
  upsertSessionRow: (deviceId: string, row: SessionEntry | null) => void
  refreshSessionsSoon: (deviceId: string) => void
  sessionsByDeviceRef: MutableRefObject<Record<string, SessionEntry[]>>
}

export function useRelayFileCommands({
  devicesRef, setRooms, setSessionsByDevice, sessionsByDeviceRef,
  requireFileDevice, runDeviceCommand, upsertSessionRow, refreshSessionsSoon,
}: FileCommands) {
  const targetFile = useCallback((deviceId: string, sessionPath: string) => {
    const platform = devicePlatformOf(devicesRef.current, deviceId)
    const row = sessionsByDeviceRef.current[deviceId]?.find(item => samePath(item.path, sessionPath, platform))
    return row ? { sessionPath, sessionId: row.id, expectedClearedAt: row.clearedAt || 0 } : { sessionPath }
  }, [devicesRef, sessionsByDeviceRef])

  /** Rename unloaded session: appends session_info directly to target .jsonl without loading. */
  const renameSessionFile = useCallback(async (sessionPath: string, name: string) => {
    const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
    const next = typeof name === "string" ? name.trim() : ""
    if (!target) throw new RelayError("bad_args", t("Missing session path"))
    if (!next) throw new RelayError("bad_args", t("Session name cannot be empty"))
    const deviceId = requireFileDevice()
    const data = await runDeviceCommand(deviceId, "rename_session_file", { ...targetFile(deviceId, target), name: next })
    const { actual, changedId, row } = parseRenameFileReply(data, next)
    if (row) upsertSessionRow(deviceId, { ...row, name: actual })
    else {
      setSessionsByDevice((prev) => {
        const list = prev[deviceId]
        if (!list) return prev
        const platform = devicePlatformOf(devicesRef.current, deviceId)
        return { ...prev, [deviceId]: applySessionRenameToList(list, changedId, target, actual, platform, Date.now()) }
      })
    }
    setRooms((list) => list.map((room) => (room.id === changedId && roomDeviceId(room) === deviceId ? { ...room, label: actual, name: actual } : room)))
    refreshSessionsSoon(deviceId)
    return data
  }, [targetFile, refreshSessionsSoon, requireFileDevice, runDeviceCommand, upsertSessionRow, devicesRef, setRooms, setSessionsByDevice])

  /** Export unloaded session: reads target file directly and returns full JSONL/text (extension reports explicit error if over limit). */
  const exportSessionFile = useCallback(async (sessionPath: string, format: "text" | "jsonl" = "text") => {
    const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
    if (!target) throw new RelayError("bad_args", t("Missing session path"))
    const deviceId = requireFileDevice()
    return runDeviceCommand(deviceId, "export_session_file", { ...targetFile(deviceId, target), format })
  }, [targetFile, requireFileDevice, runDeviceCommand])

  /** Cold fork: opens target file headlessly on device and writes a new session without starting pi. */
  const forkSessionFile = useCallback(async (sessionPath: string, options?: { entryId?: string; position?: "at" | "before" }) => {
    const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
    if (!target) throw new RelayError("bad_args", t("Missing session path"))
    const deviceId = requireFileDevice()
    const data =
      options && (options.entryId || options.position)
        ? await runDeviceCommand(deviceId, "fork_session_file", { ...targetFile(deviceId, target), ...options })
        : await runDeviceCommand(deviceId, "fork_session_file", { ...targetFile(deviceId, target) })
    const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
    upsertSessionRow(deviceId, sessionFileRow(rec.session))
    refreshSessionsSoon(deviceId)
    return data
  }, [targetFile, refreshSessionsSoon, requireFileDevice, runDeviceCommand, upsertSessionRow])

  return { renameSessionFile, exportSessionFile, forkSessionFile }
}
