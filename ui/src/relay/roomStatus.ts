/**
 * Single-line live status (design D §2.2): one pure function shared across the whole UI -- attention detail
 * and session row status (sidebar time slot / hover card / mobile second line / session info card) all consume it,
 * avoiding divergent copy. Uses only dispatched fields (online / busy / waiting /
 * waitingPrompt / lastTurnEnd / lastActivity) + relay lastEvent summary
 * (cap room.activity, design D §2.3); metadata only (event type and tool name),
 * never command text / file contents / message body.
 *
 * Relative time uses devices.relativeTime everywhere (just now / N min ago / N hr ago /
 * N days ago / M/D); recomputed on a low-frequency list tick (30s);
 * this function holds no timers.
 */
// test/*.test.mjs runs .ts source directly with node; relative imports need extensions
import { relativeTime, type RoomLastEvent, type RoomWaiting, type RoomWaitingPrompt } from "./devices.ts"
import { t, tpl } from "../i18n/index.ts"

export type RoomStatusTone = "waiting" | "error" | "running" | "done" | "idle" | "offline"

export type RoomStatusLine = { text: string; tone: RoomStatusTone }

/** Input for status line (structural subset: relevant RoomInfo fields + caller unread settled summary). */
export type RoomStatusInput = {
  online: boolean
  busy: boolean
  /** Unresolved dialog summary (room.dialogs); always empty for offline rooms */
  waiting?: readonly Pick<RoomWaiting, "kind" | "startedAt">[] | null
  /** Legacy single-slot ui_prompt fallback; meaningful only when waiting is empty */
  waitingPrompt?: RoomWaitingPrompt | null
  /** Unread settled turn summary (caller passes null for active room since opening marks read); omit on legacy relay */
  lastTurnEnd?: { kind: "done" | "error"; at: number } | null
  /** Recent event summary (room.activity); null/absent on legacy relay */
  lastEvent?: RoomLastEvent | null
  /** Last activity timestamp (for relative time on offline/idle rows); 0 = none */
  lastActivity?: number
  /** Turn start timestamp (optional): fallback when busy without lastEvent; otherwise show "Running" */
  turnStartedAt?: number
}

/**
 * Dialog waiting phrase (same table as attention.ts dialogWaitingText: select/confirm/
 * input/editor share wording; unknown kind falls back to generic "Waiting for answer" -- matching sidebar row,
 * notification "A task is waiting for your answer"; default attention detail is "A dialog is waiting for your answer").
 */
export function dialogStatusPhrase(kind: string): string {
  switch (kind) {
    case "select":
      return t("Waiting for your selection")
    case "multiselect":
      return t("Waiting for you to select multiple")
    case "confirm":
      return t("Waiting for your confirmation")
    case "input":
    case "editor":
      return t("Waiting for your input")
    default:
      return t("Waiting for your response")
  }
}

/** File tools (event phrase mapping): normalize read/write/edit into one category. Tool name is protocol metadata, not body text. */
const FILE_TOOLS = new Set(["read", "edit", "write"])

/**
 * Recent event → status phrase (design D §2.2 table). Uses event type and tool name only;
 * unknown type / missing tool name returns null, falling back to "Running" line.
 */
export function roomEventPhrase(event: RoomLastEvent | null | undefined): string | null {
  if (!event || typeof event.type !== "string") return null
  switch (event.type) {
    case "tool_execution_start": {
      const tool = typeof event.toolName === "string" ? event.toolName : ""
      if (!tool) return null
      if (tool === "bash") return t("Running command")
      if (FILE_TOOLS.has(tool)) return t("Reading/writing files")
      return tpl`Using ${tool}`
    }
    case "message_update":
      return t("Replying")
    case "turn_start":
    case "agent_start":
      return t("Thinking")
    case "compaction_start":
      return t("Compacting context")
    default:
      return null
  }
}

/** Format "phrase · relative time": emit phrase alone when timestamp is unavailable (0/invalid) instead of trailing empty separator. */
function withTime(phrase: string, at: number | undefined, now: number): string {
  const rel = at ? relativeTime(at, now) : ""
  return rel ? `${phrase} · ${rel}` : phrase
}

/**
 * Room → single-line status (design D §2.2 table, top-down first match wins):
 * offline > waiting (earliest if multiple) > waitingPrompt fallback > busy+lastEvent >
 * busy without lastEvent (legacy relay fallback) > unread error > unread done > idle.
 */
export function roomStatusLine(room: RoomStatusInput, now: number): RoomStatusLine {
  if (!room.online) {
    return { text: withTime(t("Ended"), room.lastActivity, now), tone: "offline" }
  }
  const waiting = room.waiting ?? []
  if (waiting.length) {
    let earliest = waiting[0]
    for (const w of waiting) if ((w.startedAt || 0) < (earliest.startedAt || 0)) earliest = w
    return { text: withTime(dialogStatusPhrase(earliest.kind), earliest.startedAt, now), tone: "waiting" }
  }
  if (room.waitingPrompt) {
    return { text: withTime(t("Waiting for your response"), room.waitingPrompt.at, now), tone: "waiting" }
  }
  if (room.busy) {
    const phrase = roomEventPhrase(room.lastEvent)
    if (phrase) return { text: tpl`Running · ${phrase}`, tone: "running" }
    if (room.turnStartedAt) return { text: withTime(t("Running"), room.turnStartedAt, now), tone: "running" }
    return { text: t("Running"), tone: "running" }
  }
  if (room.lastTurnEnd?.kind === "error") {
    return { text: withTime(t("Something went wrong"), room.lastTurnEnd.at, now), tone: "error" }
  }
  if (room.lastTurnEnd?.kind === "done") {
    return { text: withTime(t("Completed"), room.lastTurnEnd.at, now), tone: "done" }
  }
  return { text: withTime(t("Idle"), room.lastActivity, now), tone: "idle" }
}
