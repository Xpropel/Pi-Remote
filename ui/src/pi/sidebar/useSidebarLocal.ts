/**
 * P11 sidebar local-state hook (pin / archive / folder collapse; shared arch module, not variant code).
 *
 * Isolation guard forbids variant code from touching localStorage directly -- adapters call this hook;
 * storage / tolerance / scoping stay in storage.ts (pure functions), while this file wires React state.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import {
  adoptSidebarScope,
  clearSidebarSessions,
  clearSidebarScope,
  ownedSidebarScope,
  type SidebarOwner,
  PI_SIDEBAR_LOCAL_STORAGE_KEY,
  emptySidebarLocalState,
  parseSidebarLocalState,
  serializeSidebarLocalState,
  setSidebarFolderCollapsed,
  setWorkspaceCustomName,
  sidebarScopeStateOf,
  sidebarStorageScope,
  toggleSidebarArchive,
  toggleSidebarPin,
  workspaceCustomName,
  type PiSidebarLocalState,
  type PiSidebarScopeState,
} from "./storage.ts"

/**
 * Same-tab pin/archive sync: sidebar and shortcut dispatch each hold a useSidebarLocalState instance,
 * and writing storage alone won't re-render sibling instances. Module-level listeners broadcast latest state
 * (even when storage write fails); cross-tab sync relies on the storage event.
 */
const localListeners = new Set<(state: PiSidebarLocalState) => void>()

export function subscribeSidebarLocal(listener: (state: PiSidebarLocalState) => void): () => void {
  localListeners.add(listener)
  return () => {
    localListeners.delete(listener)
  }
}

export function publishSidebarLocal(next: PiSidebarLocalState): void {
  for (const listener of [...localListeners]) listener(next)
}

let snapshot = emptySidebarLocalState()
let lastRaw: string | null | undefined

export function readSidebarLocal(): PiSidebarLocalState {
  if (typeof window === "undefined") return snapshot
  try {
    const raw = window.localStorage.getItem(PI_SIDEBAR_LOCAL_STORAGE_KEY)
    if (raw !== lastRaw) {
      snapshot = parseSidebarLocalState(raw)
      lastRaw = raw
    }
  } catch { /* Private browsers can still use this tab's local state. */ }
  return snapshot
}

function subscribe(listener: () => void): () => void {
  const stop = subscribeSidebarLocal(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === PI_SIDEBAR_LOCAL_STORAGE_KEY || event.key === null) listener()
  }
  window.addEventListener("storage", onStorage)
  return () => {
    stop()
    window.removeEventListener("storage", onStorage)
  }
}

// Read the latest revision at the point of mutation. Sidebar, shortcuts
// and mobile actions may all have rendered before the last storage event.
function change(mutate: (state: PiSidebarLocalState) => PiSidebarLocalState): boolean {
  const current = readSidebarLocal()
  const next = mutate(current)
  if (current === next) return true
  let saved = false
  try {
    const raw = serializeSidebarLocalState(next)
    window.localStorage.setItem(PI_SIDEBAR_LOCAL_STORAGE_KEY, raw)
    lastRaw = raw
    saved = true
  } catch { /* Keep this tab usable and signal the failure to the caller. */ }
  snapshot = next
  publishSidebarLocal(next)
  return saved
}

export function purgeSidebar(owner: SidebarOwner, deviceId: string, ids: readonly string[]) {
  return change(state => clearSidebarSessions(state, owner, deviceId, ids))
}

export interface SidebarLocalState {
  scope: string
  scopeState: PiSidebarScopeState
  pins: readonly string[]
  archives: readonly string[]
  togglePin: (sessionKey: string) => void
  toggleArchive: (sessionKey: string, displayedArchived?: boolean) => void
  /** collapsedNow = currently displayed collapse state (fixes attention-expanded groups); uses stored value if omitted */
  toggleFolder: (groupId: string, collapsedNow?: boolean) => void
  /** Expand the group if never manually toggled (used for the active session's group); leaves manual toggles alone */
  revealFolder: (groupId: string) => void
  workspaceName: (groupKey: string) => string | undefined
  renameWorkspace: (groupKey: string, name: string) => void
  setGroupsCollapsed: (groupIds: readonly string[], collapsed: boolean) => void
  clearScope: () => void
}

export function useSidebarLocalState(
  displayName: string, deviceId: string, owner?: SidebarOwner,
): SidebarLocalState {
  const legacy = sidebarStorageScope(displayName, deviceId)
  const scope = owner && deviceId ? ownedSidebarScope(owner, deviceId) : legacy
  const state = useSyncExternalStore(subscribe, readSidebarLocal, readSidebarLocal)
  useEffect(() => {
    if (scope !== legacy) change(current => adoptSidebarScope(current, legacy, scope))
  }, [legacy, scope])

  const scopeState = useMemo(() => sidebarScopeStateOf(state, scope), [state, scope])
  const togglePin = useCallback((key: string) => change(s => toggleSidebarPin(s, scope, key)), [scope])
  const toggleArchive = useCallback((key: string, displayedArchived?: boolean) =>
    change(s => toggleSidebarArchive(s, scope, key, Date.now(), displayedArchived)), [scope])
  const toggleFolder = useCallback((groupId: string, collapsedNow?: boolean) => change(s => {
    const cur = sidebarScopeStateOf(s, scope)
    return setSidebarFolderCollapsed(s, scope, groupId, collapsedNow === undefined ? !(cur.folders[groupId] ?? true) : !collapsedNow)
  }), [scope])
  const setGroupsCollapsed = useCallback((groupIds: readonly string[], collapsed: boolean) => change(s =>
    groupIds.reduce((next, group) => setSidebarFolderCollapsed(next, scope, group, collapsed), s),
  ), [scope])
  const revealFolder = useCallback((groupId: string) => change(s =>
    s.scopes[scope]?.folders[groupId] === undefined ? setSidebarFolderCollapsed(s, scope, groupId, false) : s,
  ), [scope])
  const workspaceName = useCallback((groupKey: string) => workspaceCustomName(state, scope, groupKey), [state, scope])
  const renameWorkspace = useCallback((groupKey: string, name: string) => change(s => setWorkspaceCustomName(s, scope, groupKey, name)), [scope])
  const clearScope = useCallback(() => change(s => clearSidebarScope(s, scope)), [scope])
  return {
    scope, scopeState, pins: scopeState.pins, archives: scopeState.archives,
    togglePin, toggleArchive, toggleFolder, setGroupsCollapsed, revealFolder, workspaceName, renameWorkspace, clearScope,
  }
}
