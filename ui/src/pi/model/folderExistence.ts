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
 * scoped to the login, account, device and normalized folder. Recheck a
 * missing folder after a short delay so restoring it needs no app restart.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react"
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
const watchers = new Set<{ scope: string; device: string; refresh: () => void }>()

function publish(entry: Verdict) {
  if (entry.status !== "missing") return
  for (const watcher of watchers) {
    if (watcher.device === entry.device && watcher.scope === entry.scope) watcher.refresh()
  }
}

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

function missingSnapshot(deviceId: string, scope: string) {
  const now = Date.now()
  const paths = new Set<string>()
  let expires = Infinity
  for (const entry of cache.values()) {
    if (entry.expires <= now || entry.status !== "missing" || entry.device !== deviceId || entry.scope !== scope) continue
    paths.add(entry.path)
    expires = Math.min(expires, entry.expires)
  }
  return { paths: paths.size ? paths : EMPTY_SET, expires }
}

export function missingFoldersOf(deviceId: string, scope = ""): ReadonlySet<string> {
  return missingSnapshot(deviceId, scope).paths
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
    const entry = { status, path: folder, device: deviceId, scope, expires: Date.now() + (status === "missing" ? 30_000 : 120_000) }
    cache.set(key, entry)
    if (cache.size > MAX_FOLDERS) {
      const [oldest, evicted] = cache.entries().next().value!
      cache.delete(oldest)
      publish(evicted)
    }
    publish(entry)
    return status
  }).finally(() => inflight.delete(key))
  inflight.set(key, run)
  return run
}

type ProbeDevice = Pick<Device, "id" | "online" | "browseRoots"> & Partial<Pick<Device, "firstSeenAt">> & {
  features?: readonly string[]
  platform?: string | null
  accountId?: string | null
}

type Probe = { listDirs: ListDirsFn; relayUrl?: string; settingsSession?: { id: string } }

function scopeOf(probe: Probe | null, device: ProbeDevice | null): string {
  return JSON.stringify([
    relayStorageId(probe?.relayUrl || ""), device?.accountId || "admin",
    probe?.settingsSession?.id, device?.firstSeenAt,
  ])
}

// Cache updates may arrive through a different picker. Keep a stable snapshot
// between notifications and expire it even if the selected device goes offline.
function missingSource(device: string | undefined, scope: string) {
  let current = device ? missingFoldersOf(device, scope) : EMPTY_SET
  function subscribe(onChange: () => void) {
    if (!device) return () => {}
    let timer: number | undefined
    const refresh = () => {
      if (timer !== undefined) window.clearTimeout(timer)
      const { paths, expires } = missingSnapshot(device, scope)
      if (Number.isFinite(expires)) timer = window.setTimeout(refresh, Math.max(1, expires - Date.now()))
      if (paths.size === current.size && [...paths].every(path => current.has(path))) return
      current = paths
      onChange()
    }
    const watcher = { device, scope, refresh }
    watchers.add(watcher)
    refresh()
    return () => {
      watchers.delete(watcher)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }
  return { subscribe, snapshot: () => current }
}

/** Read known absences first, then probe the actual fallback selected by the picker. */
export function useMissingFolders(probe: Probe | null, device: ProbeDevice | null): ReadonlySet<string> {
  const id = device?.id
  const scope = scopeOf(probe, device)
  const source = useMemo(() => missingSource(id, scope), [id, scope])
  return useSyncExternalStore(source.subscribe, source.snapshot, source.snapshot)
}

export function useFolderProbe(probe: Probe | null, device: ProbeDevice | null, folder: string | null) {
  const id = device?.id
  const platform = device?.platform
  const canBrowse = browseAccessOf(device).canBrowse
  const listDirs = probe?.listDirs
  const scope = scopeOf(probe, device)
  useEffect(() => {
    if (!listDirs || !id || !folder || !canBrowse) return
    const key = cacheKey(id, folder, platform, scope)
    // A larger history of deleted folders must not cycle through the same
    // missing paths by evicting the oldest exclusion on every new check.
    if (cache.size === MAX_FOLDERS && !cache.has(key) && missingFoldersOf(id, scope).size === MAX_FOLDERS) return
    let live = true
    let timer: number | undefined
    const check = async () => {
      const status = await probeFolderExistence(id, folder, listDirs, platform, scope)
      if (!live || status !== "exists") return
      const entry = cache.get(key)
      if (entry) timer = window.setTimeout(check, Math.max(1, entry.expires - Date.now()))
    }
    void check()
    return () => {
      live = false
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [listDirs, id, folder, canBrowse, platform, scope])
}
