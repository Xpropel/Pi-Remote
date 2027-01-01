/**
 * Cross-platform Mobile Live Activity bridge & pure state-derivation helpers:
 *   - Android 16+ Live Updates (OPPO / OnePlus ColorOS 16 & 17 Fluid Cloud)
 *   - iOS 16.1+ Dynamic Island & Lock Screen Live Activities (ActivityKit + WidgetKit)
 *
 * Strictly English capsule status words:
 *   - "Working"  : model is busy / generating text (not in a thinking block, not running a script)
 *   - "Thinking" : model is actively reasoning inside a thinking block
 *   - "Running"  : waiting for a script / tool execution (bash, powershell, edit, etc.)
 *   - "Asking"   : model is asking the user a question (`ask_user` / input / choice) and waiting for reply
 *   - "Confirm"  : waiting for tool approval / permission confirmation
 *   - "Worked"   : model finished replying cleanly
 *   - "Failed"   : turn ended with an error
 *
 * Expanded Fluid Cloud card content:
 *   - When the model reports task nodes (`taskList`), shows up to 3 focused task lines
 *     (completed / active / upcoming) plus real milestone progress.
 *   - When there is no task list, shows live thinking content, active tool/script detail,
 *     or current model activity.
 *
 * Pure TypeScript (no React runtime dependency) so Node unit tests can import
 * and verify state derivation directly.
 */
import { boundedText, replaceAsciiControls } from "../lib/plainText.ts"
import { dialogIsApproval } from "../pi/model/dialogCard.ts"
import { isAndroidNative, isNativeApp, type StorageLike } from "../relay/relayEndpoint.ts"

export const LIVE_UPDATE_ENABLED_KEY = "pi_remote_android_live_update_v1"
export const LIVE_UPDATE_PREF_EVENT = "pi-remote:live-update-pref"

export type LiveUpdatePhase = "idle" | "working" | "thinking" | "running" | "asking" | "waiting" | "done" | "error"

export interface LiveUpdatePayload {
  phase: LiveUpdatePhase
  chip?: string
  title?: string
  detail?: string
  /** Active conversation title (Row 1 main bold title of the expanded Fluid Cloud card). */
  sessionTitle?: string
  /** Active model provider ID (drives provider brand icon on the Fluid Cloud card). */
  modelProvider?: string
  /** Active model ID shown on Row 2 alongside context ring and elapsed duration. */
  modelId?: string
  /** Context window usage percentage (0..100 integer) when trusted, omitted when unknown. */
  contextPercent?: number
  /** Current active task line ("▸ ...") or completed summary ("✓ ...") when task list exists. */
  activeTask?: string
  /** Live thinking excerpt / running script / tool call detail (Row 3 when no task, Row 4 when task active). */
  liveActivityText?: string
  /** Optional 3-node task lines (done / active / upcoming) for the expanded Fluid Cloud card. */
  taskLines?: readonly string[]
  /** Optional deterministic progress (0..100) when task nodes are active. */
  progress?: number
  taskCompleted?: number
  taskTotal?: number
  startedAt?: number
  roomId?: string
}

export interface LiveUpdateStatus {
  supported: boolean
  sdkInt: number
  notificationGranted: boolean
  canPostPromoted: boolean
  hasPromotableLast: boolean
  ignoringBatteryOptimizations?: boolean
  phase: string
}

export interface LiveUpdateTaskLike {
  id: string
  content: string
  status: "pending" | "in_progress" | "completed"
  activeForm?: string
}

export interface LiveUpdateDialogLike {
  dialogId?: string
  kind?: string
  title?: string
  options?: readonly string[]
  message?: string
}

export interface LiveUpdatePromptLike {
  kind?: string
  title?: string
}

export interface LiveUpdateRoomLike {
  id: string
  online?: boolean
  busy?: boolean
  lastActivity?: number
  lastEvent?: { type?: string; toolName?: string; at?: number } | null
  waiting?: readonly LiveUpdateDialogLike[]
  waitingPrompt?: LiveUpdatePromptLike | null | unknown
}

export interface LiveUpdateTurnEndLike {
  seq: number
  at: number
  roomId: string
  error: boolean
}

export interface LiveUpdateInput {
  authed: boolean
  roomId: string
  busy: boolean
  activity?: string
  /** Display title of the currently active conversation (Row 1 of the expanded Fluid Cloud card). */
  sessionTitle?: string
  /** Optional map of roomId -> display title for background rooms. */
  sessionTitlesByRoom?: Readonly<Record<string, string>>
  /** Active model provider ID (e.g. "deepseek", "anthropic", "openai"). */
  modelProvider?: string
  /** Active model ID (e.g. "deepseek-v4.1-flash-1017"). */
  modelId?: string
  /** Context window usage fraction (0..1, e.g. 0.24 = 24%) or null when unavailable. */
  contextPercent?: number | null
  /**
   * Authoritative active tool/script name in the currently subscribed room.
   * Pass `""` when subscribed and no tool is executing (prevents stale `room.lastEvent`
   * from lingering as "Running" after `tool_execution_end`). Omit (`undefined`) when
   * only room summaries are available.
   */
  runningToolName?: string
  /** Optional short command/target for the running tool (e.g. "npm test" or "MainActivity.java"). */
  runningToolCommand?: string
  /** True when the live assistant message currently ends with an active thinking block. */
  liveThinkingActive?: boolean
  /** Latest live thinking snippet from the current assistant turn (when no task list). */
  liveThinkingText?: string
  /** Latest live response snippet from the current assistant turn (when no task list). */
  liveOutputText?: string
  /** Task checklist nodes reported by the model (`task_list_state`). */
  taskProgress?: { total: number; completed: number }
  taskList?: readonly LiveUpdateTaskLike[]
  dialogsCount: number
  hasUiPrompt: boolean
  /** Optional open dialog descriptors for distinguishing model questions (`Asking`) vs tool approvals (`Confirm`). */
  dialogs?: readonly LiveUpdateDialogLike[]
  /** Optional legacy uiPrompt descriptor when `dialogs` is empty. */
  uiPrompt?: LiveUpdatePromptLike | null
  rooms: readonly LiveUpdateRoomLike[]
  turnEnd?: LiveUpdateTurnEndLike | null
  roomTurnEnds?: readonly LiveUpdateTurnEndLike[]
  /** Last terminal turnEnd key already shown, so historical completions never replay on connect. */
  lastAnnouncedTurnKey?: string
}

