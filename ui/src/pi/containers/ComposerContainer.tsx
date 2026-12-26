import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type PointerEvent, type ReactNode } from "react"
import { GhostIconButton } from "@/components/kit"
import { Mic, MicOff, X } from "@/components/kit/icons"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { ModelExplainerCard } from "@/components/kit/menu/ModelExplainerCard"
import {
  PiAttachMenu,
  PiComposerDock,
  PiDeliveryOptions,
  PiMenuCloseContext,
  PiMentionMenu,
  PiModelMenu,
  PiQueueEditFooter,
  PiQueuePanel,
  PiSlashMenu,
  type CHostMessage,
  type CImage,
  type PiAttachPick,
  type PiTrayItem,
  type SlashGroup,
  type SlashRow,
} from "@/components/pi/composer"
import { PiSheet } from "@/components/pi/shared"
import { usePiStatic } from "@/components/pi/shared/layers"
import { C_EXPLAINER_ORANGE } from "@/components/pi/composer/styles"
import { collectTranscriptFiles, mentionLabel, mergeMentionCandidates, viewedMentionFiles } from "@/chat/composer/mention"
import { expandMentionText } from "@/chat/composer/mention"
import { decodeTextFile, insertFileBlock, TEXT_FILE_MAX_BYTES } from "@/chat/composerTools"
import { matchExactModel, matchResourceCommand, matchThinkingLevel, parseResourceCommands, parseSlashDetailed, resourceCommandText, resourceExecArgs, withoutSlash, type ResourceCommand } from "@/chat/slashParse"
import { frequentSlashNames, loadSlashUsage, noteSlashCommandUsed, SLASH_USAGE_EVENT, SLASH_USAGE_MAX_ENTRIES, SLASH_USAGE_STORAGE_KEY } from "@/chat/slashUsage"
import { useNow } from "@/pi/hooks/useNow"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { useVoiceDictation } from "@/pi/hooks/useVoiceDictation"
import { isAndroidNative } from "@/platform/android"
import { hapticImpact, hapticSelection, hapticWarning } from "@/platform/haptics"
import { useSettingsEffectiveBool } from "@/pi/settings/pages/settingsWriteHooks"
import { rememberMobileSettingsPage, rememberSettingsPage } from "@/pi/settings/rememberPage"
import { useTranscriptStick } from "@/pi/hooks/useTranscriptStick"
import { changesOfSessionCached, createChangesCache } from "@/components/pi/composer/sessionChanges"
import { mentionPathsIn } from "@/components/pi/composer/mentionInline"
import { queueEditInvalidationOf, sharedSendNowLock } from "@/components/pi/composer/queueGuard"
import { composerTriggerOf, slashMenuGroups } from "@/pi/model/composerInput"
import { composerViewOf, PI_SLOW_ACK_MS } from "@/pi/model/composerView"
import { modelContextWindowOf, modelExplainerOf } from "@/pi/model/models"
import { PROMPT_RECALL_IDLE, promptHistoryKey, promptRecallAfterDraft, promptRecallStep, type PromptRecall, type PromptRecallKey } from "@/pi/model/promptRecall"
import { SLASH_BUILTINS_COPY } from "@/pi/model/slashBuiltins"
import { slashBrowseGroupsOf, slashBuiltinRows, slashResourceOf } from "@/pi/model/slashMenu"
import { toolWeightOf } from "@/pi/model/toolWeight"
import { subagentsOf } from "@/pi/model/transcriptView"
import { queueSectionsOf, queueSummary, trayItemsOf, type PiQueueSection, type PiTrayInput } from "@/pi/model/tray"
import { compactionNumbersOf, compactionResultText } from "@/relay/compactionResult"
import { normalizeSendImageMime, toolDisplayState } from "@/relay/transcript"
import { contextReadout } from "@/relay/contextUsage"
import { errorCode } from "@/relay/devices"
import { onDraftPersistFailure, readDraftImages, saveDraftImages } from "@/relay/drafts"
import { pageLinkView } from "@/relay/presence"
import { canMutateRemoteQueueItem } from "@/relay/remoteQueue"
import type { ScheduleCreateInput } from "@/relay/schedule"
import { ApprovalContainer } from "./ApprovalContainer"
import { importImageFiles } from "./cImages"
import {
  C_IDS,
  commandErrorText,
  commandsReady,
  copyToClipboard,
  runRegenerateNow,
  modelPillOf,
  sessionLoaded,
  useLegacyStyle,
  useModelActions,
  useModelData,
  useRelayCommand,
} from "./cShared"
import { TaskPanelContainer } from "./TaskPanelContainer"
import { openPiDialog, PI_UI_IDS, type PiContainerProps, type PiSessionExtras, type Relay } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * composer (plan §7.3 composer-keyboard / slash-menu / mention-menu / attach-menu / model-menu / queue-panel, P5.5, lane c).
 * Data: draft / setDraft, composer (deriveComposer via useComposerUi, unchanged), pendingImages / pendingFiles, sendText, abort, model / thinkingLevel...
 * - Black circle button, read-only, menu toggles: PiComposerDock computes via composerBlockOf(state, ui.blockedBy); placeholder and reason: composerReasonOf (via model/composerView.ts, D14).
 * - tray: trayItemsOf({ ..., outbox: relay.outbox, linkOk, deviceOnline }); queue panel queueSectionsOf(remoteQueue, localQueue, relay.outbox, linkOk, deviceOnline).
 * - status.extra = extStatus.statuses (max 2 segments, 24 chars each, truncated by status row); status.context shows warning ring only when trusted and >= 70% (in status row).
 * Cross-lane (R2/p5-lanes.md §2): approval slot mounts lane b ApprovalContainer (renders nothing when empty, outer dock frame empty:hidden);
 * panel slot mounts lane b TaskPanelContainer when ui.menu?.id === PI_UI_IDS.tasks; "Scroll to bottom" uses lane b useTranscriptStick();
 * extras (from lane a): statusTrailing → dock statusTrailing, statusCopy → status.copy.
 * Static mode (#/live screenshots): omit PiMenu / in-input menus; render statically per gallery layout (p4-lanes §1.3).
 */

/* ======================= Shared data hooks (ids, useRelayCommand, model data in ./cShared.ts) ======================= */

/** branch from get_git_branch (extension returns { branch, repoRoot, detached }, verified in G11); null if absent */
function useGitBranch(relay: Relay): string | null {
  const res = useRelayCommand(relay.runCommand, commandsReady(relay) ? "get_git_branch" : null, undefined, relay.roomId)
  const data = res.data as { branch?: unknown } | undefined
  return res.phase === "ready" && typeof data?.branch === "string" && data.branch ? data.branch : null
}

/** Local resource commands (get_commands): fetched once on entering room; empty list on failure (/xxx sends as plain text) */
function useSlashResources(relay: Relay): ResourceCommand[] {
  const res = useRelayCommand(relay.runCommand, commandsReady(relay) ? "get_commands" : null, undefined, `${relay.roomId}|${relay.selectionNonce}`)
  return useMemo(() => (res.phase === "ready" ? parseResourceCommands(res.data) : []), [res.phase, res.data])
}

/** Ordering for Frequent group in slash menu (localStorage usage counts; synced across tabs/instances) */
function useSlashUsageOrder(): string[] {
  const [usage, setUsage] = useState(() => loadSlashUsage())
  useEffect(() => {
    const refresh = () => setUsage(loadSlashUsage())
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SLASH_USAGE_STORAGE_KEY) refresh()
    }
    window.addEventListener(SLASH_USAGE_EVENT, refresh)
    window.addEventListener("storage", onStorage)
    return () => {
      window.removeEventListener(SLASH_USAGE_EVENT, refresh)
      window.removeEventListener("storage", onStorage)
    }
  }, [])
  return useMemo(() => frequentSlashNames(usage, SLASH_USAGE_MAX_ENTRIES), [usage])
}

