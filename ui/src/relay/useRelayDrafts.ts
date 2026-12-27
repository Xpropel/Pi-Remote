import { useCallback, useEffect, useRef, useState } from "react"
import {
  DRAFTS_STORAGE_KEY, bindLegacyDraft, createDraftActions, readEditorDraft, readRoomDraft,
  reconcileRemoteDraft, roomDraftFromRaw, saveRoomDraft, sharedDraftChanged, shouldPersistDraft, tabDraftStore,
} from "./drafts.ts"

/**
 * The session controller transfers draft ownership synchronously on switch.
 * Draft text is only hydrated once an authenticated room or catalog row
 * establishes the owner. A saved address is never sufficient by itself.
 */
export function useRelayDrafts(roomId: string, selectionNonce: number, onConflict?: () => void) {
  const [tab] = useState(() => tabDraftStore())
  const [draft, setDraftState] = useState("")
  // Autosave updates the baseline but does not grant another tab permission
  // to replace text typed in this editor.
  const mode = useRef<"shared" | "editing" | "separate">("shared")
  const [draftKey, setDraftKey] = useState("")
  const draftOwnerRef = useRef("")
  const draftHydratedRef = useRef(false)
  // Page lifecycle handlers and rapid room switches can run before React commits.
  // Update the current text synchronously for edits, remote adoption and clears.
  const draftRef = useRef(draft)
  const focused = useRef(false)
  const deferred = useRef("")
  const [actions] = useState(createDraftActions)
  const setDraftOwner = useCallback((id: string) => {
    if (id === draftOwnerRef.current) return
    deferred.current = ""
    actions.switched()
    mode.current = id && readRoomDraft(id, tab) ? "separate" : "shared"
    draftOwnerRef.current = id
    setDraftKey(id)
  }, [actions, tab])
  const captureDraft = useCallback((field?: "model" | "thinking") => {
    const action = actions.capture(field)
    return { ...action, read: () => action.active() ? draftRef.current : null }
  }, [actions])
  const setDraft = useCallback((value: string) => {
    deferred.current = ""
    actions.edited()
    draftRef.current = value
    setDraftState(value)
  }, [actions])

  /** Latest draft value synced with localStorage (cross-tab baseline): distinguishes "unsaved local edit"
   *  from "stale cached value", preventing stale tabs from overwriting newer drafts from another tab. */
  const draftBaseRef = useRef("")
  /** Room key owning draftBaseRef: reconciled whenever ownership changes (subscribe/select unloaded/clearRoom). */
  const draftBaseOwnerRef = useRef("")
  const isolate = useCallback((key: string, text: string) => {
    mode.current = "separate"
    const saved = saveRoomDraft(key, text, tab)
    draftBaseRef.current = saved ? text : ""
    if (saved) onConflict?.()
  }, [tab, onConflict])
  /** Flush in-memory draft to owner storage slot immediately (blank deletes). Called before switch/clear so debounce does not drop tail.
   *  Skips write when current === base so another tab's newer draft is not overwritten. */
  const persistDraftNow = useCallback(() => {
    const key = draftOwnerRef.current
    if (!key || !draftHydratedRef.current) return
    const text = draftRef.current
    if (!shouldPersistDraft(text, draftBaseRef.current)) return
    const value = text.trim() ? text : ""
    if (mode.current === "editing") {
      // A page can be hidden before the other writer's storage event.
      if (sharedDraftChanged(key, draftBaseRef.current, value)) {
        if (value) isolate(key, value)
        else {
          mode.current = "shared"
          draftBaseRef.current = ""
        }
        return
      }
    }
    if (saveRoomDraft(key, value, mode.current === "separate" ? tab : undefined)) {
      draftBaseRef.current = text
      if (!value) mode.current = "shared"
    }
  }, [isolate, tab])
  /** Public setDraft: any write from components counts as reconciled and persistable. */
  const setDraftTracked = useCallback((value: string) => {
    draftHydratedRef.current = true
    if (mode.current !== "separate") mode.current = value || draftBaseRef.current ? "editing" : "shared"
    setDraft(value)
  }, [setDraft])
  // A pending queue transaction still owns its text. Let the explicit
  // lifecycle flush run, but avoid advertising that text to sibling tabs
  // through the normal autosave while it is already being enqueued.
  const saving = useRef<ReturnType<typeof actions.capture> | null>(null)
  const holdQueuedDraft = useCallback(() => {
    const edit = actions.capture()
    const owner = draftOwnerRef.current
    const baseline = draftBaseRef.current
    const submitted = draftRef.current
    saving.current = edit
    return (saved: boolean) => {
      if (saving.current !== edit) return
      saving.current = null
      if (!edit.unchanged() || owner !== draftOwnerRef.current) return
      if (!saved) {
        persistDraftNow()
        return
      }
      // A later draft in another tab is not the one we just saved.
      if (mode.current === "separate") saveRoomDraft(owner, "", tab)
      else {
        const stored = readRoomDraft(owner)
        if (stored && (stored === baseline || stored === submitted)) saveRoomDraft(owner, "")
      }
      mode.current = "shared"
      draftBaseRef.current = ""
      setDraft("")
    }
  }, [actions, persistDraftNow, setDraft, tab])
  const resetDraftBaseline = useCallback(() => {
    deferred.current = ""
    draftBaseRef.current = ""
    mode.current = "shared"
    draftBaseOwnerRef.current = ""
  }, [])

  const receiveDraft = useCallback((remote: string) => {
    const key = draftOwnerRef.current
    if (!key || !draftHydratedRef.current || saving.current?.unchanged()) return
    // Ignore delayed events for a value that has already changed again.
    if (mode.current === "separate" || remote !== readRoomDraft(key)) return
    if (mode.current === "editing" && draftRef.current.trim() &&
        remote !== draftRef.current && remote !== draftBaseRef.current) {
      isolate(key, draftRef.current)
      return
    }
    const merged = reconcileRemoteDraft(draftRef.current, draftBaseRef.current, remote)
    // Focus and selection can precede the first input or IME event. A
    // replacement here would move the caret and prefix the next message.
    // Keep the old baseline so a local edit still detects the conflict.
    // Clear untouched copies immediately when another tab sends or erases.
    if (merged.adopt && remote && focused.current) {
      deferred.current = remote
      return
    }
    deferred.current = ""
    draftBaseRef.current = merged.base
    if (merged.adopt) {
      mode.current = "shared"
      setDraft(merged.draft)
    }
  }, [isolate, setDraft])

  const setDraftFocused = useCallback((next: boolean) => {
    focused.current = next
    if (next || !deferred.current) return
    const remote = deferred.current
    deferred.current = ""
    receiveDraft(remote)
  }, [receiveDraft])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === DRAFTS_STORAGE_KEY) {
        const key = draftOwnerRef.current
        receiveDraft(roomDraftFromRaw(event.newValue, key))
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [receiveDraft])

  // Draft persistence baseline (cross-tab sync): align base to stored value whenever owner room changes.
  // Different input/restore vs base -> unsaved local edit; identical -> restore only, skip rewrite.
  useEffect(() => {
    const owner = draftOwnerRef.current
    if (owner === draftBaseOwnerRef.current) return
    if (owner) bindLegacyDraft(owner)
    draftBaseOwnerRef.current = owner
    draftBaseRef.current = owner ? readEditorDraft(owner) : ""
  }, [draft, draftKey, roomId, selectionNonce])

  // Draft persistence (P3-3): save 300ms after typing stops; clearing draft (send success / switch already saved)
  // deletes storage entry via the same path. Owner reads draftOwnerRef (updated synchronously at switches, independent of roomId render lag).
  // Skip write when draft === base so another tab's newer draft is not overwritten.
  useEffect(() => {
    if (!draftHydratedRef.current) return
    const key = draftOwnerRef.current
    if (!key) return
    if (!shouldPersistDraft(draft, draftBaseRef.current)) return
    const timer = window.setTimeout(() => {
      if (draftOwnerRef.current === key && !saving.current?.unchanged()) persistDraftNow()
    }, 300)
    return () => window.clearTimeout(timer)
  }, [draft, draftKey, roomId, selectionNonce, persistDraftNow])

  // Mobile browsers can freeze a page without ever issuing beforeunload.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") persistDraftNow()
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", persistDraftNow)
    window.addEventListener("beforeunload", persistDraftNow)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", persistDraftNow)
      window.removeEventListener("beforeunload", persistDraftNow)
    }
  }, [persistDraftNow])

  return {
    draft, draftKey, setDraft, setDraftTracked, setDraftFocused, captureDraft, holdQueuedDraft, setDraftOwner, draftRef, draftOwnerRef, draftHydratedRef, persistDraftNow, resetDraftBaseline,
  }
}
