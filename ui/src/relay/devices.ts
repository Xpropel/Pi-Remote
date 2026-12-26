import { accessRevision, sessionAccess, type SessionAccess } from "./data/contract.generated.ts"
import { hasTeamCredential } from "./credentials.ts"
import { sessionTime } from "../i18n/relative.ts"
/** Pure logic for device roster / session manifest (no React). Contract in DOC/50 and DOC/40. */
// test/*.test.mjs runs .ts sources directly in Node, so relative imports must include extensions
import { sessionTitleOf } from "./titleText.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { t, tpl } from "../i18n/index.ts"

export const UNREGISTERED_DEVICE_ID = "Unregistered device"

export const SESSION_ONLINE_WATCH_MS = 60_000
/**
 * Cap for harness_start waiting on relay ack: relay default harnessStartTimeoutMs=10s plus 5s buffer.
 * After ack, time out on relay's timeoutMs + buffer (single source of truth) so frontend and relay don't race.
 */
export const HARNESS_START_TIMEOUT_MS = 15_000
/** Covers relay's 30s for switch/new/fork/clone plus 5s buffer. 16s would falsely fail mid-command and trigger a second real switch. */
export const DEVICE_COMMAND_TIMEOUT_MS = 35_000
export const GET_SESSIONS_TIMEOUT_MS = 10_000
/** Pairing code TTL (protocol/v5.json limits.pairCodeTtlMs): fallback countdown when relay omits expiresAt */
export const PAIR_CODE_TTL_MS = 600_000

export const COPY = {
  deviceOffline: t("Device not connected: open the attach window on your computer first"),
  deviceOfflineBanner: t("This device isn't connected—open the attach window on your computer to use it"),
  noActive: t("No running sessions on this device: select a session on the left to load it when you send the first message, or create a new session"),
  sessionNotFound: t("This session isn't on this device (it may have been deleted)"),
  cwdNotAllowed: t("This directory isn't on this device's allowlist"),
  noDevice: t("This device has never connected"),
  requestTimeout: t("No response from local device; please try again"),
  watchTimeout: t("Notified local device to start, but the session isn't online yet—check the terminal on your computer"),
  truncated: t("Showing only the 200 most recent sessions"),
  composerOffline: t("This device isn't connected. First, open the attach window on your computer"),
  composerIdle: t("Select a session on the left to load it when you send the first message, or create a new session"),
  composerPickDevice: t("Select a device first"),
  composerDefault: t("Send a message to this session, or / to select a command"),
  composerLinkDown: t("Not connected to the server yet. Connect before sending"),
  snapshotPending: t("Loading sessions from local device…"),
  roomDown: t("This session has ended: local pi isn't running. You can still view history, but can't send messages."),
  pairExpired: t("Pairing code expired. Please generate a new one"),
  pairHint: t("Pairing codes are valid for 10 minutes and can only be used once. After pairing, restart pi as prompted."),
  revokeExplain: t("Revoking this device disconnects it and disables its key and tokens. Pair it again to reconnect."),
  pairDone: t("Restart pi on that computer, then run deploy/attach.sh in the Pi-Remote directory (Windows: deploy\\attach.cmd) to open the connection window and bring the device online."),
} as const

/** Obsolete storage location, used only to remove a previously saved credential. */
export const ADMIN_TOKEN_STORAGE_KEY = "pi_remote_admin_token"

export const ADMIN_TOKEN_COPY = {
  label: t("Admin token"),
  hint: t("Only available in this tab until you refresh or sign out."),
  required: t("An admin token is required to generate pairing codes or revoke devices"),
  invalid: t("Admin token is incorrect/not configured"),
} as const

/** Banner copy when opened over a Cloudflare tunnel (serverless mode §4.3). */
export const TUNNEL_COPY = {
  badge: t("Connected through a Cloudflare tunnel"),
} as const

/**
 * Whether the current page is loaded via a Cloudflare quick tunnel: quick tunnel URLs are always
 * https://<random>.trycloudflare.com, so hostname ending in .trycloudflare.com matches.
 * Pure frontend check, zero backend change; excludes bare trycloudflare.com and spoofed suffixes.
 */
export function isViaTunnelHostname(hostname: string): boolean {
  return typeof hostname === "string" && hostname.toLowerCase().endsWith(".trycloudflare.com")
}

/** Enable admin actions when input is non-empty; local check only -- relay admin_required is authoritative. */
export function adminTokenReady(token: string): boolean {
  return token.trim().length > 0 && !hasTeamCredential(token)
}

const CODE_COPY: Record<string, string> = {
  device_offline: COPY.deviceOffline,
  device_no_active_session: COPY.noActive,
  session_not_found: COPY.sessionNotFound,
  cwd_not_allowed: COPY.cwdNotAllowed,
  no_device: COPY.noDevice,
  timeout: COPY.requestTimeout,
}

export class RelayError extends Error {
  code: string
  readonly retryAfterMs?: number
  constructor(code: string, message: string, retryAfterMs?: unknown) {
    super(message)
    this.name = "RelayError"
    this.code = code
    if (code === "rate_limited" && typeof retryAfterMs === "number" && Number.isSafeInteger(retryAfterMs) &&
        retryAfterMs > 0 && retryAfterMs < 2 ** 31 - 100) this.retryAfterMs = retryAfterMs
  }
}

/** Viewer roster read rejected: preserve RelayError when relay supplied an error code (Settings checks code for "admin only"), else message only. */
export function viewerListRefusal(reason: string, code?: unknown): Error {
  return typeof code === "string" && code ? new RelayError(code, reason) : new Error(reason)
}

/** room.dialogs (P9 A) single pending dialog summary: carries aggregation fields only, no options/message/prefill body. */
export type RoomWaiting = {
  dialogId: string
  kind: string
  title?: string
  /** (b+) sealed title: a bare ct string under the account ACK
   *  (protocol limits.inboxTitleEncMax). Opened by the title pass in
   *  useRelay and substituted into `title` before exposure; when it
   *  cannot be opened the summary stays title-less (kind copy). */
  titleEnc?: string
  startedAt: number
  timeout?: number
  /** Whether this web client can respond directly (set by relay per dialog.respond cap; omitted by old relays). */
  answerable?: boolean
}

/** room.dialogs (P9 A) legacy single-slot ui_prompt fallback summary: meaningful only when waiting is empty. */
export type RoomWaitingPrompt = { kind: string; title: string; at: number; titleEnc?: string }

/**
 * room.activity (design D §2.3) latest room event summary: relay records allowlisted event types and
 * toolName metadata only (no body/args); cleared to null when turn settles.
 * Omitted by old relays; UI turns it into busy status phrasing.
 */
export type RoomLastEvent = { type: string; toolName?: string; at: number }

/** Max pending summaries per room_list entry (protocol limits.dialogSlotsMax = 8). */
export const ROOM_WAITING_MAX = 8

/** (b+) sealed summary titles are bare ct strings capped by the
 *  protocol (limits.inboxTitleEncMax = 1024); shared by the waiting
 *  summary parsers here and the inbox ledger cleaner. */
export const TITLE_ENC_MAX_CHARS = 1024

/**
 * Crypto Phase 4 T-1 (phase-4 design 2.5): the plaintext-reason classes the
 * relay can derive for a room_list entry. "no_source" is part of the
 * vocabulary from the start (the device backlog report that produces it
 * lands in slice T-2); a relay that never sends it simply never triggers
 * that label.
 */
export type RoomEncReason = "sealed" | "host_keyless" | "awaiting_key" | "no_source" | "orphan"

const ROOM_ENC_REASONS: ReadonlySet<string> = new Set(["sealed", "host_keyless", "awaiting_key", "no_source", "orphan"])

/** Wire value -> RoomEncReason; anything unknown yields undefined (never guessed). */
export function parseEncReason(raw: unknown): RoomEncReason | undefined {
  return typeof raw === "string" && ROOM_ENC_REASONS.has(raw) ? (raw as RoomEncReason) : undefined
}

/** Session row badge copy (phase 4 design §2.5 status table, locked verbatim). */
export const ENC_REASON_LABELS: Record<RoomEncReason, string> = {
  sealed: t("Encrypted"),
  host_keyless: t("Unencrypted (device encryption not enabled)"),
  awaiting_key: t("Unencrypted (waiting for content key/pending migration)"),
  no_source: t("Unencrypted (local history missing)"),
  orphan: t("Unencrypted (device offline)"),
}

/** Fallback badge for old relays / indeterminate states (phase 4 design §2.5 default row: keep current label). */
export const ENC_FALLBACK_LABEL = t("Unencrypted (legacy device)")

/**
 * The session-row encryption badge text. null = no badge at all (the relay
 * never stated the room's enc state). A plaintext room shows its reason
 * label when the relay derived one; "sealed" on a plaintext room is a
 * contradiction and falls back rather than claiming a reason that cannot
 * hold.
 */
