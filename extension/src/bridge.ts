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
import { bridgeAlignTail, bridgeBindSession, bridgeBumpEpoch, bridgeClearSessionContextDirty, bridgeContextMsgKey, bridgeForward, bridgeHandle, bridgeIsIdleNow, bridgeMarkSessionContextDirty, bridgeMirror, bridgeNoteTurnStopped, bridgeOnAuthSuccess, bridgePushSnapshot, bridgeReconcileDirtyContext, bridgeRefreshUsage, bridgeRequestSync, bridgeRetryAuthLater, bridgeRoomPayload, bridgeScheduleProbe, bridgeSerializeSnapshot, bridgeSetBusy, bridgeSnapshotPreSwitchContext, bridgeSyncSnapshot, bridgeTranslateCompactionHook } from "./bridge-sync";
import { bridgeCollectSessions, bridgeEnqueueManifest, bridgeFlushManifest, bridgeLiveMessageCount, bridgeNoteManifestActivity, bridgeNoteSessionBound, bridgeStampSession, bridgeSyntheticSession } from "./bridge-manifest";
import { bridgeAbandonDeliveries, bridgeCannotPrompt, bridgeCaptureAbortQueue, bridgeClearQueueIfIdle, bridgeCmdAbort, bridgeCmdQueueCancel, bridgeCmdQueueEdit, bridgeCmdQueueGet, bridgeCmdQueueSend, bridgeCmdSendLike, bridgeCmdSetModel, bridgeCommandCatalog, bridgeConsumeQueuedUser, bridgeDeliverText, bridgeDropDelivery, bridgeDropDeliveryEntry, bridgeEchoRemote, bridgeEditorTextApi, bridgeEnqueueRemoteMessage, bridgeFailAllPendingRemoteQueue, bridgeFailRemote, bridgeFindRemoteQueueItem, bridgeFlushRemoteQueue, bridgeHandBackAbortedQueue, bridgeInject, bridgeInjectRemoteQueueItem, bridgeIsExtensionCommand, bridgeMarkRemoteQueueFailed, bridgeMatchQueueDeliveries, bridgeNoteQueuedInput, bridgePendingMessagesNow, bridgePublishQueue, bridgePublishRemoteQueue, bridgeRemoteQueueSnapshot, bridgeResetRemoteQueueForSession, bridgeShiftDeliveredText, bridgeShiftPlaceholderHead, bridgeSyncOutboundQueue, bridgeTouchRemoteQueue, bridgeTrackDelivery, bridgeTrimRemoteQueue, bridgeTuiJoinedQueue, bridgeWatchDelivery } from "./bridge-queue";
import { bridgeBashCwdAllowed, bridgeBuildUsage, bridgeCmdAbortBash, bridgeCmdBash, bridgeCmdCompact, bridgeCmdDeleteMcpServer, bridgeCmdDeleteModelProvider, bridgeCmdDeleteProviderModel, bridgeCmdDeleteSession, bridgeCmdExportSession, bridgeCmdFetchProviderModels, bridgeCmdGetAllTools, bridgeCmdGetChildren, bridgeCmdGetEntries, bridgeCmdGetEntry, bridgeCmdGetFile, bridgeCmdGetFlags, bridgeCmdGetGitBranch, bridgeCmdGetHostDiag, bridgeCmdGetImage, bridgeCmdGetLabels, bridgeCmdGetLastAssistantText, bridgeCmdGetMcpServers, bridgeCmdGetMessages, bridgeCmdGetModels, bridgeCmdGetProjection, bridgeCmdGetProviderAuth, bridgeCmdGetRouting, bridgeCmdGetScopedModels, bridgeCmdGetSessionStats, bridgeCmdGetSettings, bridgeCmdGetState, bridgeCmdGetSystemPrompt, bridgeCmdSettingsSet, bridgeCmdToggleMcpServer, bridgeCmdUpsertMcpServer, bridgeCmdUpsertModelProvider, bridgeCmdUpsertProviderModel, bridgeCmdUpsertProviderModels, bridgeEntryContentBlocks, bridgeExecuteCommand, bridgePushUsage, bridgeRunCommand, bridgeSafeRead, bridgeSendResult, bridgeSessionCwd, bridgeWithTimeout, bridge_DefaultModelSetting, bridge_RefreshModelRegistry, bridge_SettingOr } from "./bridge-commands";
import { bridgeCmdExportSessionFile, bridgeCmdForkSessionFile, bridgeCmdGetForkMessages, bridgeCmdGetTree, bridgeCmdListSessions, bridgeCmdRenameSessionFile, bridgeCmdSearchSessionBodies, bridgeCurrentSessionFile, bridgeForkSessionFileReadOnly, bridgeJailInactiveSessionPath, bridgeJailSessionPath, bridgeLoadPiPackage, bridgeNavigateTreeError, bridgeNavigateTreeWithSummary, bridgeNormalizeOpArgs, bridgeNotifyRemote, bridgeNotifySafe, bridgeParseSessionFile, bridgeResolveNavigateTree, bridgeResolveSession, bridgeResolveSessionJailPath, bridgeRunManualOp, bridgeRunSessionOp, bridgeScanSessionBody, bridgeSessionDir, bridgeSettleBeforeSessionOp } from "./bridge-sessions";
import { updateBridgePidRoom, bridgeAppendDelta, bridgeArmAttachWatch, bridgeArmAuthDeadline, bridgeArmCoalesce, bridgeArmExactExpiry, bridgeArmLiveness, bridgeBeginImageAddressWait, bridgeBranchTaskList, bridgeCapDeltaEvent, bridgeCheckLiveness, bridgeClearAuthDeadline, bridgeClearExactExpiry, bridgeClearTimers, bridgeConnect, bridgeDetachSocket, bridgeDropPendingImageAddress, bridgeEmitEvent, bridgeEmitEventNow, bridgeEmitTaskList, bridgeEvaluateGate, bridgeFinishImageAddress, bridgeFlushPending, bridgeGateOpen, bridgeNoteStreamTruncated, bridgePersistedMessageEntry, bridgePushTaskList, bridgePushTaskListFromEntry, bridgePushTaskListFromTool, bridgeReconnectForBacklog, bridgeReleaseAttachWatch, bridgeResolveImageAddress, bridgeReviveConnection, bridgeScheduleImageAddressResolve, bridgeScheduleReconnect, bridgeSend, bridgeSendEvent, bridgeSendRaw, bridgeSocketGone, bridgeStart, bridgeStop, bridgeSuspendConnection, bridgeTryResolveImageAddress } from "./bridge-transport";