/** Model menu content (shared by dock and new session). Static: hoverKey = ui.arg (hovered row in screenshot), explainer matches gallery */
export function ModelMenuContent({
  relay,
  variant,
  data,
  hoverKey,
  isStatic,
  onConfigureModels,
}: {
  relay: Relay
  variant: "desktop" | "phone"
  data: ReturnType<typeof useModelData>
  hoverKey?: string
  isStatic: boolean
  /** Empty-state action (redesign section 7): the host opens the host settings; the menu itself only forwards the click */
  onConfigureModels?: () => void
}) {
  const actions = useModelActions(relay)
  const explainerFor = (key: string): ReactNode => {
    const row = data.rows.find((m) => m.key === key)
    if (!row) return null
    const ex = modelExplainerOf(row, modelContextWindowOf(data.raw, key))
    // Only models with a cost note show the card (design: sole orange accent across product, here and inline on phone); cost line uses Pi warning orange
    if (!ex.cost) return null
    return <ModelExplainerCard data-cw-id="pi-model-explainer" explainer={ex} className={C_EXPLAINER_ORANGE} />
  }
  if (variant === "phone") {
    return (
      <PiModelMenu
        variant="phone"
        models={data.rows}
        thinkingLevels={data.segments}
        thinking={relay.thinkingLevel}
        onSelectModel={(key) => actions.selectModel(key, data.rows)}
        onThinkingChange={actions.setThinking}
        onConfigureModels={onConfigureModels}
        listPhase={data.listPhase}
        listError={data.listError}
        onRetry={data.reload}
      />
    )
  }
  if (isStatic) {
    return (
      <PiModelMenu
        static
        variant="desktop"
        models={data.rows}
        thinkingLevels={data.segments}
        thinking={relay.thinkingLevel}
        hoverKey={hoverKey}
        explainer={hoverKey ? explainerFor(hoverKey) : undefined}
        onConfigureModels={onConfigureModels}
      />
    )
  }
  return (
    <PiModelMenu
      variant="desktop"
      models={data.rows}
      thinkingLevels={data.segments}
      thinking={relay.thinkingLevel}
      onSelectModel={(key) => actions.selectModel(key, data.rows)}
      onThinkingChange={actions.setThinking}
      explainerFor={explainerFor}
      onConfigureModels={onConfigureModels}
      listPhase={data.listPhase}
      listError={data.listError}
      onRetry={data.reload}
    />
  )
}

/** S2 waiting > 200ms without ack: show "Sending..." below box (design §1.6) */
function useSlowAck(active: boolean): boolean {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => setSlow(true), PI_SLOW_ACK_MS)
    return () => {
      window.clearTimeout(timer)
      // Reset timer for next send
      setSlow(false)
    }
  }, [active])
  return active && slow
}

/**
 * Desktop ↑ / ↓ prompt history (design K04, PLAN §7.3 composer-keyboard; mirrors legacy style/faces.tsx ComposerBody, pure logic in model/promptRecall.ts).
 * Browse state lives in a ref (read/written on keydown, no re-render); exits on room change, history update (new send), or draft edit (typing, slash/fork fill).
 * Disabled on phone (container passes no callbacks).
 */
function usePromptRecall(relay: Relay): (key: PromptRecallKey) => boolean {
  const recall = useRef<PromptRecall>(PROMPT_RECALL_IDLE)
  const items = relay.transcript.items
  const historyKey = useMemo(() => promptHistoryKey(items), [items])
  const roomId = relay.roomId
  const draft = relay.draft
  useEffect(() => {
    recall.current = PROMPT_RECALL_IDLE
  }, [historyKey, roomId])
  useEffect(() => {
    recall.current = promptRecallAfterDraft(recall.current, draft)
  }, [draft])
  return (key) => {
    const step = promptRecallStep(recall.current, items, key)
    if (!step) return false
    recall.current = step.state
    relay.setDraft(step.text)
    return true
  }
}

/** Link status: treat browser offline as "reconnecting" (pageLinkView, shared by account area and status line; linkOk = authed && browserOnline) */
function linkOf(relay: Relay, now: number) {
  return pageLinkView(relay, now)
}

function deviceOf(relay: Relay): { name: string; online: boolean; platform?: string | null } | null {
  return relay.deviceMode && relay.selectedDevice
    ? { name: relay.selectedDevice.name, online: relay.selectedDevice.online, platform: relay.selectedDevice.platform }
    : null
}

/** Three queue panel sections → PiQueuePanel remote / host / outbox */
function queuePanelData(relay: Relay, sections: PiQueueSection[]) {
  const local = sections.find((s) => s.kind === "local")
  const host: { steering: CHostMessage[]; followUp: CHostMessage[] } = { steering: [], followUp: [] }
  for (const item of local?.kind === "local" ? local.items : []) {
    const message: CHostMessage = { role: "user", content: item.text, timestamp: 0 }
    if (item.segment === "steer") host.steering.push(message)
    else host.followUp.push(message)
  }
  const outboxSection = sections.find((s) => s.kind === "outbox")
  const outbox =
    outboxSection?.kind === "outbox"
      ? {
          title: outboxSection.title,
          items: outboxSection.items,
        }
      : null
  return { remote: relay.remoteQueue, host, outbox }
}

type QueueEditing = { id: string; text: string; base: string | undefined; phase: "loading" | "ready" | "saving"; conflict?: boolean; note?: string | null }

/**
 * Data and actions for queue panel (shared by desktop tray popover / phone half-sheet). Edit mirrors chat/composer/RemoteQueueCard.tsx:
 * fetch full text for truncated items first (read-only + note if fetch fails); save sends baseHash (optimistic concurrency); on queue_conflict keep draft,
 * show "Modified elsewhere", offer "Use mine" (overwrite with latest hash explicitly chosen by user) / "Use latest" (replace with latest text).
 */