export function encBadgeLabelOf(enc: boolean | undefined, encReason: RoomEncReason | undefined): string | null {
  if (enc === undefined) return null
  if (enc) return ENC_REASON_LABELS.sealed
  if (encReason && encReason !== "sealed") return ENC_REASON_LABELS[encReason]
  return ENC_FALLBACK_LABEL
}

export type SessionEncryption = { encrypted: boolean; label: string }

/**
 * Encryption state of the OPEN session. Extends encBadgeLabelOf with what the
 * viewer itself can observe: a crypto status means the room is encrypted, and
 * a transcript delivered without one arrived as plaintext (viewers without an
 * identity never receive the roster's enc field). null = not known yet.
 */
export function sessionEncryptionOf(state: {
  enc: boolean | undefined
  encReason: RoomEncReason | undefined
  cryptoStatus: string | null
  live: boolean
  hasTranscript: boolean
}): SessionEncryption | null {
  if (state.enc === true || state.cryptoStatus != null) return { encrypted: true, label: ENC_REASON_LABELS.sealed }
  const label = encBadgeLabelOf(state.enc, state.encReason)
  if (label) return { encrypted: false, label }
  return state.live && state.hasTranscript ? { encrypted: false, label: t("Unencrypted") } : null
}

export type RoomInfo = {
  requiresSealedContent?: boolean
  /** Matched by device during the atomic roster projection. */
  accessRevision?: string
  launchId?: string
  clearedAt?: number
  id: string
  /** Room label registered by extension. Old extensions filled device label (PI_REMOTE_LABEL) when unnamed, so excluded as title source (see sessionTitleOf). */
  label: string | null
  /** Custom session name (session_info.name), or null */
  name?: string | null
  /** First user message of the session; default title for unnamed pi sessions */
  firstMessage?: string | null
  /**
   * Crypto Phase 3 (design 4.1/7): the firstMessage preview arrived as an
   * ACK-level envelope instead of text -- this holds its ct (base64) for
   * the async decrypt-and-cache pass in useRelay. firstMessage stays null
   * in that case; the decrypted preview is substituted before list
   * building once it lands. Absent when the preview was plaintext.
   */
  firstMessageEnc?: string | null
  /**
   * Crypto Phase 3 (design 7): room_list carries enc:0|1 only to viewers
   * that declared crypto.content. true = body-encrypted room, false = the
   * relay explicitly says plaintext (legacy device room), undefined = the
   * relay did not say (old relay) -- never guessed either way.
   */
  enc?: boolean
  /**
   * Crypto Phase 4 T-1 (phase-4 design 2.5): WHY the room is in its enc
   * state, derived by the relay from roster/consensus facts and carried
   * under the same crypto.content gate as enc. Absent when the relay could
   * not determine a class (old relay, or keyed host with no account ACK
   * evidence yet) -- the UI then keeps the legacy fallback label.
   */
  encReason?: RoomEncReason
  /**
   * Transcript storage cap (relay store): fileCapped = the room's persisted
   * transcript reached the per-room cap and new messages are no longer being
   * saved to the relay (nothing is deleted; the live conversation is
   * unaffected). fileWarned = persisted bytes passed 80% of the cap.
   * Absent = the relay did not say (old relay, persistence off, or the room
   * is nowhere near the cap) -- never guessed.
   */
  /** Relay transcript writes are waiting for storage recovery. */
  historyIncomplete?: boolean
  receiptState?: "pending" | "unavailable"
  writeConflict?: boolean
  writePending?: boolean
  /** Records that no longer fit in the relay's retry buffer. */
  dropped?: number
  fileCapped?: boolean
  fileWarned?: boolean
  cwd: string | null
  online: boolean
  busy: boolean
  viewers: number
  /** Room last-activity timestamp (relay in-memory). Breaks ties across same-cwd rooms; 0 on old relays */
  lastActivity: number
  /**
   * Timestamp of last meaningful pi event (turn/message/tool/compaction/dialog); unlike lastActivity,
   * not bumped by viewer join, commands, registration, or disconnect. 0 = none seen since relay start; absent = old relay.
   * Both time column and status line read it via roomActivityAt.
   */
  eventAt?: number
  /** Last turn was aborted by user (sent by new relays only when true): reconnect/late viewers won't report it as done or error */
  turnStopped?: boolean
  /** Opaque lifetime of the live host connection, never an authentication credential. */
  hostRevision?: string
  /** pi version reported by extension on register (omitted by old extensions / old relays) */
  piVersion?: string
  /**
   * Room creation time (ms epoch), immutable for the life of the room
   * record. Display only: it disambiguates same-titled live rows in the
   * session list and must never feed eviction or activity logic (the
   * registration/activity clocks are separate on purpose). Absent when
   * the relay did not say (old relay).
   */
  createdAt?: number
  accountId?: string
  deviceId?: string
  /** P9 A: pending dialog summaries for this room (omitted by old relays; [] when offline) */
  waiting?: RoomWaiting[]
  /** P9 A: legacy single-slot ui_prompt fallback (omitted by old relays; null when offline) */
  waitingPrompt?: RoomWaitingPrompt | null
  /** Design D §2.3: latest event summary (omitted by old relays; null when idle/none) */
  lastEvent?: RoomLastEvent | null
}

export type Device = {
  id: string
  accountId: string
  name: string
  platform: string
  online: boolean
  projects: string[]
  /** P9 C: browsable root directories (device_register.device.browse.roots, forwarded verbatim). [] when disabled, old attach, or offline */
  browseRoots: string[]
  lastAttachAt: number | null
  /** First registration timestamp; null on old relays / old indexes (falls back to lastAttachAt for sorting) */
  firstSeenAt: number | null
  /** Connection window expiry timestamp (sent while window is online; null when offline or old relay) */
  windowExpiresAt: number | null
  /** Auth mode of current online connection (v4 device.token): token = device token, legacy = shared localToken; null when offline or old relay */
  auth: "token" | "key" | "shared" | null
  pairRef?: string
  /** Device identity key fingerprint (when registered with crypto.auth) */
  keyFp?: string | null
  /** The relay has an active key or a device token. */
  paired: boolean
  /**
   * Device <-> relay heartbeat RTT (ms; smoothed integer from relay ping/pong measurements).
   * Populated only when online with at least one pong sample; null when offline, freshly connected, or old relay.
   * UI displays "Latency 38ms" or "Latency —" without extrapolating from another device or prior connection.
   */
  latencyMs: number | null
  /**
   * Whether any pi bridge (extension) of this device is currently connected
   * and authenticated at the relay. `online` alone only proves the attach
   * window is connected; online && !bridgeOnline is the degraded state the
   * device list renders as "remote window only". Optional for hand-written
   * literals; the roster mapper defaults it to true when an old relay does
   * not send the field, so old relays never trigger a false degraded badge.
   */
  bridgeOnline?: boolean
  /** File identity, availability and title changes since this host connected. */
  libraryRev?: number
  sessionAccess?: SessionAccess
  accessRevision?: string
  /** Only false enables plaintext content search on a token connection. */
  requiresSealedContent?: boolean
  /** Live extension without an attach roster row. Only room commands are available. */
  roomOnly?: boolean
  /**
   * P9 B: file capabilities declared by this device's online connection (intersection of session.files / fs.browse; [] when offline or old relay).
   * Optional for compatibility with hand-written literals (gallery fixtures, etc.); always read via `device.features ?? []`.
   */
  features?: string[]
  /** P9 B: whether device PATH includes a trash command (decides whether delete confirm may say "move to trash"); default false. */
  trash?: boolean
}

export type SessionLastModel = {
  provider?: string
  modelId: string
  name?: string
}

export type SessionEntry = {
  fileRevision?: string | null
  clearedAt?: number
  id: string
  name: string
  firstMessage: string
  /** Crypto Phase 3: firstMessage arrived as an ACK envelope; holds its ct for the decrypt pass (see RoomInfo.firstMessageEnc). */
  firstMessageEnc?: string | null
  path: string
  cwd: string
  messageCount: number
  sizeBytes: number
  updatedAt: number
  active: boolean
  online: boolean
  deleted?: boolean
  /** File path of fork parent session (header parentSession, forwarded by extension/relay); null for non-fork sessions. */
  parentSession?: string | null
  /** Last model used on the session's active branch (from session_manifest / session_archive). */
  lastModel?: SessionLastModel
  /** Last thinking level used on the session's active branch. */
  lastThinkingLevel?: string
}

/** Only a device launch and its first online room can share this value. */
export function startIdOf(raw: unknown): string | undefined {
  return typeof raw === "string" && /^[a-f0-9]{32}$/.test(raw) ? raw : undefined
}