export class Bridge {

  /** Path rules and reported platform identifier follow this; tests may override */
  platform: string = process.platform;

  ws: any = null;

  connected = false;

  authed = false;

  backoff = RECONNECT_MIN;

  reconnectTimer: any = null;

  /** Auth deadline timer for this connection (armed on connect, cleared on auth_result / socket teardown) */
  authTimer: any = null;

  closing = false;

  livenessTimer: any = null;

  lastTick = 0;

  /** Timestamp of the last frame received from relay on this connection; timestamp when a probe frame was sent (0 = not waiting) */
  lastInbound = 0;

  probeSentAt = 0;

  /** Room confirmed via room_registered on this connection: before ownership is confirmed, relay silently drops sync frames, so it must not be used for probing */
  confirmedRoom: string | null = null;

  roomId: string | null = null;

  sessionName: string | null = null;

  /** Only overwrite the manifest with sessionName right after a local rename, to avoid repeatedly writing back stale names */
  nameDirty = false;

  /** After runSessionOp / navigateTreeWithSummary mutates SessionManager, AgentSession.state.messages may still hold stale context;
   *  use the context hook to realign the model context with SessionManager.buildSessionContext(). */
  sessionContextDirty = false;

  preSwitchMessages: any[] = [];

  sessionSwitchAt = 0;

  sentStamp = new Map<string, { at: number; name: any; messageCount: number; path: string; active: boolean; cwd: string }>();