function useQueue(relay: Relay) {
  // Queue "Send now" interrupt / wait-for-tool: legacy key queueSend (read until P7 pref migration, see model/legacyStyle.ts)
  const legacy = useLegacyStyle()
  // A late full-text or version read must not save a canceled edit, even
  // if the same item is reopened before the original response arrives.
  const editSequence = useRef(0)
  useLayoutEffect(() => () => { editSequence.current += 1 }, [relay.roomId])
  const [editing, setEditing] = useState<QueueEditing | null>(null)
  const linkOk = relay.authed && relay.browserOnline
  const deviceOnline = deviceOf(relay)?.online ?? true
  const sections = queueSectionsOf(relay.remoteQueue.items, relay.queue, relay.outbox, linkOk, deviceOnline)
  const data = queuePanelData(relay, sections)
  const fail = (error: unknown) => relay.notify(commandErrorText(error, t("Queue operation failed")), "bad")
  const patch = (id: string, next: Partial<QueueEditing> | null) =>
    setEditing((cur) => (!cur || cur.id !== id ? cur : next === null ? null : { ...cur, ...next }))
  const fetchFull = (id: string) => relay.queueFetchFullText(id)
  // Per-id in-flight lock for "Send now" (UI perf M-6): rapid clicks send only one frame until previous resolves/fails.
  // F4: the in-transcript queued-bubble actions share this same lock instance.
  const sendNowLock = sharedSendNowLock
  // Item left pending (injected / sent / failed / cancelled elsewhere): discard edit draft and notify explicitly,
  // never let it silently vanish (UI perf M-6: editability was previously checked only when opening editor)
  const editingId = editing?.id ?? null
  const remoteItems = relay.remoteQueue.items
  const notify = relay.notify
  const editInvalid = editingId == null ? null : queueEditInvalidationOf(remoteItems, editingId)
  useEffect(() => {
    if (editingId == null || editInvalid == null) return
    editSequence.current++
    // External frame (remote_queue_state) → local edit state: must sync in effect; avoid firing notices during render
    // eslint-disable-next-line react/set-state-in-effect
    setEditing(null)
    notify(editInvalid === "sent" ? t("This message has already been sent; the edited draft was not saved") : t("This message is no longer in the queue; the edited draft was not saved"), "warn")
  }, [editingId, editInvalid, notify])
  const beginEdit = (id: string) => {
    const item = relay.remoteQueue.items.find((i) => i.id === id)
    if (!item || !canMutateRemoteQueueItem(item)) {
      relay.notify(t("This message is already being sent and can’t be edited"), "warn")
      return
    }
    const sequence = ++editSequence.current
    if (!item.truncated) {
      setEditing({ id, text: item.text, base: item.textHash, phase: "ready" })
      return
    }
    setEditing({ id, text: "", base: item.textHash, phase: "loading" })
    fetchFull(id).then(
      ({ text, textHash }) => {
        if (sequence === editSequence.current) patch(id, { text, base: textHash ?? item.textHash, phase: "ready" })
      },
      (error: unknown) => {
        if (sequence !== editSequence.current) return
        patch(id, null)
        relay.notify(errorCode(error) === "payload_too_large" ? t("Content is too long. View the full text on your computer") : t("Failed to fetch the full text. Click Edit again to retry"), "warn")
      },
    )
  }
  const save = (force?: string) => {
    if (!editing || editing.phase !== "ready") return
    const { id, text } = editing
    if (!text.trim()) {
      patch(id, { note: t("Queued message cannot be empty") })
      return
    }
    const sequence = ++editSequence.current
    patch(id, { phase: "saving", note: null, conflict: false })
    relay.queueEdit(id, text.trim(), force ?? editing.base).then(
      () => { if (sequence === editSequence.current) patch(id, null) },
      (error: unknown) => {
        if (sequence !== editSequence.current) return
        if (errorCode(error) === "queue_conflict") {
          patch(id, { phase: "ready", conflict: true, note: t("This message was just edited elsewhere") })
        } else patch(id, { phase: "ready", note: commandErrorText(error, t("Failed to save")) })
      },
    )
  }
  const resolve = (choice: "mine" | "theirs") => {
    if (!editing || editing.phase !== "ready") return
    const id = editing.id
    const sequence = ++editSequence.current
    patch(id, { phase: "loading", note: null, conflict: false })
    fetchFull(id).then(
      ({ text, textHash }) => {
        if (sequence !== editSequence.current) return
        if (!textHash) {
          patch(id, { phase: "ready", conflict: true, note: t("Failed to fetch the latest content") })
        } else if (choice === "theirs") patch(id, { text, base: textHash, phase: "ready" })
        else save(textHash)
      },
      (error: unknown) => {
        if (sequence !== editSequence.current) return
        patch(id, { phase: "ready", conflict: true, note: commandErrorText(error, t("Failed to fetch the latest content")) })
      },
    )
  }
  return {
    ...data,
    // Schedule section (D-§3): current room schedule list + create/cancel; armed count joins panel count -- panel must open
    // even when only scheduled items remain (both render gates check count > 0).
    schedules: relay.schedules,
    onScheduleCancel: (id: string) => {
      void relay.cancelSchedule(id).catch(fail)
    },
    onScheduleCreate: relay.serverCaps.includes("room.schedule") && !relay.roomCryptoStatus && relay.roomId
      ? (input: ScheduleCreateInput) => relay.createSchedule(input, relay.roomId)
      : undefined,
    scheduleSegment: (relay.sendMode === "follow_up" ? "follow_up" : "steer") as "steer" | "follow_up",
    count:
      relay.remoteQueue.items.filter((i) => i.status === "pending").length +
      relay.queue.steering.length +
      relay.queue.followUp.length +
      (data.outbox?.items.length ?? 0) +
      relay.schedules.filter((s) => s.state === "armed").length,
    editing: editing ? { id: editing.id, text: editing.text, phase: editing.phase, conflict: editing.conflict, note: editing.note } : null,
    beginEdit,
    onEditChange: (text: string) => editing && patch(editing.id, { text, note: editing.conflict ? editing.note : null }),
    onEditSave: () => save(),
    onEditCancel: () => {
      editSequence.current++
      setEditing(null)
    },
    onEditResolve: resolve,
    onAction: (id: string, action: "send-now" | "edit" | "cancel") => {
      if (action === "cancel") void relay.queueCancel(id).catch(fail)
      // "Send now" follows "When sending queued message immediately" setting (legacy queueSend: interrupt / wait for current tool).
      // Ignore duplicate clicks while the same id is in flight (UI perf M-6)
      else if (action === "send-now") {
        if (!sendNowLock.begin(id)) return
        void relay.queueSendNow(id, legacy.queueSend === "interrupt").then(
          () => sendNowLock.end(id),
          (error: unknown) => {
            sendNowLock.end(id)
            fail(error)
          },
        )
      } else beginEdit(id)
    },
    onOutboxAction: (cid: string, action: "cancel" | "retry", reviewed?: boolean) => (action === "cancel" ? relay.outboxCancel(cid) : relay.outboxRetry(cid, reviewed)),
  }
}

/**
 * "Edit item N" request (arg = item id from openQueueEdit): enter editing for that item, then clear arg --
 * otherwise cancelling and re-clicking the same item would not re-trigger because arg stayed unchanged.
 */
function useQueueEditRequest(arg: string | undefined, queue: Pick<ReturnType<typeof useQueue>, "editing" | "beginEdit">, dropArg: () => void) {
  const latest = useRef({ queue, dropArg })
  useLayoutEffect(() => {
    latest.current = { queue, dropArg }
  })
  useEffect(() => {
    if (!arg) return
    const { queue: q, dropArg: drop } = latest.current
    if (q.editing?.id !== arg) q.beginEdit(arg)
    drop()
  }, [arg])
}

/** Empty candidate pool when draft has no @: stable empty array avoids allocating a new ref per render (UI perf M-2) */
const EMPTY_MENTION_POOL: string[] = []

/* ======================= Slash command execution ======================= */

const BUILTIN_ROWS = slashBuiltinRows(SLASH_BUILTINS_COPY)
const BUILTIN_NAMES = new Set(BUILTIN_ROWS.map((r) => r.key))
/** Dialog to open after selection (G03-G18) */
const SLASH_DIALOG: Record<string, string> = {
  session: PI_UI_IDS.sessionState,
  settings: PI_UI_IDS.hostSettings,
  system: PI_UI_IDS.systemPrompt,
  fork: PI_UI_IDS.fork,
  clone: PI_UI_IDS.clone,
  tree: PI_UI_IDS.tree,
  stats: PI_UI_IDS.usage,
  usage: PI_UI_IDS.usage,
  tools: PI_UI_IDS.tools,
  compact: PI_UI_IDS.compact,
}