export interface ThreeTaskSummary {
  lines: string[]
  completed: number
  total: number
  progress: number
  allComplete: boolean
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null
  } catch {
    return null
  }
}

// The default is a status-only card. Suppress live updates when storage
// is unavailable. A failed "off" write must still stop this WebView.
let mutedLocally = false

export function readAndroidLiveUpdateEnabled(storage?: StorageLike | null): boolean {
  if (storage === undefined && mutedLocally) return false
  const target = storage === undefined ? defaultStorage() : storage
  if (!target) return false
  try {
    const raw = target.getItem(LIVE_UPDATE_ENABLED_KEY)
    return raw === null || raw === "1" || raw === "true"
  } catch { return false }
}

export function writeAndroidLiveUpdateEnabled(enabled: boolean, storage?: StorageLike | null): boolean {
  const target = storage === undefined ? defaultStorage() : storage
  const value = enabled ? "1" : "0"
  let saved = false
  try {
    target?.setItem(LIVE_UPDATE_ENABLED_KEY, value)
    saved = target?.getItem(LIVE_UPDATE_ENABLED_KEY) === value
  } catch { /* caller reports the unavailable preference store */ }
  if (storage === undefined) {
    if (!enabled || saved) mutedLocally = !saved
    if (typeof window !== "undefined") window.dispatchEvent(new Event(LIVE_UPDATE_PREF_EVENT))
  }
  return saved
}

export function watchLiveUpdates(change: (enabled: boolean) => void) {
  const sync = () => change(readAndroidLiveUpdateEnabled())
  const changed = (event: StorageEvent) => {
    if (event.key === LIVE_UPDATE_ENABLED_KEY || event.key === null) sync()
  }
  window.addEventListener(LIVE_UPDATE_PREF_EVENT, sync)
  window.addEventListener("storage", changed)
  return () => {
    window.removeEventListener(LIVE_UPDATE_PREF_EVENT, sync)
    window.removeEventListener("storage", changed)
  }
}

/**
 * Strip all non-ASCII / CJK characters for strictly-English capsule chips and status headers.
 */
export function sanitizeEnglishLiveText(raw: string | null | undefined, fallback: string, maxLen = 64): string {
  const s = typeof raw === "string" ? raw : ""
  let out = ""
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code >= 0x20 && code <= 0x7e) out += s[i]
  }
  const cleaned = out.replace(/\s+/g, " ").trim()
  if (!cleaned) return fallback
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned
}

/**
 * Clean readable card detail text (task node titles, live thinking excerpts, tool commands):
 * removes control chars and noisy markdown formatting while preserving clear Unicode text.
 */