  _writtenDefaultModel: { provider: string; id: string } | null = null;

  _startedAt = Date.now();

  roomLabel: string | null = null;

  cwd: string | null = null;

  busy = false;

  /** This turn was stopped by the user: until the next before_agent_start / agent_start, trailing events carry stopped:true.
   *  After stopping, pi may start one more turn that ends as "request aborted" (stopReason=error); clients rely on this flag to show neither error nor completion. */
  lastPlanEntry: string | null = null;
  turnStopped = false;

  /** Serial command queue: state-mutating remote commands execute one at a time so set_model/compact etc. never interleave (read-only commands bypass the queue) */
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

  /** Retry-status tracker for pi versions that emit auto_retry_* only to session subscribers (not extension hooks). */
  nativeRetrySeen = false;
  pendingRetryError: string | null = null;
  syntheticRetryAttempt = 0;
  syntheticRetryActive = false;
  lastRetryError: string | null = null;

  /** Managed background sessions stay online until stopped unless idle cleanup was explicitly enabled. */
  lastReplyAt = 0;
  idleKillTimer: any = null;
  idleKillAt: number | null = null;
  idlePollTimer: any = null;

  // This belongs to the first room only. Keep it across reconnects, but
  // never let a nested Pi process inherit the launch from its parent.
  launchId = (() => {
    const id = process.env.PI_REMOTE_LAUNCH_ID;
    delete process.env.PI_REMOTE_LAUNCH_ID;
    return id && /^[a-f0-9]{32}$/.test(id) ? id : "";
  })();

  launchRoomId: string | null = null;

  /** PID file and stop-signal watcher injected by attach when launched in a standalone window (Windows console / macOS Terminal) */
  pidFilePath: string | null = null;

  pidRecord: { pid: number; instance?: string; birth?: string; managed?: boolean; sessionId?: string; sessionFile?: string; emptySession?: boolean } | null = null;

  pidStopTimer: any = null;

  pidStopping = false;

  /** Connection window watcher: connect immediately when the file appears, disconnect when missing or expired, never reconnect outside the window */
  attachWatcher: any = null;

  watchRetry: any = null;

  expiryTimer: any = null;

  exactExpiry: any = null;

  manifestPageBytes?: number;
  manifestFlight: { socket: any; gen: number; promise: Promise<void> } | null = null;
  manifestTimer: any = null;

  pendingManifest: any = null;

  manifestArmed = false;

  lastActivityManifestAt = 0;

  indexCache = new Map<string, any>();

  /** Overridable in tests. Defaults to SessionManager.list(cwd) */
  sessionLister: any = null;

  _unknownLogged = false;

  /** P10: serial queue for usage refreshes (coalesces relay usage_refresh requests to avoid concurrent scans) */
  usageQueue: Promise<any> = Promise.resolve();
  usageReads = new Map<string, { deviceId: string; socket: unknown; controller: AbortController }>();

  /** Relay responded with unknown_type(room_label): legacy relay, fall back to full room_register for renames */
  noRoomLabel = false;

  /** Relay responded with unknown_type(file_cache_*): legacy relay, stop prefetching referenced files */
  noFileCache = false;

  /** Deduplication table of files prefetched to the relay's 5-minute cache: (roomId + realPath) -> { mtimeMs, size, uploadedAt } */
  prefetchedFiles: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> = new Map();

  _manifestSkipLogged = false;

  /** Last logged reason why the connection window is closed (prevents 5s polling/file events from spamming the same line) */
  _gateHintKey = "";

  /** Cumulative character count truncated from streaming drafts (for diagnostics; counter only, no raw text retained) */
  streamTruncatedChars = 0;

  /* ---------------- Dialog observation tap state (see comment above buildDialogOpen for mechanism and invariants) ---------------- */
  /** Wrapped ui object (identity check: reinstall if host replaces context with a new ui object) */
  tapUi: any = null;

  /** Method name -> original function: restored on session close only while still the tapSink owner */
  tapOriginals = new Map<string, any>();

