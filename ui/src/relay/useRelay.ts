import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { UsageSnapshotFrame } from "@/pi/usage/types"
import { bodySearchTargetsOf, mergeBodySearchReplies, type BodySearchReply } from "./bodySearch"
import { CommandChannel } from "./commands"
import { readDeletedSessions, withoutDeletedRooms, withoutDeletedSessions } from "./deletedSessions"
import { composerFactsOf } from "./composerFacts"
import { sessionTitleOf } from "./titleText"
import { archiveView, rememberSessionArchive, touchSessionArchive, type ArchiveSession } from "./sessionArchive"
import {
  archiveKeysOf,
  createPurgedSessionTable,
  parseSessionRemoved,
  purgedIdsOf,
  rememberPurgedSessions,
  removalTargetOf,
  withoutPurgedSessions,
  withoutRemovedRooms,
  withoutRemovedSessions,
} from "./sessionRemoved"
import {
  ADMIN_TOKEN_COPY,
  ADMIN_TOKEN_STORAGE_KEY,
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
  preferredDeviceId,
  roomDeviceId,
  rosterActive,
  samePath,
  viewerListRefusal,
  type Device,
  type DirListResult,
  type ListedSession,
  type PendingStart,
  type RoomInfo,
  type SessionEntry,
} from "./devices"
import {
  MAX_PENDING_IMAGES,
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
import { autoRetryEndNotice, autoRetryStartNotice, compactionErrorNotice, legacyNoticeInput, NOTICE_LINK_DOWN_SCOPE, noticeChannel } from "@/chat/composer/noticeBridge"
import { taskListAfterEvent, type TaskListItem } from "@/chat/composer/taskList"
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
import { useRelayModelSync } from "./useRelayModelSync"
import { V3_SERVER, ackReportFrame, authFrame, contentKeyRequestFrame, deviceRevokeFrame, frameWithAdminToken, hasCap, isCid, newCid, pairApproveFrame, pairCreateFrame, serverInfo, viewerAuthFrame, type ServerInfo } from "./protocol"
import type { PairLookupInfo } from "./pairLink"
import {
  EMPTY_VIEWER_IDENTITY_STATE,
  getDefaultViewerIdentityCore,
  setViewerIdentityTransport,
  viewerIdentity as viewerIdentityFacade,
  type ViewerIdentityCore,
  type ViewerIdentityState,
} from "./viewerIdentity"
import {
  RoomKeyCache,
  decryptRoomEvent,
  decryptSnapshotMessages,
  isContentEnvelope,
  isKeylessDeliveryReceipt,
  snapshotKeyInfoOf,
} from "./contentDecrypt"
import { resolveDialogEvent } from "./dialogCrypto"
import { mobileNavFromPrefsSubset } from "@/pi/model/prefs"
import type { PiMobileNavMode } from "@/pi/mobile/types"
import { emptyRemoteQueue, parseRemoteQueueState, type RemoteQueueState } from "./remoteQueue"
import { compactionNumbersOf } from "./compactionResult"
import { readRoomDraft, saveRoomDraft, reconcileRemoteDraft, roomDraftFromRaw, shouldPersistDraft, DRAFTS_STORAGE_KEY } from "./drafts"
import {
  EMPTY_OUTBOX,
  OUTBOX_DELIVERY_CONFIRM_MS,
  finalFramesOf,
  loadOutbox,
  nextReplay,
  outboxClaimedBy,
  outboxOf,
  saveOutbox,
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
import {
  CONNECT_TIMEOUT_MS,
  DELIVERY_CONFIRM_TIMEOUT_COPY,
  FINAL_FRAME_FAILED_COPY,
  KNOWN_ROOM_IDS_MAX,
  LOCAL_ECHO_CIDS_MAX,
  MESSAGE_START_DEDUPE_MS,
  OUTBOX_REQUEUE_CODES,
  PING_INTERVAL_MS,
  RESYNC_GAP_MS,
  SUPPRESSED_STARTED_ROOMS_MAX,
  SWITCH_COMMANDS,
  type HistoryState,
  type LastCompaction,
  type LazySendWithImages,
  type NoticeCode,
  type PendingBackfill,
  type Queue,
  type RelayQueryWaiter,
  type RoomCryptoStatus,
  type SessionRecordInput,
  type UsageState,
  type ViewerListWaiter,
} from "./relayTypes"
import {
  acceptPendingImages,
  applySessionRenameToList,
  buildListedSession,
  clearConnectivity,
  clearNoticeCode,
  cwdLabel,
  deletedStorage,
  forkedSessionRow,
  hasNoticeCode,
  headerLine,
  isRecord,
  lostMessageFor,
  newDedupeKey,
  omitRecordKeyWhen,
  outboxStorage,
  readStoredLazySelection,
  resolveLazySessionWithCache,
  resultText,
  roomGroups,
  safeStore,
  sessionFileRow,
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
  parseRenameFileReply,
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
import { useRelayCrypto } from "./useRelayCrypto"
import { decryptShellOutputEvent, useRelayShellCrypto } from "./useRelayShellCrypto"
import { sendUsageQueryFrame } from "./useRelayUsage"
import { useRelayTranscriptBatch } from "./useRelayTranscriptBatch"
import { useRelaySwitchSync } from "./useRelaySwitchSync"
import { useRelayDialogsAndSchedules } from "./useRelayDialogsAndSchedules"
import { useRelaySessionOps } from "./useRelaySessionOps"
import { useRelayConnectionOps } from "./useRelayConnectionOps"
import { useRelayPendingFiles } from "./useRelayAttachments"
import { useRelayOutbox } from "./useRelayOutbox"
import { useRelayRemoteQueue } from "./useRelayRemoteQueue"
import { EMPTY_CONTROLLERS_STATE, detectLocalControllerMeta, normalizeControllersPayload, sendControllersGetFrame, type RemoteControllersState } from "./controllers"
import { localizeServerMessage } from "../i18n/serverMessages"
import { loadSavedServers, parseRelayInput, readActiveRelayUrl, relayDisplayHostFromUrl, removeServerProfile, saveServerProfile, writeActiveRelayUrl, type RelayServerProfile } from "./relayEndpoint"

export type { Device, ListedSession, PendingStart, RoomInfo, SessionEntry } from "./devices"
export type { RoomCryptoStatus, SessionRecordInput, UsageState }
export { composerGate, cwdLabel, forkedSessionRow, headerLine, roomGroups, rosterActive }

type Notice = { text: string; tone: "warn" | "bad"; codes?: NoticeCode[]; scope?: string; context?: string } | null
/** 一次助手回合的完成信号：seq 单调递增供 UI 只消费一次；error 区分成功/错误角标。 */
export type TurnEnd = { seq: number; at: number; roomId: string; error: boolean }

// purgedSessionsRef 不封顶：B1 的整表过滤要求页面生命周期内已删 id 一个都不能少。
const TERMINAL_HISTORY_IDS_MAX = TOOL_END_META_MAX

function capGrowingSet(set: Set<string>, max: number): void {
  while (set.size > max) {
    const oldest = set.values().next().value
    if (typeof oldest !== "string") break
    set.delete(oldest)
  }
}

export function roomTitle(room: RoomInfo | null) {
  return room ? sessionTitleOf(room) : "选择一个会话"
}

/** 回合结束时最后一条助手消息是否错误：error / errorMessage 任一成立即算错误结束。 */
export function lastAssistantFailed(items: Transcript["items"]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind !== "assistant") continue
    // 中断（aborted）也带 errorMessage，但那是用户停止，不算出错
    return item.stopReason !== "aborted" && (item.stopReason === "error" || !!item.errorMessage)
  }
  return false
}

/** 快照/终版消息数组版本：快照刚 dispatch、transcript 还没落到 ref 时用它判错误。 */
export function lastAssistantMessageFailed(messages: readonly AgentMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    return message.stopReason !== "aborted" && (message.stopReason === "error" || !!message.errorMessage)
  }
  return false
}

/** 快照里最后一条助手消息是 aborted：那一轮是被停止的（旧 relay 不带 turnStopped 时的依据）。 */
export function lastAssistantMessageStopped(messages: readonly AgentMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    return message.stopReason === "aborted"
  }
  return false
}