export function sanitizeCardText(raw: string | null | undefined, fallback: string, maxLen = 120): string {
  const s = typeof raw === "string" ? raw : ""
  const cleaned = replaceAsciiControls(s, " ")
    .replace(/[`*_~#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
  return cleaned ? fitLiveText(cleaned, maxLen) : fallback
}

function fitLiveText(text: string, maxLen: number): string {
  if (maxLen <= 0) return ""
  if (text.length <= maxLen) return text
  return `${boundedText(text, maxLen - 1).trimEnd()}…`
}

/**
 * Extract the most recent readable line/sentence from a live streaming thinking or text block.
 */
export function extractLatestLiveSnippet(raw: string | null | undefined, maxLen = 96): string {
  if (typeof raw !== "string" || maxLen <= 0) return ""
  // This runs during streaming. Walk back only as far as the last usable
  // line, including when the next line is still just a list marker.
  let end = raw.length
  while (end > 0) {
    const start = raw.lastIndexOf("\n", end - 1) + 1
    const line = raw.slice(start, end)
      .replace(/^\s*[-*•\d.)]+\s*/, "")
      .replace(/[`*_~#>]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
    if (line.length >= 2) return fitLiveText(line, maxLen)
    end = start - 1
  }
  return ""
}

function taskLabelOf(task: LiveUpdateTaskLike): string {
  const raw = task.status === "in_progress" ? task.activeForm || task.content : task.content
  return sanitizeCardText(raw, "Task", 46)
}

/**
 * Select up to 3 focused task nodes for the expanded Fluid Cloud card:
 *   Row 1: Latest completed task  ("✓ ...")
 *   Row 2: Current working task   ("▸ ...")
 *   Row 3: Next upcoming task     ("○ ...")
 * Gracefully fills edge cases (start / end / all complete) in chronological order.
 */
export function selectThreeTaskNodes(tasks: readonly LiveUpdateTaskLike[] | null | undefined, counts?: LiveUpdateInput["taskProgress"]): ThreeTaskSummary | null {
  if (!tasks || !tasks.length) return null
  const visible = tasks.length
  let completed = 0
  let activeIdx = -1
  for (let i = 0; i < visible; i += 1) {
    if (tasks[i].status === "completed") completed += 1
    else if (tasks[i].status === "in_progress" && activeIdx < 0) activeIdx = i
  }
  const total = counts?.total ?? visible
  completed = counts?.completed ?? completed
  const allComplete = completed === total

  if (allComplete) {
    const tail = tasks.slice(Math.max(0, visible - 3))
    return {
      lines: tail.map((t) => `✓ ${taskLabelOf(t)}`),
      completed,
      total,
      progress: 100,
      allComplete: true,
    }
  }

  let doneTask: LiveUpdateTaskLike | null = null
  const activeTask: LiveUpdateTaskLike | null = activeIdx >= 0 ? tasks[activeIdx] : null
  let nextTask: LiveUpdateTaskLike | null = null

  if (activeIdx >= 0) {
    for (let i = activeIdx - 1; i >= 0; i -= 1) {
      if (tasks[i].status === "completed") {
        doneTask = tasks[i]
        break
      }
    }
    if (!doneTask) {
      for (let i = visible - 1; i >= 0; i -= 1) {
        if (tasks[i].status === "completed") {
          doneTask = tasks[i]
          break
        }
      }
    }
    for (let i = activeIdx + 1; i < visible; i += 1) {
      if (tasks[i].status === "pending") {
        nextTask = tasks[i]
        break
      }
    }
    if (!nextTask) {
      for (let i = 0; i < visible; i += 1) {
        if (tasks[i].status === "pending") {
          nextTask = tasks[i]
          break
        }
      }
    }
  } else {
    for (let i = visible - 1; i >= 0; i -= 1) {
      if (tasks[i].status === "completed") {
        doneTask = tasks[i]
        break
      }
    }
    for (let i = 0; i < visible; i += 1) {
      if (tasks[i].status === "pending") {
        nextTask = tasks[i]
        break
      }
    }
  }

  const lines: string[] = []
  const usedIds = new Set<string>()
  if (doneTask) {
    lines.push(`✓ ${taskLabelOf(doneTask)}`)
    usedIds.add(doneTask.id)
  }
  if (activeTask) {
    lines.push(`▸ ${taskLabelOf(activeTask)}`)
    usedIds.add(activeTask.id)
  }
  if (nextTask && !usedIds.has(nextTask.id)) {
    lines.push(`○ ${taskLabelOf(nextTask)}`)
    usedIds.add(nextTask.id)
  }

  // If fewer than 3 lines (e.g. first task active with no completed task yet, or final task active with no pending),
  // fill up to 3 lines cleanly with adjacent pending or completed tasks so the card stays rich.
  if (lines.length < 3) {
    for (let i = 0; i < visible && lines.length < 3; i += 1) {
      const t = tasks[i]
      if (usedIds.has(t.id)) continue
      if (t.status === "pending") {
        lines.push(`○ ${taskLabelOf(t)}`)
        usedIds.add(t.id)
      }
    }
  }
  if (lines.length < 3) {
    for (let i = visible - 1; i >= 0 && lines.length < 3; i -= 1) {
      const t = tasks[i]
      if (usedIds.has(t.id)) continue
      if (t.status === "completed") {
        lines.unshift(`✓ ${taskLabelOf(t)}`)
        usedIds.add(t.id)
      }
    }
  }

  const progress = Math.min(96, Math.max(4, Math.round(((completed + (activeTask ? 0.35 : 0)) / total) * 100)))
  return {
    lines: lines.slice(0, 3),
    completed,
    total,
    progress,
    allComplete: false,
  }
}

function isToolRunningEvent(lastEvent?: { type?: string; toolName?: string } | null): boolean {
  const evType = typeof lastEvent?.type === "string" ? lastEvent.type.toLowerCase() : ""
  return evType === "tool_execution_start" || evType === "tool_execution_update" || evType === "tool_start"
}

function isThinkingEvent(lastEvent?: { type?: string } | null): boolean {
  const evType = typeof lastEvent?.type === "string" ? lastEvent.type.toLowerCase() : ""
  return evType.includes("thinking")
}

function isThinkingActivity(activity?: string): boolean {
  return typeof activity === "string" && /\u601d\u8003|think/i.test(activity)
}

function formatToolRunDetail(toolName?: string, command?: string): string {
  const tool = sanitizeEnglishLiveText(toolName, "", 28)
  const cmd = sanitizeCardText(command, "", 68)
  if (tool && cmd) return `${tool} · ${cmd}`
  if (tool) return `Running ${tool}`
  if (cmd) return cmd
  return "Running script"
}

function workingDetailFor(activity?: string, lastEvent?: { type?: string } | null, liveOutputText?: string): string {
  const evType = typeof lastEvent?.type === "string" ? lastEvent.type.toLowerCase() : ""
  const act = typeof activity === "string" ? activity : ""
  if (evType.includes("compact") || /\u538b\u7f29|compact/i.test(act)) return "Compacting context"
  if (evType.includes("retry") || /\u91cd\u8bd5|retry/i.test(act)) return "Retrying request"
  const snippet = extractLatestLiveSnippet(liveOutputText, 92)
  if (snippet) return snippet
  return "Generating response"
}

function pickMostRecentRoom(rooms: readonly LiveUpdateRoomLike[], currentRoomId: string): LiveUpdateRoomLike | null {
  if (!rooms.length) return null
  const current = currentRoomId ? rooms.find((r) => r.id === currentRoomId) : null
  if (current) return current
  let best: LiveUpdateRoomLike | null = null
  for (const r of rooms) {
    if (!best || (r.lastActivity ?? 0) > (best.lastActivity ?? 0)) best = r
  }
  return best
}

export function formatContextRing(fraction?: number | null): string {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0) return ""
  const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)))
  const glyph = pct === 0 ? "○" : pct <= 35 ? "◔" : pct <= 65 ? "◑" : pct <= 89 ? "◕" : "●"
  return `${glyph} ${pct}%`
}

function normalizedContextPct(fraction?: number | null): number | undefined {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0) return undefined
  return Math.max(0, Math.min(100, Math.round(fraction * 100)))
}

function resolveSessionTitleForRoom(input: LiveUpdateInput, targetRoomId?: string): string | undefined {
  const rid = targetRoomId || input.roomId
  const raw =
    (rid && input.sessionTitlesByRoom?.[rid]) ||
    (!targetRoomId || targetRoomId === input.roomId ? input.sessionTitle : "") ||
    ""
  const clean = sanitizeCardText(raw, "", 56)
  return clean || undefined
}

function activeTaskLineOf(tasks: readonly LiveUpdateTaskLike[] | null | undefined, taskSummary: ThreeTaskSummary | null): string | undefined {
  if (!tasks?.length || !taskSummary) return undefined
  const active = tasks.find((t) => t.status === "in_progress")
  if (active) return `▸ ${taskLabelOf(active)}`
  if (taskSummary.allComplete) {
    const last = tasks[tasks.length - 1]
    return last ? `✓ ${taskLabelOf(last)}` : undefined
  }
  const next = tasks.find((t) => t.status === "pending")
  if (next) return `○ ${taskLabelOf(next)}`
  return taskSummary.lines[0]
}

