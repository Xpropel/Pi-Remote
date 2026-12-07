import * as path from "node:path";
import * as crypto from "node:crypto";
import { FRAME_MAX_BYTES, RECONNECT_MIN, RemoteError } from "./constants";
import { APPROVAL_GATE_TIERS } from "./dialog-approval";
import type { ApprovalPolicyScope } from "./dialog-approval";
import { extractMessages, hashOf } from "./event-projection";
import type { RemoteQueueItem, RemoteQueueSegment, TaskItem, TaskSource } from "./event-projection";
import type { SessionEntryMeta, SessionFileScan } from "./session-files";
import { bridgeBuildShellEnv, bridgeClampShellSize, bridgeCloseActiveShell, bridgeCmdShellClose, bridgeCmdShellInput, bridgeCmdShellOpen, bridgeCmdShellResize, bridgeHasPythonPty, bridgeResizeShellProc, bridgeResolveInteractiveShell } from "./pty-shell";
import type { ActiveShellState } from "./pty-shell";
import { bridgeActivateHeldDialog, bridgeActivateNextHeldDialog, bridgeApprovalSelectHeldOrLocal, bridgeAskConfirmHeldOrLocal, bridgeAskInputHeldOrLocal, bridgeAskMultiLocalFallback, bridgeAskSelectHeldOrLocal, bridgeAskSelectLocal, bridgeBeginDialog, bridgeCanRemoteAnswerDirect, bridgeCheckToolCallApproval, bridgeDialogAnswerValue, bridgeDialogCancelValue, bridgeDialogSealContext, bridgeDropQueuedDialog, bridgeEmitExtStatus, bridgeExecuteAskMulti, bridgeExecuteAskUser, bridgeFireDialogSettle, bridgeForeignAskUserPresent, bridgeGetApprovalPolicy, bridgeInstallDialogTap, bridgeNoteDialogAnswer, bridgeNoteDialogCapture, bridgeNoteDialogClosed, bridgeNoteSealFailure, bridgeNoteSealKeyFileFault, bridgeNoteSealSuccess, bridgeNoteUiObserve, bridgeNoteUiPromptSignal, bridgeOpenSealedAnswer, bridgePumpLocalReleases, bridgeReclaimLocalDialogs, bridgeReleaseAllHeldDialogs, bridgeReleaseHeldDialogToLocal, bridgeRepublishLocalDialogs, bridgeSealInteractionEvent, bridgeSealKeyFileInvalid, bridgeSetApprovalGate, bridgeSetApprovalPolicy, bridgeSetAskUserEnabled, bridgeSettleHeldDialog, bridgeSyncAskUserActivation, bridgeUninstallDialogTap } from "./bridge-dialog";
import { bridgeAcceptContentKeyGrant, bridgeAccountAck, bridgeAccountAckCandidates, bridgeAdoptRoomWrap, bridgeAnswerContentKeyRequest, bridgeApplyRelayCaps, bridgeClearRoomKeyStale, bridgeConsumeRemoteEcho, bridgeContentReady, bridgeEncEntry, bridgeEncryptEventForRoom, bridgeEnsureRoomKey, bridgeIsRoomEncrypted, bridgeMaybeContentBecameReady, bridgeMaybeMigrateRoom, bridgeNoteKeyAuthed, bridgeNoteKeyMismatch, bridgeNoteRoomCrypto, bridgeNoteRoomKeyStale, bridgeReportAckFp } from "./bridge-crypto";
import { bridgeAlignTail, bridgeBindSession, bridgeBumpEpoch, bridgeClearSessionContextDirty, bridgeCollectSessions, bridgeContextMsgKey, bridgeEnqueueManifest, bridgeFlushManifest, bridgeForward, bridgeHandle, bridgeIsIdleNow, bridgeLiveMessageCount, bridgeMarkSessionContextDirty, bridgeMirror, bridgeNoteManifestActivity, bridgeNoteSessionBound, bridgeNoteTurnStopped, bridgeOnAuthSuccess, bridgePushSnapshot, bridgeReconcileDirtyContext, bridgeRefreshUsage, bridgeRequestSync, bridgeRetryAuthLater, bridgeRoomPayload, bridgeScheduleProbe, bridgeSerializeSnapshot, bridgeSetBusy, bridgeSnapshotPreSwitchContext, bridgeStampSession, bridgeSyncSnapshot, bridgeSyntheticSession, bridgeTranslateCompactionHook } from "./bridge-sync";
import { bridgeAbandonDeliveries, bridgeCannotPrompt, bridgeCaptureAbortQueue, bridgeClearQueueIfIdle, bridgeCmdAbort, bridgeCmdQueueCancel, bridgeCmdQueueEdit, bridgeCmdQueueGet, bridgeCmdQueueSend, bridgeCmdSendLike, bridgeCmdSetModel, bridgeCommandCatalog, bridgeConsumeQueuedUser, bridgeDeliverText, bridgeDropDelivery, bridgeDropDeliveryEntry, bridgeEchoRemote, bridgeEditorTextApi, bridgeEnqueueRemoteMessage, bridgeFailAllPendingRemoteQueue, bridgeFailRemote, bridgeFindRemoteQueueItem, bridgeFlushRemoteQueue, bridgeHandBackAbortedQueue, bridgeInject, bridgeInjectRemoteQueueItem, bridgeIsExtensionCommand, bridgeMarkRemoteQueueFailed, bridgeMatchQueueDeliveries, bridgeNoteQueuedInput, bridgePendingMessagesNow, bridgePublishQueue, bridgePublishRemoteQueue, bridgeRemoteQueueSnapshot, bridgeResetRemoteQueueForSession, bridgeShiftDeliveredText, bridgeShiftPlaceholderHead, bridgeSyncOutboundQueue, bridgeTouchRemoteQueue, bridgeTrackDelivery, bridgeTrimRemoteQueue, bridgeTuiJoinedQueue, bridgeWatchDelivery } from "./bridge-queue";
import { bridgeBashCwdAllowed, bridgeBuildUsage, bridgeCmdAbortBash, bridgeCmdBash, bridgeCmdCompact, bridgeCmdDeleteMcpServer, bridgeCmdDeleteModelProvider, bridgeCmdDeleteProviderModel, bridgeCmdDeleteSession, bridgeCmdExportSession, bridgeCmdFetchProviderModels, bridgeCmdGetAllTools, bridgeCmdGetChildren, bridgeCmdGetEntries, bridgeCmdGetEntry, bridgeCmdGetFile, bridgeCmdGetFlags, bridgeCmdGetGitBranch, bridgeCmdGetHostDiag, bridgeCmdGetImage, bridgeCmdGetLabels, bridgeCmdGetLastAssistantText, bridgeCmdGetMcpServers, bridgeCmdGetMessages, bridgeCmdGetModels, bridgeCmdGetProjection, bridgeCmdGetProviderAuth, bridgeCmdGetRouting, bridgeCmdGetScopedModels, bridgeCmdGetSessionStats, bridgeCmdGetSettings, bridgeCmdGetState, bridgeCmdGetSystemPrompt, bridgeCmdSettingsSet, bridgeCmdToggleMcpServer, bridgeCmdUpsertMcpServer, bridgeCmdUpsertModelProvider, bridgeCmdUpsertProviderModel, bridgeCmdUpsertProviderModels, bridgeEntryContentBlocks, bridgeExecuteCommand, bridgePushUsage, bridgeRunCommand, bridgeSafeRead, bridgeSendResult, bridgeSessionCwd, bridgeWithTimeout, bridge_DefaultModelSetting, bridge_RefreshModelRegistry, bridge_SettingOr } from "./bridge-commands";
import { bridgeCmdExportSessionFile, bridgeCmdForkSessionFile, bridgeCmdGetForkMessages, bridgeCmdGetTree, bridgeCmdListSessions, bridgeCmdRenameSessionFile, bridgeCmdSearchSessionBodies, bridgeCurrentSessionFile, bridgeForkSessionFileReadOnly, bridgeJailInactiveSessionPath, bridgeJailSessionPath, bridgeLoadPiPackage, bridgeNavigateTreeError, bridgeNavigateTreeWithSummary, bridgeNormalizeOpArgs, bridgeNotifyRemote, bridgeNotifySafe, bridgeParseSessionFile, bridgeResolveNavigateTree, bridgeResolveSession, bridgeResolveSessionJailPath, bridgeRunManualOp, bridgeRunSessionOp, bridgeScanSessionBody, bridgeSessionDir, bridgeSettleBeforeSessionOp } from "./bridge-sessions";
import { bridgeAppendDelta, bridgeArmAttachWatch, bridgeArmAuthDeadline, bridgeArmCoalesce, bridgeArmExactExpiry, bridgeArmLiveness, bridgeBeginImageAddressWait, bridgeBranchTaskList, bridgeCapDeltaEvent, bridgeCheckLiveness, bridgeClearAuthDeadline, bridgeClearExactExpiry, bridgeClearTimers, bridgeConnect, bridgeDetachSocket, bridgeDropPendingImageAddress, bridgeEmitEvent, bridgeEmitEventNow, bridgeEmitTaskList, bridgeEvaluateGate, bridgeFinishImageAddress, bridgeFlushPending, bridgeGateOpen, bridgeNoteStreamTruncated, bridgePersistedMessageEntry, bridgePushTaskList, bridgePushTaskListFromEntry, bridgePushTaskListFromTool, bridgeReconnectForBacklog, bridgeReleaseAttachWatch, bridgeResolveImageAddress, bridgeReviveConnection, bridgeScheduleImageAddressResolve, bridgeScheduleReconnect, bridgeSend, bridgeSendEvent, bridgeSendRaw, bridgeSocketGone, bridgeStart, bridgeStop, bridgeSuspendConnection, bridgeTryResolveImageAddress } from "./bridge-transport";