  /** off=not installed / ok=capturing / failed=self-check failed (fell back to signal mode; still self-heals) */
  tapState: "off" | "ok" | "failed" = "off";

  tapCaptures = 0;

  /** Consecutive missed ui_prompt_start signals (dialog kind); reset to 0 on capture */
  tapMissed = 0;

  tapLastCaptureAt = 0;

  tapLastInstallTryAt = 0;

  tapSeq = 0;

  /** Captured, still-open dialogs: dialogId -> startedAt */
  tapOpenDialogs = new Map<string, number>();

  /* ---------------- Remote dialog answer takeover (O2, design doc part 1 section 2) ----------------
   * On by default (same as ask_user; set PI_REMOTE_DIALOG_REMOTE_ANSWER=0 to opt out);
   * toggled dynamically at runtime via relay frame dialog_answer_switch (in-memory only);
   * gate = switch ON AND relay-pushed viewer presence (dialog_gate frame) true; both must hold to take over.
   * When no viewer is online, falls back to the local terminal dialog; immediately releases back to local when viewers leave. */
  dialogAnswerEnabled = process.env.PI_REMOTE_DIALOG_REMOTE_ANSWER !== "0";

  dialogGateHasViewers = false;

  /** Callbacks for reclaimable local ask_user dialogs waiting in the terminal: when a viewer rejoins the room or enables web answering,
   *  cleanly cancel the local picker via AbortSignal and seamlessly promote it to a remote answerable card. */
  reclaimableLocalDialogs = new Set<() => void>();

  /* ---------------- G1/G2 producer state (in-memory only; see the G1/G2 section) ----------------
   * Env vars only seed the initial value. ask_user is ON by default (2026-10-30
   * ruling: the tool must be in the model's default tool set or the ask flow
   * can never start); PI_REMOTE_ASK_USER=0 is the explicit opt-out (it also
   * skips registering our own ask_user tool so a host extension such as
   * pi-ask-user stays authoritative). The
   * approval gate stays opt-in: PI_REMOTE_APPROVAL_GATE=1 (+ _TIER / _TOOLS).
   * Runtime changes still arrive via ask_user_switch / approval_gate_switch. */
  askUserEnabled = process.env.PI_REMOTE_ASK_USER !== "0";

  /** PI_REMOTE_ASK_USER=0: skip registering our ask_user tool so a host extension stays authoritative. */
  askUserRegistrationSkipped = process.env.PI_REMOTE_ASK_USER === "0";

  /** Set true if registerTool throws (e.g. host rejects duplicate tool name): ask_user stays inactive permanently */
  askUserRegisterFailed = false;

  _askConflictLogged = false;

  approvalGateEnabled = process.env.PI_REMOTE_APPROVAL_GATE === "1";

  approvalGateTier: string = (APPROVAL_GATE_TIERS as readonly string[]).includes(process.env.PI_REMOTE_APPROVAL_GATE_TIER || "")
    ? (process.env.PI_REMOTE_APPROVAL_GATE_TIER as string)
    : "high-risk";

  approvalGateList: string[] = (process.env.PI_REMOTE_APPROVAL_GATE_TOOLS || "").split(",").map((s) => s.trim()).filter(Boolean);

  /** Approval scope (read-only / workspace / full) and bash command allowlist (in-memory only, synced from browser preferences). */
  approvalScope: ApprovalPolicyScope = "workspace";

  approvalCommandAllowlist: string[] = [];

  /** Tools allowed for this session (in-memory only, cleared on session switch, never persisted; section 4.3) */
  approvalSessionAllow = new Set<string>();

  /* ---------------- Device key state (encryption phase 1, section 3) ----------------
   * deviceKey is loaded from PI_REMOTE_DEVICE_KEY_FILE in start(); null = no key or fell back to token,
   * in which case everything in this section stays disabled and bridge behavior matches legacy. Private keys stay in memory as KeyObjects only, never in logs or frames. */
  deviceKey: any = null;