function attachCardMeta(
  base: LiveUpdatePayload,
  input: LiveUpdateInput,
  opts: {
    targetRoomId?: string
    taskSummary?: ThreeTaskSummary | null
    statusWord?: string
    includeModel?: boolean
    liveActivityText?: string
  } = {},
): LiveUpdatePayload {
  const sessionTitle = resolveSessionTitleForRoom(input, opts.targetRoomId)
  const includeModel = opts.includeModel ?? (!opts.targetRoomId || opts.targetRoomId === input.roomId)
  const modelProvider = includeModel && input.modelProvider ? sanitizeEnglishLiveText(input.modelProvider, "", 28) : ""
  const modelId = includeModel && input.modelId ? sanitizeCardText(input.modelId, "", 32) : ""
  const contextPercent = includeModel ? normalizedContextPct(input.contextPercent) : undefined
  const liveActivityText = sanitizeCardText(opts.liveActivityText ?? base.detail, "", 120)
  const activeTask = opts.taskSummary ? activeTaskLineOf(input.taskList, opts.taskSummary) : undefined

  const merged: LiveUpdatePayload = {
    ...base,
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelId ? { modelId } : {}),
    ...(contextPercent !== undefined ? { contextPercent } : {}),
    ...(activeTask ? { activeTask } : {}),
    ...(liveActivityText ? { liveActivityText } : {}),
  }
  if (!opts.taskSummary || !opts.statusWord) return merged
  return {
    ...merged,
    title: `${opts.statusWord} · ${opts.taskSummary.completed}/${opts.taskSummary.total}`,
    detail: opts.taskSummary.lines.join("\n"),
    taskLines: opts.taskSummary.lines,
    progress: opts.taskSummary.progress,
    taskCompleted: opts.taskSummary.completed,
    taskTotal: opts.taskSummary.total,
  }
}

const APPROVAL_TITLE_RE = /^Allow\s+\S+(?:\s+outside the workspace)?\?/i

function isAskUserToolName(raw: string | null | undefined): boolean {
  const s = (raw || "").trim().toLowerCase()
  return s === "ask_user" || s === "askuser" || s === "ask_question" || s === "askuserquestion"
}

/**
 * Classify a pending dialog/prompt into:
 *   - `"asking"`  : model is asking the user a question (`ask_user` / input / choice) and awaiting reply
 *   - `"waiting"` : tool approval gate or generic confirmation requiring user approval
 */
export function classifyWaitingPrompt(
  prompt: LiveUpdateDialogLike | LiveUpdatePromptLike | null | undefined,
  runningToolName?: string,
): { phase: "asking" | "waiting"; questionText?: string } {
  const obj = prompt && typeof prompt === "object" ? (prompt as LiveUpdateDialogLike) : null
  const kind = typeof obj?.kind === "string" ? obj.kind.trim().toLowerCase() : ""
  const title = typeof obj?.title === "string" ? obj.title.trim() : ""

  if (obj && dialogIsApproval({ kind, title, options: obj.options ? [...obj.options] : undefined, message: obj.message })) {
    return { phase: "waiting" }
  }
  if (title && APPROVAL_TITLE_RE.test(title)) {
    return { phase: "waiting" }
  }
  if (
    kind === "input" ||
    kind === "editor" ||
    kind === "multiselect" ||
    kind === "select" ||
    (kind === "confirm" && isAskUserToolName(runningToolName)) ||
    (!kind && isAskUserToolName(runningToolName))
  ) {
    const rawQuestion = title || (typeof obj?.message === "string" ? obj.message.trim() : "")
    const cleanQuestion = rawQuestion ? sanitizeCardText(rawQuestion, "", 100) : ""
    return { phase: "asking", ...(cleanQuestion ? { questionText: cleanQuestion } : {}) }
  }
  return { phase: "waiting" }
}

/**
 * Derive the current Android Fluid Cloud / Live Activity state from the latest
 * active conversation on the relay.
 *
 * State mapping:
 *   - Model asking user     -> "Asking"
 *   - Waiting confirmation  -> "Confirm"
 *   - Executing script/tool -> "Running"
 *   - Model thinking block  -> "Thinking"
 *   - Model busy (default)  -> "Working"
 *   - Turn completed        -> "Worked"
 *   - Turn failed           -> "Failed"
 */