// Accept only a generated session name. Never render a shell command
// supplied by the relay, and require an exact tmux target.
export function tmuxCommand(name: unknown): string | undefined {
  return typeof name === "string" && /^pi-[a-zA-Z0-9_-]{1,32}-[a-z0-9]{12,20}$/.test(name)
    ? "tmux attach-session -t '=" + name + "'" : undefined
}

export function pendingStartHint(name?: string): string {
  const command = tmuxCommand(name)
  return command ? tpl`Pi is still offline. Check for prompts on the computer before retrying. Run ${command}` : COPY.watchTimeout
}

export type PendingStart = {
  tmuxSession?: string
  launchId?: string
  /** A device can identify the exact target before its roster update. */
  reportedRoomId?: string
  kind: "cwd" | "session"
  key: string
  at: number
}

type StartWatch = PendingStart & { seen: Set<string> }

/** A roster may arrive before or after the start acknowledgement.
 * Record only starts still awaiting their acknowledgement. */
export function settlePendingStarts(
  list: RoomInfo[],
  devices: readonly Device[],
  arming: Readonly<Record<string, StartWatch>>,
  pending: Readonly<Record<string, StartWatch>>,
  resolvedAt: Set<number>,
) {
  const watches: { deviceId: string; watch: StartWatch }[] = []
  // Loading an exact session can be confirmed by its roster alone. A
  // directory start must wait for the host to distinguish already_running.
  for (const [deviceId, watch] of Object.entries(arming)) {
    if (watch.kind === "session") watches.push({ deviceId, watch })
  }
  for (const [deviceId, watch] of Object.entries(pending)) {
    if (arming[deviceId]?.at === watch.at) continue
    watches.push({ deviceId, watch })
  }
  const found: { deviceId: string; room: RoomInfo }[] = []
  for (const item of watches) {
    const room = findStartedRoom(item.watch, item.deviceId, list, devicePlatformOf(devices, item.deviceId))
    if (!room) continue
    if (arming[item.deviceId] === item.watch) resolvedAt.add(item.watch.at)
    found.push({ deviceId: item.deviceId, room })
  }
  return found
}

export type ListedSession = {
  accessRevision?: string
  fileRevision?: string | null
  clearedAt?: number
  id: string
  title: string
  firstMessage?: string
  path?: string
  cwd: string
  online: boolean
  busy: boolean
  viewers: number
  messageCount: number
  updatedAt: number
  /** Can subscribe to open body only when device is connected and this is an active session */
  openable: boolean
  /** Crypto Phase 3: the backing room's encryption flag (RoomInfo.enc); undefined when there is no room or the relay did not say. */
  enc?: boolean
  /** Crypto Phase 4 T-1: the backing room's plaintext reason (RoomInfo.encReason); undefined when the relay did not say. */
  encReason?: RoomEncReason
  /** Fork lineage display (R3-3 item 3): resolved during merge against same-device manifest by parent path --
   *  "From <parent current name>"; parent missing from manifest -> "Source session deleted"; omitted on non-fork rows. */
  parentLabel?: string
  /** The backing live room's creation time (RoomInfo.createdAt); only
   *  room-backed rows carry it. Display only (live-row title
   *  disambiguation in mergeDeviceSessions). */
  createdAt?: number
  /** Last model used by session (backfills immediately on open without leaving empty). */
  lastModel?: SessionLastModel
  /** Last thinking level used by session. */
  lastThinkingLevel?: string
}

export function errorCode(error: unknown): string {
  if (error instanceof RelayError) return error.code
  if (error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code
  }
  return ""
}

export function isUnknownType(error: unknown): boolean {
  return errorCode(error) === "unknown_type"
}

/** Error code -> unified copy. Uses raw server message when code is absent. */
export function deviceErrorText(error: unknown): string {
  const code = errorCode(error)
  const message = error instanceof Error ? error.message : ""
  if (code === "spawn_failed") {
    const reason = message && message !== t("Failed") ? localizeServerMessage(message) : t("Unknown reason")
    const localizedPrefix = t("Failed to start local device")
    const rawPrefix = "Local launch failed"
    const hasPrefix = reason.toLowerCase().startsWith(localizedPrefix.toLowerCase()) || reason.startsWith(rawPrefix)
    return hasPrefix ? reason : tpl`Failed to start local device: ${reason}`
  }
  if (code && CODE_COPY[code]) return CODE_COPY[code]
  return message ? localizeServerMessage(message) : t("Failed")
}

/** Admin action failed: map admin_required to unified readable copy without distinguishing "unset" vs "wrong token". */
export function adminTokenErrorText(error: unknown): string {
  if (errorCode(error) === "admin_required") return ADMIN_TOKEN_COPY.invalid
  return deviceErrorText(error)
}

/** Format pairing code as XXXX-XXXX (DOC/71 §4.1); normalizes with or without dash from relay. */
export function formatPairCode(code: string): string {
  const raw = code.replace(/[^0-9A-Za-z]/g, "").toUpperCase()
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw
}

/** Pairing command run on the target computer (DOC/71 §4.1): macOS and Linux share attach.sh */
export function pairCommands(code: string): { platform: "windows" | "unix"; label: string; command: string }[] {
  const shown = formatPairCode(code)
  return [
    { platform: "windows", label: "Windows", command: `node deploy\\attach.cjs --pair ${shown}` },
    { platform: "unix", label: "macOS / Linux", command: `deploy/attach.sh --pair ${shown}` },
  ]
}

/** Snapshot of each device's paired flag when generating a pairing code, to identify the newly paired device */
export function pairBaseline(devices: Pick<Device, "id" | "paired">[]): Record<string, boolean> {
  return Object.fromEntries(devices.map((device) => [device.id, device.paired]))
}

/** Newly paired device after generating a code: a newly appearing paired device or one transitioning from unpaired to paired.
 *  Re-pairing an already paired device keeps paired=true so cannot be detected here */
export function newlyPaired<T extends Pick<Device, "id" | "paired">>(baseline: Record<string, boolean>, devices: T[]): T | null {
  return devices.find((device) => device.paired && baseline[device.id] !== true) ?? null
}

