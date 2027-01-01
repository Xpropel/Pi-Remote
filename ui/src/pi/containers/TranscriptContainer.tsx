import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import type { PiImageLoad, PiTranscriptActions } from "@/components/pi/conversation/actions"
import { piImageSrcOf } from "@/components/pi/conversation/actions"
import { LaunchHelp } from "./LaunchHelp"
import { DRAFTS_MAX_CHARS } from "@/relay/drafts"
import { piCopyText } from "@/components/pi/conversation/clipboard"
import { PiLightbox, type PiLightboxImage } from "@/components/pi/conversation/PiLightbox"
import { PiStreamTopLine, type PiStreamTopLineItem } from "@/components/pi/conversation/PiReceipt"
import { PiTranscript, type PiOpenImage } from "@/components/pi/conversation/PiTranscript"
import type { PiImagePart, PiItem, PiUserItem } from "@/components/pi/shared/types"
import { loadRemoteImage, remoteImageRef, storeImageLoad, type RemoteImageRef } from "@/conversation/remoteImage"
import { hapticImpact } from "@/platform/haptics"
import { useNow } from "@/pi/hooks/useNow"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { useVisibleTurn } from "@/pi/hooks/useVisibleTurn"
import { piTranscriptStick } from "@/pi/hooks/useTranscriptStick"
import {
  archiveTopLinesOf,
  previewTopLineOf,
  cryptoRequiredTopLineOf,
  EMPTY_THINKING_CLOCK,
  liveExpandedOf,
  observeThinking,
  outboxItemsOf,
  piItemsOf,
  runningOf,
  subagentsOf,
  turnTextOf,
  type PiThinkingClock,
  type PiTopLine,
} from "@/pi/model/transcriptView"
import { COPY } from "@/relay/devices"
import { forkAtReply, treeError } from "@/relay/branchTree"
import { useMessageRetry } from "./useMessageRetry"
import { lazySendPhaseText } from "@/relay/lazySession"
import { sessionIntent } from "../model/sessionActions.ts"
import { rememberMobileSettingsPage, rememberSettingsPage } from "@/pi/settings/rememberPage"
import { useSessionLaunching } from "@/pi/model/sessionLaunch"
import { historyDroppedOf, type Item } from "@/relay/transcript"
import { fileRefChoices } from "@/shell/filePreview"
import { PiDialog } from "@/components/pi/shared/PiOverlay"
import { openPiDialog, piLayoutOf, PI_UI_IDS, type PiContainerProps, type PiSessionExtras } from "./types"
import { commandErrorText, openQueueEdit, runRegenerateNow, useLegacyStyle } from "./cShared"
import { sharedSendNowLock } from "@/components/pi/composer/queueGuard"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Conversation stream (plan §7.2 conversation / conversation-streaming / stream-errors / session-archived, P5.4 lane b).
 * relay: transcript.items, history / readHistory, snapshotPending, busy, dialogs / uiPrompt (suppress running row while a card awaits input),
 * agentState (subagent rows), lazySession / sessionArchive (local archive for unloaded sessions, W1), getImage (fetch original), sendText (retry failed send).
 * - Items: piItemsOf in pi/model/transcriptView.ts (patch -> diff card, observed thinking duration); turns, tool weight, explore merging, and duration are rendered by PiTranscript
 *   per design §1.5 / §1.9 (tools.ts matches model/toolWeight.ts toolWeightOf / mergeExploreRuns and relay toolDisplayState).
 * - Thinking duration: live start/stop observed by UI (observeThinking; begins after snapshot settles; already-thinking items show "Thought", G4).
 * - Default expansion, running row, subagent rows: liveExpandedOf / runningOf / subagentsOf in transcriptView.ts.
 * - Page outbox (relay.outbox, P5.6): unsent messages append at stream tail with gray "Waiting to reconnect" below card (outboxItemsOf).
 * - Stream top: extras.topLine from shell (lane a, e.g. device offline) + backfill status (D02) / local archive notice / loading snapshot.
 * - Click image to open PiLightbox (get_image fetches original; "Load failed · Retry" on error): portaled to [data-pi-root] to cover full shell (preserving phone safe-area vars).
 * - Stick-to-bottom: passes "scroll to bottom" state to lane c dock (pi/hooks/useTranscriptStick.ts).
 * Mounted in shell body on desktop and in the sole scroll container of conversation view on phone.
 */
