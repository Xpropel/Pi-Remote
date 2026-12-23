import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { UsageSnapshotFrame } from "@/pi/usage/types"
import { bodySearchTargetsOf, mergeBodySearchReplies, type BodySearchReply } from "./bodySearch"
import { incompleteHistoryText, rosterLimitText } from "./flowNotice"
import { createRoomTraffic } from "./roomTraffic"
import { CommandChannel, payloadLimitMessage, type CodedError } from "./commands"
import { clearHidden, hiddenFor, readDeletedSessions, withoutDeletedRooms, withoutDeletedSessions } from "./deletedSessions"
import { composerFactsOf } from "./composerFacts"
import { sessionTitleOf } from "./titleText"
import { archiveView, rememberSessionArchive, touchSessionArchive, type ArchiveSession } from "./sessionArchive"
import {
  archiveKeysOf,
  createPurgedSessionTable,
  parseSessionRemoved,
  purgedIdsOf,
  restoreSessions,
  rememberPurgedSessions,
  removalTargetOf,
  withoutPurgedSessions,
  withoutRemovedRooms,
  withoutRemovedSessions,
} from "./sessionRemoved"
import {
  ADMIN_TOKEN_COPY,
  COPY,
  DEVICE_COMMAND_TIMEOUT_MS,
  HARNESS_START_TIMEOUT_MS,
  RelayError,
  SESSION_ONLINE_WATCH_MS,
  UNREGISTERED_DEVICE_ID,
  adminTokenReady,
  composerGate,
  deviceErrorText,
  devicePlatformOf,
  errorCode,
  devicesFromRoomList,
  findStartedRoom,
  folderAllowed,
  isUnknownType,
  isViaTunnelHostname,
  mergeDeviceSessions,
  parseDirList,
  parseRooms,
  parseSessionList,
  pickDefaultDevice,
  pickLoginRoom,
  reportedStartState,
  preferredDeviceId,
  roomDeviceId,
  rosterActive,
  samePath,
  viewerListRefusal,
  type Device,
  type DirListResult,
  type ListedSession,
  tmuxCommand,
  pendingStartHint,
  startIdOf,
  type PendingStart,
  type RoomInfo,
  type SessionEntry,
} from "./devices"
import {
  SEND_MODE_KEY,
  deliveryPlan,
  parseSendMode,
  planSendImages,
  type ModelMeta,
  type SendMode,
} from "@/chat/composerTools"
import { setRemoteImageLoader } from "@/conversation/remoteImage"
import { ACK_TIMEOUT_MS, createSendLock } from "@/chat/composerMachine"
import { OFFLINE_SEND_COPY } from "@/chat/composer/composerPlan"
import { autoRetryActivityText, autoRetryStateOf, compactionErrorNotice, legacyNoticeInput, NOTICE_LINK_DOWN_SCOPE, noticeChannel } from "@/chat/composer/noticeBridge"
import { useRelayAutoRetry } from "./useRelayAutoRetry"
import { EMPTY_TASK_SNAPSHOT, pauseTaskSnapshot, taskSnapshotAfterEvent } from "@/chat/composer/taskList"
import { expandMentionText } from "@/chat/composer/mention"
import {
  dialogReceiptOf,
  dialogsAfterEvent,
  extStatusAfterEvent,
  uiPromptAfterEvent,
  type DialogCard,
  type DialogReceipt,
  type ExtStatusSnapshot,
  type UiPrompt,
} from "@/chat/composer/promptModel"
import {
  emptyRoomTurnTracker,
  forgetRoomTurnEnd,
  roomAttentionSeedOf,
  roomTurnEndsOf,
  roomTurnSeedsOf,
  seedRoomTurnEnds,
  trackRoomEventEdge,
  trackRoomListEdges,
  trackRoomOfflineEdge,
  type RoomTurnEvent,
  type RoomTurnTracker,
} from "@/relay/attention"
import { applyInboxUpdate, inboxTurnSeedsOf, parseInboxEntries, type InboxEntry } from "@/relay/inbox"
import { parseScheduleEntries, type ScheduleEntry } from "@/relay/schedule"
import { useAskGatePrefs, useLegacyStyle } from "@/pi/hooks/useLegacyStyle"
import { switchSyncAfterPush, switchSyncEntryInit, switchSyncShouldPush } from "@/pi/model/switchSync"
import {
  TERMINAL_UPDATE_FLUSH_MS,
  TOOL_END_META_MAX,
  applyToolEndMeta,
  isTerminalToolName,
  mergeTerminalHistoryItems,
  parseToolEndMetaFrame,
  reduceTerminalEvent,
  reduceTerminalEvents,
  settleTerminalItems,
  shiftTerminalEvent,
  shiftToolEndMeta,
  terminalClockOffset,
  terminalHistoryItems,
  type TerminalEvent,
  type TerminalItem,
  type ToolEndMeta,
} from "@/chat/capsules/terminalModel"
import { agentIsActive, agentStateAfterEvent, type AgentEntry } from "@/chat/capsules/workingModel"
import { useComposerUi } from "@/chat/composer/useComposerUi"
import { useNotices } from "@/chat/composer/useNotices"
import {
  LAZY_SESSION_STORAGE_KEY,
  lazyRoomFromRow,
  lazySendCryptoBlocked,
  lazySendPhaseText,
  serializeLazySelection,
  stageLazyModel,
  stageLazyThinking,
  stepLazySend,
  withLazyRoom,
  type LazyCatalogItem,
  type LazyPendingModel,
  type LazySelection,
  type LazySend,
} from "./lazySession"
import { prepareInitialPrompt, expectedChoice, type InitialPrompt } from "./initialPrompt"
import { useRelayModelSync } from "./useRelayModelSync"
import { localViewerCheck, rememberLocalRelay } from "./localVerification"
import { V3_SERVER, ackReportFrame, authFrame, contentKeyRequestFrame, deviceRevokeFrame, frameWithAdminToken, hasCap, isCid, newCid, pairApproveFrame, pairCreateFrame, serverInfo, viewerAuthFrame, type ServerInfo } from "./protocol"
import type { PairLookupInfo } from "./pairLink"
import { setViewerIdentityTransport, viewerIdentity as viewerIdentityFacade } from "./viewerIdentity"
import { useViewerIdentityBinding } from "./useViewerIdentityBinding"
import {
  RoomKeyCache,
  decryptRoomEvent,
  decryptSnapshotMessages,
  isContentEnvelope,
  isKeylessDeliveryReceipt,
  snapshotKeyInfoOf,
} from "./contentDecrypt"
import { resolveDialogEvent } from "./dialogCrypto"
import { createMobileNavSync, navStatusText, type NavStatus } from "./mobileNavSync"
import type { PiMobileNavMode } from "@/pi/mobile/types"
import { emptyRemoteQueue, parseRemoteQueueState, type RemoteQueueState } from "./remoteQueue"
import { compactionNumbersOf } from "./compactionResult"
import { bindNewSessionDraft, clearDraftImages, clearTabDrafts, dropSentDraftImages, readEditorDraft, purgeSessionDrafts, sessionDraftKey } from "./drafts"
import { mergeForkDraft } from "../chat/slashParse"
import { relayStorageId, roomTarget, sameTarget } from "./sessionTarget"
import { useRelayDrafts } from "./useRelayDrafts"
import {
  OUTBOX_DELIVERY_CONFIRM_MS,
  finalFramesOf,
  nextReplay,
  outboxFlightExpired,
  claimedOutboxEntry,
  outboxOf,
  type OutboxEntry,
} from "@/pi/model/outbox"
import { emptySync, eventStep, snapshotStep, type SyncState } from "./sync"
import {
  chainInWindow,
  slicePageBefore,
  HISTORY_PAGE_MESSAGES,
  HISTORY_WINDOW_MAX,
  HISTORY_WINDOW_START,
  type ChainEntry,
  type EntriesResult,
} from "./history"
import {
  HISTORY_CACHE_FETCH_MARGIN,
  historyCacheCovers,
  historyWindowFrom,
  mergeHistoryWindow,
  type HistoryCache,
} from "./historyCache"
import {
  acceptSocketFrame,
  backfillInfoOf,
  createDeviceRequestTickets,
  type AgentMessage,
  type AssistantEvent,
  type SendImage,
  type Transcript,
} from "./transcript"
import { watchRelayHeartbeat } from "./heartbeat"
import {
  DELIVERY_CONFIRM_TIMEOUT_COPY,
  FINAL_FRAME_FAILED_COPY,
  KNOWN_ROOM_IDS_MAX,
  LOCAL_ECHO_CIDS_MAX,
  MESSAGE_START_DEDUPE_MS,
  OUTBOX_REQUEUE_CODES,
  RESYNC_GAP_MS,
  SUPPRESSED_STARTED_ROOMS_MAX,
  SWITCH_COMMANDS,
  type HistoryState,
  type LastCompaction,
  type LazySendWithImages,
  type PendingBackfill,
  type NoticeCode,
  type Queue,
  type RelayQueryWaiter,
  type RoomCryptoStatus,
  type SessionRecordInput,
  type UsageState,
  type ViewerListWaiter,
} from "./relayTypes"
import {
  buildListedSession,
  clearConnectivity,
  clearNoticeCode,
  cwdLabel,
  deletedStorage,
  forkedSessionRow,
  hasNoticeCode,
  headerLine,
  isRecord,
  capGrowingSet,
  deliveryUnknown,
  lostMessageFor,
  newDedupeKey,
  omitRecordKeyWhen,
  readStoredLazySelection,
  resolveLazySessionWithCache,
  resultText,
  roomGroups,
  safeStore,
  upsertSortedSessionRow,
  wsUrl,
  removeActiveToolCall,
  upsertActiveToolCall,
} from "./relayHelpers"
import {
  eventHasContentEnvelope,
  eventHasSealedFields,
  isSealedArchiveSession,
  normalizeExtNotifyLevel,
  parseKeyMismatchFps,
  parsePairCreateReply,
  parseRemovedTurnKeys,
  parseSwitchCommandReply,
  patchRoomOffline,
  patchRoomWaiting,
  pickAutoSwitchRoom,
  toolExecutionEndPatch,
} from "./relayFrameParsers"
import {
  discoverHistoryAnchor,
  fetchHistoryWindow,
  handleAuthChallengeFrame,
  handleContentKeyGrantFrame,
  handleContentKeyRequestFrame,
  handleViewerListFrame,
} from "./relaySocketHelpers"
import { useFileLimit } from "./useFileLimit"
import { useRelayCrypto } from "./useRelayCrypto"
import { decryptShellOutputEvent, useRelayShellCrypto } from "./useRelayShellCrypto"
import { sendUsageQueryFrame } from "./useRelayUsage"
import { useRelayTranscriptBatch } from "./useRelayTranscriptBatch"
import { useRelaySwitchSync } from "./useRelaySwitchSync"
import { useRelayDialogsAndSchedules } from "./useRelayDialogsAndSchedules"
import { useRelayFileCommands } from "./useRelayFileCommands"
import { purgeSidebar } from "../pi/sidebar/useSidebarLocal"
import { retireOldVersions, useRelayCleanupNotice, useRelaySessionCheck, useSessionPreview } from "./useRelaySessionCheck"
import { useRelayRoomTransition } from "./useRelayRoomTransition"
import { useRelaySessionOps } from "./useRelaySessionOps"
import { useRelayConnectionOps } from "./useRelayConnectionOps"
import { useRelayPendingFiles, useRelayPendingImages } from "./useRelayAttachments"
import { useRelayOutbox } from "./useRelayOutbox"
import { useRelayRemoteQueue } from "./useRelayRemoteQueue"
import { EMPTY_CONTROLLERS_STATE, detectLocalControllerMeta, normalizeControllersPayload, sendControllersGetFrame, type RemoteControllersState } from "./controllers"
import { localizeServerMessage } from "../i18n/serverMessages"
import { parseRelayInput, relayDisplayHostFromUrl, adaptStorage, recordDiscoveredRelayEndpoints, scheduleEndpointProbe, type RelayServerProfile } from "./relayEndpoint"
import { hasTeamCredential, teamCredentialHint } from "./relayEndpoint"
import { useRelayLogin, usePeerLogout, type RelayLanding } from "./useRelayLogin"
import { t, tpl } from "../i18n/index.ts"

export type { Device, ListedSession, PendingStart, RoomInfo, SessionEntry } from "./devices"
export type { RoomCryptoStatus, SessionRecordInput, UsageState }
export { composerGate, cwdLabel, forkedSessionRow, headerLine, roomGroups, rosterActive }

type Notice = { text: string; tone: "warn" | "bad"; codes?: NoticeCode[]; scope?: string; context?: string } | null
/** Assistant turn completion signal: monotonic seq consumed once by UI; error distinguishes success/error badge. */
export type TurnEnd = { seq: number; at: number; roomId: string; error: boolean }

const TERMINAL_HISTORY_IDS_MAX = TOOL_END_META_MAX

export function roomTitle(room: RoomInfo | null) {
  return room ? sessionTitleOf(room) : t("Select a session")
}

/** Whether the last assistant message at turn end failed: true if error or errorMessage is present. */
export function lastAssistantFailed(items: Transcript["items"]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind !== "assistant") continue
    // Aborted turns also carry errorMessage, but that is a user stop, not an error
    return item.stopReason !== "aborted" && (item.stopReason === "error" || !!item.errorMessage)
  }
  return false
}

/** Snapshot/final message array variant: checks error right when snapshot is dispatched before transcript ref updates. */
export function lastAssistantMessageFailed(messages: readonly AgentMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    return message.stopReason !== "aborted" && (message.stopReason === "error" || !!message.errorMessage)
  }
  return false
}

/** Last assistant message in snapshot is aborted: turn was stopped (used when legacy relay omits turnStopped). */
export function lastAssistantMessageStopped(messages: readonly AgentMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    return message.stopReason === "aborted"
  }
  return false
}