function useSlashCommands(p: PiContainerProps, resources: ResourceCommand[]) {
  const { relay, act, variant } = p
  const clear = () => relay.setDraft(withoutSlash(relay.draft))
  const openModelMenu = () => {
    if (variant === "phone") act.openSheet({ id: C_IDS.model })
    else act.openMenu({ id: C_IDS.model })
  }
  // A slash submission goes through runCommand, outside the normal send lock.
  // Block a second Enter on that revision, but allow a newly composed message.
  const submitting = useRef<ReturnType<typeof relay.captureDraft> | null>(null)
  const submitMessage = async (name: string, send: () => Promise<unknown>, onAccepted: () => void) => {
    if (submitting.current?.unchanged()) return
    const draft = relay.captureDraft()
    submitting.current = draft
    try {
      await send()
      noteSlashCommandUsed(name)
      if (!draft.active()) return
      if (draft.unchanged()) relay.setDraft("")
      onAccepted()
    } catch (error) {
      if (draft.active()) relay.notify(commandErrorText(error, t("Command execution failed")), "bad")
    } finally {
      if (submitting.current === draft) submitting.current = null
    }
  }
  const execResource = async (command: ResourceCommand, arg: string | null) => {
    if (!command.executable) {
      relay.notify(tpl`/${command.name} cannot be run from the web: ${command.description ? " · " + command.description : ""}`, "bad")
      return
    }
    const text = resourceCommandText(command.name, arg)
    if (!text) return
    await submitMessage(command.name,
      () => relay.runCommand("prompt", resourceExecArgs(text, { busy: relay.busy, followUp: relay.sendMode === "follow_up" })),
      () => relay.notify(tpl`Executed /${command.name}`),
    )
  }
  const runRow = (row: SlashRow) => {
    const resource = slashResourceOf(resources, row.key)
    if (resource) {
      void execResource(resource, null)
      return
    }
    const key = row.key
    if (key === "name" || key === "follow") {
      relay.setDraft(`${row.name} `)
      return
    }
    noteSlashCommandUsed(row.name)
    if (key === "model" || key === "thinking") {
      clear()
      openModelMenu()
      return
    }
    if (key === "new") {
      clear()
      act.newSession()
      return
    }
    if (key === "resume" || key === "commands") {
      clear()
      act.setPaletteOpen(true)
      return
    }
    if (key === "copy") {
      clear()
      void relay.runCommand("get_last_assistant_text").then(
        async (data) => {
          const text = data && typeof data === "object" ? String((data as { text?: unknown }).text || "") : ""
          const copied = text ? await copyToClipboard(text) : false
          relay.notify(copied ? t("Copied the previous response") : text ? t("Copy failed: The browser doesn’t allow clipboard access (requires HTTPS or opening locally)") : t("No response to copy yet"), copied ? "warn" : "bad")
        },
        (error: unknown) => relay.notify(commandErrorText(error), "bad"),
      )
      return
    }
    if (key === "regenerate") {
      clear()
      void runRegenerateNow(relay)
      return
    }
    const dialog = SLASH_DIALOG[key]
    if (dialog) {
      clear()
      openPiDialog(p, { id: dialog, arg: relay.roomId })
    }
  }
  /** Check before send: run built-in slash and resource commands here; send unknown /xxx as plain text */
  const trySend = (): boolean => {
    const parsed = parseSlashDetailed(relay.draft.trim())
    if (!parsed) return false
    const arg = (parsed.arg ?? "").trim()
    if (parsed.name === "name" || parsed.name === "rename") {
      if (!arg) {
        if (!relay.roomId) {
          relay.notify(t("Open a session first"), "warn")
          return true
        }
        clear()
        noteSlashCommandUsed("/name")
        openPiDialog(p, { id: PI_UI_IDS.rename, arg: relay.roomId })
        return true
      }
      const draft = relay.captureDraft()
      void relay.runCommand("set_session_name", { name: arg }).then(
        () => {
          noteSlashCommandUsed("/name")
          if (draft.unchanged()) relay.setDraft("")
          if (draft.active()) relay.notify(t("Session name changed"))
        },
        (error: unknown) => { if (draft.active()) relay.notify(commandErrorText(error), "bad") },
      )
      return true
    }
    // design G02 "keep direct /thinking switch with argument" (legacy chat/slash.tsx applyWrittenThinking / applyWrittenModel):
    // switch tier / model directly instead of sending as a chat message (lane-real F-R5)
    if (parsed.name === "thinking" && arg) {
      const draft = relay.captureDraft("thinking")
      void relay.runCommand("get_available_thinking_levels").then(
        async (data) => {
          if (!draft.active()) return
          const levels = data && typeof data === "object" && Array.isArray((data as { levels?: unknown }).levels) ? (data as { levels: unknown[] }).levels : []
          const level = matchThinkingLevel(levels, arg)
          if (!level) {
            const names = levels.filter((x): x is string => typeof x === "string" && x.length > 0)
            relay.notify(names.length ? tpl`Unknown reasoning level. Options: ${names.join(t(","))}` : t("No reasoning levels available for the current model"), "bad")
            return
          }
          await relay.runCommand("set_thinking_level", { level })
          noteSlashCommandUsed("/thinking")
          if (draft.unchanged()) relay.setDraft("")
        },
      ).catch((error: unknown) => {
        if (draft.active()) relay.notify(commandErrorText(error, t("Failed to switch reasoning level")), "bad")
      })
      return true
    }
    if (parsed.name === "model" && arg) {
      const draft = relay.captureDraft("model")
      void relay.runCommand("get_available_models", { availableOnly: true }).then(
        async (data) => {
          if (!draft.active()) return
          const rec = data && typeof data === "object" ? (data as { available?: unknown; models?: unknown }) : {}
          const available = Array.isArray(rec.available) ? rec.available : []
          const matched = matchExactModel(available.length ? available : Array.isArray(rec.models) ? rec.models : [], arg)
          if (!matched) {
            if (!draft.unchanged()) return
            relay.setDraft("")
            openModelMenu()
            return
          }
          await relay.runCommand("set_model", { provider: matched.provider, modelId: matched.modelId })
          noteSlashCommandUsed("/model")
          if (draft.unchanged()) relay.setDraft("")
        },
      ).catch((error: unknown) => {
        if (draft.active()) relay.notify(commandErrorText(error, t("Failed to switch model")), "bad")
      })
      return true
    }
    if (parsed.name === "follow") {
      if (!arg) {
        relay.notify(t("Usage: /follow <additional message>"), "warn")
        return true
      }
      const attachedFiles = [...relay.pendingFiles]
      const message = expandMentionText(arg, attachedFiles)
      void submitMessage("/follow", () => relay.runCommand("follow_up", { message }), () => {
        if (attachedFiles.length) relay.dropSentPendingFiles(attachedFiles)
        relay.notify(t("Queued to run after this turn ends"))
      })
      return true
    }
    if (parsed.name === "compact") {
      if (!arg) {
        clear()
        noteSlashCommandUsed("/compact")
        openPiDialog(p, { id: PI_UI_IDS.compact, arg: relay.roomId })
        return true
      }
      const prevDraft = relay.draft
      relay.setDraft("")
      const cleared = relay.captureDraft()
      relay.notify(t("Compacting context…"))
      void relay.runCommand("compact", { customInstructions: arg }).then(
        (data) => {
          noteSlashCommandUsed("/compact")
          if (!cleared.active()) return
          const summary = compactionResultText(compactionNumbersOf(data))
          relay.notify(summary || t("Context compaction complete"))
        },
        (error: unknown) => {
          if (!cleared.active()) return
          if (cleared.unchanged()) relay.setDraft(prevDraft)
          relay.notify(tpl`Compaction failed: ${commandErrorText(error)}`, "bad")
        },
      )
      return true
    }
    if (!arg && BUILTIN_NAMES.has(parsed.name)) {
      const row = BUILTIN_ROWS.find((r) => r.key === parsed.name)
      if (row) {
        runRow(row)
        return true
      }
    }
    if (!BUILTIN_NAMES.has(parsed.name)) {
      const resource = matchResourceCommand(resources, parsed.raw)
      if (resource) {
        void execResource(resource, parsed.arg)
        return true
      }
    }
    return false
  }
  return { runRow, trySend }
}

/* ======================= + menu (images / text files / commands / usage) ======================= */

const DROP_TEXT_FILE_MAX_BYTES = 200 * 1024
const DROP_TEXT_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/xml",
  "application/xhtml+xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/x-sh",
  "application/sql",
  "application/graphql",
  "image/svg+xml",
])
const DROP_TEXT_EXTS = new Set([
  "txt", "md", "mdx", "markdown", "json", "jsonc", "json5", "jsonl",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "py", "pyw", "pyi", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "go", "rs", "yaml", "yml", "toml", "css", "scss", "sass", "less",
  "html", "htm", "xml", "svg", "csv", "tsv", "log", "ini", "conf", "cfg",
  "env", "sql", "java", "kt", "kts", "swift", "c", "cc", "cpp", "cxx",
  "h", "hh", "hpp", "cs", "rb", "php", "lua", "r", "vue", "svelte",
  "astro", "prisma", "graphql", "gql", "proto", "tf", "hcl",
])
const DROP_TEXT_NAMES = new Set(["makefile", "dockerfile", "readme", "license", "changelog", ".gitignore", ".gitattributes", ".editorconfig", ".npmrc", ".nvmrc", ".env"])

function isDropImageFile(file: File): boolean {
  if (normalizeSendImageMime(file.type)) return true
  if (file.type.startsWith("image/") && file.type !== "image/svg+xml") return true
  if (!file.type || file.type === "application/octet-stream") {
    return /\.(png|jpe?g|gif|webp)$/i.test(file.name)
  }
  return false
}

function isDropTextFile(file: File): boolean {
  if (file.type.startsWith("text/") || DROP_TEXT_MIMES.has(file.type)) return true
  const base = file.name.trim().toLowerCase()
  if (!base) return false
  if (DROP_TEXT_NAMES.has(base)) return true
  const dot = base.lastIndexOf(".")
  if (dot >= 0 && DROP_TEXT_EXTS.has(base.slice(dot + 1))) return true
  return false
}

function removeMentionFromDraft(source: string, path: string): string {
  if (!path || !source.includes("@")) return source
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const re = new RegExp(`(^|[\\s\\u0080-\\uffff])@${escaped}([ \\t]?)(?=\\s|$)`, "g")
  return source.replace(re, (full, lead: string, _trail: string, offset: number, src: string) => {
    const after = src[offset + full.length]
    if (lead === " " || lead === "\t") {
      if (!after || after === "\n" || after === "\r") return ""
      return lead
    }
    if (lead === "") return ""
    return lead
  })
}