export function TranscriptContainer(props: PiContainerProps & { extras?: PiSessionExtras }) {
  const { relay, ui, act, variant, extras } = props
  const { autoScroll } = usePiSettingsPrefs()
  const roomId = relay.roomId
  const owner = relay.draftKey || roomId
  const liveItems: Item[] = roomId ? relay.transcript.items : EMPTY_ITEMS
  const lazy = relay.lazySession && relay.lazySession.id === roomId ? relay.lazySession : null

  // Unloaded session (session-archived): local archive pushed from device; shows only the first message card if absent
  const previewId = liveItems.length === 0 ? lazy?.id : undefined
  const sessionArchive = relay.sessionArchive
  const archive = useMemo(() => previewId ? sessionArchive(previewId) : null, [previewId, sessionArchive])
  const lazyFirst = lazy && !archive && lazy.firstMessage ? lazy.firstMessage : null
  const lazyId = lazy?.id ?? null
  const fallbackItems = useMemo<Item[]>(
    () => (lazyId && lazyFirst ? [{ kind: "user", key: `lazy-first-${lazyId}`, text: lazyFirst, images: [] }] : EMPTY_ITEMS),
    [lazyId, lazyFirst],
  )
  const archiveItems = archive?.items
  const source = liveItems.length > 0 ? liveItems : (archiveItems ?? fallbackItems)

  // Card awaiting input (approval / legacy confirm signal): waiting state lives on the card only, no running row at stream tail (§5)
  const waiting = relay.dialogs.length > 0 || relay.uiPrompt != null
  const activeLazySend = relay.lazySend && relay.lazySend.sessionId === roomId ? relay.lazySend : null
  const activePendingStart =
    relay.pendingStart && relay.pendingStart.kind === "session" && relay.pendingStart.key === roomId
      ? relay.pendingStart
      : null
  const launchingAt = useSessionLaunching(roomId)
  const lastLive = liveItems.length > 0 ? liveItems[liveItems.length - 1] : null
  const awaitingTail =
    !lazy &&
    !relay.busy &&
    !activeLazySend &&
    !activePendingStart &&
    launchingAt == null &&
    lastLive?.kind === "user" && !lastLive.failed &&
    (lastLive.status === "sending" || lastLive.status === "awaiting")
  const activeRetry = !lazy && !activeLazySend && !activePendingStart && launchingAt == null ? (relay.autoRetry ?? null) : null
  const busy = (relay.busy && !lazy) || Boolean(activeLazySend) || Boolean(activePendingStart) || launchingAt != null || Boolean(activeRetry)
  const subagents = useMemo(() => subagentsOf(relay.agentState), [relay.agentState])
  // Running rows need full-second updates. Settled replies refresh
  // their own relative labels without rendering the whole history.
  const now = useNow(busy || awaitingTail || subagents.length || (lastLive?.kind === "assistant" && lastLive.live) ? 1000 : 0)

  // Live thinking duration tracking: after snapshot settles, inspect the active trailing thinking block on transcript changes (adjust state during render per React docs;
  // reads 1s clock from useNow, error <= 1s, matching whole-second "Thought Ns" display)
  const snapshotPending = relay.snapshotPending
  // A full snapshot can replace every entry while retaining the room.
  // Its item keys start over, so timings belong to the reading generation.
  const sessionKey = JSON.stringify([owner, relay.history.generation, relay.historyEpoch])
  const evicted = historyDroppedOf(relay.transcript)
  const [clock, setClock] = useState<{ session: string; items: readonly Item[] | null; evicted: number; value: PiThinkingClock }>(
    () => ({ session: sessionKey, items: null, evicted, value: EMPTY_THINKING_CLOCK }),
  )
  const timing = clock.session === sessionKey ? clock.value : EMPTY_THINKING_CLOCK
  if (!snapshotPending && (clock.items !== liveItems || clock.session !== sessionKey)) {
    setClock({ session: sessionKey, items: liveItems, evicted,
      value: observeThinking(timing, liveItems, now, evicted !== clock.evicted) })
  }
  const observed = timing.done
  const thinkingSince = timing.open
  // Append unsent messages from page outbox at stream tail (P5.6, §1.12: gray "Waiting to reconnect" under card; replaced by same-cid bubble on replay)
  const outbox = relay.outbox
  const outboxItems = useMemo(() => outboxItemsOf(outbox, liveItems), [outbox, liveItems])
  // Clock ticks and updates to an inactive source must not remap a long history.
  const piItems = useMemo(() => piItemsOf(source, observed), [source, observed])
  const items = useMemo(() => (outboxItems.length > 0 ? [...piItems, ...outboxItems] : piItems), [piItems, outboxItems])

  // F4: mark the bubbles that are remote-queue entries still waiting to be
  // injected (matched by cid), so the bubble itself can offer queue actions
  // instead of sitting as a dead "sending" bubble.
  const remoteQueue = relay.remoteQueue
  const markedItems = useMemo(() => {
    const pendingByCid = new Map<string, string>()
    for (const entry of remoteQueue.items) {
      if (entry.status === "pending" && entry.cid) pendingByCid.set(entry.cid, entry.id)
    }
    if (!pendingByCid.size) return items
    let changed = false
    const next = items.map((item) => {
      if (item.kind !== "user" || !item.cid) return item
      const queueId = pendingByCid.get(item.cid)
      if (!queueId || (item.queued && item.queueId === queueId)) return item
      changed = true
      return { ...item, queued: true, queueId }
    })
    return changed ? next : items
  }, [items, remoteQueue])

  const [lazyStart, setLazyStart] = useState<{ token: number; at: number } | null>(null)
  if (activeLazySend) {
    if (lazyStart?.token !== activeLazySend.token) setLazyStart({ token: activeLazySend.token, at: now })
  } else if (lazyStart !== null) {
    setLazyStart(null)
  }
  const loadingSnapshot = !lazy && !busy && !awaitingTail && snapshotPending
  const running = activeLazySend
    ? { since: lazyStart?.token === activeLazySend.token ? lazyStart.at : null, line: !waiting }
    : activePendingStart
      ? { since: activePendingStart.at, line: !waiting }
      : launchingAt != null
        ? { since: launchingAt, line: !waiting }
        : awaitingTail
          ? { since: lastLive?.kind === "user" && typeof lastLive.timestamp === "number" ? lastLive.timestamp : null, line: !waiting }
          : loadingSnapshot
            ? { since: null, line: true }
            : activeRetry
              ? { since: null, line: !waiting }
              : runningOf(liveItems, busy, waiting)
  const runningTone: "default" | "retry" = activeRetry ? "retry" : "default"
  const runningDetail = activeRetry?.reason ?? undefined
  const runningLabel = activeLazySend
    ? lazySendPhaseText(activeLazySend.phase)
    : activePendingStart || launchingAt != null
      ? t("Starting local session…")
      : awaitingTail
        ? t("Sending…")
        : loadingSnapshot
          ? t("Loading…")
          : activeRetry
            ? activeRetry.attempt != null && activeRetry.maxAttempts != null
              ? `Retrying (${activeRetry.attempt}/${activeRetry.maxAttempts})…`
              : "Retrying…"
            : relay.activity || undefined
  // Body deltas often change only text. Keep the same expansion keys
  // while a thinking block or command stays open so the preceding turns
  // retain their memoized views.
  const expandedKey = useMemo(
    () => JSON.stringify(liveExpandedOf(liveItems, { running: busy, waiting, paneOpen: variant === "desktop" && ui.pane != null })),
    [liveItems, busy, waiting, variant, ui.pane],
  )
  const expanded = useMemo(() => JSON.parse(expandedKey) as string[], [expandedKey])

  // A branch replacement can reuse both the room name and image locator.
  // Retire the bytes and pending reads together on a fresh history.
  const [media, setMedia] = useState<TranscriptMedia>(() => ({ session: sessionKey, loads: EMPTY_LOADS, lightbox: null }))
  if (media.session !== sessionKey) setMedia({ session: sessionKey, loads: EMPTY_LOADS, lightbox: null })
  const loadMap = media.session === sessionKey ? media.loads : EMPTY_LOADS
  const lightboxShown = media.session === sessionKey ? media.lightbox : null
  const { getImage, captureDraft } = relay
  const loadImage = useCallback(
    (image: PiImagePart) => {
      const ref = remoteImageRef(image)
      if (!ref) return
      const key = imageKey(ref)
      const selection = captureDraft()
      const pending: PiImageLoad = { phase: "loading" }
      const put = (state: PiImageLoad) => {
        if (!selection.active()) return
        setMedia(cur => {
          if (cur.session !== sessionKey || (state !== pending && cur.loads.get(key) !== pending)) return cur
          const box = cur.lightbox
          const displayed = box && remoteImageRef(box.images[box.index])
          return { ...cur, loads: storeImageLoad(cur.loads, key, state, displayed ? imageKey(displayed) : undefined) }
        })
      }
      put(pending)
      void loadRemoteImage(ref, r => getImage(r.entryId, r.blockIndex)).then(put)
    },
    [getImage, sessionKey, captureDraft],
  )

  // Keep this prop stable across stream updates and image loads.
  const openImage = useCallback<PiOpenImage>(
    (images, index, opener) => {
      const root = opener.closest<HTMLElement>("[data-pi-root]")
      setMedia(cur => cur.session !== sessionKey ? cur : { ...cur, lightbox: { images, index, opener, root } })
    },
    [sessionKey],
  )

  const itemsRef = useRef(source)
  const pinned = useRef<readonly Item[] | null>(null)
  const showPinned = useCallback((rows: readonly PiItem[] | null) => {
    pinned.current = rows ? rows.filter(row => row.kind !== "receipt") : null
  }, [])
  useLayoutEffect(() => {
    itemsRef.current = source
  })
  const retrySend = useMessageRetry(relay)
  const notify = relay.notify
  const forkingRef = useRef(false)
  const legacy = useLegacyStyle()
  // Context is read by every rendered turn. Only event handlers need the
  // latest draft, retry settings and command functions. Bind them after
  // commit instead of replacing the context on every keystroke or token.
  const handlers = useRef({ owner, relay, retrySend, legacy })
  useLayoutEffect(() => {
    handlers.current = { owner, relay, retrySend, legacy }
  }, [owner, relay, retrySend, legacy])
  const scope = JSON.stringify([relay.relayUrl, sessionKey])
  const [picker, setChoices] = useState<{ scope: string; paths: string[] } | null>(null)
  if (picker && picker.scope !== scope) setChoices(null)
  const actions = useMemo<PiTranscriptActions>(
    () => ({
      openFile: (path, origin) => {
        if (handlers.current.owner !== owner) return
        const targets = fileRefChoices(path, pinned.current ?? itemsRef.current, origin)
        if (targets.length > 1) setChoices({ scope, paths: targets })
        else act.openFile(targets[0])
      },
      retrySend: (item) => {
        if (handlers.current.owner === owner) handlers.current.retrySend(item)
      },
      // F4: queued-bubble actions. Send-now shares the queue panel's lock
      // and honors the same "send-now behavior" preference; cancel drops
      // the bubble via the relay's queue-drop path; edit opens the queue
      // panel straight into editing this entry (openQueueEdit), whose editor
      // owns full-text fetch and conflict handling.
      queueSendNow: (item: PiUserItem) => {
        const id = item.queueId
        const current = handlers.current
        if (current.owner !== owner || !id || !sharedSendNowLock.begin(id)) return
        void current.relay.queueSendNow(id, current.legacy.queueSend === "interrupt").then(
          () => sharedSendNowLock.end(id),
          (error) => {
            sharedSendNowLock.end(id)
            notify(commandErrorText(error, t("Queue operation failed")), "bad")
          },
        )
      },
      queueCancel: (item: PiUserItem) => {
        if (handlers.current.owner !== owner || !item.queueId) return
        void handlers.current.relay.queueCancel(item.queueId).catch((error) => notify(commandErrorText(error, t("Queue operation failed")), "bad"))
      },
      queueEdit: (item) => handlers.current.owner === owner && item.queueId && openQueueEdit(act, variant, item.queueId),
      regenerate: () => {
        if (handlers.current.owner !== owner) return
        hapticImpact("light")
        void runRegenerateNow(handlers.current.relay)
      },
      copyReply: async (item) => {
        if (handlers.current.owner !== owner) return false
        const text = turnTextOf(pinned.current ?? itemsRef.current, item.key)
        if (!text) return false
        const ok = await piCopyText(text)
        if (!ok) notify(t("Copy failed: Clipboard permission unavailable in this environment"), "bad")
        return ok
      },
      forkReply: async (item) => {
        if (!roomId || forkingRef.current || handlers.current.owner !== owner) return
        const { relay } = handlers.current
        const { runCommand, lazySession: lazy } = relay
        const selection = relay.captureDraft()
        if (lazy?.id === roomId) {
          const entryId = item.key.startsWith("archive-") ? item.key.slice("archive-".length) : ""
          if (!entryId) {
            notify(t("Could not locate this turn in the session tree"), "bad")
            return
          }
          openPiDialog({ act, variant, relay }, {
            id: PI_UI_IDS.fork, arg: roomId, session: sessionIntent(relay, lazy, { entryId, position: "at" }),
          })
          return
        }
        if (relay.busy) {
          notify(t("Wait for the current response to finish before branching"))
          return
        }
        forkingRef.current = true
        try {
          const done = await forkAtReply(runCommand, roomId, pinned.current ?? itemsRef.current, item.key, selection.active)
          if (done) notify(t("Branched from here into a new session"))
        } catch (error) {
          if (selection.active()) notify(treeError(error) || commandErrorText(error, t("Branching failed")), "bad")
        } finally {
          forkingRef.current = false
        }
      },
      loadImage,
      imageLoad: (image) => {
        const ref = remoteImageRef(image)
        return ref ? loadMap.get(imageKey(ref)) : undefined
      },
      quoteSelection: (selected) => {
        if (handlers.current.owner !== owner) return false
        const { relay } = handlers.current
        const prev = relay.captureDraft().read()
        if (prev == null || !selected.trim()) return false
        // Keep the existing draft byte-for-byte. A trailing double space
        // can be a Markdown hard break, or part of the user's code.
        const separator = !prev || prev.endsWith("\n\n") ? "" : prev.endsWith("\n") ? "\n" : "\n\n"
        const available = DRAFTS_MAX_CHARS - prev.length - separator.length - "> ".length - "\n\n".length
        const body = selected.length <= available ? selected.replace(/\r\n?|\n/g, "\n> ") : ""
        if (!body || body.length > available) {
          notify(t("This selection is too long to quote. Choose a shorter excerpt or copy the text."), "warn")
          return false
        }
        relay.setDraft(prev + separator + "> " + body + "\n\n")
        const input = document.querySelector<HTMLTextAreaElement>('[data-cw-id="pi-composer-input"]')
        input?.focus()
        return true
      },
    }),
    [act, variant, roomId, owner, scope, setChoices, notify, loadImage, loadMap, itemsRef],
  )

  // Stream top line: shell notice + local archive / loading snapshot + backfill status
  const deviceName = lazy ? (relay.devices.find((d) => d.id === lazy.deviceId)?.name ?? relay.selectedDevice?.name ?? null) : null
  const own: PiTopLine[] = []
  if (lazy && relay.previewStatus) own.push(previewTopLineOf(relay.previewStatus, !!archive))
  else if (lazy) {
    const archLines = archiveTopLinesOf(archive, deviceName)
    if (archLines.length > 0) own.push(archLines[archLines.length - 1])
  }
  else if (snapshotPending && liveItems.length === 0) own.push({ text: COPY.snapshotPending, spinner: true })
  // Content decryption states (crypto Phase 3): honest, plain-language
  // room states -- never silent blanks and never garbled content.
  if (!lazy) {
    if (relay.roomCryptoStatus === "waiting-room-key" && !snapshotPending) own.push({ text: t("Waiting for this session’s encryption key. Reconnect or check your identity in Settings."), tone: "muted", action: "enable-identity", actionText: t("Devices") })
    if (relay.roomCryptoStatus === "waiting-ack") own.push({ text: t("This room is encrypted. Waiting for the content key to arrive"), tone: "muted", action: "enable-identity", actionText: t("Devices") })
    if (relay.roomCryptoStatus === "mismatch") own.push({ text: t("Content key mismatch: The content key on this device is different from the key for this room. Messages cannot be decrypted"), tone: "error" })
    if (relay.roomCryptoStatus === "failed") own.push({ text: t("Unable to open this encrypted session. Check your viewer identity and reconnect."), tone: "error", action: "enable-identity", actionText: t("Devices") })
    if (relay.roomCryptoStatus === "crypto-required") own.push(cryptoRequiredTopLineOf())
    if (relay.decryptFailureCount > 0) own.push({ text: tpl`${relay.decryptFailureCount} messages could not be decrypted`, tone: "muted" })
  }
  const storage = lazy ? null : relay.rooms.find(room => room.id === roomId)
  const readFailure = !lazy && (storage?.historyIncomplete || (relay.history.room === roomId && relay.history.historyIncomplete))
  const missingHistory = !storage?.fileCapped && (storage?.dropped ?? 0) > 0
  useVisibleTurn(relay, !lazy && !busy && !snapshotPending && !readFailure && !missingHistory &&
    (!relay.roomCryptoStatus || relay.roomCryptoStatus === "ready") && !relay.decryptFailureCount && !!lastLive && lastLive.kind !== "user" &&
    ui.view === "session" && !ui.deviceHub && !ui.paletteOpen && !ui.dialog && !ui.sheet && !ui.menu && !ui.blockedBy &&
    (!storage?.deviceId || !relay.inbox.some(row => row.roomId === roomId && row.subkind === "turn" &&
      row.deviceId && row.deviceId !== storage.deviceId)))
  const history = lazy || !roomId || relay.history.room !== roomId ? undefined : {
    history: evicted && relay.history.status === "done"
      ? { ...relay.history, status: "more" as const, truncated: true } : relay.history,
    read: relay.readHistory, refresh: relay.refreshHistory,
  }
  const line = (l: PiTopLine): PiStreamTopLineItem => ({
    text: l.text,
    tone: l.tone,
    spinner: l.spinner,
    action: l.actionText,
    onAction:
      l.action === "retry-preview" ? relay.retrySessionPreview
        : l.action === "enable-identity"
          ? () => {
              // The viewer identity is enabled on the settings devices
              // tab; preselect it so opening settings lands right there.
              rememberMobileSettingsPage("devices")
              rememberSettingsPage("devices")
              act.openSettings()
            }
          : undefined,
  })
  const lines = own.map(line)
  const topLine: ReactNode =
    extras?.topLine != null || lines.length > 0 ? (
      <>
        {extras?.topLine}
        {lines.length > 0 && <PiStreamTopLine lines={lines} />}
      </>
    ) : undefined

  // Share stick-to-bottom state with dock; reset on unmount
  useEffect(() => () => piTranscriptStick.reset(), [])
  const stickRef = useCallback((handle: { scrollToBottom: () => void } | null) => {
    piTranscriptStick.handle.current = handle
  }, [])

  return (
    <>
      {activePendingStart && now - activePendingStart.at >= 4000 && <LaunchHelp key={activePendingStart.at} session={activePendingStart.tmuxSession} />}
      {(readFailure || storage?.writePending || missingHistory || storage?.receiptState) && (
        <div role="status" data-pi-write-state={readFailure ? "paused" : missingHistory ? "incomplete" : "pending"}
          className="shrink-0 border-b border-(--cw-divider-soft) px-4 py-2 text-center text-(length:--cw-text-sm) leading-5 text-(--cw-pi-error)">
          {readFailure && <div>{t("The relay could not read all messages and has paused saving this session. Check the original in Pi and the relay disk before restarting.")}</div>}
          {storage?.writePending && (storage.writeConflict
            ? <div data-pi-history-conflict>{t("Keep Pi open. The relay history file changed or is missing. New messages are unsaved until the original file is back.")}</div>
            : <div>{t("The relay is retrying unsaved messages. Check disk space and write access.")}</div>)}
          {storage?.receiptState && (
            <div data-pi-receipt-state={storage.receiptState}>
              {storage.receiptState === "pending"
                ? t("Some delivery receipts are unsaved. Keep Pi open and check disk space on the relay.")
                : t("Delivery records are unavailable. Check the session in Pi before resending.")}
            </div>
          )}
          {missingHistory && <div>{t("Some messages could not be saved on the relay. Check the original session on your computer.")}</div>}
        </div>
      )}
      {picker?.scope === scope && (
        <PiDialog title={t("Open file")} viewport={piLayoutOf(variant)} open onOpenChange={open => { if (!open) setChoices(null) }}>
          <div className="flex flex-col gap-1">
            {picker.paths.map(target => (
              <button type="button" key={target} dir="auto"
                className="min-h-11 rounded-lg px-3 py-2 text-left font-mono text-sm wrap-anywhere hover:bg-(--cw-surface-hover)"
                onClick={() => { setChoices(null); act.openFile(target) }}>
                {target}
              </button>
            ))}
          </div>
        </PiDialog>
      )}
      <PiTranscript
        ref={stickRef}
        items={markedItems}
        history={history}
        variant={variant}
        density={ui.prefs.density}
        now={now}
        sessionKey={sessionKey}
        evicted={evicted}
        onDetached={showPinned}
        topLine={topLine}
        running={running}
        runningLabel={runningLabel}
        runningTone={runningTone}
        runningDetail={runningDetail}
        onCancelRunning={
          activeRetry
            ? () => {
                hapticImpact("light")
                void relay.abort()
              }
            : undefined
        }
        cancelRunningLabel={activeRetry ? t("Stop") : undefined}
        subagents={subagents.length > 0 ? subagents : undefined}
        expanded={expanded}
        thinkingSince={thinkingSince}
        foldLong={false}
        autoScroll={autoScroll}
        onStickChange={piTranscriptStick.report}
        onOpenImage={openImage}
        actions={actions}
      />
      {lightboxShown?.root
        ? createPortal(
            <TranscriptLightbox
              images={lightboxShown.images}
              index={lightboxShown.index}
              opener={lightboxShown.opener}
              variant={variant}
              loads={loadMap}
              onLoad={loadImage}
              onIndexChange={index => setMedia(cur => cur.lightbox === lightboxShown
                ? { ...cur, lightbox: { ...lightboxShown, index } } : cur)}
              onClose={() => setMedia(cur => cur.lightbox === lightboxShown ? { ...cur, lightbox: null } : cur)}
            />,
            lightboxShown.root,
          )
        : null}
    </>
  )
}

