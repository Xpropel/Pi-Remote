import { useId, useState, type KeyboardEvent } from "react"
import { usePiLayer } from "@/components/pi/shared/layers"
import {
  activeOptionIndex,
  composerTriggerOf,
  nextOptionIndex,
  removeMentionQuery,
  slashMenuGroups,
  triggerSignature,
  type PiComposerTrigger,
} from "@/pi/model/composerInput"
import { insertMentionAt, mentionFitsInline } from "./mentionInline"
import { filterMentions } from "./options"
import type { SlashGroup, SlashRow } from "./types"

/** DOM id for a slash menu row (referenced by composer aria-activedescendant). */
export function slashRowId(listId: string, key: string): string {
  return `${listId}-slash-${key}`
}

/** DOM id for @ menu row `i`. */
export function mentionRowId(listId: string, index: number): string {
  return `${listId}-mention-${index}`
}

export interface ComposerAssistOptions {
  /** Input is usable (not read-only/disabled) and menus are allowed (`menusEnabled` from composerBlockOf). */
  enabled: boolean
  /** Phone: Enter always inserts a newline (design §4.2 rule 8); do not select menu items with Enter, use tap instead. */
  phone: boolean
  draft: string
  /** Caret offset (input selectionStart). */
  caret: number
  /** Update draft and move caret to `caret`. */
  setDraft: (next: string, caret: number) => void
  /** Empty-query browsing groups; omitted = disable slash menu. */
  slashGroups?: SlashGroup[]
  /** Called when selecting a slash command; omitted = insert "/command " into draft. */
  onSlashCommand?: (row: SlashRow) => void
  /** @ mention candidate pool; omitted = disable @ menu. */
  mentionPool?: readonly string[]
  /** Attached mention chips (added elsewhere or paths containing spaces that cannot be inlined). */
  mentions: readonly string[]
  /** Paths that cannot be written inline attach as a chip; inlineable paths insert at the caret. */
  addMention: (path: string) => void
}

/**
 * Slash / @ menu hook attached to the composer input (P4 lane c, PLAN 4.1 / 4.5; design E08 E09, §4.7 focus table "slash / @ menu"):
 *   - Opened by draft content (`composerTriggerOf`); focus stays in input and active row uses `aria-activedescendant`;
 *   - Up/Down move, Enter/Tab select (Enter ignored on phone), Esc closes; handled keys call preventDefault (so shell Esc layering does not stop generation);
 *   - Registers `usePiLayer(open, "menu")` while open: Cmd shortcuts disabled; Esc closes via layer stack if focus left the input.
 * The menu itself is rendered by PiComposerAssistMenu (PiComposerMenu.tsx).
 */
export function useComposerAssist(o: ComposerAssistOptions) {
  const listId = useId()
  const trigger: PiComposerTrigger | null = o.enabled
    ? composerTriggerOf(o.draft, o.caret, { slash: o.slashGroups != null, mention: o.mentionPool != null, mentionCount: o.mentions.length })
    : null
  const sig = triggerSignature(trigger)
  // Menu dismissed via Esc: keep closed while signature (draft/caret) stays unchanged.
  const [dismissed, setDismissed] = useState<string | null>(null)
  const open = trigger != null && sig !== dismissed
  const groups = trigger?.kind === "slash" ? slashMenuGroups(o.slashGroups ?? [], trigger.query) : []
  const slashRows = groups.flatMap((g) => g.rows)
  const mentionRows = trigger?.kind === "mention" ? filterMentions(o.mentionPool ?? [], trigger.query, o.mentions) : []
  const count = trigger?.kind === "slash" ? slashRows.length : mentionRows.length
  const enabledRows = Array.from({ length: count }, () => true)
  // Reset active row to 0 whenever the menu signature changes (new query).
  const [wanted, setWanted] = useState<{ sig: string; index: number }>({ sig: "", index: 0 })
  const activeIndex = open ? activeOptionIndex(enabledRows, wanted.sig === sig ? wanted.index : 0) : -1
  const activeId =
    activeIndex < 0
      ? undefined
      : trigger?.kind === "slash"
        ? slashRowId(listId, slashRows[activeIndex]!.key)
        : mentionRowId(listId, activeIndex)

  const dismiss = () => setDismissed(sig)
  usePiLayer(open, "menu", dismiss)

  const select = (index: number) => {
    if (!trigger) return
    if (trigger.kind === "slash") {
      const row = slashRows[index]
      if (!row) return
      if (o.onSlashCommand) o.onSlashCommand(row)
      else o.setDraft(`${row.name} `, row.name.length + 1)
      return
    }
    const path = mentionRows[index]
    if (!path) return
    if (mentionFitsInline(path)) {
      const next = insertMentionAt(o.draft, trigger.start, o.caret, path)
      o.setDraft(next.draft, next.caret)
      return
    }
    const next = removeMentionQuery(o.draft, trigger.start, o.caret)
    o.setDraft(next.draft, next.caret)
    o.addMention(path)
  }

  /** Call first in input onKeyDown; returns true if handled (preventDefault already called). */
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false
    const plain = !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
    if (event.key === "Escape" && plain) {
      event.preventDefault()
      dismiss()
      return true
    }
    if (activeIndex < 0 || !plain) return false
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      setWanted({ sig, index: nextOptionIndex(enabledRows, activeIndex, event.key) })
      return true
    }
    if ((event.key === "Enter" && !o.phone) || event.key === "Tab") {
      event.preventDefault()
      // A held IME confirmation must not also pick the newly matched row.
      if (event.key === "Enter" && event.repeat) return true
      select(activeIndex)
      return true
    }
    return false
  }

  return {
    listId,
    open,
    trigger,
    groups,
    mentionRows,
    activeIndex,
    activeId,
    setActiveIndex: (index: number) => setWanted({ sig, index }),
    select,
    onKeyDown,
    /** Attributes spread onto the input (textbox supports aria-activedescendant / aria-controls / aria-autocomplete). */
    inputAria: {
      "aria-autocomplete": "list" as const,
      "aria-controls": open ? listId : undefined,
      "aria-activedescendant": activeId,
    },
  }
}

export type ComposerAssist = ReturnType<typeof useComposerAssist>
