/**
 * P11 sidebar local-state hook (pin / archive / folder collapse; shared arch module, not variant code).
 *
 * Isolation guard forbids variant code from touching localStorage directly -- adapters call this hook;
 * storage / tolerance / scoping stay in storage.ts (pure functions), while this file wires React state.
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import {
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

function readSidebarLocal(): PiSidebarLocalState {
  if (typeof window === "undefined") return emptySidebarLocalState()
  try {
    return parseSidebarLocalState(window.localStorage.getItem(PI_SIDEBAR_LOCAL_STORAGE_KEY))
  } catch {
    return emptySidebarLocalState()
  }
}

export interface SidebarLocalState {
  scope: string
  scopeState: PiSidebarScopeState
  pins: readonly string[]
  archives: readonly string[]
  togglePin: (sessionKey: string) => void
  toggleArchive: (sessionKey: string) => void
  /** collapsedNow = currently displayed collapse state (fixes attention-expanded groups); uses stored value if omitted */
  toggleFolder: (groupId: string, collapsedNow?: boolean) => void
  /** Expand the group if never manually toggled (used for the active session's group); leaves manual toggles alone */
  revealFolder: (groupId: string) => void
  workspaceName: (groupKey: string) => string | undefined
  renameWorkspace: (groupKey: string, name: string) => void
  clearScope: () => void
}

export function useSidebarLocalState(accountId: string | undefined | null, deviceId: string | undefined | null): SidebarLocalState {
  const scope = useMemo(() => sidebarStorageScope(accountId, deviceId), [accountId, deviceId])
  const [state, setState] = useState<PiSidebarLocalState>(readSidebarLocal)
  useEffect(() => {
    const onLocal = (next: PiSidebarLocalState) => setState(next)
    localListeners.add(onLocal)
    const onStorage = (event: StorageEvent) => {
      if (event.key === PI_SIDEBAR_LOCAL_STORAGE_KEY) setState(readSidebarLocal())
    }
    window.addEventListener("storage", onStorage)
    return () => {
      localListeners.delete(onLocal)
      window.removeEventListener("storage", onStorage)
    }
  }, [])
  const scopeState = useMemo(() => sidebarScopeStateOf(state, scope), [state, scope])
  const persist = useCallback((next: PiSidebarLocalState) => {
    setState(next)
    try {
      window.localStorage.setItem(PI_SIDEBAR_LOCAL_STORAGE_KEY, serializeSidebarLocalState(next))
    } catch {
      // Private mode / quota exceeded: stays usable in-session without pretending it persisted
    }
    publishSidebarLocal(next)
  }, [])
  const togglePin = useCallback((key: string) => persist(toggleSidebarPin(state, scope, key)), [persist, state, scope])
  const toggleArchive = useCallback((key: string) => persist(toggleSidebarArchive(state, scope, key)), [persist, state, scope])
  const toggleFolder = useCallback((groupId: string, collapsedNow?: boolean) => {
    const cur = sidebarScopeStateOf(state, scope)
    persist(setSidebarFolderCollapsed(state, scope, groupId, collapsedNow === undefined ? !(cur.folders[groupId] ?? true) : !collapsedNow))
  }, [persist, state, scope])
  const revealFolder = useCallback((groupId: string) => {
    if (sidebarScopeStateOf(state, scope).folders[groupId] !== undefined) return
    persist(setSidebarFolderCollapsed(state, scope, groupId, false))
  }, [persist, state, scope])
  const workspaceName = useCallback((groupKey: string) => workspaceCustomName(state, scope, groupKey), [state, scope])
  const renameWorkspace = useCallback((groupKey: string, name: string) => persist(setWorkspaceCustomName(state, scope, groupKey, name)), [persist, state, scope])
  const clearScope = useCallback(() => {
    const next = parseSidebarLocalState(state)
    delete next.scopes[scope]
    persist(next)
  }, [persist, state, scope])
  return { scope, scopeState, pins: scopeState.pins, archives: scopeState.archives, togglePin, toggleArchive, toggleFolder, revealFolder, workspaceName, renameWorkspace, clearScope }
}