export function useRelay(landing?: RelayLanding) {
  const {
    session: loginSession, token, setToken, adminToken, setAdminToken, relayUrl, savedServers, beginLogin,
    acceptLogin, forgetLogin, removeSavedServer, restoreSavedServer,
  } = useRelayLogin(landing)
  const targetUrl = useMemo(() => wsUrl(relayUrl), [relayUrl])
  const isViaTunnel = isViaTunnelHostname(location.hostname) || isViaTunnelHostname(relayDisplayHostFromUrl(targetUrl).replace(/:\d+$/, ""))
  const loginId = loginSession.id
  const { viewerIdentity, identityCoreRef, syncIdentityState, ensureIdentityReady, keyAuthBlockedFpRef } =
    useViewerIdentityBinding(targetUrl, loginSession.legacyIdentityUrl)
  /** Auth mode of the current connection attempt, chosen in onopen. The
   *  auth_result failure branch reads it: a failed KEY attempt must never
   *  fall back to token auth, and must not wipe the stored viewer token. */
  const authModeRef = useRef<"key" | "token">("token")
  /** Connection generation that already did its post-auth ACK step
   *  (ack_report or content_key_request): at most once per connection,
   *  mirroring the device bridge. */
  const ackSettledGenRef = useRef(0)
  /** Pending list_viewers waiters, keyed by the request id the relay echoes
   *  back on the viewer_list frame. */
  const viewerListWaitersRef = useRef(new Map<string, ViewerListWaiter>())
  /** Fail a pending roster read at once with the relay's own refusal reason. */
  const failViewerListWaiter = (id: string, reason: string, code?: unknown): boolean => {
    const waiter = viewerListWaitersRef.current.get(id)
    if (!waiter) return false
    viewerListWaitersRef.current.delete(id)
    window.clearTimeout(waiter.timer)
    waiter.reject(viewerListRefusal(reason, code))
    return true
  }
  const pairLookupStashRef = useRef<{ code: string; info: PairLookupInfo } | null>(null)
  const roomKeyCacheRef = useRef(new RoomKeyCache())
  const archivesRef = useRef(new Map<string, ArchiveSession>())
  const [archiveTick, setArchiveTick] = useState(0)
  const bumpArchiveTick = useCallback(() => setArchiveTick((n) => n + 1), [])
  const [authed, setAuthed] = useState(false)
  const [status, setStatus] = useState(t("Not connected"))
  /** This token has connected before: later disconnects count as "reconnecting" (show offline banner instead of initial loader) */
  const [everConnected, setEverConnected] = useState(false)
  /** Scheduled next reconnect timestamp (banner countdown); null while connecting or connected */
  const [retryAt, setRetryAt] = useState<number | null>(null)
  /** Consecutive reconnect attempt (reset on auth success): attempt 1 shows "Reconnecting...", 2+ shows count/countdown. */
  const [retryCount, setRetryCount] = useState(0)
  /** Dialing or awaiting auth_result (including manual reconnect). Not disconnected yet, so must not show offline. */
  const [trying, setTrying] = useState(false)
  const [authError, setAuthError] = useState("")
  /** Protocol version and capabilities announced by relay in auth_result; UI gates features on caps (DOC/71 §1) */
  const [server, setServer] = useState<ServerInfo>(V3_SERVER)
  // Each server update is distinct, even if a peer switches back to the last received mode.
  const [syncedMobileNav, setSyncedMobileNav] = useState<{ mode: PiMobileNavMode } | null>(null)
  const [navStatus, setNavStatus] = useState<NavStatus>("ready")
  const relayId = useMemo(() => relayStorageId(targetUrl), [targetUrl])
  const [rooms, setRooms] = useState<RoomInfo[]>([])
  const [devices, setDevices] = useState<Device[]>([])
  // A restored lazy selection also restores its device as the initial
  // selection guess; applyRoster re-picks if that device is gone. A stored
  // live room ("pi_room") wins over the lazy copy: the two are written
  // mutually exclusively, and the live room's restore path owns the view.
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(() =>
    safeStore.session.get("pi_room") ? null : readStoredLazySelection()?.deviceId ?? null,
  )
  const [deviceMode, setDeviceMode] = useState(false)
  const [sessionsByDevice, setSessionsByDevice] = useState<Record<string, SessionEntry[]>>({})
  /** Ref mirror of sessionsByDevice: onmessage closure (useCallback([])) needs latest list for session_removed. */
  const sessionsByDeviceRef = useRef(sessionsByDevice)
  useEffect(() => {
    sessionsByDeviceRef.current = sessionsByDevice
  }, [sessionsByDevice])
  // Keep deletion fences for this connection. Only a verified restore
  // can reopen the id while prior replies are still arriving.
  const purgedSessionsRef = useRef(createPurgedSessionTable())
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [truncatedByDevice, setTruncatedByDevice] = useState<Record<string, boolean>>({})
  // Room-scoped history cursor and scroll anchor counters.
  const [history, setHistory] = useState<HistoryState>({
    room: "",
    status: "done",
    error: "",
    truncated: false,
    loads: 0,
    lastAdded: 0,
  })
  const historyRef = useRef(history)
  /** Backfill cursor: earliest merged branch entry (entryId + flat index; index only increases). Initial cursor found by fingerprint match. */
  const historyCursorRef = useRef<{ entryId: string; index: number } | null>(null)
  /** Backfill in-flight guard: rapid clicks send only one batch (double guard with status=loading). */
  const historyFlightRef = useRef(false)
  /** Full snapshot generation: new snapshot invalidates any in-flight backfill (transcript was replaced). */
  const historyGenRef = useRef(0)
  /** Client window cache for history backfill (UI relay M-5): reused across pages by entryId/index, cleared on room switch / full snapshot. */
  const historyCacheRef = useRef<HistoryCache | null>(null)
  const applyHistory = (patch: Partial<typeof history>) => {
    const next = { ...historyRef.current, ...patch }
    historyRef.current = next
    setHistory(next)
  }
  const [pendingStarts, setPendingStarts] = useState<Record<string, PendingStart>>({})
  const [commandInFlight, setCommandInFlight] = useState<Record<string, number>>({})
  const [snapshotPending, setSnapshotPending] = useState(false)
  const [roomId, setRoomId] = useState(() => safeStore.session.get("pi_room") || readStoredLazySelection()?.id || "")
  const [selectionNonce, setSelectionNonce] = useState(0)
  /**
   * P9 B (spec §4.7.1 item 5): one-shot signal when active session is purged and no sibling session remains on that device.
   * useRelay never touches UI state; it only notifies the container layer (PiAppBody effect) to open the new-session page;
   * { deviceId, id: purged session, at } -- `at` deduplicates once so normal "no session selected" never triggers.
   */
  const [purgedRoom, setPurgedRoom] = useState<{ deviceId: string; id: string; at: number } | null>(null)
  const [online, setOnline] = useState(false)
  /** Local pi for the active session is genuinely offline (offline on select, or down past debounce window); red bar reads only this to avoid flicker on switch */
  const [roomDown, setRoomDown] = useState(false)
  const [busy, setBusy] = useState(false)
  /** Local dialog wait: set/update on start, cleared immediately on end, room switch, or disconnect. Notice only, no answer. */
  const [uiPrompt, setUiPrompt] = useState<UiPrompt | null>(null)
  /** Dialog observation (O1): open dialog cards captured by tap (multi-slot by dialogId); read-only display, answering is O2. */
  const [dialogs, setDialogs] = useState<DialogCard[]>([])
  /** Ref mirror of dialogs: dialog_close reads the closed card first (to build denial receipt) before reducing it out.
   *  handleEvent's dialog branch advances this ref synchronously (B-8); effect below is only fallback sync for other clear points. */
  const dialogsRef = useRef<DialogCard[]>([])
  useEffect(() => {
    dialogsRef.current = dialogs
  }, [dialogs])
  /** Dialog answering (O2): receipts for denied dialogs (raw reason text; separate from dialogs, removed one by one). */
  const [dialogReceipts, setDialogReceipts] = useState<DialogReceipt[]>([])
  /** Latest extension UI status snapshot (ext_status: statuses/widgets/title/working/tap health). */
  const [extStatus, setExtStatus] = useState<ExtStatusSnapshot | null>(null)
  /** Latest assistant turn completion (busy true->false): UI adds badge when tab is blurred/hidden. */
  const [turnEnd, setTurnEnd] = useState<TurnEnd | null>(null)
  /** Other-room turn completions (B-1): turnEnd tracks active room only; other rooms are recorded by RoomTurnTracker
   *  before room filtering drops frames, from busy edges and other-room events (see attention.ts). */
  const [roomTurnEnds, setRoomTurnEnds] = useState<TurnEnd[]>([])
  /** Local copy of inbox ledger (design D §1): replaced by auth/room_list snapshots, updated incrementally by inbox_update;
   *  stays empty on legacy relay without this surface; attention derives other-room waiting from slice presence. */
  const [inbox, setInbox] = useState<InboxEntry[]>([])
  const inboxRef = useRef<InboxEntry[]>([])
  const [remoteControllers, setRemoteControllers] = useState<RemoteControllersState>(EMPTY_CONTROLLERS_STATE)
  /** Local copy of schedules (design D §3): bucketed by room -- room_list entries replace snapshots,
   *  schedule_update replaces a single room; always empty on legacy relay without this surface. */
  const [schedulesByRoom, setSchedulesByRoom] = useState<Record<string, ScheduleEntry[]>>({})
  const schedulesRef = useRef<Record<string, ScheduleEntry[]>>({})
  const roomTurnTrackerRef = useRef<RoomTurnTracker>(emptyRoomTurnTracker())
  /** Tracker commit: skip state update when reference is unchanged (no edge), keeping high-frequency streams quiet. */
  const commitRoomTurnTracker = (next: RoomTurnTracker) => {
    if (next === roomTurnTrackerRef.current) return
    roomTurnTrackerRef.current = next
    setRoomTurnEnds(roomTurnEndsOf(next))
  }
  const [activity, setActivity] = useState("")
  const { autoRetry, setAutoRetry, clearRetryFallback, markNativeAutoRetry, hasPendingRetryFallback, scheduleFallbackRetry } = useRelayAutoRetry(setActivity)
  /** Only connectivity / progress notices stay in this single slot (connection banner and status line); everything else enters notice stack. */
  const [notice, setChannelNotice] = useState<Notice>(null)
  const noticeStack = useNotices()
  const noteFileCapped = useFileLimit(noticeStack)
  const pushNotice = noticeStack.push
  const clearNoticeStack = noticeStack.clear
  const retractNoticeStack = noticeStack.retract
  const wsRef = useRef<WebSocket | null>(null)
  const authedRef = useRef(false)
  /** Route notices by stable code without altering copy or matching. */
  const setNotice = useCallback(
    (next: Notice | ((prev: Notice) => Notice)) => {
      if (typeof next === "function") {
        setChannelNotice(next)
        return
      }
      if (!next) {
        setChannelNotice(null)
        clearNoticeStack()
        return
      }
      if (noticeChannel(next.codes) === "stack") {
        // Forward the scope so room-scoped notices can be retracted when
        // the user leaves that room (see clearRoom / PiAppBody).
        const linkDown = !authedRef.current || wsRef.current?.readyState !== WebSocket.OPEN
        pushNotice(legacyNoticeInput(next, linkDown))
        return
      }
      setChannelNotice(next)
    },
    [clearNoticeStack, pushNotice],
  )
  const [navSync] = useState(() => createMobileNavSync(safeStore.session, mode => setSyncedMobileNav({ mode }), state => {
    setNavStatus(state)
    if (state === "conflict" || state === "failed") pushNotice({ title: navStatusText(state), level: "warning" })
  }))
  const [queue, setQueue] = useState<Queue>({ steering: [], followUp: [] })
  /** Quantified result of latest compaction (R3-3 item 2 -> C-5 rule): recorded only when compaction_end succeeds with result.
   *  **Currently has no UI consumer** -- display always reads the immediate CompactDialog command response (in-closure
   *  value); this state is forward-compatible only. Anti-stale rule: clears on new compaction_start and stays null when
   *  events omit metrics, never reusing prior round values; future consumers must respect this rule. */
  const [lastCompaction, setLastCompaction] = useState<LastCompaction>(null)
  /** Extension-managed remote queue: full-frame replace; pending is editable/cancellable, injected/failed are display-only. */
  const [remoteQueue, setRemoteQueueState] = useState<RemoteQueueState>(() => emptyRemoteQueue())
  const remoteQueueRef = useRef<RemoteQueueState>(remoteQueue)
  /** Latest backend task_list_state snapshot: empty array clears; strictly event-driven, never synthesized client-side. */
  const [taskSnapshot, setTaskSnapshot] = useState(EMPTY_TASK_SNAPSHOT)
  /** Full agent_state snapshot (subagents); stays empty when backend has no producer yet. */
  const [agentState, setAgentState] = useState<AgentEntry[]>([])
  const [model, setModel] = useState("")
  /** Full model identity (provider/modelId/name). Composer prefers modelId, full string in tooltip. */
  const [modelMeta, setModelMeta] = useState<ModelMeta>({})
  /** Selected but not-yet-loaded session; public roomId points to it, while roomRef stays empty (no subscribe/start).
   *  The initial value restores from sessionStorage (C-D1): after a reload /
   *  shell switch the record the user had open comes back, not a live room.
   *  A stored "pi_room" suppresses the restore (see selectedDeviceId). */
  const [lazySession, setLazySessionState] = useState<LazySelection | null>(() =>
    safeStore.session.get("pi_room") ? null : readStoredLazySelection(),
  )
  /** Send queue awaiting local room start after user hits send (at most one entry). */
  const [lazySend, setLazySendState] = useState<LazySend | null>(null)
  const [thinkingLevel, setThinkingLevel] = useState("")
  const [usage, setUsage] = useState<UsageState | null>(null)
  const noteDraftConflict = useCallback(() => {
    setNotice({ text: t("Another tab edited this draft. Your version stays in this tab."), tone: "warn" })
  }, [setNotice])
  const {
    draft, draftKey, setDraft, setDraftTracked, captureDraft, holdQueuedDraft, setDraftOwner, draftRef, draftOwnerRef, draftHydratedRef, persistDraftNow, resetDraftBaseline,
  } = useRelayDrafts(roomId, selectionNonce, lazySession ? sessionDraftKey(lazySession.id, roomTarget(lazySession, relayId)) : undefined, noteDraftConflict)
  /**
   * Cids of optimistic bubbles sent by this tab (UI low-risk: queue-sync scanned 10k transcript items per frame).
   * remote_queue_state only updates pending bubbles originated here; hits enter transcript reducer,
   * others skip (other clients' sends lack local cid and wait for remote echo on inject).
   * Bounded by insertion order to avoid unbounded growth in long-lived tabs.
   */
  const localEchoCidsRef = useRef(new Set<string>())
  const directAwaitingRef = useRef(new Map<string, number>())
  const noteLocalEchoCid = useCallback((cid?: string) => {
    if (!cid) return
    localEchoCidsRef.current.delete(cid)
    localEchoCidsRef.current.add(cid)
    capGrowingSet(localEchoCidsRef.current, LOCAL_ECHO_CIDS_MAX)
  }, [])
  /** Applied queue-entry signatures (cid -> status|text|error): skips reducer when identical state repeats. */
  const lastQueueSyncRef = useRef(new Map<string, string>())
  const hasLocalQueueCid = useCallback((items: readonly { cid?: string; status?: string; text?: string; error?: string }[]) => {
    if (!localEchoCidsRef.current.size) return false
    let needed = false
    for (const item of items) {
      if (!item.cid || !localEchoCidsRef.current.has(item.cid)) continue
      const signature = `${item.status ?? ""}|${item.text ?? ""}|${item.error ?? ""}`
      if (lastQueueSyncRef.current.get(item.cid) === signature) continue
      lastQueueSyncRef.current.delete(item.cid)
      lastQueueSyncRef.current.set(item.cid, signature)
      needed = true
    }
    // Cap signature map to local cid limit so long-lived tabs do not grow with queue history
    while (lastQueueSyncRef.current.size > LOCAL_ECHO_CIDS_MAX) {
      const oldest = lastQueueSyncRef.current.keys().next().value
      if (typeof oldest !== "string") break
      lastQueueSyncRef.current.delete(oldest)
    }
    return needed
  }, [])
  const [sendMode, setSendModeState] = useState<SendMode>(() => parseSendMode(safeStore.get(SEND_MODE_KEY)))
  const sendModeRef = useRef<SendMode>(sendMode)
  const setSendMode = useCallback((mode: SendMode) => {
    const next = parseSendMode(mode)
    sendModeRef.current = next
    setSendModeState(next)
    safeStore.set(SEND_MODE_KEY, next)
  }, [])
  const {
    pendingImages, pendingImagesRef, imageTicket, addPendingImages, removePendingImage, clearPendingImages, dropSentPendingImages,
  } = useRelayPendingImages()
  const {
    pendingFiles,
    pendingFilesRef,
    filesTicket,
    addPendingFiles,
    removePendingFile,
    clearPendingFiles,
    dropSentPendingFiles,
  } = useRelayPendingFiles()
  /** Frame sent and awaiting ack (S2). Comes from createSendLock sync state, not React render alone. */
  const [sendingSend, setSendingSend] = useState(false)
  /** Latest send failure (without draft): S6 lives for one frame; bubble retry does not depend on it. */
  const [lastFailure, setLastFailure] = useState<{ retryable: boolean; text: string; at: number } | null>(null)
  const [failurePulse, setFailurePulse] = useState(false)
  const { transcript, dispatch } = useRelayTranscriptBatch()
  const [terminalItems, setTerminalItems] = useState<TerminalItem[]>([])
  const [activeToolCalls, setActiveToolCalls] = useState<Array<{ id: string; name: string; command?: string }>>([])
  const [terminalMetaRevision, setTerminalMetaRevision] = useState(0)
  const terminalPendingRef = useRef<TerminalEvent[]>([])
  const terminalTimerRef = useRef<number | null>(null)
  const terminalIdsRef = useRef(new Set<string>())
  const terminalOffsetRef = useRef<number | null>(null)
  const terminalEndMetaRef = useRef(new Map<string, ToolEndMeta>())
  const terminalHistoryIdsRef = useRef(new Set<string>())
  const terminalHistoryPendingRef = useRef(false)
  const flushTerminalUpdates = useCallback(() => {
    if (terminalTimerRef.current !== null) { window.clearTimeout(terminalTimerRef.current); terminalTimerRef.current = null }
    const pending = terminalPendingRef.current
    if (!pending.length) return
    terminalPendingRef.current = []
    const now = Date.now()
    const offset = terminalOffsetRef.current ?? 0
    setTerminalItems((cur) => reduceTerminalEvents(cur, offset ? pending.map((e) => shiftTerminalEvent(e, offset)) : pending, now))
  }, [])
  const applyTerminalEventNow = useCallback((event: TerminalEvent) => {
    flushTerminalUpdates()
    const now = Date.now()
    let offset = terminalOffsetRef.current
    if (offset === null) {
      const next = terminalClockOffset(event, now)
      if (next !== null) { offset = next; terminalOffsetRef.current = next }
    }
    const aligned = shiftTerminalEvent(event, offset ?? 0)
    const id = typeof event.toolCallId === "string" ? event.toolCallId : ""
    setTerminalItems((current) => {
      let next = reduceTerminalEvent(current, aligned, now)
      const meta = id ? terminalEndMetaRef.current.get(id) : undefined
      if (meta) next = applyToolEndMeta(next, [meta], now)
      return next
    })
    if (!id) return
    if (event.type === "tool_execution_end") terminalIdsRef.current.delete(id)
    else if (isTerminalToolName(event.toolName)) terminalIdsRef.current.add(id)
  }, [flushTerminalUpdates])
  const scheduleTerminalUpdate = useCallback((event: TerminalEvent) => {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : ""
    if (id && isTerminalToolName(event.toolName)) terminalIdsRef.current.add(id)
    terminalPendingRef.current.push(event)
    if (terminalPendingRef.current.length >= 64) { flushTerminalUpdates(); return }
    if (terminalTimerRef.current !== null) return
    terminalTimerRef.current = window.setTimeout(() => { terminalTimerRef.current = null; flushTerminalUpdates() }, TERMINAL_UPDATE_FLUSH_MS)
  }, [flushTerminalUpdates])
  const consumeToolEndMeta = useCallback((frame: TerminalEvent) => {
    const parsed = parseToolEndMetaFrame(frame)
    if (!parsed?.length) return
    const now = Date.now()
    let offset = terminalOffsetRef.current
    if (offset === null) {
      const next = terminalClockOffset(frame, now)
      if (next !== null) { offset = next; terminalOffsetRef.current = next }
    }
    const metas = parsed.map((meta) => shiftToolEndMeta(meta, offset ?? 0))
    for (const meta of metas) terminalEndMetaRef.current.set(meta.toolCallId, meta)
    while (terminalEndMetaRef.current.size > TOOL_END_META_MAX) {
      const oldest = terminalEndMetaRef.current.keys().next().value
      if (typeof oldest !== "string") break
      terminalEndMetaRef.current.delete(oldest)
    }
    const applicable = metas.filter((m) => m.exitCode !== undefined || m.termStatus != null || m.isError !== undefined)
    if (applicable.length) setTerminalItems((cur) => applyToolEndMeta(cur, applicable, now))
    terminalHistoryPendingRef.current = true
    setTerminalMetaRevision((n) => n + 1)
  }, [])
  const settleTerminalsNow = useCallback(() => {
    flushTerminalUpdates()
    setTerminalItems((cur) => settleTerminalItems(cur, Date.now()))
    setActiveToolCalls([])
  }, [flushTerminalUpdates])
  const resetTerminals = useCallback(() => {
    if (terminalTimerRef.current !== null) { window.clearTimeout(terminalTimerRef.current); terminalTimerRef.current = null }
    terminalPendingRef.current = []
    terminalIdsRef.current.clear()
    terminalOffsetRef.current = null
    terminalEndMetaRef.current.clear()
    terminalHistoryIdsRef.current.clear()
    terminalHistoryPendingRef.current = false
    setTerminalItems([])
    setActiveToolCalls([])
  }, [])
  useEffect(() => () => { if (terminalTimerRef.current !== null) window.clearTimeout(terminalTimerRef.current); terminalPendingRef.current = [] }, [])

  const serverRef = useRef<ServerInfo>(V3_SERVER)
  const tokenRef = useRef(token)
  /** Mirror of the admin token for socket-side closures (identity transport). */
  const adminTokenRef = useRef(adminToken)
  useEffect(() => {
    adminTokenRef.current = adminToken
  }, [adminToken])
  const roomRef = useRef(roomId)
  /** Last viewed room: auto-reopened when device returns online after attach expiry/disconnect cleared active room */
  const lastRoomRef = useRef("")
  const backoffRef = useRef(1000)
  /** Timestamp of latest frame received from relay: sole input for liveness checks */
  const receivedRef = useRef(0)
  const stopRef = useRef(false)
  const genRef = useRef(0)
  const preferredEndpointRef = useRef<{ primaryUrl: string; url: string } | null>(null)
  const relayInstanceIdRef = useRef<{ primaryUrl: string; id: string } | null>(null)
  const profileStore = useMemo(() => adaptStorage(safeStore), [])
  const roomsRef = useRef<RoomInfo[]>([])
  const commandTarget = useCallback((id: string) => roomTarget(roomsRef.current.find(item => item.id === id), ""), [])
  const [channel] = useState(() => new CommandChannel({ getAdminToken: () => adminTokenRef.current }))

  /* ---------------- content decryption & E2EE shell crypto (Phase 3 + E2EE PTY) ---------------- */
  const {
    roomCryptoRef,
    cryptoDrainRef,
    decryptFailures,
    roomCryptoStatuses,
    decryptedPreviews: _decryptedPreviews,
    roomCryptoEntryOf,
    noteRoomCryptoStatus,
    noteDecryptFailures,
    wakeRoomKeyWaiters,
    noteRoomKeyInfo,
    noteRoomsCrypto,
    enqueueRoomCryptoTask,
    awaitRoomKey,
    decryptAndStoreArchive,
    deferEncSnapshot,
    deferEncRoomEvent,
    previewRooms,
    previewInbox,
    previewSessionsByDevice,
    resetLoginCrypto,
  } = useRelayCrypto({
    currentRoom: roomId,
    roomKeyCacheRef,
    identityCoreRef,
    ensureIdentityReady,
    syncIdentityState,
    wsRef,
    authedRef,
    archivesRef,
    onArchiveStored: bumpArchiveTick,
    rooms,
    sessionsByDevice,
    inbox,
    viewerIdentity,
  })
  void _decryptedPreviews

  const resolveShellKey = useCallback((id: string) => awaitRoomKey(id, false), [awaitRoomKey])
  const { encryptShellInput, decryptShellText } = useRelayShellCrypto(resolveShellKey)
  // Identity transport: the settings facade (relay/viewerIdentity.ts) reaches
  // the relay through these closures. Management frames that carry no
  // adminSig get the current adminToken attached here; the token field is
  // excluded from the adminSig canonical form, so attaching it after signing
  // cannot invalidate a signature.
  useEffect(() => {
    setViewerIdentityTransport({
      sendAdminCommand: (frame, registrationToken) => {
        if (registrationToken && hasTeamCredential(registrationToken)) return Promise.reject(new RelayError("admin_required", teamCredentialHint()))
        if (loginId !== loginSession.id || !authedRef.current) return Promise.reject(new RelayError("offline", t("Connection closed")))
        const signed = frameWithAdminToken(frame, registrationToken || adminTokenRef.current)
        return channel.raw(signed, t("No response received; result unknown. Please check again later"))
      },
      requestViewerList: (frame) =>
        new Promise((resolve, reject) => {
          // A3-F2: enabling the viewer identity reconnects the socket for
          // key auth, so a roster read issued in that window used to fail
          // instantly with "not connected" -- and the settings section kept
          // showing that error for the whole session. While a (re)connect
          // is in flight, wait for auth inside the same 10s budget instead
          // of failing at once; the not-connected error is only reported
          // when the budget runs out still unauthed, so it stays accurate.
          const startedAt = Date.now()
          const attempt = () => {
            if (loginId !== loginSession.id) { reject(new Error(t("Connection closed"))); return }
            if (keyAuthBlockedFpRef.current) {
              reject(new Error(t("Key login was rejected by the relay service. Unable to read the viewer roster")))
              return
            }
            const ws = wsRef.current
            if (!ws || ws.readyState !== WebSocket.OPEN || !authedRef.current) {
              if (Date.now() - startedAt >= 10000) {
                reject(
                  new Error(
                    typeof navigator !== "undefined" && navigator.onLine === false
                      ? t("Browser is offline. Unable to read the viewer roster")
                      : t("Not connected to the relay service. Unable to read the viewer roster"),
                  ),
                )
                return
              }
              window.setTimeout(attempt, 250)
              return
            }
            const id = `vl_${newCid()}`
            const timer = window.setTimeout(() => {
              viewerListWaitersRef.current.delete(id)
              reject(new Error(t("Timed out reading viewer roster. Please try again")))
            }, Math.max(1000, 10000 - (Date.now() - startedAt)))
            viewerListWaitersRef.current.set(id, { resolve, reject, timer })
            try {
              // Same dual track as sendAdminCommand: a list_viewers frame the
              // identity could not sign (not registered yet, or not an admin
              // viewer) must still carry the saved admin token. Without it
              // the relay refuses the frame with an ack frame, which the
              // roster waiter never sees, so the read hangs until the
              // timeout above fires.
              ws.send(JSON.stringify({ ...frameWithAdminToken(frame, adminTokenRef.current), id }))
            } catch {
              window.clearTimeout(timer)
              viewerListWaitersRef.current.delete(id)
              reject(new Error(t("Connection lost; unable to read viewer roster")))
            }
          }
          attempt()
        }),
    })
    return () => setViewerIdentityTransport(null)
  }, [channel, loginId, loginSession, keyAuthBlockedFpRef])
  /** Sync cursor for active room mirror: drives incremental reconnect, duplicate drop, and gap backfill */
  const syncRef = useRef<SyncState>(emptySync())
  const resyncAtRef = useRef(0)
  const resyncTimerRef = useRef<number | null>(null)

  /** Room IDs already seen (distinguishes genuinely new rooms when multiple rooms share a cwd) */
  const knownRoomIds = useRef<Set<string>>(new Set())
  const busyRef = useRef(false)
  /** Local turn completion emitter: fires only on real busy true->false; abort/disconnect do not count. */
  const turnSeqRef = useRef(0)
  const turnActiveRef = useRef(false)
  const turnReplyRef = useRef(false)
  const turnEmittedRef = useRef(false)
  const turnErrorRef = useRef(false)
  /** User pressed stop: suppress completion/error signals until next agent_start (new run). */
  const stopFlightRef = useRef<symbol | null>(null)
  const stopRequestedRef = useRef(false)
  const transcriptRef = useRef(transcript)
  /**
   * Ignore repeated starts from an old socket or double subscribe. Also check recent finalized messages.
   */
  const lastMessageStartsRef = useRef<Array<{ stamp: number; model: string; at: number }>>([])
  const messageStartSeen = useCallback((message: AgentMessage): boolean => {
    const stamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : null
    if (stamp === null) return false
    const model = typeof message.model === "string" ? message.model : ""
    const now = Date.now()
    const recent = lastMessageStartsRef.current
    const duplicate = recent.some((entry) => entry.stamp === stamp && entry.model === model && now - entry.at < MESSAGE_START_DEDUPE_MS)
    // Same message already finalized (relay resent start frame after snapshot): do not open a new bubble
    if (!duplicate) {
      const items = transcriptRef.current.items
      for (let k = items.length - 1; k >= 0 && k >= items.length - 50; k -= 1) {
        const item = items[k]
        if (item.kind === "assistant" && item.timestamp === stamp && !(item.live && message.stopReason === "pending")) return true
      }
      recent.push({ stamp, model, at: now })
      if (recent.length > 50) recent.splice(0, recent.length - 50)
    }
    return duplicate
  }, [])
  /** New turn started: re-arm completion signal and reset error flag. */
  const startTurn = useCallback(() => {
    turnActiveRef.current = true
    turnReplyRef.current = false
    turnEmittedRef.current = false
    turnErrorRef.current = false
  }, [])
  /** Abort/room switch/disconnect: turn did not finish; prevent subsequent settle from emitting (unlocked by next startTurn). */
  const resetTurn = useCallback(() => {
    stopFlightRef.current = null
    turnActiveRef.current = false
    turnEmittedRef.current = true
    turnErrorRef.current = false
    stopRequestedRef.current = false
  }, [])
  /** Sole exit for busy true->false: fires at most once per turn; turnEmitted blocks duplicate frames. */
  const finishTurn = useCallback((failed = false) => {
    stopFlightRef.current = null
    if (turnEmittedRef.current || !roomRef.current) return
    if (!turnActiveRef.current && !busyRef.current) return
    if (!stopRequestedRef.current && !failed && !turnReplyRef.current && !turnErrorRef.current) return
    turnActiveRef.current = false
    turnEmittedRef.current = true
    // After stop, pi may start a turn that immediately ends with "request aborted" (stopReason=error): stop aftermath, not an error
    if (stopRequestedRef.current) return
    const error = failed || turnErrorRef.current || lastAssistantFailed(transcriptRef.current.items)
    turnSeqRef.current += 1
    setTurnEnd({ seq: turnSeqRef.current, at: Date.now(), roomId: roomRef.current, error })
  }, [])
  const devicesRef = useRef<Device[]>([])
  /** Expected target session file for in-flight session op, verified after rebind */
  const expectedSessionFile = useRef<string | null>(null)
  /** Target room id returned by in-flight session op (new / switch / fork / clone) for deterministic switch */
  const expectedRoomId = useRef<string | null>(null)
  /** new / switch / fork / clone sent; waiting for new room to appear */
  const pendingSwitchRef = useRef(false)
  const switchTicketRef = useRef(0)
  /** Fork draft restore: command ack may arrive before or after new room subscribe; stash if late and apply after subscribe clears draft. */
  const pendingBackfillRef = useRef<PendingBackfill | null>(null)
  const switchDeviceRef = useRef<string | null>(null)
  const onlineRef = useRef(false)
  const pendingWatchRef = useRef<Record<string, PendingStart & { seen: Set<string> }>>({})
  const armingRef = useRef<Record<string, PendingStart & { seen: Set<string> }>>({})
  const resolvedArmingAt = useRef(new Set<number>())
  const onOffline = useCallback(() => {
    setOnline(false)
    setBusy(false)
    setActivity("")
    clearRetryFallback(false)
    setRoomDown(true)
    // Device confirmed offline: no dialog can still be waiting; completion signal no longer belongs to an interactive session
    setUiPrompt(null)
    setDialogs([])
    setExtStatus(null)
    resetTurn()
    setTurnEnd(null)
  }, [clearRetryFallback, resetTurn])
  const onSwitching = useCallback(() => {
    setNotice({ text: t("Switching session…"), tone: "warn", codes: ["connectivity", "progress"] })
  }, [setNotice])
  const { resetRoomSwitch, scheduleOffline, cancelOffline, takePendingRooms } = useRelayRoomTransition({
    roomRef, roomsRef, devicesRef, onOffline, onSwitching, onlineRef, expectedSessionFile, expectedRoomId,
    pendingSwitchRef, switchTicketRef, pendingBackfillRef, switchDeviceRef, pendingWatchRef, armingRef, resolvedArmingAt,
  })

  const shellListenersRef = useRef(new Set<(ev: ShellStreamEvent) => void>())
  const subscribeShellEvents = useCallback((fn: (ev: ShellStreamEvent) => void) => {
    shellListenersRef.current.add(fn)
    return () => {
      shellListenersRef.current.delete(fn)
    }
  }, [])
  const pinnedCommandRoomRef = useRef<string | null>(null)
  const commandSendRef = useRef<(command: string, args?: Record<string, unknown>, targetRoomId?: string) => Promise<unknown>>(async () => {
    throw new Error(t("Not connected yet"))
  })
  /** Sync in-flight lock: rejects a second Enter in the same tick before setState commits. */
  const sendLock = useRef(createSendLock())
  const sendAckTimer = useRef<number | null>(null)
  const clearSendAckTimer = useCallback(() => {
    if (sendAckTimer.current !== null) {
      window.clearTimeout(sendAckTimer.current)
      sendAckTimer.current = null
    }
  }, [])
  /** Reset send state on room/device switch or logout; late acks fail token check and leave new state untouched. */
  const resetSendState = useCallback(() => {
    clearSendAckTimer()
    sendLock.current.reset()
    setSendingSend(false)
    setLastFailure(null)
    setFailurePulse(false)
  }, [clearSendAckTimer])
  useEffect(() => () => clearSendAckTimer(), [clearSendAckTimer])
  // S6 lives for one frame: immediately reverts to stable state on next frame (failed text remains on bubble).
  useEffect(() => {
    if (!failurePulse) return
    const frame = window.requestAnimationFrame(() => setFailurePulse(false))
    return () => window.cancelAnimationFrame(frame)
  }, [failurePulse])

  const selectedDeviceRef = useRef<string | null>(null)
  const queriesRef = useRef(new Map<string, RelayQueryWaiter>())
  const connectRef = useRef<() => void>(() => {})

  const {
    settleQuery,
    rejectQueries,
    sendQuery,
    reconnect, bindDisconnect, clearConnectionHandlers, suspendConnection,
    reconnectNow,
    checkSwitchedRoom,
    lookupPairLink,
    enableViewerIdentity,
    disableViewerIdentity,
    retryViewerIdentityAuth,
    notify,
  } = useRelayConnectionOps({
    wsRef,
    authedRef,
    tokenRef,
    stopRef,
    backoffRef, genRef, setTrying, setStatus, setRetryAt, setRetryCount,
    roomRef,
    roomsRef,
    devicesRef,
    expectedSessionFileRef: expectedSessionFile,
    switchTicketRef,
    queriesRef,
    identityCoreRef,
    keyAuthBlockedFpRef,
    pairLookupStashRef,
    channel,
    connectRef,
    ensureIdentityReady,
    syncIdentityState,
    setAuthed,
    setNotice,
  })

  const {
    dialogSyncRef,
    gateSyncRef,
    askSyncRef,
    switchSyncView,
    adoptedSwitches,
    noteSwitchReport,
  } = useRelaySwitchSync(roomId, roomRef, rooms)

  const {
    applySchedulesSnapshot,
    sendDialogAnswerTo,
    sendDialogAnswer,
    dismissInbox,
    createSchedule,
    cancelSchedule,
    fetchScheduleText,
    dismissDialogReceipt,
  } = useRelayDialogsAndSchedules({
    targetOf: commandTarget,
    serverRef,
    roomRef,
    wsRef,
    dialogsRef,
    schedulesRef,
    setSchedulesByRoom,
    setDialogReceipts,
    awaitRoomKey,
    sendQuery,
    pushNotice,
  })

  const subscribeRef = useRef<(id: string, force?: boolean) => void>(() => {})
  const completeRoomSwitch = useCallback(
    (switched: RoomInfo) => {
      knownRoomIds.current.add(switched.id)
      capGrowingSet(knownRoomIds.current, KNOWN_ROOM_IDS_MAX)
      expectedRoomId.current = null
      pendingSwitchRef.current = false
      subscribeRef.current(switched.id)
      // Expected file after request passes validation
      if (expectedSessionFile.current) {
        void checkSwitchedRoom(switched.id, expectedSessionFile.current)
      }
      setNotice({ text: tpl`Switched to “${roomTitle(switched)}”`, tone: "warn", context: `room:${switched.id}` })
    },
    [checkSwitchedRoom, setNotice],
  )
  const deviceModeRef = useRef(false)
  const legacyRef = useRef(false)
  /** Seq gap detected while disconnected: trigger backfill subscribe once socket recovers */
  const pendingResyncRef = useRef<{ since: boolean; room: string } | null>(null)
  /** Rooms actually subscribed on this socket. Relay subscriptions are per-socket: resubscribe on reconnect,
   *  and if room is offline at auth_result (relay restart, device lags viewer), catch up when room_list brings it online */
  const [traffic] = useState(createRoomTraffic)
  const socketRoomRef = useRef<string | null>(null)
  /** Throttle get_state pulls: calling on every subscribed/resync would saturate the command channel */
  const lastStatePullRef = useRef<{ room: string; at: number }>({ room: "", at: 0 })
  const loadSessionsRef = useRef<(deviceId: string) => void>(() => {})
  /** Throttle session index refresh after reconnect: at most once per 10s per device */
  const lastSessionsAtRef = useRef(0)
  const clearPendingRef = useRef<(deviceId: string, keepResolved?: boolean) => void>(() => {})
  const lazySessionRef = useRef<LazySelection | null>(safeStore.session.get("pi_room") ? null : readStoredLazySelection())
  const thinkingLevelRef = useRef("")
  const lazyPendingModelRef = useRef<LazyPendingModel | null>(null)
  const lazyCatalogRef = useRef<{ deviceId: string; items: LazyCatalogItem[] } | null>(null)
  const runDeviceCommandRef = useRef<(deviceId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>>(
    () => Promise.reject(new RelayError("offline", t("Connection lost. Try again later"))),
  )
  const lazySendRef = useRef<LazySend | null>(null)
  const lazyTokenSeq = useRef(0)
  /** Launch accepted by beginHarness; cancel/failure clears only its own entry without touching other device commands */
  const lazyAcceptedRef = useRef(0)
  /** Allow flushing each send at most once (room_list/subscribed/snapshot emit repeatedly) */
  const lazySubmitRef = useRef(0)
  const lazySendTimerRef = useRef<number | null>(null)
  const lazyReadyTimerRef = useRef<number | null>(null)
  /** Abandoned session starts after user navigates away: never auto-open even if room comes up. Key: deviceId:sessionId */
  const suppressStartedRoomsRef = useRef(new Set<string>())
  /** Delayed session-list refresh timers (800ms after delete/rename): tracked for unmount cleanup */
  const sessionRefreshTimersRef = useRef<Set<number>>(new Set())
  // Collapse a burst of host updates into one query. A continuous stream
  // must not postpone the first refresh indefinitely.
  const refreshSessionsSoon = useCallback((deviceId: string) => {
    if (selectedDeviceRef.current !== deviceId || sessionRefreshTimersRef.current.size) return
    const timer = window.setTimeout(() => {
      sessionRefreshTimersRef.current.delete(timer)
      const selected = selectedDeviceRef.current
      if (selected && authedRef.current) loadSessionsRef.current(selected)
    }, 160)
    sessionRefreshTimersRef.current.add(timer)
  }, [])
  /** Record an abandoned start key; append-only map capped by insertion order (most keys are consumed when room appears). */
  const suppressStartedRoom = useCallback((key: string) => {
    suppressStartedRoomsRef.current.delete(key)
    suppressStartedRoomsRef.current.add(key)
    capGrowingSet(suppressStartedRoomsRef.current, SUPPRESSED_STARTED_ROOMS_MAX)
  }, [])
  const failLazySendRef = useRef<(error: string, restore?: boolean) => void>(() => {})
  const cancelLazySendRef = useRef<(restore?: boolean) => void>(() => {})
  const queueLazySendRef = useRef<(selection: LazySelection, text: string, options?: { fromDraft?: boolean; retryKey?: string; retryImages?: SendImage[] }) => boolean>(() => false)
  const lazyRoomReadyRef = useRef<(roomId: string, deviceId: string) => void>(() => {})
  const openLazyRoomRef = useRef<(roomId: string) => boolean>(() => false)
  const sessionTickets = useRef(createDeviceRequestTickets())
  /** In-flight get_sessions counter: sessionsLoading is global, cleared only when all settle */
  const sessionsInFlight = useRef(0)
  // Sync refs inside effect: mutating refs during render is impure under React concurrent rendering
  useEffect(() => {
    tokenRef.current = token
    // Unloaded selection is a UI sentinel only: roomRef must stay empty so nothing subscribes or sends commands to it
    roomRef.current = lazySessionRef.current ? "" : roomId
    roomsRef.current = rooms
    devicesRef.current = devices
    selectedDeviceRef.current = selectedDeviceId
    deviceModeRef.current = deviceMode
    busyRef.current = busy
    onlineRef.current = online
    transcriptRef.current = transcript
    thinkingLevelRef.current = thinkingLevel
  }, [token, roomId, rooms, devices, selectedDeviceId, deviceMode, busy, online, lazySession, transcript, thinkingLevel])

  const {
    outboxState,
    pendingOutboxCancels,
    clearLoginOutbox, loadingQueue, hasReceipt,
    outboxRef,
    outboxOwnerRef,
    browserOnline,
    commitShared,
    commitFlight,
    bubbleCid,
    targetOf, cancelOutboxEntry, outboxRetry, purgeOutbox, flushPurges,
    sendOffline,
  } = useRelayOutbox({
    loginId: token ? loginId : "", authed, relayId, roomRef, setNotice,
    recoveryMessage: t("Page closed while sending last time; result unknown. Check the session before deciding whether to retry"),
    authedRef,
    onlineRef,
    deviceModeRef,
    devicesRef,
    roomsRef,
    selectedDeviceRef,
    transcriptRef,
    dispatch,
  })
  useSessionPreview(wsRef, authed, server, lazySession)
  const deferSessionCheck = useRelaySessionCheck(wsRef, authed, server, relayId, outboxState)
  const noteCleanup = useRelayCleanupNotice(noticeStack, selectedDeviceRef, loadSessionsRef)
  const noteDirectAwaiting = useCallback((roomId: string, cid: string) => {
    if (!cid || directAwaitingRef.current.has(cid)) return
    if (roomId && outboxOf(outboxRef.current, roomId).some((entry) => entry.cid === cid)) return
    directAwaitingRef.current.set(cid, Date.now())
  }, [outboxRef])
  /**
   * Backfill seam (B-6): if subsequent trim evicts already-backfilled pages from the head (transcript trimmed grows),
   * the cursor points past the head into missing items -- invalidate cursor and reset status to `more`:
   * next click re-aligns fingerprints from current head, pulling back the evicted section first without silent holes.
   * In-flight backfill is invalidated via generation bump (built against old head).
   */
  const historyTrimmedSeenRef = useRef(0)
  useEffect(() => {
    const trimmed = backfillInfoOf(transcript).trimmed
    if (trimmed === historyTrimmedSeenRef.current) return
    historyTrimmedSeenRef.current = trimmed
    if (!historyCursorRef.current) return
    historyCursorRef.current = null
    historyGenRef.current += 1
    if (historyRef.current.room) applyHistory({ status: "more", error: "" })
  }, [transcript])

  /**
   * History reconstruction: works regardless of whether transcript snapshot or metadata arrives first.
   * Creates historical terminal entries only when `tool_end_meta` exists; never fabricates state before arrival.
   * Must run after transcriptRef sync; pending flag ensures one rebuild per batch so scrolled-out
   * entries are not resurrected by rerenders.
   */
  useEffect(() => {
    if (!terminalHistoryPendingRef.current) return
    terminalHistoryPendingRef.current = false
    if (!terminalEndMetaRef.current.size) return
    const now = Date.now()
    const history = terminalHistoryItems(transcriptRef.current.items, terminalEndMetaRef.current, now)
    const fresh = history.filter((item) => !terminalHistoryIdsRef.current.has(item.id))
    if (!fresh.length) return
    for (const item of fresh) terminalHistoryIdsRef.current.add(item.id)
    // Cap append-only set (UI low-risk: slow leak). Same limit as terminalEndMetaRef: metadata dropped by TTL / FIFO
    // will never emit history entries again, so dropping oldest ids will not resurrect old entries.
    capGrowingSet(terminalHistoryIdsRef.current, TERMINAL_HISTORY_IDS_MAX)
    setTerminalItems((current) => mergeTerminalHistoryItems(current, fresh, now))
  }, [transcript, terminalMetaRevision])

  const setLazySelection = useCallback((selection: LazySelection | null) => {
    lazySessionRef.current = selection
    setLazySessionState(selection)
    // Persist next to "pi_room" so a reload / shell switch restores this
    // selection (C-D1); clearing the selection clears the stored copy.
    if (selection) safeStore.session.set(LAZY_SESSION_STORAGE_KEY, serializeLazySelection(selection))
    else safeStore.session.remove(LAZY_SESSION_STORAGE_KEY)
  }, [])
  const setLazySend = useCallback((send: LazySend | null) => {
    lazySendRef.current = send
    setLazySendState(send)
  }, [])
  const clearLazyTimers = useCallback(() => {
    if (lazySendTimerRef.current) {
      window.clearTimeout(lazySendTimerRef.current)
      lazySendTimerRef.current = null
    }
    if (lazyReadyTimerRef.current) {
      window.clearTimeout(lazyReadyTimerRef.current)
      lazyReadyTimerRef.current = null
    }
  }, [])

  const {
    replyOrder, modelSourceRef, recordDeviceModels, seedSessionModel, resetModelState,
    rememberModel, applyThinkingEvent, applyModelSelectEvent, applySnapshotModel, applyCommandModelResult,
  } = useRelayModelSync({
    authed, authedRef, devices, devicesRef, roomsRef, roomId, roomRef, selectedDeviceRef,
    lazySession, lazySessionRef, lazyPendingModelRef, lazyCatalogRef, archivesRef, archiveTick,
    sessionsByDevice, sessionsByDeviceRef, thinkingLevelRef, setModel, setModelMeta, setThinkingLevel, runDeviceCommandRef,
  })

  const handleEvent = useCallback(
    (event: { type?: string; [key: string]: unknown }) => {
      if (event.partial === true && (event.type === "live_preview" || event.type === "message_start" || event.type === "tool_execution_start" || event.type === "tool_execution_update")) {
        pushNotice({ level: "warning", title: t("Only part of the live preview fits this connection. Check the full result in Pi."), context: "room:" + roomRef.current, dedupeKey: "partial-preview:" + roomRef.current })
      }
      // Either client pressed stop: newer extensions emit turn_stopped first, then closing event carries stopped:true (older extensions omit both).
      // Treat the same as a local stop: trailing "request aborted" is not an error and settle emits no completion
      if (event.type === "turn_stopped" || event.stopped === true || (event.type === "agent_settled" && event.aborted === true)) {
        setTaskSnapshot(pauseTaskSnapshot)
        stopRequestedRef.current = true
        turnErrorRef.current = false
      }
      switch (event.type) {
        case "live_preview":
          dispatch({ type: "message-preview", message: (event.message || {}) as AgentMessage })
          break
        case "message_start": {
          const started = (event.message || {}) as AgentMessage
          // Only assistant message_start opens a live bubble (transcript ignores non-assistant);
          // dedup only assistant frames so user/custom timestamps never suppress an assistant start in the same ms.
          if (started.role === "assistant" && messageStartSeen(started)) break
          dispatch({ type: "message-start", message: started })
          rememberModel(started)
          if (started.role === "assistant") {
            // agent_start normally arrives first; fallback for legacy path emitting only message_start
            if (!turnActiveRef.current) startTurn()
            setBusy(true)
          }
          break
        }
        case "message_update": {
          const assistantMessageEvent = (event.assistantMessageEvent || {}) as AssistantEvent
          dispatch({ type: "message-update", event: assistantMessageEvent })
          if (assistantMessageEvent.type === "thinking_start" || assistantMessageEvent.type === "thinking_delta") {
            clearRetryFallback(false)
            setActivity(t("Thinking"))
          } else if (
            assistantMessageEvent.type === "thinking_end" ||
            assistantMessageEvent.type === "text_start" ||
            assistantMessageEvent.type === "text_delta" ||
            assistantMessageEvent.type === "toolcall_start" ||
            assistantMessageEvent.type === "toolcall_delta"
          ) {
            clearRetryFallback(false)
            setActivity((prev) => (prev === t("Thinking") || !prev ? t("Outputting") : prev))
          }
          // User stop / reason=aborted is not an error; error field may contain the full assistant message, so read errorMessage
          if (assistantMessageEvent.type === "error" && !stopRequestedRef.current && assistantMessageEvent.reason !== "aborted") {
            turnErrorRef.current = true
            const failure: unknown = assistantMessageEvent.error
            const detail =
              typeof failure === "string" ? failure : isRecord(failure) && typeof failure.errorMessage === "string" ? failure.errorMessage : ""
            setNotice({ text: detail || t("Model stream error"), tone: "bad" })
          }
          break
        }
        case "message_end": {
          const ended = (event.message || {}) as AgentMessage
          dispatch({ type: "message-end", message: ended })
          rememberModel(ended)
          if (ended.role === "assistant") turnReplyRef.current = true
          const terminal = ended.role === "assistant" && !!ended.stopReason && ended.stopReason !== "toolUse" && ended.stopReason !== "pending" && ended.stopReason !== "deferred"
          if (terminal) {
            if (ended.stopReason === "aborted") {
              setTaskSnapshot(pauseTaskSnapshot)
              // User abort does not count as completion: suppress completion badge and block subsequent agent_settled
              turnActiveRef.current = false
              turnEmittedRef.current = true
              turnErrorRef.current = false
            } else {
              finishTurn(ended.stopReason === "error" || !!ended.errorMessage)
            }
            setBusy(false)
            setActiveToolCalls([])
            if (ended.stopReason === "error") scheduleFallbackRetry(ended.errorMessage, stopRequestedRef.current)
            else { clearRetryFallback(false); setActivity("") }
          }
          break
        }
        case "tool_execution_start": {
          applyTerminalEventNow(event as TerminalEvent)
          const callId = String(event.toolCallId || "")
          const callName = String(event.toolName || "")
          const argsRec = isRecord(event.args) ? event.args : null
          setActivity((prev) => (prev === t("Thinking") ? t("Outputting") : prev))
          if (callId || callName) {
            setActiveToolCalls((prev) => upsertActiveToolCall(prev, callId, callName, argsRec))
          }
          dispatch({
            type: "tool",
            id: callId,
            patch: { name: callName, input: argsRec ?? undefined, state: "input-streaming" },
          })
          break
        }
        case "tool_execution_update": {
          const terminalId = typeof event.toolCallId === "string" ? event.toolCallId : ""
          if (isTerminalToolName(event.toolName) || (terminalId && terminalIdsRef.current.has(terminalId))) {
            scheduleTerminalUpdate(event as TerminalEvent)
          }
          dispatch({
            type: "tool",
            id: terminalId,
            patch: { name: String(event.toolName || ""), outputText: resultText(event.partialResult) },
          })
          break
        }
        case "tool_execution_end": {
          applyTerminalEventNow(event as TerminalEvent)
          const endId = String(event.toolCallId || "")
          const endName = String(event.toolName || "")
          setActiveToolCalls((prev) => removeActiveToolCall(prev, endId, endName))
          dispatch({ type: "tool", id: endId, patch: toolExecutionEndPatch(event) })
          break
        }
        case "agent_start":
        case "turn_start":
          // Working done state lasts until next turn starts; kept across turns while any subagent remains active.
          if (event.type === "agent_start") {
            setAgentState((current) => (current.some(agentIsActive) ? current : []))
            stopFlightRef.current = null
            stopRequestedRef.current = false
          }
          startTurn()
          setBusy(true)
          setActivity((prev) => prev || t("Outputting"))
          break
        case "agent_end":
          if (event.willRetry) {
            setBusy(true)
            setActivity(t("Preparing to retry"))
          }
          break
        case "agent_settled":
          finishTurn()
          setBusy(false)
          if (!hasPendingRetryFallback()) { setActivity(""); clearRetryFallback(false) }
          setNotice((prev) => (hasNoticeCode(prev, "progress") ? null : prev))
          dispatch({ type: "settle" })
          settleTerminalsNow()
          break
        case "remote_message":
          // The echo settles the bubble: it is no longer awaiting a
          // delivery outcome, so the E2 sweep stops tracking its cid.
          if (isCid(event.cid)) directAwaitingRef.current.delete(event.cid)
          dispatch({ type: "remote", text: String(event.text || ""), cid: isCid(event.cid) ? event.cid : undefined })
          break
        case "remote_message_delivered":
          if (isCid(event.cid)) {
            directAwaitingRef.current.delete(event.cid)
            dispatch({ type: "delivered", cid: event.cid })
            // B-3: device-confirmed delivery is also the outbox entry's
            // terminal state -- only now may the queued marker clear.
            if (roomRef.current) void commitFlight({ type: "delivered", roomId: roomRef.current, cid: event.cid })
          }
          break
        case "remote_message_canceled":
          if (isCid(event.cid)) {
            directAwaitingRef.current.delete(event.cid)
            dispatch({ type: "queue-drop", cid: event.cid })
            if (roomRef.current) void commitFlight({ type: "canceled", roomId: roomRef.current, cid: event.cid })
          }
          break
        case "remote_message_failed": {
          if (isCid(event.cid)) directAwaitingRef.current.delete(event.cid)
          const failMsg = typeof event.error === "string" && event.error ? localizeServerMessage(event.error) : t("Send failed")
          dispatch({ type: "remote-failed", text: String(event.text || ""), error: failMsg, cid: isCid(event.cid) ? event.cid : undefined })
          // B-3: an outbox entry waiting on this cid gets its terminal
          // failure from the device too (no-op when the cid is not queued).
          if (isCid(event.cid) && roomRef.current) {
            void commitFlight({ type: "delivery-failed", roomId: roomRef.current, cid: event.cid, error: failMsg })
          }
          setNotice({ text: typeof event.error === "string" && event.error ? failMsg : t("Remote message was not delivered to the session"), tone: "bad" })
          break
        }
        case "queue_update":
          setQueue({
            steering: Array.isArray(event.steering) ? (event.steering as AgentMessage[]) : [],
            followUp: Array.isArray(event.followUp) ? (event.followUp as AgentMessage[]) : [],
          })
          break
        case "remote_queue_state": {
          // Full-frame replace: keep previous on invalid frame; items: [] validly clears pending queue.
          const next = parseRemoteQueueState(event)
          if (next) {
            // Pending disappeared (cancelled elsewhere / switched session): drop matching uninjected optimistic bubbles locally too.
            const nextIds = new Set(next.items.map((item) => item.id))
            for (const old of remoteQueueRef.current.items) {
              if (old.status === "pending" && old.cid && !nextIds.has(old.id)) dispatch({ type: "queue-drop", cid: old.cid })
            }
            remoteQueueRef.current = next
            setRemoteQueueState(next)
            // E2: a pending queue entry can also be what parks a
            // direct-send bubble in "awaiting" (queue-sync converges it
            // there when the send result carried no disposition) --
            // track those cids for the confirm sweep as well.
            for (const item of next.items) {
              if (item.cid && item.status === "pending" && localEchoCidsRef.current.has(item.cid)) {
                noteDirectAwaiting(roomRef.current || "", item.cid)
              }
            }
            // Enter reducer only when cid matches a local optimistic bubble (see localEchoCidsRef comment)
            if (hasLocalQueueCid(next.items)) dispatch({ type: "queue-sync", items: next.items })
          }
          break
        }
        case "task_list_state":
          // Accept only contract tasks array; invalid frame keeps previous, empty array clears.
          setTaskSnapshot((current) => taskSnapshotAfterEvent(current, event))
          break
        case "agent_state":
          // Isomorphic to task_list_state: full-frame replace, invalid keeps previous, empty array clears.
          setAgentState((current) => agentStateAfterEvent(current, event))
          break
        case "auto_retry_start":
          markNativeAutoRetry()
          startTurn()
          setBusy(true)
          setAutoRetry(autoRetryStateOf(event))
          setActivity(autoRetryActivityText(autoRetryStateOf(event)))
          break
        case "auto_retry_end":
          if (!event.success) turnErrorRef.current = true
          clearRetryFallback(false)
          setActivity(event.success ? t("Outputting") : "")
          break
        case "summarization_retry_scheduled":
          setNotice({
            text: tpl`Summary will retry in ${Math.max(1, Math.round(Number(event.delayMs || 0) / 1000))}s`,
            tone: "warn",
            codes: ["summarization"],
          })
          break
        case "summarization_retry_attempt_start":
          setNotice({ text: t("Retrying summary"), tone: "warn", codes: ["progress", "summarization"] })
          break
        case "summarization_retry_finished":
          // Clear only this turn's summary notice without swallowing concurrent errors or results
          setNotice((prev) => clearNoticeCode(prev, "summarization"))
          break
        case "compaction_start":
          setActivity(t("Compacting context"))
          setNotice({ text: t("Compacting context"), tone: "warn", codes: ["progress", "compaction"] })
          // C-5: new compaction start invalidates prior event-path metrics so future consumers never read stale values.
          setLastCompaction(null)
          break
        case "compaction_end":
          if (event.aborted) setNotice({ text: t("Context compaction aborted"), tone: "warn" })
          else if (event.errorMessage) setNotice(compactionErrorNotice(event.errorMessage))
          else {
            setNotice((prev) => clearNoticeCode(prev, "compaction"))
            // Quantified retention (R3-3 item 2): record only real result metrics; otherwise keep null
            // (cleared on start) and never reuse prior round values (C-5).
            const numbers = compactionNumbersOf(event)
            if (numbers) setLastCompaction({ ...numbers, at: Date.now() })
          }
          setActivity((prev) => (prev === t("Compacting context") ? "" : prev))
          break
        case "session_info_changed": {
          const name = typeof event.name === "string" && event.name ? event.name : null
          const sourceRoom = roomRef.current
          replyOrder.changed("name")
          setRooms((list) => list.map((room) => (room.id === sourceRoom ? { ...room, label: name, name } : room)))
          break
        }
        case "thinking_level_select":
        case "thinking_level_changed":
          applyThinkingEvent(event.level)
          break
        case "model_select":
          // Only model state change in pi without a native wire event (v2.8 hook forward): applies terminal model switches live
          applyModelSelectEvent(event.model)
          break
        case "session_tree":
          setNotice({ text: t("This device switched session branches; history has been updated"), tone: "warn" })
          break
        case "session_compact_failed":
          // Same failure also emits compaction_end with identical errorMessage which shows the toast; reporting here too would duplicate ("x2") or add "failed" on abort
          break
        case "ui_prompt_start":
        case "ui_prompt_end":
          // Only observable cross-extension UI surface: show persistent waiting bar for local dialog without fabricating content or answers
          setUiPrompt((current) => uiPromptAfterEvent(current, event, Date.now()))
          break
        case "dialog_open":
        case "dialog_close": {
          // O1 observation: dialog content captured by tap (multi-slot). Maintained alongside the signal bar so if tap fails,
          // dialogs stays empty and the signal bar still works (graceful fallback).
          // O2: denied close stores a separate receipt (raw reason), outside dialogs -- waiting must clear on close.
          // B-8: advance reducer and dialogsRef synchronously here rather than waiting for post-render effect --
          // when denied close follows open in the same batch, effect has not run and a stale ref would lose title/kind.
          const prevDialogs = dialogsRef.current
          if (event.type === "dialog_close") {
            const closed = prevDialogs.find((card) => card.dialogId === String(event.dialogId || ""))
            const receipt = dialogReceiptOf(event, closed)
            if (receipt) {
              setDialogReceipts((current) => [...current.filter((item) => item.dialogId !== receipt.dialogId), receipt].slice(-3))
            }
          }
          const nextDialogs = dialogsAfterEvent(prevDialogs, event)
          if (nextDialogs !== prevDialogs) {
            dialogsRef.current = nextDialogs
            setDialogs(nextDialogs)
          }
          break
        }
        case "ext_status":
          // Device switch truth arrives with snapshot: align baseline/local prefs via switchSync first,
          // then apply snapshot state (this case only handles active room events, so room scope is unambiguous).
          noteSwitchReport(roomRef.current, event)
          setExtStatus((current) => extStatusAfterEvent(current, event))
          break
        case "ext_notify": {
          const message = typeof event.message === "string" ? event.message : ""
          if (message) pushNotice({ level: normalizeExtNotifyLevel(event.level), title: message })
          break
        }
        case "extension_error":
          setNotice({ text: typeof event.error === "string" && event.error ? localizeServerMessage(event.error) : t("Extension error"), tone: "bad" })
          break
        case "bash_execution_update":
          dispatch({ type: "bash-delta", delta: String(event.delta || "") })
          break
        case "tool_end_meta":
          // Relay end metadata: full entries on subscribe/backfill, single item after live end.
          consumeToolEndMeta(event as TerminalEvent)
          break
        case "shell_output": {
          const ev: ShellStreamEvent = {
            type: "shell_output",
            roomId: roomRef.current,
            shellId: String(event.shellId || ""),
            data: typeof event.data === "string" ? event.data : "",
            ...(typeof event.seq === "number" ? { seq: event.seq } : {}),
          }
          for (const fn of shellListenersRef.current) fn(ev)
          break
        }
        case "shell_exit": {
          const ev: ShellStreamEvent = {
            type: "shell_exit",
            roomId: roomRef.current,
            shellId: String(event.shellId || ""),
            code: typeof event.code === "number" ? event.code : null,
            signal: typeof event.signal === "string" ? event.signal : null,
          }
          for (const fn of shellListenersRef.current) fn(ev)
          break
        }
        default:
          break
      }
    },
    [
      rememberModel,
      dispatch,
      startTurn,
      finishTurn,
      applyTerminalEventNow,
      scheduleTerminalUpdate,
      settleTerminalsNow,
      consumeToolEndMeta,
      pushNotice,
      hasLocalQueueCid,
      messageStartSeen,
      noteDirectAwaiting,
      commitFlight,
      setNotice, setAutoRetry, hasPendingRetryFallback, markNativeAutoRetry, clearRetryFallback, noteSwitchReport, scheduleFallbackRetry,
      replyOrder, applyModelSelectEvent, applyThinkingEvent,
    ],
  )

  const handleEventRef = useRef(handleEvent)
  useEffect(() => {
    handleEventRef.current = handleEvent
  }, [handleEvent])

  /** Same-room resubscribe backfill: `since` fetches only incremental events after seq (no blanking), otherwise full rebuild */
  const sendResync = useCallback((since: boolean, room: string = roomRef.current) => {
    const id = room
    // Discard stale backfill after room switch so old timer cannot send extra subscribe to new room (UI low-risk: resync timer lacked room tag)
    if (!id || roomRef.current !== id) return
    resyncAtRef.current = Date.now()
    const ws = wsRef.current
    // Socket closed (reconnecting): record backfill request and send after onopen.
    // Do not schedule timer here: would spin offline and duplicate `since` recovery after reconnect
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      pendingResyncRef.current = { since, room: id }
      return
    }
    pendingResyncRef.current = null
    const sync = syncRef.current
    const frame = since && sync.rev && sync.room === id ? { type: "subscribe", room: id, since: { rev: sync.rev, seq: sync.seq } } : { type: "subscribe", room: id }
    traffic.subscribe(ws, frame, () => wsRef.current === ws && roomRef.current === id && authedRef.current)
    socketRoomRef.current = id
  }, [traffic])
  const resync = useCallback((since: boolean) => {
    const room = roomRef.current
    if (!room) return
    const wait = resyncAtRef.current + RESYNC_GAP_MS - Date.now()
    if (wait <= 0) {
      sendResync(since, room)
      return
    }
    // Previous backfill still in flight: its reply covers this gap; recheck when window ends to avoid missing a final idle event
    if (resyncTimerRef.current) return
    resyncTimerRef.current = window.setTimeout(() => {
      resyncTimerRef.current = null
      // Room switched during wait window: drop stale backfill (sendResync guards this too)
      if (roomRef.current !== room) return
      sendResync(since, room)
    }, wait)
  }, [sendResync])

  const clearRoom = useCallback(function clearRoom() {
    noteFileCapped("", false)
    if (roomRef.current) retractNoticeStack(`room:${roomRef.current}`)
    // Draft persistence (P3-3): flush draft to its owner slot before clearing room ownership.
    persistDraftNow()
    setDraftOwner("")
    draftHydratedRef.current = false
    resetRoomSwitch()
    traffic.reset()
    roomRef.current = ""
    syncRef.current = emptySync()
    // Discard old room's gap backfill / throttle timers so they cannot subscribe the next room
    if (resyncTimerRef.current !== null) {
      window.clearTimeout(resyncTimerRef.current)
      resyncTimerRef.current = null
    }
    pendingResyncRef.current = null
    resyncAtRef.current = 0
    // Backfill window cache follows room lifecycle (UI relay M-5): invalid after switch/clear.
    historyCacheRef.current = null
    // Clear unloaded-selection sentinel: public roomId points to it, though relay has no such room
    lazySessionRef.current = null
    setLazySessionState(null)
    setRoomId("")
    safeStore.session.remove("pi_room")
    safeStore.session.remove("pi_room_login")
    safeStore.session.remove(LAZY_SESSION_STORAGE_KEY)
    onlineRef.current = false
    setOnline(false)
    setRoomDown(false)
    setBusy(false)
    busyRef.current = false
    setActivity("")
    clearRetryFallback(true)
    setSnapshotPending(false)
    resetModelState(false)
    // Drop task list with room; next room rebuilds strictly from its own events
    setTaskSnapshot(EMPTY_TASK_SNAPSHOT)
    // Terminal and subagent entries also belong to the old room: clear with room.
    resetTerminals()
    setAgentState([])
    // Remote queue belongs to old room: rebuilt by next room's remote_queue_state.
    remoteQueueRef.current = emptyRemoteQueue()
    setRemoteQueueState(remoteQueueRef.current)
    // Local dialog wait and prior turn completion signal belong to old room: clear with room
    setUiPrompt(null)
    setDialogs([])
    setExtStatus(null)
    resetTurn()
    setTurnEnd(null)
    // B-2: denial receipts belong to old room (logout also calls clearRoom)
    setDialogReceipts([])
    // Duplicate message_start dedup cache belongs to old room: new room's first message_start must pass.
    lastMessageStartsRef.current = []
    lastQueueSyncRef.current.clear()
    resetSendState()
  }, [traffic, clearRetryFallback, draftHydratedRef, setDraftOwner, persistDraftNow, resetModelState, resetSendState, resetTerminals, resetTurn, retractNoticeStack, resetRoomSwitch, noteFileCapped])

  const connect = useCallback(() => {
    // Key auth was rejected for the identity's current key: do not dial at
    // all (no retry loop, no silent downgrade to token auth). The failure is
    // already surfaced in authError / viewerIdentity.lastError; the user
    // resolves it from settings (retry, re-register, or forget identity).
    const blockedCore = identityCoreRef.current
    if (blockedCore && keyAuthBlockedFpRef.current && blockedCore.snapshot().keyFp === keyAuthBlockedFpRef.current) {
      setTrying(false)
      setRetryAt(null)
      setStatus(t("Not connected"))
      return
    }
    clearConnectionHandlers()
    // Generation guard: StrictMode double mount and manual reconnect can delay old socket's onclose.
    // Without guard, old onclose schedules another reconnect, leaving two sockets subscribed to
    // the same room -> duplicate room_events -> doubled streaming text.
    traffic.reset()
    navSync.disconnect()
    const gen = ++genRef.current
    if (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) {
      try { wsRef.current.close(); } catch {}
    }
    setStatus(t("Connecting"))
    setRetryAt(null)
    setTrying(true)
    // New connection does not inherit prior task list; rebuilt by task_list_state after auth/resubscribe.
    setTaskSnapshot(EMPTY_TASK_SNAPSHOT)
    setUiPrompt(null)
    setDialogs([])
    setDialogReceipts([])
    setExtStatus(null)
    if (!targetUrl) {
      setStatus(t("Not connected"))
      setTrying(false)
      return
    }
    let checkingEntry = false
    const connectingToken = tokenRef.current
    let check = localViewerCheck(targetUrl, safeStore)
    let verifying = false
    let ws: WebSocket
    const activeWsUrl = (preferredEndpointRef.current && preferredEndpointRef.current.primaryUrl === targetUrl)
      ? preferredEndpointRef.current.url
      : targetUrl
    try {
      ws = new WebSocket(check?.url || activeWsUrl)
    } catch {
      // A browser can refuse a mixed-content URL before creating a socket.
      // Keep saved credentials intact and let the user correct the address.
      setStatus(t("Not connected"))
      setTrying(false)
      tokenRef.current = ""
      setToken("")
      setAuthError(t("The browser blocked this connection. Check the address and whether the server requires HTTPS."))
      return
    }
    wsRef.current = ws
    if (safeStore && targetUrl && !check) {
      const currentSocket = ws
      scheduleEndpointProbe({
        primaryUrl: targetUrl,
        activeWsUrl,
        storage: profileStore,
        isActive: () => genRef.current === gen && !stopRef.current,
        onBetterUrl: (url) => {
          preferredEndpointRef.current = { primaryUrl: targetUrl, url }
          if (!authedRef.current && wsRef.current === currentSocket && currentSocket.readyState === WebSocket.CONNECTING) {
            try { currentSocket.close() } catch {}
          }
        },
      })
    }
    if (check) { authedRef.current = false; channel.attach(null) }
    else channel.attach(ws, commandTarget)
    const authenticate = (requireKey = false) => {
      // Reset backoff only after **auth success** (auth_result.ok): open socket does not prove link health;
      // resetting on immediate close / auth failure degrades into unbounded ~1s retry loops (UI relay M-1).
      if (genRef.current !== gen || wsRef.current !== ws || stopRef.current) return
      receivedRef.current = 0
      setStatus(t("Authenticating"))
      // Viewer identity (crypto Phase 2): a registered identity authenticates
      // by challenge-response instead of the shared token. The choice is made
      // once per attempt, here; a key attempt that fails never re-enters this
      // socket as a token attempt (see the auth_result failure branch).
      void (async () => {
        const core = await ensureIdentityReady()
        if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return
        // Explicit sign-in after logout must validate the newly entered token.
        // If a local greeting has not already verified it, use a single
        // token-only connection first. Never downgrade after key rejection.
        checkingEntry = loginSession.needsEntryCheck && !!core?.snapshot().registered
        const attempt = checkingEntry ? null : core?.beginKeyAuth() ?? null
        const clientMeta = detectLocalControllerMeta() as unknown as Record<string, string | undefined>
        if (attempt) {
          authModeRef.current = "key"
          try {
            const f = viewerAuthFrame(attempt); ws.send(JSON.stringify({ ...f, client: { ...f.client, ...clientMeta } }))
          } catch {
            /* the close path handles a dead socket */
          }
          return
        }
        if (requireKey) { ws.close(); return }
        authModeRef.current = "token"
        // v4 handshake: legacy relays ignore proto/caps/client and authenticate by token as usual
        try {
          ws.send(JSON.stringify(authFrame(connectingToken, clientMeta)))
        } catch {
          /* the close path handles a dead socket */
        }
      })()
      // Defer queued backfill requests: auth is pending and auth_result will resubscribe with `since`;
      // sending here too would double-subscribe the same room (two snapshots). Leave to auth_result if needed.
    }
    ws.onopen = () => {
      if (!check) authenticate()
    }
    // Hosts rejoin independently after a relay restart. The first roster
    // can contain an unrelated project even on the same computer.
    let waitingForRoom = ""
    function leaveRoster() {
      deviceModeRef.current = false
      setDeviceMode(false)
      devicesRef.current = []
      setDevices([])
      selectedDeviceRef.current = null
      setSelectedDeviceId(null)
    }
    /** Enter device-roster mode only when `devices` array exists; fallback to room list on legacy relays to avoid empty device panel. */
    function applyRoster(list: RoomInfo[], devicesField: unknown) {
      if (legacyRef.current || !Array.isArray(devicesField)) {
        if (deviceModeRef.current || devicesRef.current.length || selectedDeviceRef.current) leaveRoster()
        return
      }
      const prevDevices = devicesRef.current
      const nextDevices = devicesFromRoomList(devicesField, list)
      if (!nextDevices.length && list.length) {
        leaveRoster()
        return
      }
      const prevSelected = selectedDeviceRef.current
      let selected = prevSelected
      if (waitingForRoom && (roomRef.current !== waitingForRoom || lazySessionRef.current)) waitingForRoom = ""
      if (!selected || !nextDevices.some((device) => device.id === selected) ||
          (waitingForRoom && list.some(room => room.id === waitingForRoom && room.online))) {
        const prefer = preferredDeviceId(list, roomRef.current, nextDevices)
        selected = prefer || pickDefaultDevice(nextDevices, list)
        selectedDeviceRef.current = selected
        setSelectedDeviceId(selected)
      }
      devicesRef.current = nextDevices
      if (selected) {
        const prevDev = prevDevices.find((device) => device.id === selected)
        const nextDev = nextDevices.find((device) => device.id === selected)
        if (selected === prevSelected && prevDev && nextDev && !nextDev.roomOnly && (prevDev.roomOnly || (!prevDev.online && nextDev.online))) loadSessionsRef.current(selected)
        else if (selected === prevSelected && nextDev?.online && nextDev.libraryRev !== prevDev?.libraryRev) refreshSessionsSoon(selected)
        if (prevDev?.online && nextDev && !nextDev.online) {
          clearPendingRef.current(selected)
          // Device dropped: queued lazy send can no longer deliver; restore draft and report real reason
          if (lazySendRef.current?.deviceId === selected) failLazySendRef.current(COPY.deviceOffline, true)
        }
      }
      setDevices(nextDevices)
      // Attach disconnect clears active room; reconnect last viewed session once both device and room return.
      // Check on every update, not just offline->online edge: device may come online before room registers.
      if (!roomRef.current && selected) {
        const dev = nextDevices.find((device) => device.id === selected)
        const last = lastRoomRef.current
        const lastRoom = last ? list.find((room) => room.id === last && room.online) : null
        if (dev?.online && lastRoom && (!lastRoom.deviceId || lastRoom.deviceId === selected)) {
          subscribeRef.current(last, true)
        }
      }
      if (!deviceModeRef.current) {
        deviceModeRef.current = true
        setDeviceMode(true)
      }
      const harnessing = Object.keys(armingRef.current).length > 0 || Object.keys(pendingWatchRef.current).length > 0
      const open = roomRef.current ? list.find((room) => room.id === roomRef.current) : undefined
      const wrongDevice = !!open && !!selected && roomDeviceId(open) !== selected
      // Selected device going offline no longer clears room: new UI keeps history readable, composer editable, and sends to outbox (design C04, plan device-offline).
      // Clear only when open room belongs to a different device. Recovery attaches via room_list current.online branch.
      if (roomRef.current && !harnessing && !pendingSwitchRef.current && !expectedRoomId.current && !expectedSessionFile.current && wrongDevice) {
        clearRoom()
      }
    }
    /**
     * E1/E2: settle pending sends from the snapshot's additive
     * finalFrames field. The relay re-sends the terminal outcome of
     * recently finished deliveries with every snapshot, so a viewer
     * that was not subscribed when the delivered / failed frame first
     * went out (it had switched rooms, or reconnected) still converges
     * its outbox entries and direct-send bubbles here instead of
     * waiting for the confirm sweep. A snapshot without the field (old
     * relay) settles nothing, exactly as before.
     */
    const applyFinalFrames = (msg: Record<string, unknown>) => {
      const finals = finalFramesOf(msg.finalFrames)
      if (!finals.length) return
      const room = typeof msg.room === "string" && msg.room ? msg.room : roomRef.current
      if (room) void commitFlight({ type: "receipts", roomId: room, frames: finals })
      for (const fin of finals) {
        directAwaitingRef.current.delete(fin.cid)
        if (fin.disposition === "canceled") {
          dispatch({ type: "queue-drop", cid: fin.cid })
        } else if (fin.disposition === "delivered") {
          dispatch({ type: "delivered", cid: fin.cid })
        } else {
          dispatch({ type: "send-failed", cid: fin.cid, error: FINAL_FRAME_FAILED_COPY, drop: false })
        }
      }
    }

    // Ordinary and decrypted snapshots share cursor and receipt handling.
    const processSnapshotFrame = (msg: Record<string, unknown>, messages: AgentMessage[]) => {
      const step = snapshotStep(syncRef.current, msg)
      if (step.action === "resync-since" || step.action === "resync-full") {
        resync(step.action === "resync-since")
        return
      }
      // Ignore stale full snapshot (same generation, lower seq) completely: do not even set pending flag,
      // otherwise no follow-up clears it and UI hangs on "Loading session from device..." (UI relay M-2).
      if (step.action === "ignore") return
      if (msg.snapshotPending === true) setSnapshotPending(true)
      if (msg.snapshotPending !== true) setSnapshotPending(false)
      syncRef.current = step.next
      if (step.action === "full") {
        // Full snapshots also broadcast on session replacement: clear only old truncation/connectivity notices, keeping e.g. "Switched branch"
        setNotice((prev) => clearConnectivity(clearNoticeCode(prev, "truncated")))
        // The full rebuild drops the old live bubble. Allow its immediately following catch-up.
        lastMessageStartsRef.current = []
        dispatch({ type: "snapshot", messages })
        // Snapshot may already contain tool blocks: merge with arrived end metadata once transcript lands.
        terminalHistoryPendingRef.current = true
        const limit = msg.transportLimited === true ? (messages.length ? "recent" : "empty") : undefined
        const scope = "history-limit:" + roomRef.current
        if (limit) setNotice({ text: incompleteHistoryText(msg, messages.length), tone: "warn", scope, context: "room:" + roomRef.current })
        else retractNoticeStack(scope)
        // Storage cap: the snapshot header states it directly, distinct
        // from the generic truncated notice above (the cap stops future
        // saving; it does not truncate what was already saved).
        noteFileCapped(roomRef.current, msg.fileCapped === true)
        // History backfill (R2-5): full snapshot replaces generation; reset cursor and entry state (bump gen to void in-flight backfill);
        // show "Load earlier" only when truncated, hide when history is complete.
        historyGenRef.current += 1
        historyCursorRef.current = null
        // Full replacement: cached windows may belong to another branch, invalidate (UI relay M-5).
        historyCacheRef.current = null
        applyHistory({ room: roomRef.current || "", status: msg.truncated === true ? "more" : "done", error: "", truncated: msg.truncated === true, historyIncomplete: msg.historyIncomplete === true, limit, lastAdded: 0 })
      } else {
        dispatch({ type: "append", messages })
        // Incremental snapshots may bring tool blocks from disconnect window: merge with arrived end metadata once transcript lands.
        terminalHistoryPendingRef.current = true
      }
      // E1/E2: terminal delivery outcomes ride the snapshot itself;
      // settle pending sends from them now that the transcript landed.
      applyFinalFrames(msg)
      setBusy(!!msg.busy)
      // Relay indicates user stop; if omitted by legacy relay, check whether final assistant message is aborted
      // (only while a completion signal is owed, so stale flag cannot suppress a future turn lacking agent_start)
      const owesSignal = !turnEmittedRef.current && (turnActiveRef.current || busyRef.current)
      if (msg.turnStopped === true || (!msg.busy && owesSignal && lastAssistantMessageStopped(messages))) {
        stopRequestedRef.current = true
        turnErrorRef.current = false
      }
      if (!msg.busy) {
        // Turn finished while disconnected: judge error from snapshot final message and emit completion once (skip if stopped)
        if (messages.at(-1)?.role === "assistant") turnReplyRef.current = true
        finishTurn(turnReplyRef.current && lastAssistantMessageFailed(messages))
        setActivity("")
      } else if (!turnActiveRef.current) {
        // Snapshot is authoritative "running" state: arm completion signal on mid-turn mount/reconnect
        startTurn()
      }
      // Flush queued send after snapshot lands so snapshot(reset) will not wipe the optimistic bubble.
      const lazyDeviceId = selectedDeviceRef.current
      if (lazyDeviceId && roomRef.current) lazyRoomReadyRef.current(roomRef.current, lazyDeviceId)
      applySnapshotModel(messages)
    }

    /** Apply one room_event frame whose event payload is already plaintext. */
    const processRoomEventFrame = (msg: Record<string, unknown>, event: { type?: string }) => {
      const step = eventStep(syncRef.current, msg.seq, msg.rev)
      if (step.action === "ignore") return
      if (step.action === "resync-since" || step.action === "resync-full") {
        resync(step.action === "resync-since")
        return
      }
      syncRef.current = step.next
      handleEventRef.current(event)
    }

    const frameNeedsCrypto = (roomId: string, msg: Record<string, unknown>): boolean => {
      if (msg.type === "snapshot") {
        const keyInfo = snapshotKeyInfoOf(msg)
        if (keyInfo) noteRoomKeyInfo(roomId, keyInfo)
      }
      const entry = roomCryptoRef.current.get(roomId)
      if (entry?.enc) return true
      if (msg.type === "snapshot") {
        let needs = msg.enc === 1
        if (!needs && Array.isArray(msg.messages) && msg.messages.some((m) => isContentEnvelope(m))) needs = true
        if (needs) roomCryptoEntryOf(roomId).enc = true
        return needs
      }
      if (msg.type === "room_event" && isRecord(msg.event) && eventHasSealedFields(msg.event)) {
        if (eventHasContentEnvelope(msg.event)) roomCryptoEntryOf(roomId).enc = true
        return true
      }
      return false
    }

    const drainDeferredCrypto = (roomId: string) => {
      const entry = roomCryptoEntryOf(roomId)
      if (entry.drainingDeferred) return
      const held = entry.deferred
      if (!held || (!held.snapshot && held.events.length === 0)) return
      entry.deferred = null
      entry.drainingDeferred = true
      enqueueRoomCryptoTask(roomId, async () => {
        try {
          if (held.snapshot) await processEncSnapshot(held.snapshot)
          for (const frame of held.events) await processEncRoomEvent(frame)
        } finally {
          entry.drainingDeferred = false
          if (entry.deferred && entry.status === "ready") drainDeferredCrypto(roomId)
        }
      })
    }

    cryptoDrainRef.current = () => {
      for (const id of roomCryptoRef.current.keys()) drainDeferredCrypto(id)
    }

    /** Enc snapshot: decrypt the whole list under the room key, then run the shared snapshot bookkeeping. */
    const processEncSnapshot = async (msg: Record<string, unknown>): Promise<void> => {
      const roomId = typeof msg.room === "string" ? msg.room : roomRef.current
      if (!roomId) return
      const key = await awaitRoomKey(roomId, false)
      if (!key && roomCryptoEntryOf(roomId).status === "waiting-ack") {
        deferEncSnapshot(roomId, msg)
        wakeRoomKeyWaiters(roomId)
        return
      }
      if (key) drainDeferredCrypto(roomId)
      const raw = Array.isArray(msg.messages) ? msg.messages : []
      const { messages, failures } = await decryptSnapshotMessages(key, raw)
      noteDecryptFailures(roomId, failures)
      wakeRoomKeyWaiters(roomId)
      if (roomRef.current !== roomId) return
      processSnapshotFrame(msg, messages)
    }

    /** Enc room_event: decrypt message / E2EE shell_output / dialog payloads on the per-room chain. */
    const processEncRoomEvent = async (msg: Record<string, unknown>): Promise<void> => {
      const roomId = typeof msg.room === "string" ? msg.room : roomRef.current
      if (!roomId) return
      const rawEvent = isRecord(msg.event) ? msg.event : {}
      const key = await awaitRoomKey(roomId, true)
      if (!key && roomCryptoEntryOf(roomId).status === "waiting-ack" && !isKeylessDeliveryReceipt(rawEvent)) {
        deferEncRoomEvent(roomId, msg)
        return
      }
      if (key) drainDeferredCrypto(roomId)
      const shellDec = await decryptShellOutputEvent(key, rawEvent)
      noteDecryptFailures(roomId, shellDec.failures)
      if (shellDec.drop) return
      const { event, failures, drop } = await decryptRoomEvent(key, shellDec.event)
      noteDecryptFailures(roomId, failures)
      if (drop) return
      const core = identityCoreRef.current ?? (await ensureIdentityReady())
      const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
      const blockedReason = roomCryptoEntryOf(roomId).status === "waiting-ack" ? "waiting" : "failed"
      const resolved = await resolveDialogEvent({ roomKey: key, ackKey, blockedReason }, event)
      noteDecryptFailures(roomId, resolved.failures)
      if (roomRef.current !== roomId) return
      processRoomEventFrame(msg, resolved.event as { type?: string })
    }

    ws.onmessage = (ev) => {
      // Generation guard must run before parsing/dispatch: late frames from an old socket (especially room_event)
      // entering the reducer would replay on the active connection (doubled streaming, cross-room leaks). Mirrors onclose guard.
      if (!acceptSocketFrame(gen, genRef.current, ev.data)) return
      if (wsRef.current === ws) receivedRef.current++
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (check) {
        if (verifying) return
        verifying = true
        void Promise.all([check.verify(msg, connectingToken), ensureIdentityReady()]).then(([valid, core]) => {
          if (genRef.current !== gen || wsRef.current !== ws || stopRef.current || ws.readyState !== WebSocket.OPEN) return
          if (!valid) {
            const text = t("The local relay changed. Check the address and the viewer token.")
            if (msg?.type !== "local_ready") { setNotice({ text, tone: "warn" }); ws.close(); return }
            // Registered identities authenticate independently of viewer-token rotation.
            if (loginSession.fresh || !core?.snapshot().registered) { rejectViewerToken(text); return }
          }
          if (valid) loginSession.confirmEntry()
          check = null
          channel.attach(ws, commandTarget)
          authenticate(!valid)
        })
        return
      }
      const type = msg.type
      if (type === "auth_result" && !msg.ok && msg.code === "payload_too_large") {
        return rejectViewerToken(rosterLimitText(), true)
      }
      if ((type === "room_list" || type === "auth_result") && msg.transportLimited === true) {
        setNotice({ text: t("Some session previews were left out to fit the connection."), tone: "warn" })
      }
      if (type === "auth_result") {
        if (msg.ok) {
          // A fresh socket has no subscriptions, including during sign-in.
          socketRoomRef.current = null
          if (msg.localCheck === true && authModeRef.current === "token") rememberLocalRelay(targetUrl, safeStore)
          if (checkingEntry) {
            // Do not publish a token-only roster or dispatch user commands.
            // A registered browser must complete key auth before going live.
            loginSession.confirmEntry()
            connectRef.current()
            return
          }
          bindNewSessionDraft(relayId, typeof msg.accountId === "string" ? msg.accountId : "admin")
          authedRef.current = true
          setAuthed(true)
          setEverConnected(true)
          setAuthError("")
          setStatus(t("Connected"))
          setRetryCount(0)
          // Reset backoff only once link is truly usable (socket onopen does not count; see UI relay M-1)
          backoffRef.current = 1000
          setTrying(false)
          // Offline command rejection notices ("Connection unavailable", etc.) are stale once reconnected: clear
          retractNoticeStack(NOTICE_LINK_DOWN_SCOPE)
          if (msg.metadataReadPending === true) {
            setNotice({ text: t("Some saved settings, reminders or schedules are unavailable. The relay will retry automatically."), tone: "warn" })
          }
          const info = serverInfo(msg)
          purgedSessionsRef.current = createPurgedSessionTable()
          serverRef.current = info
          noteCleanup(msg.cleanupPending === true)
          setServer(info)
          if (authModeRef.current === "token" || loginSession.verifiedEntry) acceptLogin(targetUrl, connectingToken, info.serverName || undefined)
          // Viewer identity post-auth (crypto Phase 2, design 3.2/3.5): once
          // per key-authed connection -- learn the account binding when the
          // relay states it, then either report our ACK fingerprint for the
          // relay-side reconciliation or, holding no ACK, ask the account's
          // keyed ends for a wrapped delivery.
          if (authModeRef.current === "key") {
            const core = identityCoreRef.current
            if (core) {
              core.clearKeyAuthAttempt()
              if (typeof msg.accountId === "string" && msg.accountId) void core.bindAccount(msg.accountId)
              if (ackSettledGenRef.current !== gen) {
                ackSettledGenRef.current = gen
                const mine = core.ackFpFor(core.accountId())
                if (mine) {
                  try {
                    ws.send(JSON.stringify(ackReportFrame(mine)))
                  } catch {
                    /* the close path handles a dead socket */
                  }
                  const agreed = typeof msg.ackFp === "string" ? msg.ackFp : null
                  if (agreed && agreed !== mine) {
                    core.noteKeyMismatch([mine, agreed])
                    setNotice({ text: t("Content key fingerprint mismatch: the ACK held by this device differs from that on other devices in the account. The history may be from another key."), tone: "warn" })
                  } else if (agreed === mine) {
                    // Consensus reached on our fingerprint: any earlier
                    // divergence warning no longer applies.
                    core.noteKeyMismatch(null)
                  }
                } else {
                  try {
                    ws.send(JSON.stringify(contentKeyRequestFrame()))
                  } catch {
                    /* the close path handles a dead socket */
                  }
                }
              }
              syncIdentityState()
            }
          }
          navSync.connect({ relayId, accountId: info.accountId || "admin", loginId: loginSession.id }, info.caps, msg.prefs, frame => {
            if (wsRef.current !== ws || !authedRef.current || ws.readyState !== WebSocket.OPEN) return false
            try { ws.send(JSON.stringify(frame)); return true } catch { return false }
          })
          const pendingResync = pendingResyncRef.current
          pendingResyncRef.current = null
          let resubscribed = false
          // Commands suspended while disconnected: resend with dedupeKey if relay process stayed up to retrieve result
          channel.connected(typeof msg.boot === "string" ? msg.boot : "", hasCap(info, "command.lookup"), msg.maxPayloadBytes)
          legacyRef.current = false
          // Sessions deleted in this browser (P8 R25): exclude their offline rooms from roster (deletedSessions.ts)
          const list = withoutDeletedRooms(parseRooms(msg.rooms), readDeletedSessions(deletedStorage(), Date.now()), roomRef.current || null, { relayId, accountId: serverRef.current.accountId || "admin" })
          roomsRef.current = list
          setRooms(list)
          noteRoomsCrypto(list)
          const openCapped = list.find((room) => room.id === roomRef.current)
          if (openCapped) noteFileCapped(openCapped.id, openCapped.fileCapped === true)
          // B-1: feed roster edges to attention tracker (other rooms finished while disconnected settle here)
          // R3-1: immediately seed relay turn summaries from the same roster (primary refresh/reconnect recovery path)
          commitRoomTurnTracker(
            seedRoomTurnEnds(trackRoomListEdges(roomTurnTrackerRef.current, list, roomRef.current, Date.now(), Array.isArray(msg.inbox)), roomTurnSeedsOf(msg.rooms), roomRef.current),
          )
          // Inbox ledger snapshot (D-§1): replace local copy when `inbox` field present and seed turn entries into tracker gaps;
          // legacy relay without field clears copy (attention falls back to room.waiting summary).
          if (Array.isArray(msg.inbox)) {
            const entries = parseInboxEntries(msg.inbox)
            inboxRef.current = entries
            setInbox(entries)
            commitRoomTurnTracker(seedRoomTurnEnds(roomTurnTrackerRef.current, inboxTurnSeedsOf(entries), roomRef.current))
          } else {
            inboxRef.current = []
            setInbox([])
          }
          // Schedule snapshot (D-§3): replace schedule copy on new connection; legacy relay without field clears (hides section).
          if (!applySchedulesSnapshot(msg.rooms)) {
            schedulesRef.current = {}
            setSchedulesByRoom({})
          }
          // Keep an established tab on the session it was editing. A bare
          // id (old bookmarks, a different login) retains the normal entry
          // fallback. Do not hydrate a draft until its device is verified.
          const viewed = roomRef.current
          if (viewed && !lazySessionRef.current && !openCapped?.online &&
              (lastRoomRef.current === viewed || safeStore.session.get("pi_room_login") === JSON.stringify([loginSession.id, viewed]))) {
            waitingForRoom = viewed
          }
          // Initial selection and online transitions already refresh the manifest.
          // On reconnect, only refresh an unchanged, continuously online device.
          const prior = devicesRef.current.find((device) => device.id === selectedDeviceRef.current)
          applyRoster(list, msg.devices)
          if (prior?.online && !prior.roomOnly && prior.id === selectedDeviceRef.current && Date.now() - lastSessionsAtRef.current > 10_000) {
            if (devicesRef.current.some((device) => device.id === prior.id && device.online)) loadSessionsRef.current(prior.id)
          }
          if (lazySessionRef.current) {
            // User only previewed an unloaded session: do not auto-subscribe another room on reconnect and clobber selection.
            // Queued send attaches via room_list/subscribed matching target sessionId.
            // A restored selection gets the same presentation as a fresh
            // click (selectListedSession sets online when the synthetic
            // room is shown): the device being online is what counts.
            const lazyDevice = devicesRef.current.find((item) => item.id === lazySessionRef.current?.deviceId)
            if (lazyDevice?.online) {
              onlineRef.current = true
              setOnline(true)
            }
          } else if (waitingForRoom && waitingForRoom === roomRef.current) {
            if (openCapped) {
              // An offline session with history can already be read.
              subscribeRef.current(waitingForRoom, true)
              resubscribed = true
            }
            onlineRef.current = false
            setOnline(false)
            setBusy(false)
            scheduleOffline(waitingForRoom)
          } else if (!deviceModeRef.current) {
            const saved = list.find((room) => room.id === roomRef.current)
            const pick = saved || list.find((room) => room.online) || list[0]
            if (pick) {
              subscribeRef.current(pick.id, true)
              resubscribed = true
            } else clearRoom()
          } else {
            const device = devicesRef.current.find((item) => item.id === selectedDeviceRef.current)
            const openId = pickLoginRoom(list, selectedDeviceRef.current, roomRef.current, !!device?.online)
            if (openId) {
              subscribeRef.current(openId, true)
              resubscribed = true
            }
          }
          // Skip extra backfill if resubscribed above with `since`; otherwise backfill only if a gap was recorded offline
          if (pendingResync && !resubscribed && roomRef.current && !waitingForRoom) sendResync(pendingResync.since, pendingResync.room)
        } else {
          // Key-auth rejection (crypto Phase 2): the identity is revoked,
          // mismatched, or the signature failed. Never fall back to token
          // auth for this identity and never wipe the stored viewer token --
          // surface the failure and block automatic retries with this key.
          if (authModeRef.current === "key") {
            authedRef.current = false
            setAuthed(false)
            const core = identityCoreRef.current
            if (core) {
              core.noteAuthFailure(typeof msg.code === "string" ? msg.code : "auth_failed")
              core.clearKeyAuthAttempt()
              keyAuthBlockedFpRef.current = core.snapshot().keyFp
              syncIdentityState()
            }
            setAuthError(typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : t("Viewer key login rejected"))
            setStatus(t("Not connected"))
            setRetryCount(0)
            setTrying(false)
            setUiPrompt(null)
            setDialogs([])
            setExtStatus(null)
            setTurnEnd(null)
            ws.close()
            return
          }
          rejectViewerToken(typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : t("Incorrect token"))
        }
        return
      }
      if (type === "auth_challenge") {
        handleAuthChallengeFrame({
          ws,
          wsRef,
          authMode: authModeRef.current,
          authed: authedRef.current,
          core: identityCoreRef.current,
          msg,
          keyAuthBlockedFpRef,
          syncIdentityState,
          setAuthError,
        })
        return
      }
      if (type === "content_key_grant") {
        handleContentKeyGrantFrame({
          ws,
          wsRef,
          authed: authedRef.current,
          core: identityCoreRef.current,
          msg,
          syncIdentityState,
          drainAllDeferred: () => {
            for (const id of roomCryptoRef.current.keys()) drainDeferredCrypto(id)
          },
          setNotice,
          sendAckReport: (fp) => {
            try { ws.send(JSON.stringify(ackReportFrame(fp))) } catch {}
          },
        })
        return
      }
      if (type === "content_key_request") {
        handleContentKeyRequestFrame({
          ws,
          wsRef,
          authed: authedRef.current,
          core: identityCoreRef.current,
          msg,
        })
        return
      }
      if (type === "viewer_list") {
        handleViewerListFrame(msg, viewerListWaitersRef.current)
        return
      }
      if (type === "room_list") {
        if (typeof msg.cleanupPending === "boolean") noteCleanup(msg.cleanupPending)
        // Sessions deleted in this browser (P8 R25): exclude their offline rooms from roster (deletedSessions.ts)
        const list = withoutDeletedRooms(parseRooms(msg.rooms), readDeletedSessions(deletedStorage(), Date.now()), roomRef.current || null, { relayId, accountId: serverRef.current.accountId || "admin" })
        const previous = roomsRef.current.find((room) => room.id === roomRef.current)
        roomsRef.current = list
        setRooms(list)
        noteRoomsCrypto(list)
        // Storage cap: the roster flag covers caps that latched while this
        // page was connected (the relay rebroadcasts on the transition).
        const openCapped = list.find((room) => room.id === roomRef.current)
        if (openCapped) noteFileCapped(openCapped.id, openCapped.fileCapped === true)
        // B-1: feed roster edges to attention tracker (other room busy true->false = turn settled)
        // R3-1: immediately seed relay turn summaries from the same roster (primary refresh/reconnect recovery path)
        commitRoomTurnTracker(
          seedRoomTurnEnds(trackRoomListEdges(roomTurnTrackerRef.current, list, roomRef.current, Date.now(), Array.isArray(msg.inbox)), roomTurnSeedsOf(msg.rooms), roomRef.current),
        )
        // Inbox ledger snapshot (D-§1): room_list broadcasts full inbox snapshot to declared viewers -- replace local
        // copy (self-heals dropped deltas on next broadcast); leave untouched if absent (legacy relay).
        if (Array.isArray(msg.inbox)) {
          const entries = parseInboxEntries(msg.inbox)
          inboxRef.current = entries
          setInbox(entries)
          commitRoomTurnTracker(seedRoomTurnEnds(roomTurnTrackerRef.current, inboxTurnSeedsOf(entries), roomRef.current))
        }
        // Schedule snapshot (D-§3): replace each room's bucket from room_list broadcast (self-heals dropped deltas).
        applySchedulesSnapshot(msg.rooms)
        applyRoster(list, msg.devices)
        const started = takePendingRooms(list)
        if (started.length) {
          // Finding new room in roster settles start as success: keep settled flag if harness_start ack is still pending (see clearPending)
          for (const item of started) clearPendingRef.current(item.deviceId, true)
          // New pi's session list waits for extension manifest report; refresh shortly so remote-created sessions appear
          window.setTimeout(() => {
            const sel = selectedDeviceRef.current
            if (sel) loadSessionsRef.current(sel)
          }, 2500)
          const selectedDevice = devicesRef.current.find((device) => device.id === selectedDeviceRef.current)
          const queued = lazySendRef.current
          // Lazy send matched this exact room: subscribe and let subscribed/snapshot flush once.
          // Must not take subscribe()'s normal open branch, which would cancel queue as navigating away.
          const lazyStarted = queued ? started.find((item) => item.deviceId === queued.deviceId && item.room.id === queued.sessionId) : null
          if (lazyStarted && selectedDevice?.online) {
            openLazyRoomRef.current(lazyStarted.room.id)
            setNotice({ text: lazySendPhaseText("waiting"), tone: "warn", codes: ["progress"] })
            return
          }
          const picked = started.find(
            (item) => item.deviceId === selectedDeviceRef.current && !suppressStartedRoomsRef.current.has(`${item.deviceId}:${item.room.id}`),
          )
          if (picked && selectedDevice?.online) {
            subscribeRef.current(picked.room.id, true)
            setNotice({ text: tpl`Switched to “${roomTitle(picked.room)}”`, tone: "warn", context: `room:${picked.room.id}` })
            return
          }
          // Abandoned old start: room came up anyway, do not auto-open or send
          for (const item of started) suppressStartedRoomsRef.current.delete(`${item.deviceId}:${item.room.id}`)
        }
        const expectedOnline = expectedRoomId.current
          ? list.find((room) => room.online && room.id === expectedRoomId.current && room.id !== roomRef.current &&
            (!switchDeviceRef.current || roomDeviceId(room) === switchDeviceRef.current))
          : undefined
        if (expectedOnline) {
          completeRoomSwitch(expectedOnline)
          return
        }
        const current = list.find((room) => room.id === roomRef.current)
        if (waitingForRoom) {
          // A delayed copy in the same working directory is not evidence
          // that the user switched sessions. A manual choice takes priority.
          if (roomRef.current === waitingForRoom && !current?.online && !lazySessionRef.current &&
              !pendingSwitchRef.current && !expectedRoomId.current && !expectedSessionFile.current) return
          waitingForRoom = ""
        }
        // A second computer can register a copy without changing the room id.
        // Invalidate the socket subscription before accepting the new owner.
        if (current && sessionDraftKey(current.id, roomTarget(current, relayId)) !== draftOwnerRef.current) socketRoomRef.current = null
        if (current?.online && socketRoomRef.current !== current.id && !lazySessionRef.current) {
          // Room was offline at reconnect so auth_result skipped resubscribe: catch up with `since` now (no blanking),
          // otherwise view freezes pre-disconnect and replayed outbox messages hang on "Sending..." (integration test L19)
          subscribeRef.current(current.id, true)
        }
        if (current?.online) {
          cancelOffline()
          onlineRef.current = true
          setOnline(true)
          setRoomDown(false)
          setNotice(clearConnectivity)
          if (!current.busy) {
            if (current.turnStopped === true) {
              stopRequestedRef.current = true
              turnErrorRef.current = false
            }
            finishTurn()
            setBusy(false)
            setActivity("")
          }
          return
        }
        const switchDecision = pickAutoSwitchRoom({
          list,
          devices: devicesRef.current,
          currentRoomId: roomRef.current,
          deviceId: switchDeviceRef.current ?? (current || previous ? roomDeviceId(current ?? previous) : selectedDeviceRef.current),
          cwd: current?.cwd || previous?.cwd,
          pendingSwitch: pendingSwitchRef.current,
          expectedRoomId: expectedRoomId.current,
          expectedSessionFile: expectedSessionFile.current,
          knownRoomIds: knownRoomIds.current,
        })
        if (switchDecision.kind === "wait-offline") {
          if (current) scheduleOffline(current.id)
          return
        }
        if (switchDecision.kind === "ambiguous") {
          resetRoomSwitch()
          setNotice({ text: t("Multiple online sessions detected. Select which one to view manually."), tone: "warn" })
          return
        }
        if (switchDecision.kind === "switch") {
          knownRoomIds.current.add(switchDecision.room.id)
          capGrowingSet(knownRoomIds.current, KNOWN_ROOM_IDS_MAX)
          completeRoomSwitch(switchDecision.room)
          return
        }
        if (current) {
          scheduleOffline(current.id)
          return
        }
        if (roomRef.current) {
          onlineRef.current = false
          setOnline(false)
          setBusy(false)
          setActivity("")
          setUiPrompt(null)
          setDialogs([])
          setExtStatus(null)
          resetTurn()
          setTurnEnd(null)
          setNotice({ text: t("This session has ended. Its history is still available."), tone: "warn", codes: ["connectivity"] })
          return
        }
        const anyOnline = list.find((room) => room.online)
        if (anyOnline && !lazySessionRef.current && !(deviceModeRef.current && !pendingSwitchRef.current && !expectedRoomId.current && !expectedSessionFile.current)) {
          subscribeRef.current(anyOnline.id)
        }
        return
      }
      if (type === "buffer_replay" || type === "history") return
      // P10 Usage activity: relay reply frame (settle by request id; ignore unsolicited frames, legacy relay never sends)
      if (type === "usage_snapshot") {
        const rid = typeof msg.requestId === "string" ? msg.requestId : ""
        if (rid && queriesRef.current.has(rid)) settleQuery(rid, msg, null)
        return
      }
      if (type === "controllers_state" || type === "controllers_update") {
        const normalized = normalizeControllersPayload(msg)
        setRemoteControllers(normalized)
        if (safeStore && targetUrl) {
          recordDiscoveredRelayEndpoints({
            primaryUrl: targetUrl,
            access: normalized.access,
            cachedRelayId: relayInstanceIdRef.current?.primaryUrl === targetUrl ? relayInstanceIdRef.current.id : "",
            storage: profileStore,
            onRelayId: (id) => { relayInstanceIdRef.current = { primaryUrl: targetUrl, id } },
          })
        }
        return
      }
      // ack / command_accepted are room-independent and must run **before** room filtering:
      // session may have swapped rooms (roomRef updated while ack still carries old room id).
      if (type === "ack") {
        // Frames sent via sendQuery (dialog_answer, etc., id prefixed `q`) also return ack: settle query first or it times out
        // and wrongly shows "Failed to send answer" despite succeeding (L3 L38)
        const ackId = typeof msg.id === "string" ? msg.id : ""
        if (ackId && queriesRef.current.has(ackId)) {
          if (msg.ok === false) settleQuery(ackId, null, new RelayError(typeof msg.code === "string" && msg.code ? msg.code : "error", typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : t("Request failed")))
          else settleQuery(ackId, msg, null)
          return
        }
        if (!channel.ack(msg) && ackId && msg.ok === false) {
          // A refused list_viewers comes back as this failure ack (the relay
          // never acks a successful one -- it sends viewer_list instead):
          // fail the roster waiter with the real reason, not a timeout.
          failViewerListWaiter(ackId, typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : t("Relay service rejected the viewer roster request"), msg.code)
        }
        return
      }
      if (type === "command_accepted") {
        channel.accepted(msg.id, msg.timeoutMs)
        return
      }
      if (type === "session_list" || type === "pair_lookup_result") {
        settleQuery(typeof msg.id === "string" ? msg.id : "", msg, null)
        return
      }
      if (type === "session_generations") {
        void retireOldVersions(msg, relayId, serverRef.current.accountId || "", purgeOutbox).then(ok => {
          if (!ok && gen === genRef.current) deferSessionCheck()
        })
        return
      }
      if (type === "session_check_deferred") {
        deferSessionCheck()
        return
      }
      if (type === "session_restored") {
        const restored = parseSessionRemoved(msg)
        if (!restored) return
        sessionTickets.current.issue(restored.deviceId)
        purgedSessionsRef.current = restoreSessions(purgedSessionsRef.current, restored)
        refreshSessionsSoon(restored.deviceId)
        return
      }
      if (type === "session_archive") {
        const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : ""
        const session = msg.session as ArchiveSession | undefined
        if (deviceId && session && typeof session.id === "string" && Array.isArray(session.messages)) {
          const current = () => gen === genRef.current && !purgedIdsOf(purgedSessionsRef.current, deviceId)?.has(session.id)
          if (!current()) return
          if (isSealedArchiveSession(session)) {
            void decryptAndStoreArchive(deviceId, session, current)
            return
          }
          rememberSessionArchive(archivesRef.current, `${deviceId}\n${session.id}`, session)
          setArchiveTick((n) => n + 1)
        }
        return
      }
      // Session purged on server (P9 B, session.purge): after device confirms delete, relay clears copies and
      // broadcasts session_removed{deviceId,ids}. Account-level frame like session_archive (no room),
      // so must run before room filtering ("another session is gone; remove its sidebar row").
      if (type === "session_removed") {
        const removed = parseSessionRemoved(msg)
        if (!removed) return
        const gone = new Set(removed.ids)
        // B1: record purged ids for this device first. In-flight get_sessions may land after this frame;
        // filtering against this set prevents deleted rows from reappearing (see loadSessions .then).
        purgedSessionsRef.current = rememberPurgedSessions(purgedSessionsRef.current, removed.deviceId, removed.ids)
        // 1) Session list: drop rows on this device (keep same id on other devices)
        const known = sessionsByDeviceRef.current[removed.deviceId] ?? []
        const keptSessions = withoutRemovedSessions(known, gone)
        if (keptSessions !== known) {
          // Multiple chunks can arrive before React commits a new session list.
          sessionsByDeviceRef.current = { ...sessionsByDeviceRef.current, [removed.deviceId]: keptSessions as SessionEntry[] }
          setSessionsByDevice((prev) => ({ ...prev, [removed.deviceId]: keptSessions as SessionEntry[] }))
        }
        // 2) Roster: drop offline rooms for deleted sessions on this device (keep online rooms -- relay never purges running sessions)
        const keptRooms = withoutRemovedRooms(roomsRef.current, removed.deviceId, gone)
        if (keptRooms !== roomsRef.current) {
          roomsRef.current = keptRooms
          setRooms(keptRooms)
        }
        // 3) Session archive cache: keyed by `${deviceId}\n${id}`
        for (const key of archiveKeysOf(removed.deviceId, removed.ids)) archivesRef.current.delete(key)
        setArchiveTick((n) => n + 1)
        // 4) Drafts and queued sends use room IDs. Preserve a matching ID
        // still owned by another device, including an unloaded selection.
        for (const room of keptRooms) {
          if (roomDeviceId(room) !== removed.deviceId) gone.delete(room.id)
        }
        const selection = lazySessionRef.current
        if (selection && selection.deviceId !== removed.deviceId) gone.delete(selection.id)
        const device = devicesRef.current.find(item => item.id === removed.deviceId)
        const owner = roomTarget({ deviceId: removed.deviceId, accountId: device?.accountId || serverRef.current.accountId }, relayId)
        const draftsCleared = purgeSessionDrafts(removed.ids, owner, gone)
        const hiddenCleared = !owner || clearHidden(deletedStorage(), owner, removed.ids, gone) !== null
        const sidebarCleared = !owner || purgeSidebar(owner, removed.deviceId, removed.ids)
        const cleared = purgeOutbox(removed, gone, undefined, owner?.accountId)
        // 5) Active (or previewed unloaded) session was deleted: switch to sibling on same device, or clear room and
        //    emit one-shot purgedRoom -- PiAppBody navigates to new-session page (spec §4.7.1 item 5).
        //    Disable draftHydrated first so clearRoom does not write composer text back to the purged session.
        const current = roomRef.current
        const lazy = lazySessionRef.current?.id ?? ""
        if ((current && gone.has(current)) || (lazy && gone.has(lazy))) {
          draftHydratedRef.current = false
          if (current && gone.has(current)) clearRoom()
          else {
            cancelLazySendRef.current(false)
            clearLazyTimers()
            lazyPendingModelRef.current = null
            lazySessionRef.current = null
            setLazySelection(null)
            setRoomId("")
            setDraftOwner("")
            safeStore.session.remove("pi_room")
            safeStore.session.remove("pi_room_login")
          }
          // Clear the deleted draft before subscribing. The new room restores
          // its own draft synchronously and must own the last update.
          setDraft("")
          const knownRoomIds = new Set(roomsRef.current.map((room) => room.id))
          const target = removalTargetOf(known, knownRoomIds, gone)
          if (target.kind === "switch") subscribeRef.current(target.id, true)
          else setPurgedRoom({ deviceId: removed.deviceId, id: current || lazy, at: Date.now() })
          setNotice({ text: t("This session has been deleted"), tone: "warn" })
        }
        void cleared.then(done => {
          if ((!draftsCleared || !sidebarCleared || !hiddenCleared || !done) && gen === genRef.current) setNotice({ text: t("Could not clear all local data for deleted sessions. Check browser storage."), tone: "warn" })
        })
        return
      }
      if (type === "error") {
        const code = typeof msg.code === "string" ? msg.code : ""
        const message = localizeServerMessage(String(msg.message || msg.code || t("Something went wrong")))
        const qid = typeof msg.id === "string" ? msg.id : ""
        if (code === "payload_too_large" && msg.room && msg.room !== roomRef.current && !qid) return
        if (code === "payload_too_large" && msg.room === roomRef.current && msg.refresh === true) resync(false)
        if (navSync.rejected(qid, code)) return
        if (traffic.handled(qid, code)) return
        if (code === "no_room" && msg.room && msg.room !== roomRef.current) return
        // Only legacy relays without `proto` infer "no device roster" from unknown_type and degrade globally;
        // v4 gates UI by caps, so a rejected request only fails itself (settled by id below)
        if (code === "unknown_type" && serverRef.current.proto < 4) {
          legacyRef.current = true
          deviceModeRef.current = false
          setDeviceMode(false)
          rejectQueries(new RelayError("unknown_type", message), qid)
          return
        }
        if (qid && queriesRef.current.has(qid)) {
          settleQuery(qid, null, new RelayError(code || "error", message))
          return
        }
        // Command rejected (rate_limited, etc. with request id): fail matching command immediately instead of timing out
        if (qid && channel.error(msg)) return
        // A roster read refused with an id-bearing error frame (rather than
        // an ack) fails its waiter the same way: real reason, no timeout.
        if (qid && failViewerListWaiter(qid, message, code)) return
        // Subscribed room no longer exists (stale id in sessionStorage): clear and pick an online room,
        // otherwise roomId lingers disconnected and leaves composer permanently disabled.
        if (msg.code === "no_room") {
          clearRoom()
          const pick = roomsRef.current.find((room) => room.online)
          if (pick) subscribeRef.current(pick.id, true)
          setNotice({ text: t("This session no longer exists. Switched to another session."), tone: "warn" })
          return
        }
        if (code === "key_mismatch") {
          identityCoreRef.current?.noteKeyMismatch(parseKeyMismatchFps(msg.ackFps))
          syncIdentityState()
          setNotice({ text: t("Content key fingerprint mismatch: ACKs held by devices in the account don't match. Check each device's backup and import."), tone: "warn" })
          return
        }
        // The relay refused this viewer access to an encrypted room
        // (crypto Phase 3, design 4.1): an old client without the
        // crypto.content cap, or a viewer identity the relay cannot
        // place. Surface a plain-language per-room state -- the room's
        // ciphertext is never decrypted-into-gibberish downstream.
        if (code === "crypto_required") {
          const roomId = typeof msg.room === "string" && msg.room ? msg.room : roomRef.current || ""
          if (roomId) noteRoomCryptoStatus(roomId, "crypto-required")
          // D-2: a lazy claim into an encrypted room dead-ends on this
          // refusal -- the relay sends neither subscribed nor snapshot to a
          // viewer without the content capability, so the queued send can
          // never flush and would sit until the generic watch timeout with
          // the wrong reason. Fail it now, with the real one; the failure
          // stays in the bubble (and the notice) like any other send error.
          if (roomId && lazySendCryptoBlocked(lazySendRef.current, roomId)) {
            failLazySendRef.current(t("This session is encrypted. Enable viewer identity in Settings before sending again."), true)
          }
          // No floating notice on top of the status: the transcript's
          // inline crypto-required line (TranscriptContainer) is the
          // single, in-flow surface for this room state in every shell.
          // A room-scoped stack card used to repeat the same sentence
          // floating over the room's first lines / title row.
          return
        }
        setNotice({ text: message, tone: "bad" })
        return
      }
      if (type === "usage_state") {
        // Live terminal footer data (contract §4.7.1): sent on subscribe, suppressed when unchanged -> zero polling.
        // Active room only: old room's usage_state arriving mid-switch would make cost "jump backward".
        if (!msg.room || msg.room === roomRef.current) setUsage((msg.usage as UsageState) || null)
        return
      }
      // P11 prefs-sync: account-level frame, room-independent, handled before room filtering. Consumes mobileNav only (additive);
      // legacy five appearance fields are retired (P7 B4) and ignored.
      if (type === "prefs_changed" || type === "prefs_saved") {
        if (type === "prefs_saved" && msg.persisted === false) {
          setNotice({ text: t("Settings synced. The relay will retry saving them to disk."), tone: "warn" })
        }
        navSync.receive(msg)
        return
      }
      // Attention recovery channel (R3-1): live push of relay turn summaries; runs before room filtering like room_offline
      // because it describes other rooms. Record = seed gap (first wins); null =
      // cleared (read elsewhere / new turn / read here by relay), cleared locally via forget.
      if (type === "room_attention") {
        const parsed = roomAttentionSeedOf(msg.room, msg.lastTurnEnd)
        if (parsed) {
          commitRoomTurnTracker(
            parsed.seed
              ? seedRoomTurnEnds(roomTurnTrackerRef.current, [parsed.seed], roomRef.current)
              : forgetRoomTurnEnd(roomTurnTrackerRef.current, parsed.roomId),
          )
        }
        return
      }
      if (type === "room_waiting") {
        const waitingRoom = typeof msg.room === "string" ? msg.room : ""
        if (!waitingRoom) return
        const next = patchRoomWaiting(roomsRef.current, waitingRoom, msg.waiting, msg.waitingPrompt)
        roomsRef.current = next
        setRooms(next)
        return
      }
      if (type === "inbox_update") {
        const upserts = parseInboxEntries(msg.upserts)
        const removed = Array.isArray(msg.removed) ? msg.removed.filter((k): k is string => typeof k === "string") : []
        const next = applyInboxUpdate(inboxRef.current, upserts, removed)
        if (next !== inboxRef.current) {
          inboxRef.current = next as InboxEntry[]
          setInbox(next as InboxEntry[])
        }
        if (upserts.length) {
          commitRoomTurnTracker(seedRoomTurnEnds(roomTurnTrackerRef.current, inboxTurnSeedsOf(upserts), roomRef.current))
        }
        for (const { roomId: turnRoomId, at } of parseRemovedTurnKeys(removed)) {
          const prev = roomTurnTrackerRef.current.ends.get(turnRoomId)
          if (prev && prev.at <= at) commitRoomTurnTracker(forgetRoomTurnEnd(roomTurnTrackerRef.current, turnRoomId))
        }
        return
      }
      if (type === "schedule_update") {
        const roomId = typeof msg.room === "string" ? msg.room : ""
        if (roomId) {
          const next = { ...schedulesRef.current, [roomId]: parseScheduleEntries(msg.schedules) }
          schedulesRef.current = next
          setSchedulesByRoom(next)
        }
        return
      }
      if (type === "room_offline") {
        const offlineId = String(msg.room || "")
        setRooms((list) => patchRoomOffline(list, offlineId))
        roomsRef.current = patchRoomOffline(roomsRef.current, offlineId)
        commitRoomTurnTracker(trackRoomOfflineEdge(roomTurnTrackerRef.current, offlineId))
        if (offlineId && offlineId !== roomRef.current) return
        setBusy(false)
        setActivity("")
        onlineRef.current = false
        setOnline(false)
        setUiPrompt(null)
        setDialogs([])
        setExtStatus(null)
        resetTurn()
        setTurnEnd(null)
        scheduleOffline(offlineId)
        return
      }
      // B-1: feed other-room event frames to attention edge tracker before dropping -- rise, error, and fall
      // edges of other rooms can only be recorded here before handleEvent restricts to active room.
      if (type === "room_event" && msg.room && msg.room !== roomRef.current) {
        commitRoomTurnTracker(
          trackRoomEventEdge(roomTurnTrackerRef.current, String(msg.room), (msg.event || {}) as RoomTurnEvent, roomRef.current),
        )
      }
      if (msg.room && msg.room !== roomRef.current) return
      if (type === "delivery_receipts") {
        if (msg.room && msg.room === roomRef.current) applyFinalFrames(msg)
        return
      }
      if (type === "subscribed") {
        if (!traffic.confirmed(String(msg.room || ""), msg.id)) return
        if (msg.online) cancelOffline()
        onlineRef.current = !!msg.online
        setOnline(!!msg.online)
        // Offline at subscribe time is definite (selected finished session or local pi already shut down): show red bar immediately
        setRoomDown(!msg.online)
        busyRef.current = !!msg.busy
        setBusy(!!msg.busy)
        // May have missed turn_stopped while disconnected: relay says last turn was user-stopped, so skip completion/error signal
        if (msg.turnStopped === true) {
          stopRequestedRef.current = true
          turnErrorRef.current = false
        }
        if (!msg.busy) {
          finishTurn()
          setActivity("")
        } else {
          // Mounted/reconnected mid-turn: mark turn active even without agent_start so completion fires when it ends
          if (!turnActiveRef.current) startTurn()
          setActivity((prev) => prev || t("Outputting"))
        }
        if (msg.online) setNotice(clearConnectivity)
        // Queued lazy send: wait one tick after online ack (snapshot usually follows right after) before submitting,
        // avoiding an optimistic bubble wiped by the full snapshot.
        if (msg.online && msg.room) {
          const target = String(msg.room)
          const deviceId = selectedDeviceRef.current
          if (deviceId && roomRef.current === target) lazyRoomReadyRef.current(target, deviceId)
        }
        // Seed model state: snapshot omits model/thinkingLevel, and inferring from assistant messages stays blank on empty/non-assistant turns.
        // Pull get_state once after subscribe to backfill.
        // Throttle 3s per room so frequent resync/subscribe does not exhaust command channel or rate-limit tokens,
        // while switching rooms within 3s still fetches the new room's model name
        const pulled = lastStatePullRef.current
        const subRoom = String(msg.room || roomRef.current || "")
        if (msg.online && (pulled.room !== subRoom || Date.now() - pulled.at > 3000)) {
          lastStatePullRef.current = { room: subRoom, at: Date.now() }
          void commandSendRef.current("get_state").catch(() => {})
        }
        return
      }
      if (type === "snapshot") {
        // Enc rooms detour through the per-room decrypt chain (async);
        // plaintext rooms run the identical bookkeeping synchronously.
        const frameRoom = typeof msg.room === "string" ? msg.room : roomRef.current
        if (frameRoom && frameNeedsCrypto(frameRoom, msg)) {
          enqueueRoomCryptoTask(frameRoom, () => processEncSnapshot(msg))
          return
        }
        processSnapshotFrame(msg, Array.isArray(msg.messages) ? (msg.messages as AgentMessage[]) : [])
        return
      }
      if (type === "room_event") {
        const frameRoom = typeof msg.room === "string" ? msg.room : roomRef.current
        if (frameRoom && frameNeedsCrypto(frameRoom, msg)) {
          enqueueRoomCryptoTask(frameRoom, () => processEncRoomEvent(msg))
          return
        }
        processRoomEventFrame(msg, (msg.event || {}) as { type?: string })
        return
      }
      if (type === "room_state") {
        setBusy(!!msg.busy)
        if (msg.turnStopped === true) {
          stopRequestedRef.current = true
          turnErrorRef.current = false
        }
        if (!msg.busy) {
          finishTurn()
          setActivity("")
        } else {
          if (!turnActiveRef.current) startTurn()
          setActivity((prev) => prev || t("Outputting"))
        }
        return
      }
    }
    function rejectViewerToken(message: string, keepSaved = false) {
      authedRef.current = false
      setAuthed(false)
      setEverConnected(false)
      tokenRef.current = ""
      setToken("")
      resetLoginCrypto()
      if (!keepSaved) forgetLogin(connectingToken, false)
      navSync.reset()
      setSyncedMobileNav(null)
      setAuthError(message)
      setStatus(t("Not connected"))
      setRetryCount(0)
      setTrying(false)
      setUiPrompt(null)
      setDialogs([])
      setExtStatus(null)
      setTurnEnd(null)
      inboxRef.current = []
      setInbox([])
      schedulesRef.current = {}
      setSchedulesByRoom({})
      ws.close()
    }
    bindDisconnect(ws, gen, () => {
      if (!authedRef.current && activeWsUrl !== targetUrl && preferredEndpointRef.current?.url === activeWsUrl) preferredEndpointRef.current = null
      traffic.reset()
      navSync.disconnect()
      setRemoteControllers(EMPTY_CONTROLLERS_STATE)
      // Old task list is untrustworthy after disconnect; rebuilt from events after reconnect to avoid stale state.
      setTaskSnapshot(EMPTY_TASK_SNAPSHOT)
      // Dialog waiting is live per-connection state: clear on disconnect, relay replays pending items on reconnect
      setUiPrompt(null)
      setDialogs([])
      // B-2: denial receipts are also connection-scoped; clear on disconnect (reconnect replays pending dialogs, not old receipts)
      setDialogReceipts([])
      setExtStatus(null)
    })
  }, [
    navSync, traffic, bindDisconnect, clearConnectionHandlers, scheduleOffline, cancelOffline, takePendingRooms, completeRoomSwitch, resync, sendResync, channel, dispatch, finishTurn, resetTurn, purgeOutbox, targetUrl, commandTarget, relayId, acceptLogin, forgetLogin, loginSession, setToken, keyAuthBlockedFpRef, identityCoreRef, resetLoginCrypto,
    commitFlight, draftHydratedRef, draftOwnerRef, setDraftOwner, setDraft, setNotice, setLazySelection, startTurn, retractNoticeStack, rejectQueries,
    clearLazyTimers, applySnapshotModel, applySchedulesSnapshot, settleQuery, clearRoom, resetRoomSwitch, wakeRoomKeyWaiters, deferEncSnapshot,
    decryptAndStoreArchive, deferSessionCheck, noteCleanup, refreshSessionsSoon, ensureIdentityReady, noteRoomsCrypto, syncIdentityState, roomCryptoEntryOf, deferEncRoomEvent,
    noteDecryptFailures, noteRoomKeyInfo, noteRoomCryptoStatus, cryptoDrainRef, roomCryptoRef, noteFileCapped, awaitRoomKey, enqueueRoomCryptoTask,
  ])

  useEffect(() => {
    connectRef.current = connect
  }, [connect])

  const subscribe = useCallback((id: string, force = false) => {
    if (!id) return
    const room = roomsRef.current.find((item) => item.id === id)
    const key = sessionDraftKey(id, roomTarget(room, relayId))
    const sameOwner = key === draftOwnerRef.current
    // Any real switch to another room cancels unloaded-session send queue first
    // (switch session, switch device, new session all funnel here) so messages never hit the old session.
    // Force resubscribe to the same room (reconnect) keeps queue intact.
    const queued = lazySendRef.current
    if (queued && (queued.sessionId !== id || (room && queued.deviceId !== roomDeviceId(room)))) cancelLazySendRef.current(false)
    if (lazyPendingModelRef.current && lazyPendingModelRef.current.sessionId !== id) lazyPendingModelRef.current = null
    const lazySelected = lazySessionRef.current
    if (lazySelected) {
      // Subscribing to that exact unloaded session (started elsewhere): keep queue, clear synthetic entry only;
      // subscribing to a different room cancels queue to avoid misdelivery.
      if (lazySelected.id !== id) cancelLazySendRef.current(false)
      setLazySelection(null)
    }
    // Cancel pending offline timer: reconnect/forced resubscribe re-evaluates online state
    cancelOffline()
    if (roomRef.current === id && sameOwner && !force && !traffic.refused(id)) return
    // Switching rooms: clear old room's gap backfill flag / throttle to avoid sending `since` for old room to new room
    if (roomRef.current !== id) {
      if (pendingResyncRef.current && pendingResyncRef.current.room !== id) pendingResyncRef.current = null
      resyncAtRef.current = 0
    }
    setSelectionNonce((n) => n + 1)
    const sync = syncRef.current
    // Same room (reconnect / re-clicking active room) with existing mirror: request delta after seq without blanking
    const resume = sameOwner && roomRef.current === id && sync.room === id && !!sync.rev
    if (roomRef.current && roomRef.current !== id) pendingSwitchRef.current = false
    if (id === expectedRoomId.current) expectedRoomId.current = null
    roomRef.current = id
    // Opening an encrypted room re-arms the one-shot ACK request: if this
    // viewer still holds no ACK, resolving this room's key asks the
    // account's keyed ends for a fresh grant instead of relying on a
    // request that may have gone out while no keyed end was online.
    const cryptoEntry = roomCryptoRef.current.get(id)
    if (cryptoEntry?.enc) cryptoEntry.ackRequested = false
    lastRoomRef.current = id
    setRoomId(id)
    // Persistence failure does not affect subscribe (safeStore silently no-ops in private mode)
    safeStore.session.set("pi_room", id)
    safeStore.session.set("pi_room_login", JSON.stringify([loginSession.id, id]))
    onlineRef.current = !!room?.online
    setOnline(!!room?.online)
    setBusy(!!room?.busy)
    // Update ref synchronously: subscribe ack may arrive before this effect runs; avoid misjudging turn completion with old room busy
    busyRef.current = !!room?.busy
    if (!resume) {
      const targetDeviceId = (room ? roomDeviceId(room) : null) ?? selectedDeviceRef.current
      seedSessionModel(id, targetDeviceId, { fetchIfMissing: !room?.online })
      setQueue({ steering: [], followUp: [] })
      // Clear remote queue on room switch so prior session's pending items never leak into the new session.
      remoteQueueRef.current = emptyRemoteQueue()
      setRemoteQueueState(remoteQueueRef.current)
      // Clear task list on room switch so prior session's todo/plan never leaks into the new session.
      setTaskSnapshot(EMPTY_TASK_SNAPSHOT)
      // Isolate terminal/subagent entries per room: clear on switch, preserve as unknown on same-room resume.
      resetTerminals()
      setAgentState([])
      setUiPrompt(null)
      setDialogs([])
      setExtStatus(null)
      resetTurn()
      setTurnEnd(null)
      // B-2: clear denial receipts on room switch so they do not linger in the next room's composer
      setDialogReceipts([])
      // B-1: entering a room clears its other-room settlement record (user is already viewing it)
      commitRoomTurnTracker(forgetRoomTurnEnd(roomTurnTrackerRef.current, id))
      setNotice(null)
      setUsage(null)
      setRoomDown(false)
      setSnapshotPending(false)
      resetSendState()
      // Clear draft and images across room/device switches to avoid sending text written for Mac to Windows
      const pendingBackfill = pendingBackfillRef.current
      const backfillMismatch = !!(pendingBackfill?.targetRoomId && pendingBackfill.targetRoomId !== id)
      if (backfillMismatch) pendingBackfillRef.current = null
      const backfill = pendingBackfillRef.current
      pendingBackfillRef.current = backfillMismatch ? pendingBackfill : null
      // A fork may arrive before or after subscription. Preserve both existing
      // local text and edits made while the host was preparing the new session.
      if (!sameOwner) {
        persistDraftNow()
        setDraftOwner(key)
      }
      if (!sameOwner || !draftHydratedRef.current || backfill) {
        const existing = sameOwner && draftHydratedRef.current ? draftRef.current : readEditorDraft(key)
        draftHydratedRef.current = true
        setDraft(backfill ? mergeForkDraft(existing, backfill.text).text : existing)
      }
      if (backfill?.notice) {
        const notice = backfill.notice
        setNotice({ text: notice, tone: "warn" })
        // room_list auto-switch emits "Switched to..." right after subscribe.
        // Re-assert at end of batch so fork's "Restored to composer" stays the last visible notice.
        window.setTimeout(() => {
          if (draftOwnerRef.current === key) setNotice({ text: notice, tone: "warn" })
        }, 0)
      }
      if (!sameOwner) {
        clearPendingImages()
        clearPendingFiles()
      }
      dispatch({ type: "reset" })
      syncRef.current = emptySync(id)
      // Room switch: backfill window cache applied only to previous room (UI relay M-5).
      historyCacheRef.current = null
    }
    resyncAtRef.current = Date.now()
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      const frame = resume ? { type: "subscribe", room: id, since: { rev: sync.rev, seq: sync.seq } } : { type: "subscribe", room: id }
      traffic.subscribe(ws, frame, () => wsRef.current === ws && roomRef.current === id && authedRef.current)
      socketRoomRef.current = id
    }
  }, [traffic, cancelOffline, clearPendingFiles, clearPendingImages, dispatch, resetTurn, resetTerminals, seedSessionModel, setDraftOwner, draftRef, draftOwnerRef, draftHydratedRef, setDraft, persistDraftNow, setNotice, roomCryptoRef, resetSendState, setLazySelection, relayId, loginSession])

  useEffect(() => {
    subscribeRef.current = subscribe
  }, [subscribe])

  /* ---- Dialog answering (O2): switch forwarding (device-side switch state owned by useRelaySwitchSync) ---- */
  const legacyStyle = useLegacyStyle()

  // Forward switch change (final channel: UI -> relay command -> bridge) only when local value diverges from baseline (explicit user
  // change); relay stores current value and re-applies on bridge reconnect. Depend on extStatus to re-evaluate when device reports arrive.
  useEffect(() => {
    if (!authed || !roomId) return
    const entry = dialogSyncRef.current.get(roomId) ?? switchSyncEntryInit()
    dialogSyncRef.current.set(roomId, entry)
    const current = String(legacyStyle.dialogRemoteAnswer)
    if (!switchSyncShouldPush(entry, current)) return
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify({ type: "dialog_answer_switch", room: roomId, enabled: legacyStyle.dialogRemoteAnswer }))
      dialogSyncRef.current.set(roomId, switchSyncAfterPush(entry, current))
    } catch {}
  }, [authed, roomId, legacyStyle.dialogRemoteAnswer, extStatus, dialogSyncRef])

  /* ---- G1/G2 switch pushes share one road and one discipline (switchSync:
   * the device owns the state; a frame is sent only when the local value
   * deviates from the baseline; the relay stores the value and re-sends it
   * when the bridge reconnects). ---- */
  const askGate = useAskGatePrefs()
  // ask_user push, same discipline as remote-answer / approval-gate: never
  // on connect or room entry, only on an explicit user change. extStatus is
  // a dependency so the push is re-evaluated when a device report lands
  // (mode / baseline change).
  useEffect(() => {
    if (!authed || !roomId) return
    const entry = askSyncRef.current.get(roomId) ?? switchSyncEntryInit()
    askSyncRef.current.set(roomId, entry)
    const current = String(askGate.askUserEnabled)
    if (!switchSyncShouldPush(entry, current)) return
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify({ type: "ask_user_switch", room: roomId, enabled: askGate.askUserEnabled }))
      askSyncRef.current.set(roomId, switchSyncAfterPush(entry, current))
    } catch {}
  }, [authed, roomId, askGate.askUserEnabled, extStatus, askSyncRef])

  // Approval gate follows the same switchSync rule: device is owner, do not send unless diverged from baseline.
  useEffect(() => {
    if (!authed || !roomId) return
    const entry = gateSyncRef.current.get(roomId) ?? switchSyncEntryInit()
    gateSyncRef.current.set(roomId, entry)
    const current = String(askGate.approvalGateEnabled) + "|" + askGate.approvalGateTier
    if (!switchSyncShouldPush(entry, current)) return
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify({ type: "approval_gate_switch", room: roomId, enabled: askGate.approvalGateEnabled, tier: askGate.approvalGateTier }))
      gateSyncRef.current.set(roomId, switchSyncAfterPush(entry, current))
    } catch {}
  }, [authed, roomId, askGate.approvalGateEnabled, askGate.approvalGateTier, extStatus, gateSyncRef])

  const loadSessions = useCallback((deviceId: string) => {
    if (!deviceId || legacyRef.current || deviceId === UNREGISTERED_DEVICE_ID) return
    if (devicesRef.current.some(device => device.id === deviceId && device.roomOnly)) return
    // Per-device sequence counter: concurrent fetches on one device must never discard another device's response
    const tickets = sessionTickets.current
    // An interrupted read must be retried, even on an immediate reconnect.
    if (deviceId === selectedDeviceRef.current) lastSessionsAtRef.current = 0
    const ticket = tickets.issue(deviceId)
    sessionsInFlight.current += 1
    setSessionsLoading(true)
    void sendQuery({ type: "get_sessions", deviceId })
      .then((msg) => {
        // Apply only the latest request for this device without touching other devices' lists
        if (!tickets.isCurrent(deviceId, ticket) || legacyRef.current) return
        if (deviceId === selectedDeviceRef.current) lastSessionsAtRef.current = Date.now()
        // Sessions deleted in this browser (P8 R25): hide even from stale pre-index responses
        const owner = { deviceId, relayId, accountId: serverRef.current.accountId || "admin" }
        const fetched = withoutDeletedSessions(parseSessionList(msg.sessions), hiddenFor(readDeletedSessions(deletedStorage(), Date.now()), owner))
        // B1: if a purge occurred on this device after request launch, response may be a pre-purge snapshot -- filter purged rows before committing
        // rather than overwriting blindly (P9 purge omits R25 localStorage hide table per D6).
        setSessionsByDevice((prev) => ({ ...prev, [deviceId]: withoutPurgedSessions(fetched, purgedIdsOf(purgedSessionsRef.current, deviceId)) as SessionEntry[] }))
        setTruncatedByDevice((prev) => ({ ...prev, [deviceId]: msg.truncated === true }))
      })
      .catch((error: unknown) => {
        if (!tickets.isCurrent(deviceId, ticket)) return
        const code = errorCode(error)
        if (code === "closed") return
        if (serverRef.current.proto < 4 && (isUnknownType(error) || (code === "timeout" && devicesRef.current.length === 0))) {
          legacyRef.current = true
          deviceModeRef.current = false
          setDeviceMode(false)
          return
        }
        if (code === "no_device" && deviceId === UNREGISTERED_DEVICE_ID) return
        setNotice({ text: deviceErrorText(error), tone: "bad" })
      })
      .finally(() => {
        sessionsInFlight.current = Math.max(0, sessionsInFlight.current - 1)
        if (sessionsInFlight.current === 0) setSessionsLoading(false)
      })
  }, [sendQuery, setNotice, relayId])

  const clearPending = useCallback((deviceId: string, keepResolved = false) => {
    // Start cancelled / timed out: drop entry from resolvedArmingAt since no room_list will settle it (append-only, UI low-risk).
    // keepResolved = room found in roster (success): retain marker while harness_start ack is still pending so ack recognizes it as settled
    // instead of reporting "start cancelled" and losing the first message; clean up already-acknowledged entries.
    const at = pendingWatchRef.current[deviceId]?.at ?? armingRef.current[deviceId]?.at
    if (at !== undefined && !(keepResolved && armingRef.current[deviceId]?.at === at)) resolvedArmingAt.current.delete(at)
    delete pendingWatchRef.current[deviceId]
    delete armingRef.current[deviceId]
    setCommandInFlight((prev) => {
      if (!prev[deviceId]) return prev
      const next = { ...prev }
      delete next[deviceId]
      return next
    })
    setPendingStarts((prev) => {
      if (!prev[deviceId]) return prev
      const next = { ...prev }
      delete next[deviceId]
      return next
    })
  }, [])

  useEffect(() => {
    loadSessionsRef.current = loadSessions
    clearPendingRef.current = clearPending
  }, [loadSessions, clearPending])

  useEffect(() => {
    if (!deviceMode || !selectedDeviceId) return
    loadSessions(selectedDeviceId)
  }, [deviceMode, selectedDeviceId, loadSessions])

  // On auto/manual device switch, clear unloaded selection if owned by previous device to avoid sending old session via new device composer
  useEffect(() => {
    const lazy = lazySessionRef.current
    if (!lazy) return
    if (selectedDeviceId && lazy.deviceId === selectedDeviceId) return
    cancelLazySendRef.current(false)
    clearRoom()
  }, [selectedDeviceId, clearRoom])

  useEffect(() => {
    if (!token) return
    stopRef.current = false
    connectRef.current()
    const refreshTimers = sessionRefreshTimersRef.current
    const stopHeartbeat = watchRelayHeartbeat(
      () => wsRef.current, () => authedRef.current, () => receivedRef.current, reconnect, suspendConnection,
    )
    return () => {
      traffic.reset()
      navSync.disconnect()
      stopRef.current = true
      clearConnectionHandlers()
      stopHeartbeat()
      if (resyncTimerRef.current) window.clearTimeout(resyncTimerRef.current)
      resyncTimerRef.current = null
      // Main effect unmount: clear lazy send / send ack / session refresh timers so nothing calls setState after unmount
      clearLazyTimers()
      clearSendAckTimer()
      for (const timer of refreshTimers) window.clearTimeout(timer)
      refreshTimers.clear()
      setRetryAt(null)
      cancelOffline()
      channel.dispose(t("Connection closed"))
      rejectQueries(new RelayError("closed", t("Connection closed")))
      wsRef.current?.close()
      wsRef.current = null
    }
  }, [navSync, traffic, token, relayUrl, cancelOffline, channel, reconnect, suspendConnection, clearConnectionHandlers, clearLazyTimers, clearSendAckTimer, rejectQueries])

  /** Clear transient state on logout, server switch or a matching sign-out in another tab. */
  const resetLogin = useCallback(() => {
    navSync.reset()
    setSyncedMobileNav(null)
    traffic.reset()
    clearConnectionHandlers()
    ++genRef.current
    stopRef.current = true
    resetLoginCrypto()
    adminTokenRef.current = ""
    pairLookupStashRef.current = null
    setAdminToken("")
    tokenRef.current = ""
    authedRef.current = false
    setToken("")
    setAuthed(false)
    setRemoteControllers(EMPTY_CONTROLLERS_STATE)
    setEverConnected(false)
    setAuthError("")
    setStatus(t("Not connected"))
    setRetryAt(null)
    setRetryCount(0)
    setTrying(false)
    cancelLazySendRef.current(false)
    clearLazyTimers()
    lazyPendingModelRef.current = null
    lazyCatalogRef.current = null
    resetModelState(true)
    clearRoom()
    dispatch({ type: "reset" })
    roomsRef.current = []
    setRooms([])
    // B-1: discard other-room settlement records along with roster (receipts already cleared by clearRoom)
    roomTurnTrackerRef.current = emptyRoomTurnTracker()
    setRoomTurnEnds([])
    devicesRef.current = []
    setDevices([])
    deviceModeRef.current = false
    setDeviceMode(false)
    selectedDeviceRef.current = null
    setSelectedDeviceId(null)
    setNotice(null)
    lastRoomRef.current = ""
    setDraft("")
    // Session archive cache / backfill window / draft baseline belong to this login: clear on logout (UI relay M-4)
    archivesRef.current.clear()
    setArchiveTick((n) => n + 1)
    historyCacheRef.current = null
    clearTabDrafts()
    clearDraftImages()
    resetDraftBaseline()
    clearPendingImages()
    clearPendingFiles()
    setUsage(null)
    setModel("")
    setModelMeta({})
    setThinkingLevel("")
    // outbox belongs to this login: clear on logout so switching tokens never sends prior account's queued messages
    bindNewSessionDraft("", "")
    clearLoginOutbox()
  }, [clearConnectionHandlers, navSync, traffic, clearPendingFiles, clearPendingImages, dispatch, setToken, setAdminToken, resetLoginCrypto, clearLoginOutbox, setDraft, resetDraftBaseline, setNotice, clearRoom, clearLazyTimers, resetModelState])

  const logout = useCallback(() => {
    forgetLogin(tokenRef.current, true)
    resetLogin()
  }, [forgetLogin, resetLogin])
  usePeerLogout(loginSession, resetLogin)

  const login = useCallback((value: string) => {
    const next = value.trim()
    if (hasTeamCredential(next)) { setAuthError(teamCredentialHint()); return }
    if (!next) { setAuthError(t("Enter viewerToken")); return }
    tokenRef.current = next
    setEverConnected(false)
    setAuthError("")
    beginLogin(relayUrl, next)
  }, [beginLogin, relayUrl])

  /** Switching only selects a server. A successful handshake remembers its token. */
  const switchServer = useCallback(
    (rawUrl: string, opts?: { token?: string; name?: string }): { ok: true; url: string; host: string } | { ok: false; error: string } => {
      const parsed = parseRelayInput(rawUrl)
      if ("error" in parsed) return { ok: false, error: parsed.error }
      const next = (opts?.token ?? parsed.token ?? "").trim()
      if (hasTeamCredential(next)) return { ok: false, error: teamCredentialHint() }
      if (targetUrl === parsed.wsUrl && next && tokenRef.current === next) {
        return { ok: true, url: parsed.wsUrl, host: parsed.host }
      }
      if (tokenRef.current) { loginSession.detach(); resetLogin() }
      tokenRef.current = next
      beginLogin(parsed.wsUrl, next, opts?.name || parsed.name)
      setAuthError("")
      return { ok: true, url: parsed.wsUrl, host: parsed.host }
    },
    [targetUrl, resetLogin, beginLogin, loginSession],
  )

  const clearCustomServer = useCallback(() => {
    logout()
    beginLogin("", "")
  }, [logout, beginLogin])

  /** Acceptance can precede actual injection. Keep queued and unobservable
   * sends awaiting a verdict instead of marking them as delivered. */
  const noteSendAccepted = useCallback((roomId: string, cid: string, data: unknown) => {
    const disposition = isRecord(data) && typeof data.disposition === "string" ? data.disposition : ""
    if (disposition === "queued" || (roomId !== "" && roomCryptoEntryOf(roomId).status === "crypto-required")) {
      dispatch({ type: "send-queued", cid })
      // E2: the bubble just parked in "awaiting". Outbox-backed sends
      // are swept through their entry; a direct send has no entry, so
      // track the cid for the same confirm sweep (no-op when backed).
      noteDirectAwaiting(roomId, cid)
    }
  }, [dispatch, noteDirectAwaiting, roomCryptoEntryOf])

  /** retryKey: passed when retrying a failed bubble; under v4 drops old bubble before sending a new one */
  const sendText = useCallback(async (textOverride?: string, retryKey?: string, initial?: InitialPrompt) => {
    if (retryKey && !transcriptRef.current.items.some(item => item.kind === "user" && item.key === retryKey && item.failed)) return
    if (initial && (!initial.unchanged() || initial.roomId !== roomRef.current ||
        (lazySessionRef.current?.deviceId ?? commandTarget(initial.roomId)?.deviceId) !== initial.deviceId)) return
    clearRetryFallback(false)
    const status = roomCryptoRef.current.get(roomRef.current)?.status
    if (!lazySessionRef.current && status && status !== "ready") return
    const text = (textOverride ?? draftRef.current).trim()
    const fromDraft = textOverride === undefined
    // P3-2: allow image-only send (empty text with pending images; delivered via content array);
    // P3-4: allow mention-only send too. Calls with override text (retry, etc.) keep legacy rule and reject blank text.
    if (!text && !initial?.retryImages?.length && !(fromDraft && (pendingImagesRef.current.length > 0 || pendingFilesRef.current.length > 0))) return
    // P3-4: expand mention chips to trailing @path lines during assembly (canonical format, see mention.ts);
    // bubble and wire frame both carry expanded text, so retries never double-expand.
    const attachedFiles = fromDraft ? [...pendingFilesRef.current] : []
    const wireText = expandMentionText(text, attachedFiles)
    // Previewed unloaded session: route sends (including failed bubble retries) through queueLazySend instead of "select a session first".
    const lazy = lazySessionRef.current
    if (lazy) {
      if (lazySendRef.current) {
        setNotice({ text: t("Loading session and sending. Please wait"), tone: "warn", codes: ["progress"] })
        return
      }
      const queued = queueLazySendRef.current(lazy, wireText, { fromDraft, retryKey, retryImages: initial?.retryImages })
      if (queued && attachedFiles.length) clearPendingFiles()
      return
    }
    if (!roomRef.current) {
      // No session to queue: show offline hint if disconnected, else prompt to select a session; keep text in composer
      setNotice({ text: authedRef.current ? t("Select a session on the left first; the message will remain in the input box.") : OFFLINE_SEND_COPY, tone: "warn" })
      return
    }
    // Replace a failed outbox message atomically. Cancel then enqueue could
    // lose the only durable copy if the second storage operation failed.
    const retryCid = retryKey ? bubbleCid(retryKey) : ""
    if (retryCid && outboxOf(outboxRef.current, roomRef.current).some((item) => item.cid === retryCid)) {
      outboxRetry(retryCid)
      return
    }
    // S5 (P5.6): queue to page outbox when disconnected / room offline / device offline / browser offline; replay in order on recovery.
    // Also queue behind in-flight outbox replay to preserve order (online fast path unchanged when outbox is empty).
    const offline = sendOffline()
    const target = targetOf(roomRef.current)
    const backlog = loadingQueue.current || outboxOf(outboxRef.current, roomRef.current, target).some((entry) => entry.status !== "failed")
    // First prompts are conditional on a particular host configuration.
    // The general outbox has no way to preserve those conditions.
    if (initial && (offline || backlog)) {
      setNotice({ text: t("Message not sent. Review the draft and settings before sending."), tone: "warn" })
      return
    }
    if (offline || backlog) {
      // Images are too large for localStorage: leave image message in composer
      if (fromDraft && pendingImagesRef.current.length > 0) {
        setNotice({ text: t("Messages with images can't be queued while offline. The message will remain in the input box; send it once you're connected."), tone: "warn" })
        return
      }
      const roomId = roomRef.current
      if (!target) {
        setNotice({ text: OFFLINE_SEND_COPY, tone: "warn" })
        return
      }
      const queuedCid = newCid()
      const dedupeKey = newDedupeKey()
      if (!channel.acceptsMessage(roomId, "follow_up", wireText, queuedCid, undefined, dedupeKey)) {
        setNotice({ text: payloadLimitMessage(), tone: "bad" })
        return
      }
      if (!sendLock.current.acquire(queuedCid)) return
      const editor = captureDraft()
      const active = () => editor.active() && roomRef.current === roomId && sameTarget(target, targetOf(roomId))
      const finish = fromDraft ? holdQueuedDraft() : undefined
      const next = await commitShared({ type: "enqueue", roomId, target, mode: sendModeRef.current, cid: queuedCid, dedupeKey, text: wireText, at: Date.now() }, active)
      const queued = next ? outboxOf(next, roomId, target) : []
      const saved = queued.some(entry => entry.cid === queuedCid)
      finish?.(saved)
      if (!sendLock.current.release(queuedCid) || !active()) return
      if (!saved) {
        // Storage failure (unavailable / quota full / session queue full): fall back without pretending it was queued
        setNotice({ text: OFFLINE_SEND_COPY, tone: "warn" })
        return
      }
      if (attachedFiles.length) dropSentPendingFiles(attachedFiles)
      if (retryKey) dispatch({ type: "drop", key: retryKey })
      if (offline) {
        const linkDown = !authedRef.current || navigator.onLine === false
        setNotice({
          text: tpl`${linkDown ? t("Currently offline") : t("This device is not connected")}; ${queued.length} queued. They will be sent in order ${linkDown ? t("Reconnect") : t("Go online")}.`,
          tone: "warn",
        })
      }
      return
    }
    // A retry owns the original images. Never use the next draft's attachments.
    const attached = fromDraft ? [...pendingImagesRef.current] : initial?.retryImages ?? []
    const imageOwner = draftOwnerRef.current
    const ticket = imageTicket.current
    const filesTicketSnapshot = filesTicket.current
    const attachedPlan = planSendImages(attached)
    const images = attachedPlan.images
    if (attachedPlan.notice) {
      setNotice({ text: attachedPlan.notice, tone: "warn" })
      if (retryKey || (!wireText && !images?.length)) return
    }

    // Acquire sync lock before clearing draft/emitting bubble: blocks same-tick second Enter immediately.
    const cid = newCid()
    const plan = deliveryPlan(sendModeRef.current, busyRef.current)
    const wireCid = hasCap(serverRef.current, "msg.cid") ? cid : ""
    if (!channel.acceptsMessage(roomRef.current, plan.command, wireText, wireCid, images)) {
      setNotice({ text: payloadLimitMessage(), tone: "bad" })
      return
    }
    if (!sendLock.current.acquire(cid)) return
    noteLocalEchoCid(cid)
    setSendingSend(true)
    clearSendAckTimer()
    sendAckTimer.current = window.setTimeout(() => {
      sendAckTimer.current = null
      // Release only if this lock is still current; late acks never clear the next message's lock.
      if (!sendLock.current.release(cid)) return
      setSendingSend(false)
      setLastFailure({ retryable: true, text: wireText, at: Date.now() })
      setFailurePulse(true)
      pushNotice({
        level: "warning",
        title: t("Send confirmation timed out"),
        body: t("No confirmation received within 8 seconds. The message may have been delivered; check the session before deciding whether to resend."),
        dedupeKey: "composer.ack-timeout",
      })
    }, ACK_TIMEOUT_MS)

    if (fromDraft) setDraft("")
    // Bubble always carries local cid (legacy relay lacks msg.cid); wire frame includes cid only when server supports it.
    if (retryKey) dispatch({ type: "drop", key: retryKey })
    dispatch({ type: "echo", text: wireText, images, cid, expectedSelection: initial?.expected })
    try {
      // The command channel only looks up the result of an automated write retry.
      const args: Record<string, unknown> = wireCid ? { message: wireText, cid: wireCid } : { message: wireText }
      if (images) args.images = images
      if (initial) args.expectedSelection = initial.expected
      const targetRoom = roomRef.current
      const accepted = await commandSendRef.current(plan.command, args, targetRoom)
      if (initial) {
        if (!retryKey && initial.unchanged()) {
          setDraft("")
          persistDraftNow()
        }
        initial.onAccepted?.()
      }
      // The result is the device's accept-time truth (see noteSendAccepted):
      // a queued disposition moves the bubble to awaiting right away,
      // instead of leaving it at "sending" until pi consumes the message.
      if (targetRoom) noteSendAccepted(targetRoom, cid, accepted)
      if (sendLock.current.release(cid)) {
        clearSendAckTimer()
        setSendingSend(false)
        setLastFailure(null)
      }
      // Clear images only on send success; keep newly added/removed images if ticket changed,
      // but always drop the exact images just sent so they are not sent twice.
      if (attached.length) {
        if (!retryKey && imageTicket.current === ticket) clearPendingImages()
        else dropSentPendingImages(attached)
        // If the user left this room its composer no longer runs the persistence effect.
        if (imageOwner !== draftOwnerRef.current && !dropSentDraftImages(imageOwner, attached)) {
          setNotice({ text: t("Sent images could not be removed from the draft. Check attachments before sending again."), tone: "warn" })
        }
      }
      // Same rule for mention chips: clear only on success, keep newly added ones, drop sent ones.
      if (attachedFiles.length) {
        if (filesTicket.current === filesTicketSnapshot) clearPendingFiles()
        else dropSentPendingFiles(attachedFiles)
      }
    } catch (error) {
      if (initial && roomRef.current !== initial.roomId) return
      const message = error instanceof Error ? error.message : t("Send failed")
      const retryable = (error as { retryable?: boolean }).retryable !== false
      if (sendLock.current.release(cid)) {
        clearSendAckTimer()
        setSendingSend(false)
        setLastFailure({ retryable, text: wireText, at: Date.now() })
        setFailurePulse(true)
      }
      // Failure stays on the bubble only: keep bubble (drop:false), do not restore draft/text. Keep images in composer.
      dispatch({ type: "send-failed", cid, error: message, drop: false, unknown: deliveryUnknown(errorCode(error)) })
    }
  }, [pendingImagesRef, imageTicket, channel, commandTarget, persistDraftNow, targetOf, bubbleCid, outboxRetry, clearPendingFiles, clearPendingImages, clearSendAckTimer, commitShared, captureDraft, holdQueuedDraft, loadingQueue, dispatch, dropSentPendingFiles, dropSentPendingImages, noteLocalEchoCid, pushNotice, sendOffline, setNotice, draftRef, setDraft, outboxRef, noteSendAccepted, pendingFilesRef, clearRetryFallback, filesTicket, draftOwnerRef, roomCryptoRef])

  /**
   * outbox replay (P5.6): when current session is sendable, drain entries strictly in FIFO order, awaiting each result before next.
   * Each entry is claimed once (queued -> replaying) with its queued cid and dedupeKey:
   * The relay deduplicates matching commands and reserves forwarded message IDs.
   * Never resend an in-flight entry automatically. Explicit retries use a new cid.
   */
  const replayingOutboxRef = useRef(false)
  /** Pause replay after unsent frame (socket just dropped) until connectivity state changes, avoiding spin loops */
  const outboxHoldRef = useRef(false)
  const replayOutbox = useCallback(async () => {
    if (replayingOutboxRef.current || outboxHoldRef.current) return
    replayingOutboxRef.current = true
    // This replay batch already started a turn via prompt: busy lags until pi event returns, so sending another prompt
    // would fail with "Session busy" (L3 L19: 2 queued offline, only 1 arrived). Send subsequent items as steer / follow_up (pi still delivers directly when idle)
    let startedTurn = false
    try {
      for (;;) {
        const roomId = roomRef.current
        if (!roomId || lazySessionRef.current || sendOffline()) return
        const access = roomCryptoRef.current.get(roomId)?.status
        if (access && access !== "ready") return
        const target = targetOf(roomId)
        if (!target || !await flushPurges()) return
        const owner = outboxOwnerRef.current
        const candidate: OutboxEntry | null = nextReplay(outboxRef.current, roomId, target)
        if (!candidate) return
        if (pendingOutboxCancels.has(candidate.cid)) {
          if (!await cancelOutboxEntry(roomId, candidate.cid)) return
          continue
        }
        const claimed = await commitFlight({ type: "replay", roomId, target, cid: candidate.cid, owner, at: Date.now() })
        if (!claimed) return
        // A storage event may already have run while this replay was busy.
        // If we lost the claim, re-read the head. A different tab's active
        // claim stops nextReplay, and a canceled head is never sent.
        const entry = claimedOutboxEntry(claimed, roomId, candidate.cid, owner, target)
        if (!entry) continue
        // A committed transaction owns this item until handoff, requeue
        // or a delivery receipt. Never send a stale foreground selection.
        if (roomRef.current !== roomId || !sameTarget(target, targetOf(roomId)) || lazySessionRef.current || sendOffline()) {
          await commitFlight({ type: "requeue", roomId, cid: entry.cid, owner })
          startedTurn = false
          continue
        }
        if (pendingOutboxCancels.has(entry.cid)) {
          if (!await commitFlight({ type: "requeue", roomId, cid: entry.cid, owner })) return
          if (!await cancelOutboxEntry(roomId, entry.cid)) return
          continue
        }
        if (hasReceipt(entry) || !claimedOutboxEntry(outboxRef.current, roomId, entry.cid, owner, target)) continue
        noteLocalEchoCid(entry.cid)
        dispatch({ type: "echo", text: entry.text, cid: entry.cid, outboxOrigin: true })
        const plan = deliveryPlan(entry.mode ?? sendModeRef.current, busyRef.current || startedTurn)
        const confirmable = hasCap(serverRef.current, "msg.cid")
        const args: Record<string, unknown> = confirmable ? { message: entry.text, cid: entry.cid } : { message: entry.text }
        try {
          const accepted = await channel.command(roomId, plan.command, args, lostMessageFor(plan.command), entry.dedupeKey)
          if (plan.command === "prompt") startedTurn = true
          // Same accept-time truth as a direct send: when the device parks
          // the replayed message in its queue (busy pi), the transcript
          // bubble for this cid must say awaiting too -- the outbox tail
          // card that carries the awaiting copy is suppressed whenever a
          // same-cid transcript bubble exists, so the bubble itself is the
          // only surface the user actually sees (round-2 B-3 live shape).
          noteSendAccepted(roomId, entry.cid, accepted)
          // B-3: a command result only proves the device accepted the call --
          // the message may still wait in the device queue behind a long
          // turn. With the cid on the wire, park the entry in "awaiting"
          // until the device confirms pi consumed it (delivered), reports
          // the injection failed, or the confirm sweep gives up on it.
          // Without cid support there is no confirmation to wait for, so
          // keep the old handoff-level semantics.
          if (confirmable) await commitFlight({ type: "handoff", roomId, cid: entry.cid, at: Date.now(), owner })
          else await commitFlight({ type: "sent", roomId, cid: entry.cid, owner })
        } catch (error) {
          const code = errorCode(error)
          if (OUTBOX_REQUEUE_CODES.has(code)) {
            const requeued = await commitFlight({ type: "requeue", roomId, cid: entry.cid, owner })
            dispatch({ type: "send-failed", cid: entry.cid, error: "", drop: true })
            if (roomRef.current !== roomId || !sameTarget(target, targetOf(roomId))) {
              startedTurn = false
              continue
            }
            // A reconnect lookup can prove the old socket went away before
            // dispatch. The new socket is already live. Reclaim the same
            // queue head through storage, checking cancellations and receipts.
            if (requeued && code === "offline" && (error as CodedError).notForwarded) continue
            outboxHoldRef.current = true
            return
          }
          const message = error instanceof Error ? error.message : t("Send failed")
          await commitFlight({ type: "fail", roomId, cid: entry.cid, error: message, unknown: deliveryUnknown(code), owner })
          dispatch({ type: "send-failed", cid: entry.cid, error: message, drop: false, unknown: deliveryUnknown(code) })
        }
        if (roomRef.current !== roomId || !sameTarget(target, targetOf(roomId))) startedTurn = false
      }
    } finally {
      replayingOutboxRef.current = false
    }
  }, [cancelOutboxEntry, channel, roomCryptoRef, flushPurges, targetOf, commitFlight, dispatch, noteLocalEchoCid, outboxOwnerRef, outboxRef, hasReceipt, sendOffline, pendingOutboxCancels, noteSendAccepted])
  // Unpause whenever connection, room, device, or browser online state changes (effect order runs before replay below)
  useEffect(() => {
    outboxHoldRef.current = false
  }, [authed, online, roomId, devices, selectedDeviceId, deviceMode, browserOnline, lazySession])
  useEffect(() => {
    void replayOutbox()
  }, [authed, online, roomId, devices, selectedDeviceId, deviceMode, browserOnline, lazySession, outboxState, replayOutbox, roomCryptoStatuses])
  /**
   * B-3 confirmation sweep: awaiting entries past confirm timeout without device ack (device process died,
   * frame dropped) -> transition to failed (unknown outcome), keeping text in outbox for manual retry
   * rather than stuck forever on "awaiting". Late `delivered` still settles it
   * (reducer accepts delivered for failed too).
   */
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now()
      // Recheck the latest persisted state in the reducer so a new handoff
      // cannot expire based on this tab's older replay timestamp.
      if (Object.values(outboxRef.current.byRoom).some(list => list.some(entry => outboxFlightExpired(entry, now)))) {
        void commitFlight({ type: "recover", now, error: DELIVERY_CONFIRM_TIMEOUT_COPY })
      }
      // E2: direct-send bubbles parked in "awaiting" have no outbox
      // entry for the loop above; sweep them on the same cycle, with
      // the same confirm bound and the same failed (unknown) outcome.
      // A tracked cid whose bubble is no longer in front of the user
      // (room switched, snapshot replaced it) simply stops being
      // tracked -- there is nothing left to mark.
      if (directAwaitingRef.current.size) {
        const items = transcriptRef.current.items
        for (const [cid, since] of [...directAwaitingRef.current]) {
          if (now - since < OUTBOX_DELIVERY_CONFIRM_MS) continue
          directAwaitingRef.current.delete(cid)
          const item = items.find((entry) => entry.kind === "user" && entry.cid === cid)
          if (item && item.kind === "user" && item.status === "awaiting") {
            dispatch({ type: "send-failed", cid, error: DELIVERY_CONFIRM_TIMEOUT_COPY, drop: false, unknown: true })
          }
        }
      }
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [commitFlight, dispatch, outboxRef])

  /** Queue panel "Cancel": queued / failed can be cancelled; in-flight cannot */
  const outboxCancel = useCallback((cid: string) => {
    const roomId = roomRef.current
    if (!roomId) return
    void cancelOutboxEntry(roomId, cid)
  }, [cancelOutboxEntry])
  const outbox = useMemo(() => outboxOf(outboxState, roomId, roomTarget(rooms.find(room => room.id === roomId), relayId)),
    [outboxState, roomId, rooms, relayId])

  const abort = useCallback(async () => {
    const room = roomRef.current
    if (!room || stopFlightRef.current) return
    const flight = Symbol()
    const target = commandTarget(room)
    const active = () => stopFlightRef.current === flight && roomRef.current === room
    stopFlightRef.current = flight
    // Suppress a completion badge immediately. The host still owns busy state
    // until the stop succeeds or a terminal event ends this turn.
    stopRequestedRef.current = true
    clearRetryFallback(false)
    try {
      try {
        await commandSendRef.current("abort")
      } catch (error) {
        if (!active()) return
        const legacy = errorCode(error) === "unknown_command" ||
          (!hasCap(serverRef.current, "err.v4") && error instanceof Error && /unknown command/i.test(error.message))
        if (!legacy) throw error
        await channel.raw({ type: "abort", room, expectedDeviceId: target?.deviceId, expectedAccountId: target?.accountId, expectedClearedAt: target ? target.clearedAt || 0 : undefined })
      }
      if (!active()) return
      turnActiveRef.current = false
      turnEmittedRef.current = true
      turnErrorRef.current = false
      setBusy(false)
      setActivity("")
    } catch (error) {
      if (!active()) return
      stopRequestedRef.current = false
      if (error instanceof Error && errorCode(error) !== "no_room") setNotice({ text: error.message, tone: "bad" })
    } finally {
      if (active()) stopFlightRef.current = null
    }
  }, [channel, commandTarget, clearRetryFallback, setNotice])

  /** Restore the fork draft whether the command or the subscription arrives first. */
  const restoreDraftAfterSwitch = useCallback((originRoom: string, text: string, notice = "", targetRoomId?: string) => {
    if (!text) return
    const show = () => {
      if (notice) setNotice({ text: notice, tone: "warn" })
    }
    if (roomRef.current !== originRoom) {
      if (!targetRoomId || roomRef.current === targetRoomId) {
        setDraft(mergeForkDraft(draftRef.current, text).text)
        show()
        return
      }
    }
    pendingBackfillRef.current = { text, notice, targetRoomId }
  }, [draftRef, setDraft, setNotice])

  const runDeviceCommand = useCallback(async (deviceId: string, command: string, args?: Record<string, unknown>) => {
    if (deviceId === UNREGISTERED_DEVICE_ID || devicesRef.current.some(device => device.id === deviceId && device.roomOnly)) {
      const room = roomsRef.current.find(item => item.id === roomRef.current && item.online && roomDeviceId(item) === deviceId)
      if (room && command === "get_available_models") return channel.command(room.id, command, args)
      throw new RelayError("no_device", t("Connect the device to use this action. Active chats remain available."))
    }
    const harness = command === "harness_start"
    const timeout = harness ? HARNESS_START_TIMEOUT_MS : DEVICE_COMMAND_TIMEOUT_MS
    const lost = harness ? COPY.requestTimeout : t("Command did not respond")
    const data = await channel.deviceCommand(deviceId, command, args, timeout, lost)
    if (command === "get_available_models" && devicesRef.current.some(device => device.id === deviceId)) recordDeviceModels(deviceId, data)
    return data
  }, [channel, recordDeviceModels])

  useEffect(() => {
    runDeviceCommandRef.current = runDeviceCommand
  }, [runDeviceCommand])

  const runCommand = useCallback(async (command: string, args?: Record<string, unknown>, targetRoomId?: string) => {
    const pinnedRoomId = targetRoomId || pinnedCommandRoomRef.current || undefined
    pinnedCommandRoomRef.current = null
    const switchesRoom = SWITCH_COMMANDS.has(command)
    const lazy = pinnedRoomId ? null : lazySessionRef.current
    if (lazy) {
      if (
        command === "get_available_models" ||
        command === "get_available_thinking_levels" ||
        command === "set_model" ||
        command === "set_thinking_level"
      ) {
        if (!authedRef.current) throw new RelayError("offline", t("Connection lost. Try again later"))
        if (rosterActive({ deviceMode: deviceModeRef.current, devices: devicesRef.current, rooms: roomsRef.current })) {
          const lazyDevice = devicesRef.current.find((item) => item.id === lazy.deviceId)
          if (!lazyDevice?.online) throw new RelayError("device_offline", COPY.deviceOffline)
        }
        if (command === "get_available_models") {
          return runDeviceCommand(lazy.deviceId, "get_available_models", args)
        }
        if (command === "get_available_thinking_levels") {
          if (lazyCatalogRef.current?.deviceId !== lazy.deviceId) {
            await runDeviceCommand(lazy.deviceId, "get_available_models", { availableOnly: true })
          }
          const items = lazyCatalogRef.current?.deviceId === lazy.deviceId ? lazyCatalogRef.current.items : []
          const staged = lazyPendingModelRef.current?.sessionId === lazy.id ? lazyPendingModelRef.current.model : undefined
          const hit =
            (staged ? items.find((item) => item.provider === staged.provider && item.modelId === staged.modelId) : undefined) ??
            items.find((item) => item.thinkingLevels?.length)
          return { levels: hit?.thinkingLevels?.length ? hit.thinkingLevels : ["off", "minimal", "low", "medium", "high"] }
        }
        if (command === "set_model") {
          const provider = typeof args?.provider === "string" ? args.provider.trim() : ""
          const modelId = typeof args?.modelId === "string" ? args.modelId.trim() : ""
          if (!provider || !modelId) throw new RelayError("bad_args", t("set_model requires provider and modelId"))
          const catalog = lazyCatalogRef.current?.deviceId === lazy.deviceId ? lazyCatalogRef.current.items : []
          const staged = stageLazyModel(lazyPendingModelRef.current, lazy.id, provider, modelId, catalog, thinkingLevelRef.current)
          lazyPendingModelRef.current = staged.next
          modelSourceRef.current = "staged"
          setModel(staged.name)
          setModelMeta({ provider, modelId, name: staged.name })
          if (staged.nextThinking !== thinkingLevelRef.current) {
            thinkingLevelRef.current = staged.nextThinking
            setThinkingLevel(staged.nextThinking)
          }
          return { ok: true, switched: true, staged: true, model: { id: modelId, modelId, provider, name: staged.name } }
        }
        const level = typeof args?.level === "string" ? args.level.trim() : ""
        if (!level) throw new RelayError("bad_args", t("set_thinking_level requires level"))
        lazyPendingModelRef.current = stageLazyThinking(lazyPendingModelRef.current, lazy.id, level)
        thinkingLevelRef.current = level
        setThinkingLevel(level)
        return { ok: true, staged: true, level }
      }
      throw new RelayError("not_loaded", t("Send a message first to load this session"))
    }
    if (rosterActive({ deviceMode: deviceModeRef.current, devices: devicesRef.current, rooms: roomsRef.current })) {
      const targetDeviceId = pinnedRoomId
        ? (roomsRef.current.find((item) => item.id === pinnedRoomId)?.deviceId ?? selectedDeviceRef.current)
        : selectedDeviceRef.current
      const device = devicesRef.current.find((item) => item.id === targetDeviceId)
      if (!device?.online) throw new RelayError("device_offline", COPY.deviceOffline)
    }
    const effectiveRoomId = pinnedRoomId || roomRef.current
    if (!effectiveRoomId) throw new RelayError("no_room", t("Select a session first"))
    if ((!pinnedRoomId || roomRef.current === pinnedRoomId) && !onlineRef.current) {
      throw new RelayError("room_offline", t("This session has ended; cannot execute"))
    }
    // Expected target applies only to room-switching commands and must be recorded after preflight validation:
    // delete_session also carries sessionPath; recording early breaks clearRoom guard and hangs UI on "Switching session..."
    if (switchesRoom) resetRoomSwitch()
    const ticket = switchTicketRef.current
    if (switchesRoom) {
      switchDeviceRef.current = commandTarget(effectiveRoomId)?.deviceId ?? null
      expectedSessionFile.current =
        args && typeof args.sessionPath === "string" ? String(args.sessionPath).replace(/\\/g, "/") : null
      pendingSwitchRef.current = true
      window.setTimeout(() => {
        if (switchTicketRef.current === ticket && pendingSwitchRef.current) resetRoomSwitch()
      }, 20000)
    }
    // Timeout is no longer guessed client-side: relay replies command_accepted.timeoutMs (longer for compact/regenerate),
    // and command channel resets timer accordingly; retries coalesce/replay via dedupeKey on relay without double execution.
    const current = replyOrder.start(command, effectiveRoomId)
    const lostMessage = lostMessageFor(command)
    let data: unknown
    try {
      const execute = () => channel.command(effectiveRoomId, command, args, lostMessage)
      data = await (!pinnedRoomId && !args ? traffic.read(command, effectiveRoomId, execute) : execute())
    } catch (error) {
      // No response and unreachable after disconnect: command may have run, so keep expected target for switching commands
      const unknownOutcome = errorCode(error) === "result_unknown"
      if (switchesRoom && !unknownOutcome && switchTicketRef.current === ticket) resetRoomSwitch()
      throw error
    }
    if (switchesRoom) {
      const res = parseSwitchCommandReply(data)
      // The host may have completed the operation, but a later manual choice
      // owns navigation and the input box. Never pass its predecessor's draft through.
      if (ticket !== switchTicketRef.current) return { selectionChanged: true }
      if (res?.cancelled) resetRoomSwitch()
      else if (res) {
        if (res.nextFile) expectedSessionFile.current = res.nextFile
        const target = roomsRef.current.find(room => room.online && room.id === res.nextRoomId &&
          (!switchDeviceRef.current || roomDeviceId(room) === switchDeviceRef.current))
        if (res.nextRoomId && target) completeRoomSwitch(target)
        else if (res.nextRoomId) expectedRoomId.current = res.nextRoomId
      }
    }
    applyCommandModelResult(command, data, effectiveRoomId, current)
    if (command === "delete_session" || command === "fork" || command === "clone" || command === "switch_session") {
      const deviceId = selectedDeviceRef.current
      if (deviceId) loadSessionsRef.current(deviceId)
    }
    if (current("name", roomRef.current) && (command === "set_session_name" || command === "get_state") && data && typeof data === "object") {
      const name = command === "set_session_name" ? args?.name : (data as { sessionName?: unknown }).sessionName
      if (typeof name === "string" && name) {
        setRooms((list) => list.map((room) => (room.id === effectiveRoomId ? { ...room, label: name, name } : room)))
      }
    }
    return data
  }, [traffic, channel, commandTarget, completeRoomSwitch, resetRoomSwitch, runDeviceCommand, replyOrder, applyCommandModelResult, modelSourceRef])

  useEffect(() => {
    commandSendRef.current = runCommand
  }, [runCommand])

  /** Apply a full remote_queue_state / queue_get result locally and sync optimistic bubble text.
   *  Event and command ack share the same format; applying repeatedly is idempotent. */
  const applyRemoteQueueSnapshot = useCallback((next: RemoteQueueState) => {
    remoteQueueRef.current = next
    setRemoteQueueState(next)
    // queue_get response also enters reducer only when matching a local optimistic bubble (avoids full transcript scan)
    if (hasLocalQueueCid(next.items)) dispatch({ type: "queue-sync", items: next.items })
  }, [dispatch, hasLocalQueueCid])

  const { refreshRemoteQueue, queueFetchFullText, queueSendNow, queueCancel } = useRelayRemoteQueue({
    commands: { get: "queue_get", send: "queue_send", cancel: "queue_cancel" },
    roomRef,
    onlineRef,
    remoteQueueRef,
    runCommand,
    applyRemoteQueueSnapshot,
    dispatch,
  })

  /** queue_edit: updates pending text only; extension preserves id/stage/images/order.
   *  baseHash (C-8): fingerprint when editing began; extension checks current value and returns queue_conflict
   *  instead of silently overwriting another client's edit (omitted = skip check). */
  const queueEdit = useCallback(async (id: string, text: string, baseHash?: string) => {
    const target = String(id || "").trim()
    if (!target) throw new RelayError("bad_args", t("Pending message ID is empty"))
    if (!String(text || "").trim()) throw new RelayError("bad_args", t("Queued message cannot be empty"))
    return runCommand("queue_edit", { id: target, text, ...(baseHash ? { baseHash } : {}) })
  }, [runCommand])

  /** Called on selection/device switch or user cancel: void queue immediately so even a completed start never auto-opens or sends. */
  const cancelLazySend = useCallback((_restore = false) => {
    const current = lazySendRef.current
    if (!current) return
    clearLazyTimers()
    setLazySend(stepLazySend(current, { type: "cancelled" }).send)
    suppressStartedRoom(`${current.deviceId}:${current.sessionId}`)
    // User navigated away before submit: clear pending/arming too so no ghost "Starting" remains in list.
    // Commands already in `sending` cannot be recalled; let command channel settle them.
    if (current.phase !== "sending") clearPendingRef.current(current.deviceId)
  }, [clearLazyTimers, setLazySend, suppressStartedRoom])

  /** Start/wait failed: keep failure on the bubble only; do not write text/images back to composer (Ch 5 §5.2.4). */
  const failLazySend = useCallback((error: string, _restore = true) => {
    const current = lazySendRef.current
    if (!current) return
    clearLazyTimers()
    setLazySend(stepLazySend(current, { type: "failed" }).send)
    // Room may still finish starting later: prevent it from popping back into main pane
    suppressStartedRoom(`${current.deviceId}:${current.sessionId}`)
    if (current.phase !== "sending" && lazyAcceptedRef.current === current.token) clearPendingRef.current(current.deviceId)
    if (current.cid) dispatch({ type: "send-failed", cid: current.cid, error: error || t("Send failed"), drop: false })
    // Start/wait failed before message entered session: surface error explicitly (send command failure itself stays on bubble).
    if (error && current.phase !== "sending") setNotice({ text: error, tone: "bad" })
  }, [clearLazyTimers, setLazySend, dispatch, suppressStartedRoom, setNotice])

  useEffect(() => {
    failLazySendRef.current = failLazySend
    cancelLazySendRef.current = cancelLazySend
  }, [failLazySend, cancelLazySend])

  /** Select an unloaded session: updates local selection only, never calls harness_start or subscribes. */
  const selectListedSession = useCallback((row: ListedSession | SessionRecordInput) => {
    if (!row?.id) return
    const targetDeviceId =
      "deviceId" in row && typeof row.deviceId === "string" && row.deviceId ? row.deviceId : selectedDeviceRef.current
    // An explicitly selected device may have disappeared since rendering.
    // Only legacy rows without a device ID inherit the current selection.
    const device = devicesRef.current.find((item) => item.id === targetDeviceId)
    if (!device?.online) {
      // An offline relay room is readable without launching Pi. An
      // unlisted manifest row alone still needs its original device.
      if (device && roomsRef.current.some(r => r.id === row.id && roomDeviceId(r) === device.id)) {
        resetRoomSwitch()
        subscribeRef.current(row.id, true)
      } else setNotice({ text: COPY.deviceOffline, tone: "bad" })
      return
    }
    if (selectedDeviceRef.current !== device.id) {
      selectedDeviceRef.current = device.id
      setSelectedDeviceId(device.id)
    }
    const selected = lazySessionRef.current
    // Never dereference `selected` after a `?.` comparison: with no lazy
    // selection (selected === null) and a row whose id is undefined, both
    // sides were undefined, the comparison passed, and reading
    // selected.deviceId threw on null.
    if (selected && selected.id === row.id && selected.deviceId === device.id) return
    cancelLazySend(false)
    clearLazyTimers()
    if (selected?.deviceId !== device.id || lazyPendingModelRef.current?.sessionId !== row.id) lazyPendingModelRef.current = null
    const known = (sessionsByDeviceRef.current[device.id] ?? []).find((s) => s.id === row.id)
    const listed = buildListedSession(row, known)
    const selection: LazySelection = { ...listed, deviceId: device.id, accountId: device.accountId }
    setLazySelection(selection)
    setSelectionNonce((n) => n + 1)
    // Switching away from a real room: unsubscribe first so old room events stop entering onmessage
    const ws = wsRef.current
    if (roomRef.current && ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "unsubscribe" })) } catch {}
    }
    traffic.reset()
    roomRef.current = ""
    syncRef.current = emptySync()
    lastRoomRef.current = ""
    resetRoomSwitch()
    safeStore.session.remove("pi_room")
    safeStore.session.remove("pi_room_login")
    setRoomId(row.id)
    // Synthetic room online flag keeps composer interactive; composerGate still checks real device.online
    onlineRef.current = true
    setOnline(true)
    setRoomDown(false)
    setBusy(false)
    busyRef.current = false
    setActivity("")
    clearRetryFallback(true)
    setSnapshotPending(false)
    seedSessionModel(row.id, device.id, { rowHint: selection, fetchIfMissing: true })
    setQueue({ steering: [], followUp: [] })
    remoteQueueRef.current = emptyRemoteQueue()
    setRemoteQueueState(remoteQueueRef.current)
    setTaskSnapshot(EMPTY_TASK_SNAPSHOT)
    // Previewing an unloaded session is also a room switch: clear prior room's terminal/subagent entries.
    resetTerminals()
    setAgentState([])
    setUiPrompt(null)
    setDialogs([])
    setExtStatus(null)
    resetTurn()
    setTurnEnd(null)
    // B-2: previewing an unloaded session is also a room switch; clear prior room's denial receipts
    setDialogReceipts([])
    setNotice(null)
    setUsage(null)
    // Draft persistence (P3-3): save old room draft and restore target session's persisted draft.
    persistDraftNow()
    const key = sessionDraftKey(row.id, roomTarget(selection, relayId))
    setDraftOwner(key)
    draftHydratedRef.current = true
    setDraft(readEditorDraft(key))
    clearPendingImages()
    clearPendingFiles()
    resetSendState()
    dispatch({ type: "reset" })
  }, [traffic, cancelLazySend, clearLazyTimers, clearPendingFiles, clearPendingImages, resetSendState, seedSessionModel, setLazySelection, dispatch, resetTerminals, setDraftOwner, draftHydratedRef, setDraft, persistDraftNow, setNotice, resetTurn, clearRetryFallback, relayId, resetRoomSwitch])

  const selectRoom = useCallback((id: string) => {
    // Do not subscribe synthetic unloaded-session tabs/rows as real rooms
    if (lazySessionRef.current?.id === id) return
    if (id !== expectedRoomId.current) resetRoomSwitch()
    subscribeRef.current(id, true)
  }, [resetRoomSwitch])

  /** P9 C (spec §5.5): list subdirectories allowed for browsing on a device (command list_dirs; requires attach fs.browse cap).
   *  Returns directory names and paths only (no files or contents). Uses first browse root (usually home dir) when path is omitted;
   *  sanitizes response per protocol (non-empty name/path, max 500). Legacy attach returns device_update_required. */
  const listDirs = useCallback(async (deviceId: string, path?: string, showHidden?: boolean, after?: string): Promise<DirListResult> => {
    if (!authedRef.current) throw new RelayError("offline", t("Connection lost. Try again later"))
    const args: Record<string, unknown> = {}
    if (path) args.path = path
    if (after) args.after = after
    if (showHidden === true) args.showHidden = true
    const result = parseDirList(await runDeviceCommand(deviceId, "list_dirs", args))
    if (!result.path) throw new RelayError("bad_reply", t("Device returned no directory contents"))
    return result
  }, [runDeviceCommand])

  /** File-level operations on unloaded sessions route only via device roster (needs deviceId + path); unavailable on legacy relays. */
  const requireFileDevice = useCallback((): string => {
    if (!deviceModeRef.current) throw new RelayError("unsupported", t("Current server does not support file operations for unloaded sessions (device roster required)"))
    // Check auth state, not active room online: unloaded sessions have no room.
    if (!authedRef.current) throw new RelayError("offline", t("Connection lost. Try again later"))
    const deviceId = selectedDeviceRef.current
    if (!deviceId) throw new RelayError("no_device", COPY.noDevice)
    const device = devicesRef.current.find((item) => item.id === deviceId)
    if (!device?.online) throw new RelayError("device_offline", COPY.deviceOffline)
    return deviceId
  }, [])

  /** Merge session row from extension response into list immediately (rename/cold fork show before manifest arrives). */
  const upsertSessionRow = useCallback((deviceId: string, row: SessionEntry | null) => {
    if (!row) return
    // B1: write commands (rename / cold fork) may also land after purge; never re-add purged sessions
    if (purgedIdsOf(purgedSessionsRef.current, deviceId)?.has(row.id)) return
    setSessionsByDevice((prev) => ({ ...prev, [deviceId]: upsertSortedSessionRow(prev[deviceId], row) }))
  }, [])

  const { deleteSessionFile, hideSession, showHiddenSessions } = useRelaySessionOps({
    relayId, accountId: server.accountId || "admin", socket: wsRef,
    channel,
    authedRef,
    roomRef,
    roomsRef,
    devicesRef,
    setRooms,
    setSessionsByDevice,
    loadSessionsRef,
    pendingStarts,
    setPendingStarts,
    pendingWatchRef,
    onPendingTimeout: (pending) => {
      resolvedArmingAt.current.delete(pending.at)
    },
    lazySendRef,
    failLazySendRef,
    setNotice,
  })

  /**
   * Delete session (P9 B, F-R7): when relay supports session.purge, sends device-level delete_session -- after device confirms,
   * relay deletes all copies and broadcasts session_removed, which updates list / roster / archive cache here without manual deletion
   * or localStorage hide tables (D6). Falls back to R25 deleteSessionFile (same-cwd online room + local hide table) on legacy relays.
   * Uses DEVICE_COMMAND_TIMEOUT_MS as initial wait cap (relay ack resets timer via timeoutMs).
   */
  const deleteSession = useCallback(
    async ({ deviceId, sessionId, sessionPath, roomId, requireTrash, clearedAt }: { deviceId: string; sessionId: string; sessionPath: string; roomId: string; requireTrash?: boolean; clearedAt?: number }) => {
      const id = typeof sessionId === "string" ? sessionId.trim() : ""
      if (!id) throw new RelayError("bad_args", t("Missing session ID"))
      if (!authedRef.current) throw new RelayError("offline", t("Connection lost. Try again later"))
      if (hasCap(serverRef.current, "session.purge")) {
        const target = typeof deviceId === "string" ? deviceId.trim() : ""
        if (!target) throw new RelayError("bad_args", t("Missing device ID"))
        const args = { sessionId: id, expectedClearedAt: clearedAt || 0, ...(requireTrash ? { requireTrash: true } : {}) }
        const data = await channel.deviceCommand(target, "delete_session", args, DEVICE_COMMAND_TIMEOUT_MS, COPY.requestTimeout)
        // data = { status: "deleted" | "already_deleted", method: "trash" | "unlink" | null }
        return (data && typeof data === "object" ? data : {}) as { status?: string; method?: string | null }
      }
      await deleteSessionFile({ sessionId: id, sessionPath, roomId })
      return { status: "deleted", method: null } as { status?: string; method?: string | null }
    },
    [channel, deleteSessionFile],
  )

  const { renameSessionFile, exportSessionFile, forkSessionFile } = useRelayFileCommands({
    requireFileDevice, runDeviceCommand, upsertSessionRow, refreshSessionsSoon,
    devicesRef, setRooms, setSessionsByDevice, sessionsByDeviceRef,
  })

  /** Session body search (R4-2): read-only command scanning session .jsonl bodies on host; UI normalizes result.
   *  Offline / no active session / timeout errors bubble up with protocol codes for honest UI states.
   *  F-R6 -> P8 8.1b: extension scans only its own project's session dir (grouped by cwd), and addressing by deviceId hits only
   *  the device's most recently connected room. Pick one online room per cwd, query concurrently, and merge/dedup by file path;
   *  include `unanswered` on partial failures, or report first failure if all fail (relay/bodySearch.ts).
   *  Falls back to device-level addressing only when unauthenticated or no online room exists. */
  const searchSessionBodies = useCallback(
    async (query: string) => {
      const deviceId = selectedDeviceRef.current
      if (!deviceId) throw new RelayError("no_device", COPY.noDevice)
      const platform = devicePlatformOf(devicesRef.current, deviceId)
      const targets = bodySearchTargetsOf(deviceId, authedRef.current ? roomsRef.current : [], roomRef.current, platform)
      const roomTargets = targets.flatMap((target) => (target.kind === "room" ? [target] : []))
      if (!roomTargets.length) return runDeviceCommand(deviceId, "search_session_bodies", { query })
      const settled = await Promise.allSettled(
        roomTargets.map((target) => channel.command(target.roomId, "search_session_bodies", { query }, t("Command did not respond"))),
      )
      const merged = mergeBodySearchReplies(
        query,
        settled.map((result, i): BodySearchReply =>
          result.status === "fulfilled"
            ? { target: roomTargets[i], ok: true, data: result.value }
            : { target: roomTargets[i], ok: false, error: result.reason },
        ),
        platform,
      )
      if (!merged.ok) throw merged.error
      return merged.page
    },
    [channel, runDeviceCommand],
  )

  const sessionNameForPath = useCallback((target: string): string => {
    const deviceId = selectedDeviceRef.current
    if (!deviceId) return ""
    const platform = devicePlatformOf(devicesRef.current, deviceId)
    const hit = (sessionsByDevice[deviceId] || []).find((item) => samePath(item.path, target, platform))
    return hit?.name || ""
  }, [sessionsByDevice])

  /** P10 usage activity: request usage.activity.v1 snapshot for a device from relay (honest empty state on disconnect/timeout/legacy relay). */
  const usageRequestSeq = useRef(0)
  const getUsage = useCallback(
    (deviceId: string, opts: { force?: boolean } = {}): Promise<UsageSnapshotFrame> =>
      sendUsageQueryFrame({
        type: "usage_get",
        deviceId,
        force: opts.force,
        ws: wsRef.current,
        seqRef: usageRequestSeq,
        queriesRef,
      }),
    [],
  )

  const getFile = useCallback(async (path: string, opts?: { forceRefresh?: boolean }) => {
    const target = typeof path === "string" ? path.trim() : ""
    if (!target) throw new RelayError("path_required", t("Enter a file path"))
    const force = opts?.forceRefresh === true
    const lazy = lazySessionRef.current
    const currentRoom = roomRef.current ? roomsRef.current.find((r) => r.id === roomRef.current) : null
    if (!lazy && currentRoom?.online) {
      return force ? runCommand("get_file", { path: target, forceRefresh: true }) : runCommand("get_file", { path: target })
    }
    const deviceId = lazy?.deviceId || currentRoom?.deviceId || selectedDeviceRef.current
    const device = deviceId ? devicesRef.current.find((item) => item.id === deviceId) : null
    if (deviceId && device?.online) {
      const cwd =
        lazy?.cwd ||
        currentRoom?.cwd ||
        (lazy ? (sessionsByDeviceRef.current[deviceId] ?? []).find((s) => s.id === lazy.id)?.cwd : undefined) ||
        ""
      const sessionId = lazy?.id || currentRoom?.id || ""
      const args: Record<string, unknown> = { path: target }
      if (cwd) args.cwd = cwd
      if (sessionId) args.sessionId = sessionId
      if (force) args.forceRefresh = true
      return runDeviceCommand(deviceId, "get_file", args)
    }
    return force ? runCommand("get_file", { path: target, forceRefresh: true }) : runCommand("get_file", { path: target })
  }, [runCommand, runDeviceCommand])

  /**
   * get_image (on-demand fetch for omitted images): entryId + blockIndex must come from projection/history; rejects locally if missing,
   * never guessing by content. Backend bypasses 128KB downgrade to read original; returns compressed placeholder if over frame cap.
   */
  const getImage = useCallback(async (entryId: string, blockIndex: number) => {
    const id = typeof entryId === "string" ? entryId.trim() : ""
    if (!id) throw new RelayError("bad_args", t("Missing image locator (entryId)"))
    if (!Number.isInteger(blockIndex) || blockIndex < 0) throw new RelayError("bad_args", t("Invalid image position (blockIndex)"))
    return runCommand("get_image", { entryId: id, blockIndex })
  }, [runCommand])

  // Lightbox does not receive relay via props: register active session's loader channel, unregister on unmount/relay change.
  useEffect(() => {
    return setRemoteImageLoader((ref) => getImage(ref.entryId, ref.blockIndex))
  }, [getImage])

  /**
   * History backfill (R2-5 / P3-7): page older entries along active branch and prepend to transcript.
   * Cursor alignment (history.ts header): get_entries `since` goes forward only and cannot page backward,
   * so uses limit tail window + parentId branch chain + fingerprint anchor; zero protocol / extension / relay changes.
   * Client window cache (UI relay M-5): reuses downloaded entries by entryId/index for zero-request paging when covered;
   * fetches an extra margin ahead on miss so "Load earlier" stops re-downloading all prior entries.
   * Deduped in flight; full snapshot voids in-flight result; prepends head only without reordering live tail messages.
   * Returns true when page merged (parts expands render window and anchors scroll).
   */
  const loadEarlierHistory = useCallback(async (): Promise<boolean> => {
    const room = roomRef.current
    if (!room || historyFlightRef.current) return false
    const hs = historyRef.current
    if (hs.room !== room || (hs.status !== "more" && hs.status !== "error")) return false
    historyFlightRef.current = true
    const gen = historyGenRef.current
    applyHistory({ status: "loading", error: "" })
    const alive = () => roomRef.current === room && historyGenRef.current === gen
    /** Client window cache: scoped to active room; cleared elsewhere on room switch / full snapshot. */
    let cache: HistoryCache | null = historyCacheRef.current && historyCacheRef.current.room === room ? historyCacheRef.current : null
    const remember = (page: EntriesResult) => {
      cache = mergeHistoryWindow(cache, room, page)
      historyCacheRef.current = cache
    }
    try {
      const fetchWindow = (limit: number) => fetchHistoryWindow(runCommand, limit)

      let cursor = historyCursorRef.current
      let chain: ChainEntry[] | null = null

      if (!cursor) {
        const discovered = await discoverHistoryAnchor({
          items: transcriptRef.current.items,
          alive,
          fetchWindow,
          remember,
        })
        if (!discovered) return false
        cursor = discovered.cursor
        chain = discovered.chain
      }

      // Slice by cursor; widen window and retry if no visible entries emerge, until found, root reached, or cap hit
      let window = HISTORY_WINDOW_START
      let cacheRetried = false
      for (let round = 0; round < 7; round += 1) {
        if (!chain) {
          const fromIndex = Math.max(0, cursor.index - window)
          // Fast path: cache covers target start -> slice locally with zero network requests.
          let win = historyCacheCovers(cache, fromIndex) ? historyWindowFrom(cache, fromIndex) : null
          if (!win) {
            // Fetch only the uncached range, keeping an extra margin ahead so subsequent pages hit cache.
            const targetStart = Math.max(0, fromIndex - HISTORY_CACHE_FETCH_MARGIN)
            const knownTotal = cache?.total ?? 0
            const first = await fetchWindow(Math.max(1, knownTotal - targetStart))
            if (!alive()) return false
            remember(first)
            // Session grew while in flight (total increased): limit based on old total may miss target start, fetch again using new total.
            if (cache && cache.startIndex > targetStart && cache.total > knownTotal) {
              const grown = await fetchWindow(Math.max(1, cache.total - targetStart))
              if (!alive()) return false
              remember(grown)
            }
            win = historyWindowFrom(cache, historyCacheCovers(cache, targetStart) ? fromIndex : targetStart)
          }
          if (!win) throw new RelayError("bad_args", t("Failed to read the history window. Reopen the session and try again."))
          chain = chainInWindow(win, cursor.entryId)
          if (!chain.length) {
            if (cache && !cacheRetried) {
              // Cache may reflect a rewritten branch (or shrank past size cap): drop cache and retry from network once.
              cacheRetried = true
              cache = null
              historyCacheRef.current = null
              continue
            }
            throw new RelayError("bad_args", t("History cursor is invalid (the session may have been rewritten). Reopen the session and try again."))
          }
        }
        const slice = slicePageBefore(chain, cursor.entryId, HISTORY_PAGE_MESSAGES)
        if (slice.messages.length) {
          dispatch({ type: "prepend", messages: slice.messages })
          if (slice.oldest) historyCursorRef.current = { entryId: slice.oldest.id, index: slice.oldest.index }
          const cur = historyRef.current
          applyHistory({ status: slice.reachedRoot ? "done" : "more", error: "", truncated: true, limit: undefined, loads: cur.loads + 1, lastAdded: slice.messages.length })
          return true
        }
        if (slice.reachedRoot) {
          applyHistory({ status: "done", error: "", truncated: true })
          return false
        }
        chain = null
        window *= 2
        if (window > HISTORY_WINDOW_MAX) {
          // Still empty at window cap: do not pretend we hit root; keep cursor, data, and "Load earlier" button for retry
          applyHistory({ status: "more", error: "", truncated: true })
          return false
        }
      }
      applyHistory({ status: "more", error: "", truncated: true })
      return false
    } catch (error) {
      if (alive()) {
        applyHistory({ status: "error", error: error instanceof Error ? error.message : t("Failed to load earlier history"), truncated: true })
      }
      return false
    } finally {
      historyFlightRef.current = false
    }
  }, [dispatch, runCommand])

  /**
   * get_host_diag (P1 §11): host version / attach / recent error / log tail; passthrough only, no client defaults.
   * Sends as device-level command in roster mode (no active session required); legacy relay uses room command.
   */
  const getHostDiag = useCallback(async () => {
    const deviceId = selectedDeviceRef.current
    if (deviceModeRef.current && deviceId) {
      const device = devicesRef.current.find((item) => item.id === deviceId)
      if (!device?.online) throw new RelayError("device_offline", COPY.deviceOffline)
      return runDeviceCommand(deviceId, "get_host_diag")
    }
    return runCommand("get_host_diag")
  }, [runCommand, runDeviceCommand])

  const selectDevice = useCallback((id: string) => {
    if (selectedDeviceRef.current === id) return
    resetRoomSwitch()
    // Cancel any queued lazy send before switching device (draft/images clear with device anyway)
    cancelLazySendRef.current(false)
    lazyPendingModelRef.current = null
    setLazySelection(null)
    selectedDeviceRef.current = id
    setSelectedDeviceId(id)
    const device = devicesRef.current.find((item) => item.id === id)
    const room = roomsRef.current.find((item) => item.id === roomRef.current)
    const owns = !!room && roomDeviceId(room) === id
    if (!device?.online || !owns) {
      clearRoom()
      // Clear draft and images on device switch so half-typed text for the previous machine is not misdirected
      setDraft("")
      clearPendingImages()
      clearPendingFiles()
    }
  }, [clearPendingFiles, clearPendingImages, setDraft, setLazySelection, clearRoom, resetRoomSwitch])

  const openLazyRoom = useCallback((roomId: string) => {
    const selection = lazySessionRef.current
    const send = lazySendRef.current
    if (!selection || !send || selection.id !== roomId || send.sessionId !== roomId) return false
    // Keep queue intact: subscribed/snapshot flushes send; just switch view to the real room
    setLazySelection(null)
    setSelectionNonce((n) => n + 1)
    subscribeRef.current(roomId, true)
    return true
  }, [setLazySelection])

  useEffect(() => {
    openLazyRoomRef.current = openLazyRoom
  }, [openLazyRoom])

  /** Return start result: enableSession ignores; createSession passes to new-session page (alreadyRunning = switched to existing session in cwd); lazy send separates "accepted, waiting" from real failure. */
  const beginHarness = useCallback(async (kind: PendingStart["kind"], key: string, args: Record<string, unknown>): Promise<{ ok: true; roomId?: string; launchId?: string; tmuxSession?: string; alreadyRunning?: boolean } | { ok: false; error: string }> => {
    const deviceId = selectedDeviceRef.current
    if (!deviceId || !key) return { ok: false, error: t("Select a device first") }
    const device = devicesRef.current.find((item) => item.id === deviceId)
    if (!device?.online) {
      setNotice({ text: COPY.deviceOffline, tone: "bad" })
      return { ok: false, error: COPY.deviceOffline }
    }
    // P9 C (spec §5.1.4): allowed cwd scope for new session = whitelist projects U browseRoots.
    // Previously checked only cwdInProjects, rejecting new folders discovered via browse on this Mac.
    if (kind === "cwd" && !folderAllowed(device, key)) {
      setNotice({ text: COPY.cwdNotAllowed, tone: "bad" })
      return { ok: false, error: COPY.cwdNotAllowed }
    }
    if (pendingWatchRef.current[deviceId] || armingRef.current[deviceId]) {
      return { ok: false, error: t("A session is already starting. Please wait.") }
    }
    // Prefer openLazyRoom for queued target (keeps queue); otherwise normal open
    const openStarted = (roomId: string) => {
      const target = lazySendRef.current
      if (target && target.deviceId === deviceId && target.sessionId === roomId) {
        if (openLazyRoom(roomId)) return
      }
      if (suppressStartedRoomsRef.current.has(`${deviceId}:${roomId}`)) {
        suppressStartedRoomsRef.current.delete(`${deviceId}:${roomId}`)
        return
      }
      if (lazySessionRef.current?.id === roomId) {
        setLazySelection(null)
        setSelectionNonce((n) => n + 1)
        subscribeRef.current(roomId, true)
        return
      }
      selectRoom(roomId)
    }
    const at = Date.now()
    const watch: PendingStart & { seen: Set<string> } = { kind, key, at, seen: new Set(roomsRef.current.map((room) => room.id)) }
    armingRef.current[deviceId] = watch
    setCommandInFlight((prev) => ({ ...prev, [deviceId]: at }))
    try {
      const data = (await runDeviceCommand(deviceId, "harness_start", args)) as { status?: string; roomId?: string; launchId?: string; tmuxSession?: string } | null
      if (resolvedArmingAt.current.has(at)) {
        resolvedArmingAt.current.delete(at)
        setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
        return { ok: true, roomId: kind === "session" ? key : undefined }
      }
      if (armingRef.current[deviceId]?.at !== at) return { ok: false, error: t("Startup canceled") }
      if (selectedDeviceRef.current !== deviceId) {
        clearPendingRef.current(deviceId)
        return { ok: false, error: t("Startup canceled") }
      }
      if (data?.tmuxSession && tmuxCommand(data.tmuxSession)) watch.tmuxSession = data.tmuxSession
      if (kind === "cwd" && data?.launchId != null) {
        watch.launchId = startIdOf(data.launchId)
        if (!watch.launchId) throw new RelayError("session_switched", t("Target session changed; operation was not executed"))
      }
      if (kind === "cwd" && data?.roomId) watch.reportedRoomId = data.roomId
      const reported = data?.roomId
        ? reportedStartState(watch, device, data.roomId, roomsRef.current) : null
      if (reported === "mismatch") throw new RelayError("session_switched", t("Target session changed; operation was not executed"))
      if (data?.status === "already_running" && reported !== "wait") {
        if (armingRef.current[deviceId]?.at === at) delete armingRef.current[deviceId]
        setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
        if (data.roomId) {
          openStarted(String(data.roomId))
          // Creating by cwd hit an existing session: must notify "Switched to existing session", else user assumes
          // a fresh session opened and sends the next message into the old one. Keep existing behavior when opening by sessionId.
          if (kind === "cwd") {
            setNotice({ text: t("A session is already running in this directory. Switched to it; to start a new session, choose another permitted directory."), tone: "warn" })
          }
          return { ok: true, roomId: String(data.roomId), alreadyRunning: true }
        }
        if (watch.tmuxSession) {
          const error = pendingStartHint(watch.tmuxSession)
          setNotice({ text: error, tone: "warn" })
          return { ok: false, error }
        }
        setNotice({ text: t("This session is already running"), tone: "warn" })
        return { ok: false, error: t("This session is already running, but no room to open was found") }
      }
      pendingWatchRef.current[deviceId] = watch
      delete armingRef.current[deviceId]
      setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
      const existing = findStartedRoom(watch, deviceId, roomsRef.current, devicePlatformOf(devicesRef.current, deviceId))
      if (existing) {
        delete pendingWatchRef.current[deviceId]
        openStarted(existing.id)
        return { ok: true, roomId: existing.id, launchId: watch.launchId }
      }
      setPendingStarts((prev) => ({ ...prev, [deviceId]: { kind, key, at, tmuxSession: watch.tmuxSession } }))
      return { ok: true, roomId: data?.roomId, launchId: watch.launchId, tmuxSession: watch.tmuxSession, alreadyRunning: data?.status === "already_running" }
    } catch (error) {
      // A matching online roster already settled this start. A late error
      // must not fail the first send or steal focus from a later selection.
      if (resolvedArmingAt.current.delete(at)) return { ok: true, roomId: kind === "session" ? key : undefined }
      const active = armingRef.current[deviceId]?.at === at || pendingWatchRef.current[deviceId]?.at === at
      if (armingRef.current[deviceId]?.at === at) delete armingRef.current[deviceId]
      if (pendingWatchRef.current[deviceId]?.at === at) delete pendingWatchRef.current[deviceId]
      setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
      setPendingStarts((prev) => omitRecordKeyWhen(prev, deviceId, (entry) => entry?.at === at))
      const message = deviceErrorText(error)
      if (active && selectedDeviceRef.current === deviceId) setNotice({ text: message, tone: "bad" })
      return { ok: false, error: message }
    }
  }, [openLazyRoom, runDeviceCommand, selectRoom, setLazySelection, setNotice])

  const flushLazySend = useCallback(async (token: number) => {
    const send = lazySendRef.current
    if (!send || send.token !== token || send.phase !== "sending") return
    // Submit each send at most once: room_list / subscribed / snapshot notify repeatedly
    if (lazySubmitRef.current === token) return
    if (roomRef.current !== send.sessionId) return
    const device = devicesRef.current.find((item) => item.id === send.deviceId)
    if (!device?.online) return
    const isStillActive = () => lazySendRef.current?.token === token && roomRef.current === send.sessionId &&
      selectedDeviceRef.current === send.deviceId && commandTarget(send.sessionId)?.deviceId === send.deviceId
    if (!isStillActive()) return
    lazySubmitRef.current = token
    if (lazyReadyTimerRef.current) {
      window.clearTimeout(lazyReadyTimerRef.current)
      lazyReadyTimerRef.current = null
    }
    onlineRef.current = true
    setNotice({ text: lazySendPhaseText("sending"), tone: "warn", codes: ["progress", "lazy-send"] })
    const images = (send as LazySendWithImages).images ?? (send.image ? [send.image] : undefined)
    const wireCid = hasCap(serverRef.current, "msg.cid") ? send.cid : ""
    const args: Record<string, unknown> = wireCid ? { message: send.text, cid: wireCid } : { message: send.text }
    if (images) args.images = images
    const pendingModel = lazyPendingModelRef.current?.sessionId === send.sessionId ? lazyPendingModelRef.current : null
    if (send.cid) {
      noteLocalEchoCid(send.cid)
      dispatch({ type: "echo", text: send.text, images, cid: send.cid, expectedSelection: expectedChoice(pendingModel) })
    }
    if (pendingModel) lazyPendingModelRef.current = null
    try {
      if (pendingModel) {
        const expected = await prepareInitialPrompt({
          run: commandSendRef.current, roomId: send.sessionId, active: isStillActive,
          model: pendingModel.model, thinkingLevel: pendingModel.thinkingLevel,
        })
        if (!expected || !isStillActive()) return
        args.expectedSelection = expected
      }
      if (!isStillActive()) return
      // Newly loaded session also honors composer delivery mode: steer / follow_up when busy, prompt when idle.
      const plan = deliveryPlan(sendModeRef.current, busyRef.current)
      pinnedCommandRoomRef.current = send.sessionId
      const accepted = await commandSendRef.current(plan.command, args)
      // Same accept-time truth as sendText: a queued disposition (the room
      // was already busy when the lazy send landed) moves the bubble to
      // awaiting instead of leaving it at "sending" until consumption.
      if (send.cid && roomRef.current === send.sessionId) noteSendAccepted(send.sessionId, send.cid, accepted)
      if (lazySendRef.current?.token === token) {
        clearLazyTimers()
        setLazySend(stepLazySend(lazySendRef.current, { type: "submitted" }).send)
        setNotice((prev) => clearNoticeCode(prev, "lazy-send"))
      }
    } catch (error) {
      if (!isStillActive()) return
      const message = error instanceof Error ? error.message : t("Send failed")
      setNotice((prev) => clearNoticeCode(prev, "lazy-send"))
      if (pendingModel) {
        setNotice({ text: message, tone: "bad", scope: `first-send:${send.cid}` })
        void commandSendRef.current("get_state", {}, send.sessionId).catch(() => {})
      }
      // Failure stays on bubble only: keep sending bubble, do not restore draft.
      if (send.cid && roomRef.current === send.sessionId) {
        dispatch({ type: "send-failed", cid: send.cid, error: message, drop: false, unknown: deliveryUnknown(errorCode(error)) })
      }
      if (lazySendRef.current?.token === token) {
        clearLazyTimers()
        setLazySend(stepLazySend(lazySendRef.current, { type: "failed" }).send)
        setLastFailure({ retryable: (error as { retryable?: boolean }).retryable !== false, text: send.text, at: Date.now() })
        setFailurePulse(true)
      }
    }
  }, [clearLazyTimers, noteLocalEchoCid, setLazySend, dispatch, noteSendAccepted, setNotice, commandTarget])

  /** Target room confirmed online: advance waiting -> sending and schedule one submit (also applies staged model/thinking even without queued send). */
  const markLazyRoomReady = useCallback((roomId: string, deviceId: string) => {
    const current = lazySendRef.current
    if (!current) {
      const pending = lazyPendingModelRef.current
      if (!pending || pending.sessionId !== roomId) return
      if (lazyReadyTimerRef.current) window.clearTimeout(lazyReadyTimerRef.current)
      lazyReadyTimerRef.current = window.setTimeout(() => {
        lazyReadyTimerRef.current = null
        if (roomRef.current !== roomId || lazySendRef.current) return
        const target = lazyPendingModelRef.current?.sessionId === roomId ? lazyPendingModelRef.current : null
        if (!target) return
        lazyPendingModelRef.current = null
        const selection = captureDraft()
        const active = () => selection.active() && roomRef.current === roomId && !lazySendRef.current &&
          selectedDeviceRef.current === deviceId && commandTarget(roomId)?.deviceId === deviceId
        void prepareInitialPrompt({
          run: commandSendRef.current, roomId, active, model: target.model, thinkingLevel: target.thinkingLevel,
        }).catch(error => {
          if (!active()) return
          setNotice({ text: error instanceof Error ? error.message : t("Command failed"), tone: "warn" })
          void commandSendRef.current("get_state", {}, roomId).catch(() => {})
        })
      }, 30)
      return
    }
    const transition = stepLazySend(current, { type: "room-ready", roomId, deviceId })
    if (transition.action !== "submit" || !transition.send) return
    setLazySend(transition.send)
    const token = transition.send.token
    if (lazyReadyTimerRef.current) window.clearTimeout(lazyReadyTimerRef.current)
    // Wait one tick before sending: relay usually pushes snapshot right after subscribed, avoiding wiping the optimistic bubble
    lazyReadyTimerRef.current = window.setTimeout(() => {
      lazyReadyTimerRef.current = null
      void flushLazySend(token)
    }, 30)
  }, [captureDraft, commandTarget, flushLazySend, setLazySend, setNotice])

  useEffect(() => {
    lazyRoomReadyRef.current = markLazyRoomReady
  }, [markLazyRoomReady])

  /** User clicked send on an unloaded session (including failed bubble retry): queue and submit once after start succeeds and room comes online; returns whether accepted. */
  const queueLazySend = useCallback((selection: LazySelection, text: string, opts?: { fromDraft?: boolean; retryKey?: string; retryImages?: SendImage[] }): boolean => {
    const fromDraft = opts?.fromDraft !== false
    if (!authedRef.current) { setNotice({ text: COPY.composerLinkDown, tone: "warn" }); return false }
    const device = devicesRef.current.find((item) => item.id === selection.deviceId)
    if (!device?.online) { setNotice({ text: COPY.deviceOffline, tone: "bad" }); return false }
    if (lazySendRef.current) return false
    const attachedPlan = planSendImages(fromDraft ? [...pendingImagesRef.current] : opts?.retryImages ?? [])
    if (attachedPlan.notice) {
      setNotice({ text: attachedPlan.notice, tone: "warn" })
      if (opts?.retryKey || (!text && !attachedPlan.images?.length)) return false
    }
    const images = attachedPlan.images
    const token = ++lazyTokenSeq.current
    const localCid = newCid()
    if (!channel.acceptsMessage(selection.id, "follow_up", text, localCid, images)) {
      setNotice({ text: payloadLimitMessage(), tone: "bad" })
      return false
    }
    const send: LazySendWithImages = { token, sessionId: selection.id, deviceId: selection.deviceId, phase: "starting", text, image: images?.[0] ?? null, images, cid: localCid }
    lazyAcceptedRef.current = 0
    lazySubmitRef.current = 0
    suppressStartedRoomsRef.current.delete(`${selection.deviceId}:${selection.id}`)
    clearLazyTimers()
    setLazySend(send)
    if (fromDraft) { draftRef.current = ""; setDraft(""); clearPendingImages() }
    if (opts?.retryKey) dispatch({ type: "drop", key: opts.retryKey })
    noteLocalEchoCid(localCid)
    const staged = lazyPendingModelRef.current
    dispatch({ type: "echo", text, images, cid: localCid, expectedSelection: staged?.sessionId === selection.id ? expectedChoice(staged) : undefined })
    setNotice({ text: lazySendPhaseText("starting"), tone: "warn", codes: ["progress"] })
    lazySendTimerRef.current = window.setTimeout(() => {
      lazySendTimerRef.current = null
      if (lazySendRef.current?.token === token) failLazySend(COPY.watchTimeout, true)
    }, HARNESS_START_TIMEOUT_MS + SESSION_ONLINE_WATCH_MS)
    void beginHarness("session", selection.id, { sessionId: selection.id }).then((result) => {
      if (lazySendRef.current?.token !== token) return
      if (!result.ok) {
        failLazySend(result.error, true)
        return
      }
      lazyAcceptedRef.current = token
      const transition = stepLazySend(lazySendRef.current, { type: "harness-accepted" })
      setLazySend(transition.send)
      if (transition.send) setNotice({ text: lazySendPhaseText(transition.send.phase), tone: "warn", codes: ["progress"] })
      // already_running / already online: beginHarness already subscribed to the room;
      // wait for subscribed/snapshot online confirmation before submitting (do not send early).
    })
    return true
  }, [pendingImagesRef, channel, beginHarness, clearLazyTimers, clearPendingImages, failLazySend, noteLocalEchoCid, setLazySend, draftRef, setDraft, dispatch, setNotice])

  useEffect(() => {
    queueLazySendRef.current = queueLazySend
  }, [queueLazySend])

  const refreshSessions = useCallback(() => {
    const deviceId = selectedDeviceRef.current
    if (deviceId) loadSessions(deviceId)
  }, [loadSessions])

  const enableSession = useCallback((sessionId: string) => {
    void beginHarness("session", sessionId, { sessionId })
  }, [beginHarness])

  const cancelSessionStart = useCallback((id: string) => {
    const watch = armingRef.current[id] ?? pendingWatchRef.current[id]
    if (watch?.kind === "cwd") clearPendingRef.current(id)
  }, [])

  const createSession = useCallback((cwd: string) => {
    // Creating a new session is a real open: void any unloaded selection/queue immediately
    cancelLazySendRef.current(false)
    lazyPendingModelRef.current = null
    setLazySelection(null)
    // New-session page needs to know if an existing session collided (alreadyRunning): not a start failure, and skip sending first message (integration test 10)
    return beginHarness("cwd", cwd, { cwd })
  }, [beginHarness, setLazySelection])

  const adminRequest = useCallback(async (frame: Record<string, unknown>, lost: string) => {
    if (!authedRef.current || loginSession.id !== loginId) throw new RelayError("offline", t("Connection closed"))
    try { return await channel.raw(frame, lost) }
    catch (error) {
      if (errorCode(error) === "admin_required" && loginSession.id === loginId && frame.adminToken === adminTokenRef.current) {
        setAdminToken("")
      }
      throw error
    }
  }, [loginId, loginSession, channel, setAdminToken])

  /** Create one-time pairing code (DOC/71 §4.1): requires admin token; relay replies ack{data:{code, expiresAt}}, stored in relay memory only */
  const createPairCode = useCallback(async (adminToken: string, replacePairRef?: string): Promise<{ code: string; expiresAt: number; pairRef?: string }> => {
    if (!hasCap(serverRef.current, "device.token")) throw new RelayError("unsupported", t("The current server does not support device pairing"))
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    const frame = pairCreateFrame(secret)
    const request = replacePairRef && hasCap(serverRef.current, "device.pair-status") ? { ...frame, replacePairRef } : frame
    const data = await adminRequest(request, t("No pairing code received. Please try again."))
    const parsed = parsePairCreateReply(data)
    if (!parsed) throw new RelayError("server_error", t("The server did not provide a pairing code"))
    return parsed
  }, [adminRequest])

  /** Revoke device: requires admin token; invalidates all its tokens, relay drops its sockets, roster updates via room_list */
  const revokeDevice = useCallback(async (deviceId: string, adminToken: string) => {
    if (!hasCap(serverRef.current, "device.token")) throw new RelayError("unsupported", t("The current server does not support device revocation"))
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    await adminRequest(deviceRevokeFrame(deviceId, secret), t("No response received. Revocation status is unknown; check the device list to confirm."))
  }, [adminRequest])

  /**
   * Step 2 of QR device link: only after admin confirms does relay consume the code, issue a device token, and push it down to the pending pi runtime.
   * Same gate as pair_create: requires admin token (returns admin_required locally without sending if missing/short).
   * Crypto Phase 2: when the lookup was a keyed pairing and this viewer holds
   * the ACK, a locally computed contentKeyGrant (the ACK wrapped to the new
   * device's box key) rides along for the relay to pass through untouched.
   * When any precondition is missing the frame is unchanged, and the device
   * can still fetch the ACK later via content_key_request.
   */
  const approvePairLink = useCallback(async (code: string, adminToken: string) => {
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    let grant: { to: string; nonce: string; ct: string } | undefined
    const core = identityCoreRef.current ?? (await ensureIdentityReady())
    const stash = pairLookupStashRef.current
    if (core && stash && stash.code === code && stash.info.keyFp && stash.info.boxPub) {
      grant = (await core.wrapAckGrant(core.accountId(), stash.info.keyFp, stash.info.boxPub)) ?? undefined
    }
    await adminRequest(pairApproveFrame(code, secret, grant), t("No response received. Linking status is unknown; check the device list to confirm."))
    pairLookupStashRef.current = null
  }, [adminRequest, ensureIdentityReady, identityCoreRef])

  // ACK delivery retry (A3-F3): the post-auth step asks the account's keyed
  // ends for a wrapped ACK exactly once per connection. If no holder was
  // ready at that instant (bridge still starting, device came online
  // later), nothing ever asked again until a room snapshot happened to
  // trigger it -- the devices page sat at "waiting" for minutes with the
  // holder online. While this viewer is registered and holds no ACK,
  // re-ask whenever the set of online paired devices changes, plus a slow
  // heartbeat re-ask, so delivery no longer depends on opening a room.
  // Duplicate requests are harmless: holders wrap and send another grant,
  // and accepting a grant for the ACK already held is a no-op re-store.
  const ackAskAtRef = useRef(0)
  const keyedOnlineSig = devices
    .filter((device) => device.online && device.paired)
    .map((device) => device.id)
    .sort()
    .join(",")
  const waitingAck = viewerIdentity.hasIdentity && viewerIdentity.registered && !viewerIdentity.hasAck
  useEffect(() => {
    if (!waitingAck || !authed) return
    const ask = () => {
      if (authModeRef.current !== "key" || !authedRef.current) return
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      ackAskAtRef.current = Date.now()
      try {
        ws.send(JSON.stringify(contentKeyRequestFrame()))
      } catch {
        /* the close path handles a dead socket */
      }
    }
    ask()
    const timer = window.setInterval(() => {
      if (Date.now() - ackAskAtRef.current >= 30000) ask()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [waitingAck, authed, keyedOnlineSig])

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId) ?? null
  const listedSessions = useMemo(
    () =>
      selectedDevice
        ? mergeDeviceSessions(selectedDevice, previewRooms, previewSessionsByDevice[selectedDevice.id] || [], !!truncatedByDevice[selectedDevice.id])
        : [],
    [selectedDevice, previewRooms, previewSessionsByDevice, truncatedByDevice],
  )
  const sessionsTruncated = selectedDeviceId ? !!truncatedByDevice[selectedDeviceId] : false
  const pendingStart = selectedDeviceId ? pendingStarts[selectedDeviceId] ?? null : null
  const resolvedLazySession = useMemo(
    () => resolveLazySessionWithCache(lazySession, sessionsByDevice),
    [lazySession, sessionsByDevice],
  )
  /** Synthetic room for previewed unloaded sessions across all three skins (no subscribe, no start) */
  const lazyRoom = useMemo(() => (resolvedLazySession ? lazyRoomFromRow(resolvedLazySession) : null), [resolvedLazySession])
  const shownRooms = useMemo(() => withLazyRoom(previewRooms, lazyRoom), [previewRooms, lazyRoom])

  /** Single source of truth for composer facts: components read this object instead of deriving canSend/canType/placeholder.
   *  Defined in relay/composerFacts.ts (also used by gallery fixtures): unloaded session on online device counts as online and sends via lazySend. */
  const composerFacts = useMemo(
    () =>
      composerFactsOf({
        draft,
        authed,
        browserOnline,
        roomId,
        online,
        deviceMode,
        selectedDevice,
        lazySession: resolvedLazySession,
        busy,
        sendMode,
        sending: sendingSend || !!lazySend,
        failurePulse,
        lastFailure,
        pendingImages: pendingImages.length,
        pendingFiles: pendingFiles.length,
      }),
    [draft, authed, browserOnline, roomId, online, deviceMode, selectedDevice, resolvedLazySession, busy, sendMode, sendingSend, lazySend, failurePulse, lastFailure, pendingImages, pendingFiles],
  )
  const composer = useComposerUi(composerFacts)
  /** "Retry" on failed bubble: available whenever link and room are ready, independent of current draft text. */
  const retryReady =
    (!roomCryptoStatuses[roomId] || roomCryptoStatuses[roomId] === "ready") &&
    authed &&
    (online || !!lazySession) &&
    !!roomId &&
    !lazySend &&
    !sendingSend &&
    (!deviceMode || !!selectedDevice?.online)

  return {
    token,
    /** Admin token (localStorage only): used only for pair_create / device_revoke, masked in UI, excluded from auth frame */
    adminToken,
    setAdminToken,
    authed,
    /** Connected via Cloudflare tunnel (serverless mode §4.3): PiApp shows badge in header */
    isViaTunnel,
    status,
    everConnected,
    retryAt,
    /** Consecutive reconnect attempt (real backoff count, never faked from 1); resets on auth success. */
    retryCount,
    /** Dialing / awaiting auth_result; distinguishes "attempting" from "disconnected". */
    trying,
    reconnectNow,
    logout,
    authError,
    serverProto: server.proto,
    serverCaps: server.caps,
    /** Relay declared device.token: roster includes auth/paired, supports pair/revoke */
    canManageDevices: hasCap(server, "device.token"),
    // Include synthetic unloaded room so headers/empty states across all three skins find it by roomId;
    // internal subscriptions still read roomsRef (real relay rooms only), so this never triggers loading.
    rooms: shownRooms,
    devices,
    selectedDeviceId,
    selectedDevice,
    deviceMode,
    sessionsByDevice: previewSessionsByDevice,
    sessionsLoading,
    sessionsTruncated,
    pendingStarts,
    pendingStart,
    commandInFlight,
    snapshotPending,
    // Content decryption (crypto Phase 3): honest per-room state for the
    // open room -- waiting for an ACK, a mismatched account key, or a
    // relay refusal -- plus the visible undecryptable-message count.
    roomCryptoStatus: roomId ? roomCryptoStatuses[roomId] ?? null : null,
    decryptFailureCount: roomId ? decryptFailures[roomId] ?? 0 : 0,
    listedSessions,
    lazySession: resolvedLazySession,
    /** Local archive text for unloaded sessions. Pushed by attach after device connects. */
    sessionArchive: (sessionId: string) => {
      if (archiveTick < 0) return null
      const deviceId = selectedDeviceRef.current
      if (!deviceId || !sessionId) return null
      // touch: reading bumps LRU position so the currently viewed archive is not evicted.
      return archiveView(touchSessionArchive(archivesRef.current, `${deviceId}\n${sessionId}`))
    },
    lazySend,
    roomId,
    /** P9 B: active session purged with no sibling session -> container opens new-session page (one-shot signal). */
    purgedRoom,
    selectionNonce,
    online,
    roomDown,
    busy,
    /** Latest assistant turn completion signal (used for badge when tab blurred/hidden); cleared on room switch/disconnect/clear. */
    turnEnd,
    /** Other-room turn completions (B-1 per-room edge tracking): other-room done/error source for attention aggregation, memory-only. */
    roomTurnEnds,
    /** Local dialog wait: {kind,title,startedAt} or null; notice only, no answer. */
    uiPrompt,
    /** Dialog observation (O1): open dialog cards (multi-slot) and extension UI status snapshot; read-only. */
    dialogs,
    /** Dialog answering (O2): denial receipts, dismiss receipt, send answer (first answer broadcasts, bridge arbitrates). */
    dialogReceipts,
    dismissDialogReceipt,
    sendDialogAnswer,
    /** Answer a specific room (used by inbox to reply inline to other rooms, D-§1). */
    sendDialogAnswerTo,
    /** Local inbox ledger copy (D-§1, metadata only) and manual clear (done/error only). */
    inbox: previewInbox,
    dismissInbox,
    /** Schedules (D-§3): active room list / full bucketed map / create and cancel (relay-local commands). */
    schedules: roomId ? (schedulesByRoom[roomId] ?? []) : [],
    schedulesByRoom,
    createSchedule,
    cancelSchedule,
    fetchScheduleText,
    extStatus,
    /** Current room's device-owned switch sync view (settings surfaces). */
    switchSyncView,
    adoptedSwitches,
    activity,
    autoRetry,
    notice,
    /** Chapter 5 notice stack (N1-N8): visible cards, queue, and all actions. */
    notices: noticeStack.visible,
    noticeQueue: noticeStack.queue.length,
    dismissNotice: noticeStack.dismiss,
    dismissTopNotice: noticeStack.dismissTop,
    pauseNotice: noticeStack.pause,
    resumeNotice: noticeStack.resume,
    runNoticeAction: noticeStack.runAction,
    pushNotice: noticeStack.push,
    clearNotices: noticeStack.clear,
    retractNoticeScope: noticeStack.retract,
    queue,
    /** Extension-managed remote queue (full remote_queue_state frame): pending is editable/cancellable. */
    remoteQueue,
    /** P5.6 page outbox (active session, FIFO): messages sent while disconnected/offline, replayed in order on recovery. */
    outbox,
    outboxCancel,
    outboxRetry,
    /** navigator.onLine: false when browser reports offline */
    browserOnline,
    queueEdit,
    queueCancel,
    queueSendNow,
    queueFetchFullText,
    refreshRemoteQueue,
    /** Quantified result of latest compaction (tokensBefore/estimatedTokensAfter real values, never fabricated). */
    lastCompaction,
    /** Event-pushed task list; empty array = none (card hidden), passed through unedited. */
    taskList: taskSnapshot.tasks,
    taskProgress: taskSnapshot.progress,
    taskListUnavailable: taskSnapshot.unavailable === true,
    /** Terminal capsule entries: driven by tool_execution_* events, bash/powershell only. */
    terminalItems,
    /** All currently executing tool/script entries (tool_execution_start -> end). */
    activeToolCalls,
    /** Full agent_state snapshot; stays empty when no producer exists, keeping capsule row hidden. */
    agentState,
    model,
    modelMeta,
    usage,
    thinkingLevel,
    draft,
    /** Publicly uses hydration-tracking wrapper (P3-3); internal programmatic restores still call raw setDraft. */
    draftKey,
    captureDraft,
    dropSentPendingFiles,
    setDraft: setDraftTracked,
    /** Fork restore: survives regardless of whether command ack or new room subscribe lands first (see restoreDraftAfterSwitch). */
    restoreDraftAfterSwitch,
    /** Busy delivery mode (default auto) and optional persistence. */
    sendMode,
    setSendMode,
    pendingImages,
    addPendingImages,
    removePendingImage,
    clearPendingImages,
    pendingFiles,
    addPendingFiles,
    removePendingFile,
    clearPendingFiles,
    composer,
    retryReady,
    transcript: transcript as Transcript,
    /** Long-session history backfill (R2-5): entry state (per room) + backfill action (get_entries command area). */
    history,
    loadEarlierHistory,
    login,
    sendText,
    abort,
    runCommand,
    subscribeShellEvents,
    /** E2EE PTY shell crypto helpers (optional on Relay type so dev fixtures stay compatible). */
    ...({ encryptShellInput, decryptShellText } as {
      encryptShellInput?: (roomId: string, data: string) => Promise<string | null>
      decryptShellText?: (roomId: string, ct: string) => Promise<string | null>
    }),
    /** Multi-server relay switching (optional on Relay type for Android App & custom Web endpoints). */
    ...({
      relayUrl: targetUrl,
      customRelayUrl: relayUrl,
      relayDisplayHost: relayDisplayHostFromUrl(targetUrl),
      savedServers,
      switchServer,
      removeSavedServer,
      restoreSavedServer,
      clearCustomServer,
      remoteControllers: authed ? remoteControllers : EMPTY_CONTROLLERS_STATE,
      refreshRemoteControllers: () => sendControllersGetFrame(wsRef.current),
    } as {
      relayUrl?: string
      customRelayUrl?: string
      relayDisplayHost?: string
      savedServers?: readonly RelayServerProfile[]
      switchServer?: (rawUrl: string, opts?: { token?: string; name?: string }) => { ok: true; url: string; host: string } | { ok: false; error: string }
      removeSavedServer?: (idOrUrl: string) => void
      restoreSavedServer?: (profile: RelayServerProfile) => void
      clearCustomServer?: () => void
      remoteControllers?: RemoteControllersState
      refreshRemoteControllers?: () => boolean
    }),
    /** P10 usage activity: usage_get -> usage_snapshot (honest empty state on disconnect/timeout/legacy relay). */
    getUsage,
    /** P11 identity row: custom relay server name (null on legacy relay -> UI falls back to hostname) */
    settingsSession: { id: loginId, current: () => loginSession.id === loginId && !stopRef.current },
    sidebarOwner: server !== V3_SERVER && relayId ? { accountId: server.accountId || selectedDevice?.accountId || "admin", relayId } : undefined,
    serverName: server?.serverName ?? null,
    syncedMobileNav,
    mobileNavMessage: navStatusText(navStatus),
    pushMobileNav: navSync.choose,
    /** P1 §10: read a single file under active session cwd (no directory listing). */
    getFile,
    /** On-demand fetch for omitted image: accepts only entryId + blockIndex present in projection/history. */
    getImage,
    /** P1 §11: host diagnostics (version / attach / recent errors / log tail). */
    getHostDiag,
    runDeviceCommand,
    /** P9 C: list subdirectories within browseable scope on this device (fs.browse list_dirs). */
    listDirs,
    searchSessionBodies,
    /** Delete session file: sent to an online room sharing the target's cwd (P8 R25). */
    deleteSessionFile,
    /** Delete session (P9 B): uses device-level command + session_removed when session.purge exists; else falls back to deleteSessionFile. */
    deleteSession,
    /** Hide session from this browser's list only (keeps file on device disk). */
    showHiddenSessions,
    hideSession,
    /** Unloaded sessions: rename / export / cold fork (all via device channel, no load required). */
    renameSessionFile,
    exportSessionFile,
    forkSessionFile,
    sessionNameForPath,
    notify,
    selectRoom,
    selectListedSession,
    selectDevice,
    enableSession,
    refreshSessions,
    createSession, cancelSessionStart,
    createPairCode,
    revokeDevice,
    lookupPairLink,
    approvePairLink,
    /** Viewer identity (crypto Phase 2): state snapshot for the settings surface. */
    viewerIdentity,
    /** Generate + register this browser's identity keys, then reconnect into key auth. */
    enableViewerIdentity,
    /** Wipe the local identity (keys + ACK copies) and drop back to token auth. */
    disableViewerIdentity,
    /** Clear a key-auth rejection and retry key auth. */
    retryViewerIdentityAuth,
    /** Raw ACK bytes for the passphrase-backup flow only (viewerIdentity.ts owns the rules). */
    exportViewerAck: () => viewerIdentityFacade.exportAck(),
    /** Store an ACK recovered from a passphrase backup. */
    importViewerAck: async (ack: Uint8Array) => {
      await viewerIdentityFacade.importAck(ack)
      syncIdentityState()
    },
    /** Authorized-viewer roster via the identity admin channel. */
    listViewers: () => viewerIdentityFacade.listViewers(),
    /** Revoke one viewer via the identity admin channel. */
    revokeViewer: (targetViewerId: string) => viewerIdentityFacade.revokeViewer(targetViewerId),
  }
}

export type ShellStreamEvent =
  | { type: "shell_output"; roomId: string; shellId: string; data: string; seq?: number }
  | { type: "shell_exit"; roomId: string; shellId: string; code: number | null; signal: string | null }

export type Relay = ReturnType<typeof useRelay>