export function deriveLiveUpdatePayload(input: LiveUpdateInput): { payload: LiveUpdatePayload; turnKey?: string } {
  if (!input.authed) return { payload: { phase: "idle" } }

  const rooms = input.rooms ?? []
  const currentRoom = input.roomId ? rooms.find((r) => r.id === input.roomId) ?? null : null
  const taskSummary = selectThreeTaskNodes(input.taskList, input.taskProgress)

  // 1. Highest priority: model asking user a question or waiting for approval (current or any online room)
  const activeDialog = input.dialogs && input.dialogs.length > 0 ? input.dialogs[0] : null
  const activePrompt = activeDialog ?? (input.uiPrompt ?? null)
  if (input.dialogsCount > 0 || input.hasUiPrompt || activePrompt !== null) {
    const classified = classifyWaitingPrompt(activePrompt, input.runningToolName)
    if (classified.phase === "asking") {
      const detail = classified.questionText || "Waiting for your reply"
      return {
        payload: attachCardMeta(
          {
            phase: "asking",
            chip: "Asking",
            title: "Question for you",
            detail,
            roomId: input.roomId || undefined,
          },
          input,
          { targetRoomId: input.roomId || undefined, includeModel: true, liveActivityText: detail },
        ),
      }
    }
    return {
      payload: attachCardMeta(
        {
          phase: "waiting",
          chip: "Confirm",
          title: "Action required",
          detail: "Waiting for your confirmation",
          roomId: input.roomId || undefined,
        },
        input,
        { targetRoomId: input.roomId || undefined, includeModel: true, liveActivityText: "Waiting for your confirmation" },
      ),
    }
  }
  const waitingRooms = rooms.filter(
    (r) => r.online !== false && ((r.waiting && r.waiting.length > 0) || Boolean(r.waitingPrompt)),
  )
  const waitingRoom = pickMostRecentRoom(waitingRooms, input.roomId)
  if (waitingRoom) {
    const bgPrompt =
      (waitingRoom.waiting && waitingRoom.waiting.length > 0 ? waitingRoom.waiting[0] : null) ??
      (waitingRoom.waitingPrompt && typeof waitingRoom.waitingPrompt === "object"
        ? (waitingRoom.waitingPrompt as LiveUpdatePromptLike)
        : null)
    const classified = classifyWaitingPrompt(bgPrompt, waitingRoom.lastEvent?.toolName)
    if (classified.phase === "asking") {
      const detail = classified.questionText || "Waiting for your reply"
      return {
        payload: attachCardMeta(
          {
            phase: "asking",
            chip: "Asking",
            title: "Question for you",
            detail,
            roomId: waitingRoom.id,
          },
          input,
          { targetRoomId: waitingRoom.id, liveActivityText: detail },
        ),
      }
    }
    return {
      payload: attachCardMeta(
        {
          phase: "waiting",
          chip: "Confirm",
          title: "Action required",
          detail: "Waiting for your confirmation",
          roomId: waitingRoom.id,
        },
        input,
        { targetRoomId: waitingRoom.id, liveActivityText: "Waiting for your confirmation" },
      ),
    }
  }

  // 2. Active current conversation: Asking (ask_user tool) > Running (script/tool) > Thinking (reasoning) > Working (generating/busy)
  if (input.busy) {
    const hasLocalToolTracking = input.runningToolName !== undefined
    const activeToolName = hasLocalToolTracking
      ? input.runningToolName
      : isToolRunningEvent(currentRoom?.lastEvent)
        ? currentRoom?.lastEvent?.toolName || "script"
        : ""

    if (isAskUserToolName(activeToolName)) {
      const askDetail = sanitizeCardText(input.runningToolCommand, "Waiting for your reply", 100)
      return {
        payload: attachCardMeta(
          {
            phase: "asking",
            chip: "Asking",
            title: "Question for you",
            detail: askDetail,
            ...(input.roomId ? { roomId: input.roomId } : {}),
          },
          input,
          { targetRoomId: input.roomId || undefined, includeModel: true, liveActivityText: askDetail },
        ),
      }
    }

    if (activeToolName) {
      const toolDetail = formatToolRunDetail(activeToolName, input.runningToolCommand)
      const base: LiveUpdatePayload = {
        phase: "running",
        chip: "Running",
        title: "Running",
        detail: toolDetail,
        ...(input.roomId ? { roomId: input.roomId } : {}),
      }
      return {
        payload: attachCardMeta(base, input, {
          targetRoomId: input.roomId || undefined,
          taskSummary,
          statusWord: "Running",
          includeModel: true,
          liveActivityText: toolDetail,
        }),
      }
    }

    const isThinking =
      Boolean(input.liveThinkingActive) ||
      isThinkingActivity(input.activity) ||
      isThinkingEvent(currentRoom?.lastEvent)

    if (isThinking) {
      const thinkingSnippet = extractLatestLiveSnippet(input.liveThinkingText, 96) || "Reasoning"
      const base: LiveUpdatePayload = {
        phase: "thinking",
        chip: "Thinking",
        title: "Thinking",
        detail: thinkingSnippet,
        ...(input.roomId ? { roomId: input.roomId } : {}),
      }
      return {
        payload: attachCardMeta(base, input, {
          targetRoomId: input.roomId || undefined,
          taskSummary,
          statusWord: "Thinking",
          includeModel: true,
          liveActivityText: thinkingSnippet,
        }),
      }
    }

    const workDetail = workingDetailFor(input.activity, currentRoom?.lastEvent, input.liveOutputText)
    const base: LiveUpdatePayload = {
      phase: "working",
      chip: "Working",
      title: "Working",
      detail: workDetail,
      ...(input.roomId ? { roomId: input.roomId } : {}),
    }
    return {
      payload: attachCardMeta(base, input, {
        targetRoomId: input.roomId || undefined,
        taskSummary,
        statusWord: "Working",
        includeModel: true,
        liveActivityText: workDetail,
      }),
    }
  }

  // 3. Background active conversation on another online room
  const busyRooms = rooms.filter((r) => r.online !== false && r.busy === true)
  const busyRoom = pickMostRecentRoom(busyRooms, input.roomId)
  if (busyRoom) {
    if (isToolRunningEvent(busyRoom.lastEvent) && isAskUserToolName(busyRoom.lastEvent?.toolName)) {
      return {
        payload: attachCardMeta(
          {
            phase: "asking",
            chip: "Asking",
            title: "Question for you",
            detail: "Waiting for your reply",
            roomId: busyRoom.id,
          },
          input,
          { targetRoomId: busyRoom.id, liveActivityText: "Waiting for your reply" },
        ),
      }
    }
    if (isToolRunningEvent(busyRoom.lastEvent)) {
      const detail = formatToolRunDetail(busyRoom.lastEvent?.toolName)
      return {
        payload: attachCardMeta(
          {
            phase: "running",
            chip: "Running",
            title: "Running",
            detail,
            roomId: busyRoom.id,
          },
          input,
          { targetRoomId: busyRoom.id, liveActivityText: detail },
        ),
      }
    }
    if (isThinkingEvent(busyRoom.lastEvent)) {
      return {
        payload: attachCardMeta(
          {
            phase: "thinking",
            chip: "Thinking",
            title: "Thinking",
            detail: "Reasoning",
            roomId: busyRoom.id,
          },
          input,
          { targetRoomId: busyRoom.id, liveActivityText: "Reasoning" },
        ),
      }
    }
    const detail = workingDetailFor(undefined, busyRoom.lastEvent)
    return {
      payload: attachCardMeta(
        {
          phase: "working",
          chip: "Working",
          title: "Working",
          detail,
          roomId: busyRoom.id,
        },
        input,
        { targetRoomId: busyRoom.id, liveActivityText: detail },
      ),
    }
  }

  // 4. Fresh completion ("Worked") or failure ("Failed") signal for the latest conversation
  const candidates: LiveUpdateTurnEndLike[] = []
  if (input.turnEnd && input.turnEnd.roomId) candidates.push(input.turnEnd)
  for (const t of input.roomTurnEnds ?? []) {
    if (t && t.roomId) candidates.push(t)
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.at - a.at || b.seq - a.seq)
    const latest = candidates[0]
    const turnKey = `${latest.roomId}:${latest.at}:${latest.seq}`
    if (turnKey !== input.lastAnnouncedTurnKey) {
      if (latest.error) {
        return {
          turnKey,
          payload: attachCardMeta(
            {
              phase: "error",
              chip: "Failed",
              title: "Failed",
              detail: "Tap to view error details",
              roomId: latest.roomId,
            },
            input,
            { targetRoomId: latest.roomId, liveActivityText: "Tap to view error details" },
          ),
        }
      }
      const doneForCurrent = Boolean(input.roomId && latest.roomId === input.roomId)
      const base: LiveUpdatePayload = {
        phase: "done",
        chip: "Worked",
        title: "Worked",
        detail: "Response ready · Tap to view",
        roomId: latest.roomId,
      }
      return {
        turnKey,
        payload: attachCardMeta(base, input, {
          targetRoomId: latest.roomId,
          taskSummary: doneForCurrent ? taskSummary : null,
          statusWord: "Worked",
          includeModel: doneForCurrent,
          liveActivityText: "Response ready · Tap to view",
        }),
      }
    }
  }

  return { payload: { phase: "idle" } }
}