function useAttach(p: PiContainerProps) {
  const { relay } = p
  const blockImages = useSettingsEffectiveBool(relay, "images.blockImages") === true
  const imageInput = useRef<HTMLInputElement>(null)
  const textInput = useRef<HTMLInputElement>(null)
  const importImages = (files: readonly File[]) => {
    if (!files.length) return
    if (blockImages) {
      relay.notify(t("Disabled image sending in “Data & Privacy”"), "warn")
      return
    }
    // Compression / quota / rejection notices match legacy rules (./cImages.ts; do not import chat/toolbar.tsx which pulls global legacy CSS)
    void importImageFiles(relay, files)
  }
  const importText = async (files: readonly File[]) => {
    const draft = relay.captureDraft()
    for (const file of files) {
      let buffer: ArrayBuffer
      try {
        buffer = await file.arrayBuffer()
      } catch {
        if (!draft.active()) return
        relay.notify(t("Could not read file"), "warn")
        continue
      }
      const current = draft.read()
      if (current === null) return
      const decoded = decodeTextFile(new Uint8Array(buffer))
      if (!decoded.ok) {
        relay.notify(decoded.reason, "warn")
        continue
      }
      const inserted = insertFileBlock(current, file.name, decoded.text)
      if (!inserted.ok) {
        relay.notify(inserted.reason, "warn")
        break
      }
      relay.setDraft(inserted.text)
      if (inserted.truncated) relay.notify(tpl`${file.name} is too long; truncated ${inserted.omittedChars} characters`, "warn")
    }
  }
  const importFiles = (files: readonly File[]) => {
    if (!files.length) return
    const images: File[] = []
    const texts: File[] = []
    let rejected = 0
    for (const file of files) {
      if (isDropImageFile(file)) {
        images.push(file)
      } else if (isDropTextFile(file) && file.size <= DROP_TEXT_FILE_MAX_BYTES) {
        texts.push(file)
      } else {
        rejected += 1
      }
    }
    if (images.length) importImages(images)
    if (texts.length) void importText(texts)
    if (rejected > 0) {
      relay.notify(t("Unsupported file type or file is over 200 KB"), "warn")
    }
  }
  const pick = (key: PiAttachPick) => {
    if (key === "image") {
      if (blockImages) {
        relay.notify(t("Disabled image sending in “Data & Privacy”"), "warn")
        return
      }
      imageInput.current?.click()
    } else if (key === "text") textInput.current?.click()
    else if (key === "commands") {
      if (relay.draft.trim().length > 0) {
        p.act.setPaletteOpen(true)
        return
      }
      // "Commands..." = type / in the input (slash menu opens from input content)
      relay.setDraft("/")
      window.setTimeout(() => document.querySelector<HTMLElement>('[data-cw-id="pi-composer-input"]')?.focus({ preventScroll: true }), 30)
    } else openPiDialog(p, { id: PI_UI_IDS.usage, arg: relay.roomId })
  }
  const inputs = (
    <>
      <input
        ref={imageInput}
        type="file"
        hidden
        multiple
        accept="image/png,image/jpeg,image/gif,image/webp"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ""
          importImages(files)
        }}
      />
      <input
        ref={textInput}
        type="file"
        hidden
        accept="text/*,.md,.txt,.json,.ts,.tsx,.js,.mjs,.cjs,.py,.sh,.go,.rs,.yaml,.yml,.toml,.css,.html"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (!file) return
          if (file.size > TEXT_FILE_MAX_BYTES) {
            relay.notify(tpl`${file.name} exceeds 64 KB and wasn’t inserted`, "warn")
            return
          }
          void importText([file])
        }}
      />
    </>
  )
  return { pick, inputs, blockImages, importImages, importFiles }
}

/* ======================= dock ======================= */