/** Pairing code remaining time m:ss */
export function pairRemainText(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

/** Human-readable session/device time: just now / N min ago / N hr ago / N days ago / M/D */
export function relativeTime(ts: number | null | undefined, now = Date.now()): string {
  return sessionTime(ts, now)
}

/** Auth status in roster (shown only when relay supports device.token; old relays omit both fields) */
export function deviceAuthState(device: Pick<Device, "auth" | "paired">): { text: string; tone: "ok" | "warn" | "muted" } {
  if (device.auth === "shared") return device.paired ? { text: t("Paired, using a shared token for this connection"), tone: "warn" } : { text: t("Using a shared token without device pairing"), tone: "warn" }
  if (device.paired) return { text: t("Paired"), tone: "ok" }
  return { text: t("Not paired"), tone: "muted" }
}

/** Active keys and device tokens can be revoked. Unregistered shared-token connections have no device identity. */
export function canRevoke(device: Pick<Device, "id" | "auth" | "paired" | "keyFp">): boolean {
  return device.id !== UNREGISTERED_DEVICE_ID && (device.paired || device.auth === "token" || device.auth === "key" || !!device.keyFp)
}

/** Device platform display name. relay normalizes darwin / win32 to macos / windows; tolerates legacy values too. */
export function platformLabel(platform: string | null | undefined): string {
  const key = (platform || "").trim().toLowerCase()
  if (key === "windows" || key === "win32") return "Windows"
  if (key === "macos" || key === "darwin") return "macOS"
  if (key === "linux") return "Linux"
  return (platform || "").trim()
}

/** Apply device gating only when roster is active. Without devices field, or if roster is empty while rooms remain, fall back to room list. */
export function rosterActive(input: { deviceMode?: boolean; devices?: { id: string }[]; rooms?: { id: string }[] }): boolean {
  if (!input.deviceMode) return false
  if (input.devices && input.devices.length > 0) return true
  return !input.rooms || input.rooms.length === 0
}

type GateInput = {
  /** Connection to relay is authenticated; commands cannot send during reconnect and fail with offline */
  authed?: boolean
  deviceMode?: boolean
  devices?: Device[]
  rooms?: { id: string }[]
  selectedDeviceId?: string | null
  online?: boolean
  roomId?: string
}

/** canType controls input, canSend controls send: keep typing enabled while reconnecting (disabling collapses mobile keyboard), just block send */
export function composerGate(input: GateInput): { canSend: boolean; canType: boolean; placeholder: string } {
  const gate = sessionGate(input)
  if (input.authed === false) return { canSend: false, canType: gate.canSend, placeholder: COPY.composerLinkDown }
  return { ...gate, canType: gate.canSend }
}

/** Exact attach command to run on this device: deploy/attach.sh on Mac/Linux, deploy\attach.cmd on Windows */
export function attachCommand(platform?: string | null): string {
  return platform === "windows" || platform === "win32" ? "deploy\\attach.cmd" : "deploy/attach.sh"
}

function sessionGate(input: GateInput): { canSend: boolean; placeholder: string } {
  if (!rosterActive(input)) {
    return { canSend: !!input.online && !!input.roomId, placeholder: COPY.composerDefault }
  }
  const device = (input.devices || []).find((item) => item.id === input.selectedDeviceId) || null
  if (!device) return { canSend: false, placeholder: COPY.composerPickDevice }
  if (!device.online) return { canSend: false, placeholder: tpl`This device isn't connected: run ${attachCommand(device.platform)} on your computer` }
  if (!input.online || !input.roomId) return { canSend: false, placeholder: COPY.composerIdle }
  return { canSend: true, placeholder: COPY.composerDefault }
}

/** Mirrors relay/devices.js POSIX_PLATFORMS: case-sensitive platforms (except macOS). */
const POSIX_PLATFORMS = new Set(["macos", "linux", "freebsd", "openbsd", "netbsd", "sunos", "aix", "android"])
/** Pre-normalization Node platform names (still seen in legacy data) */
const PLATFORM_ALIASES: Record<string, string> = { darwin: "macos", mac: "macos", osx: "macos", win32: "windows", win: "windows" }

/** Single path comparison key matching relay/devices.js normPath: Windows & unknown platform treat slashes equivalently and ignore case;
 *  macOS (default APFS) ignores case; Linux is case-sensitive with backslash as literal char. Strips trailing slash, keeps "/" for root. Comparison only. */
export function pathKeyOf(path: string | null | undefined, platform?: string | null): string {
  const raw = (platform || "").trim().toLowerCase()
  const p = PLATFORM_ALIASES[raw] ?? raw
  const posix = POSIX_PLATFORMS.has(p)
  let s = String(path || "")
  if (!posix) s = s.replace(/\\/g, "/")
  const rooted = s.startsWith("/")
  s = s.replace(/\/+$/, "")
  if (!s && rooted) s = "/"
  return !posix || p === "macos" ? s.toLowerCase() : s
}

/** Whether two paths match (pathKeyOf semantics); empty path matches nothing */
export function samePath(a: string | null | undefined, b: string | null | undefined, platform?: string | null): boolean {
  const key = pathKeyOf(a, platform)
  return key !== "" && key === pathKeyOf(b, platform)
}

/** New sessions may only use roster projects, not arbitrary paths. */
export function cwdInProjects(projects: readonly string[] | undefined, cwd: string, platform?: string | null): boolean {
  return (projects || []).some((item) => samePath(item, cwd, platform))
}

/** Whether path is under a browse root: equal, or prefixed with "root + separator" (case/sep per platform).
 *  Matches relay/viewer.js underRoots -- separator must immediately follow prefix so "/Users/user2" is not under "/Users/user". */
export function underRoots(roots: readonly string[] | null | undefined, cwd: string, platform?: string | null): boolean {
  const want = pathKeyOf(cwd, platform)
  if (!want) return false
  for (const root of roots || []) {
    const base = pathKeyOf(root, platform)
    if (!base) continue
    if (want === base || want.startsWith(base.endsWith("/") ? base : base + "/")) return true
  }
  return false
}

/** P9 C §5.5: whether this folder can be selected -- in device projects allowlist or under its browse roots. Matches relay. */
export function folderAllowed(device: Pick<Device, "projects" | "browseRoots" | "platform">, cwd: string): boolean {
  return cwdInProjects(device.projects, cwd, device.platform) || underRoots(device.browseRoots, cwd, device.platform)
}

/** Device platform from roster for pathKeyOf / samePath; undefined if missing (uses loose unknown-platform rules) */
export function devicePlatformOf(devices: readonly Pick<Device, "id" | "platform">[], deviceId: string | null | undefined): string | undefined {
  return deviceId ? devices.find((device) => device.id === deviceId)?.platform : undefined
}

/** list_dirs reply cap (protocol/v5.json limits.dirListMax): attach caps at 500, web enforces the same cap */
export const DIR_LIST_MAX = 500

/** Browse root cap (protocol/v5.json limits.browseRootsMax) */
export const BROWSE_ROOTS_MAX = 8

/** One subfolder entry in attach list_dirs reply. Lists directory name and path only -- no files or contents */
export type DirEntry = { name: string; path: string }

/** attach list_dirs reply (forwarded verbatim by relay): root = enclosing browse root; parent is null at root */
export type DirListResult = {
  root: string
  path: string
  parent: string | null
  nextAfter?: string
  entries: DirEntry[]
  truncated: boolean
}

/** Prefer devices with online rooms; break ties by most recent activity (later room in list if lastActivity ties).
 *  Fall back to first online device, then first device in roster. */
export function pickDefaultDevice(devices: Device[], rooms: Pick<RoomInfo, "online" | "deviceId" | "lastActivity">[] = []): string | null {
  if (!devices.length) return null
  const known = new Set(devices.map((device) => device.id))
  const live = rooms.filter((room) => room.online && known.has(roomDeviceId(room)))
  const best = live.length ? live.reduce((pick, room) => ((room.lastActivity || 0) >= (pick.lastActivity || 0) ? room : pick), live[0]) : null
  if (best) return roomDeviceId(best)
  return (devices.find((device) => device.online) || devices[0]).id
}

/** Keep current device when active room and its device are both online (avoid another device stealing focus on refresh/reconnect). */
export function preferredDeviceId(
  rooms: Pick<RoomInfo, "id" | "online" | "deviceId">[],
  currentRoomId: string,
  devices: Pick<Device, "id" | "online">[],
): string | null {
  if (!currentRoomId) return null
  const current = rooms.find((room) => room.id === currentRoomId)
  if (!current?.online || !current.deviceId) return null
  const device = devices.find((item) => item.id === current.deviceId)
  return device?.online ? device.id : null
}

/** Entry room on a device: the first online room in roster order (without a
 *  deviceId, the first online room overall). The choice must be stable -- it
 *  must NOT follow lastActivity. Relay-side activity is bumped by every
 *  forwarded room event, dialog opens included, so a recency-based entry pick
 *  systematically lands the viewer in whichever room most recently popped a
 *  dialog (defect A-2: a dialog opening in another room must never decide
 *  where the viewer ends up). Roster order does not move when a dialog opens,
 *  so this pick is independent of dialog activity. */
export function pickEntryRoom<T extends Pick<RoomInfo, "online" | "deviceId">>(rooms: T[], deviceId?: string | null): T | null {
  return rooms.find((room) => room.online && (deviceId == null || roomDeviceId(room) === deviceId)) ?? null
}

/** Room to open after login / (re)connect. If the room the viewer was in is
 *  still online on the selected device, stay there; otherwise fall back to
 *  the device's entry room (pickEntryRoom: roster order, never activity
 *  recency, so a dialog that just opened elsewhere cannot pull the viewer
 *  into its room). No online room on the device: stay on the roster (null). */
export function pickLoginRoom(
  rooms: Pick<RoomInfo, "id" | "online" | "deviceId">[],
  selectedDeviceId: string | null,
  currentRoomId: string,
  deviceOnline: boolean,
): string | null {
  if (!selectedDeviceId || !deviceOnline) return null
  const saved = currentRoomId ? rooms.find((room) => room.id === currentRoomId) : undefined
  if (saved?.online && roomDeviceId(saved) === selectedDeviceId) return saved.id
  return pickEntryRoom(rooms, selectedDeviceId)?.id ?? null
}

/** Hint shown when device is online with no running session. Hidden when a session is running or device is offline. */
export function idleDeviceHint(device: Pick<Device, "online" | "projects"> | null | undefined, running: boolean): string | null {
  if (!device?.online || running) return null
  const names = [...new Set((device.projects || []).map((cwd) => baseName(cwd)).filter(Boolean))]
  if (!names.length) return t("This device is online, but has no running sessions and no allowed directories for creating one. Select a saved session on the left to load it when you send the first message.")
  return tpl`This device is online, but has no running sessions. Select a session on the left to load it when you send the first message, or click “New session” to start in an allowed directory: ${names.join(t(","))}`
}

/** Main area empty state when no room is open. Shared across all three skins. */
export function sessionEmptyHint(device: Pick<Device, "online" | "projects"> | null | undefined, running: boolean): string {
  const idle = idleDeviceHint(device, running)
  if (idle) return idle
  if (!device) return t("Select a device first, then open an active session.")
  if (!device.online) return t("This device isn't connected; you can only view the list, not open the content.")
  return t("Open a running session from the list.")
}

export function roomDeviceId(room: Pick<RoomInfo, "deviceId"> | null | undefined): string {
  if (!room?.deviceId) return UNREGISTERED_DEVICE_ID
  return room.deviceId
}

export function parseRooms(raw: unknown): RoomInfo[] {
  if (!Array.isArray(raw)) return []
  const rooms: RoomInfo[] = []
  for (const item of raw) {
    const room = parseRoom(item)
    if (room.id) rooms.push(room)
  }
  return rooms
}

export function devicesFromRoomList(raw: unknown, rooms: RoomInfo[]): Device[] {
  const devices = Array.isArray(raw) ? raw.flatMap((item) => {
    const device = parseDevice(item)
    return device ? [device] : []
  }) : []
  const known = new Set(devices.map((device) => device.id))
  const live = new Set(rooms.filter(room => room.online).map(roomDeviceId))
  for (const room of rooms) {
    const id = roomDeviceId(room)
    if (known.has(id)) continue
    // A standalone extension is a usable live chat, but cannot answer
    // attach-only commands such as enumerating the device's sessions.
    const device = placeholderDevice(id, room.accountId)
    device.roomOnly = true
    device.online = live.has(id)
    device.bridgeOnline = device.online
    devices.push(device)
    known.add(id)
  }
  return devices
}

export function parseSessionList(raw: unknown): SessionEntry[] {
  if (!Array.isArray(raw)) return []
  const byId = new Map<string, SessionEntry>()
  for (const item of raw) {
    const session = parseSession(item)
    if (!session) continue
    const prev = byId.get(session.id)
    if (!prev || session.updatedAt >= prev.updatedAt) byId.set(session.id, session)
  }
  return [...byId.values()]
}

/** Fork lineage resolution (R3-3 item 3): look up parent row in same-device manifest by parent path using sessionRow
 *  title semantics (tracks parent renames naturally); parent present & deleted -> "Source session deleted".
 *  If parent is absent, check completeness (C-3): when truncated (listTruncated, relay caps at recent 200/batch),
 *  parent may simply be omitted, so show neutral "Source session not in current list" instead of falsely claiming deleted. */
function withSessionLineage(rows: ListedSession[], sessions: SessionEntry[], listTruncated = false, platform?: string | null): ListedSession[] {
  const parentPathById = new Map(sessions.map((session) => [session.id, session.parentSession ?? null]))
  if (![...parentPathById.values()].some(Boolean)) return rows
  const byPath = new Map<string, SessionEntry>()
  for (const session of sessions) if (session.path) byPath.set(pathKeyOf(session.path, platform), session)
  return rows.map((row) => {
    const parentPath = parentPathById.get(row.id)
    if (!parentPath) return row
    const parent = byPath.get(pathKeyOf(parentPath, platform))
    if (!parent) return { ...row, parentLabel: listTruncated ? t("Source session isn't in the current list") : t("Source session has been deleted") }
    if (parent.deleted || parent.id === row.id) return { ...row, parentLabel: t("Source session has been deleted") }
    return { ...row, parentLabel: tpl`From ${sessionTitleOf(parent)}` }
  })
}

/** Active rooms pinned first, index sorted by updatedAt desc; active room wins on id tie. When device is disconnected, keep index only (plus unindexed rooms), all unopenable.
 *  listTruncated = manifest frame carried truncated (incomplete): drives honest fork lineage state (C-3). */
export function mergeDeviceSessions(device: Device, rooms: RoomInfo[], sessions: SessionEntry[], listTruncated = false): ListedSession[] {
  const mine = rooms.filter((room) => roomDeviceId(room) === device.id)
  // Attach the grant used to produce each row. Stale clicks cannot inherit
  // another policy revision from the currently selected computer.
  const authorized = (rows: ListedSession[]) => {
    if (device.accessRevision) for (const row of rows) row.accessRevision = device.accessRevision
    return rows
  }
  // Live rows for the title disambiguation below: rows backed by one of
  // this device's online rooms (see disambiguateLiveRowTitles).
  const liveRoomIds = new Set(mine.filter((room) => room.online).map((room) => room.id))
  const byId = new Map(sessions.map((session) => [session.id, session]))
  // Secondary identity links between a room and a stored-session entry, for
  // the cases where the two sides spell the same session differently and the
  // exact-id match above misses it:
  // (1) file link -- the room id is the session FILE path (the bridge's bind
  //     fallback) while the entry id is the bare session id; the file
  //     basenames still match exactly (the file name embeds the session id).
  // (2) active link -- the entry is flagged active (it is the reporting
  //     bridge's own live session) and it is the only unclaimed active entry
  //     in a workspace that has exactly one unclaimed online room.
  // (3) embedded-id link -- the session id embedded in the entry's session
  //     file name ("<timestamp>_<id>.jsonl") matches the room (whose own id
  //     may itself be spelled as that file path), unique on both sides.
  // A paired entry is represented by its room row when the room is online
  // (the live row wins; roomRow folds in the entry's title/counts), and by
  // its own session row when the room is offline (the room row is dropped).
  // Unpaired rows are never touched, so a pairing can only collapse two
  // spellings of one session, never two different sessions.
  const paired = new Map<string, SessionEntry>()
  const pairedEntryIds = new Set<string>()
  const fileNameOf = (value: string) => value.replace(/\\/g, "/").split("/").filter(Boolean).pop() || ""
  const sessionByFile = new Map<string, SessionEntry>()
  for (const session of sessions) {
    if (session.path && !session.deleted) sessionByFile.set(fileNameOf(session.path), session)
  }
  for (const room of mine) {
    if (byId.has(room.id)) continue
    const entry = sessionByFile.get(fileNameOf(room.id))
    if (entry && !pairedEntryIds.has(entry.id)) {
      paired.set(room.id, entry)
      pairedEntryIds.add(entry.id)
    }
  }
  // (3) embedded-id link -- a session file name embeds the session id
  //     ("<timestamp>_<id>.jsonl", minted by pi), so an entry whose own id
  //     is spelled differently (the file path itself, or an unrelated
  //     manifest spelling) still names the room's session as long as its
  //     path points at the room's session file; symmetrically, a room id
  //     spelled as a file path embeds the bare id of its entry. The file
  //     link above misses both: it compares whole basenames, which only
  //     line up when BOTH sides carry the path spelling. Pairing here
  //     requires an exact embedded-id match that is unique on both sides,
  //     so it cannot merge two different sessions; anything ambiguous
  //     stays unpaired and both rows are kept.
  const roomIds = new Set(mine.map((room) => room.id))
  const embeddedIdOf = embeddedSessionIdOf
  const roomsByEmbeddedId = new Map<string, RoomInfo[]>()
  for (const room of mine) {
    if (byId.has(room.id) || paired.has(room.id)) continue
    const key = embeddedIdOf(room.id) || room.id
    const list = roomsByEmbeddedId.get(key) || []
    list.push(room)
    roomsByEmbeddedId.set(key, list)
  }
  const entriesByEmbeddedId = new Map<string, SessionEntry[]>()
  for (const session of sessions) {
    if (session.deleted || pairedEntryIds.has(session.id) || roomIds.has(session.id)) continue
    const key = embeddedIdOf(session.path) || embeddedIdOf(session.id)
    if (!key) continue
    const list = entriesByEmbeddedId.get(key) || []
    list.push(session)
    entriesByEmbeddedId.set(key, list)
  }
  for (const [key, roomList] of roomsByEmbeddedId) {
    const entryList = entriesByEmbeddedId.get(key) || []
    if (roomList.length === 1 && entryList.length === 1) {
      paired.set(roomList[0].id, entryList[0])
      pairedEntryIds.add(entryList[0].id)
    }
  }
  const unclaimedOnlineByCwd = new Map<string, RoomInfo[]>()
  for (const room of mine) {
    if (!room.online || byId.has(room.id) || paired.has(room.id)) continue
    const key = pathKeyOf(room.cwd, device.platform)
    const list = unclaimedOnlineByCwd.get(key) || []
    list.push(room)
    unclaimedOnlineByCwd.set(key, list)
  }
  const activeByCwd = new Map<string, SessionEntry[]>()
  for (const session of sessions) {
    if (!session.active || session.deleted || pairedEntryIds.has(session.id) || roomIds.has(session.id)) continue
    const key = pathKeyOf(session.cwd, device.platform)
    const list = activeByCwd.get(key) || []
    list.push(session)
    activeByCwd.set(key, list)
  }
  for (const [key, roomList] of unclaimedOnlineByCwd) {
    const entryList = activeByCwd.get(key) || []
    if (roomList.length === 1 && entryList.length === 1) {
      paired.set(roomList[0].id, entryList[0])
      pairedEntryIds.add(entryList[0].id)
    }
  }
  const entryForRoom = (room: RoomInfo) => paired.get(room.id) ?? byId.get(room.id)
  // Entries whose live (online) room row represents them: skipped as
  // standalone session rows in the online branch below.
  const consumedEntryIds = new Set(mine.filter((room) => room.online && paired.has(room.id)).map((room) => paired.get(room.id)!.id))
  if (!device.online) {
    const fromIndex = sessions.filter((session) => !session.deleted).map((session) => sessionRow(session, false))
    const known = new Set(fromIndex.map((row) => row.id))
    const extras = mine.filter((room) => !known.has(room.id) && !paired.has(room.id))
    const live = extras.filter((room) => room.online).map((room) => roomRow(room, false, entryForRoom(room)))
    const idle = extras.filter((room) => !room.online).map((room) => roomRow(room, false, entryForRoom(room)))
    fromIndex.sort((a, b) => b.updatedAt - a.updatedAt)
    return authorized(withSessionLineage(disambiguateLiveRowTitles(uniqueRows([...live, ...fromIndex, ...idle]), liveRoomIds, device.platform), sessions, listTruncated, device.platform))
  }
  const roomById = new Map(mine.map((room) => [room.id, room]))
  const active = mine.filter((room) => room.online).map((room) => roomRow(room, true, entryForRoom(room)))
  const activeIds = new Set(active.map((row) => row.id))
  const indexedActive: ListedSession[] = []
  const rest: ListedSession[] = []
  for (const session of sessions) {
    if (session.deleted || activeIds.has(session.id) || consumedEntryIds.has(session.id)) continue
    const room = roomById.get(session.id)
    const online = !!(room && room.online)
    if (online) indexedActive.push(sessionRow(session, true))
    else rest.push(sessionRow(session, false))
  }
  rest.sort((a, b) => b.updatedAt - a.updatedAt)
  // Device is online, offline room not yet in index (just closed, manifest pending): keep at list tail for viewing rather than dropping
  const indexed = new Set(sessions.map((session) => session.id))
  const idle = mine.filter((room) => !room.online && !indexed.has(room.id) && !paired.has(room.id)).map((room) => roomRow(room, false, entryForRoom(room)))
  return authorized(withSessionLineage(disambiguateLiveRowTitles(uniqueRows([...active, ...indexedActive, ...rest, ...idle]), liveRoomIds, device.platform), sessions, listTruncated, device.platform))
}

/** Session id embedded in a session file name ("<timestamp>_<id>.jsonl"),
 *  read off a path-shaped value or an id spelled as one; "" when absent.
 *  Same derivation as mergeDeviceSessions' embedded-id link. */
function embeddedSessionIdOf(value: string): string {
  if (!value || !value.includes("_")) return ""
  const base = value.replace(/\\/g, "/").split("/").filter(Boolean).pop() || ""
  const stem = base.replace(/\.jsonl$/i, "")
  const id = stem.replace(/^(?:\d+|\d{4}-\d{2}-\d{2}(?:T[\d:.-]+Z?)?)_/, "")
  return id === stem ? "" : id
}

/**
 * B-1 cross-device attribution. mergeDeviceSessions collapses the
 * spellings of one session WITHIN a device, but the same session can
 * still be claimed by two devices at once: every attach publishes its
 * whole session-library scan, so two bridges that see the same session
 * files (two installs sharing one session root, a synced ~/.pi) each
 * list every session, and the sidebar grows a second row under the
 * wrong device. That row opens an unloaded "shadow" view that would
 * load the session on the wrong device if the user sent from it --
 * forking a session another device's pi owns.
 *
 * Attribution runs where all devices' rows meet. Rows are keyed by the
 * actual session id (legacy room rows may spell it as a file path),
 * falling back to the filename only when there is no id. A key claimed by rows of
 * exactly one device is left untouched, so same-device rows are never
 * collapsed here. For a contested key exactly one device keeps its
 * row(s): a device whose row is a live room (online + openable -- the
 * pi is actually running there) always wins; otherwise the first
 * claimant in row order wins (callers pass devices online-first, so an
 * online claimant beats an offline one). The losing rows are dropped
 * outright: no cross-device reference row remains, so there is no
 * shadow view to send from.
 */
export function attributeSessionsAcrossDevices<T extends ListedSession & { deviceId: string }>(rows: readonly T[]): T[] {
  // A Pi header id wins over a path hint. A custom prefix in a copied
  // filename cannot split two rows with the same real id. Only decode a
  // path-shaped id on legacy room rows.
  const keyOf = (row: T): string =>
    (/\.jsonl$/i.test(row.id) && embeddedSessionIdOf(row.id)) || row.id || embeddedSessionIdOf(row.path || "")
  const keys = rows.map(keyOf)
  // A large shared library can repeat every id on several devices. Keep
  // the first claimant until a live room appears, then keep that first
  // live claimant. All rows belonging to the winning device survive.
  const owner = new Map<string, T>()
  rows.forEach((row, index) => {
    const key = keys[index]
    if (!key) return
    const previous = owner.get(key)
    if (!previous || (!(previous.online && previous.openable) && row.online && row.openable)) owner.set(key, row)
  })
  return rows.filter((row, index) => !keys[index] || row.deviceId === owner.get(keys[index])?.deviceId)
}

export function groupListedSessions(rows: ListedSession[], platform?: string | null): { cwd: string; items: ListedSession[] }[] {
  const groups = new Map<string, { cwd: string; items: ListedSession[] }>()
  for (const row of rows) {
    const key = pathKeyOf(row.cwd, platform)
    const group = groups.get(key)
    if (group) group.items.push(row)
    else groups.set(key, { cwd: row.cwd || "", items: [row] })
  }
  return [...groups.values()]
}

/** A host can report "already running" before the roster arrives. Wait for
 * that room to be online on this device before opening it or sending a draft. */
export function reportedStartState(
  watch: Pick<PendingStart, "kind" | "key" | "launchId">,
  device: Pick<Device, "id" | "platform">,
  roomId: string,
  rooms: readonly RoomInfo[],
): "ready" | "wait" | "mismatch" {
  if (watch.kind === "session" && watch.key !== roomId) return "mismatch"
  const room = rooms.find(item => item.id === roomId)
  if (!room?.online) return "wait"
  if (watch.launchId && room.launchId !== watch.launchId) return "mismatch"
  if (roomDeviceId(room) !== device.id) return "mismatch"
  if (watch.kind === "cwd" && room.cwd && !samePath(room.cwd, watch.key, device.platform)) return "mismatch"
  return "ready"
}

export function findStartedRoom(
  watch: Omit<PendingStart, "at"> & { seen: Set<string> },
  deviceId: string,
  rooms: RoomInfo[],
  platform?: string | null,
): RoomInfo | null {
  if (watch.kind === "session") {
    return rooms.find(room => room.id === watch.key && room.online && roomDeviceId(room) === deviceId) || null
  }
  if (watch.launchId) {
    return rooms.find(room => room.online && room.launchId === watch.launchId &&
      (!watch.reportedRoomId || room.id === watch.reportedRoomId) &&
      roomDeviceId(room) === deviceId && samePath(room.cwd, watch.key, platform)) ?? null
  }
  if (watch.reportedRoomId) {
    return rooms.find(room => room.id === watch.reportedRoomId && room.online && roomDeviceId(room) === deviceId &&
      samePath(room.cwd, watch.key, platform)) ?? null
  }
  const matches = rooms.filter(
    (room) => room.online && roomDeviceId(room) === deviceId && samePath(room.cwd, watch.key, platform) && !watch.seen.has(room.id),
  )
  // When two rooms share cwd, pick the **most recently active** one (matches relay onlineRoomByCwd).
  // Fall back to "last in list" when old relay omits lastActivity (all 0), matching legacy behavior.
  if (!matches.length) return null
  return matches.reduce((best, room) => ((room.lastActivity || 0) >= (best.lastActivity || 0) ? room : best), matches[0])
}

export function baseName(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || cwd
}

function uniqueRows(rows: ListedSession[]): ListedSession[] {
  const seen = new Set<string>()
  const out: ListedSession[] = []
  for (const row of rows) {
    if (!row.id || seen.has(row.id)) continue
    seen.add(row.id)
    out.push(row)
  }
  return out
}

function placeholderDevice(id: string, accountId?: string): Device {
  return {
    id,
    accountId: accountId || "admin",
    name: id,
    platform: "",
    online: false,
    projects: [],
    browseRoots: [],
    lastAttachAt: null,
    firstSeenAt: null,
    windowExpiresAt: null,
    auth: null,
    paired: false,
    latencyMs: null,
    features: [],
    trash: false,
  }
}

/**
 * Crypto Phase 3: a firstMessage field in envelope form ({enc:1, ct})
 * yields its ct; plaintext strings and anything else yield null. The
 * envelope shape check lives here so room rows, session rows and archive
 * rows all recognize exactly the same form.
 */
export function firstMessageEncOf(raw: unknown): string | null {
  if (!isRecord(raw) || raw.enc !== 1 || typeof raw.ct !== "string" || !raw.ct) return null
  return raw.ct
}

function sessionGeneration(value: unknown): { clearedAt?: number } {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? { clearedAt: value } : {}
}

function parseRoom(raw: unknown): RoomInfo {
  const rec = isRecord(raw) ? raw : {}
  const waiting = parseRoomWaiting(rec.waiting)
  const waitingPrompt = parseRoomWaitingPrompt(rec.waitingPrompt)
  const lastEvent = parseRoomLastEvent(rec.lastEvent)
  const firstMessageEnc = firstMessageEncOf(rec.firstMessage)
  const encReason = parseEncReason(rec.encReason)
  return {
    ...sessionGeneration(rec.clearedAt),
    ...(rec.online === true && startIdOf(rec.launchId) ? { launchId: String(rec.launchId) } : {}),
    id: typeof rec.id === "string" ? rec.id : "",
    label: typeof rec.label === "string" ? rec.label : null,
    name: typeof rec.name === "string" && rec.name ? rec.name : null,
    firstMessage: typeof rec.firstMessage === "string" && rec.firstMessage ? rec.firstMessage : null,
    ...(firstMessageEnc ? { firstMessageEnc } : {}),
    ...(rec.requiresSealedContent === true && { requiresSealedContent: true }),
    ...(rec.enc === 1 ? { enc: true } : rec.enc === 0 ? { enc: false } : {}),
    ...(encReason ? { encReason } : {}),
    ...(rec.historyIncomplete === true ? { historyIncomplete: true } : {}),
    ...(rec.receiptState === "pending" || rec.receiptState === "unavailable" ? { receiptState: rec.receiptState } : {}),
    ...(rec.writePending === true && rec.writeConflict === true ? { writeConflict: true } : {}),
    ...(rec.writePending === true ? { writePending: true } : {}),
    ...(typeof rec.dropped === "number" && Number.isSafeInteger(rec.dropped) && rec.dropped > 0 ? { dropped: rec.dropped } : {}),
    ...(rec.fileCapped === true ? { fileCapped: true } : {}),
    ...(rec.fileWarned === true ? { fileWarned: true } : {}),
    cwd: typeof rec.cwd === "string" ? rec.cwd : null,
    online: rec.online === true,
    busy: rec.busy === true,
    viewers: typeof rec.viewers === "number" ? rec.viewers : 0,
    lastActivity: typeof rec.lastActivity === "number" ? rec.lastActivity : 0,
    ...(typeof rec.eventAt === "number" && Number.isFinite(rec.eventAt) && rec.eventAt >= 0 ? { eventAt: rec.eventAt } : {}),
    ...(rec.turnStopped === true ? { turnStopped: true } : {}),
    ...(typeof rec.hostRevision === "string" && /^[a-f0-9]{16}$/.test(rec.hostRevision) ? { hostRevision: rec.hostRevision } : {}),
    ...(typeof rec.piVersion === "string" && rec.piVersion.trim() ? { piVersion: rec.piVersion.trim().slice(0, 64) } : {}),
    ...(typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0 ? { createdAt: rec.createdAt } : {}),
    accountId: typeof rec.accountId === "string" ? rec.accountId : undefined,
    deviceId: typeof rec.deviceId === "string" && rec.deviceId ? rec.deviceId : undefined,
    ...(waiting !== undefined ? { waiting } : {}),
    ...(waitingPrompt !== undefined ? { waitingPrompt } : {}),
    ...(lastEvent !== undefined ? { lastEvent } : {}),
  }
}

/** room.activity (design D §2.3): validate lastEvent; absent field = old relay (undefined). Malformed shape records null (no event), never guesses. */
function parseRoomLastEvent(raw: unknown): RoomLastEvent | null | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return null
  const type = typeof raw.type === "string" ? raw.type : ""
  if (!type) return null
  const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0
  const out: RoomLastEvent = { type, at }
  if (typeof raw.toolName === "string" && raw.toolName) out.toolName = raw.toolName
  return out
}