  /** clientNonce carried by this connection's auth frame (key mode): signed when auth_challenge arrives; cleared when connection drops */
  pendingClientNonce: string | null = null;

  /** Whether content_key_request has been sent on this connection (at most once per connection; skipped once ACK is held) */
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

  /** Held dialogs awaiting remote answer: dialogId -> HeldDialog (including queued ones). Only one is active at a time. */
  dialogHeld = new Map<string, any>();

  dialogHeldQueue: string[] = [];

  dialogActiveId: string | null = null;

  /** Dialogs released back to local that are still open locally: dialogId -> { kind, args, startedAt } (finding A-5).
   *  When disconnected, relay clears slots and broadcasts gone; after reconnect sync completes, republish observe-only dialog_open frames from this map,
   *  so waiting cards / attention indicators don't lose them; startedAt keeps its original value so timeouts are not reset. */
  localOpenDialogs = new Map<string, any>();

  /** Serial chain for releasing dialogs back to local (finding A-4): queued entries and busy flag so the next original method is called only
   *  after the previous one settles locally, matching single-focus local UI semantics. */
  dialogLocalReleaseQueue: any[] = [];

  dialogLocalReleaseBusy = false;

  /** Self-maintained setStatus map: key -> text (empty text deletes key, matching local footer status lines) */
  extStatusByKey = new Map<string, string>();

  /** Self-maintained setWidget map: key -> { key, lines?, placement?, factory? } */
  extWidgets = new Map<string, any>();

  extTitle: string | null = null;

  /** Raw setWorking* state: { message?, visible?, indicatorFrames?, hiddenThinkingLabel? } */
  extWorking: any = null;

  private _streamTruncatedLoggedAt = 0;

  /** Compaction-in-progress flag: maintained by compaction_start/compaction_end events for get_state.isCompacting (official field) */
  /** Stop reconnecting after auth failure: retrying every second on a bad token only floods logs and traffic */
  private authFailed = false;

  private compacting = false;

  /** Running remote bash processes (id -> AbortController) for cancellation via abort_bash.
   *  Verified via probe8: pi.exec respects signal and returns killed:true when aborted. */
  private runningBash = new Map<string, AbortController>();

  /** Last pushed usage frame payload (dedupe: skip sending if unchanged) */
  private _lastUsagePayload = "";

  /** Pending message bodies while busy. In pi 1.0.2 queue_update only goes to the session bus and extensions cannot observe it, so track them from input events. */
  private steeringQueue: string[] = [];

  private followUpQueue: string[] = [];

  /** Signature of the last emitted queue pair. Starts empty so message_start on an empty queue does not emit an extra frame. */
  private queueSig = "[]\n[]";

  /** Self-managed remote pending queue: holds only remote messages in enqueue order; pending items can be edited or canceled. */
  private remoteQueue: RemoteQueueItem[] = [];

  /** Accepted message IDs survive reconnects, without retaining prompt or attachment bodies. */
  private acceptedMessageCids = new Map<string, number>();

  /** Unacknowledged final metadata only. Never retain the original event or socket. */
  private pendingMessageReceipts = new Map<string, { type: string; scope: string; at: number; observed: number }>();

  /** State frame revision: incremented on every enqueue/edit/cancel/status change; web clients replace the full snapshot. */
  private remoteQueueRev = 0;

  /** Re-entrancy guard for injection: deliverText may synchronously trigger message_start -> forward -> refresh. */
  private remoteQueueFlushing = false;

  /** Explicit stop is scoped to one session and excludes new injections until idle. */
  private pendingStop: symbol | null = null;

  /** Send-now aborts the current run first; prevent agent_settled from batch-injecting other pending items meanwhile. */
  private remoteQueueInterrupting = false;

  /** Image-address wait window for live message_end: pi emits the extension event before appendMessage, so entryId isn't available yet.
   *  Only pauses frames whose projection contains an omitted image; after persistence, reads back the branch to attach the real entry address before sending.
   *  Subsequent events queue while waiting to preserve remote event order. If the entry cannot be found, emit unchanged without guessing. */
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