export function ComposerContainer(props: PiContainerProps & { extras?: PiSessionExtras }) {
  const { extras, ...p } = props
  const { relay, ui, act, variant, keyboardOpen } = p
  const phone = variant === "phone"
  const isStatic = usePiStatic()
  const now = useNow(1000)
  const stick = useTranscriptStick()
  const branch = useGitBranch(relay)
  const resources = useSlashResources(relay)
  const usageOrder = useSlashUsageOrder()
  const slash = useSlashCommands(p, resources)
  const attach = useAttach(p)
  const queue = useQueue(relay)
  const openModelConfigure = () => {
    act.closeMenu()
    // Land on the settings model page; the desktop and mobile rememberers
    // cover both settings shells.
    rememberSettingsPage("model")
    rememberMobileSettingsPage("model")
    act.openSettings()
  }
  const recallPrompt = usePromptRecall(relay)
  const state = relay.composer.state
  const slowAck = useSlowAck(state === "S2")
  const loaded = sessionLoaded(relay)
  const device = deviceOf(relay)
  const linkOk = relay.authed && relay.browserOnline
  const turnError = !!relay.turnEnd && relay.turnEnd.roomId === relay.roomId && relay.turnEnd.error
  const view = composerViewOf({
    state,
    blockReason: relay.composer.blockReason,
    overLimit: relay.composer.overLimit,
    blockedBy: ui.blockedBy,
    link: linkOf(relay, now),
    device,
    loaded,
    slowAck,
    busy: relay.busy,
    sendMode: relay.sendMode,
    branch,
    context: contextReadout(relay.usage?.contextUsage),
    extra: relay.extStatus ? Object.values(relay.extStatus.statuses) : null,
    copy: extras?.statusCopy,
    turnError,
  })
  // Phone session header subtitle already shows device name (PhoneApp → MobileNavShell sessionSubtitle); omit duplicate under box, keep branch
  const status = phone && !isStatic && view.status.device ? { ...view.status, device: undefined } : view.status

  /* ---------- tray ---------- */
  const items = relay.transcript.items
  // Change count (keeps incremental cache contract; change stats are directly accessible in top floating bar)
  const [changesCache] = useState(createChangesCache)
  const changes = useMemo(() => changesOfSessionCached(items, changesCache), [items, changesCache])
  const liveOnline = linkOk && (device?.online ?? true)
  const liveKey = relay.transcript.liveKey
  const { agentState, busy } = relay
  const activeSubagents = useMemo(() => {
    const reported = subagentsOf(agentState).length
    if (reported > 0) return reported
    if (!busy || !liveKey) return 0
    const liveItem = items.find((it) => it.kind === "assistant" && it.key === liveKey)
    if (!liveItem || liveItem.kind !== "assistant") return 0
    return liveItem.blocks.filter(
      (b) => b.kind === "tool" && toolWeightOf(b.name) === "subagent" && toolDisplayState(b) === "running",
    ).length
  }, [agentState, busy, liveKey, items])
  const menuId = ui.menu?.id
  const sheetId = ui.sheet?.id
  useQueueEditRequest(!phone && menuId === C_IDS.queue ? ui.menu?.arg : undefined, queue, () => act.openMenu({ id: C_IDS.queue }))
  const armedScheduleCount = queue.schedules.filter((s) => s.state === "armed").length
  const hasQueuePanelItems = queue.count > 0 || armedScheduleCount > 0 || Boolean(queue.editing)
  const trayInput: PiTrayInput & { scheduled?: typeof queue.schedules } = {
    taskProgress: relay.taskProgress,
    taskList: liveOnline ? relay.taskList : [],
    subagents: liveOnline && relay.busy ? activeSubagents : 0,
    remoteQueue: relay.remoteQueue.items,
    localQueue: relay.queue,
    outbox: relay.outbox,
    terminals: liveOnline ? relay.terminalItems : [],
    changes,
    scheduled: queue.schedules,
    linkOk,
    deviceOnline: device?.online ?? true,
  }
  const tray: PiTrayItem[] = trayItemsOf(trayInput).map((item) => {
    const active =
      item.kind === "tasks"
        ? phone
          ? sheetId === PI_UI_IDS.tasks
          : menuId === PI_UI_IDS.tasks
        : item.kind === "queue"
          ? phone
            ? sheetId === C_IDS.queue
            : menuId === C_IDS.queue
          : item.kind === "subagents"
            ? false
            : !phone && ui.pane === item.kind
    const shown = item.kind === "changes" ? { ...item, label: "Changes" } : item
    return active ? { ...shown, active: true } : shown
  })
  const hasTasksPill = tray.some((item) => item.kind === "tasks")
  useEffect(() => {
    if (hasTasksPill || isStatic) return
    if (!phone && menuId === PI_UI_IDS.tasks) act.closeMenu()
    else if (phone && sheetId === PI_UI_IDS.tasks) act.closeSheet()
  }, [hasTasksPill, isStatic, phone, menuId, sheetId, act])
  useEffect(() => {
    if (hasQueuePanelItems || isStatic) return
    if (menuId === C_IDS.queue) act.closeMenu()
    if (sheetId === C_IDS.queue) act.closeSheet()
  }, [hasQueuePanelItems, isStatic, menuId, sheetId, act])
  const onTrayItem = (kind: PiTrayItem["kind"]) => {
    if (kind === "subagents") {
      stick.onScrollDown()
      return
    }
    if (kind === "tasks" || kind === "queue") {
      const id = kind === "tasks" ? PI_UI_IDS.tasks : C_IDS.queue
      if (phone) act.openSheet({ id })
      else if (menuId === id) act.closeMenu()
      else act.openMenu({ id })
      return
    }
    if (kind !== "terminal" && kind !== "changes") return
    // Terminal / Changes: desktop toggles right pane; phone pushes page (PhoneApp switches whole page by ui.pane)
    if (phone) act.setPane(kind)
    else act.setPane(ui.pane === kind ? null : kind)
  }
  const panel =
    phone || !menuId ? undefined : menuId === PI_UI_IDS.tasks && hasTasksPill ? (
      <TaskPanelContainer {...p} />
    ) : menuId === C_IDS.queue && hasQueuePanelItems ? (
      <PiQueuePanel
        key={relay.roomId}
        variant="desktop"
        remote={queue.remote}
        host={queue.host}
        outbox={queue.outbox}
        now={now}
        onAction={queue.onAction}
        onOutboxAction={queue.onOutboxAction}
        editing={queue.editing}
        onEditChange={queue.onEditChange}
        onEditSave={queue.onEditSave}
        onEditCancel={queue.onEditCancel}
        onEditResolve={queue.onEditResolve}
        schedules={queue.schedules}
        fetchScheduleText={relay.fetchScheduleText}
        onScheduleCancel={queue.onScheduleCancel}
        onScheduleCreate={queue.onScheduleCreate}
        scheduleSegment={queue.scheduleSegment}
      />
    ) : undefined

  /* ---------- Draft, references, images ---------- */
  const draft = relay.draft
  const mentions = relay.pendingFiles.map((f) => f.path)
  const images: CImage[] = relay.pendingImages.map((img) => ({
    mimeType: img.mimeType,
    bytes: Math.round((img.data.length * 3) / 4),
    src: img.data ? `data:${img.mimeType};base64,${img.data}` : undefined,
  }))
  const onMentionsChange = (paths: string[]) => {
    let nextDraft = relay.draft
    for (const path of mentions) {
      if (!paths.includes(path)) {
        relay.removePendingFile(path)
        nextDraft = removeMentionFromDraft(nextDraft, path)
      }
    }
    if (nextDraft !== relay.draft) relay.setDraft(nextDraft)
    const added = paths.filter((path) => !mentions.includes(path))
    if (added.length) relay.addPendingFiles(added.map((path) => ({ path, label: mentionLabel(path) })))
  }
  const roomId = relay.roomId

  // UI low-risk 16: draft persistence failure (quota / storage disabled) is no longer completely silent; data layer reports consecutive failures per room once.
  const notify = relay.notify
  const draftKey = relay.draftKey
  useEffect(
    () =>
      onDraftPersistFailure((failure) => {
        if (failure.roomKey !== draftKey) return
        notify(t("Couldn’t save draft in browser (storage full or disabled). This input will be lost when you refresh"), "warn")
      }),
    [draftKey, notify],
  )

  // UI low-risk 17: draft stores text only, so pending images vanish on reload. On mount/room switch restore the batch saved before reload in this tab;
  // report explicitly if restore fails or is partial so the user does not unknowingly send bare text.
  const restoredImagesFor = useRef<string | null>(null)
  const restoringImages = useRef(false)
  useEffect(() => {
    if (!draftKey || isStatic || restoredImagesFor.current === draftKey) return
    restoredImagesFor.current = draftKey
    restoringImages.current = false
    const saved = readDraftImages(draftKey)
    if (!saved.length || relay.pendingImages.length > 0) return
    const accepted = relay.addPendingImages(saved)
    restoringImages.current = accepted > 0
    if (accepted < saved.length) {
      notify(t("Only {1} of the {0} pending images from before refresh were restored. Please add the rest again", [saved.length, accepted]), "warn")
    }
  }, [draftKey, isStatic, relay, notify])

  // Persist a session-scoped copy whenever images change (survives reload/crash in this tab); clear when empty so sent images never revive.
  // Also report write failure (storage disabled) explicitly instead of staying silent.
  const imagePersistWarned = useRef(false)
  const pendingImages = relay.pendingImages
  useEffect(() => {
    if (!draftKey || isStatic) return
    // The restore effect and this effect share the same empty render.
    if (!pendingImages.length && restoringImages.current) return
    restoringImages.current = false
    if (saveDraftImages(draftKey, pendingImages)) {
      imagePersistWarned.current = false
      return
    }
    if (imagePersistWarned.current) return
    imagePersistWarned.current = true
    notify(t("Couldn’t save pending images in browser (storage full or disabled). They’ll be lost when you refresh"), "warn")
  }, [draftKey, isStatic, pendingImages, notify])

  // Candidate pool = paths from session tool args + files read in file viewer (mention.ts, bucketed by room), merged and capped at 20
  // UI perf M-2: scan history for @ candidates only when draft actually contains @ (the only time the @ menu can open).
  // Otherwise streaming scans tens of thousands of history items every 50ms; returning empty when no @ preserves identical behavior.
  // Files inside session cwd use relative paths (mentionPathsIn): menu, inline @, chip, and sent text all match
  const poolWanted = isStatic || draft.includes("@")
  const sessionRoom = relay.rooms.find((r) => r.id === roomId)
  const sessionLazy = relay.lazySession?.id === roomId ? relay.lazySession : null
  const sessionCwd = sessionLazy?.cwd ?? sessionRoom?.cwd ?? ""
  const sessionPlatform = relay.devices.find((d) => d.id === (sessionRoom?.deviceId ?? sessionLazy?.deviceId))?.platform ?? null
  const mentionPool = useMemo(
    () =>
      poolWanted
        ? mentionPathsIn(mergeMentionCandidates(collectTranscriptFiles(items), viewedMentionFiles(draftKey)).map((f) => f.path), sessionCwd, sessionPlatform)
        : EMPTY_MENTION_POOL,
    [poolWanted, items, draftKey, sessionCwd, sessionPlatform],
  )
  const slashGroups: SlashGroup[] = useMemo(() => slashBrowseGroupsOf(BUILTIN_ROWS, resources, usageOrder), [resources, usageOrder])

  /* ---------- Menus (desktop anchored menu / phone sheet; when phone keyboard is open, + / model open as popover above input) ---------- */
  // P6.3 (design §4.2 rule 7): when phone keyboard is open, + / model do not open a sheet (keyboard would block it or dismiss itself),
  // instead record in ui.menu and draw as popover in PiFollowUpComposer; composer closes it when keyboard dismisses, next tap opens sheet
  const sheetMenus = phone && !keyboardOpen
  const sheetOpen = ui.sheet != null
  const isOpen = (id: string) => (phone ? (sheetOpen ? sheetId === id : menuId === id) : menuId === id)
  const plusOpen = isOpen(C_IDS.plus)
  const modelOpen = isOpen(C_IDS.model)
  const modelData = useModelData(relay, modelOpen && !sheetMenus && !sheetOpen)
  const toggle = (id: string) => (open: boolean) => {
    if (open) {
      if (sheetMenus) act.openSheet({ id })
      else act.openMenu({ id })
      return
    }
    if (menuId === id) act.closeMenu()
    if (phone && sheetId === id) act.closeSheet()
  }
  let staticMenu: ReactNode
  if (isStatic) {
    // Static: in-input / @ menus render from draft; + / model render from ui.menu (phone ones live in ComposerSheets)
    const trigger = composerTriggerOf(draft, draft.length, { slash: true, mention: true, mentionCount: mentions.length })
    if (trigger?.kind === "slash") {
      staticMenu = <PiSlashMenu variant={variant} groups={slashMenuGroups(slashGroups, trigger.query)} maxHeight={phone ? 288 : 360} />
    } else if (trigger?.kind === "mention") {
      staticMenu = <PiMentionMenu variant={variant} pool={mentionPool} query={trigger.query} selected={mentions} maxHeight={phone ? 220 : 300} />
    } else if (!phone && plusOpen) {
      staticMenu = <PiAttachMenu variant="desktop" className="w-[280px]" commandsDisabled={!loaded} />
    } else if (!phone && modelOpen) {
      // Right edge of menu aligns with right edge of model selector (composer right padding 10 + circle 26 + gap 10 = 46, matching gallery)
      staticMenu = (
        <div className="flex justify-end pr-[46px]">
          <ModelMenuContent relay={relay} variant="desktop" data={modelData} hoverKey={ui.menu?.arg} isStatic />
        </div>
      )
    }
  }

  const settingsPrefs = usePiSettingsPrefs({
    pollMs: isStatic ? 0 : 1000,
    storage: isStatic ? null : undefined,
  })
  const dictationAllowed = !isStatic && !!roomId && settingsPrefs.speechToText && ui.blockedBy !== "approval" && state !== "S7"
  const dictation = useVoiceDictation({
    enabled: dictationAllowed,
    draft,
    onDraftChange: relay.setDraft,
    shortcut: settingsPrefs.dictationShortcut,
    language: settingsPrefs.language,
    disabled: !roomId || ui.blockedBy === "approval" || state === "S7",
    overlayBlocked: !!ui.menu || !!ui.sheet || !!ui.dialog || ui.paletteOpen || ui.search !== null,
    relayUrl: relay.transportUrl ?? relay.relayUrl,
    relayToken: relay.token,
    relayAuthed: relay.authed,
    onNotify: notify,
  })
  const abortDictation = dictation.abort
  useEffect(() => {
    abortDictation()
  }, [roomId, abortDictation])

  const voiceHoldRef = useRef<{ active: boolean; stopOnUp: boolean; downAt: number; startY: number; slideCancel: boolean }>({
    active: false,
    stopOnUp: false,
    downAt: 0,
    startY: 0,
    slideCancel: false,
  })
  const [voiceSlideCancel, setVoiceSlideCancel] = useState(false)
  const [voiceHolding, setVoiceHolding] = useState(false)

  const onMicPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault()
    if (dictation.mode !== "relay") return
    if (dictation.transcribing) return
    if (dictation.listening) {
      hapticSelection()
      voiceHoldRef.current = { active: true, stopOnUp: true, downAt: Date.now(), startY: event.clientY, slideCancel: false }
      setVoiceHolding(true)
      return
    }
    hapticImpact("light")
    voiceHoldRef.current = { active: true, stopOnUp: false, downAt: Date.now(), startY: event.clientY, slideCancel: false }
    setVoiceHolding(true)
    setVoiceSlideCancel(false)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* ignore capture errors */
    }
    dictation.start()
  }

  const onMicPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const hold = voiceHoldRef.current
    if (dictation.mode !== "relay" || !hold.active || hold.stopOnUp) return
    const nextCancel = hold.startY - event.clientY > 48
    if (nextCancel !== hold.slideCancel) {
      hold.slideCancel = nextCancel
      setVoiceSlideCancel(nextCancel)
      if (nextCancel) hapticWarning()
      else hapticSelection()
    }
  }

  const onMicPointerUp = (event: PointerEvent<HTMLButtonElement>) => {
    const hold = voiceHoldRef.current
    if (dictation.mode !== "relay" || !hold.active) return
    hold.active = false
    setVoiceHolding(false)
    setVoiceSlideCancel(false)
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      /* ignore */
    }
    if (hold.stopOnUp) {
      dictation.stop()
      return
    }
    if (hold.slideCancel) {
      hapticWarning()
      dictation.abort()
      notify(t("Voice input canceled"))
      return
    }
    // Release after holding > 260ms to transcribe immediately (push-to-talk); quick tap keeps recording until tapped again
    if (Date.now() - hold.downAt >= 260) {
      hapticSelection()
      dictation.stop()
    }
  }

  const onMicPointerCancel = () => {
    const hold = voiceHoldRef.current
    if (dictation.mode !== "relay" || !hold.active) return
    hold.active = false
    setVoiceHolding(false)
    setVoiceSlideCancel(false)
    if (!hold.stopOnUp) dictation.abort()
  }

  const dockDisabled = state === "S7" || ui.blockedBy === "approval"
  const onDockDragOver = isStatic
    ? undefined
    : (event: DragEvent<HTMLDivElement>) => {
        const hasFiles = Boolean(event.dataTransfer?.types?.includes("Files")) || Boolean(event.dataTransfer?.files?.length)
        if (!hasFiles) return
        event.preventDefault()
        event.stopPropagation()
        if (event.dataTransfer) event.dataTransfer.dropEffect = dockDisabled ? "none" : "copy"
      }
  const onDockDrop = isStatic
    ? undefined
    : (event: DragEvent<HTMLDivElement>) => {
        const rawFiles = event.dataTransfer?.files
        const hasFiles = (rawFiles?.length ?? 0) > 0 || Boolean(event.dataTransfer?.types?.includes("Files"))
        if (!hasFiles) return
        event.preventDefault()
        event.stopPropagation()
        if (!dockDisabled && rawFiles?.length) attach.importFiles(Array.from(rawFiles))
      }

  const voiceRecSeconds = Math.floor(Math.max(0, dictation.recordingMs) / 1000)
  const voiceTimerLabel = `${Math.floor(voiceRecSeconds / 60)}:${String(voiceRecSeconds % 60).padStart(2, "0")}`
  const relayVoiceBanner =
    dictationAllowed && dictation.mode === "relay" && (dictation.listening || dictation.transcribing) ? (
      <div
        role="status"
        aria-live="polite"
        data-cw-id="pi-voice-status-banner"
        data-state={dictation.transcribing ? "transcribing" : voiceSlideCancel ? "cancel" : "recording"}
        className="pointer-events-auto inline-flex max-w-full items-center gap-2 rounded-full border border-solid border-(--cw-border) bg-(--cw-surface) px-3.5 py-1.5 text-(length:--cw-text-xs) shadow-(--cw-shadow-float)"
      >
        {dictation.transcribing ? (
          <>
            <PiSpinner size={12} label={t("Transcribing speech")} />
            <span className="truncate font-medium text-(--cw-text)">
              {dictation.providerName ? `${dictation.providerName} · ` : ""}{t("Transcribing audio…")}</span>
          </>
        ) : (
          <>
            <span
              className={voiceSlideCancel ? "pi-voice-wave text-(--cw-pi-warning)" : "pi-voice-wave text-(--cw-blue)"}
              data-live-level={dictation.voiceLevel !== null ? "true" : undefined}
              style={
                dictation.voiceLevel !== null
                  ? ({ "--pi-voice-level": dictation.voiceLevel.toFixed(2) } as CSSProperties)
                  : undefined
              }
              aria-hidden
            >
              <span />
              <span />
              <span />
            </span>
            <span className="font-mono font-semibold tabular-nums text-(--cw-text)">{voiceTimerLabel}</span>
            <span className={voiceSlideCancel ? "truncate font-medium text-(--cw-pi-warning)" : "truncate text-(--cw-text-2)"}>
              {voiceSlideCancel ? t("Release to cancel voice input") : t("Release to transcribe · Slide up to cancel")}
            </span>
            {!voiceHolding && (
              <button
                type="button"
                aria-label={t("Cancel voice input")}
                onClick={() => {
                  hapticWarning()
                  dictation.abort()
                  notify(t("Voice input canceled"))
                }}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-(--cw-text-3) hover:bg-(--cw-row-hover) hover:text-(--cw-text)"
              >
                <X size={12} strokeWidth={2.2} aria-hidden />
              </button>
            )}
          </>
        )}
      </div>
    ) : undefined

  return (
    <>
      <PiComposerDock
        variant={variant}
        state={state}
        onDragOver={onDockDragOver}
        onDrop={onDockDrop}
        approval={<ApprovalContainer {...p} />}
        blockedBy={ui.blockedBy}
        draft={draft}
        caret={isStatic && draft.length > 0}
        onDraftChange={relay.setDraft}
        mentions={mentions}
        onMentionsChange={onMentionsChange}
        images={images}
        onRemoveImage={(index) => relay.removePendingImage(index)}
        model={modelPillOf(relay)}
        placeholder={view.placeholder}
        taskNotice={liveOnline && relay.taskListUnavailable ? t("The latest task list is too large to display. Check it in Pi.") : undefined}
        tray={tray}
        onTrayItem={onTrayItem}
        scrollDown={stick.scrollDown}
        newCount={stick.newCount}
        onScrollDown={stick.onScrollDown}
        panel={panel}
        onPanelClose={act.closeMenu}
        status={status}
        statusTrailing={phone ? undefined : extras?.statusTrailing}
        voiceBanner={relayVoiceBanner}
        voiceSlot={
          !dictationAllowed ? (
            false
          ) : isAndroidNative() && dictation.mode !== "relay" ? undefined : dictation.supported ? (
            <GhostIconButton
              data-cw-id="pi-composer-mic"
              data-stt-mode={dictation.mode}
              label={
                dictation.transcribing
                  ? t("Transcribing speech")
                  : dictation.listening
                    ? voiceSlideCancel
                      ? t("Release to cancel voice input")
                      : t("Stop voice dictation")
                    : dictation.mode === "relay"
                      ? t("Hold to talk")
                      : t("Voice dictation")
              }
              aria-pressed={dictation.listening}
              disabled={dictation.transcribing}
              title={
                dictation.transcribing
                  ? t("Transcribing audio…")
                  : dictation.listening
                    ? dictation.mode === "relay"
                      ? voiceSlideCancel
                        ? t("Release to cancel voice input")
                        : tpl`Recording ${Math.max(1, Math.round(dictation.recordingMs / 1000))}s · Release to transcribe, slide up to cancel`
                      : t("Click or press the shortcut to stop voice dictation")
                    : dictation.mode === "relay"
                      ? tpl`Hold to talk or tap to record (${dictation.providerName || t("Cloud STT")}${settingsPrefs.dictationShortcut ? ` · ${settingsPrefs.dictationShortcut}` : ""})`
                      : tpl`Voice dictation (${settingsPrefs.dictationShortcut || t("Keyboard shortcuts")})`
              }
              icon={
                dictation.transcribing ? (
                  <PiSpinner size={14} label={t("Transcribing speech")} />
                ) : dictation.listening ? (
                  voiceSlideCancel ? (
                    <MicOff className="text-(--cw-pi-warning)" />
                  ) : dictation.mode === "relay" ? (
                    <span
                      className="pi-voice-wave text-(--cw-danger)"
                      data-live-level={dictation.voiceLevel !== null ? "true" : undefined}
                      style={
                        dictation.voiceLevel !== null
                          ? ({ "--pi-voice-level": dictation.voiceLevel.toFixed(2) } as CSSProperties)
                          : undefined
                      }
                      aria-hidden
                    >
                      <span />
                      <span />
                      <span />
                    </span>
                  ) : (
                    <MicOff className="text-(--cw-danger)" />
                  )
                ) : (
                  <Mic />
                )
              }
              className={
                phone
                  ? "relative size-8 touch-none select-none after:absolute after:-inset-1.5 after:content-['']"
                  : "touch-none select-none"
              }
              onContextMenu={(event) => event.preventDefault()}
              onPointerDown={onMicPointerDown}
              onPointerMove={onMicPointerMove}
              onPointerUp={onMicPointerUp}
              onPointerCancel={onMicPointerCancel}
              onClick={dictation.mode === "browser" ? dictation.toggle : undefined}
            />
          ) : undefined
        }
        keyboardOpen={keyboardOpen}
        onDeliveryChange={(value) => relay.setSendMode(value)}
        deliveryOpen={phone ? sheetId === C_IDS.delivery : undefined}
        onDeliveryOpenChange={phone ? toggle(C_IDS.delivery) : undefined}
        menu={staticMenu}
        plusOpen={plusOpen}
        onPlusOpenChange={toggle(C_IDS.plus)}
        plusMenu={
          sheetMenus || (phone && (sheetOpen || menuId !== C_IDS.plus)) ? undefined : phone ? (
            <PiAttachMenu
              variant="phone"
              bare
              commandsDisabled={!loaded}
              onPick={(k) => {
                act.closeMenu()
                attach.pick(k)
              }}
            />
          ) : (
            <PiAttachMenu variant="desktop" className="w-[280px]" commandsDisabled={!loaded} onPick={attach.pick} />
          )
        }
        modelOpen={modelOpen}
        onModelOpenChange={toggle(C_IDS.model)}
        modelMenu={
          sheetMenus || (phone && (sheetOpen || menuId !== C_IDS.model)) ? undefined : (
            <ModelMenuContent relay={relay} variant={variant} data={modelData} isStatic={false} onConfigureModels={openModelConfigure} />
          )
        }
        slashGroups={slashGroups}
        onSlashCommand={slash.runRow}
        mentionPool={mentionPool}
        onImportFiles={attach.importFiles}
        onHistoryKey={phone ? undefined : recallPrompt}
        sendBlocked={!!relay.roomCryptoStatus && relay.roomCryptoStatus !== "ready" && !relay.lazySession}
        onSend={() => {
          dictation.abort()
          if (slash.trySend()) return
          if (attach.blockImages && relay.pendingImages.length > 0) {
            relay.notify(t("Disabled image sending in “Data & Privacy”"), "warn")
            return
          }
          void relay.sendText()
        }}
        onStop={() => void relay.abort()}
      />
      {attach.inputs}
    </>
  )
}