interface PiLiveUpdateNative {
  getStatus(): Promise<LiveUpdateStatus>
  requestPermission(): Promise<{ granted: boolean; canPostPromoted: boolean }>
  openPromotionSettings(): Promise<{ opened: boolean }>
  openBatterySettings?: () => Promise<{ opened: boolean }>
  requestBatteryOptimization?: () => Promise<{ opened: boolean; alreadyIgnoring?: boolean }>
  update(opts: LiveCardContent): Promise<{
    ok: boolean
    phase?: string
    reason?: string
    canPostPromoted?: boolean
  }>
  clear(): Promise<{ ok: boolean }>
  runDemo(opts?: { phase?: string }): Promise<{ ok: boolean; reason?: string; canPostPromoted?: boolean }>
}

export interface LiveCapsuleSnapshot {
  phase: LiveUpdatePhase
  chip: string
  title: string
  detail: string
  sessionTitle?: string
  modelProvider?: string
  modelId?: string
  contextPercent?: number
  activeTask?: string
  liveActivityText?: string
  taskLines?: readonly string[]
  progress?: number
  taskCompleted?: number
  taskTotal?: number
  startedAt: number
  roomId?: string
  demo?: boolean
}

// Only explicitly selected display fields cross the native bridge.
// Identifiers and the demo marker stay in the WebView.
type LiveCardContent = Omit<LiveCapsuleSnapshot, "roomId" | "demo" | "startedAt"> & { startedAt?: number }

const IDLE_CAPSULE: LiveCapsuleSnapshot = {
  phase: "idle",
  chip: "",
  title: "",
  detail: "",
  startedAt: 0,
}

let capsuleState: LiveCapsuleSnapshot = IDLE_CAPSULE
const capsuleListeners = new Set<() => void>()
const demoTimers: Array<ReturnType<typeof setTimeout>> = []

function clearDemoTimers(): void {
  while (demoTimers.length) {
    const t = demoTimers.pop()
    if (t) clearTimeout(t)
  }
}

function emitCapsule(next: LiveCapsuleSnapshot): void {
  capsuleState = next
  for (const fn of capsuleListeners) {
    try {
      fn()
    } catch {
      /* isolate listener errors */
    }
  }
}

export function getLiveCapsuleSnapshot(): LiveCapsuleSnapshot {
  return capsuleState
}

export function subscribeLiveCapsule(listener: () => void): () => void {
  capsuleListeners.add(listener)
  return () => {
    capsuleListeners.delete(listener)
  }
}

export function publishLiveCapsule(payload: LiveUpdatePayload, opts?: { demo?: boolean }): void {
  displayCapsule(payload, opts?.demo)
}

function displayCapsule(payload: LiveUpdatePayload, demo?: boolean): LiveCardContent | undefined {
  if (!demo) clearDemoTimers()
  if (payload.phase === "idle") {
    emitCapsule(IDLE_CAPSULE)
    return
  }
  const prevSame =
    capsuleState.phase === payload.phase &&
    capsuleState.roomId === payload.roomId &&
    capsuleState.startedAt > 0
  const cleanTaskLines = payload.taskLines?.length
    ? payload.taskLines.slice(0, 3).map((line) => sanitizeCardText(line, "", 56)).filter(Boolean)
    : undefined
  const content: LiveCardContent = {
    phase: payload.phase,
    chip: sanitizeEnglishLiveText(payload.chip, "Working", 12),
    title: sanitizeCardText(payload.title, "Working", 56),
    detail: cleanTaskLines?.length ? cleanTaskLines.join("\n") : sanitizeCardText(payload.detail, "Generating response", 140),
    ...(payload.sessionTitle ? { sessionTitle: sanitizeCardText(payload.sessionTitle, "", 56) } : {}),
    ...(payload.modelProvider ? { modelProvider: sanitizeEnglishLiveText(payload.modelProvider, "", 28) } : {}),
    ...(payload.modelId ? { modelId: sanitizeCardText(payload.modelId, "", 32) } : {}),
    ...(typeof payload.contextPercent === "number" ? { contextPercent: payload.contextPercent } : {}),
    ...(payload.activeTask ? { activeTask: sanitizeCardText(payload.activeTask, "", 56) } : {}),
    ...(payload.liveActivityText ? { liveActivityText: sanitizeCardText(payload.liveActivityText, "", 120) } : {}),
    ...(cleanTaskLines?.length ? { taskLines: Object.freeze(cleanTaskLines) } : {}),
    ...(typeof payload.progress === "number" ? { progress: payload.progress } : {}),
    ...(typeof payload.taskCompleted === "number" ? { taskCompleted: payload.taskCompleted } : {}),
    ...(typeof payload.taskTotal === "number" ? { taskTotal: payload.taskTotal } : {}),
    ...(payload.startedAt ? { startedAt: payload.startedAt } : {}),
  }
  const snapshot = {
    ...content,
    startedAt: payload.startedAt ?? (prevSame ? capsuleState.startedAt : Date.now()),
    roomId: payload.roomId,
    demo,
  }
  emitCapsule(snapshot)
  if (!demo && (content.phase === "done" || content.phase === "error")) {
    const delay = content.phase === "done" ? 8500 : 10000
    demoTimers.push(
      setTimeout(() => {
        if (capsuleState === snapshot) emitCapsule(IDLE_CAPSULE)
      }, delay),
    )
  }
  return content
}

