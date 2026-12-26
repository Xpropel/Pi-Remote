/**
 * Function tray and queue panel (design §1.7, §6.4 PiTrayItem, §10; v1.2 D-06, v1.3 R2-M-10). Pure functions, directly loadable via node --test.
 * Uses only the minimal structural type below for outbox (P5.6 OutboxEntry satisfies it without importing outbox.ts).
 */
import type { RemoteQueueItem } from "../../relay/remoteQueue.ts"
import { t, tpl } from "../../i18n/index.ts"

/** Minimal outbox entry view (structurally satisfied by lane-outbox OutboxEntry). `awaiting` = reached device, awaiting pi ack (B-3). */
export type PiOutboxItemView = { cid: string; text: string; status: "queued" | "replaying" | "awaiting" | "failed"; at?: number; handedAt?: number; error?: string; unknown?: boolean }

/** Local terminal queue (`useRelay` queue: `queue_update` steering + followUp). Extracts text only regardless of item shape. */
export type PiLocalQueue = { steering: readonly unknown[]; followUp: readonly unknown[] }

export type PiTrayKind = "tasks" | "subagents" | "queue" | "terminal" | "changes"
/** Matches `PiTrayItem` shape in components/pi/composer. */
export type PiTrayItem = { kind: PiTrayKind; label: string; running?: boolean; added?: number; removed?: number; active?: boolean; title?: string }

export type PiTrayInput = {
  /** relay.taskList */
  taskProgress?: { total: number; completed: number }
  taskList?: readonly { status: string }[] | null
  /** active running subagents count or list */
  subagents?: number | readonly unknown[] | null
  /** relay.remoteQueue.items */
  remoteQueue?: readonly Pick<RemoteQueueItem, "status" | "cid">[] | null
  /** relay.queue */
  localQueue?: PiLocalQueue | null
  outbox?: readonly PiOutboxItemView[] | null
  /** armed schedules (count or entries with optional state) */
  scheduled?: number | readonly { state?: string }[] | null
  /** `relay.terminalItems` (reads `state` only). */
  terminals?: readonly { state: string }[] | null
  /** Summary from `changesOfSession`; kept for signature compatibility (no longer rendered as a tray pill). */
  changes?: { added: number; removed: number; files: readonly unknown[] } | null
  /** Connected to relay server. */
  linkOk: boolean
  /** Current session's device is online. */
  deviceOnline: boolean
}

type QueueInput = Pick<PiTrayInput, "remoteQueue" | "localQueue" | "outbox">

// The durable outbox entry still owns recovery until a receipt arrives.
// If Pi has already published a matching pending row, show the editable
// host version once. Never merge by content, even for identical drafts.
function visibleOutbox({ remoteQueue, outbox }: QueueInput) {
  if (!outbox?.length) return []
  const pending = new Set((remoteQueue ?? []).filter(item => item.status === "pending" && item.cid).map(item => item.cid))
  return outbox.filter(entry => !pending.has(entry.cid))
}

function queueStats(input: QueueInput) {
  const remote = (input.remoteQueue ?? []).filter(item => item.status === "pending").length
  const local = (input.localQueue?.steering.length ?? 0) + (input.localQueue?.followUp.length ?? 0)
  const visible = visibleOutbox(input)
  const review = visible.filter(item => item.status === "failed").length
  return { total: remote + local + visible.length, review, localPending: visible.length > review }
}

export function queueCountOf(input: QueueInput): number {
  return queueStats(input).total
}

export function queueSummary(total: number, review: number, scheduled: number, badge = false) {
  const waiting = total - review - scheduled
  return [
    waiting > 0 && (badge ? tpl`Queued ${waiting}` : tpl`${waiting} waiting`),
    review > 0 && tpl`Review ${review}`,
    scheduled > 0 && tpl`Scheduled ${scheduled}`,
  ].filter(Boolean).join(" · ")
}

/** Scheduled count = numeric non-negative value directly, or array entries with no `state` or `state === "armed"`. */
export function scheduledCountOf(input: Pick<PiTrayInput, "scheduled">): number {
  if (typeof input.scheduled === "number") return Number.isFinite(input.scheduled) ? Math.max(0, input.scheduled) : 0
  return (input.scheduled ?? []).filter((x) => !x.state || x.state === "armed").length
}

/** Waiting-to-reconnect condition: shared by pill suffix and first queue section header (R2-M-10). */
function waitingForLink(linkOk: boolean, deviceOnline: boolean): boolean {
  return !linkOk || !deviceOnline
}