/**
 * room.dialogs (P9 A): validate waiting[]. Drop invalid items (never guess); cap at ROOM_WAITING_MAX;
 * dialogId must be a non-empty string (lookup and dedup key), other fields default to zero values. Absent field = old relay,
 * returning undefined to distinguish "old relay omitted" from "new relay explicitly empty".
 */
function parseRoomWaiting(raw: unknown): RoomWaiting[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return []
  const out: RoomWaiting[] = []
  for (const item of raw) {
    if (out.length >= ROOM_WAITING_MAX) break
    if (!isRecord(item)) continue
    const dialogId = typeof item.dialogId === "string" ? item.dialogId : ""
    if (!dialogId) continue
    const waiting: RoomWaiting = {
      dialogId,
      kind: typeof item.kind === "string" ? item.kind : "",
      startedAt: typeof item.startedAt === "number" && Number.isFinite(item.startedAt) ? item.startedAt : 0,
    }
    if (typeof item.title === "string" && item.title) waiting.title = item.title
    if (typeof item.titleEnc === "string" && item.titleEnc) waiting.titleEnc = item.titleEnc.slice(0, TITLE_ENC_MAX_CHARS)
    if (typeof item.timeout === "number" && Number.isFinite(item.timeout) && item.timeout > 0) waiting.timeout = item.timeout
    if (item.answerable === true) waiting.answerable = true
    out.push(waiting)
  }
  return out
}