export function clearLiveCapsule(): void {
  clearDemoTimers()
  if (capsuleState.phase !== "idle") emitCapsule(IDLE_CAPSULE)
}

/** Run the 5-state preview timeline: Working -> Thinking -> Running -> Asking -> Worked -> auto-clear. */
export function startInAppLiveDemo(focusPhase?: LiveUpdatePhase): void {
  clearLiveCapsule()
  const startedAt = Date.now()
  if (focusPhase === "asking") {
    publishLiveCapsule(
      {
        phase: "asking",
        chip: "Asking",
        title: "Question for you",
        sessionTitle: "Say hello in one short sentence",
        modelProvider: "deepseek",
        modelId: "deepseek-v4.1-flash",
        contextPercent: 26,
        liveActivityText: "Should I deploy the release build to production?",
        detail: "Should I deploy the release build to production?",
        startedAt,
        roomId: "demo",
      },
      { demo: true },
    )
    demoTimers.push(
      setTimeout(() => {
        clearLiveCapsule()
      }, 15000),
    )
    return
  }
  const initialTasks = [
    "✓ Inspect relay state",
    "▸ Update Live Activity card",
    "○ Verify on device",
  ]
  publishLiveCapsule(
    {
      phase: "working",
      chip: "Working",
      title: "Working · 1/3",
      sessionTitle: "Say hello in one short sentence",
      modelProvider: "deepseek",
      modelId: "deepseek-v4.1-flash",
      contextPercent: 24,
      activeTask: "▸ Update Live Activity card",
      liveActivityText: "Syncing provider brand icons and 4-slot layout",
      detail: initialTasks.join("\n"),
      taskLines: initialTasks,
      progress: 45,
      taskCompleted: 1,
      taskTotal: 3,
      startedAt,
      roomId: "demo",
    },
    { demo: true },
  )
  demoTimers.push(
    setTimeout(() => {
      publishLiveCapsule(
        {
          phase: "thinking",
          chip: "Thinking",
          title: "Thinking",
          sessionTitle: "Say hello in one short sentence",
          modelProvider: "deepseek",
          modelId: "deepseek-v4.1-flash",
          contextPercent: 25,
          liveActivityText: "Evaluating live card layout and keyboard resume insets",
          detail: "Evaluating live card layout and keyboard resume insets",
          startedAt,
          roomId: "demo",
        },
        { demo: true },
      )
    }, 3000),
    setTimeout(() => {
      publishLiveCapsule(
        {
          phase: "running",
          chip: "Running",
          title: "Running",
          sessionTitle: "Say hello in one short sentence",
          modelProvider: "deepseek",
          modelId: "deepseek-v4.1-flash",
          contextPercent: 26,
          activeTask: "▸ Update Live Activity card",
          liveActivityText: "bash · npm run build:ios",
          detail: "bash · npm run build:ios",
          taskLines: initialTasks,
          progress: 68,
          taskCompleted: 1,
          taskTotal: 3,
          startedAt,
          roomId: "demo",
        },
        { demo: true },
      )
    }, 6000),
    setTimeout(() => {
      publishLiveCapsule(
        {
          phase: "asking",
          chip: "Asking",
          title: "Question for you",
          sessionTitle: "Say hello in one short sentence",
          modelProvider: "deepseek",
          modelId: "deepseek-v4.1-flash",
          contextPercent: 26,
          liveActivityText: "Should I deploy the release build to production?",
          detail: "Should I deploy the release build to production?",
          startedAt,
          roomId: "demo",
        },
        { demo: true },
      )
    }, 8500),
    setTimeout(() => {
      const completedTasks = [
        "✓ Inspect relay state",
        "✓ Update Live Activity card",
        "✓ Verify on device",
      ]
      publishLiveCapsule(
        {
          phase: "done",
          chip: "Worked",
          title: "Worked · 3/3",
          sessionTitle: "Say hello in one short sentence",
          modelProvider: "deepseek",
          modelId: "deepseek-v4.1-flash",
          contextPercent: 27,
          activeTask: "✓ All 3 tasks completed",
          liveActivityText: "Response ready · Tap to view",
          detail: completedTasks.join("\n"),
          taskLines: completedTasks,
          progress: 100,
          taskCompleted: 3,
          taskTotal: 3,
          startedAt,
          roomId: "demo",
        },
        { demo: true },
      )
    }, 11500),
    setTimeout(() => {
      clearLiveCapsule()
    }, 20000),
  )
}

export const readNativeLiveActivityEnabled = readAndroidLiveUpdateEnabled
export const writeNativeLiveActivityEnabled = writeAndroidLiveUpdateEnabled

let pluginLoad: Promise<PiLiveUpdateNative | null> | undefined

