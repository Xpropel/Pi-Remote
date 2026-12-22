/**
 * Folder existence probes for the new-session picker (F3).
 *
 * The picker's defaults come from session history and the device allow-list
 * (folderAllowed), neither of which can tell a deleted folder from a live
 * one -- a workspace removed on the device kept being preselected. Existence
 * is probed through relay.listDirs for the folder itself: a successful
 * listing proves it exists, and ONLY an explicit fs_not_found answer proves
 * it is gone. Offline / capability / permission answers prove nothing, are
 * never cached, and must never exclude a folder.
 *
 * Results live in a module-level cache shared by every new-session surface,
 * scoped to the server, account, device and normalized folder. Recheck a
 * missing folder after a short delay so restoring it needs no app restart.
 */
import { useEffect, useMemo, useState } from "react"
import type { Device } from "../../relay/devices.ts"
import { relayStorageId } from "../../relay/sessionTarget.ts"
import { browseAccessOf } from "./folderBrowser.ts"
import { folderKeyOf } from "./newSession.ts"

export type FolderExistence = "exists" | "missing"

type ListDirsFn = (deviceId: string, path: string) => Promise<unknown>

const MAX_FOLDERS = 512
type Verdict = { status: FolderExistence; path: string; device: string; scope: string; expires: number }
const cache = new Map<string, Verdict>()
const inflight = new Map<string, Promise<FolderExistence | null>>()
const EMPTY_SET: ReadonlySet<string> = new Set()

function cacheKey(deviceId: string, folder: string, platform?: string | null, scope = ""): string {
  return JSON.stringify([scope, deviceId, folderKeyOf(folder, platform)])
}

function read(key: string) {
  const found = cache.get(key)
  if (!found) return null
  if (found.expires > Date.now()) return found
  cache.delete(key)
  return null
}

export function folderExistenceOf(deviceId: string, folder: string, platform?: string | null, scope = ""): FolderExistence | null {
  return read(cacheKey(deviceId, folder, platform, scope))?.status ?? null
}

export function missingFoldersOf(deviceId: string, scope = ""): ReadonlySet<string> {
  const out = new Set<string>()
  const now = Date.now()
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key)
    else if (entry.status === "missing" && entry.device === deviceId && entry.scope === scope) out.add(entry.path)
  }
  return out.size ? out : EMPTY_SET
}

export function probeFolderExistence(deviceId: string, folder: string, listDirs: ListDirsFn, platform?: string | null, scope = ""): Promise<FolderExistence | null> {
  const key = cacheKey(deviceId, folder, platform, scope)
  const hit = read(key)
  if (hit) return Promise.resolve(hit.status)
  const pending = inflight.get(key)
  if (pending) return pending
  // Store the promise before invoking listDirs. Even a synchronous throw
  // must clear the in-flight entry and permit a future retry.
  const run = Promise.resolve().then(async (): Promise<FolderExistence | null> => {
    let status: FolderExistence = "exists"
    try { await listDirs(deviceId, folder) }
    catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "fs_not_found") return null
      status = "missing"
    }
    cache.set(key, { status, path: folder, device: deviceId, scope, expires: Date.now() + (status === "missing" ? 30_000 : 120_000) })
    while (cache.size > MAX_FOLDERS) cache.delete(cache.keys().next().value!)
    return status
  }).finally(() => inflight.delete(key))
  inflight.set(key, run)
  return run
}

type ProbeDevice = Pick<Device, "id" | "online" | "browseRoots"> & { features?: readonly string[]; platform?: string | null; accountId?: string | null }

/**
 * React seam for the new-session pages: probes the currently effective
 * folder (only when the device can browse at all) and returns the set of
 * folders proven missing on that device. When the effective folder turns
 * out missing, the caller recomputes its defaults with this set excluded,
 * which moves the effect to the next candidate -- the cascade walks down
 * the candidate list until a folder that exists is preselected.
 */
export function useMissingFolders(probe: { listDirs: ListDirsFn; relayUrl?: string } | null, device: ProbeDevice | null, folder: string | null): ReadonlySet<string> {
  const [tick, setTick] = useState(0)
  const deviceId = device?.id ?? null
  const platform = device?.platform
  const canBrowse = device ? browseAccessOf(device).canBrowse : false
  const listDirs = probe?.listDirs
  const scope = JSON.stringify([relayStorageId(probe?.relayUrl || ""), device?.accountId || "admin"])
  useEffect(() => {
    if (!listDirs || !deviceId || !canBrowse) return
    let live = true
    let timer: number | undefined
    const schedule = () => {
      let next = Infinity
      for (const entry of cache.values()) {
        if (entry.scope === scope && entry.device === deviceId && (entry.status === "missing" || entry.path === folder)) {
          next = Math.min(next, entry.expires)
        }
      }
      if (Number.isFinite(next)) timer = window.setTimeout(() => setTick(n => n + 1), Math.max(1, next - Date.now()))
    }
    if (folder && !folderExistenceOf(deviceId, folder, platform, scope)) {
      void probeFolderExistence(deviceId, folder, listDirs, platform, scope).then(result => {
        if (!live) return
        if (result === "missing") setTick(n => n + 1)
        else schedule()
      })
    } else schedule()
    return () => {
      live = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [listDirs, deviceId, folder, canBrowse, platform, scope, tick])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => (deviceId ? missingFoldersOf(deviceId, scope) : EMPTY_SET), [deviceId, scope, tick])
}