export function useRelay() {
  const [relayUrl, setRelayUrl] = useState(() => readActiveRelayUrl())
  const [savedServers, setSavedServers] = useState<RelayServerProfile[]>(() => loadSavedServers())
  /** 页面是否经 Cloudflare quick tunnel 打开（或移动端连向 quick tunnel 地址，免服务器模式 §4.3）。 */
  const isViaTunnel = isViaTunnelHostname(location.hostname) || (!!relayUrl && isViaTunnelHostname(relayDisplayHostFromUrl(relayUrl).replace(/:\d+$/, "")))
  const [token, setToken] = useState(() => safeStore.get("pi_remote_viewer_token") || "")
  /** 管理命令的独立口令；只存本机浏览器，不进 viewer 握手，也不在界面明文回显。 */
  const [adminToken, setAdminTokenValue] = useState(() => safeStore.get(ADMIN_TOKEN_STORAGE_KEY) || "")
  const setAdminToken = useCallback((next: string) => {
    setAdminTokenValue(next)
    if (next) safeStore.set(ADMIN_TOKEN_STORAGE_KEY, next)
    else safeStore.remove(ADMIN_TOKEN_STORAGE_KEY)
  }, [])
  // Viewer identity (crypto Phase 2): the core lives in relay/viewerIdentity.ts
  // (keys in IndexedDB); this hook only mirrors its snapshot into React state
  // and wires it to the socket. Identity is additive: without a registered
  // identity every code path below behaves exactly as the token-only client.
  const [viewerIdentity, setViewerIdentity] = useState<ViewerIdentityState>(EMPTY_VIEWER_IDENTITY_STATE)
  /** The shared identity core instance (same one the settings facade uses). */
  const identityCoreRef = useRef<ViewerIdentityCore | null>(null)
  const identityReadyRef = useRef<Promise<ViewerIdentityCore | null> | null>(null)
  /** Auth mode of the current connection attempt, chosen in onopen. The
   *  auth_result failure branch reads it: a failed KEY attempt must never
   *  fall back to token auth, and must not wipe the stored viewer token. */
  const authModeRef = useRef<"key" | "token">("token")
  /** Fingerprint whose key auth the relay has rejected. While it matches the
   *  current identity, connect() refuses to dial: no silent retry loop and
   *  no silent downgrade. Cleared by retryViewerIdentityAuth / re-enable. */
  const keyAuthBlockedFpRef = useRef<string | null>(null)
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
  const [status, setStatus] = useState("未连接")
  /** 这个 token 连上过：之后断开算"重连"，界面出断线横幅而不是首次连接的加载条 */
  const [everConnected, setEverConnected] = useState(false)
  /** 排定的下一次重连时刻（断线横幅倒计时）；正在连或已连上时为 null */
  const [retryAt, setRetryAt] = useState<number | null>(null)
  /** 连续第几次重连（成功认证归零）：第 1 次只显示「重连中…」，第 2 次起才报次数/倒计时。 */
  const [retryCount, setRetryCount] = useState(0)
  /** 正在拨号或等 auth_result（含手动立即重连）。这期间还没断开，不能按 offline 展示。 */
  const [trying, setTrying] = useState(false)
  const [authError, setAuthError] = useState("")
  /** relay 在 auth_result 里声明的协议版本与能力；界面按能力开关功能（DOC/71 §1） */
  const [server, setServer] = useState<ServerInfo>(V3_SERVER)
  /** P11 prefs-sync（additive）：服务端账号级 mobileNav（null=旧 relay/无记录，保持本地默认 list） */
  const [syncedMobileNav, setSyncedMobileNav] = useState<PiMobileNavMode | null>(null)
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
  /** sessionsByDevice 的 ref 镜像：onmessage 闭包（useCallback([])）里处理 session_removed 时要看最新清单。 */
  const sessionsByDeviceRef = useRef(sessionsByDevice)
  useEffect(() => {
    sessionsByDeviceRef.current = sessionsByDevice
  }, [sessionsByDevice])
  /**
   * B1：已 purge 会话（deviceId → 被 session_removed 点名过的 id）。purge 是永久删除，之后任何在途
   * get_sessions 回包都不能把它写回清单（公网 + archive burst 下回包可能比删除帧晚 ~1s 落地）；
   * loadSessions 的 .then 落地前按它过滤，见 withoutPurgedSessions。
   */
  const purgedSessionsRef = useRef(createPurgedSessionTable())
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [truncatedByDevice, setTruncatedByDevice] = useState<Record<string, boolean>>({})
  /**
   * 长会话历史补拉（R2-5 / P3-7）的入口状态，跟房间走：
   * status: more=可补拉 / loading=在途 / error=失败可重试 / done=无更多；
   * truncated 区分 done 的两种含义（“已到最早” vs “从未截断”）；
   * loads/lastAdded 供 parts 在补拉落地后扩渲染窗并锚定滚动。
   */
  const [history, setHistory] = useState<HistoryState>({
    room: "",
    status: "done",
    error: "",
    truncated: false,
    loads: 0,
    lastAdded: 0,
  })
  const historyRef = useRef(history)
  /** 补拉游标：已并入的最早分支条目（entryId + 扁平下标；下标只增不移）。首个游标靠指纹对齐发现。 */
  const historyCursorRef = useRef<{ entryId: string; index: number } | null>(null)
  /** 补拉在途标记：连点只发一轮（与 status=loading 双保险）。 */
  const historyFlightRef = useRef(false)
  /** 全量快照代次：快照一到，在飞的补拉结果作废（转录已被整段替换）。 */
  const historyGenRef = useRef(0)
  /** 历史补拉的客户端窗口缓存（UI·relay 中-5）：跨页按 entryId/下标复用，换房/全量快照清空。 */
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
   * P9 B（spec §4.7.1 第 5 条）：正在看的会话被删、同一台设备上没有别的会话可切时的一次性信号。
   * useRelay 不碰界面状态，只把"该进新建会话页"这件事告诉容器层（PiAppBody 的 effect 监听）；
   * { deviceId, id: 被删会话, at } —— at 用于一次性去重，普通"还没选会话"不会误触发。
   */
  const [purgedRoom, setPurgedRoom] = useState<{ deviceId: string; id: string; at: number } | null>(null)
  const [online, setOnline] = useState(false)
  /** 当前会话的本机 pi 确实掉线了（选中时就不在线，或掉线超过防抖窗口）；红条只看它，换会话的过渡期不闪 */
  const [roomDown, setRoomDown] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 本机弹窗等待：start 设置/更新，end、换房、断线立即清空。只提示，不应答。 */
  const [uiPrompt, setUiPrompt] = useState<UiPrompt | null>(null)
  /** 对话框观察（O1）：tap 捕获到的在开弹窗内容卡（多槽，按 dialogId）；只读展示，不应答（应答是 O2）。 */
  const [dialogs, setDialogs] = useState<DialogCard[]>([])
  /** dialogs 的 ref 镜像：dialog_close 到达时要先取到被关的卡片（拼拒绝回执），再走归约摘卡。
   *  归约处（handleEvent 的 dialog 分支）同步推进本 ref（B-8）；下面的 effect 只是其余清理点的兜底同步。 */
  const dialogsRef = useRef<DialogCard[]>([])
  useEffect(() => {
    dialogsRef.current = dialogs
  }, [dialogs])
  /** 对话框应答（O2）：被拒绝 dialog 的回执（理由原文呈现；独立于 dialogs，关一张少一张）。 */
  const [dialogReceipts, setDialogReceipts] = useState<DialogReceipt[]>([])
  /** 扩展 UI 状态最后一份快照（ext_status：statuses/widgets/title/working/tap 健康度）。 */
  const [extStatus, setExtStatus] = useState<ExtStatusSnapshot | null>(null)
  /** 最近一次助手回合结束（busy true→false）：UI 在页面失焦/隐藏时据此加角标。 */
  const [turnEnd, setTurnEnd] = useState<TurnEnd | null>(null)
  /** 别房回合结束记录（B-1）：turnEnd 只由当前房产生，别房的落定靠 RoomTurnTracker
   *  在帧被房间过滤丢弃之前从各房 busy 边沿与别房事件帧记账（见 attention.ts）。 */
  const [roomTurnEnds, setRoomTurnEnds] = useState<TurnEnd[]>([])
  /** 收件箱账本本地副本（设计 D §1）：auth/room_list 快照整替、inbox_update 增量并入；
   *  旧 relay 无此面恒为空数组，attention 归约据「切片在不在」决定别房 waiting 的来源。 */
  const [inbox, setInbox] = useState<InboxEntry[]>([])
  const inboxRef = useRef<InboxEntry[]>([])
  const [remoteControllers, setRemoteControllers] = useState<RemoteControllersState>(EMPTY_CONTROLLERS_STATE)
  /** 定时排期本地副本（设计 D §3）：按房间分桶——room_list 条目内的 schedules 快照
   *  整替、schedule_update 单房全量替换；旧 relay 无此面恒为空。 */
  const [schedulesByRoom, setSchedulesByRoom] = useState<Record<string, ScheduleEntry[]>>({})
  const schedulesRef = useRef<Record<string, ScheduleEntry[]>>({})
  const roomTurnTrackerRef = useRef<RoomTurnTracker>(emptyRoomTurnTracker())
  /** 追踪器提交：引用没变（无边沿）就不触发状态更新，流式高频帧下保持安静。 */
  const commitRoomTurnTracker = (next: RoomTurnTracker) => {
    if (next === roomTurnTrackerRef.current) return
    roomTurnTrackerRef.current = next
    setRoomTurnEnds(roomTurnEndsOf(next))
  }
  const [activity, setActivity] = useState("")
  /** 只有 connectivity / progress 系提示还留在这个单槽（连接横幅与状态行）；其余进通知栈。 */
  const [notice, setChannelNotice] = useState<Notice>(null)
  const noticeStack = useNotices()
  const pushNotice = noticeStack.push
  const clearNoticeStack = noticeStack.clear
  const retractNoticeStack = noticeStack.retract
  /** 兼容 132 个既有 setNotice 调用点：只按稳定 code 分通道，不改文案、不改匹配。 */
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
  const [queue, setQueue] = useState<Queue>({ steering: [], followUp: [] })
  /** 最近一次压缩的量化结果（R3-3 第 2 项 → C-5 口径）：compaction_end 成功帧带 result
   *  时才记。**当前无呈现消费者**——量化呈现一律走 CompactDialog 的命令回包（闭包内
   *  的即时值），此状态只作事件路的前向兼容记录。防冒充纪律：新一轮 compaction_start
   *  到达即清零，事件帧没带新数值时保持 null，绝不留上一轮的值冒充本次结果；
   *  日后接消费者必须先过这条纪律（只读本轮 start 之后写入的值）。 */
  const [lastCompaction, setLastCompaction] = useState<LastCompaction>(null)
  /** 扩展自管远程待发：整帧替换；pending 可编辑/取消，injected/failed 只展示。 */
  const [remoteQueue, setRemoteQueueState] = useState<RemoteQueueState>(() => emptyRemoteQueue())
  const remoteQueueRef = useRef<RemoteQueueState>(remoteQueue)
  /** 后端 task_list_state 的最新快照：空数组=清空；只由事件驱动，不在前端合成任务。 */
  const [taskList, setTaskList] = useState<TaskListItem[]>([])
  /** agent_state 全量快照（子智能体）；后端可能暂无生产者，没有帧就保持空。 */
  const [agentState, setAgentState] = useState<AgentEntry[]>([])
  const [model, setModel] = useState("")
  /** 模型的完整身份（provider/modelId/name）。输入卡优先显示 modelId，完整值放 tooltip。 */
  const [modelMeta, setModelMeta] = useState<ModelMeta>({})
  /** 只点选、还没载入的会话；公共 roomId 指向它，但 roomRef 仍为空（不订阅不启动）。
   *  The initial value restores from sessionStorage (C-D1): after a reload /
   *  shell switch the record the user had open comes back, not a live room.
   *  A stored "pi_room" suppresses the restore (see selectedDeviceId). */
  const [lazySession, setLazySessionState] = useState<LazySelection | null>(() =>
    safeStore.session.get("pi_room") ? null : readStoredLazySelection(),
  )
  /** 已经点了发送、正在等本机启动房间的队列（至多一条）。 */
  const [lazySend, setLazySendState] = useState<LazySend | null>(null)
  const [thinkingLevel, setThinkingLevel] = useState("")
  const [usage, setUsage] = useState<UsageState | null>(null)
  // A live room's draft is hydrated by subscribe(); a restored lazy
  // selection never subscribes, so its draft has to come back here instead.
  const [draft, setDraft] = useState(() => {
    if (safeStore.session.get("pi_room")) return ""
    const lazy = readStoredLazySelection()
    return lazy ? readRoomDraft(lazy.id) : ""
  })
  /**
   * 本页乐观气泡的 cid（UI 低危：queue-sync 每帧全表扫一万条转录）。
   * remote_queue_state 只需要更新"本页发出去、还挂着的气泡"；命中集合才进 transcript reducer，
   * 否则跳过（别的端发的消息没有本地 cid，等注入时的 remote 回显，不需要 queue-sync）。
   * 集合按插入顺序封顶，避免长期页面无限增长。
   */
  const localEchoCidsRef = useRef(new Set<string>())
  const directAwaitingRef = useRef(new Map<string, number>())
  const noteLocalEchoCid = useCallback((cid?: string) => {
    if (!cid) return
    localEchoCidsRef.current.delete(cid)
    localEchoCidsRef.current.add(cid)
    capGrowingSet(localEchoCidsRef.current, LOCAL_ECHO_CIDS_MAX)
  }, [])
  /** 已应用过的本页队列条目签名（cid → status|text|error）：同一份状态重复到达时不再进 reducer。 */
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
    // 签名表按本页 cid 上限封顶，长期页面不随历史队列增长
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
  const [pendingImages, setPendingImagesState] = useState<SendImage[]>([])
  const pendingImagesRef = useRef<SendImage[]>([])
  const imageTicket = useRef(0)
  const commitPendingImages = useCallback((next: SendImage[]) => {
    const list = next.slice(0, MAX_PENDING_IMAGES)
    imageTicket.current += 1
    pendingImagesRef.current = list
    setPendingImagesState(list)
  }, [])
  const addPendingImages = useCallback((incoming: SendImage[]) => {
    const current = pendingImagesRef.current
    const accepted = acceptPendingImages(current, incoming)
    if (accepted.length) commitPendingImages([...current, ...accepted])
    return accepted.length
  }, [commitPendingImages])
  const removePendingImage = useCallback((target: SendImage | number) => {
    const current = pendingImagesRef.current
    const index = typeof target === "number" ? target : current.indexOf(target)
    if (index >= 0 && index < current.length) commitPendingImages(current.filter((_, i) => i !== index))
  }, [commitPendingImages])
  const clearPendingImages = useCallback(() => {
    if (pendingImagesRef.current.length) commitPendingImages([])
  }, [commitPendingImages])
  const dropSentPendingImages = useCallback((sent: readonly SendImage[]) => {
    if (!sent.length) return
    const next = pendingImagesRef.current.filter((image) => !sent.includes(image))
    if (next.length !== pendingImagesRef.current.length) commitPendingImages(next)
  }, [commitPendingImages])
  const {
    pendingFiles,
    pendingFilesRef,
    filesTicket,
    addPendingFiles,
    removePendingFile,
    clearPendingFiles,
    dropSentPendingFiles,
  } = useRelayPendingFiles()
  /** 已发出一帧、正在等 ack（S2）。值来自 createSendLock 的同步状态，不只靠 React 渲染。 */
  const [sendingSend, setSendingSend] = useState(false)
  /** 最近一次发送失败（带不上草稿）：S6 只存在一帧，气泡上的重试不依赖它。 */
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

  const wsRef = useRef<WebSocket | null>(null)
  const serverRef = useRef<ServerInfo>(V3_SERVER)
  const tokenRef = useRef(token)
  /** Mirror of the admin token for socket-side closures (identity transport). */
  const adminTokenRef = useRef(adminToken)
  useEffect(() => {
    adminTokenRef.current = adminToken
  }, [adminToken])
  const roomRef = useRef(roomId)
  /** 最后看过的房间：attach 到期/断线清空当前房间后，设备恢复在线时用它自动重开 */
  const lastRoomRef = useRef("")
  const authedRef = useRef(false)
  const backoffRef = useRef(1000)
  const reconnectRef = useRef<number | null>(null)
  /** 最近一次从 relay 收到任何帧的时刻：验活只看它 */
  const lastRxRef = useRef(0)
  const probeTimerRef = useRef<number | null>(null)
  const stopRef = useRef(false)
  const genRef = useRef(0)
  const [channel] = useState(() => new CommandChannel())
  /** Re-read the identity core snapshot into React state after any mutation. */
  const syncIdentityState = useCallback(() => {
    const core = identityCoreRef.current
    setViewerIdentity(core ? core.snapshot() : EMPTY_VIEWER_IDENTITY_STATE)
  }, [])
  /** Load the shared identity core once; resolves null when unavailable. */
  const ensureIdentityReady = useCallback((): Promise<ViewerIdentityCore | null> => {
    if (!identityReadyRef.current) {
      identityReadyRef.current = getDefaultViewerIdentityCore().then((core) => {
        identityCoreRef.current = core
        syncIdentityState()
        return core
      })
    }
    return identityReadyRef.current
  }, [syncIdentityState])
  useEffect(() => {
    void ensureIdentityReady()
  }, [ensureIdentityReady])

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
    noteFileCapped,
    enqueueRoomCryptoTask,
    awaitRoomKey,
    decryptAndStoreArchive,
    deferEncSnapshot,
    deferEncRoomEvent,
    previewRooms,
    previewInbox,
    previewSessionsByDevice,
  } = useRelayCrypto({
    roomKeyCacheRef,
    identityCoreRef,
    ensureIdentityReady,
    syncIdentityState,
    wsRef,
    authedRef,
    archivesRef,
    onArchiveStored: bumpArchiveTick,
    pushNotice,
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
      sendAdminCommand: (frame) => {
        const signed = frameWithAdminToken(frame, adminTokenRef.current)
        return channel.raw(signed, "没有收到回应，结果未知，请稍后核对")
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
            if (keyAuthBlockedFpRef.current) {
              reject(new Error("密钥登录被中转服务拒绝，无法读取观看端名册"))
              return
            }
            const ws = wsRef.current
            if (!ws || ws.readyState !== WebSocket.OPEN || !authedRef.current) {
              if (Date.now() - startedAt >= 10000) {
                reject(
                  new Error(
                    typeof navigator !== "undefined" && navigator.onLine === false
                      ? "浏览器处于离线状态，无法读取观看端名册"
                      : "尚未连接中转服务，无法读取观看端名册",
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
              reject(new Error("读取观看端名册超时，请重试"))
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
              reject(new Error("连接已断开，无法读取观看端名册"))
            }
          }
          attempt()
        }),
    })
    return () => setViewerIdentityTransport(null)
  }, [channel])
  /** 当前房间镜像的同步位置：重连只要增量、重复帧丢弃、缺口补齐都靠它 */
  const syncRef = useRef<SyncState>(emptySync())
  const resyncAtRef = useRef(0)
  const resyncTimerRef = useRef<number | null>(null)

  /** 已经见过的房间 id（用于在同 cwd 多房间里识别"真正的新房间"） */
  const knownRoomIds = useRef<Set<string>>(new Set())
  const busyRef = useRef(false)
  /** 回合完成信号的本地产出：只有真正发生 busy true→false 才发，abort/断线不算完成。 */
  const turnSeqRef = useRef(0)
  const turnActiveRef = useRef(false)
  const turnEmittedRef = useRef(false)
  const turnErrorRef = useRef(false)
  /** 用户按了停止：直到下一次 agent_start（新一轮运行）前，都不发完成/出错信号。 */
  const stopRequestedRef = useRef(false)
  const transcriptRef = useRef(transcript)
  /**
   * 重复到达的 message_start（旧 socket 晚到 / 重复订阅）按 pi 的 timestamp + model 去重：
   * transcript 的 message-start 是无条件开一条 live 气泡，重复帧会留一条永远不结束的幽灵气泡。
   * 窗口只防"短时间内重复"；窗口外再按最近 50 条已落定消息的 timestamp 兜一次。
   */
  const lastMessageStartsRef = useRef<Array<{ stamp: number; model: string; at: number }>>([])
  const messageStartSeen = useCallback((message: AgentMessage): boolean => {
    const stamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : null
    if (stamp === null) return false
    const model = typeof message.model === "string" ? message.model : ""
    const now = Date.now()
    const recent = lastMessageStartsRef.current
    const duplicate = recent.some((entry) => entry.stamp === stamp && entry.model === model && now - entry.at < MESSAGE_START_DEDUPE_MS)
    // 已经落定的同一条消息（快照之后 relay 又重发起始帧）：也不新开气泡
    if (!duplicate) {
      const items = transcriptRef.current.items
      for (let k = items.length - 1; k >= 0 && k >= items.length - 50; k -= 1) {
        const item = items[k]
        if (item.kind === "assistant" && item.timestamp === stamp) return true
      }
      recent.push({ stamp, model, at: now })
      if (recent.length > 50) recent.splice(0, recent.length - 50)
    }
    return duplicate
  }, [])
  /** 新回合开始：允许下一次完成信号，错误标记归零。 */
  const startTurn = useCallback(() => {
    turnActiveRef.current = true
    turnEmittedRef.current = false
    turnErrorRef.current = false
  }, [])
  /** 中断/换房/断线：当前回合不算完成，也不允许后续 settle 补发信号（新回合由 startTurn 解锁）。 */
  const resetTurn = useCallback(() => {
    turnActiveRef.current = false
    turnEmittedRef.current = true
    turnErrorRef.current = false
    stopRequestedRef.current = false
  }, [])
  /** busy true→false 的唯一出口：每个回合只发一次，短时间内的重复帧被 turnEmitted 挡住。 */
  const finishTurn = useCallback((failed = false) => {
    if (turnEmittedRef.current || !roomRef.current) return
    if (!turnActiveRef.current && !busyRef.current) return
    turnActiveRef.current = false
    turnEmittedRef.current = true
    // 停止后 pi 可能再起一个 turn 并立刻以「请求被中断」收尾（stopReason=error）：那是停止的余波，不是出错
    if (stopRequestedRef.current) return
    const error = failed || turnErrorRef.current || lastAssistantFailed(transcriptRef.current.items)
    turnSeqRef.current += 1
    setTurnEnd({ seq: turnSeqRef.current, at: Date.now(), roomId: roomRef.current, error })
  }, [])
  /** 离线状态的防抖定时器：会话换代时旧房间必然先 offline、新房随后才上线，
   *  立即出红条会闪一下。等 2.5s，期间恢复在线就取消；输入条照样立即禁用（消息本来就送不出去）。 */
  const offlineTimer = useRef<number | null>(null)
  const scheduleOffline = useCallback((roomId: string) => {
    if (offlineTimer.current) window.clearTimeout(offlineTimer.current)
    offlineTimer.current = window.setTimeout(() => {
      offlineTimer.current = null
      if (roomRef.current !== roomId) return
      if (roomsRef.current.find((room) => room.id === roomId)?.online) return
      // 换会话会先让旧房间离线，新房间随后才注册。这期间不判离线。
      if (expectedRoomId.current || expectedSessionFile.current || pendingSwitchRef.current) {
        setNotice({ text: "正在切换会话…", tone: "warn", codes: ["connectivity", "progress"] })
        return
      }
      onlineRef.current = false
      setOnline(false)
      setBusy(false)
      setActivity("")
      setRoomDown(true)
      // 设备确认离线：弹窗不可能还在等；完成信号也不再属于可交互会话
      setUiPrompt(null)
      setDialogs([])
      setExtStatus(null)
      resetTurn()
      setTurnEnd(null)
    }, 2500)
  }, [resetTurn])
  const cancelOffline = useCallback(() => {
    if (offlineTimer.current) {
      window.clearTimeout(offlineTimer.current)
      offlineTimer.current = null
    }
  }, [])

  /** in-flight 会话操作的预期目标会话文件，用于换绑后校验 */
  const expectedSessionFile = useRef<string | null>(null)
  /** in-flight 会话操作（new / switch / fork / clone）返回的目标房间 id，用于确定性切换 */
  const expectedRoomId = useRef<string | null>(null)
  /** new / switch / fork / clone 已经发出，正在等新房间出现 */
  const pendingSwitchRef = useRef(false)
  const switchTicketRef = useRef(0)
  /** fork 回填：命令回包可能早于或晚于新房订阅。晚到时先挂起，等 subscribe 清完草稿再补上。 */
  const pendingBackfillRef = useRef<PendingBackfill | null>(null)
  // draft/online 的 ref 镜像：sendText 依赖改成 [] 后引用才稳定，
  // memo(TranscriptItem) 的 onRetry 才不会每次按键都失效（整条会话重渲）
  const draftRef = useRef("")
  const shellListenersRef = useRef(new Set<(ev: ShellStreamEvent) => void>())
  const subscribeShellEvents = useCallback((fn: (ev: ShellStreamEvent) => void) => {
    shellListenersRef.current.add(fn)
    return () => {
      shellListenersRef.current.delete(fn)
    }
  }, [])
  /** 草稿落盘（P3-3）：内存草稿当前归属的房间键。切房点（subscribe / 点选未载入会话 /
   *  clearRoom）同步维护，落盘与恢复都以它为准，不靠 roomId 状态的事后推断。
   *  The initial guess mirrors the room restore: "pi_room" first, then the
   *  restored lazy selection's id (C-D1). */
  const draftOwnerRef = useRef(safeStore.session.get("pi_room") || readStoredLazySelection()?.id || "")
  /** 内存草稿是否已与归属房间"对过账"（恢复过或用户敲过）。未对账的空草稿不许落盘：
   *  刷新刚加载时 owner 只是 session 里的猜测值，拿它删落盘条目会把上次的草稿误删。 */
  const draftHydratedRef = useRef(false)
  /** 最近一次与 localStorage 对齐的草稿值（跨标签页同步基线）：用于区分"本页有未落盘编辑"
   *  与"只是本地缓存旧值"，避免陈旧标签页把另一页刚改好的草稿冲回旧版本。 */
  const draftBaseRef = useRef("")
  /** draftBaseRef 当前归属的房间键：归属切换后（订阅/点选未载入/清房）重新对账。 */
  const draftBaseOwnerRef = useRef("")
  /** 与内存草稿同步存进归属房间的落盘槽（空白 = 删条目）。切房/清房前调用，防抖窗口不丢尾巴。
   *  current === base 时不再写：另一标签页刚更新过的草稿不会被本页的旧值覆盖。 */
  const persistDraftNow = () => {
    const key = draftOwnerRef.current
    if (!key || !draftHydratedRef.current) return
    const text = draftRef.current
    if (!shouldPersistDraft(text, draftBaseRef.current)) return
    saveRoomDraft(key, text.trim() ? text : "")
    draftBaseRef.current = text
  }
  /** 对外暴露的 setDraft：任何经组件写进输入框的内容都算"已对账"，可落盘。 */
  const setDraftTracked = useCallback((value: string) => {
    draftHydratedRef.current = true
    setDraft(value)
  }, [])
  const onlineRef = useRef(false)
  const pinnedCommandRoomRef = useRef<string | null>(null)
  const commandSendRef = useRef<(command: string, args?: Record<string, unknown>, targetRoomId?: string) => Promise<unknown>>(async () => {
    throw new Error("还没连上")
  })
  /** 同步 in-flight 锁：同一个 tick 的第二次 Enter 在 setState 之前就会被拒绝。 */
  const sendLock = useRef(createSendLock())
  const sendAckTimer = useRef<number | null>(null)
  const clearSendAckTimer = useCallback(() => {
    if (sendAckTimer.current !== null) {
      window.clearTimeout(sendAckTimer.current)
      sendAckTimer.current = null
    }
  }, [])
  /** 换房/换设备/退出时把发送态整体归零；晚到的 ack 因 token 不匹配不会碰新状态。 */
  const resetSendState = useCallback(() => {
    clearSendAckTimer()
    sendLock.current.reset()
    setSendingSend(false)
    setLastFailure(null)
    setFailurePulse(false)
  }, [clearSendAckTimer])
  useEffect(() => () => clearSendAckTimer(), [clearSendAckTimer])
  // S6 只存在一帧：下一帧立即回落到当前输入对应的稳定态（失败正文留在气泡）。
  useEffect(() => {
    if (!failurePulse) return
    const frame = window.requestAnimationFrame(() => setFailurePulse(false))
    return () => window.cancelAnimationFrame(frame)
  }, [failurePulse])

  const roomsRef = useRef<RoomInfo[]>([])
  const devicesRef = useRef<Device[]>([])
  const selectedDeviceRef = useRef<string | null>(null)
  const queriesRef = useRef(new Map<string, RelayQueryWaiter>())
  const connectRef = useRef<() => void>(() => {})

  const {
    settleQuery,
    rejectQueries,
    sendQuery,
    reconnect,
    probe,
    reconnectNow,
    login,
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
    backoffRef,
    lastRxRef,
    probeTimerRef,
    roomRef,
    roomsRef,
    devicesRef,
    expectedSessionFile,
    expectedRoomId,
    queriesRef,
    identityCoreRef,
    keyAuthBlockedFpRef,
    pairLookupStashRef,
    channel,
    connectRef,
    ensureIdentityReady,
    syncIdentityState,
    setAuthed,
    setToken,
    setEverConnected,
    setAuthError,
    setNotice,
  })

  const {
    dialogSyncRef,
    gateSyncRef,
    askSyncRef,
    switchSyncView,
    adoptedSwitches,
    noteSwitchReport,
  } = useRelaySwitchSync(roomId, roomRef)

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

  const completeRoomSwitch = useCallback(
    (switched: RoomInfo) => {
      knownRoomIds.current.add(switched.id)
      capGrowingSet(knownRoomIds.current, KNOWN_ROOM_IDS_MAX)
      expectedRoomId.current = null
      pendingSwitchRef.current = false
      subscribeRef.current(switched.id)
      // 请求校验成功后预期文件
      if (expectedSessionFile.current) {
        void checkSwitchedRoom(switched.id, expectedSessionFile.current)
      }
      setNotice({ text: `已切换到「${roomTitle(switched)}」`, tone: "warn", context: `room:${switched.id}` })
    },
    [checkSwitchedRoom, setNotice],
  )
  const deviceModeRef = useRef(false)
  const legacyRef = useRef(false)
  const pendingWatchRef = useRef<Record<string, PendingStart & { seen: Set<string> }>>({})
  const armingRef = useRef<Record<string, PendingStart & { seen: Set<string> }>>({})
  const resolvedArmingAt = useRef(new Set<number>())
  /** 断线期间发现的序号缺口：等 socket 恢复后补一次订阅 */
  const pendingResyncRef = useRef<{ since: boolean; room: string } | null>(null)
  /** 当前这条 socket 上真正发过 subscribe 的房间。relay 的订阅跟着 socket 走：重连后要重新订阅，
   *  重连那一刻房间还没上线（relay 刚重启、设备晚于页面重连）时 auth_result 里接不上，等 room_list 里它上线再补 */
  const socketRoomRef = useRef<string | null>(null)
  /** get_state 拉取节流：每次 subscribed/resync 都拉会把命令通道塞满 */
  const lastStatePullRef = useRef<{ room: string; at: number }>({ room: "", at: 0 })
  const loadSessionsRef = useRef<(deviceId: string) => void>(() => {})
  /** 重连后补拉会话索引的节流：同一台设备 10s 内只拉一次 */
  const lastSessionsAtRef = useRef(0)
  const clearPendingRef = useRef<(deviceId: string, keepResolved?: boolean) => void>(() => {})
  const lazySessionRef = useRef<LazySelection | null>(safeStore.session.get("pi_room") ? null : readStoredLazySelection())
  const thinkingLevelRef = useRef("")
  const lazyPendingModelRef = useRef<LazyPendingModel | null>(null)
  const lazyCatalogRef = useRef<{ deviceId: string; items: LazyCatalogItem[] } | null>(null)
  const runDeviceCommandRef = useRef<(deviceId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>>(
    () => Promise.reject(new RelayError("offline", "连接已断开，稍后再试")),
  )
  const lazySendRef = useRef<LazySend | null>(null)
  const lazyTokenSeq = useRef(0)
  /** beginHarness 已经受理的那次启动；取消/失败时只清自己这次，别误伤别的设备命令 */
  const lazyAcceptedRef = useRef(0)
  /** 同一次发送只允许 flush 一次（room_list/subscribed/snapshot 会重复通知） */
  const lazySubmitRef = useRef(0)
  const lazySendTimerRef = useRef<number | null>(null)
  const lazyReadyTimerRef = useRef<number | null>(null)
  /** 用户切走时，旧会话可能还是被本机启动了：等它上线也绝不自动打开。键：deviceId:sessionId */
  const suppressStartedRoomsRef = useRef(new Set<string>())
  /** 会话清单补拉的延迟定时器（删除/改名后 800ms 补一轮）：卸载时要能全部清掉 */
  const sessionRefreshTimersRef = useRef<Set<number>>(new Set())
  /** 记一个"启动已被用户放弃"的键；只增表按插入顺序封顶（绝大多数键会在房间上线时被消费掉）。 */
  const suppressStartedRoom = useCallback((key: string) => {
    suppressStartedRoomsRef.current.delete(key)
    suppressStartedRoomsRef.current.add(key)
    capGrowingSet(suppressStartedRoomsRef.current, SUPPRESSED_STARTED_ROOMS_MAX)
  }, [])
  const failLazySendRef = useRef<(error: string, restore?: boolean) => void>(() => {})
  const cancelLazySendRef = useRef<(restore?: boolean) => void>(() => {})
  const queueLazySendRef = useRef<(selection: LazySelection, text: string, options?: { fromDraft?: boolean; retryKey?: string }) => boolean>(() => false)
  const lazyRoomReadyRef = useRef<(roomId: string, deviceId: string) => void>(() => {})
  const openLazyRoomRef = useRef<(roomId: string) => boolean>(() => false)
  const sessionTickets = useRef(createDeviceRequestTickets())
  /** get_sessions 在飞计数：sessionsLoading 是全局单值，只有全部落地才收起 */
  const sessionsInFlight = useRef(0)
  // ref 同步放进 effect：渲染期写 ref 在 React 并发渲染下是不纯的
  useEffect(() => {
    tokenRef.current = token
    // 未载入选择只是 UI 哨兵：内部 roomRef 必须保持空，否则会被当成真实房间去订阅/发命令
    roomRef.current = lazySessionRef.current ? "" : roomId
    roomsRef.current = rooms
    devicesRef.current = devices
    selectedDeviceRef.current = selectedDeviceId
    deviceModeRef.current = deviceMode
    busyRef.current = busy
    draftRef.current = draft
    onlineRef.current = online
    transcriptRef.current = transcript
    thinkingLevelRef.current = thinkingLevel
  }, [token, roomId, rooms, devices, selectedDeviceId, deviceMode, busy, draft, online, lazySession, transcript, thinkingLevel])

  const {
    outboxState,
    setOutboxState,
    outboxRef,
    outboxOwnerRef,
    browserOnline,
    commitOutbox,
    bubbleCid,
    dropFailedBubble,
    sendOffline,
  } = useRelayOutbox({
    recoverAction: { type: "recover", error: "上次发送途中页面关闭，结果未知；请看会话再决定是否重试" },
    authedRef,
    onlineRef,
    deviceModeRef,
    devicesRef,
    roomsRef,
    selectedDeviceRef,
    transcriptRef,
    dispatch,
  })
  const noteDirectAwaiting = (roomId: string, cid: string) => {
    if (!cid || directAwaitingRef.current.has(cid)) return
    if (roomId && outboxOf(outboxRef.current, roomId).some((entry) => entry.cid === cid)) return
    directAwaitingRef.current.set(cid, Date.now())
  }
  useEffect(() => {
    // 别的标签页改了 drafts：跟着刷新同房草稿（outbox 与 online/offline 已在 useRelayOutbox 中监听）
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === DRAFTS_STORAGE_KEY) {
        const key = draftOwnerRef.current
        if (!key || !draftHydratedRef.current) return
        const remote = roomDraftFromRaw(event.newValue, key)
        const merged = reconcileRemoteDraft(draftRef.current, draftBaseRef.current, remote)
        draftBaseRef.current = merged.base
        if (merged.adopt) setDraft(merged.draft)
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  /**
   * 补拉账接缝（B-6）：后续动作的 trim 若从头部吃掉了已补拉的页（转录账本 trimmed 增长），
   * 补拉游标已经越过被吃段、指着转录里不存在的位置——作废游标并把入口拨回 more：
   * 下次点击从当前头部重新指纹对齐，被吃段正贴着当前头部、会被优先补回来，不留静默空洞。
   * 在飞补拉靠代次作废（其切片基于旧头部，落地会拼错位）。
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

  // 草稿落盘基线（跨标签页同步）：归属房间一切换，base 对齐到该房当前落盘值。
  // 用户输入/回填文本与 base 不同 → 视为本页未落盘编辑；相同 → 只是恢复，不重复写。
  useEffect(() => {
    const owner = draftOwnerRef.current
    if (owner === draftBaseOwnerRef.current) return
    draftBaseOwnerRef.current = owner
    draftBaseRef.current = owner ? readRoomDraft(owner) : ""
  }, [draft, roomId, selectionNonce])

  // 草稿落盘（P3-3）：输入停 300ms 存一次；draft 被清空（发送成功/切房已另存）时
  // 同一路径删掉落盘条目。归属键读 draftOwnerRef——切房点已同步维护，不受 roomId 渲染时序影响。
  // draft === base 时不写：另一标签页刚更新过的草稿不会被本页的旧值覆盖。
  useEffect(() => {
    if (!draftHydratedRef.current) return
    const key = draftOwnerRef.current
    if (!key) return
    if (!shouldPersistDraft(draft, draftBaseRef.current)) return
    const timer = window.setTimeout(() => {
      saveRoomDraft(key, draft.trim() ? draft : "")
      draftBaseRef.current = draft
    }, 300)
    return () => window.clearTimeout(timer)
  }, [draft])

  // 关页/刷新/标签被杀前冲刷防抖窗口内的最后一口草稿。
  useEffect(() => {
    const flush = () => persistDraftNow()
    window.addEventListener("beforeunload", flush)
    return () => window.removeEventListener("beforeunload", flush)
  }, [])

  /**
   * 历史重建：transcript 快照先到、元数据后到（或反过来）都不丢。
   * 只有拿到 `tool_end_meta` 才生成历史终端条目；帧未到前不伪造状态。
   * 本 effect 必须排在 transcriptRef 同步之后；pending 标记保证只重建一次/批，
   * 条目滚出后不会因为重渲染复活。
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
    // 只增集合封顶（UI 低危：缓慢泄漏）。上限与 terminalEndMetaRef 同额：被 TTL / FIFO 丢掉的
    // 元数据不会再产出历史条目，所以丢最旧的 id 不会让旧条目复活。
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
    modelSourceRef, recordDeviceModels, seedSessionModel, resetModelState,
    rememberModel, applyThinkingEvent, applyModelSelectEvent, applySnapshotModel, applyCommandModelResult,
  } = useRelayModelSync({
    authed, authedRef, devices, devicesRef, roomsRef, roomId, roomRef, selectedDeviceRef,
    lazySession, lazySessionRef, lazyPendingModelRef, lazyCatalogRef, archivesRef, archiveTick,
    sessionsByDevice, sessionsByDeviceRef, thinkingLevelRef, setModel, setModelMeta, setThinkingLevel, runDeviceCommandRef,
  })

  const handleEvent = useCallback(
    (event: { type?: string; [key: string]: unknown }) => {
      // 任一端按了停止：新扩展先发 turn_stopped，这一轮的收尾事件再带 stopped:true（旧扩展两样都没有）。
      // 与本端按停止同一处理：余波里的「请求被中断」不算出错，落定也不报完成
      if (event.type === "turn_stopped" || event.stopped === true) {
        stopRequestedRef.current = true
        turnErrorRef.current = false
      }
      switch (event.type) {
        case "message_start": {
          const started = (event.message || {}) as AgentMessage
          // 只有 assistant 的 message_start 会开 live 气泡（transcript 对非 assistant 直接忽略）；
          // 去重也只针对它，避免拿 user/custom 帧的 timestamp 误挡同一毫秒的助手起始帧。
          if (started.role === "assistant" && messageStartSeen(started)) break
          dispatch({ type: "message-start", message: started })
          rememberModel(started)
          if (started.role === "assistant") {
            // agent_start 通常会先到；这里兜住只收到 message_start 的旧路径
            if (!turnActiveRef.current) startTurn()
            setBusy(true)
          }
          break
        }
        case "message_update": {
          const assistantMessageEvent = (event.assistantMessageEvent || {}) as AssistantEvent
          dispatch({ type: "message-update", event: assistantMessageEvent })
          if (assistantMessageEvent.type === "thinking_start" || assistantMessageEvent.type === "thinking_delta") {
            setActivity("正在思考")
          } else if (
            assistantMessageEvent.type === "thinking_end" ||
            assistantMessageEvent.type === "text_start" ||
            assistantMessageEvent.type === "text_delta" ||
            assistantMessageEvent.type === "toolcall_start" ||
            assistantMessageEvent.type === "toolcall_delta"
          ) {
            setActivity((prev) => (prev === "正在思考" || !prev ? "正在输出" : prev))
          }
          // 用户停止 / reason=aborted 不是出错；error 字段实际可能是整条助手消息，取它的 errorMessage
          if (assistantMessageEvent.type === "error" && !stopRequestedRef.current && assistantMessageEvent.reason !== "aborted") {
            turnErrorRef.current = true
            const failure: unknown = assistantMessageEvent.error
            const detail =
              typeof failure === "string" ? failure : isRecord(failure) && typeof failure.errorMessage === "string" ? failure.errorMessage : ""
            setNotice({ text: detail || "模型流出错", tone: "bad" })
          }
          break
        }
        case "message_end": {
          const ended = (event.message || {}) as AgentMessage
          dispatch({ type: "message-end", message: ended })
          rememberModel(ended)
          const terminal = ended.role === "assistant" && !!ended.stopReason && ended.stopReason !== "toolUse" && ended.stopReason !== "pending" && ended.stopReason !== "deferred"
          if (terminal) {
            if (ended.stopReason === "aborted") {
              // 用户主动中断不算“完成”，不发完成角标，也不让随后 agent_settled 补发
              turnActiveRef.current = false
              turnEmittedRef.current = true
              turnErrorRef.current = false
            } else {
              finishTurn(ended.stopReason === "error" || !!ended.errorMessage)
            }
            setBusy(false)
            setActivity("")
            setActiveToolCalls([])
          }
          break
        }
        case "tool_execution_start": {
          applyTerminalEventNow(event as TerminalEvent)
          const callId = String(event.toolCallId || "")
          const callName = String(event.toolName || "")
          const argsRec = isRecord(event.args) ? event.args : null
          setActivity((prev) => (prev === "正在思考" ? "正在输出" : prev))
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
          // Working 完成态到下一回合开始为止；仍有未结束子智能体时跨回合保留。
          if (event.type === "agent_start") {
            setAgentState((current) => (current.some(agentIsActive) ? current : []))
            stopRequestedRef.current = false
          }
          startTurn()
          setBusy(true)
          setActivity((prev) => prev || "正在输出")
          break
        case "agent_end":
          if (event.willRetry) {
            setBusy(true)
            setActivity("准备重试")
          }
          break
        case "agent_settled":
          finishTurn()
          setBusy(false)
          setActivity("")
          // 只清带 progress 的过场提示；错误提示和切换结果提示要留给用户看
          setNotice((prev) => (hasNoticeCode(prev, "progress") ? null : prev))
          dispatch({ type: "settle" })
          // 回合 settled 仍 running 的终端：兜底推定结束（已取消），迟到 end 会覆盖。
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
            if (roomRef.current) commitOutbox({ type: "delivered", roomId: roomRef.current, cid: event.cid })
          }
          break
        case "remote_message_failed": {
          if (isCid(event.cid)) directAwaitingRef.current.delete(event.cid)
          const failMsg = typeof event.error === "string" && event.error ? localizeServerMessage(event.error) : "发送失败"
          dispatch({ type: "remote-failed", text: String(event.text || ""), error: failMsg, cid: isCid(event.cid) ? event.cid : undefined })
          // B-3: an outbox entry waiting on this cid gets its terminal
          // failure from the device too (no-op when the cid is not queued).
          if (isCid(event.cid) && roomRef.current) {
            commitOutbox({ type: "delivery-failed", roomId: roomRef.current, cid: event.cid, error: failMsg })
          }
          setNotice({ text: typeof event.error === "string" && event.error ? failMsg : "远程消息没有送进会话", tone: "bad" })
          break
        }
        case "queue_update":
          setQueue({
            steering: Array.isArray(event.steering) ? (event.steering as AgentMessage[]) : [],
            followUp: Array.isArray(event.followUp) ? (event.followUp as AgentMessage[]) : [],
          })
          break
        case "remote_queue_state": {
          // 整帧替换：坏帧保留上一份；items: [] 是合法的“没有待发/已清空”。
          const next = parseRemoteQueueState(event)
          if (next) {
            // 别的端取消/会话切换导致 pending 消失：把本端还没注入的乐观气泡一并撤掉。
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
            // 只有命中本页乐观气泡的 cid 才需要进 reducer（见 localEchoCidsRef 注释）
            if (hasLocalQueueCid(next.items)) dispatch({ type: "queue-sync", items: next.items })
          }
          break
        }
        case "task_list_state":
          // 只认契约里的 tasks 数组；非法帧保留上一帧，空数组才是清空。
          setTaskList((current) => taskListAfterEvent(current, event))
          break
        case "agent_state":
          // 与 task_list_state 同构：整帧替换，坏帧保留上一帧，空数组清空。
          setAgentState((current) => agentStateAfterEvent(current, event))
          break
        case "auto_retry_start":
          // 新的重试尝试：上一轮的错误先不算数，最终仍以终版消息/agent_settled 为准
          startTurn()
          setBusy(true)
          setActivity(`${Math.max(1, Math.round(Number(event.delayMs || 0) / 1000))}s 后重试（${event.attempt}/${event.maxAttempts}）`)
          // 带具体错误信息时不标 progress：那是要留给用户看的错误，不能被 settle 当过场提示清掉
          setNotice(autoRetryStartNotice(event))
          break
        case "auto_retry_end":
          if (!event.success) turnErrorRef.current = true
          setNotice(autoRetryEndNotice(event))
          setActivity("正在输出")
          break
        case "summarization_retry_scheduled":
          setNotice({
            text: `摘要将在 ${Math.max(1, Math.round(Number(event.delayMs || 0) / 1000))}s 后重试`,
            tone: "warn",
            codes: ["summarization"],
          })
          break
        case "summarization_retry_attempt_start":
          setNotice({ text: "正在重试摘要", tone: "warn", codes: ["progress", "summarization"] })
          break
        case "summarization_retry_finished":
          // 只清自己这轮摘要提示，别把期间到达的其他错误/结果提示一起吞掉
          setNotice((prev) => clearNoticeCode(prev, "summarization"))
          break
        case "compaction_start":
          setActivity("正在压缩上下文")
          setNotice({ text: "正在压缩上下文", tone: "warn", codes: ["progress", "compaction"] })
          // C-5：新一轮压缩开始即作废上一轮的事件路量化记录，防日后消费者拿旧值冒充本次。
          setLastCompaction(null)
          break
        case "compaction_end":
          if (event.aborted) setNotice({ text: "上下文压缩已中止", tone: "warn" })
          else if (event.errorMessage) setNotice(compactionErrorNotice(event.errorMessage))
          else {
            setNotice((prev) => clearNoticeCode(prev, "compaction"))
            // 量化保留（R3-3 第 2 项）：事件 result 里的实值才记；没有就保持 null
            //（start 已清零），不拿上一轮的值冒充本次（C-5）。
            const numbers = compactionNumbersOf(event)
            if (numbers) setLastCompaction({ ...numbers, at: Date.now() })
          }
          setActivity((prev) => (prev === "正在压缩上下文" ? "" : prev))
          break
        case "session_info_changed": {
          const name = typeof event.name === "string" && event.name ? event.name : null
          setRooms((list) => list.map((room) => (room.id === roomRef.current ? { ...room, label: name, name } : room)))
          break
        }
        case "thinking_level_select":
        case "thinking_level_changed":
          applyThinkingEvent(event.level)
          break
        case "model_select":
          // pi 唯一没有 wire 事件的模型状态变化（v2.8 补的钩子转发）：终端里切模型即时生效
          applyModelSelectEvent(event.model)
          break
        case "session_tree":
          setNotice({ text: "本机切换了会话分支，历史已更新", tone: "warn" })
          break
        case "session_compact_failed":
          // 同一次失败还有一帧带同样 errorMessage 的 compaction_end，提示由它出；这里再报会叠成「×2」，中止时还会多报一张「失败」
          break
        case "ui_prompt_start":
        case "ui_prompt_end":
          // 镜像 UI 唯一可观测的跨扩展面：只把“本机有弹窗”做成常驻等待条，不伪造内容、不提供应答
          setUiPrompt((current) => uiPromptAfterEvent(current, event, Date.now()))
          break
        case "dialog_open":
        case "dialog_close": {
          // O1 观察：tap 捕获的弹窗内容（多槽）。与上面的信号条并行维护——tap 失效时
          // dialogs 自然为空、信号条照常工作（回退即今天的行为）。
          // O2：被拒绝的关闭另落一份回执（理由原文），回执不进 dialogs —— waiting 必须随关闭清掉。
          // B-8：归约与 dialogsRef 镜像在这里同步推进，不靠渲染后的 effect 同步——
          // 同批帧内 open 紧跟 denied close 时 effect 还没跑，拿旧 ref 拼回执会丢 title/kind。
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
          // 设备侧开关真值随快照到达：先按 switchSync 口径对齐基线/本地偏好，
          // 再落快照状态（本 case 只处理当前房间的事件，房间口径无歧义）。
          noteSwitchReport(roomRef.current, event)
          setExtStatus((current) => extStatusAfterEvent(current, event))
          break
        case "ext_notify": {
          const message = typeof event.message === "string" ? event.message : ""
          if (message) pushNotice({ level: normalizeExtNotifyLevel(event.level), title: message })
          break
        }
        case "extension_error":
          setNotice({ text: typeof event.error === "string" && event.error ? localizeServerMessage(event.error) : "扩展出错", tone: "bad" })
          break
        case "bash_execution_update":
          dispatch({ type: "bash-delta", delta: String(event.delta || "") })
          break
        case "tool_end_meta":
          // relay 结束元数据：订阅/补发是全量 entries，live end 后单条。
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
      commitOutbox,
    ],
  )

  const handleEventRef = useRef(handleEvent)
  useEffect(() => {
    handleEventRef.current = handleEvent
  }, [handleEvent])

  /** 同房间重订阅补齐：since = 只要 seq 之后的增量（不清空界面），否则全量重建 */
  const sendResync = useCallback((since: boolean, room: string = roomRef.current) => {
    const id = room
    // 换房后旧房间的补齐请求作废：否则会替新房间多发一份 subscribe（UI 低危：重同步定时器不带房间标记）
    if (!id || roomRef.current !== id) return
    resyncAtRef.current = Date.now()
    const ws = wsRef.current
    // socket 还没开（正在重连）：记下这次补齐请求，等 onopen 后补发。
    // 不能在这里排定时器：断线期间会一轮轮空转，重连后又会和 since 自愈重复
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      pendingResyncRef.current = { since, room: id }
      return
    }
    pendingResyncRef.current = null
    const sync = syncRef.current
    const frame = since && sync.rev && sync.room === id ? { type: "subscribe", room: id, since: { rev: sync.rev, seq: sync.seq } } : { type: "subscribe", room: id }
    ws.send(JSON.stringify(frame))
    socketRoomRef.current = id
  }, [])
  const resync = useCallback((since: boolean) => {
    const room = roomRef.current
    if (!room) return
    const wait = resyncAtRef.current + RESYNC_GAP_MS - Date.now()
    if (wait <= 0) {
      sendResync(since, room)
      return
    }
    // 上一次补齐还在飞：它的回复会覆盖这段缺口；窗口结束再核对一次，防止空闲时漏掉最后一条
    if (resyncTimerRef.current) return
    resyncTimerRef.current = window.setTimeout(() => {
      resyncTimerRef.current = null
      // 等窗口期间换了房：这次补齐属于旧房，直接丢掉（sendResync 里还有同一道守卫）
      if (roomRef.current !== room) return
      sendResync(since, room)
    }, wait)
  }, [sendResync])

  function takePendingRooms(list: RoomInfo[]): { deviceId: string; room: RoomInfo }[] {
    const watches: { deviceId: string; watch: PendingStart & { seen: Set<string> } }[] = []
    for (const [deviceId, watch] of Object.entries(armingRef.current)) watches.push({ deviceId, watch })
    for (const [deviceId, watch] of Object.entries(pendingWatchRef.current)) {
      if (armingRef.current[deviceId]?.at === watch.at) continue
      watches.push({ deviceId, watch })
    }
    const found: { deviceId: string; room: RoomInfo }[] = []
    for (const item of watches) {
      const room = findStartedRoom(item.watch, item.deviceId, list, devicePlatformOf(devicesRef.current, item.deviceId))
      if (!room) continue
      resolvedArmingAt.current.add(item.watch.at)
      found.push({ deviceId: item.deviceId, room })
    }
    return found
  }

  /* ---- 主题偏好跨设备同步（R4-1）：P7 B4 起客户端不再参与 ----
   * 同步的是旧界面 style/prefs.ts 的外观五字段（theme / chrome / font / size / mono），新界面一个都不用
   * （主题在 pi_remote_pi_prefs，plan §6.5），style/prefs.ts 已删，所以不再上行 prefs_set、不再应用 auth 快照与 prefs_changed。
   * relay 侧（relay/prefs.js、cap、帧校验）不动；握手照旧声明 prefs.sync（VIEWER_CAPS 不改，协议不变），收到的帧直接忽略。 */
  const connect = useCallback(() => {
    // Key auth was rejected for the identity's current key: do not dial at
    // all (no retry loop, no silent downgrade to token auth). The failure is
    // already surfaced in authError / viewerIdentity.lastError; the user
    // resolves it from settings (retry, re-register, or forget identity).
    const blockedCore = identityCoreRef.current
    if (blockedCore && keyAuthBlockedFpRef.current && blockedCore.snapshot().keyFp === keyAuthBlockedFpRef.current) {
      setTrying(false)
      setRetryAt(null)
      setStatus("未连接")
      return
    }
    if (reconnectRef.current) {
      window.clearTimeout(reconnectRef.current)
      reconnectRef.current = null
    }
    // 代际守卫：StrictMode 双挂载、手动重连都会让旧 socket 晚一步 onclose。
    // 不守卫的话旧 socket 的 onclose 会再排一个 reconnect，出现两条 socket 同时订阅
    // 同一房间 → 每个 room_event 被 dispatch 两次 → 流式文本翻倍。
    const gen = ++genRef.current
    if (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) {
      try { wsRef.current.close(); } catch {}
    }
    setStatus("连接中")
    setRetryAt(null)
    setTrying(true)
    // 新连接不继承上一条连接的任务清单；认证/重订阅后由 task_list_state 事件重建。
    setTaskList([])
    setUiPrompt(null)
    setDialogs([])
    setDialogReceipts([])
    setExtStatus(null)
    const targetUrl = wsUrl()
    if (!targetUrl) {
      setStatus("未连接")
      setTrying(false)
      return
    }
    const ws = new WebSocket(targetUrl)
    wsRef.current = ws
    channel.attach(ws)
    const guard = window.setTimeout(() => {
      if (wsRef.current === ws && !authedRef.current) ws.close()
    }, CONNECT_TIMEOUT_MS)
    ws.addEventListener("close", () => window.clearTimeout(guard))
    ws.onopen = () => {
      // 退避只在**鉴权成功**后归零（auth_result.ok）：socket 能打开不等于链路可用，
      // 打开后立刻被关/鉴权失败若也清零，会退化成约 1 秒一轮的无界重试（UI·relay 中-1）。
      lastRxRef.current = Date.now()
      setStatus("鉴权中")
      // Viewer identity (crypto Phase 2): a registered identity authenticates
      // by challenge-response instead of the shared token. The choice is made
      // once per attempt, here; a key attempt that fails never re-enters this
      // socket as a token attempt (see the auth_result failure branch).
      void (async () => {
        const core = await ensureIdentityReady()
        if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return
        const attempt = core?.beginKeyAuth() ?? null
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
        authModeRef.current = "token"
        // v4 握手：旧 relay 会忽略 proto/caps/client，照常按 token 鉴权
        try {
          ws.send(JSON.stringify(authFrame(tokenRef.current, clientMeta)))
        } catch {
          /* the close path handles a dead socket */
        }
      })()
      // 断线期间攒下的补齐请求不在这里发：认证还没结果，而且 auth_result 里会按 since 重订阅，
      // 这里再发一次就是同一房间订阅两遍（两份快照）。留到 auth_result 里按需补。
    }
    function leaveRoster() {
      deviceModeRef.current = false
      setDeviceMode(false)
      devicesRef.current = []
      setDevices([])
      selectedDeviceRef.current = null
      setSelectedDeviceId(null)
    }
    /** 有 devices 数组才进入设备名册；缺这个字段（旧 relay）就回到房间列表，避免侧栏被空设备面板盖住。 */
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
      if (!selected || !nextDevices.some((device) => device.id === selected)) {
        const prefer = preferredDeviceId(list, roomRef.current, nextDevices)
        selected = prefer || pickDefaultDevice(nextDevices, list)
        selectedDeviceRef.current = selected
        setSelectedDeviceId(selected)
      }
      if (selected) {
        const prevDev = prevDevices.find((device) => device.id === selected)
        const nextDev = nextDevices.find((device) => device.id === selected)
        if (prevDev && nextDev && !prevDev.online && nextDev.online) loadSessionsRef.current(selected)
        if (prevDev?.online && nextDev && !nextDev.online) {
          clearPendingRef.current(selected)
          // 设备掉线：排队消息不可能再送达，退回草稿并报真实原因
          if (lazySendRef.current?.deviceId === selected) failLazySendRef.current(COPY.deviceOffline, true)
        }
      }
      devicesRef.current = nextDevices
      setDevices(nextDevices)
      // attach 断线时当前房间会被 clearRoom；设备与房间都回来后再自动接上上次看的会话。
      // 不只在 offline→online 那一帧做：attach 重连时设备可能先上线、房间晚一拍才注册。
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
      // 选中的设备掉线不再清房间：新界面要"设备离线仍能看历史、输入照写、发送进 outbox"（design C04、plan device-offline）。
      // 只在打开的房间不属于选中设备时清（换了设备）。设备回来时同一房间由 room_list 的 current.online 分支接上。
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
      for (const fin of finals) {
        directAwaitingRef.current.delete(fin.cid)
        if (fin.disposition === "delivered") {
          dispatch({ type: "delivered", cid: fin.cid })
          if (room) commitOutbox({ type: "delivered", roomId: room, cid: fin.cid })
        } else {
          dispatch({ type: "send-failed", cid: fin.cid, error: FINAL_FRAME_FAILED_COPY, drop: false })
          if (room) commitOutbox({ type: "delivery-failed", roomId: room, cid: fin.cid, error: FINAL_FRAME_FAILED_COPY })
        }
      }
    }

    /**
     * Apply one snapshot frame whose messages are already plaintext (the
     * plaintext path passes msg.messages verbatim; the enc path passes
     * the decrypted list). Extracted from onmessage so the async decrypt
     * chain can run the identical bookkeeping after decryption.
     */
    const processSnapshotFrame = (msg: Record<string, unknown>, messages: AgentMessage[]) => {
      const step = snapshotStep(syncRef.current, msg)
      if (step.action === "resync-since" || step.action === "resync-full") {
        resync(step.action === "resync-since")
        return
      }
      // 陈旧全量（同世代 seq 更小）整帧忽略：连 pending 标记也不能让它置真，
      // 否则忽略后没有后续帧来清，界面会一直显示"正在从本机拉取会话…"（UI·relay 中-2）。
      if (step.action === "ignore") return
      if (msg.snapshotPending === true) setSnapshotPending(true)
      if (msg.snapshotPending !== true) setSnapshotPending(false)
      syncRef.current = step.next
      if (step.action === "full") {
        // 全量快照也会在会话换代时广播：只清旧的截断/连接提示，"已切换分支"之类留给用户看
        setNotice((prev) => clearConnectivity(clearNoticeCode(prev, "truncated")))
        dispatch({ type: "snapshot", messages })
        // 快照里可能已有工具块：等 transcript 落地后与已到的结束元数据合并。
        terminalHistoryPendingRef.current = true
        // 服务器安全阀触发（单房 10000 条 / 磁盘 8MB 扫描上限）：镜像不完整，必须明说，
        // 否则用户会把截断后的会话当成完整历史（见 data-interface.md §4.11）
        if (msg.truncated === true) {
          setNotice({
            text: "这个会话很长，只加载了最近一部分历史（更早的消息服务端未交付）。",
            tone: "warn",
            codes: ["truncated"],
          })
        }
        // Storage cap: the snapshot header states it directly, distinct
        // from the generic truncated notice above (the cap stops future
        // saving; it does not truncate what was already saved).
        if (msg.fileCapped === true) {
          noteFileCapped(typeof msg.room === "string" && msg.room ? msg.room : roomRef.current)
        }
        // 历史补拉（R2-5）：全量快照整段换代，游标与入口状态一并重置（代次+1 让在飞补拉作废）；
        // 截断过才有“加载更早”入口，未截断即完整历史、入口不出现。
        historyGenRef.current += 1
        historyCursorRef.current = null
        // 整段换代：窗口缓存里的条目可能已不属于当前分支，一并作废（UI·relay 中-5）。
        historyCacheRef.current = null
        applyHistory({ room: roomRef.current || "", status: msg.truncated === true ? "more" : "done", error: "", truncated: msg.truncated === true, lastAdded: 0 })
      } else {
        dispatch({ type: "append", messages })
        // 增量快照也可能带来断线期间的工具块：同样等 transcript 落地后与已到的元数据合并。
        terminalHistoryPendingRef.current = true
      }
      // E1/E2: terminal delivery outcomes ride the snapshot itself;
      // settle pending sends from them now that the transcript landed.
      applyFinalFrames(msg)
      setBusy(!!msg.busy)
      // relay 说这一轮是用户停止的；旧 relay 不带时，看快照里最后一条助手消息是不是 aborted
      // （只在还欠一次完成信号时看，免得旧标记压住之后没见到 agent_start 的下一轮）
      const owesSignal = !turnEmittedRef.current && (turnActiveRef.current || busyRef.current)
      if (msg.turnStopped === true || (!msg.busy && owesSignal && lastAssistantMessageStopped(messages))) {
        stopRequestedRef.current = true
        turnErrorRef.current = false
      }
      if (!msg.busy) {
        // 断线期间这一轮已跑完：用快照里的终版消息判错误，补发一次完成信号（被停止的不发）
        finishTurn(lastAssistantMessageFailed(messages))
        setActivity("")
      } else if (!turnActiveRef.current) {
        // 快照就是“正在跑”的权威状态：中途挂载/重连时也开启这一轮的完成信号
        startTurn()
      }
      // 快照落地后再发排队消息：此时乐观气泡不会再被 snapshot(reset) 擦掉。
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
      // 代际守卫必须放在解析/分发之前：旧 socket 迟到的帧（尤其 room_event）一旦进入
      // 下面的 reducer，就会在当前连接上重放一遍（流式翻倍、串房）。onclose 已有同款守卫。
      if (!acceptSocketFrame(gen, genRef.current, ev.data)) return
      if (wsRef.current === ws) lastRxRef.current = Date.now()
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      const type = msg.type
      if (type === "auth_result") {
        if (msg.ok) {
          // 新 socket：relay 这边还没有任何订阅
          socketRoomRef.current = null
          authedRef.current = true
          setAuthed(true)
          setEverConnected(true)
          setAuthError("")
          setStatus("已连接")
          setRetryCount(0)
          // 链路真正可用才把退避归零（socket onopen 不算，见 UI·relay 中-1）
          backoffRef.current = 1000
          setTrying(false)
          // 断线期间被拒的命令提示（「连接不可用」等）已过时：连上就撤回
          retractNoticeStack(NOTICE_LINK_DOWN_SCOPE)
          const info = serverInfo(msg)
          serverRef.current = info
          setServer(info)
          const activeCustom = readActiveRelayUrl()
          if (activeCustom) {
            const nextList = saveServerProfile({
              url: activeCustom,
              name: info.serverName || undefined,
              token: authModeRef.current === "token" ? tokenRef.current || undefined : undefined,
            })
            setSavedServers(nextList)
          }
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
                    setNotice({ text: "内容钥指纹对不上：本机持有的 ACK 与账号里其他端不一致，历史可能来自另一把钥。", tone: "warn" })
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
          // P11 prefs-sync 快照：只有新 relay 且声明 prefs.sync 时带 prefs 字段；旧 relay 没有 → 保持本地默认
          const prefsMsg = (msg as Record<string, unknown>).prefs as { subset?: unknown } | null | undefined
          if (prefsMsg && typeof prefsMsg === "object") {
            const nav = mobileNavFromPrefsSubset(prefsMsg.subset)
            setSyncedMobileNav(nav)
          }
          const pendingResync = pendingResyncRef.current
          pendingResyncRef.current = null
          let resubscribed = false
          // 断线期间挂起的命令：relay 进程没变就凭 dedupeKey 重发取回结果
          channel.connected(typeof msg.boot === "string" ? msg.boot : "")
          legacyRef.current = false
          // 本浏览器删掉的会话（P8 R25）：它们的离线房间不进名册（deletedSessions.ts）
          const list = withoutDeletedRooms(parseRooms(msg.rooms), readDeletedSessions(deletedStorage(), Date.now()), roomRef.current || null)
          roomsRef.current = list
          setRooms(list)
          noteRoomsCrypto(list)
          const openCapped = list.find((room) => room.id === roomRef.current)
          if (openCapped?.fileCapped) noteFileCapped(openCapped.id)
          // B-1：名册边沿喂注意力追踪（断线期间别房跑完的回合在这里补落定）
          // R3-1：同一份名册里的 relay 回合摘要紧接着种回（刷新/重连恢复的主路径）
          commitRoomTurnTracker(
            seedRoomTurnEnds(trackRoomListEdges(roomTurnTrackerRef.current, list, roomRef.current), roomTurnSeedsOf(msg.rooms), roomRef.current),
          )
          // 收件箱账本快照（D-§1）：带 inbox 字段就整替本地副本，turn 条目顺路作种子补追踪器空缺；
          // 旧 relay 无字段 → 清空副本（attention 回落 room.waiting 摘要面）。
          if (Array.isArray(msg.inbox)) {
            const entries = parseInboxEntries(msg.inbox)
            inboxRef.current = entries
            setInbox(entries)
            commitRoomTurnTracker(seedRoomTurnEnds(roomTurnTrackerRef.current, inboxTurnSeedsOf(entries), roomRef.current))
          } else {
            inboxRef.current = []
            setInbox([])
          }
          // 定时排期快照（D-§3）：新连接整替排期副本；旧 relay 无字段 → 清空（面板不出定时段）。
          if (!applySchedulesSnapshot(msg.rooms)) {
            schedulesRef.current = {}
            setSchedulesByRoom({})
          }
          applyRoster(list, msg.devices)
          // 观众自己重连时设备可能一直在线，offline→online 的刷新不会触发；
          // 这里补一次（节流），否则手机后台一段时间后看不到 Mac 上新产生的会话
          if (deviceModeRef.current && Date.now() - lastSessionsAtRef.current > 10_000) {
            const sel = selectedDeviceRef.current
            const dev = devicesRef.current.find((item) => item.id === sel)
            if (sel && dev?.online) {
              lastSessionsAtRef.current = Date.now()
              loadSessionsRef.current(sel)
            }
          }
          if (lazySessionRef.current) {
            // 用户只点选了一个还没载入的会话：重连后不要自动订阅别的房间把选择顶掉。
            // 排队中的发送由 room_list/subscribed 按目标 sessionId 自己接。
            // A restored selection gets the same presentation as a fresh
            // click (selectListedSession sets online when the synthetic
            // room is shown): the device being online is what counts.
            const lazyDevice = devicesRef.current.find((item) => item.id === lazySessionRef.current?.deviceId)
            if (lazyDevice?.online) {
              onlineRef.current = true
              setOnline(true)
            }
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
          // 上面已经重订阅（带 since 自愈）就不再补；没重订阅但断线期间记下了缺口，才补一次
          if (pendingResync && !resubscribed && roomRef.current) sendResync(pendingResync.since, pendingResync.room)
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
            setAuthError(typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : "观看端密钥登录被拒绝")
            setStatus("未连接")
            setRetryCount(0)
            setTrying(false)
            setUiPrompt(null)
            setDialogs([])
            setExtStatus(null)
            setTurnEnd(null)
            ws.close()
            return
          }
          authedRef.current = false
          setAuthed(false)
          setEverConnected(false)
          tokenRef.current = ""
          setToken("")
          safeStore.remove("pi_remote_viewer_token")
          setAuthError(typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : "token 不正确")
          setStatus("未连接")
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
        // 本浏览器删掉的会话（P8 R25）：它们的离线房间不进名册（deletedSessions.ts）
        const list = withoutDeletedRooms(parseRooms(msg.rooms), readDeletedSessions(deletedStorage(), Date.now()), roomRef.current || null)
        const previous = roomsRef.current.find((room) => room.id === roomRef.current)
        roomsRef.current = list
        setRooms(list)
        noteRoomsCrypto(list)
        // Storage cap: the roster flag covers caps that latched while this
        // page was connected (the relay rebroadcasts on the transition).
        const openCapped = list.find((room) => room.id === roomRef.current)
        if (openCapped?.fileCapped) noteFileCapped(openCapped.id)
        // B-1：名册边沿喂注意力追踪（别房 busy true→false = 一回合落定）
        // R3-1：同一份名册里的 relay 回合摘要紧接着种回（刷新/重连恢复的主路径）
        commitRoomTurnTracker(
          seedRoomTurnEnds(trackRoomListEdges(roomTurnTrackerRef.current, list, roomRef.current), roomTurnSeedsOf(msg.rooms), roomRef.current),
        )
        // 收件箱账本快照（D-§1）：广播 room_list 给声明端附带 inbox 全量快照——整替本地
        // 副本（增量帧丢一帧也能靠下一次名册广播自愈）；无字段（旧 relay）不动副本。
        if (Array.isArray(msg.inbox)) {
          const entries = parseInboxEntries(msg.inbox)
          inboxRef.current = entries
          setInbox(entries)
          commitRoomTurnTracker(seedRoomTurnEnds(roomTurnTrackerRef.current, inboxTurnSeedsOf(entries), roomRef.current))
        }
        // 定时排期快照（D-§3）：名册广播里每房的 schedules 整替对应桶（增量帧丢帧靠它自愈）。
        applySchedulesSnapshot(msg.rooms)
        applyRoster(list, msg.devices)
        const started = takePendingRooms(list)
        if (started.length) {
          // 名册里找到了新房间是成功结案：harness_start 回执还没到时，结案标记要留给它（见 clearPending）
          for (const item of started) clearPendingRef.current(item.deviceId, true)
          // 新 pi 的会话清单要等扩展上报 manifest；稍后补拉一次，远程新建的会话才会进列表
          window.setTimeout(() => {
            const sel = selectedDeviceRef.current
            if (sel) loadSessionsRef.current(sel)
          }, 2500)
          const selectedDevice = devicesRef.current.find((device) => device.id === selectedDeviceRef.current)
          const queued = lazySendRef.current
          // 惰性发送等到的就是这一个房间：订阅后由 subscribed/snapshot 触发一次提交。
          // 注意不能走 subscribe() 的“普通打开”分支，那会把队列当切走清掉。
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
            setNotice({ text: `已切换到「${roomTitle(picked.room)}」`, tone: "warn", context: `room:${picked.room.id}` })
            return
          }
          // 已经切走的旧启动：房间照样起来了，但不再自动打开/发送
          for (const item of started) suppressStartedRoomsRef.current.delete(`${item.deviceId}:${item.room.id}`)
        }
        const expectedOnline = expectedRoomId.current
          ? list.find((room) => room.online && room.id === expectedRoomId.current && room.id !== roomRef.current)
          : undefined
        if (expectedOnline) {
          completeRoomSwitch(expectedOnline)
          return
        }
        const current = list.find((room) => room.id === roomRef.current)
        if (current?.online && socketRoomRef.current !== current.id && !lazySessionRef.current) {
          // 重连时这个房间还不在线，auth_result 没能重订阅：现在它上线了，带 since 接上（不清界面），
          // 否则页面停在断线前的正文，outbox 回放的消息一直「发送中…」（联动测试 L19）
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
          expectedSessionFile.current = null
          expectedRoomId.current = null
          pendingSwitchRef.current = false
          setNotice({ text: "检测到多个在线会话，请手动选择要看的那个。", tone: "warn" })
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
          setNotice({ text: "这个会话已经结束。历史还可以看。", tone: "warn", codes: ["connectivity"] })
          return
        }
        const anyOnline = list.find((room) => room.online)
        if (anyOnline && !lazySessionRef.current && !(deviceModeRef.current && !pendingSwitchRef.current && !expectedRoomId.current && !expectedSessionFile.current)) {
          subscribeRef.current(anyOnline.id)
        }
        return
      }
      if (type === "buffer_replay" || type === "history") return
      // P10 使用活动：relay 回帧（按请求 id 结案；未请求的帧忽略，旧 relay 不会主动发）
      if (type === "usage_snapshot") {
        const rid = typeof msg.requestId === "string" ? msg.requestId : ""
        if (rid && queriesRef.current.has(rid)) settleQuery(rid, msg, null)
        return
      }
      if (type === "controllers_state" || type === "controllers_update") { setRemoteControllers(normalizeControllersPayload(msg)); return }
      // ack / command_accepted 与房间无关，必须在 room 过滤**之前**处理：
      // 命令发起后会话可能已换代（roomRef 已变成新房间，而 ack 带的是旧房间 id）。
      if (type === "ack") {
        // sendQuery 发的帧（dialog_answer 等，id 以 q 开头）也回 ack：先按查询结案，否则永远等到超时，
        // 应答其实成功了还弹"答案发送失败"（L3 L38）
        const ackId = typeof msg.id === "string" ? msg.id : ""
        if (ackId && queriesRef.current.has(ackId)) {
          if (msg.ok === false) settleQuery(ackId, null, new RelayError(typeof msg.code === "string" && msg.code ? msg.code : "error", typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : "请求失败"))
          else settleQuery(ackId, msg, null)
          return
        }
        if (!channel.ack(msg) && ackId && msg.ok === false) {
          // A refused list_viewers comes back as this failure ack (the relay
          // never acks a successful one -- it sends viewer_list instead):
          // fail the roster waiter with the real reason, not a timeout.
          failViewerListWaiter(ackId, typeof msg.error === "string" && msg.error ? localizeServerMessage(msg.error) : "读取观看端名册被中转服务拒绝", msg.code)
        }
        return
      }
      if (type === "command_accepted") {
        channel.accepted(msg.id, msg.timeoutMs)
        return
      }
      if (type === "session_list") {
        settleQuery(typeof msg.id === "string" ? msg.id : "", msg, null)
        return
      }
      if (type === "session_archive") {
        const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : ""
        const session = msg.session as ArchiveSession | undefined
        if (deviceId && session && typeof session.id === "string" && Array.isArray(session.messages)) {
          if (isSealedArchiveSession(session)) {
            void decryptAndStoreArchive(deviceId, session)
            return
          }
          rememberSessionArchive(archivesRef.current, `${deviceId}\n${session.id}`, session)
          setArchiveTick((n) => n + 1)
        }
        return
      }
      // 会话被服务器清掉（P9 B，session.purge）：设备确认删除成功后 relay 清掉全部副本并
      // 广播 session_removed{deviceId,ids}。与 session_archive 一样是账户级帧（没有 room），
      // 必须在房间过滤之前处理——说的正是"别的会话没了，侧栏那一行要消失"。
      if (type === "session_removed") {
        const removed = parseSessionRemoved(msg)
        if (!removed) return
        const gone = new Set(removed.ids)
        // B1：先记下这台设备已 purge 的 id。在途 get_sessions 的回包可能比这一帧更晚落地，
        // 落地时按这份名单过滤，已删行不会再被整表覆盖写回（见 loadSessions 的 .then）。
        purgedSessionsRef.current = rememberPurgedSessions(purgedSessionsRef.current, removed.deviceId, removed.ids)
        // 1) 会话清单：这台设备上的行摘掉（别的设备上的同 id 不动）
        const known = sessionsByDeviceRef.current[removed.deviceId] ?? []
        const keptSessions = withoutRemovedSessions(known, gone)
        if (keptSessions !== known) setSessionsByDevice((prev) => ({ ...prev, [removed.deviceId]: keptSessions as SessionEntry[] }))
        // 2) 名册：这台设备上被删会话的离线房间摘掉（在线房间不动——正在运行的会话 relay 不会清）
        const keptRooms = withoutRemovedRooms(roomsRef.current, removed.deviceId, gone)
        if (keptRooms !== roomsRef.current) {
          roomsRef.current = keptRooms
          setRooms(keptRooms)
        }
        // 3) 会话库正文缓存：键是 `${deviceId}\n${id}`
        for (const key of archiveKeysOf(removed.deviceId, removed.ids)) archivesRef.current.delete(key)
        setArchiveTick((n) => n + 1)
        // 4) 落盘草稿：按房间键存，被删会话的草稿一起删
        for (const id of removed.ids) saveRoomDraft(id, "")
        // 5) 正在看（或点选待载入）的就是被删会话：同设备还有会话就切过去，一条都没有就清房并
        //    发一次性信号 purgedRoom——容器层（PiAppBody）收到信号后进新建会话页（spec §4.7.1 第 5 条）。
        //    先把 draftHydrated 关掉，免得 clearRoom 把输入框里的草稿写回刚删掉的会话。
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
            safeStore.session.remove("pi_room")
          }
          const knownRoomIds = new Set(roomsRef.current.map((room) => room.id))
          const target = removalTargetOf(known, knownRoomIds, gone)
          if (target.kind === "switch") subscribeRef.current(target.id, true)
          else setPurgedRoom({ deviceId: removed.deviceId, id: current || lazy, at: Date.now() })
          setDraft("")
          setNotice({ text: "这个会话已被删除", tone: "warn" })
        }
        return
      }
      if (type === "error") {
        const code = typeof msg.code === "string" ? msg.code : ""
        const message = localizeServerMessage(String(msg.message || msg.code || "出错了"))
        const qid = typeof msg.id === "string" ? msg.id : ""
        // 只有没带 proto 的旧 relay 才靠 unknown_type 猜"不支持设备名册"、整体降级；
        // v4 按 caps 开关界面，某个请求被拒只让它自己失败（下面按 id 结案）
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
        // 命令被拒（rate_limited 等，relay 带回了请求 id）：对应命令立刻失败，不再干等超时
        if (qid && channel.error(msg)) return
        // A roster read refused with an id-bearing error frame (rather than
        // an ack) fails its waiter the same way: real reason, no timeout.
        if (qid && failViewerListWaiter(qid, message, code)) return
        // 订阅的房间已不存在（sessionStorage 里的旧 id）：清空房间并自动挑一个在线的，
        // 否则 roomId 留着但连不上，输入条永久禁用。
        if (msg.code === "no_room") {
          clearRoom()
          const pick = roomsRef.current.find((room) => room.online)
          if (pick) subscribeRef.current(pick.id, true)
          setNotice({ text: "这个会话已经不存在，已切换到其他会话。", tone: "warn" })
          return
        }
        if (code === "key_mismatch") {
          identityCoreRef.current?.noteKeyMismatch(parseKeyMismatchFps(msg.ackFps))
          syncIdentityState()
          setNotice({ text: "内容钥指纹对不上：账号里各端持有的 ACK 不一致，请核对各端的备份与导入。", tone: "warn" })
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
            failLazySendRef.current("这个会话已加密：请先在设置里启用观看端身份，再重新发送。", true)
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
        // 终端 footer 实时数据（契约 §4.7.1）：订阅即送、payload 不变不推 → 零轮询。
        // 只认当前房间：换代窗口内旧房间的 usage_state 停留会造成"费用跳回去"。
        if (!msg.room || msg.room === roomRef.current) setUsage((msg.usage as UsageState) || null)
        return
      }
      // P11 prefs-sync：账户级帧，与房间无关，在房间过滤之前处理。只消费 mobileNav（additive）；
      // 旧外观五字段不再参与（P7 B4），收到也不影响新字段。
      if (type === "prefs_changed" || type === "prefs_saved") {
        const nav = mobileNavFromPrefsSubset((msg as Record<string, unknown>).subset)
        if (nav) setSyncedMobileNav(nav)
        return
      }
      // 注意力恢复通道（R3-1）：relay 回合摘要的实时推送，与 room_offline 一样要在
      // 房间过滤之前处理——说的正是别房。带记录 = 种子补空缺（先到为准）；null =
      // 已清（别端进房已读 / 新回合活动 / 本端进房由 relay 落实），经 forget 清本地。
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
      // B-1：别房事件帧在整帧丢弃之前先喂注意力边沿追踪——别房回合的升沿、
      // 错误与落沿只能在这里记账，进了 handleEvent 就只剩当前房的份了。
      if (type === "room_event" && msg.room && msg.room !== roomRef.current) {
        commitRoomTurnTracker(
          trackRoomEventEdge(roomTurnTrackerRef.current, String(msg.room), (msg.event || {}) as RoomTurnEvent, roomRef.current),
        )
      }
      if (msg.room && msg.room !== roomRef.current) return
      if (type === "subscribed") {
        if (msg.online) cancelOffline()
        onlineRef.current = !!msg.online
        setOnline(!!msg.online)
        // 订阅时就不在线是确定的状态（选了一个已结束的会话、重连时本机 pi 已经关了），红条直接出
        setRoomDown(!msg.online)
        busyRef.current = !!msg.busy
        setBusy(!!msg.busy)
        // 重连时可能错过了 turn_stopped：relay 说最近一轮是用户停止的，就不补报完成/出错
        if (msg.turnStopped === true) {
          stopRequestedRef.current = true
          turnErrorRef.current = false
        }
        if (!msg.busy) {
          finishTurn()
          setActivity("")
        } else {
          // 页面在回合中途打开/重连：没有 agent_start 也要把这一轮记成“进行中”，结束时才有信号
          if (!turnActiveRef.current) startTurn()
          setActivity((prev) => prev || "正在输出")
        }
        if (msg.online) setNotice(clearConnectivity)
        // 排队的惰性发送：订阅确认在线后等一帧（snapshot 很可能紧跟着来）再提交，
        // 避免推送前先出乐观气泡又被全量快照冲掉。
        if (msg.online && msg.room) {
          const target = String(msg.room)
          const deviceId = selectedDeviceRef.current
          if (deviceId && roomRef.current === target) lazyRoomReadyRef.current(target, deviceId)
        }
        // 播种：snapshot 不带 model/thinkingLevel 字段，只从 assistant 消息反推模型会
        // 长时间空白（空会话/非 assistant 收尾时永远空）。订阅后拉一次 get_state 回填。
        // 节流 3s：每次 resync/subscribe 都拉一次会把命令通道和限速令牌吃光。
        // 按房间节流：3s 内切到另一个房间也要拉，否则新房间的模型名一直空着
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
          setActivity((prev) => prev || "正在输出")
        }
        return
      }
    }
    ws.onclose = () => {
      if (stopRef.current) {
        channel.dispose("连接已关闭")
        return
      }
      if (gen !== genRef.current) return // 已被更新的连接取代，不重连
      if (wsRef.current === ws) {
        wsRef.current = null
        channel.attach(null)
      }
      authedRef.current = false
      setAuthed(false)
      setTrying(false)
      // 断开后旧任务清单不再可信；重连后按事件重新给，避免卡片显示断线前的旧状态。
      setTaskList([])
      // 弹窗等待是连接上的实时状态：断线立即清空，重连由 relay 缓存补发
      setUiPrompt(null)
      setDialogs([])
      // B-2：回执也是连接上的状态，断线一并清（重连补发的是未决 dialog，不是旧回执）
      setDialogReceipts([])
      setExtStatus(null)
      // 在飞命令先挂起：重连后同一 relay 进程凭 dedupeKey 取回结果，不重复执行
      channel.disconnected()
      // 挂起的查询（get_sessions 等）立刻失败：否则要白等 10s 超时，
      // 还可能在那时把空的设备列表误判成"旧 relay"而切进 legacy 模式
      rejectQueries(new RelayError("offline", "连接已断开"))
      if (!tokenRef.current) {
        setStatus("未连接")
        setRetryAt(null)
        channel.dispose("连接已关闭")
        return
      }
      setStatus("已断开")
      // 真实重试序号：每次非主动断开 +1，认证成功归零。第 1 次不伪造次数。
      setRetryCount((count) => count + 1)
      const wait = backoffRef.current
      backoffRef.current = Math.min(wait * 2, 20000)
      setRetryAt(Date.now() + wait)
      reconnectRef.current = window.setTimeout(() => connect(), wait)
    }
    // onmessage 闭包里用到 scheduleOffline / cancelOffline / checkSwitchedRoom / completeRoomSwitch / resync：
    // 都是 useCallback 且依赖为空/稳定数组，显式声明不会引起重连抖动。
  }, [scheduleOffline, cancelOffline, checkSwitchedRoom, completeRoomSwitch, resync, sendResync, channel, dispatch, finishTurn, resetTurn])

  useEffect(() => {
    connectRef.current = connect
  }, [connect])

  function clearRoom() {
    // Room-scoped notices (e.g. the encrypted-room notice) belong to the
    // room being torn down: retract them with it.
    if (roomRef.current) retractNoticeStack(`room:${roomRef.current}`)
    // 草稿落盘（P3-3）：房间作废前先把草稿存回它的槽，之后草稿不再归属任何房间。
    persistDraftNow()
    draftOwnerRef.current = ""
    draftHydratedRef.current = false
    expectedSessionFile.current = null
    expectedRoomId.current = null
    pendingBackfillRef.current = null
    roomRef.current = ""
    syncRef.current = emptySync()
    // 旧房间的缺口补齐 / 节流跟着房间作废：换房后旧定时器不能再给新房发 subscribe
    if (resyncTimerRef.current !== null) {
      window.clearTimeout(resyncTimerRef.current)
      resyncTimerRef.current = null
    }
    pendingResyncRef.current = null
    resyncAtRef.current = 0
    // 补拉窗口缓存跟随房间生命周期（UI·relay 中-5）：换房/清房后旧窗口不可复用。
    historyCacheRef.current = null
    // 清掉“未载入选择”的本地哨兵：公共 roomId 指向它，但 relay 里没有这个房间
    lazySessionRef.current = null
    setLazySessionState(null)
    setRoomId("")
    safeStore.session.remove("pi_room")
    safeStore.session.remove(LAZY_SESSION_STORAGE_KEY)
    onlineRef.current = false
    setOnline(false)
    setRoomDown(false)
    setBusy(false)
    busyRef.current = false
    setActivity("")
    setSnapshotPending(false)
    resetModelState(false)
    // 房间没了就撤掉任务清单；新房间的清单只由它自己的事件重新建立
    setTaskList([])
    // 终端与子智能体条目也属于旧房间：清房一并作废。
    resetTerminals()
    setAgentState([])
    // 远程待发也属于旧房间：换房/离线后由新房间的 remote_queue_state 重新建立。
    remoteQueueRef.current = emptyRemoteQueue()
    setRemoteQueueState(remoteQueueRef.current)
    // 本机弹窗与上一个回合的完成信号都属于旧房间：清房一并作废
    setUiPrompt(null)
    setDialogs([])
    setExtStatus(null)
    resetTurn()
    setTurnEnd(null)
    // B-2：拒绝回执同样属于旧房间（logout 也走 clearRoom，一并覆盖）
    setDialogReceipts([])
    // 重复起始帧的去重记录属于旧房间：换房后新房间的第一条 message_start 必须放行。
    lastMessageStartsRef.current = []
    lastQueueSyncRef.current.clear()
    resetSendState()
  }

  // 只依赖 ref 与稳定 setter → useCallback([]) 保持引用稳定，
  // 否则每次渲染都是新函数，subscribeRef 的同步 effect 会每帧空转。
  const subscribe = useCallback((id: string, force = false) => {
    if (!id) return
    // 任何“真的打开另一个房间”的动作都先取消未载入会话的排队：
    // 换会话、换设备、新建会话最终都会走到这里，避免消息发到旧会话。
    // 同一目标房间的 force 重订阅（重连）不取消，否则排队的消息永远发不出去。
    const queued = lazySendRef.current
    if (queued && queued.sessionId !== id) cancelLazySendRef.current(false)
    if (lazyPendingModelRef.current && lazyPendingModelRef.current.sessionId !== id) lazyPendingModelRef.current = null
    const lazySelected = lazySessionRef.current
    if (lazySelected) {
      // 订阅的正是这个未载入会话（别的路径把它变成真实房间了）：保留队列，只撤掉合成项；
      // 订阅别的房间：取消队列，避免消息发错会话。
      if (lazySelected.id !== id) cancelLazySendRef.current(false)
      setLazySelection(null)
    }
    // 取消挂起的离线判定：重连/强制重订阅本身就是一次在线性重判定
    cancelOffline()
    if (roomRef.current === id && !force) return
    // 换到别的房间：旧房间的缺口补齐标记 / 节流作废，避免把 since 订阅补到新房
    if (roomRef.current !== id) {
      if (pendingResyncRef.current && pendingResyncRef.current.room !== id) pendingResyncRef.current = null
      resyncAtRef.current = 0
    }
    setSelectionNonce((n) => n + 1)
    const sync = syncRef.current
    // 同一房间（重连 / 再点一次当前房间）且已有镜像：只要 seq 之后的增量，界面不清空不闪
    const resume = roomRef.current === id && sync.room === id && !!sync.rev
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
    // 存档失败不影响订阅本身（隐私模式下 safeStore 会静默失败）
    safeStore.session.set("pi_room", id)
    // 读 roomsRef 而不是闭包 rooms：connect 是 useCallback([])，闭包里的 rooms
    // 永远是首帧空数组，会让 online/busy 恒为 false（输入条被禁用、闪红条）。
    const room = roomsRef.current.find((item) => item.id === id)
    onlineRef.current = !!room?.online
    setOnline(!!room?.online)
    setBusy(!!room?.busy)
    // 同步更新 ref：订阅确认帧可能在本轮 effect 之前到达，避免用旧房间的 busy 误判完成
    busyRef.current = !!room?.busy
    if (!resume) {
      const targetDeviceId = (room ? roomDeviceId(room) : null) ?? selectedDeviceRef.current
      seedSessionModel(id, targetDeviceId, { fetchIfMissing: !room?.online })
      setQueue({ steering: [], followUp: [] })
      // 换房间先清空远程待发：不能把上一个会话的待发挂到新会话上。
      remoteQueueRef.current = emptyRemoteQueue()
      setRemoteQueueState(remoteQueueRef.current)
      // 换房间先清空任务清单：不能把上一个会话的 todo/plan 挂到新会话上。
      setTaskList([])
      // 终端/子智能体条目按房间隔离；切房清空，同房间重连（resume）保留并走 unknown。
      resetTerminals()
      setAgentState([])
      setUiPrompt(null)
      setDialogs([])
      setExtStatus(null)
      resetTurn()
      setTurnEnd(null)
      // B-2：拒绝回执属于上一个房间，切房一并清，免得残留进新房间的 composer
      setDialogReceipts([])
      // B-1：进房即清该房的别房落定记录（人已经到了，不再是"还没看"）
      commitRoomTurnTracker(forgetRoomTurnEnd(roomTurnTrackerRef.current, id))
      setNotice(null)
      setUsage(null)
      setRoomDown(false)
      setSnapshotPending(false)
      resetSendState()
      // 切房间/换设备时草稿和图不能跟着走：否则容易把写给 Mac 的话发到 Windows
      const pendingBackfill = pendingBackfillRef.current
      const backfillMismatch = !!(pendingBackfill?.targetRoomId && pendingBackfill.targetRoomId !== id)
      if (backfillMismatch) pendingBackfillRef.current = null
      const backfill = pendingBackfillRef.current
      pendingBackfillRef.current = backfillMismatch ? pendingBackfill : null
      // 草稿落盘（P3-3）：换到别的房间才存旧/恢复新；同房重订阅草稿原样保留
      // （刷新重连时内存草稿是空的，先存后恢复会把落盘草稿误删）。fork 回填优先于落盘恢复。
      if (draftOwnerRef.current !== id) {
        persistDraftNow()
        draftOwnerRef.current = id
        draftHydratedRef.current = true
        setDraft(backfill ? backfill.text : readRoomDraft(id))
      } else if (backfill) {
        draftHydratedRef.current = true
        setDraft(backfill.text)
      } else if (!draftHydratedRef.current) {
        // 刷新后首次进入本房：内存是空草稿，把上次落盘的草稿恢复回来。
        draftHydratedRef.current = true
        setDraft(readRoomDraft(id))
      }
      if (backfill?.notice) {
        const notice = backfill.notice
        setNotice({ text: notice, tone: "warn" })
        // room_list 的自动切换会在 subscribe 之后紧接着写“已切换到…”。
        // 放到本轮末尾再压一次，fork 的“已回到输入框”才是用户最后看到的提示。
        window.setTimeout(() => setNotice({ text: notice, tone: "warn" }), 0)
      }
      clearPendingImages()
      clearPendingFiles()
      dispatch({ type: "reset" })
      syncRef.current = emptySync(id)
      // 换房：补拉窗口缓存只对上一个房间有效（UI·relay 中-5）。
      historyCacheRef.current = null
    }
    resyncAtRef.current = Date.now()
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(resume ? { type: "subscribe", room: id, since: { rev: sync.rev, seq: sync.seq } } : { type: "subscribe", room: id }))
      socketRoomRef.current = id
    }
  }, [cancelOffline, clearPendingFiles, clearPendingImages, dispatch, resetTurn, resetTerminals, seedSessionModel])

  const subscribeRef = useRef(subscribe)
  useEffect(() => {
    subscribeRef.current = subscribe
  }, [subscribe])

  /* ---- 对话框应答（O2）：开关下达（设备侧开关状态由 useRelaySwitchSync 维护） ---- */
  const legacyStyle = useLegacyStyle()

  // 开关下达（定版通道：UI → relay 命令帧 → 桥）：只在本地值偏离基线时发（用户显式
  // 改动）；relay 存当前值，桥重连时由 relay 重下达。extStatus 入依赖：设备报告
  // 到达（模式/基线变化）后要重新评估一次是否需要下达。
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
  }, [authed, roomId, legacyStyle.dialogRemoteAnswer, extStatus])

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
  }, [authed, roomId, askGate.askUserEnabled, extStatus])

  // 审批门下达与远程应答同纪律（switchSync 口径）：设备是所有者，基线未偏离不发。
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
  }, [authed, roomId, askGate.approvalGateEnabled, askGate.approvalGateTier, extStatus])

  const loadSessions = useCallback((deviceId: string) => {
    if (!deviceId || legacyRef.current) return
    // 按设备独立序号：多设备并发拉取时，一台设备的新请求不能作废另一台设备的结果
    const tickets = sessionTickets.current
    const ticket = tickets.issue(deviceId)
    sessionsInFlight.current += 1
    setSessionsLoading(true)
    void sendQuery({ type: "get_sessions", deviceId })
      .then((msg) => {
        // 只允许该设备的最新请求落地，且不碰其他设备已有的清单
        if (!tickets.isCurrent(deviceId, ticket) || legacyRef.current) return
        // 本浏览器删掉的会话（P8 R25）：索引还没更新时拉到的旧清单里也不出现
        const fetched = withoutDeletedSessions(parseSessionList(msg.sessions), readDeletedSessions(deletedStorage(), Date.now()))
        // B1：请求发出后这台设备发生过 purge 时，回包可能是 purge 之前的整表快照——把已 purge 的行过滤掉再落地，
        // 不能像以前那样整表覆盖（P9 purge 路径按 D6 不写 localStorage 隐藏表，过滤不能只靠 R25 那张表）。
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
  }, [sendQuery])

  const clearPending = useCallback((deviceId: string, keepResolved = false) => {
    // 启动被取消 / 超时：resolvedArmingAt 里对应的 at 不会再有 room_list 来结案，顺手清掉（只增表，UI 低危）。
    // keepResolved = 名册里找到了新房间（成功结案）：harness_start 回执还没到（arming 还在）时标记留给回执认出"已结案"，
    // 删了回执会判成"启动已取消"，未载入会话的第一条消息就丢了；回执已经回过的没人认领，照样清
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

  // 自动/手动换设备时，未载入选择若属于旧设备就作废，避免用新设备的输入条发旧会话
  useEffect(() => {
    const lazy = lazySessionRef.current
    if (!lazy) return
    if (selectedDeviceId && lazy.deviceId === selectedDeviceId) return
    cancelLazySendRef.current(false)
    clearRoom()
  }, [selectedDeviceId])

  useEffect(() => {
    if (!token) return
    stopRef.current = false
    connect()
    let pingAt = 0
    const ping = window.setInterval(() => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        pingAt = 0
        return
      }
      const visible = document.visibilityState === "visible"
      // 只在前台判死：后台计时器会被节流甚至冻结，回包晚到不代表连接死了
      if (visible && pingAt && authedRef.current && lastRxRef.current < pingAt) {
        pingAt = 0
        reconnect(true)
        return
      }
      ws.send(JSON.stringify({ type: "ping" }))
      pingAt = visible ? Date.now() : 0
    }, PING_INTERVAL_MS)
    // 切回前台、网络恢复、从往返缓存恢复：断着就立刻重连（不等最长 20s 的退避），开着就验活
    const wake = () => {
      if (document.visibilityState !== "visible") return
      const ws = wsRef.current
      if (ws && ws.readyState === WebSocket.OPEN) probe()
      else reconnect(false)
    }
    document.addEventListener("visibilitychange", wake)
    window.addEventListener("online", wake)
    window.addEventListener("pageshow", wake)
    return () => {
      stopRef.current = true
      window.clearInterval(ping)
      document.removeEventListener("visibilitychange", wake)
      window.removeEventListener("online", wake)
      window.removeEventListener("pageshow", wake)
      if (reconnectRef.current) window.clearTimeout(reconnectRef.current)
      if (resyncTimerRef.current) window.clearTimeout(resyncTimerRef.current)
      resyncTimerRef.current = null
      if (probeTimerRef.current) window.clearTimeout(probeTimerRef.current)
      probeTimerRef.current = null
      // 主 effect 卸载：惰性发送 / 发送 ack / 会话清单补拉的定时器一并清掉，卸载后不再 setState
      clearLazyTimers()
      clearSendAckTimer()
      for (const timer of sessionRefreshTimersRef.current) window.clearTimeout(timer)
      sessionRefreshTimersRef.current.clear()
      setRetryAt(null)
      cancelOffline()
      channel.dispose("连接已关闭")
      rejectQueries(new RelayError("closed", "连接已关闭"))
      wsRef.current?.close()
      wsRef.current = null
    }
  }, [token, relayUrl, connect, cancelOffline, channel, reconnect, probe, clearLazyTimers, clearSendAckTimer, rejectQueries])

  /** 退出登录：忘掉这台浏览器保存的 token，断开连接、清空界面回到登录页 */
  const logout = useCallback(() => {
    safeStore.remove("pi_remote_viewer_token")
    // 管理员令牌同属这次登录的凭据：退出时一并忘掉（状态 + localStorage 存储键），
    // 否则下次打开页面会被静默读回、直接可用，退出登录等于没退（UI 中-2）
    setAdminToken("")
    tokenRef.current = ""
    authedRef.current = false
    setToken("")
    setAuthed(false)
    setEverConnected(false)
    setAuthError("")
    setStatus("未连接")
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
    // B-1：别房落定记录随名册一并作废（回执已由 clearRoom 清掉）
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
    // 会话正文缓存 / 历史补拉窗口 / 草稿基线都属于这次登录：退出登录一并清空（UI·relay 中-4）
    archivesRef.current.clear()
    setArchiveTick((n) => n + 1)
    historyCacheRef.current = null
    draftBaseRef.current = ""
    draftBaseOwnerRef.current = ""
    clearPendingImages()
    clearPendingFiles()
    setUsage(null)
    setModel("")
    setModelMeta({})
    setThinkingLevel("")
    // outbox 属于这次登录：退出时一并清掉，换 token 后不会把上一个账号排的消息发出去
    saveOutbox(outboxStorage(), EMPTY_OUTBOX)
    outboxRef.current = EMPTY_OUTBOX
    setOutboxState(EMPTY_OUTBOX)
  }, [clearPendingFiles, clearPendingImages, dispatch, setAdminToken])

  /** 多中转服务器切换（安卓 App / 可选 Web 自定义服务器）：切换地址并重置会话状态，传入 token 则直接连入。 */
  const switchServer = useCallback(
    (rawUrl: string, opts?: { token?: string; name?: string }): { ok: true; url: string; host: string } | { ok: false; error: string } => {
      const parsed = parseRelayInput(rawUrl)
      if ("error" in parsed) return { ok: false, error: parsed.error }
      const nextToken = (opts?.token ?? parsed.token ?? "").trim()
      writeActiveRelayUrl(parsed.wsUrl)
      const updated = saveServerProfile({
        url: parsed.wsUrl,
        name: opts?.name || parsed.name,
        ...(nextToken ? { token: nextToken } : {}),
      })
      setSavedServers(updated)
      logout()
      setRelayUrl(parsed.wsUrl)
      if (nextToken) {
        safeStore.set("pi_remote_viewer_token", nextToken)
        tokenRef.current = nextToken
        setToken(nextToken)
      }
      return { ok: true, url: parsed.wsUrl, host: parsed.host }
    },
    [logout],
  )

  const removeSavedServer = useCallback((idOrUrl: string) => {
    const next = removeServerProfile(idOrUrl)
    setSavedServers(next)
  }, [])

  const clearCustomServer = useCallback(() => {
    writeActiveRelayUrl("")
    logout()
    setRelayUrl("")
  }, [logout])

  /**
   * B-3/B-2 round 2: a send command's result is the device's own word at
   * accept time, and it used to be thrown away -- the bubble then depended
   * on transcript echo, which only happens once pi consumes the message,
   * so a message parked behind a busy pi sat at "sending" for the whole
   * wait (and forever where no room signal can reach this viewer).
   * disposition "queued" means the device parked the message in its
   * remote queue: advance the bubble to awaiting until the delivered /
   * failed receipt (or the remote echo at injection) settles it. In a
   * crypto-required room this viewer was refused the subscription, so no
   * room signal can ever arrive -- any accepted send parks the bubble at
   * awaiting, the last state this viewer can truthfully observe; the
   * room's crypto-required line above the transcript already carries the
   * enable-identity action that restores observability.
   */
  const noteSendAccepted = (roomId: string, cid: string, data: unknown) => {
    const disposition = isRecord(data) && typeof data.disposition === "string" ? data.disposition : ""
    if (disposition === "queued" || (roomId !== "" && roomCryptoEntryOf(roomId).status === "crypto-required")) {
      dispatch({ type: "send-queued", cid })
      // E2: the bubble just parked in "awaiting". Outbox-backed sends
      // are swept through their entry; a direct send has no entry, so
      // track the cid for the same confirm sweep (no-op when backed).
      noteDirectAwaiting(roomId, cid)
    }
  }

  /** retryKey：从失败气泡点"重试"时传入那条气泡的 key，v4 下先摘掉它再发一条新的 */
  const sendText = useCallback(async (textOverride?: string, retryKey?: string) => {
    const text = (textOverride ?? draftRef.current).trim()
    const fromDraft = textOverride === undefined
    // P3-2：纯图片可发送——正文为空但输入条上有待发图片时放行（扩展侧走 content 数组送达）；
    // P3-4：纯引用同理放行。带覆盖文本的调用（重试等）仍按旧口径，空文本直接作罢。
    if (!text && !(fromDraft && (pendingImagesRef.current.length > 0 || pendingFilesRef.current.length > 0))) return
    // P3-4：引用 chip 在组装时展开为正文后的 @路径引用行（定版格式，见 mention.ts）；
    // 气泡与上线帧都用展开后的全文，重试带回的也是全文，不会二次展开。
    const attachedFiles = fromDraft ? [...pendingFilesRef.current] : []
    const wireText = expandMentionText(text, attachedFiles)
    // 点选但还没载入的会话：发送动作（包括失败气泡重试）都走 queueLazySend，不落进“先在左侧选一个会话”。
    const lazy = lazySessionRef.current
    if (lazy) {
      if (lazySendRef.current) {
        setNotice({ text: "正在载入会话并发送，请稍候", tone: "warn", codes: ["progress"] })
        return
      }
      const queued = queueLazySendRef.current(lazy, wireText, { fromDraft, retryKey })
      if (queued && attachedFiles.length) clearPendingFiles()
      return
    }
    if (!roomRef.current) {
      // 没有会话可排：断线时给离线提示，连着时提示先选会话；两种都把消息留在输入框
      setNotice({ text: authedRef.current ? "先在左侧选一个会话；消息保留在输入框。" : OFFLINE_SEND_COPY, tone: "warn" })
      return
    }
    // 从失败气泡重试：那条若是 outbox 回放失败的，outbox 里的条目一并撤掉（这次重发就是它的重试）
    const retryCid = retryKey ? bubbleCid(retryKey) : ""
    if (retryCid) commitOutbox({ type: "cancel", roomId: roomRef.current, cid: retryCid })
    // S5（P5.6）：断线 / 房间不在线 / 设备离线 / 浏览器断网时进本页 outbox，恢复后按顺序发出。
    // 刚恢复、outbox 还在回放时新发的也排到后面，不插队（outbox 为空时在线发送路径完全不变）。
    const offline = sendOffline()
    const backlog = outboxOf(outboxRef.current, roomRef.current).some((entry) => entry.status !== "failed")
    if (offline || backlog) {
      // 图片太大，不进 localStorage：带图的消息仍留在输入框
      if (fromDraft && pendingImagesRef.current.length > 0) {
        setNotice({ text: "离线时带图片的消息不能排队；消息保留在输入框，连上后再发送。", tone: "warn" })
        return
      }
      const roomId = roomRef.current
      const queuedCid = newCid()
      const next = commitOutbox({ type: "enqueue", roomId, cid: queuedCid, dedupeKey: newDedupeKey(), text: wireText, at: Date.now() })
      const queued = next ? outboxOf(next, roomId) : []
      if (!queued.some((entry) => entry.cid === queuedCid)) {
        // 存不进去（存储不可用 / 配额满 / 本会话已排满）：退回旧口径，不假装已排队
        setNotice({ text: OFFLINE_SEND_COPY, tone: "warn" })
        return
      }
      if (fromDraft) {
        // 同 tick 的第二次 Enter 读的是 ref：先同步清掉，否则同一句会入队两次
        draftRef.current = ""
        setDraft("")
      }
      if (attachedFiles.length) clearPendingFiles()
      if (retryKey) dispatch({ type: "drop", key: retryKey })
      if (offline) {
        const linkDown = !authedRef.current || navigator.onLine === false
        setNotice({
          text: `${linkDown ? "当前离线" : "本机未连接"}，已排队 ${queued.length} 条，${linkDown ? "恢复连接" : "上线"}后按顺序发送。`,
          tone: "warn",
        })
      }
      return
    }
    // 重试某条失败气泡只重发文字。输入条上的图只跟着从草稿发出的这一次。
    const attached = fromDraft ? [...pendingImagesRef.current] : []
    const ticket = imageTicket.current
    const filesTicketSnapshot = filesTicket.current
    const attachedPlan = planSendImages(attached)
    const images = attachedPlan.images
    if (attachedPlan.notice) setNotice({ text: attachedPlan.notice, tone: "warn" })

    // 先抢同步锁，再清草稿/出气泡：同 tick 的第二次 Enter 根本走不到这里之后。
    const cid = newCid()
    if (!sendLock.current.acquire(cid)) return
    noteLocalEchoCid(cid)
    setSendingSend(true)
    clearSendAckTimer()
    sendAckTimer.current = window.setTimeout(() => {
      sendAckTimer.current = null
      // 到点仍是我们这把锁才释放；晚到的 ack 不会清掉下一条消息的锁。
      if (!sendLock.current.release(cid)) return
      setSendingSend(false)
      setLastFailure({ retryable: true, text: wireText, at: Date.now() })
      setFailurePulse(true)
      pushNotice({
        level: "warning",
        title: "发送确认超时",
        body: "8 秒内没有收到确认，消息可能已送达；请看会话再决定是否重发。",
        dedupeKey: "composer.ack-timeout",
      })
    }, ACK_TIMEOUT_MS)

    if (fromDraft) setDraft("")
    // 气泡本身永远带本地 cid：旧 relay 没有 msg.cid 也能按 cid 标失败；上线帧里的 cid 只在服务端支持时带。
    if (retryKey) dispatch({ type: "drop", key: retryKey })
    dispatch(images ? { type: "echo", text: wireText, images, cid } : { type: "echo", text: wireText, cid })
    const wireCid = hasCap(serverRef.current, "msg.cid") ? cid : ""
    try {
      // S4 按输入卡上的投递方式（默认 auto）走 steer / follow_up；S1 空闲一律 prompt。
      // 丢包重发由命令通道凭 dedupeKey 完成，这里绝不再自己重发一次（否则消息会注入两遍）。
      const plan = deliveryPlan(sendModeRef.current, busyRef.current)
      const args: Record<string, unknown> = wireCid ? { message: wireText, cid: wireCid } : { message: wireText }
      if (images) args.images = images
      const targetRoom = roomRef.current
      const accepted = await commandSendRef.current(plan.command, args)
      // The result is the device's accept-time truth (see noteSendAccepted):
      // a queued disposition moves the bubble to awaiting right away,
      // instead of leaving it at "sending" until pi consumes the message.
      if (targetRoom) noteSendAccepted(targetRoom, cid, accepted)
      if (sendLock.current.release(cid)) {
        clearSendAckTimer()
        setSendingSend(false)
        setLastFailure(null)
      }
      // 发送成功才清附图；期间用户新加/移除的图（ticket 变了）保持原样，
      // 但这次已经发出去的那几张仍然要摘掉，否则会留在输入条里被重复发送。
      if (attached.length) {
        if (imageTicket.current === ticket) clearPendingImages()
        else dropSentPendingImages(attached)
      }
      // 引用 chip 同口径：发送成功才清，期间新加的保留、已发的摘掉。
      if (attachedFiles.length) {
        if (filesTicket.current === filesTicketSnapshot) clearPendingFiles()
        else dropSentPendingFiles(attachedFiles)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "发送失败"
      const retryable = (error as { retryable?: boolean }).retryable !== false
      if (sendLock.current.release(cid)) {
        clearSendAckTimer()
        setSendingSend(false)
        setLastFailure({ retryable, text: wireText, at: Date.now() })
        setFailurePulse(true)
      }
      // 失败只进气泡：不摘气泡（drop:false）、不回写草稿、不把正文塞回输入框。附图仍留在输入条。
      dispatch({ type: "send-failed", cid, error: message, drop: false })
    }
  }, [bubbleCid, clearPendingFiles, clearPendingImages, clearSendAckTimer, commitOutbox, dispatch, dropSentPendingFiles, dropSentPendingImages, noteLocalEchoCid, pushNotice, sendOffline, setNotice])

  /**
   * outbox 回放（P5.6）：当前会话可发时，一条一条按入队顺序发，等上一条有结果再发下一条。
   * 每条只认领一次（queued → replaying），带入队时生成的 cid 和 dedupeKey：
   * 命令通道在同一 relay 进程内重发同一帧由 relay 按 dedupeKey 合并；relay 不按 cid 去重，
   * 所以 replaying 的条目绝不自动再发，失败后只有用户点重试（换新 cid）才会再上线。
   */
  const replayingOutboxRef = useRef(false)
  /** 帧没发出去（连接刚断等）后暂停回放，等连接相关状态变了再试，避免空转 */
  const outboxHoldRef = useRef(false)
  const replayOutbox = useCallback(async () => {
    if (replayingOutboxRef.current || outboxHoldRef.current) return
    replayingOutboxRef.current = true
    // 这一轮回放里已经用 prompt 开过回合：busy 要等 pi 的事件回来才变，紧跟着的下一条再按空闲发 prompt 会被扩展以
    // "会话正忙"拒掉（L3 L19：离线发 2 条，恢复后只到第 1 条）。之后的条目按忙时走 steer / follow_up（扩展空闲时照常直接投递）
    let startedTurn = false
    try {
      for (;;) {
        const roomId = roomRef.current
        if (!roomId || lazySessionRef.current || sendOffline()) return
        const storage = outboxStorage()
        const owner = outboxOwnerRef.current
        const entry: OutboxEntry | null = nextReplay(storage ? loadOutbox(storage) : outboxRef.current, roomId)
        if (!entry) return
        const claimed = commitOutbox({ type: "replay", roomId, cid: entry.cid, owner })
        // 认领必须落在本标签页名下：别的标签页同一窗口先认领（写入覆盖）时本页不再发同一条
        if (!claimed || !outboxClaimedBy(claimed, roomId, entry.cid, owner)) return
        // 再回读一次共享存储：另一个标签页刚刚覆盖了认领（仍能看到这条 replaying）就放弃，
        // 把跨标签页的重复窗口缩到"两次写之间"这一极窄区间；写失败（读不到条目）仍按本页认领继续。
        if (storage) {
          const persisted = loadOutbox(storage)
          const storedEntry = outboxOf(persisted, roomId).find((item) => item.cid === entry.cid)
          if (storedEntry && !outboxClaimedBy(persisted, roomId, entry.cid, owner)) return
        }
        noteLocalEchoCid(entry.cid)
        dispatch({ type: "echo", text: entry.text, cid: entry.cid })
        const plan = deliveryPlan(sendModeRef.current, busyRef.current || startedTurn)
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
          if (confirmable) commitOutbox({ type: "handoff", roomId, cid: entry.cid, at: Date.now(), owner })
          else commitOutbox({ type: "sent", roomId, cid: entry.cid, owner })
        } catch (error) {
          const code = errorCode(error)
          if (OUTBOX_REQUEUE_CODES.has(code)) {
            // 没送到 pi：原样放回队首，等连接 / 设备状态变化后再回放
            commitOutbox({ type: "requeue", roomId, cid: entry.cid, owner })
            dispatch({ type: "send-failed", cid: entry.cid, error: "", drop: true })
            outboxHoldRef.current = true
            return
          }
          const message = error instanceof Error ? error.message : "发送失败"
          commitOutbox({ type: "fail", roomId, cid: entry.cid, error: message, unknown: code === "result_unknown" || code === "closed", owner })
          dispatch({ type: "send-failed", cid: entry.cid, error: message, drop: false })
        }
      }
    } finally {
      replayingOutboxRef.current = false
    }
  }, [channel, commitOutbox, dispatch, noteLocalEchoCid, sendOffline])
  // 连接、房间、设备、浏览器联网任一变化：解除暂停（effect 按声明顺序执行，先于下面的回放）
  useEffect(() => {
    outboxHoldRef.current = false
  }, [authed, online, roomId, devices, selectedDeviceId, deviceMode, browserOnline, lazySession])
  useEffect(() => {
    void replayOutbox()
  }, [authed, online, roomId, devices, selectedDeviceId, deviceMode, browserOnline, lazySession, outboxState, replayOutbox])
  /**
   * B-3 确认巡查：awaiting 条目超过确认上限仍没等到设备确认（设备进程没了、
   * 确认帧丢了）→ 转 failed（结果未知），正文保留在 outbox 里让用户决定重试，
   * 不让它永远挂在"等待处理"里冒充已送达。迟到的 delivered 仍会把它清掉
   * （reducer 的 delivered 对 failed 也落定）。
   */
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now()
      for (const [room, list] of Object.entries(outboxRef.current.byRoom)) {
        for (const entry of list) {
          if (entry.status !== "awaiting") continue
          if (now - (entry.handedAt ?? entry.at) < OUTBOX_DELIVERY_CONFIRM_MS) continue
          commitOutbox({
            type: "confirm-timeout",
            roomId: room,
            cid: entry.cid,
            error: DELIVERY_CONFIRM_TIMEOUT_COPY,
          })
        }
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
            dispatch({ type: "send-failed", cid, error: DELIVERY_CONFIRM_TIMEOUT_COPY, drop: false })
          }
        }
      }
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [commitOutbox, dispatch])

  /** 排队面板"取消"：queued / failed 可取消，正在发的不能 */
  const outboxCancel = useCallback((cid: string) => {
    const roomId = roomRef.current
    if (!roomId) return
    const next = commitOutbox({ type: "cancel", roomId, cid })
    if (next && !outboxOf(next, roomId).some((entry) => entry.cid === cid)) dropFailedBubble(cid)
  }, [commitOutbox, dropFailedBubble])
  /** 排队面板"重试"：failed → queued，换新 cid + dedupeKey（等同重新发一条），可发时立即回放 */
  const outboxRetry = useCallback((cid: string) => {
    const roomId = roomRef.current
    if (!roomId) return
    const next = commitOutbox({ type: "retry", roomId, cid, nextCid: newCid(), nextDedupeKey: newDedupeKey() })
    if (next && !outboxOf(next, roomId).some((entry) => entry.cid === cid)) dropFailedBubble(cid)
  }, [commitOutbox, dropFailedBubble])
  const outbox = useMemo(() => outboxOf(outboxState, roomId), [outboxState, roomId])

  const abort = useCallback(async () => {
    if (!roomRef.current) return
    // 主动中断不是“助手回合完成”：锁掉本次完成信号，等下一轮 agent_start 再解锁
    turnActiveRef.current = false
    turnEmittedRef.current = true
    turnErrorRef.current = false
    stopRequestedRef.current = true
    setBusy(false)
    setActivity("")
    try {
      await commandSendRef.current("abort")
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      const code = errorCode(error)
      // 旧扩展没有 abort 命令：退回 relay 的 abort 帧（中断是幂等的）。
      // 认错误码；只有不带错误码的旧 relay 才按文案认
      if (code === "unknown_command" || (!hasCap(serverRef.current, "err.v4") && /未知命令/.test(message))) {
        void channel.raw({ type: "abort", room: roomRef.current }).catch(() => {})
        return
      }
      if (message && code !== "no_room") setNotice({ text: message, tone: "bad" })
    }
  }, [channel])

  /**
   * fork 之后把分叉消息放回输入框。
   * originRoom 是发起命令时的房间：
   *  - 新房已经抢先订阅完成（roomRef 已变）→ 直接写草稿；
   *  - 还没订阅 → 先挂起，等 subscribe 清空旧草稿后按新房间草稿补上。
   * 这样命令回包和 room_list 无论谁先到，都不会把回填内容清掉。
   * notice 跟着回填一起出现；room_list 随后还会写“已切换到…”，所以订阅路径要等这一轮结束再压一次。
   */
  const restoreDraftAfterSwitch = useCallback((originRoom: string, text: string, notice = "", targetRoomId?: string) => {
    if (!text) return
    const show = () => {
      if (notice) setNotice({ text: notice, tone: "warn" })
    }
    if (roomRef.current !== originRoom) {
      if (!targetRoomId || roomRef.current === targetRoomId) {
        setDraft(text)
        show()
        return
      }
    }
    pendingBackfillRef.current = { text, notice, targetRoomId }
  }, [])

  const runDeviceCommand = useCallback(async (deviceId: string, command: string, args?: Record<string, unknown>) => {
    const harness = command === "harness_start"
    const timeout = harness ? HARNESS_START_TIMEOUT_MS : DEVICE_COMMAND_TIMEOUT_MS
    const lost = harness ? COPY.requestTimeout : "命令没有回应"
    const data = await channel.deviceCommand(deviceId, command, args, timeout, lost)
    if (command === "get_available_models") recordDeviceModels(deviceId, data)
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
        if (!authedRef.current) throw new RelayError("offline", "连接已断开，稍后再试")
        if (rosterActive({ deviceMode: deviceModeRef.current, devices: devicesRef.current, rooms: roomsRef.current })) {
          const lazyDevice = devicesRef.current.find((item) => item.id === lazy.deviceId)
          if (!lazyDevice?.online) throw new RelayError("device_offline", COPY.deviceOffline)
        }
        if (command === "get_available_models") {
          return runDeviceCommand(lazy.deviceId, "get_available_models", args)
        }
        if (command === "get_available_thinking_levels") {
          if (lazyCatalogRef.current?.deviceId !== lazy.deviceId) {
            await runDeviceCommand(lazy.deviceId, "get_available_models")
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
          if (!provider || !modelId) throw new RelayError("bad_args", "set_model 需要 provider 与 modelId")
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
        if (!level) throw new RelayError("bad_args", "set_thinking_level 需要 level")
        lazyPendingModelRef.current = stageLazyThinking(lazyPendingModelRef.current, lazy.id, level)
        thinkingLevelRef.current = level
        setThinkingLevel(level)
        return { ok: true, staged: true, level }
      }
      throw new RelayError("not_loaded", "先发送一条消息载入这个会话")
    }
    if (rosterActive({ deviceMode: deviceModeRef.current, devices: devicesRef.current, rooms: roomsRef.current })) {
      const targetDeviceId = pinnedRoomId
        ? (roomsRef.current.find((item) => item.id === pinnedRoomId)?.deviceId ?? selectedDeviceRef.current)
        : selectedDeviceRef.current
      const device = devicesRef.current.find((item) => item.id === targetDeviceId)
      if (!device?.online) throw new RelayError("device_offline", COPY.deviceOffline)
    }
    const effectiveRoomId = pinnedRoomId || roomRef.current
    if (!effectiveRoomId) throw new RelayError("no_room", "先选一个会话")
    if ((!pinnedRoomId || roomRef.current === pinnedRoomId) && !onlineRef.current) {
      throw new RelayError("room_offline", "这个会话已结束，无法执行")
    }
    // 预期目标只对"会换房间"的命令有效，且必须在前置校验通过之后记录：
    // delete_session 也带 sessionPath，提前记下会让 clearRoom 守卫长期失效、界面卡在"正在切换会话…"
    if (switchesRoom) {
      expectedRoomId.current = null
      expectedSessionFile.current =
        args && typeof args.sessionPath === "string" ? String(args.sessionPath).replace(/\\/g, "/") : null
      const ticket = ++switchTicketRef.current
      pendingSwitchRef.current = true
      window.setTimeout(() => {
        if (switchTicketRef.current === ticket) pendingSwitchRef.current = false
      }, 20000)
    }
    // 超时不再由前端猜：relay 受理时回 command_accepted.timeoutMs（compact/regenerate 等长命令更长），
    // 命令通道按它重设计时器；丢包重发凭 dedupeKey 在 relay 侧合并/回放，不会重复执行。
    const lostMessage = lostMessageFor(command)
    let data: unknown
    try {
      data = await channel.command(effectiveRoomId, command, args, lostMessage)
    } catch (error) {
      // 没等到回应、断线后取不回结果：命令可能已经执行，切换类命令的预期目标要留着
      const unknownOutcome = errorCode(error) === "result_unknown"
      if (switchesRoom && !unknownOutcome) {
        pendingSwitchRef.current = false
        expectedSessionFile.current = null
        expectedRoomId.current = null
      }
      if (command === "navigate_tree" && !unknownOutcome) {
        expectedSessionFile.current = null
        expectedRoomId.current = null
      }
      throw error
    }
    if (switchesRoom) {
      const res = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null
      if (res?.cancelled === true) {
        pendingSwitchRef.current = false
        expectedSessionFile.current = null
        expectedRoomId.current = null
      } else if (res) {
        const nextFile = typeof res.sessionFile === "string" && res.sessionFile ? res.sessionFile.replace(/\\/g, "/") : ""
        const nextRoomId = typeof res.sessionId === "string" && res.sessionId ? res.sessionId.trim() : ""
        if (nextFile) expectedSessionFile.current = nextFile
        if (nextRoomId) {
          if (roomRef.current === nextRoomId) {
            expectedRoomId.current = null
            pendingSwitchRef.current = false
          } else {
            expectedRoomId.current = nextRoomId
            const targetRoom = roomsRef.current.find((room) => room.online && room.id === nextRoomId)
            if (targetRoom) completeRoomSwitch(targetRoom)
          }
        }
      }
    }
    applyCommandModelResult(command, data, effectiveRoomId)
    if (command === "delete_session" || command === "fork" || command === "clone" || command === "switch_session") {
      const deviceId = selectedDeviceRef.current
      if (deviceId) loadSessionsRef.current(deviceId)
    }
    if ((command === "set_session_name" || command === "get_state") && data && typeof data === "object") {
      const name = command === "set_session_name" ? args?.name : (data as { sessionName?: unknown }).sessionName
      if (typeof name === "string" && name) {
        setRooms((list) => list.map((room) => (room.id === roomRef.current ? { ...room, label: name, name } : room)))
      }
    }
    return data
  }, [channel, completeRoomSwitch, runDeviceCommand])

  useEffect(() => {
    commandSendRef.current = runCommand
  }, [runCommand])

  /** 把一份完整的 remote_queue_state / queue_get 结果落到本地，并同步乐观气泡的正文。
   *  事件与命令回包同源；重复应用是幂等的。 */
  const applyRemoteQueueSnapshot = useCallback((next: RemoteQueueState) => {
    remoteQueueRef.current = next
    setRemoteQueueState(next)
    // queue_get 回包同样只在命中本页乐观气泡时才需要进 reducer（避免全表扫转录）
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

  /** queue_edit：只改 pending 的正文，扩展侧保 id/段位/图片/位次。
   *  baseHash（C-8）：编辑开始时的全文指纹，带上后扩展比对现值，不符回 queue_conflict
   *  而不是无声覆盖他端的修改；不带（老卡片/无指纹）则不校验。 */
  const queueEdit = useCallback(async (id: string, text: string, baseHash?: string) => {
    const target = String(id || "").trim()
    if (!target) throw new RelayError("bad_args", "待发消息 id 为空")
    if (!String(text || "").trim()) throw new RelayError("bad_args", "待发消息不能为空")
    return runCommand("queue_edit", { id: target, text, ...(baseHash ? { baseHash } : {}) })
  }, [runCommand])

  /** 切换选择/设备/主动放弃时调用：队列立刻作废，旧启动即使完成也不自动打开、不发送。 */
  const cancelLazySend = useCallback((_restore = false) => {
    const current = lazySendRef.current
    if (!current) return
    clearLazyTimers()
    setLazySend(stepLazySend(current, { type: "cancelled" }).send)
    suppressStartedRoom(`${current.deviceId}:${current.sessionId}`)
    // 用户主动切走：这次启动还没提交消息，连 pending/arming 一起清掉，别在列表里留一个幽灵“启动中”。
    // 已经进入 sending 的命令不能撤回，交给命令通道自己结案。
    if (current.phase !== "sending") clearPendingRef.current(current.deviceId)
  }, [clearLazyTimers, setLazySend, suppressStartedRoom])

  /** 启动/等待失败：只把失败留在气泡里，不把正文/图回写输入框（第 5 章 5.2.4）。 */
  const failLazySend = useCallback((error: string, _restore = true) => {
    const current = lazySendRef.current
    if (!current) return
    clearLazyTimers()
    setLazySend(stepLazySend(current, { type: "failed" }).send)
    // 房间可能过一会儿才起来：别让它弹回主区
    suppressStartedRoom(`${current.deviceId}:${current.sessionId}`)
    if (current.phase !== "sending" && lazyAcceptedRef.current === current.token) clearPendingRef.current(current.deviceId)
    if (current.cid) dispatch({ type: "send-failed", cid: current.cid, error: error || "发送失败", drop: false })
    // 启动/等待失败时消息可能还没进会话；错误不能静默消失。发送命令本身的失败仍只留气泡。
    if (error && current.phase !== "sending") setNotice({ text: error, tone: "bad" })
  }, [clearLazyTimers, setLazySend, dispatch, suppressStartedRoom])

  useEffect(() => {
    failLazySendRef.current = failLazySend
    cancelLazySendRef.current = cancelLazySend
  }, [failLazySend, cancelLazySend])

  /** 点选未载入的会话：只换本地选择，不调用 harness_start、不订阅。 */
  const selectListedSession = useCallback((row: ListedSession | SessionRecordInput) => {
    if (!row?.id) return
    const targetDeviceId =
      "deviceId" in row && typeof row.deviceId === "string" && row.deviceId ? row.deviceId : selectedDeviceRef.current
    const device =
      devicesRef.current.find((item) => item.id === targetDeviceId) ??
      devicesRef.current.find((item) => item.id === selectedDeviceRef.current)
    if (!device?.online) {
      setNotice({ text: COPY.deviceOffline, tone: "bad" })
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
    if (lazyPendingModelRef.current?.sessionId !== row.id) lazyPendingModelRef.current = null
    const known = (sessionsByDeviceRef.current[device.id] ?? []).find((s) => s.id === row.id)
    const listed = buildListedSession(row, known)
    const selection: LazySelection = { ...listed, deviceId: device.id }
    setLazySelection(selection)
    setSelectionNonce((n) => n + 1)
    // 从真实房间切走：先退订，别让旧房间的事件继续进 onmessage
    const ws = wsRef.current
    if (roomRef.current && ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "unsubscribe" })) } catch {}
    }
    roomRef.current = ""
    syncRef.current = emptySync()
    lastRoomRef.current = ""
    expectedSessionFile.current = null
    expectedRoomId.current = null
    pendingSwitchRef.current = false
    safeStore.session.remove("pi_room")
    setRoomId(row.id)
    // 合成房间的 online：让输入条可用；真正的 device.online 由 composerGate 再校验一次
    onlineRef.current = true
    setOnline(true)
    setRoomDown(false)
    setBusy(false)
    busyRef.current = false
    setActivity("")
    setSnapshotPending(false)
    seedSessionModel(row.id, device.id, { rowHint: selection, fetchIfMissing: true })
    setQueue({ steering: [], followUp: [] })
    remoteQueueRef.current = emptyRemoteQueue()
    setRemoteQueueState(remoteQueueRef.current)
    setTaskList([])
    // 只点选未载入的会话也是一次换房：上一条房间的终端/子智能体条目不能跟着走。
    resetTerminals()
    setAgentState([])
    setUiPrompt(null)
    setDialogs([])
    setExtStatus(null)
    resetTurn()
    setTurnEnd(null)
    // B-2：点选未载入会话同样是换房，旧房的拒绝回执不清会跟着走
    setDialogReceipts([])
    setNotice(null)
    setUsage(null)
    // 草稿落盘（P3-3）：点选未载入会话也是一次换房——旧房先存、目标会话恢复自己的落盘草稿。
    persistDraftNow()
    draftOwnerRef.current = row.id
    draftHydratedRef.current = true
    setDraft(readRoomDraft(row.id))
    clearPendingImages()
    clearPendingFiles()
    resetSendState()
    dispatch({ type: "reset" })
  }, [cancelLazySend, clearLazyTimers, clearPendingFiles, clearPendingImages, resetSendState, seedSessionModel, setLazySelection, dispatch, resetTerminals])

  const selectRoom = useCallback((id: string) => {
    // 点“未载入会话”的合成 tab/行时不要把它当成真实房间去订阅
    if (lazySessionRef.current?.id === id) return
    if (id !== expectedRoomId.current) {
      expectedRoomId.current = null
      expectedSessionFile.current = null
      pendingSwitchRef.current = false
    }
    subscribeRef.current(id, true)
  }, [])

  /** P9 C（spec §5.5）：列一台设备允许浏览范围内的子文件夹（命令 list_dirs，attach 声明 fs.browse 才支持）。
   *  只返回目录名和路径，不返回文件、也不传文件内容。不带 path 时用第一个浏览根目录（默认是设备用户的家目录）；
   *  回包按协议清洗（只收非空 name/path，最多 500 条）。旧 attach 会回 device_update_required。 */
  const listDirs = useCallback(async (deviceId: string, path?: string, showHidden?: boolean): Promise<DirListResult> => {
    if (!authedRef.current) throw new RelayError("offline", "连接已断开，稍后再试")
    const args: Record<string, unknown> = {}
    if (path) args.path = path
    if (showHidden === true) args.showHidden = true
    const result = parseDirList(await runDeviceCommand(deviceId, "list_dirs", args))
    if (!result.path) throw new RelayError("bad_reply", "设备没有返回目录内容")
    return result
  }, [runDeviceCommand])

  /** 未载入会话的文件级操作只走设备名册（需要 deviceId + 路径）；旧 relay 没有这条通道。 */
  const requireFileDevice = useCallback((): string => {
    if (!deviceModeRef.current) throw new RelayError("unsupported", "当前服务端不支持未载入会话的文件操作（需要设备名册）")
    // 这里看“连接是否已认证”，不是当前房间是否在线：未载入会话本来就没有房间。
    if (!authedRef.current) throw new RelayError("offline", "连接已断开，稍后再试")
    const deviceId = selectedDeviceRef.current
    if (!deviceId) throw new RelayError("no_device", COPY.noDevice)
    const device = devicesRef.current.find((item) => item.id === deviceId)
    if (!device?.online) throw new RelayError("device_offline", COPY.deviceOffline)
    return deviceId
  }, [])

  /** 把扩展回包里的 session 行立刻并进清单（manifest 到达前也能看到改名/冷 fork 的结果）。 */
  const upsertSessionRow = useCallback((deviceId: string, row: SessionEntry | null) => {
    if (!row) return
    // B1：写文件类命令（改名 / 冷 fork）的回包也可能晚于 purge 落地；已 purge 的会话不写回清单
    if (purgedIdsOf(purgedSessionsRef.current, deviceId)?.has(row.id)) return
    setSessionsByDevice((prev) => ({ ...prev, [deviceId]: upsertSortedSessionRow(prev[deviceId], row) }))
  }, [])

  // 扩展会在写文件后立刻发增量 manifest；稍后补拉一次，让 relay 索引与前端清单完全对齐。
  const refreshSessionsSoon = useCallback((deviceId: string) => {
    const timer = window.setTimeout(() => {
      sessionRefreshTimersRef.current.delete(timer)
      if (selectedDeviceRef.current === deviceId) loadSessionsRef.current(deviceId)
    }, 800)
    sessionRefreshTimersRef.current.add(timer)
  }, [])

  const { deleteSessionFile, hideSession } = useRelaySessionOps({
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
   * 删除会话（P9 B，F-R7）：relay 有 session.purge 能力时走设备级 delete_session——设备确认删除
   * 成功后 relay 清掉全部副本并广播 session_removed，本页的清单 / 名册 / 正文缓存由那个帧改，
   * 这里不手删、也不写 localStorage 隐藏表（D6）。旧 relay / 没有该能力时退回 R25 的
   * deleteSessionFile（同目录在线房间 + 本地隐藏表），行为不变。
   * 设备级命令的等待上限用 DEVICE_COMMAND_TIMEOUT_MS（relay 受理后按它自己的 timeoutMs 重计时）。
   */
  const deleteSession = useCallback(
    async ({ deviceId, sessionId, sessionPath, roomId }: { deviceId: string; sessionId: string; sessionPath: string; roomId: string }) => {
      const id = typeof sessionId === "string" ? sessionId.trim() : ""
      if (!id) throw new RelayError("bad_args", "缺少会话 id")
      if (!authedRef.current) throw new RelayError("offline", "连接已断开，稍后再试")
      if (hasCap(serverRef.current, "session.purge")) {
        const target = typeof deviceId === "string" ? deviceId.trim() : ""
        if (!target) throw new RelayError("bad_args", "缺少设备 id")
        const data = await channel.deviceCommand(target, "delete_session", { sessionId: id }, DEVICE_COMMAND_TIMEOUT_MS, COPY.requestTimeout)
        // data = { status: "deleted" | "already_deleted", method: "trash" | "unlink" | null }
        return (data && typeof data === "object" ? data : {}) as { status?: string; method?: string | null }
      }
      await deleteSessionFile({ sessionId: id, sessionPath, roomId })
      return { status: "deleted", method: null } as { status?: string; method?: string | null }
    },
    [channel, deleteSessionFile],
  )

  /** 未载入会话改名：直接追加目标 .jsonl 的 session_info，不要求先载入。 */
  const renameSessionFile = useCallback(async (sessionPath: string, name: string) => {
    const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
    const next = typeof name === "string" ? name.trim() : ""
    if (!target) throw new RelayError("bad_args", "缺少会话路径")
    if (!next) throw new RelayError("bad_args", "会话名不能为空")
    const deviceId = requireFileDevice()
    const data = await runDeviceCommand(deviceId, "rename_session_file", { sessionPath: target, name: next })
    const { actual, changedId, row } = parseRenameFileReply(data, next)
    if (row) upsertSessionRow(deviceId, { ...row, name: actual })
    else {
      setSessionsByDevice((prev) => {
        const list = prev[deviceId]
        if (!list) return prev
        const platform = devicePlatformOf(devicesRef.current, deviceId)
        return { ...prev, [deviceId]: applySessionRenameToList(list, changedId, target, actual, platform, Date.now()) }
      })
    }
    setRooms((list) => list.map((room) => (room.id === changedId ? { ...room, label: actual, name: actual } : room)))
    refreshSessionsSoon(deviceId)
    return data
  }, [refreshSessionsSoon, requireFileDevice, runDeviceCommand, upsertSessionRow])

  /** 未载入会话导出：直接读目标文件，返回完整 JSONL/文本（超限由扩展报明确错误）。 */
  const exportSessionFile = useCallback(async (sessionPath: string, format: "text" | "jsonl" = "text") => {
    const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
    if (!target) throw new RelayError("bad_args", "缺少会话路径")
    const deviceId = requireFileDevice()
    return runDeviceCommand(deviceId, "export_session_file", { sessionPath: target, format })
  }, [requireFileDevice, runDeviceCommand])

  /** 冷 fork：本机无头打开目标文件并落一个新会话，不启动 pi 进程。 */
  const forkSessionFile = useCallback(async (sessionPath: string, options?: { entryId?: string; position?: "at" | "before" }) => {
    const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
    if (!target) throw new RelayError("bad_args", "缺少会话路径")
    const deviceId = requireFileDevice()
    const data =
      options && (options.entryId || options.position)
        ? await runDeviceCommand(deviceId, "fork_session_file", { sessionPath: target, ...options })
        : await runDeviceCommand(deviceId, "fork_session_file", { sessionPath: target })
    const rec = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
    upsertSessionRow(deviceId, sessionFileRow(rec.session))
    refreshSessionsSoon(deviceId)
    return data
  }, [refreshSessionsSoon, requireFileDevice, runDeviceCommand, upsertSessionRow])

  /** 会话正文搜索（R4-2）：只读命令，宿主侧扫会话 .jsonl 正文；回包交呈现层归一。
   *  离线 / 无活动会话 / 超时等失败由 relay 与命令通道带协议码上抛，UI 按码分诚实态呈现。
   *  F-R6 → P8 8.1b：扩展只扫回答它的那个 pi 所在项目的会话目录（pi 的会话目录按 cwd 分），按 deviceId 寻址时 relay
   *  只交给这台设备最后上线的那个房间。所以选中设备的在线房间每个 cwd 选一个，按房间并发发命令，回包按会话文件路径
   *  合并去重；有房间超时或失败时页上带 unanswered（部分结果），全部失败按第一个失败报错（relay/bodySearch.ts）。
   *  连接没认证或这台设备没有在线房间时，才按设备寻址（原来的退路）。 */
  const searchSessionBodies = useCallback(
    async (query: string) => {
      const deviceId = selectedDeviceRef.current
      if (!deviceId) throw new RelayError("no_device", COPY.noDevice)
      const platform = devicePlatformOf(devicesRef.current, deviceId)
      const targets = bodySearchTargetsOf(deviceId, authedRef.current ? roomsRef.current : [], roomRef.current, platform)
      const roomTargets = targets.flatMap((target) => (target.kind === "room" ? [target] : []))
      if (!roomTargets.length) return runDeviceCommand(deviceId, "search_session_bodies", { query })
      const settled = await Promise.allSettled(
        roomTargets.map((target) => channel.command(target.roomId, "search_session_bodies", { query }, "命令没有回应")),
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

  /**
   * get_file（P1 §10）：按当前会话 cwd 解析相对路径，回包原样交给 FileViewer 归约。
   * 空路径在本地直接拒绝，绝不发一个“读目录”的请求；不提供列目录 API。
   */
  /** P11：上行移动导航偏好（prefs-sync additive，只发 mobileNav 单字段；旧 relay / 未认证时返回 false 不影响本地）。 */
  const pushMobileNav = useCallback((mode: PiMobileNavMode): boolean => {
    if (mode !== "list" && mode !== "drawer") return false
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || !authedRef.current) return false
    const caps = serverRef.current && serverRef.current.caps
    if (Array.isArray(caps) && caps.length > 0 && !caps.includes("prefs.sync")) return false
    try {
      ws.send(JSON.stringify({ type: "prefs_set", subset: { mobileNav: mode } }))
      return true
    } catch {
      return false
    }
  }, [])

  /** P10 使用活动：向 relay 请求某设备的 usage.activity.v1 快照（无连接/超时/旧 relay 回诚实空态）。 */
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
    if (!target) throw new RelayError("path_required", "请输入文件路径")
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
   * get_image（按需补拉 omit 图片）：entryId + blockIndex 必须来自投影/历史，缺一个就在本地拒绝，
   * 不按消息内容猜位置。后端会绕过 128KB 降级读原图；超单帧上限时回 compressed 占位。
   */
  const getImage = useCallback(async (entryId: string, blockIndex: number) => {
    const id = typeof entryId === "string" ? entryId.trim() : ""
    if (!id) throw new RelayError("bad_args", "缺少图片定位信息（entryId）")
    if (!Number.isInteger(blockIndex) || blockIndex < 0) throw new RelayError("bad_args", "图片位置无效（blockIndex）")
    return runCommand("get_image", { entryId: id, blockIndex })
  }, [runCommand])

  // Lightbox 不经过 props 链拿 relay：注册当前会话的按需加载通道，卸载/换 relay 时注销。
  useEffect(() => {
    return setRemoteImageLoader((ref) => getImage(ref.entryId, ref.blockIndex))
  }, [getImage])

  /**
   * 历史补拉（R2-5 / P3-7）：沿活动分支往旧翻一页，前置并入转录。
   * 游标对齐（history.ts 头注）：get_entries 的 since 是向新语义，撑不起往旧翻页，
   * 改走 limit 尾窗 + parentId 分支链 + 指纹首锚；协议 / 扩展 / relay 零改动。
   * 客户端窗口缓存（UI·relay 中-5）：已下载的条目按 entryId/下标复用，缓存覆盖目标窗口时
   * 零请求切页；真要补拉时向前多留一段 margin，「加载更早」不再每页重下已加载的全部条目。
   * 在途去重（连点不重复发）；全量快照落地会让在飞结果作废；补拉只动转录头部，
   * 补拉期间到达的实时消息照常落尾、不乱序。返回 true = 本页已并入
   * （parts 据此扩渲染窗并锚定滚动位置）。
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
    /** 客户端窗口缓存：只对当前房间有效；换房/全量快照时已由别处清空。 */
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

      // 以游标切页；本窗切不出可见条目就扩窗重切，直到切出、到根、或扩到上限接受现状
      let window = HISTORY_WINDOW_START
      let cacheRetried = false
      for (let round = 0; round < 7; round += 1) {
        if (!chain) {
          const fromIndex = Math.max(0, cursor.index - window)
          // 主路径：缓存已覆盖目标起点 → 零请求直接从本地窗口切页。
          let win = historyCacheCovers(cache, fromIndex) ? historyWindowFrom(cache, fromIndex) : null
          if (!win) {
            // 只补缓存盖不住的那一段；向前多留 margin，让接下来几页继续命中缓存。
            const targetStart = Math.max(0, fromIndex - HISTORY_CACHE_FETCH_MARGIN)
            const knownTotal = cache?.total ?? 0
            const first = await fetchWindow(Math.max(1, knownTotal - targetStart))
            if (!alive()) return false
            remember(first)
            // 请求期间会话又长了（total 变大）：第一次按旧 total 算的 limit 可能够不到目标起点，按新 total 补一次。
            if (cache && cache.startIndex > targetStart && cache.total > knownTotal) {
              const grown = await fetchWindow(Math.max(1, cache.total - targetStart))
              if (!alive()) return false
              remember(grown)
            }
            win = historyWindowFrom(cache, historyCacheCovers(cache, targetStart) ? fromIndex : targetStart)
          }
          if (!win) throw new RelayError("bad_args", "历史窗口读取失败，重开会话后再试")
          chain = chainInWindow(win, cursor.entryId)
          if (!chain.length) {
            if (cache && !cacheRetried) {
              // 窗口缓存可能来自被重写前的分支（或体积超限被缩窗）：丢缓存按网络窗口重试一次。
              cacheRetried = true
              cache = null
              historyCacheRef.current = null
              continue
            }
            throw new RelayError("bad_args", "历史游标已失效（会话可能被重写），重开会话后再试")
          }
        }
        const slice = slicePageBefore(chain, cursor.entryId, HISTORY_PAGE_MESSAGES)
        if (slice.messages.length) {
          dispatch({ type: "prepend", messages: slice.messages })
          if (slice.oldest) historyCursorRef.current = { entryId: slice.oldest.id, index: slice.oldest.index }
          const cur = historyRef.current
          applyHistory({ status: slice.reachedRoot ? "done" : "more", error: "", truncated: true, loads: cur.loads + 1, lastAdded: slice.messages.length })
          return true
        }
        if (slice.reachedRoot) {
          applyHistory({ status: "done", error: "", truncated: true })
          return false
        }
        chain = null
        window *= 2
        if (window > HISTORY_WINDOW_MAX) {
          // 扩到上限仍切不出：不假装到底，游标未动、数据不丢，入口保留让用户再点
          applyHistory({ status: "more", error: "", truncated: true })
          return false
        }
      }
      applyHistory({ status: "more", error: "", truncated: true })
      return false
    } catch (error) {
      if (alive()) {
        applyHistory({ status: "error", error: error instanceof Error ? error.message : "加载更早的历史失败", truncated: true })
      }
      return false
    } finally {
      historyFlightRef.current = false
    }
  }, [dispatch, runCommand])

  /**
   * get_host_diag（P1 §11）：本机版本 / attach / 最近错误 / 日志尾部；只透传，前端不补字段。
   * 名册模式下按设备级命令发送（relay 允许没有活动会话时直接问设备）；旧 relay 仍走房间命令。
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
    // 换设备前取消还没发出去的队列：草稿/图片本来就该跟着设备清掉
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
      // 换设备也清草稿和图：输入条里留着上一台机器的半句话很容易发错
      setDraft("")
      clearPendingImages()
      clearPendingFiles()
    }
  }, [clearPendingFiles, clearPendingImages])

  const openLazyRoom = useCallback((roomId: string) => {
    const selection = lazySessionRef.current
    const send = lazySendRef.current
    if (!selection || !send || selection.id !== roomId || send.sessionId !== roomId) return false
    // 队列留着：真正发送由 subscribed/snapshot 触发；这里只把页面切到真实房间
    setLazySelection(null)
    setSelectionNonce((n) => n + 1)
    subscribeRef.current(roomId, true)
    return true
  }, [setLazySelection])

  useEffect(() => {
    openLazyRoomRef.current = openLazyRoom
  }, [openLazyRoom])

  /** 返回启动结果：enableSession 忽略；createSession 交给新建会话页（alreadyRunning = 同目录已有会话、已切过去）；惰性发送靠它区分“受理并等待”与“真实失败”。 */
  const beginHarness = useCallback(async (kind: PendingStart["kind"], key: string, args: Record<string, unknown>): Promise<{ ok: true; roomId?: string; alreadyRunning?: boolean } | { ok: false; error: string }> => {
    const deviceId = selectedDeviceRef.current
    if (!deviceId || !key) return { ok: false, error: "先选一台设备" }
    const device = devicesRef.current.find((item) => item.id === deviceId)
    if (!device?.online) {
      setNotice({ text: COPY.deviceOffline, tone: "bad" })
      return { ok: false, error: COPY.deviceOffline }
    }
    // P9 C（spec §5.1.4）：新建会话的目录允许范围 = 白名单 projects ∪ 浏览根目录 browseRoots。
    // 这里原来只查 cwdInProjects，会把「在这台 Mac 上浏览到的新文件夹」在建会话时打回「该目录不在允许列表」。
    if (kind === "cwd" && !folderAllowed(device, key)) {
      setNotice({ text: COPY.cwdNotAllowed, tone: "bad" })
      return { ok: false, error: COPY.cwdNotAllowed }
    }
    if (pendingWatchRef.current[deviceId] || armingRef.current[deviceId]) {
      return { ok: false, error: "已有会话正在启动，请稍候" }
    }
    // 队列目标优先用 openLazyRoom（保留发送队列）；否则走普通打开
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
    const watch = { kind, key, at, seen: new Set(roomsRef.current.map((room) => room.id)) }
    armingRef.current[deviceId] = watch
    setCommandInFlight((prev) => ({ ...prev, [deviceId]: at }))
    try {
      const data = (await runDeviceCommand(deviceId, "harness_start", args)) as { status?: string; roomId?: string } | null
      if (resolvedArmingAt.current.has(at)) {
        resolvedArmingAt.current.delete(at)
        setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
        return { ok: true, roomId: kind === "session" ? key : undefined }
      }
      if (data?.status === "already_running") {
        if (armingRef.current[deviceId]?.at === at) delete armingRef.current[deviceId]
        setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
        if (data.roomId) {
          openStarted(String(data.roomId))
          // 按目录新建却撞上已有会话：必须说明“已切到旧会话”，否则 UI 静默回旧会话，
          // 用户会以为新建成功，把下一条消息发进旧会话。按 sessionId 打开时保持原行为。
          if (kind === "cwd") {
            setNotice({ text: "这个目录已有会话在运行，已切换到它；要新建会话请选择其他允许目录。", tone: "warn" })
          }
          return { ok: true, roomId: String(data.roomId), alreadyRunning: true }
        }
        setNotice({ text: "这个会话已经在运行", tone: "warn" })
        return { ok: false, error: "这个会话已经在运行，但没有找到可打开的房间" }
      }
      if (armingRef.current[deviceId]?.at !== at) return { ok: false, error: "启动已取消" }
      pendingWatchRef.current[deviceId] = watch
      delete armingRef.current[deviceId]
      setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
      const existing = findStartedRoom(watch, deviceId, roomsRef.current, devicePlatformOf(devicesRef.current, deviceId))
      if (existing) {
        delete pendingWatchRef.current[deviceId]
        openStarted(existing.id)
        return { ok: true, roomId: existing.id }
      }
      setPendingStarts((prev) => ({ ...prev, [deviceId]: { kind, key, at } }))
      return { ok: true }
    } catch (error) {
      if (armingRef.current[deviceId]?.at === at) delete armingRef.current[deviceId]
      // 房间已找到过（room_list 把它结案了）但随后 ack 报错：这个 at 还挂在 resolvedArmingAt 里，
      // 不清掉会和下次同毫秒的 at 撞上，让那次被误判为"已结案"而永不订阅
      resolvedArmingAt.current.delete(at)
      delete pendingWatchRef.current[deviceId]
      setCommandInFlight((prev) => omitRecordKeyWhen(prev, deviceId, (v) => v === at))
      setPendingStarts((prev) => omitRecordKeyWhen(prev, deviceId, (entry) => entry?.at === at))
      const message = deviceErrorText(error)
      setNotice({ text: message, tone: "bad" })
      return { ok: false, error: message }
    }
  }, [openLazyRoom, runDeviceCommand, selectRoom, setLazySelection])

  const flushLazySend = useCallback(async (token: number) => {
    const send = lazySendRef.current
    if (!send || send.token !== token || send.phase !== "sending") return
    // 同一次发送只提交一次：room_list / subscribed / snapshot 会重复通知
    if (lazySubmitRef.current === token) return
    if (roomRef.current !== send.sessionId) return
    const device = devicesRef.current.find((item) => item.id === send.deviceId)
    if (!device?.online) return
    const isStillActive = () => lazySendRef.current?.token === token && roomRef.current === send.sessionId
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
    if (send.cid) {
      noteLocalEchoCid(send.cid)
      dispatch(images ? { type: "echo", text: send.text, images, cid: send.cid } : { type: "echo", text: send.text, cid: send.cid })
    }
    let stagedWarning = ""
    const pendingModel = lazyPendingModelRef.current?.sessionId === send.sessionId ? lazyPendingModelRef.current : null
    if (lazyPendingModelRef.current?.sessionId === send.sessionId) lazyPendingModelRef.current = null
    try {
      if (pendingModel?.model) {
        if (!isStillActive()) return
        try {
          await commandSendRef.current("set_model", { provider: pendingModel.model.provider, modelId: pendingModel.model.modelId }, send.sessionId)
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message.trim() : ""
          stagedWarning = `切换模型失败：${msg || "命令失败"}`
        }
        if (!isStillActive()) return
      }
      if (pendingModel?.thinkingLevel) {
        if (!isStillActive()) return
        try {
          await commandSendRef.current("set_thinking_level", { level: pendingModel.thinkingLevel }, send.sessionId)
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message.trim() : ""
          if (!stagedWarning) stagedWarning = `切换思考级别失败：${msg || "命令失败"}`
        }
        if (!isStillActive()) return
      }
      if (!isStillActive()) return
      // 刚载入的会话也走输入卡当前的投递方式：忙时按选择 steer / follow_up，空闲 prompt。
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
        // 只清这次发送的"正在发送…"；等待期间到达的错误/结果提示要保留，若暂存模型应用失败则提醒
        if (stagedWarning && roomRef.current === send.sessionId) setNotice({ text: stagedWarning, tone: "warn" })
        else setNotice((prev) => clearNoticeCode(prev, "lazy-send"))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "发送失败"
      // 失败只进气泡：不摘掉发送中气泡、不回写草稿。
      if (send.cid && roomRef.current === send.sessionId) {
        dispatch({ type: "send-failed", cid: send.cid, error: message, drop: false })
      }
      if (lazySendRef.current?.token === token) {
        clearLazyTimers()
        setLazySend(stepLazySend(lazySendRef.current, { type: "failed" }).send)
        setLastFailure({ retryable: (error as { retryable?: boolean }).retryable !== false, text: send.text, at: Date.now() })
        setFailurePulse(true)
      }
    }
  }, [clearLazyTimers, noteLocalEchoCid, setLazySend, dispatch])

  /** 目标房间确认在线：把 waiting 推进到 sending，并只安排一次提交（无排队发送时也要应用暂存的模型/思考级别）。 */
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
        void (async () => {
          let warning = ""
          if (target.model) {
            if (roomRef.current !== roomId || lazySendRef.current) return
            try {
              await commandSendRef.current(
                "set_model",
                { provider: target.model.provider, modelId: target.model.modelId },
                roomId,
              )
            } catch (error: unknown) {
              const msg = error instanceof Error ? error.message.trim() : ""
              warning = `切换模型失败：${msg || "命令失败"}`
            }
            if (roomRef.current !== roomId || lazySendRef.current) return
          }
          if (target.thinkingLevel) {
            if (roomRef.current !== roomId || lazySendRef.current) return
            try {
              await commandSendRef.current("set_thinking_level", { level: target.thinkingLevel }, roomId)
            } catch (error: unknown) {
              const msg = error instanceof Error ? error.message.trim() : ""
              if (!warning) warning = `切换思考级别失败：${msg || "命令失败"}`
            }
            if (roomRef.current !== roomId || lazySendRef.current) return
          }
          if (warning && roomRef.current === roomId) setNotice({ text: warning, tone: "warn" })
        })()
      }, 30)
      return
    }
    const transition = stepLazySend(current, { type: "room-ready", roomId, deviceId })
    if (transition.action !== "submit" || !transition.send) return
    setLazySend(transition.send)
    const token = transition.send.token
    if (lazyReadyTimerRef.current) window.clearTimeout(lazyReadyTimerRef.current)
    // 等一拍再发：relay 通常紧跟 subscribed 推 snapshot，避免乐观气泡刚画出来就被快照重置换掉
    lazyReadyTimerRef.current = window.setTimeout(() => {
      lazyReadyTimerRef.current = null
      void flushLazySend(token)
    }, 30)
  }, [flushLazySend, setLazySend])

  useEffect(() => {
    lazyRoomReadyRef.current = markLazyRoomReady
  }, [markLazyRoomReady])

  /** 用户在未载入会话里点发送（含失败气泡重试）：先排队，启动成功且房间上线后只提交一次；返回是否已受理入队。 */
  const queueLazySend = useCallback((selection: LazySelection, text: string, opts?: { fromDraft?: boolean; retryKey?: string }): boolean => {
    const fromDraft = opts?.fromDraft !== false
    if (!authedRef.current) { setNotice({ text: COPY.composerLinkDown, tone: "warn" }); return false }
    const device = devicesRef.current.find((item) => item.id === selection.deviceId)
    if (!device?.online) { setNotice({ text: COPY.deviceOffline, tone: "bad" }); return false }
    if (lazySendRef.current) return false
    const attachedPlan = fromDraft ? planSendImages([...pendingImagesRef.current]) : { images: undefined, notice: null }
    if (attachedPlan.notice) setNotice({ text: attachedPlan.notice, tone: "warn" })
    const images = attachedPlan.images
    const token = ++lazyTokenSeq.current
    const localCid = newCid()
    const send: LazySendWithImages = { token, sessionId: selection.id, deviceId: selection.deviceId, phase: "starting", text, image: images?.[0] ?? null, images, cid: localCid }
    lazyAcceptedRef.current = 0
    lazySubmitRef.current = 0
    suppressStartedRoomsRef.current.delete(`${selection.deviceId}:${selection.id}`)
    clearLazyTimers()
    setLazySend(send)
    if (fromDraft) { draftRef.current = ""; setDraft(""); clearPendingImages() }
    if (opts?.retryKey) dispatch({ type: "drop", key: opts.retryKey })
    noteLocalEchoCid(localCid)
    dispatch(images ? { type: "echo", text, images, cid: localCid } : { type: "echo", text, cid: localCid })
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
      // already_running / 已经在线：beginHarness 已经订阅了房间，
      // 等 subscribed/snapshot 的在线确认再提交（不在这里提前发）。
    })
    return true
  }, [beginHarness, clearLazyTimers, clearPendingImages, failLazySend, noteLocalEchoCid, setLazySend])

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

  const createSession = useCallback((cwd: string) => {
    // 新建会话就是一次真实的打开动作：未载入选择/排队立即作废
    cancelLazySendRef.current(false)
    lazyPendingModelRef.current = null
    setLazySelection(null)
    // 新建会话页要知道是不是撞上了已有会话（alreadyRunning）：那时不算启动失败，第一条也不发（联动测试 10）
    return beginHarness("cwd", cwd, { cwd })
  }, [beginHarness, setLazySelection])

  /** 生成一次性配对码（DOC/71 §4.1）：必须带管理员令牌，relay 回 ack{data:{code, expiresAt}}，码只存在 relay 内存里 */
  const createPairCode = useCallback(async (adminToken: string): Promise<{ code: string; expiresAt: number }> => {
    if (!hasCap(serverRef.current, "device.token")) throw new RelayError("unsupported", "当前服务端不支持设备配对")
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    const data = await channel.raw(pairCreateFrame(secret), "没有收到配对码，请重试")
    const parsed = parsePairCreateReply(data)
    if (!parsed) throw new RelayError("server_error", "服务端没有给出配对码")
    return parsed
  }, [channel])

  /** 撤销设备：必须带管理员令牌；作废它的全部令牌，relay 断开它的窗口和扩展连接，名册随 room_list 更新 */
  const revokeDevice = useCallback(async (deviceId: string, adminToken: string) => {
    if (!hasCap(serverRef.current, "device.token")) throw new RelayError("unsupported", "当前服务端不支持撤销设备")
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    await channel.raw(deviceRevokeFrame(deviceId, secret), "没有收到回应，撤销结果未知，请看设备列表确认")
  }, [channel])

  /**
   * 二维码设备链接第二步：管理员确认后 relay 才核销码、签发设备令牌，并沿待链接连接下发给 pi 运行端落盘。
   * 与 pair_create 同门：必须带管理员令牌（本地没存够长直接 admin_required，不发帧）。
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
    await channel.raw(pairApproveFrame(code, secret, grant), "没有收到回应，链接结果未知，请到设备列表确认")
  }, [channel, ensureIdentityReady])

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
  /** 只点选未载入会话时，给三套皮肤一个可显示的“合成房间”（不订阅、不启动） */
  const lazyRoom = useMemo(() => (resolvedLazySession ? lazyRoomFromRow(resolvedLazySession) : null), [resolvedLazySession])
  const shownRooms = useMemo(() => withLazyRoom(previewRooms, lazyRoom), [previewRooms, lazyRoom])

  /** 输入卡唯一事实源：组件只读这个对象，不再自己拼 canSend/canType/placeholder。
   *  口径在 relay/composerFacts.ts（开发画廊的 fixture 也用它）：未载入会话、设备在线时按在线算，发第一条走 lazySend。 */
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
  /** 失败气泡上的「重试」：只要连接和房间可用就能重发，与当前输入是否为空无关。 */
  const retryReady =
    authed &&
    online &&
    !!roomId &&
    !lazySession &&
    !lazySend &&
    !sendingSend &&
    (!deviceMode || !!selectedDevice?.online)

  return {
    token,
    /** 管理员令牌（本机 localStorage）：只用于 pair_create / device_revoke，密码框显示，不进认证帧 */
    adminToken,
    setAdminToken,
    authed,
    /** 经 Cloudflare 隧道连接（免服务器模式 §4.3）：PiApp 顶部据此出示小徽标 */
    isViaTunnel,
    status,
    everConnected,
    retryAt,
    /** 连续重连序号（真实退避计数，不从 1 伪造）；成功认证后归零。 */
    retryCount,
    /** 正在拨号 / 等 auth_result；用于把「尝试中」与「已断开」区分开。 */
    trying,
    reconnectNow,
    logout,
    authError,
    serverProto: server.proto,
    serverCaps: server.caps,
    /** relay 声明了 device.token：名册带 auth/paired，能配对、撤销 */
    canManageDevices: hasCap(server, "device.token"),
    // 把“只点选未载入”的合成房间并进来：三套皮肤的页头/空态可直接按 roomId 找到它；
    // 内部订阅仍只看 roomsRef（真实 relay 房间），所以这里不会触发加载。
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
    /** 未载入会话的本机正文。设备连上后由 attach 读会话文件推过来。 */
    sessionArchive: (sessionId: string) => {
      if (archiveTick < 0) return null
      const deviceId = selectedDeviceRef.current
      if (!deviceId || !sessionId) return null
      // touch：读取即刷新 LRU 位置，正在看的归档不会被新归档挤掉。
      return archiveView(touchSessionArchive(archivesRef.current, `${deviceId}\n${sessionId}`))
    },
    lazySend,
    roomId,
    /** P9 B：正在看的会话被删且没有别的会话可切 → 容器层据此进新建会话页（一次性信号）。 */
    purgedRoom,
    selectionNonce,
    online,
    roomDown,
    busy,
    /** 最近一次助手回合完成信号（页面失焦/隐藏时给角标用），换房/断线/清房时清空。 */
    turnEnd,
    /** 别房回合结束记录（B-1 per-room 边沿追踪）：注意力聚合的别房 done/error 来源，纯内存、刷新即失。 */
    roomTurnEnds,
    /** 本机弹窗等待：{kind,title,startedAt} 或 null；只提示，不应答。 */
    uiPrompt,
    /** 对话框观察（O1）：在开弹窗内容卡数组（多槽）与扩展 UI 状态快照；只读。 */
    dialogs,
    /** 对话框应答（O2）：已拒绝回执、关回执、发送答案（先答广播，桥裁决）。 */
    dialogReceipts,
    dismissDialogReceipt,
    sendDialogAnswer,
    /** 指定房间的应答（收件箱原地答别房条目用，D-§1）。 */
    sendDialogAnswerTo,
    /** 收件箱账本本地副本（D-§1，只含元数据）与手动清除（仅 done/error）。 */
    inbox: previewInbox,
    dismissInbox,
    /** 定时排期（D-§3）：当前房清单 / 全量分桶副本 / 创建与取消（relay 本地命令）。 */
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
    notice,
    /** 第 5 章通知栈（N1–N8）：可见卡、队列与全部交互。 */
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
    /** 扩展自管远程待发（remote_queue_state 整帧）：pending 可编辑/取消。 */
    remoteQueue,
    /** P5.6 本页 outbox（当前会话，按入队顺序）：断线 / 设备离线时发的消息，恢复后按序回放。 */
    outbox,
    outboxCancel,
    outboxRetry,
    /** navigator.onLine：浏览器自己断网时为 false */
    browserOnline,
    queueEdit,
    queueCancel,
    queueSendNow,
    queueFetchFullText,
    refreshRemoteQueue,
    /** 最近一次压缩的量化结果（tokensBefore/estimatedTokensAfter 实值，缺值不补）。 */
    lastCompaction,
    /** 事件推送的任务清单；空数组=没有清单（卡片不渲染），不经前端加工。 */
    taskList,
    /** 终端胶囊派生条目：tool_execution_* 事件驱动，只认 bash/powershell。 */
    terminalItems,
    /** 当前正在执行的全部工具/脚本条目（tool_execution_start → end）。 */
    activeToolCalls,
    /** agent_state 全量快照；没有生产者时保持空数组，胶囊行不渲染。 */
    agentState,
    model,
    modelMeta,
    usage,
    thinkingLevel,
    draft,
    /** 对外走带落盘对账标记的版本（P3-3）；内部程序化回填仍用原始 setDraft。 */
    setDraft: setDraftTracked,
    /** fork 后回填：命令回包与新房订阅谁先到都不会丢（见 restoreDraftAfterSwitch）。 */
    restoreDraftAfterSwitch,
    /** 忙时投递方式（默认 auto）与它的可选持久化。 */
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
    /** 长会话历史补拉（R2-5）：入口状态（跟房间走）+ 补拉动作（get_entries 命令区）。 */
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
      relayUrl,
      relayDisplayHost: relayUrl ? relayDisplayHostFromUrl(relayUrl) : "",
      savedServers,
      switchServer,
      removeSavedServer,
      clearCustomServer,
      remoteControllers,
      refreshRemoteControllers: () => sendControllersGetFrame(wsRef.current),
    } as {
      relayUrl?: string
      relayDisplayHost?: string
      savedServers?: readonly RelayServerProfile[]
      switchServer?: (rawUrl: string, opts?: { token?: string; name?: string }) => { ok: true; url: string; host: string } | { ok: false; error: string }
      removeSavedServer?: (idOrUrl: string) => void
      clearCustomServer?: () => void
      remoteControllers?: RemoteControllersState
      refreshRemoteControllers?: () => boolean
    }),
    /** P10 使用活动：usage_get → usage_snapshot（无连接/超时/旧 relay 返回诚实空态）。 */
    getUsage,
    /** P11 身份行：relay 自定的中转服务器名（旧 relay null → UI 回退 hostname） */
    serverName: server?.serverName ?? null,
    /** P11 prefs-sync：服务端账号级 mobileNav（null=旧 relay/无记录） */
    syncedMobileNav,
    /** P11 prefs-sync：上行 mobileNav（additive；返回是否真的发出） */
    pushMobileNav,
    /** P1 §10：读取本机会话目录下的单个文件（不列目录）。 */
    getFile,
    /** omit 图片按需补拉：只接受投影/历史里真实存在的 entryId + blockIndex。 */
    getImage,
    /** P1 §11：本机诊断（版本 / attach / 最近错误 / 日志尾部）。 */
    getHostDiag,
    runDeviceCommand,
    /** P9 C：列这台设备上允许浏览范围内的子文件夹（fs.browse 的 list_dirs）。 */
    listDirs,
    searchSessionBodies,
    /** 删除会话文件：发给和目标同目录的在线房间（P8 R25）。 */
    deleteSessionFile,
    /** 删除会话（P9 B）：有 session.purge 走设备级命令 + session_removed；否则退回 deleteSessionFile。 */
    deleteSession,
    /** 仅从当前浏览器列表移除会话（不删除设备磁盘文件）。 */
    hideSession,
    /** 未载入会话：改名 / 导出 / 冷 fork（都走设备通道，不要求先载入）。 */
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
    createSession,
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