/**
 * Wrap the Capacitor Proxy in a plain non-thenable facade before returning from
 * an async function. Returning a raw `registerPlugin(...)` Proxy from an async
 * function triggers JS Promise resolution's `.then` lookup on the Proxy, which
 * Capacitor misinterprets as calling a native `PiLiveUpdate.then()` method and
 * rejects with `"PiLiveUpdate.then()" is not implemented on android/ios`.
 */
function wrapNativePlugin(raw: PiLiveUpdateNative): PiLiveUpdateNative {
  return {
    getStatus: () => raw.getStatus(),
    requestPermission: () => raw.requestPermission(),
    openPromotionSettings: () => raw.openPromotionSettings(),
    openBatterySettings: () => raw.openBatterySettings?.() ?? Promise.resolve({ opened: false }),
    requestBatteryOptimization: () =>
      typeof raw.requestBatteryOptimization === "function"
        ? raw.requestBatteryOptimization()
        : Promise.resolve({ opened: false }),
    update: (opts) => raw.update(opts),
    clear: () => raw.clear(),
    runDemo: (opts) => (opts ? raw.runDemo(opts) : raw.runDemo()),
  }
}

function getPlugin(): Promise<PiLiveUpdateNative | null> {
  if (!isNativeApp()) return Promise.resolve(null)
  // Share the first registration across permission, clear and update calls.
  return pluginLoad ??= import("@capacitor/core")
    .then(({ registerPlugin }) => wrapNativePlugin(registerPlugin<PiLiveUpdateNative>("PiLiveUpdate")))
    .catch(() => {
      pluginLoad = undefined
      return null
    })
}

export async function androidLiveUpdateGetStatus(): Promise<LiveUpdateStatus | null> {
  const plugin = await getPlugin()
  if (!plugin) return null
  try {
    return await plugin.getStatus()
  } catch {
    return null
  }
}

type NotificationPermissionResult = Awaited<ReturnType<PiLiveUpdateNative["requestPermission"]>> | null
let permissionPrompt: Promise<NotificationPermissionResult> | undefined

export function androidLiveUpdateRequestPermission(): Promise<NotificationPermissionResult> {
  return permissionPrompt ??= getPlugin()
    .then(plugin => plugin ? plugin.requestPermission() : null)
    .catch(() => null)
    .finally(() => { permissionPrompt = undefined })
}

export async function androidLiveUpdateOpenSettings(): Promise<boolean> {
  const plugin = await getPlugin()
  if (!plugin) return false
  try {
    const res = await plugin.openPromotionSettings()
    return Boolean(res?.opened)
  } catch {
    return false
  }
}

export async function androidLiveUpdateOpenBatterySettings(): Promise<{ opened: boolean; alreadyIgnoring?: boolean }> {
  if (!isAndroidNative()) return { opened: false }
  const plugin = await getPlugin()
  try {
    const result = await plugin?.openBatterySettings?.()
    return { opened: result?.opened === true }
  } catch {
    return { opened: false }
  }
}

export async function androidLiveUpdateRequestBatteryOptimization(): Promise<{ opened: boolean; alreadyIgnoring?: boolean }> {
  if (!isAndroidNative()) return { opened: false }
  const plugin = await getPlugin()
  if (!plugin || typeof plugin.requestBatteryOptimization !== "function") return { opened: false }
  try {
    const result = await plugin.requestBatteryOptimization()
    return { opened: result?.opened === true, alreadyIgnoring: result?.alreadyIgnoring === true }
  } catch {
    return { opened: false }
  }
}

// Loading Capacitor can finish after sign-out, revocation or a newer
// status. Old data must never be sent after the replacement or clear.
let liveRevision = 0

export async function androidLiveUpdatePush(payload: LiveUpdatePayload, current?: () => boolean): Promise<boolean> {
  if (current && !current()) return false
  const revision = ++liveRevision
  const content = displayCapsule(payload)
  const plugin = await getPlugin()
  if (revision !== liveRevision) return false
  if (current && !current()) {
    await androidLiveUpdateClear()
    return false
  }
  if (!plugin) return false
  let delivered = false
  try {
    const res = await (content ? plugin.update(content) : plugin.clear())
    delivered = Boolean(res?.ok)
  } catch {
    // A rejected transport may still have submitted a notification.
  }
  if (revision !== liveRevision) return false
  if (current && !current()) {
    await androidLiveUpdateClear()
    return false
  }
  return delivered
}

export async function androidLiveUpdateClear(): Promise<void> {
  ++liveRevision
  // Enqueue the clear before waking subscribers. A subscriber can publish
  // its replacement immediately in response to the local idle transition.
  const cleared = getPlugin().then(plugin => plugin?.clear()).catch(() => undefined)
  clearLiveCapsule()
  await cleared
}

export async function androidLiveUpdateRunDemo(
  focusPhase?: LiveUpdatePhase,
): Promise<{ ok: boolean; reason?: string; canPostPromoted?: boolean }> {
  const requestedAt = liveRevision
  const permission = await androidLiveUpdateRequestPermission()
  if (requestedAt !== liveRevision) return { ok: false, reason: "superseded" }
  const android = isAndroidNative()
  if (android && !permission?.granted) {
    return { ok: false, reason: permission ? "notification_permission_denied" : "plugin_error" }
  }
  const revision = ++liveRevision
  // Android can reject both service launch paths. Keep the real task
  // until the service accepts its replacement. iOS supports local preview.
  if (!android) startInAppLiveDemo(focusPhase)
  const plugin = await getPlugin()
  if (revision !== liveRevision) return { ok: false, reason: "superseded" }
  if (!plugin) return { ok: false, reason: "not_native" }
  let response: Awaited<ReturnType<PiLiveUpdateNative["runDemo"]>>
  try {
    response = await (focusPhase ? plugin.runDemo({ phase: focusPhase }) : plugin.runDemo())
  } catch {
    response = { ok: false, reason: "plugin_error" }
  }
  if (revision !== liveRevision) return { ok: false, reason: "superseded" }
  if (response?.ok && android) startInAppLiveDemo(focusPhase)
  return response ?? { ok: false, reason: "plugin_error" }
}