export class Bridge {

  /** 路径规则与上报的平台标识按它来；测试可改成别的平台 */
  platform: string = process.platform;

  ws: any = null;

  connected = false;

  authed = false;

  backoff = RECONNECT_MIN;

  reconnectTimer: any = null;

  /** 本条连接的鉴权截止定时器（connect 时挂、auth_result / 连接作废时清） */
  authTimer: any = null;

  closing = false;

  livenessTimer: any = null;

  lastTick = 0;

  /** 本条连接最后一次收到 relay 帧的时刻；探活帧发出的时刻（0 = 没有在等回应） */
  lastInbound = 0;

  probeSentAt = 0;

  /** 本条连接上 relay 回过 room_registered 的房间：没确认归属前 sync 会被 relay 静默丢弃，不能拿来探活 */
  confirmedRoom: string | null = null;

  roomId: string | null = null;

  sessionName: string | null = null;

  /** 仅本机刚改名时才用 sessionName 覆盖清单，避免把旧名字反复写回 */
  nameDirty = false;

  /** runSessionOp / navigateTreeWithSummary 改写 SessionManager 后 AgentSession.state.messages 可能仍带旧上下文，
   *  通过 context 钩子把模型上下文与 SessionManager.buildSessionContext() 重新对齐。 */
  sessionContextDirty = false;

  preSwitchMessages: any[] = [];

  sessionSwitchAt = 0;

  sentStamp = new Map<string, { at: number; name: any; messageCount: number; path: string; active: boolean; cwd: string }>();

  _writtenDefaultModel: { provider: string; id: string } | null = null;

  _startedAt = Date.now();

  roomLabel: string | null = null;

  cwd: string | null = null;

  busy = false;

  /** 这一轮运行被用户停止了：到下一次 before_agent_start / agent_start 前，收尾事件都带 stopped:true。
   *  pi 停止后可能再起一个 turn、以「请求被中断」（stopReason=error）收尾，各端靠它不报出错也不报完成。 */
  turnStopped = false;

  /** 命令串行队列：会改状态的远端命令逐个执行，避免 set_model/compact 等交错（只读命令不排队） */
  cmdQueue: Promise<any> = Promise.resolve();

  pi: any = null;

  ctx: any = null;

  started = false;

  /** Auto-hydrated profile from ~/.pi/agent/pi-remote.json (or pi-remote.env) when pi is started directly. */
  autoProfile: any = null;

  /** Timestamp of the last silent background attach spawn attempt (cooldown guard). */
  autoAttachLastAt = 0;

  /** Set to true when the user explicitly runs `/pi-remote offline` in this pi session. */
  autoStopped = false;

  /** 独立窗口（Windows 控制台 / macOS Terminal）启动时 attach 注入的 PID 文件与停机监听 */
  pidFilePath: string | null = null;

  pidStopTimer: any = null;

  pidStopping = false;

  /** 连接窗口监视：文件出现立刻连，消失或过期立刻断，窗口外不重连 */
  attachWatcher: any = null;

  watchRetry: any = null;

  expiryTimer: any = null;

  exactExpiry: any = null;

  manifestTimer: any = null;

  pendingManifest: any = null;

  manifestArmed = false;

  lastActivityManifestAt = 0;

  indexCache = new Map<string, any>();

  /** 测试可替换。缺省走 SessionManager.list(cwd) */
  sessionLister: any = null;

  _unknownLogged = false;

  /** P10：usage 刷新串行队列（relay 的 usage_refresh 合并执行，避免并发扫描） */
  usageQueue: Promise<any> = Promise.resolve();

  /** relay 回过 unknown_type(room_label)：旧版 relay，改名走 room_register */
  noRoomLabel = false;

  /** relay 回过 unknown_type(file_cache_*)：旧版 relay，停止引用文件预上传 */
  noFileCache = false;

  /** 本机已预上传到中转 5 分钟缓存的文件去重表：(roomId + realPath) -> { mtimeMs, size, uploadedAt } */
  prefetchedFiles: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> = new Map();

  _manifestSkipLogged = false;

  /** 已打过日志的连接窗口关闭原因（避免 5 秒轮询/文件事件反复刷同一行） */
  _gateHintKey = "";

  /** 流式草稿被截断的累计字符数（诊断用；只增计数，不留原文） */
  streamTruncatedChars = 0;

  /* ---------------- 对话框观察 tap 的状态（机制与纪律见 buildDialogOpen 上方注释） ---------------- */
  /** 已 wrap 的 ui 对象（身份比对：宿主重设 context 换了对象就重装） */
  tapUi: any = null;