  /** Soft send buffer cap: droppable frames are discarded above this; essential frames (snapshots/state/replies) have a separate hard cap. */
  static readonly SEND_BACKLOG_BYTES = 4 * 1024 * 1024;

  /** Hard cap for essential frames: 12 MB max frame + 4 MB soft cap. Exceeding this means the network is falling behind for too long;
   *  continuing to send would grow bufferedAmount (TUI memory) without bound. Disconnect and reconnect so the relay can realign. */
  static readonly SEND_BACKLOG_MAX_BYTES = FRAME_MAX_BYTES + Bridge.SEND_BACKLOG_BYTES;

  private _backlogLogged = 0;

  private _backlogHardLogged = 0;

  /* ---------- Event coalescing (order-preserving): merge streaming deltas, keep latest partial tool output per toolCallId ---------- */
  private pendingDelta: any = null;

  private pendingTools = new Map<string, any>();

  private coalesceTimer: any = null;

  /** Branch epoch: incremented after switching branches (navigate_tree / terminal /tree) within the same Bridge instance.
   *  When relay sees an epoch change from the **same instance**, it calls store.reset() so alignment seeds in full,
   *  preventing messages from old and new branches from merging into the store.
   *  instance is a random ID for this Bridge: after pi restart / runtime reload, instance changes and epoch restarting at 1
   *  does not mean a branch switch — relay keeps storage and checks room_registered head/tail hashes to decide whether tail append suffices. */
  private static nextGeneration = 1;

  private gen = 1;

  private readonly generation = Bridge.nextGeneration++;

  private readonly instance = crypto.randomBytes(6).toString("hex");

  /* ---------- Mirror sync: ask relay how many messages it holds, then either append the tail or push a full snapshot ---------- */
  private syncTimer: any = null;

  private probeTimer: any = null;

  /** Relay replied with room_registered = supports v3 sync protocol (sync / append / snapshot_request) */
  private relayV3 = false;

  /** Capabilities declared by v4 relay in auth_result; null for older relays (fall back to inferring from responses) */
  relayCaps: Set<string> | null = null;

  /** Whether this connection authenticated with a device token (token) or shared token (legacy) */
  relayAuth: string | null = null;

  private startedUserMessages: { stamp: number | null; digest: string; at: number }[] = [];

  private pendingDeliveries: { text: string; at: number; timer: any; room: string | null; cid: string | null; queueId: string | null }[] = [];



  async cmdRegenerate(args) {
    // Regenerate reply: resend the specified user message (defaults to the last one)
    const sm = this.ctx && this.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "Unable to read session history");
    const messages = extractMessages(sm.getBranch() || []);
    const userMsgs = messages.filter((m) => m && typeof m.role === "string" && m.role === "user");
    if (!userMsgs.length) throw new RemoteError("not_found", "No user message in session to resend");
    const idx = typeof args.fromIndex === "number" ? args.fromIndex : userMsgs.length - 1;
    const target = userMsgs[Math.max(0, Math.min(userMsgs.length - 1, idx))];
    let text = "";
    const content = target.content;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
    }
    if (!text.trim()) throw new RemoteError("bad_args", "Target message has no text to resend");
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
  noteSessionBound(changed: boolean, previousId: any) {
    updateBridgePidRoom(this);
    return bridgeNoteSessionBound(this, changed, previousId);
  }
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
  forward(event: any, translate = true) {
    if (this.pidRecord?.emptySession && (event?.type === "agent_start" || event?.type === "before_agent_start" ||
        event?.type === "message_start" || event?.type === "entry_appended" && event.entry?.type === "message")) {
      updateBridgePidRoom(this, true);
    }
    return bridgeForward(this, event, translate);
  }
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
  private enqueueRemoteMessage(segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null, expectedSelection?: unknown): RemoteQueueItem { return bridgeEnqueueRemoteMessage(this, segment, text, images, cid, expectedSelection); }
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
  cmdGetModels(args?: any) { return bridgeCmdGetModels(this, args); }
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