/** room.dialogs (P9 A): validate waitingPrompt; null / absent = not waiting. */
function parseRoomWaitingPrompt(raw: unknown): RoomWaitingPrompt | null | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return null
  const title = typeof raw.title === "string" ? raw.title : ""
  const kind = typeof raw.kind === "string" ? raw.kind : ""
  // (b+) a sealed prompt carries its title only as titleEnc: it still
  // counts as "waiting", the title simply arrives later via decryption.
  const titleEnc = typeof raw.titleEnc === "string" && raw.titleEnc ? raw.titleEnc.slice(0, TITLE_ENC_MAX_CHARS) : ""
  if (!title && !kind && !titleEnc) return null
  const out: RoomWaitingPrompt = {
    kind,
    title,
    at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0,
  }
  if (titleEnc) out.titleEnc = titleEnc
  return out
}


function parseDevice(raw: unknown): Device | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null
  const projects = Array.isArray(raw.projects) ? raw.projects.filter((item): item is string => typeof item === "string" && !!item) : []
  // P9 B: features sent by relay only while device is online (attach capability intersection); default [] when offline / old relay.
  const features = Array.isArray(raw.features) ? raw.features.filter((item): item is string => typeof item === "string" && !!item) : []
  // P9 C: browsable root directories (device.browse.roots); default [] = folder browsing disabled
  const browseRoots = Array.isArray(raw.browseRoots)
    ? raw.browseRoots.filter((item): item is string => typeof item === "string" && !!item.trim()).slice(0, BROWSE_ROOTS_MAX)
    : []
  return {
    id: raw.id,
    accountId: typeof raw.accountId === "string" && raw.accountId ? raw.accountId : "admin",
    name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
    platform: typeof raw.platform === "string" ? raw.platform : "",
    online: raw.online === true,
    projects,
    browseRoots,
    lastAttachAt: typeof raw.lastAttachAt === "number" ? raw.lastAttachAt : null,
    firstSeenAt: typeof raw.firstSeenAt === "number" ? raw.firstSeenAt : null,
    windowExpiresAt: typeof raw.windowExpiresAt === "number" && Number.isFinite(raw.windowExpiresAt) && raw.windowExpiresAt > 0 ? raw.windowExpiresAt : null,
    auth: raw.auth === "token" || raw.auth === "shared" || raw.auth === "key" ? raw.auth : null,
    ...(typeof raw.pairRef === "string" && /^[0-9a-f-]{36}$/.test(raw.pairRef) ? { pairRef: raw.pairRef } : {}),
    ...(typeof raw.keyFp === "string" && raw.keyFp ? { keyFp: raw.keyFp } : {}),
    paired: raw.paired === true || raw.auth === "key",
    // Latency allowlist: finite non-negative numbers only; absent / null / string / negative -> null (never write "no sample" as 0ms)
    latencyMs:
      typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0
        ? Math.round(raw.latencyMs)
        : null,
    // Bridge presence from the relay roster; an old relay omits the field
    // and must not read as "bridge missing", so only an explicit false counts.
    bridgeOnline: raw.bridgeOnline !== false,
    features,
    ...(typeof raw.libraryRev === "number" && Number.isSafeInteger(raw.libraryRev) && raw.libraryRev > 0 ? { libraryRev: raw.libraryRev } : {}),
    ...(sessionAccess.is(raw.sessionAccess) && accessRevision.is(raw.accessRevision) && {
      sessionAccess: raw.sessionAccess, accessRevision: raw.accessRevision,
    }),
    ...(typeof raw.requiresSealedContent === "boolean" && { requiresSealedContent: raw.requiresSealedContent }),
    trash: raw.trash === true,
  }
}