const EMPTY_ITEMS: Item[] = []
const EMPTY_LOADS: ReadonlyMap<string, PiImageLoad> = new Map()

interface TranscriptMedia {
  session: string
  loads: ReadonlyMap<string, PiImageLoad>
  lightbox: {
    images: readonly PiImagePart[]
    index: number
    opener: HTMLElement
    root: HTMLElement | null
  } | null
}

function imageKey(ref: RemoteImageRef): string {
  return `${ref.entryId}\n${ref.blockIndex}`
}

/**
 * Lightbox (D15 / D17): renders images with pixels directly; fetches omitted oversized images via get_image (centered Spinner while loading, "Load failed · Retry" on error);
 * images without locator info cannot be fetched and immediately show failure state. Restores focus to clicked thumbnail on close.
 */
function TranscriptLightbox({
  images,
  index,
  opener,
  variant,
  loads,
  onLoad,
  onIndexChange,
  onClose,
}: {
  images: readonly PiImagePart[]
  index: number
  opener: HTMLElement | null
  variant: "desktop" | "phone"
  loads: ReadonlyMap<string, PiImageLoad>
  onLoad: (image: PiImagePart) => void
  onIndexChange: (index: number) => void
  onClose: () => void
}) {
  const loadOf = (image: PiImagePart) => {
    const ref = remoteImageRef(image)
    return ref ? loads.get(imageKey(ref)) : undefined
  }
  const shown: PiLightboxImage[] = images.map((image) => ({ ...image, src: piImageSrcOf(image, loadOf(image)) }))
  const current = images[Math.min(Math.max(index, 0), images.length - 1)]
  const currentLoad = current ? loadOf(current) : undefined
  const src = shown[Math.min(Math.max(index, 0), shown.length - 1)]?.src
  const needsLoad = !!current && !src && remoteImageRef(current) != null && currentLoad == null
  useEffect(() => {
    if (needsLoad && current) onLoad(current)
  }, [needsLoad, current, onLoad])
  const state: "loaded" | "loading" | "failed" = src ? "loaded" : needsLoad || currentLoad?.phase === "loading" ? "loading" : "failed"
  return (
    <PiLightbox
      images={shown}
      index={index}
      variant={variant}
      state={state}
      onIndexChange={onIndexChange}
      onRetry={current && remoteImageRef(current) ? () => onLoad(current) : undefined}
      returnFocus={opener}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    />
  )
}