  /** 方法名 → 原函数：会话关闭时还原，只在仍是 tapSink 属主时做 */
  tapOriginals = new Map<string, any>();

  /** off=未装 / ok=捕获中 / failed=自检判失效（已回退信号模式，仍会自愈重试） */
  tapState: "off" | "ok" | "failed" = "off";

  tapCaptures = 0;

  /** 连续未命中的 ui_prompt_start 计数（dialog 类），命中捕获即清零 */
  tapMissed = 0;

  tapLastCaptureAt = 0;

  tapLastInstallTryAt = 0;

  tapSeq = 0;

  /** 已捕获未关闭的 dialog：dialogId → startedAt */
  tapOpenDialogs = new Map<string, number>();

  /* ---------------- 对话框应答接管（O2，定版说明第一部分 §2） ----------------
   * 默认开（与 ask_user 同口径，PI_REMOTE_DIALOG_REMOTE_ANSWER=0 显式退出）；
   * 运行时仍经 relay 命令帧 dialog_answer_switch 动态切换、仅内存持有；
   * 门控 = 开关开 AND relay 推送的 viewer 在线状态（dialog_gate 帧）为真，两条同真才接管。
   * 无 viewer 在线时仍自动回落本机终端弹窗，viewer 离场立即交回本机。 */
  dialogAnswerEnabled = process.env.PI_REMOTE_DIALOG_REMOTE_ANSWER !== "0";

  dialogGateHasViewers = false;

  /** 本机等待中的可回收 ask_user 弹窗回调集合：当 viewer 回到房间或开启网页回答时，
   *  通过 AbortSignal 干净收起本机选择器并无缝升级为远程可答卡。 */
  reclaimableLocalDialogs = new Set<() => void>();

  /* ---------------- G1/G2 producer state (in-memory only; see the G1/G2 section) ----------------
   * Env vars only seed the initial value. ask_user is ON by default (2026-10-30
   * ruling: the tool must be in the model's default tool set or the ask flow
   * can never start); PI_REMOTE_ASK_USER=0 is the explicit opt-out. The
   * approval gate stays opt-in: PI_REMOTE_APPROVAL_GATE=1 (+ _TIER / _TOOLS).
   * Runtime changes still arrive via ask_user_switch / approval_gate_switch. */
  askUserEnabled = process.env.PI_REMOTE_ASK_USER !== "0";

  /** registerTool 抛错（如同名冲突由宿主拒绝）后置真：ask 永远保持未激活 */
  askUserRegisterFailed = false;

  _askConflictLogged = false;

  approvalGateEnabled = process.env.PI_REMOTE_APPROVAL_GATE === "1";

  approvalGateTier: string = (APPROVAL_GATE_TIERS as readonly string[]).includes(process.env.PI_REMOTE_APPROVAL_GATE_TIER || "")
    ? (process.env.PI_REMOTE_APPROVAL_GATE_TIER as string)
    : "high-risk";

  approvalGateList: string[] = (process.env.PI_REMOTE_APPROVAL_GATE_TOOLS || "").split(",").map((s) => s.trim()).filter(Boolean);

  /** 审批执行范围（read-only / workspace / full）与免审 bash 命令名单（仅内存，由浏览器按偏好同步）。 */
  approvalScope: ApprovalPolicyScope = "workspace";

  approvalCommandAllowlist: string[] = [];

  /** 「本会话都允许」的工具名集合（仅内存，随会话切换清空、不落盘，§4.3） */
  approvalSessionAllow = new Set<string>();

  /* ---------------- 设备钥状态（加密阶段 1，§3） ----------------
   * deviceKey 在 start() 时按 PI_REMOTE_DEVICE_KEY_FILE 加载；null = 无钥或已回退令牌，
   * 此时本节全部逻辑不启用、桥行为与旧版一致。私钥只存内存 KeyObject，不进日志/帧。 */
  deviceKey: any = null;

  /** 本条连接 auth 帧带出的 clientNonce（钥模式）：auth_challenge 回来时按它签名；连接作废即清 */
  pendingClientNonce: string | null = null;

  /** 本条连接已发过 content_key_request（每条连接至多发一次；持有 ACK 后不再发） */
  ackRequestSent = false;

  /** Whether the post-auth catch-up (onAuthSuccess) already ran on this
   *  connection; reset in socketGone so every new connection replays it
   *  exactly once. */
  authReplayDone = false;

  /** Grants already answered on this connection: requester fingerprint -> ackFp
   *  that was granted. One grant per requester per connection session; only a
   *  changed ACK (different ackFp, e.g. after a rotation) re-arms an answer. */
  ackGrantsAnswered = new Map<string, string>();

  /** ackFp most recently sent to the relay in an ack_report frame on this
   *  connection; null = nothing reported yet. The relay forgets an end's
   *  report when the connection drops, so the marker is per-connection state
   *  (cleared in socketGone): a fresh report goes out after every reconnect,
   *  and within one connection only a changed ACK re-reports. */
  ackReportedFp: string | null = null;

  /** Phase 3 (tier b) room content keys: roomId -> { rck, ackFp, rckWrap }.
   *  An entry's presence means the room runs encrypted from this bridge:
   *  bodies leave as envelopes and the room meta rides room_register. */
  roomKeyCache = new Map<string, any>();

  /** Rooms the relay reported holding plaintext history. Such a room must
   *  be encrypted through migration (a new encrypted generation via
   *  seedOrMerge), never by silently flipping its meta to enc. */
  plainHistoryRooms = new Set<string>();

  /** Phase 4 gate A (ACK-rotation design section 1.2): rooms that already
   *  have a key wrap somewhere -- a key-file roomKeys entry or a relay meta
   *  enc record -- which the currently held ACK cannot open. Minting a
   *  fresh RCK for such a room would orphan its whole encrypted history,
   *  so ensureRoomKey refuses and the room sits in this set instead: body
   *  sends stop (sendEvent / pushSnapshot) and the current content key is
   *  requested from the account's key holders (noteRoomKeyStale). A room
   *  leaves the set when real key material for it is recovered. */
  keyStaleRooms = new Set<string>();

  /** Rooms the relay has reported as enc (room_registered enc / keyInfo):
   *  the relay-side wrap source gate A consults. Monotonic within the
   *  process -- a room never returns to plaintext once enc (generation
   *  resets inherit enc), so entries are never removed. */
  relayEncRooms = new Set<string>();

  /** Rooms for which a key_stale content_key_request already went out on
   *  this connection; re-armed by socketGone and when a room heals. */
  staleKeyRequestsSent = new Set<string>();

  /** Remote echoes sent for enc rooms, FIFO: { text, h, cid }. Matched
   *  against the superseding user message_end so its envelope can carry
   *  echoH -- the relay retires remote records by h equality (section 4.1). */
  pendingRemoteEchoes: any[] = [];

  /** In-flight plaintext -> enc migration of the live room:
   *  { roomId, msgCount, lastHash }. The verification trailer rides full
   *  snapshots until the relay confirms (migration_result) or a reconnect
   *  re-offers it, so an interrupted migration is safe to re-enter. */
  migrationPending: any = null;