/** Sanitize list_dirs reply (forwarded verbatim from attach): trust only non-empty name / path strings, cap at 500.
 *  Empty path indicates missing required field -- caller (useRelay.listDirs) reports bad_reply instead of browsing partial results. */
export function parseDirList(raw: unknown): DirListResult {
  const rec = isRecord(raw) ? raw : {}
  const entries: DirEntry[] = []
  for (const item of Array.isArray(rec.entries) ? rec.entries : []) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name || typeof item.path !== "string" || !item.path) continue
    entries.push({ name: item.name, path: item.path })
    if (entries.length >= DIR_LIST_MAX) break
  }
  return {
    root: typeof rec.root === "string" ? rec.root : "",
    path: typeof rec.path === "string" ? rec.path : "",
    parent: typeof rec.parent === "string" && rec.parent ? rec.parent : null,
    entries,
    ...(rec.truncated === true && typeof rec.nextAfter === "string" && rec.nextAfter === entries.at(-1)?.name &&
      rec.nextAfter.length <= 255 && !/[\r\n/]/.test(rec.nextAfter) ? { nextAfter: rec.nextAfter } : {}),
    truncated: rec.truncated === true || (Array.isArray(rec.entries) && rec.entries.length > DIR_LIST_MAX),
  }
}

function parseLastModel(raw: unknown): SessionLastModel | undefined {
  if (!isRecord(raw)) return undefined
  const modelId =
    typeof raw.modelId === "string" && raw.modelId.trim()
      ? raw.modelId.trim()
      : typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : ""
  if (!modelId) return undefined
  const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : ""
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : ""
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  }
}

