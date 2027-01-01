import { useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { t } from "../../i18n/index.ts"
import { queueEditInvalidationOf, type QueueEditInvalidation } from "@/components/pi/composer/queueGuard"
import { errorCode } from "@/relay/devices"
import { canMutateRemoteQueueItem } from "@/relay/remoteQueue"
import { commandErrorText } from "./cShared"
import type { Relay } from "./types"

type EditorRelay = Pick<Relay, "remoteQueue" | "roomId" | "draftKey" | "settingsSession" | "queueEdit" | "queueFetchFullText" | "notify">
type QueueEditing = {
  id: string
  text: string
  base: string | undefined
  phase: "loading" | "ready" | "saving"
  conflict?: boolean
  note?: string | null
}

type EditState = { owner: string; draft: QueueEditing | null; interrupted?: QueueEditInvalidation }

export function useQueueEditor(relay: EditorRelay) {
  const owner = JSON.stringify([relay.settingsSession.id, relay.draftKey, relay.roomId])
  // A late full-text or version read must not save a canceled edit, even
  // if the same item is reopened before the original response arrives.
  const editSequence = useRef(0)
  useLayoutEffect(() => () => { editSequence.current += 1 }, [owner])
  const current = (sequence: number) => sequence === editSequence.current && relay.settingsSession.current()
  const [state, setState] = useState<EditState | null>(null)
  const active = state?.owner === owner ? state : null
  const editing = active?.draft
  const editingId = editing?.id ?? null
  const remoteItems = relay.remoteQueue.items
  const editInvalid = editingId == null ? null : queueEditInvalidationOf(remoteItems, editingId)
  // Drop an obsolete draft before the next render commits. A reused queue ID
  // on another computer must not inherit the text or the conflict resolution.
  if (state && !active) setState(null)
  else if (editInvalid) setState({ owner, draft: null, interrupted: editInvalid })

  const interrupted = active?.interrupted
  const announce = useEffectEvent((reason: QueueEditInvalidation) => {
    relay.notify(reason === "sent" ? t("This message has already been sent; the edited draft was not saved") : t("This message is no longer in the queue; the edited draft was not saved"), "warn")
  })
  useLayoutEffect(() => {
    if (!interrupted) return
    editSequence.current++
    announce(interrupted)
  }, [interrupted])

  const patch = (id: string, next: Partial<QueueEditing> | null) =>
    setState(cur => {
      if (cur?.owner !== owner || cur.draft?.id !== id) return cur
      return next === null ? null : { owner, draft: { ...cur.draft, ...next } }
    })
  const fetchFull = (id: string) => relay.queueFetchFullText(id)
  const beginEdit = (id: string) => {
    if (!relay.settingsSession.current()) return
    const item = relay.remoteQueue.items.find((i) => i.id === id)
    if (!item || !canMutateRemoteQueueItem(item)) {
      relay.notify(t("This message is already being sent and can’t be edited"), "warn")
      return
    }
    const sequence = ++editSequence.current
    if (!item.truncated) {
      setState({ owner, draft: { id, text: item.text, base: item.textHash, phase: "ready" } })
      return
    }
    setState({ owner, draft: { id, text: "", base: item.textHash, phase: "loading" } })
    fetchFull(id).then(
      ({ text, textHash }) => {
        if (current(sequence)) patch(id, { text, base: textHash ?? item.textHash, phase: "ready" })
      },
      (error: unknown) => {
        if (!current(sequence)) return
        patch(id, null)
        relay.notify(errorCode(error) === "payload_too_large" ? t("Content is too long. View the full text on your computer") : t("Failed to fetch the full text. Click Edit again to retry"), "warn")
      },
    )
  }
  const save = (force?: string) => {
    if (!editing || editing.phase !== "ready" || !relay.settingsSession.current()) return
    const { id, text } = editing
    if (!text.trim()) {
      patch(id, { note: t("Queued message cannot be empty") })
      return
    }
    const sequence = ++editSequence.current
    patch(id, { phase: "saving", note: null, conflict: false })
    relay.queueEdit(id, text.trim(), force ?? editing.base).then(
      () => { if (current(sequence)) patch(id, null) },
      (error: unknown) => {
        if (!current(sequence)) return
        if (errorCode(error) === "queue_conflict") {
          patch(id, { phase: "ready", conflict: true, note: t("This message was just edited elsewhere") })
        } else patch(id, { phase: "ready", note: commandErrorText(error, t("Failed to save")) })
      },
    )
  }
  const resolve = (choice: "mine" | "theirs") => {
    if (!editing || editing.phase !== "ready" || !relay.settingsSession.current()) return
    const id = editing.id
    const sequence = ++editSequence.current
    patch(id, { phase: "loading", note: null, conflict: false })
    fetchFull(id).then(
      ({ text, textHash }) => {
        if (!current(sequence)) return
        if (!textHash) {
          patch(id, { phase: "ready", conflict: true, note: t("Failed to fetch the latest content") })
        } else if (choice === "theirs") patch(id, { text, base: textHash, phase: "ready" })
        else save(textHash)
      },
      (error: unknown) => {
        if (!current(sequence)) return
        patch(id, { phase: "ready", conflict: true, note: commandErrorText(error, t("Failed to fetch the latest content")) })
      },
    )
  }
  return {
    editing: editing ? { id: editing.id, text: editing.text, phase: editing.phase, conflict: editing.conflict, note: editing.note } : null,
    beginEdit,
    onEditChange: (text: string) => editing && patch(editing.id, { text, note: editing.conflict ? editing.note : null }),
    onEditSave: () => save(),
    onEditCancel: () => {
      editSequence.current++
      setState(null)
    },
    onEditResolve: resolve,
  }
}