  migrationTrailerSent = false;

  /** Set when the relay rejects an enc write with crypto_required on this
   *  connection: body sends for the room stop loudly instead of falling
   *  back to plaintext -- an enc room must never receive plaintext. */
  encWriteRejected = false;

  private encRejectLogged = false;

  /** D-5: dialog seal-key health. sealKeyFault is a persistent,
   *  human-readable diagnosis (key-material metadata only, never key
   *  values), set at start() when the loaded key file carries a content
   *  key that is not exactly 32 bytes, or latched at runtime when
   *  sealing/opening actually throws. It stays visible in get_host_diag
   *  (the seal block) until the key material is fixed; fail-closed
   *  behavior (textless frames) is unchanged either way. */
  sealKeyFault: string | null = null;

  sealFailures = 0;

  sealLastError: string | null = null;

  private sealFaultAnnounced = false;

  /** 接管持留的 dialog：dialogId → HeldDialog（含排队中的）。同一时刻只一个 active。 */
  dialogHeld = new Map<string, any>();

  dialogHeldQueue: string[] = [];

  dialogActiveId: string | null = null;

  /** 已交回本机、仍在本机开着的 dialog：dialogId → { kind, args, startedAt }（发现 A-5）。
   *  断线时 relay 清槽并广播 gone，桥重连 sync 完成后按此表重发观察形态 dialog_open，
   *  否则等待卡 / 注意力对这些 dialog 断粮；startedAt 沿用原值，时限不重算。 */
  localOpenDialogs = new Map<string, any>();

  /** 交回本机的串行链（发现 A-4）：等待交回的 entry 与在飞标记——前一个在本机落定
   *  后才调起下一个的原方法，与本机单焦点对齐。 */
  dialogLocalReleaseQueue: any[] = [];

  dialogLocalReleaseBusy = false;

  /** setStatus 自建状态表：key → text（text 空即删 key，等价本机 footer 的状态行） */
  extStatusByKey = new Map<string, string>();

  /** setWidget 自建表：key → { key, lines?, placement?, factory? } */
  extWidgets = new Map<string, any>();

  extTitle: string | null = null;

  /** setWorking* 原文：{ message?, visible?, indicatorFrames?, hiddenThinkingLabel? } */
  extWorking: any = null;

  private _streamTruncatedLoggedAt = 0;

  /** 压缩中标记：由 compaction_start/compaction_end 事件维护，供 get_state.isCompacting（官方字段） */
  /** 鉴权失败后停止重连：token 错时每秒重连一次只会把日志和流量刷爆 */
  private authFailed = false;

  private compacting = false;

  /** 正在执行的远程 bash（id -> AbortController）：abort_bash 命令取消用。
   *  探针实测（probe8）：pi.exec 认 signal，abort 后返回 killed:true。 */
  private runningBash = new Map<string, AbortController>();

  /** 上次推送的用量帧 payload（去重：没变就不发） */
  private _lastUsagePayload = "";

  /** 忙时待发正文。pi 1.0.2 的 queue_update 只进会话总线，扩展收不到，只能从 input 自己记。 */
  private steeringQueue: string[] = [];

  private followUpQueue: string[] = [];

  /** 上次发出的两侧正文。一开始就是空：空队列上的 message_start 不再多发一帧。 */
  private queueSig = "[]\n[]";

  /** 远程自管待发缓冲：只放远程消息，按入队顺序保存；pending 可编辑/取消。 */
  private remoteQueue: RemoteQueueItem[] = [];

  /** 状态帧版本号：每次入队/编辑/取消/状态变化 +1，网页只按整帧替换。 */
  private remoteQueueRev = 0;

  /** 注入入口防重入：deliverText 可能同步触发 message_start → forward → 再次 refresh。 */
  private remoteQueueFlushing = false;

  /** 立即发送先 abort 当前 run，期间禁止 agent_settled 把其他 pending 批量注入。 */
  private remoteQueueInterrupting = false;

  /** 实时 message_end 的图片地址等待窗：pi 先发扩展事件、后 appendMessage，此刻拿不到 entryId。
   *  只对“投影里有 omit 图片”的消息挂起；持久化后回读 branch 拿到真实条目再随同一帧下发地址。
   *  等待期间后面的事件全部排队，保证远端看到的事件顺序不变。拿不到就原样发出，绝不猜。 */
  private pendingImageAddress: {
    roomId: string;
    frame: any;
    message: any;
    queue: any[];
    attempts: number;
    afterUsage: boolean;
  } | null = null;

  private _pyPtyAvailable: boolean | null = null;

  activeShell: ActiveShellState | null = null;

  /** 发送缓冲上限：可丢帧超过它就丢；关键帧（快照/状态/回包）另有一个硬上限。 */
  static readonly SEND_BACKLOG_BYTES = 4 * 1024 * 1024;

  /** 关键帧硬上限：一帧最大 12MB + 4MB 软上限。超过说明网络长时间跟不上，
   *  再硬发只会让 bufferedAmount（TUI 进程内存）无界增长；断开重连让 relay 侧重新对齐。 */
  static readonly SEND_BACKLOG_MAX_BYTES = FRAME_MAX_BYTES + Bridge.SEND_BACKLOG_BYTES;

  private _backlogLogged = 0;

  private _backlogHardLogged = 0;

  /* ---------- 事件合并（保序）：流式 delta 拼接、工具中间输出按 toolCallId 取最新 ---------- */
  private pendingDelta: any = null;

  private pendingTools = new Map<string, any>();

  private coalesceTimer: any = null;

  /** 分支世代（epoch）：同一 Bridge 实例里换分支（navigate_tree / 终端 /tree）后 +1。
   *  relay 收到**同一 instance** 的 epoch 变化 → store.reset()，随后的对齐必然走全量 seed，
   *  否则新旧分支消息会在存储里并集。
   *  instance 是本 Bridge 的随机 id：pi 重启 / runtime 重载后 instance 变了，epoch 从 1 重来
   *  不代表换了分支——relay 不清库，由 room_registered 的首尾 hash 判断能否只补尾部。 */
  private static nextGeneration = 1;

  private gen = 1;

  private readonly generation = Bridge.nextGeneration++;

  private readonly instance = crypto.randomBytes(6).toString("hex");

  /* ---------- 镜像同步：先问 relay 有多少，再决定只补尾部（append）还是推全量 ---------- */
  private syncTimer: any = null;

  private probeTimer: any = null;

  /** relay 回过 room_registered = 支持 v3 对齐协议（sync / append / snapshot_request） */
  private relayV3 = false;

  /** v4 relay 在 auth_result 里声明的能力；旧 relay 不带时为 null，退回按回包猜 */
  relayCaps: Set<string> | null = null;

  /** 这条连接是按设备令牌（token）还是共享令牌（legacy）登录的 */
  relayAuth: string | null = null;

  private pendingDeliveries: { text: string; key: string; at: number; timer: any; room: string | null; cid: string | null; queueId: string | null }[] = [];