/* ======================= Phone sheets ======================= */

/** Pass PiMenuCloseContext to menu content in sheet: listbox rows (model, folder) close sheet on selection */
export function SheetHost({ close, children }: { close: () => void; children: ReactNode }) {
  return <PiMenuCloseContext.Provider value={close}>{children}</PiMenuCloseContext.Provider>
}

const byCwId = (id: string) => () => document.querySelector<HTMLElement>(`[data-cw-id="${id}"]`)

/**
 * Composer sheets on phone (PhoneApp sheet slot): + menu, model & thinking level, delivery, queue. Renders nothing when closed.
 * Task sheet belongs to lane b (TaskPanelContainer, PI_UI_IDS.tasks).
 */
export function ComposerSheets(p: PiContainerProps) {
  const { relay, ui, act } = p
  const sheetId = ui.sheet?.id
  const attach = useAttach(p)
  const queue = useQueue(relay)
  useQueueEditRequest(sheetId === C_IDS.queue ? ui.sheet?.arg : undefined, queue, () => act.openSheet({ id: C_IDS.queue }))
  const now = useNow(1000)
  const isStatic = usePiStatic()
  const modelData = useModelData(relay, sheetId === C_IDS.model)
  const armedScheduleCount = queue.schedules.filter((s) => s.state === "armed").length
  const hasQueuePanelItems = queue.count > 0 || armedScheduleCount > 0 || Boolean(queue.editing)
  useEffect(() => {
    if (hasQueuePanelItems || isStatic) return
    if (sheetId === C_IDS.queue) act.closeSheet()
  }, [hasQueuePanelItems, isStatic, sheetId, act])
  // Opening settings replaces the session view (and this sheet with it),
  // so there is no sheet to close first
  const openModelConfigure = () => {
    rememberSettingsPage("model")
    rememberMobileSettingsPage("model")
    act.openSettings()
  }
  const close = act.closeSheet
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }
  let sheet: ReactNode = null
  if (sheetId === C_IDS.plus) {
    sheet = (
      <PiSheet title={t("Add")} bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-composer-plus")}>
        <PiAttachMenu
          variant="phone"
          bare
          commandsDisabled={!sessionLoaded(relay)}
          onPick={(k) => {
            close()
            attach.pick(k)
          }}
        />
      </PiSheet>
    )
  } else if (sheetId === C_IDS.model) {
    sheet = (
      <PiSheet title={t("Model")} bodyClassName="px-4" onOpenChange={onOpenChange} returnFocus={byCwId("pi-composer-model")}>
        <SheetHost close={close}>
          <ModelMenuContent
            relay={relay}
            variant="phone"
            data={modelData}
            isStatic={isStatic}
            onConfigureModels={isStatic ? undefined : openModelConfigure}
          />
        </SheetHost>
      </PiSheet>
    )
  } else if (sheetId === C_IDS.delivery) {
    sheet = (
      <PiSheet title={t("When pi is busy, send message")} bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-delivery")}>
        <PiDeliveryOptions
          variant="phone"
          bare
          value={relay.sendMode === "follow_up" ? "follow_up" : "steer"}
          onValueChange={(value) => {
            relay.setSendMode(value)
            close()
          }}
        />
      </PiSheet>
    )
  } else if (sheetId === C_IDS.queue && hasQueuePanelItems) {
    // P6.3 (design §4.3): while editing a queued message, place "Save / Cancel" in sheet footer pinned above keyboard when open
    const editing = queue.editing
    sheet = (
      <PiSheet
        title={t("Queue")}
        subtitle={queueSummary(queue.count, queue.outbox?.items.filter(item => item.status === "failed").length ?? 0, armedScheduleCount) || undefined}
        size="half"
        bodyClassName="px-4"
        onOpenChange={onOpenChange}
        returnFocus={byCwId("pi-tray-queue")}
        footer={editing ? <PiQueueEditFooter phase={editing.phase} onSave={queue.onEditSave} onCancel={queue.onEditCancel} /> : undefined}
      >
        <PiQueuePanel
          key={relay.roomId}
          variant="phone"
          bare
          editFooter
          remote={queue.remote}
          host={queue.host}
          outbox={queue.outbox}
          now={now}
          onAction={queue.onAction}
          onOutboxAction={queue.onOutboxAction}
          editing={queue.editing}
          onEditChange={queue.onEditChange}
          onEditSave={queue.onEditSave}
          onEditCancel={queue.onEditCancel}
          onEditResolve={queue.onEditResolve}
          schedules={queue.schedules}
          fetchScheduleText={relay.fetchScheduleText}
          onScheduleCancel={queue.onScheduleCancel}
          onScheduleCreate={queue.onScheduleCreate}
          scheduleSegment={queue.scheduleSegment}
        />
      </PiSheet>
    )
  }
  return (
    <>
      {sheet}
      {attach.inputs}
    </>
  )
}