function parseSession(raw: unknown): SessionEntry | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null
  if (raw.deleted === true) return null
  const firstMessageEnc = firstMessageEncOf(raw.firstMessage)
  const lastModel = parseLastModel(raw.lastModel)
  const lastThinkingLevel = typeof raw.lastThinkingLevel === "string" && raw.lastThinkingLevel.trim() ? raw.lastThinkingLevel.trim() : ""
  return {
    ...sessionGeneration(raw.clearedAt),
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : "",
    firstMessage: typeof raw.firstMessage === "string" ? raw.firstMessage : "",
    ...(firstMessageEnc ? { firstMessageEnc } : {}),
    path: typeof raw.path === "string" ? raw.path : "",
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    messageCount: typeof raw.messageCount === "number" ? raw.messageCount : 0,
    sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    active: raw.active === true,
    online: raw.online === true,
    deleted: false,
    parentSession: typeof raw.parentSession === "string" && raw.parentSession ? raw.parentSession : null,
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  }
}

function sessionRow(session: SessionEntry, openable: boolean): ListedSession {
  return {
    ...sessionGeneration(session.clearedAt),
    ...(session.fileRevision && { fileRevision: session.fileRevision }),
    ...(session.firstMessageEnc && { enc: true }),
    id: session.id,
    title: sessionTitleOf(session),
    firstMessage: session.firstMessage || undefined,
    path: session.path || undefined,
    cwd: session.cwd,
    online: openable,
    busy: false,
    viewers: 0,
    messageCount: session.messageCount,
    updatedAt: session.updatedAt,
    openable,
    ...(session.lastModel ? { lastModel: session.lastModel } : {}),
    ...(session.lastThinkingLevel ? { lastThinkingLevel: session.lastThinkingLevel } : {}),
  }
}

function roomRow(room: RoomInfo, openable: boolean, session?: SessionEntry | null): ListedSession {
  return {
    ...sessionGeneration(room.clearedAt ?? session?.clearedAt),
    ...(session?.id === room.id && session.fileRevision && { fileRevision: session.fileRevision }),
    id: room.id,
    // Rooms first: room.name updates with roster broadcasts and is fresher than manifest entries
    title: sessionTitleOf(room, session),
    firstMessage: session?.firstMessage || room.firstMessage || undefined,
    path: session?.path || undefined,
    cwd: room.cwd || "",
    online: openable && room.online,
    busy: room.busy,
    viewers: room.viewers,
    // P5 G3: fall back room message count / time to matching manifest row (session file) and room activity time, picking the newer;
    // stays 0 if neither exists (no timestamp shown at row end, §1.9). Previously hardcoded to 0, hiding time on online rows and counts on menus.
    // Use eventAt whenever relay has seen an event (> 0): session file mtime can bump on rename/restart writes and disagree with status line
    messageCount: session?.messageCount ?? 0,
    updatedAt: room.eventAt ? room.eventAt : Math.max(session?.updatedAt || 0, roomActivityAt(room)),
    openable,
    // Only present when the relay stated the room's encryption flag, so
    // rows built from old relays keep their exact previous shape.
    ...(room.enc !== undefined ? { enc: room.enc } : {}),
    ...(room.encReason !== undefined ? { encReason: room.encReason } : {}),
    // Same presence discipline for the room creation time: rows built
    // from old relays keep their exact previous shape.
    ...(room.createdAt !== undefined ? { createdAt: room.createdAt } : {}),
    ...(session?.lastModel ? { lastModel: session.lastModel } : {}),
    ...(session?.lastThinkingLevel ? { lastThinkingLevel: session.lastThinkingLevel } : {}),
  }
}

/**
 * Room "last meaningful event" timestamp: sidebar / mobile list time column shares the same source as status line.
 * Trust eventAt exclusively when new relay supplies it (unaffected by viewer join, commands, register, disconnect); fall back to lastActivity on old relays.
 */
export function roomActivityAt(room: Pick<RoomInfo, "eventAt" | "lastActivity">): number {
  return room.eventAt !== undefined ? room.eventAt : room.lastActivity || 0
}

/** Local wall-clock "HH:MM" (24h), or "HH:MM:SS" with seconds, for a ms-epoch timestamp. */
function startTimeLabelOf(ms: number, seconds = false): string {
  const date = new Date(ms)
  const minute = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  return seconds ? `${minute}:${String(date.getSeconds()).padStart(2, "0")}` : minute
}

/** Short disambiguator for same-name sessions starting in the same second: trailing alphanumerics of id (UUIDv7 prefixes sort by time so nearly identical), growing from 4 chars until unique. */
function shortCodesOf(ids: readonly string[]): string[] {
  const tails = ids.map((id) => id.replace(/[^0-9a-z]/gi, "").toLowerCase())
  const longest = Math.max(0, ...tails.map((tail) => tail.length))
  for (let size = 4; size < longest; size += 1) {
    const codes = tails.map((tail) => tail.slice(-size))
    if (new Set(codes).size === codes.length) return codes
  }
  return tails
}

/**
 * D (U1 residual): two live sessions in one workspace that are both
 * unnamed and have not exchanged a message yet collapse onto the same
 * row title -- every step of the title chain is empty by construction,
 * so both land on the folder name and the rows are indistinguishable.
 * Stored-session rows can be told apart by first message / file time;
 * brand-new live rows have neither, so group the live rows of this
 * device by (cwd, title) and, where a group has more than one row,
 * suffix each title with the room's start time ("· HH:MM", from the
 * immutable createdAt). Rows created in the same minute get the start
 * second instead ("· HH:MM:SS"); rows created in the same second also
 * get a short code from the id tail. Only rows backed by an online room
 * that carried createdAt take part; every other row keeps its exact title.
 */
function disambiguateLiveRowTitles(rows: ListedSession[], liveRoomIds: ReadonlySet<string>, platform?: string | null): ListedSession[] {
  const groups = new Map<string, ListedSession[]>()
  for (const row of rows) {
    if (row.createdAt === undefined || !liveRoomIds.has(row.id)) continue
    const key = `${pathKeyOf(row.cwd, platform)}${row.title}`
    const list = groups.get(key)
    if (list) list.push(row)
    else groups.set(key, [row])
  }
  const suffixById = new Map<string, string>()
  const countsOf = (labels: readonly string[]) => {
    const counts = new Map<string, number>()
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
    return counts
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const minutes = list.map((row) => startTimeLabelOf(row.createdAt as number))
    const seconds = list.map((row) => startTimeLabelOf(row.createdAt as number, true))
    const minuteCounts = countsOf(minutes)
    const codeById = new Map<string, string>()
    for (const [second, count] of countsOf(seconds)) {
      if (count < 2) continue
      const same = list.filter((_, index) => seconds[index] === second)
      const codes = shortCodesOf(same.map((row) => row.id))
      same.forEach((row, index) => codeById.set(row.id, codes[index]))
    }
    list.forEach((row, index) => {
      const code = codeById.get(row.id)
      if ((minuteCounts.get(minutes[index]) as number) < 2) suffixById.set(row.id, ` · ${minutes[index]}`)
      else suffixById.set(row.id, code ? ` · ${seconds[index]} · ${code}` : ` · ${seconds[index]}`)
    })
  }
  if (!suffixById.size) return rows
  return rows.map((row) => {
    const suffix = suffixById.get(row.id)
    return suffix ? { ...row, title: `${row.title}${suffix}` } : row
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