  async cmdRegenerate(args) {
    // 重复回复：重发指定（默认最后一条）user 消息
    const sm = this.ctx && this.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "无法读取会话历史");
    const messages = extractMessages(sm.getBranch() || []);
    const userMsgs = messages.filter((m) => m && typeof m.role === "string" && m.role === "user");
    if (!userMsgs.length) throw new RemoteError("not_found", "会话中没有 user 消息可重发");
    const idx = typeof args.fromIndex === "number" ? args.fromIndex : userMsgs.length - 1;
    const target = userMsgs[Math.max(0, Math.min(userMsgs.length - 1, idx))];
    let text = "";
    const content = target.content;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
    }
    if (!text.trim()) throw new RemoteError("bad_args", "目标消息没有可重发的文本");
    const idle = this.isIdleNow();
    this.deliverText(text, "steer");
    return { ok: true, resent: text.slice(0, 120), mode: idle ? "prompt" : "steer" };
  }



  // --- Delegated to bridge-transport.ts ---
  start() { return bridgeStart(this); }
  stop() { return bridgeStop(this); }
  clearTimers() { return bridgeClearTimers(this); }
  gateOpen() { return bridgeGateOpen(this); }
  evaluateGate(reason: string) { return bridgeEvaluateGate(this, reason); }
  armExactExpiry(state: any) { return bridgeArmExactExpiry(this, state); }
  clearExactExpiry() { return bridgeClearExactExpiry(this); }
  detachSocket(ws: any) { return bridgeDetachSocket(this, ws); }
  suspendConnection() { return bridgeSuspendConnection(this); }
  armAttachWatch() { return bridgeArmAttachWatch(this); }
  releaseAttachWatch() { return bridgeReleaseAttachWatch(this); }
  connect() { return bridgeConnect(this); }
  armAuthDeadline(ws: any) { return bridgeArmAuthDeadline(this, ws); }
  clearAuthDeadline() { return bridgeClearAuthDeadline(this); }
  socketGone() { return bridgeSocketGone(this); }
  armLiveness() { return bridgeArmLiveness(this); }
  checkLiveness(now: number = Date.now()): string { return bridgeCheckLiveness(this, now); }
  reviveConnection(why: string) { return bridgeReviveConnection(this, why); }
  scheduleReconnect() { return bridgeScheduleReconnect(this); }
  send(obj: any, opts?: { essential?: boolean }): boolean { return bridgeSend(this, obj, opts); }
  private reconnectForBacklog(what: string, buffered: number, bytes: number) { return bridgeReconnectForBacklog(this, what, buffered, bytes); }
  sendRaw(payload: string, opts?: { essential?: boolean }, what?: string): boolean { return bridgeSendRaw(this, payload, opts, what); }
  private armCoalesce(ms: number) { return bridgeArmCoalesce(this, ms); }
  flushPending() { return bridgeFlushPending(this); }
  private sendEvent(ev: any, essential: boolean) { return bridgeSendEvent(this, ev, essential); }
  private noteStreamTruncated(type: string, dropped: number) { return bridgeNoteStreamTruncated(this, type, dropped); }
  private capDeltaEvent(ev: any) { return bridgeCapDeltaEvent(this, ev); }
  private appendDelta(pending: any, a: any) { return bridgeAppendDelta(this, pending, a); }
  emitEvent(ev: any) { return bridgeEmitEvent(this, ev); }
  private emitEventNow(ev: any) { return bridgeEmitEventNow(this, ev); }
  private persistedMessageEntry(message: any): { entryId: string; raw: any[] } | null { return bridgePersistedMessageEntry(this, message); }
  private beginImageAddressWait(event: any, frame: any): boolean { return bridgeBeginImageAddressWait(this, event, frame); }
  private scheduleImageAddressResolve() { return bridgeScheduleImageAddressResolve(this); }
  private resolveImageAddress() { return bridgeResolveImageAddress(this); }
  private tryResolveImageAddress(entry: any): boolean { return bridgeTryResolveImageAddress(this, entry); }
  private finishImageAddress(hit: { entryId: string; raw: any[] } | null) { return bridgeFinishImageAddress(this, hit); }
  private dropPendingImageAddress() { return bridgeDropPendingImageAddress(this); }
  branchTaskList(): any | null { return bridgeBranchTaskList(this); }
  pushTaskList() { return bridgePushTaskList(this); }
  pushTaskListFromTool(event: any) { return bridgePushTaskListFromTool(this, event); }
  pushTaskListFromEntry(entry: any) { return bridgePushTaskListFromEntry(this, entry); }
  private emitTaskList(tasks: TaskItem[], source: TaskSource, at?: number) { return bridgeEmitTaskList(this, tasks, source, at); }

  // --- Delegated to bridge-dialog.ts ---
  installDialogTap() { return bridgeInstallDialogTap(this); }
  uninstallDialogTap() { return bridgeUninstallDialogTap(this); }
  noteDialogCapture(kind: string, args: any[]): string | null { return bridgeNoteDialogCapture(this, kind, args); }
  noteDialogClosed(dialogId: string, outcome: string) { return bridgeNoteDialogClosed(this, dialogId, outcome); }
  private dialogCancelValue(kind: string): any { return bridgeDialogCancelValue(this, kind); }
  canRemoteAnswerDirect(): boolean { return bridgeCanRemoteAnswerDirect(this); }
  reclaimLocalDialogs() { return bridgeReclaimLocalDialogs(this); }
  beginDialog(kind: string, args: any[], release: () => any, onSettle?: (reason: string) => void, opts?: { directRemote?: boolean; allowFreeText?: boolean }): Promise<any> | null { return bridgeBeginDialog(this, kind, args, release, onSettle, opts); }
  private activateHeldDialog(entry: any) { return bridgeActivateHeldDialog(this, entry); }
  private activateNextHeldDialog() { return bridgeActivateNextHeldDialog(this); }
  private fireDialogSettle(entry: any, reason: string) { return bridgeFireDialogSettle(this, entry, reason); }
  private settleHeldDialog(entry: any, value: any, reason: string, note?: string, noteEnc?: string) { return bridgeSettleHeldDialog(this, entry, value, reason, note, noteEnc); }
  private dropQueuedDialog(entry: any) { return bridgeDropQueuedDialog(this, entry); }
  private dialogAnswerValue(entry: any, msg: any): { ok: boolean; value?: any } { return bridgeDialogAnswerValue(this, entry, msg); }
  private dialogSealContext(): { entry: any; ack: Buffer } | null { return bridgeDialogSealContext(this); }
  private sealKeyFileInvalid(): boolean { return bridgeSealKeyFileInvalid(this); }
  noteSealKeyFileFault() { return bridgeNoteSealKeyFileFault(this); }
  noteSealFailure(what: string, err?: any) { return bridgeNoteSealFailure(this, what, err); }
  noteSealSuccess() { return bridgeNoteSealSuccess(this); }
  private sealInteractionEvent(ev: any): any { return bridgeSealInteractionEvent(this, ev); }
  private openSealedAnswer(msg: any): { ok: boolean; msg?: any } { return bridgeOpenSealedAnswer(this, msg); }
  noteDialogAnswer(msg: any) { return bridgeNoteDialogAnswer(this, msg); }
  foreignAskUserPresent(): boolean { return bridgeForeignAskUserPresent(this); }
  syncAskUserActivation() { return bridgeSyncAskUserActivation(this); }
  setAskUserEnabled(enabled: boolean) { return bridgeSetAskUserEnabled(this, enabled); }
  async executeAskUser(params: any, ctx: any, signal?: any): Promise<any> { return bridgeExecuteAskUser(this, params, ctx, signal); }
  private async askConfirmHeldOrLocal(ui: any, title: string, detail: string, opts: any): Promise<any> { return bridgeAskConfirmHeldOrLocal(this, ui, title, detail, opts); }
  private async askInputHeldOrLocal(ui: any, title: string, placeholder: string | undefined, opts: any): Promise<any> { return bridgeAskInputHeldOrLocal(this, ui, title, placeholder, opts); }
  private async askSelectHeldOrLocal(ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> { return bridgeAskSelectHeldOrLocal(this, ui, ctx, title, display, opts, allowFreeText); }
  private async askSelectLocal(ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> { return bridgeAskSelectLocal(this, ui, ctx, title, display, opts, allowFreeText); }
  private async executeAskMulti(title: string, options: string[], p: any, ui: any, opts: any): Promise<any> { return bridgeExecuteAskMulti(this, title, options, p, ui, opts); }
  private async askMultiLocalFallback(ui: any, title: string, display: string[], max: number, opts: any): Promise<string[]> { return bridgeAskMultiLocalFallback(this, ui, title, display, max, opts); }
  setApprovalGate(cfg: any) { return bridgeSetApprovalGate(this, cfg); }
  getApprovalPolicy() { return bridgeGetApprovalPolicy(this); }
  setApprovalPolicy(args: any) { return bridgeSetApprovalPolicy(this, args); }
  async checkToolCallApproval(event: any, ctx: any): Promise<any> { return bridgeCheckToolCallApproval(this, event, ctx); }
  private async approvalSelectHeldOrLocal(ctx: any, title: string): Promise<{ picked: any; settleReason: string }> { return bridgeApprovalSelectHeldOrLocal(this, ctx, title); }
  private releaseHeldDialogToLocal(entry: any, onDone?: () => void) { return bridgeReleaseHeldDialogToLocal(this, entry, onDone); }
  private pumpLocalReleases() { return bridgePumpLocalReleases(this); }
  releaseAllHeldDialogs(mode: "local" | "cancel") { return bridgeReleaseAllHeldDialogs(this, mode); }
  private republishLocalDialogs() { return bridgeRepublishLocalDialogs(this); }
  noteUiObserve(name: string, args: any[]) { return bridgeNoteUiObserve(this, name, args); }
  emitExtStatus() { return bridgeEmitExtStatus(this); }
  noteUiPromptSignal(event: any) { return bridgeNoteUiPromptSignal(this, event); }

  // --- Delegated to bridge-crypto.ts ---
  applyRelayCaps(msg: any) { return bridgeApplyRelayCaps(this, msg); }
  noteKeyAuthed(msg: any) { return bridgeNoteKeyAuthed(this, msg); }
  reportAckFp() { return bridgeReportAckFp(this); }
  acceptContentKeyGrant(msg: any) { return bridgeAcceptContentKeyGrant(this, msg); }
  answerContentKeyRequest(msg: any) { return bridgeAnswerContentKeyRequest(this, msg); }
  noteKeyMismatch(detail: string) { return bridgeNoteKeyMismatch(this, detail); }
  accountAck(): Buffer | null { return bridgeAccountAck(this); }
  accountAckCandidates(ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] { return bridgeAccountAckCandidates(this, ackFpHint); }
  contentReady(): boolean { return bridgeContentReady(this); }
  ensureRoomKey(roomId: string): any { return bridgeEnsureRoomKey(this, roomId); }
  noteRoomKeyStale(roomId: string) { return bridgeNoteRoomKeyStale(this, roomId); }
  clearRoomKeyStale(roomId: string) { return bridgeClearRoomKeyStale(this, roomId); }
  adoptRoomWrap(roomId: string, rckWrap: any, ackFpHint?: string | null): any { return bridgeAdoptRoomWrap(this, roomId, rckWrap, ackFpHint); }
  encEntry(roomId: string | null): any { return bridgeEncEntry(this, roomId); }
  noteRoomCrypto(msg: any): boolean { return bridgeNoteRoomCrypto(this, msg); }
  maybeMigrateRoom(room: string): boolean { return bridgeMaybeMigrateRoom(this, room); }
  maybeContentBecameReady() { return bridgeMaybeContentBecameReady(this); }
  consumeRemoteEcho(userMessage: any): string | null { return bridgeConsumeRemoteEcho(this, userMessage); }
  encryptEventForRoom(ev: any): any { return bridgeEncryptEventForRoom(this, ev); }
  private isRoomEncrypted(roomId: string | null): boolean { return bridgeIsRoomEncrypted(this, roomId); }

  // --- Delegated to bridge-sync.ts ---
  roomPayload() { return bridgeRoomPayload(this); }
  bumpEpoch(reason: string) { return bridgeBumpEpoch(this, reason); }
  clearSessionContextDirty() { return bridgeClearSessionContextDirty(this); }
  snapshotPreSwitchContext(sm: any) { return bridgeSnapshotPreSwitchContext(this, sm); }
  markSessionContextDirty(commandCtx?: any) { return bridgeMarkSessionContextDirty(this, commandCtx); }
  contextMsgKey(m: any): string { return bridgeContextMsgKey(this, m); }
  reconcileDirtyContext(canonical: any[], rawIncoming: any[]): any[] { return bridgeReconcileDirtyContext(this, canonical, rawIncoming); }
  bindSession(ctx: any, opts?: { preserveContextDirty?: boolean }) { return bridgeBindSession(this, ctx, opts); }
  noteSessionBound(changed: boolean, previousId: any) { return bridgeNoteSessionBound(this, changed, previousId); }
  noteManifestActivity() { return bridgeNoteManifestActivity(this); }
  enqueueManifest(partial: any) { return bridgeEnqueueManifest(this, partial); }
  async collectSessions() { return bridgeCollectSessions(this); }
  liveMessageCount() { return bridgeLiveMessageCount(this); }
  syntheticSession(id: any) { return bridgeSyntheticSession(this, id); }
  stampSession(row: any) { return bridgeStampSession(this, row); }
  async flushManifest() { return bridgeFlushManifest(this); }
  mirror(): any[] | null { return bridgeMirror(this); }
  requestSync(reason: string, register = false) { return bridgeRequestSync(this, reason, register); }
  scheduleProbe(ms: number) { return bridgeScheduleProbe(this, ms); }
  alignTail(L: any[], info: any, hashFn: (m: any) => string = hashOf): number { return bridgeAlignTail(this, L, info, hashFn); }
  syncSnapshot(info: any) { return bridgeSyncSnapshot(this, info); }
  serializeSnapshot(msgs: any[], extra: any, allowDrop = false, roomId?: string, preEnveloped = false): { json: string; dropped: number } | null { return bridgeSerializeSnapshot(this, msgs, extra, allowDrop, roomId, preEnveloped); }
  pushSnapshot(reason: string, pre?: any[], roomId?: string) { return bridgePushSnapshot(this, reason, pre, roomId); }
  private translateCompactionHook(event: any): boolean { return bridgeTranslateCompactionHook(this, event); }
  forward(event: any, translate = true) { return bridgeForward(this, event, translate); }
  setBusy(b: boolean) { return bridgeSetBusy(this, b); }
  isIdleNow(): boolean { return bridgeIsIdleNow(this); }
  noteTurnStopped(source: "remote" | "local") { return bridgeNoteTurnStopped(this, source); }
  private retryAuthLater(code: string, error: any) { return bridgeRetryAuthLater(this, code, error); }
  refreshUsage(msg: any): Promise<any> { return bridgeRefreshUsage(this, msg); }
  private onAuthSuccess() { return bridgeOnAuthSuccess(this); }
  handle(msg: any) { return bridgeHandle(this, msg); }

  // --- Delegated to bridge-queue.ts ---
  cannotPrompt(): RemoteError | null { return bridgeCannotPrompt(this); }
  private commandCatalog(): any[] | null { return bridgeCommandCatalog(this); }
  private isExtensionCommand(text: string): boolean { return bridgeIsExtensionCommand(this, text); }
  deliverText(text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) { return bridgeDeliverText(this, text, behavior, images, cid, options); }
  dropDeliveryEntry(entry: any): boolean { return bridgeDropDeliveryEntry(this, entry); }
  dropDelivery(text: string): boolean { return bridgeDropDelivery(this, text); }
  async inject(text: string, cid?: string) { return bridgeInject(this, text, cid); }
  watchDelivery(text: string, cid?: string, queueId?: string): any { return bridgeWatchDelivery(this, text, cid, queueId); }
  abandonDeliveries(error: string) { return bridgeAbandonDeliveries(this, error); }
  trackDelivery(event: any) { return bridgeTrackDelivery(this, event); }
  noteQueuedInput(event: any) { return bridgeNoteQueuedInput(this, event); }
  private syncOutboundQueue(event: any) { return bridgeSyncOutboundQueue(this, event); }
  private consumeQueuedUser(message: any) { return bridgeConsumeQueuedUser(this, message); }
  private shiftPlaceholderHead(queue: string[]): boolean { return bridgeShiftPlaceholderHead(this, queue); }
  private shiftDeliveredText(queue: string[], seenKey: string): boolean { return bridgeShiftDeliveredText(this, queue, seenKey); }
  private clearQueueIfIdle() { return bridgeClearQueueIfIdle(this); }
  private publishQueue() { return bridgePublishQueue(this); }
  remoteQueueSnapshot(): { rev: number; items: any[] } { return bridgeRemoteQueueSnapshot(this); }
  publishRemoteQueue() { return bridgePublishRemoteQueue(this); }
  private trimRemoteQueue() { return bridgeTrimRemoteQueue(this); }
  private touchRemoteQueue() { return bridgeTouchRemoteQueue(this); }
  private enqueueRemoteMessage(segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null): RemoteQueueItem { return bridgeEnqueueRemoteMessage(this, segment, text, images, cid); }
  private findRemoteQueueItem(id: string): RemoteQueueItem | undefined { return bridgeFindRemoteQueueItem(this, id); }
  private markRemoteQueueFailed(queueId: string | null | undefined, error: string, code?: string) { return bridgeMarkRemoteQueueFailed(this, queueId, error, code); }
  private failAllPendingRemoteQueue(error: string, code: string, room?: string | null) { return bridgeFailAllPendingRemoteQueue(this, error, code, room); }
  cmdQueueGet(args?: any) { return bridgeCmdQueueGet(this, args); }
  cmdQueueEdit(args: any) { return bridgeCmdQueueEdit(this, args); }
  cmdQueueCancel(args: any) { return bridgeCmdQueueCancel(this, args); }
  private injectRemoteQueueItem(item: RemoteQueueItem, forceSteer = false) { return bridgeInjectRemoteQueueItem(this, item, forceSteer); }
  async cmdQueueSend(args: any) { return bridgeCmdQueueSend(this, args); }
  flushRemoteQueue(kind: "turn_end" | "settled" | "idle" = "idle") { return bridgeFlushRemoteQueue(this, kind); }
  resetRemoteQueueForSession(error: string, code: string, room?: string | null) { return bridgeResetRemoteQueueForSession(this, error, code, room); }
  failRemote(text: string, error: string, room?: string | null, cid?: string | null, code?: string) { return bridgeFailRemote(this, text, error, room, cid, code); }
  echoRemote(text: string, cid?: string) { return bridgeEchoRemote(this, text, cid); }
  async cmdSetModel(args: any) { return bridgeCmdSetModel(this, args); }
  async cmdSendLike(kind: string, args: any) { return bridgeCmdSendLike(this, kind, args); }
  private pendingMessagesNow(): boolean | null { return bridgePendingMessagesNow(this); }
  private editorTextApi(): { get: () => string | null; set: (text: string) => void } | null { return bridgeEditorTextApi(this); }
  private tuiJoinedQueue(queued: string[], currentText: string): string { return bridgeTuiJoinedQueue(this, queued, currentText); }
  private captureAbortQueue(): { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null } { return bridgeCaptureAbortQueue(this); }
  private matchQueueDeliveries(queued: string[]): any[] | null { return bridgeMatchQueueDeliveries(this, queued); }
  private handBackAbortedQueue(snap: { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null }): void { return bridgeHandBackAbortedQueue(this, snap); }
  async cmdAbort() { return bridgeCmdAbort(this); }

  // --- Delegated to bridge-commands.ts ---
  runCommand(msg: any) { return bridgeRunCommand(this, msg); }
  sendResult(room: any, id: any, ok: boolean, data: any, error?: string, code?: string) { return bridgeSendResult(this, room, id, ok, data, error, code); }
  withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> { return bridgeWithTimeout<T>(this, p, ms, what); }
  async executeCommand(command: string, args: any): Promise<any> { return bridgeExecuteCommand(this, command, args); }
  cmdGetState() { return bridgeCmdGetState(this); }
  _settingOr(path: string, dflt: any): any { return bridge_SettingOr(this, path, dflt); }
  async cmdCompact(args: any) { return bridgeCmdCompact(this, args); }
  cmdGetMessages(args?: any) { return bridgeCmdGetMessages(this, args); }
  cmdGetEntries(args: any) { return bridgeCmdGetEntries(this, args); }
  cmdGetLastAssistantText() { return bridgeCmdGetLastAssistantText(this); }
  _defaultModelSetting(): any { return bridge_DefaultModelSetting(this); }
  cmdGetModels() { return bridgeCmdGetModels(this); }
  cmdGetAllTools() { return bridgeCmdGetAllTools(this); }
  cmdGetGitBranch() { return bridgeCmdGetGitBranch(this); }
  cmdGetProjection() { return bridgeCmdGetProjection(this); }
  cmdGetProviderAuth() { return bridgeCmdGetProviderAuth(this); }
  async _refreshModelRegistry(): Promise<{ refreshed: boolean; restartRequired: boolean; refreshError?: string }> { return bridge_RefreshModelRegistry(this); }
  async cmdUpsertModelProvider(args: any) { return bridgeCmdUpsertModelProvider(this, args); }
  async cmdDeleteModelProvider(args: any) { return bridgeCmdDeleteModelProvider(this, args); }
  async cmdUpsertProviderModel(args: any) { return bridgeCmdUpsertProviderModel(this, args); }
  async cmdUpsertProviderModels(args: any) { return bridgeCmdUpsertProviderModels(this, args); }
  async cmdDeleteProviderModel(args: any) { return bridgeCmdDeleteProviderModel(this, args); }
  async cmdFetchProviderModels(args: any) { return bridgeCmdFetchProviderModels(this, args); }
  cmdGetMcpServers() { return bridgeCmdGetMcpServers(this); }
  cmdUpsertMcpServer(args: any) { return bridgeCmdUpsertMcpServer(this, args); }
  cmdToggleMcpServer(args: any) { return bridgeCmdToggleMcpServer(this, args); }
  cmdDeleteMcpServer(args: any) { return bridgeCmdDeleteMcpServer(this, args); }
  cmdGetSystemPrompt() { return bridgeCmdGetSystemPrompt(this); }
  cmdGetFlags(args: any) { return bridgeCmdGetFlags(this, args); }
  async cmdExportSession(args: any) { return bridgeCmdExportSession(this, args); }
  cmdGetEntry(args: any) { return bridgeCmdGetEntry(this, args); }
  cmdGetRouting() { return bridgeCmdGetRouting(this); }
  cmdGetLabels() { return bridgeCmdGetLabels(this); }
  cmdGetChildren(args: any) { return bridgeCmdGetChildren(this, args); }
  cmdGetScopedModels() { return bridgeCmdGetScopedModels(this); }
  cmdDeleteSession(args: any) { return bridgeCmdDeleteSession(this, args); }
  cmdGetSettings() { return bridgeCmdGetSettings(this); }
  cmdSettingsSet(args: any) { return bridgeCmdSettingsSet(this, args); }
  bashCwdAllowed(want: any): boolean { return bridgeBashCwdAllowed(this, want); }
  async cmdBash(args: any) { return bridgeCmdBash(this, args); }
  cmdAbortBash() { return bridgeCmdAbortBash(this); }
  safeRead<T>(fn: () => T, fallback: T): T { return bridgeSafeRead<T>(this, fn, fallback); }
  buildUsage() { return bridgeBuildUsage(this); }
  pushUsage(_reason?: string) { return bridgePushUsage(this, _reason); }
  cmdGetSessionStats() { return bridgeCmdGetSessionStats(this); }
  sessionCwd(): string | null { return bridgeSessionCwd(this); }
  cmdGetFile(args: any) { return bridgeCmdGetFile(this, args); }
  private entryContentBlocks(entryId: string): { entry: any; blocks: any[] } { return bridgeEntryContentBlocks(this, entryId); }
  cmdGetImage(args: any) { return bridgeCmdGetImage(this, args); }
  cmdGetHostDiag() { return bridgeCmdGetHostDiag(this); }

  // --- Delegated to bridge-sessions.ts ---
  async cmdRenameSessionFile(args: any) { return bridgeCmdRenameSessionFile(this, args); }
  async cmdExportSessionFile(args: any) { return bridgeCmdExportSessionFile(this, args); }
  async cmdForkSessionFile(args: any) { return bridgeCmdForkSessionFile(this, args); }
  forkSessionFileReadOnly(sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string { return bridgeForkSessionFileReadOnly(this, sourcePath, dir, scan, customPath, opts); }
  async loadPiPackage(): Promise<any> { return bridgeLoadPiPackage(this); }
  currentSessionFile(): string | null { return bridgeCurrentSessionFile(this); }
  parseSessionFile(p: string, cur: string | null): any { return bridgeParseSessionFile(this, p, cur); }
  async cmdListSessions(args: any) { return bridgeCmdListSessions(this, args); }
  async cmdSearchSessionBodies(args: any) { return bridgeCmdSearchSessionBodies(this, args); }
  async scanSessionBody(p: string, needle: string, budgetHit: () => boolean, addBytes: (n: number) => void): Promise<any> { return bridgeScanSessionBody(this, p, needle, budgetHit, addBytes); }
  cmdGetForkMessages() { return bridgeCmdGetForkMessages(this); }
  cmdGetTree(args?: any) { return bridgeCmdGetTree(this, args); }
  sessionDir(): string | null { return bridgeSessionDir(this); }
  resolveSessionJailPath(p: string, allowSiblingProjects: boolean): string { return bridgeResolveSessionJailPath(this, p, allowSiblingProjects); }
  jailSessionPath(p: string): string { return bridgeJailSessionPath(this, p); }
  jailInactiveSessionPath(p: string): string { return bridgeJailInactiveSessionPath(this, p); }
  resolveSession(q: string): any { return bridgeResolveSession(this, q); }
  normalizeOpArgs(kind: string, raw: any): any { return bridgeNormalizeOpArgs(this, kind, raw); }
  async settleBeforeSessionOp(kind: string): Promise<void> { return bridgeSettleBeforeSessionOp(this, kind); }
  resolveNavigateTree(commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null { return bridgeResolveNavigateTree(this, commandCtx); }
  navigateTreeError(e: any): RemoteError { return bridgeNavigateTreeError(this, e); }
  async runSessionOp(kind: string, args: any, commandCtx?: any): Promise<any> { return bridgeRunSessionOp(this, kind, args, commandCtx); }
  async navigateTreeWithSummary(targetId: string, commandCtx?: any): Promise<any> { return bridgeNavigateTreeWithSummary(this, targetId, commandCtx); }
  async runManualOp(manualArgs: string, cmdCtx: any): Promise<any> { return bridgeRunManualOp(this, manualArgs, cmdCtx); }
  notifySafe(ctx: any, text: string, level?: string) { return bridgeNotifySafe(this, ctx, text, level); }
  notifyRemote(text: string) { return bridgeNotifyRemote(this, text); }

  // --- Delegated to pty-shell.ts ---
  private hasPythonPty(): boolean { return bridgeHasPythonPty(this); }
  private resolveInteractiveShell(): string { return bridgeResolveInteractiveShell(this); }
  private buildShellEnv(): Record<string, string> { return bridgeBuildShellEnv(this); }
  private clampShellSize(raw: any, min: number, max: number, fallback: number): number { return bridgeClampShellSize(this, raw, min, max, fallback); }
  private resizeShellProc(shellState: NonNullable<Bridge["activeShell"]>, cols: number, rows: number) { return bridgeResizeShellProc(this, shellState, cols, rows); }
  closeActiveShell(reason = "closed") { return bridgeCloseActiveShell(this, reason); }
  cmdShellOpen(args: any) { return bridgeCmdShellOpen(this, args); }
  cmdShellInput(args: any) { return bridgeCmdShellInput(this, args); }
  cmdShellResize(args: any) { return bridgeCmdShellResize(this, args); }
  cmdShellClose(args: any) { return bridgeCmdShellClose(this, args); }

}