/** Remote totals can include tasks outside the visible page. */
export function taskProgress(tasks: NonNullable<PiTrayInput["taskList"]>, progress?: PiTrayInput["taskProgress"]) {
  if (progress) return { done: progress.completed, total: progress.total }
  let done = 0
  for (const task of tasks) if (task.status === "completed") done++
  return { done, total: tasks.length }
}

/**
 * Tray pill list in order: Tasks -> Subagents -> Queued -> Terminal.
 * Shows only active or waiting entries; completed/static items do not occupy space above the composer.
 */
export function trayItemsOf(input: PiTrayInput): PiTrayItem[] {
  const items: PiTrayItem[] = []
  const tasks = input.taskList ?? []
  if (tasks.some((x) => x.status === "in_progress")) {
    const { done, total } = taskProgress(tasks, input.taskProgress)
    items.push({
      kind: "tasks",
      label: `Tasks ${done}/${total}`,
      running: true,
      title: "Running tasks — click to view progress",
    })
  }
  const subagentCount = typeof input.subagents === "number" ? input.subagents : (input.subagents?.length ?? 0)
  if (subagentCount > 0) {
    items.push({
      kind: "subagents",
      label: subagentCount > 1 ? `Subagents ${subagentCount}` : "Subagent 1",
      running: true,
      title: "Running subagent — click to jump to live activity",
    })
  }
  const stats = queueStats(input)
  const held = typeof input.scheduled === "number" ? 0 : (input.scheduled ?? []).filter(item => item.state === "held").length
  const { localPending } = stats
  const review = stats.review + held
  const queued = stats.total + held
  const scheduled = scheduledCountOf(input)
  if (queued > 0 || scheduled > 0) {
    const suffix = localPending && waitingForLink(input.linkOk, input.deviceOnline) ? " · " + t("Reconnecting") : ""
    const label = queueSummary(queued + scheduled, review, scheduled, true) + suffix
    const title =
      queued > 0 && scheduled > 0
        ? "Queued and scheduled messages — click to edit, cancel, or send now"
        : queued > 0
          ? "Queued messages — click to edit, cancel, or send now"
          : "Scheduled messages — click to view, add, or cancel"
    items.push({
      kind: "queue",
      label,
      title,
    })
  }
  const runningTerminals = (input.terminals ?? []).filter((x) => x.state === "running").length
  if (runningTerminals > 0) {
    items.push({
      kind: "terminal",
      label: `Terminal ${runningTerminals}`,
      running: true,
      title: "Running command — click to open terminal",
    })
  }
  return items
}

export type PiQueueSection =
  | { kind: "outbox"; title: string; items: PiOutboxItemView[] }
  | { kind: "remote"; title: string; items: RemoteQueueItem[] }
  | { kind: "local"; title: string; items: { segment: "steer" | "follow_up"; text: string }[] }

/** Extract text from a local queue entry (AgentMessage); empty string if missing (panel still shows the row without inventing copy). */
function messageText(message: unknown): string {
  if (typeof message === "string") return message
  if (!message || typeof message !== "object") return ""
  const content = (message as { content?: unknown }).content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

/**
 * Three queue panel sections (§1.7), fixed order, empty sections omitted:
 * 1. "Pending locally · waiting to reconnect" (outbox; omits suffix when connected and device online, v1.3 R2-M-10) -> 2. "Sent from web" (remote pending, excludes injected) -> 3. "Queued in terminal · read-only".
 */
export function queueSectionsOf(
  remoteQueue: readonly RemoteQueueItem[] | null | undefined,
  localQueue: PiLocalQueue | null | undefined,
  outbox: readonly PiOutboxItemView[] | null | undefined,
  linkOk: boolean,
  deviceOnline: boolean,
): PiQueueSection[] {
  const sections: PiQueueSection[] = []
  const visible = visibleOutbox({ remoteQueue, outbox })
  if (visible.length > 0) {
    sections.push({ kind: "outbox", title: waitingForLink(linkOk, deviceOnline) ? t("Pending on this page · waiting to reconnect") : t("Pending on this page"), items: visible })
  }
  const remote = (remoteQueue ?? []).filter((x) => x.status !== "injected")
  if (remote.length > 0) sections.push({ kind: "remote", title: t("Sent from web"), items: remote })
  const local = [
    ...(localQueue?.steering ?? []).map((m) => ({ segment: "steer" as const, text: messageText(m) })),
    ...(localQueue?.followUp ?? []).map((m) => ({ segment: "follow_up" as const, text: messageText(m) })),
  ]
  if (local.length > 0) sections.push({ kind: "local", title: t("Queued in terminal · Read-only"), items: local })
  return sections
}
