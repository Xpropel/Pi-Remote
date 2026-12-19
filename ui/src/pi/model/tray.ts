/**
 * Function tray and queue panel (design §1.7, §6.4 PiTrayItem, §10; v1.2 D-06, v1.3 R2-M-10). Pure functions, directly loadable via node --test.
 * Uses only the minimal structural type below for outbox (P5.6 OutboxEntry satisfies it without importing outbox.ts).
 */
import type { RemoteQueueItem } from "../../relay/remoteQueue.ts"
import { t } from "../../i18n/index.ts"

/** Minimal outbox entry view (structurally satisfied by lane-outbox OutboxEntry). `awaiting` = reached device, awaiting pi ack (B-3). */
export type PiOutboxItemView = { cid: string; text: string; status: "queued" | "replaying" | "awaiting" | "failed"; handedAt?: number }

/** Local terminal queue (`useRelay` queue: `queue_update` steering + followUp). Extracts text only regardless of item shape. */
export type PiLocalQueue = { steering: readonly unknown[]; followUp: readonly unknown[] }

export type PiTrayKind = "tasks" | "subagents" | "queue" | "terminal" | "changes"
/** Matches `PiTrayItem` shape in components/pi/composer. */
export type PiTrayItem = { kind: PiTrayKind; label: string; running?: boolean; added?: number; removed?: number; active?: boolean; title?: string }

export type PiTrayInput = {
  /** relay.taskList */
  taskList?: readonly { status: string }[] | null
  /** active running subagents count or list */
  subagents?: number | readonly unknown[] | null
  /** relay.remoteQueue.items */
  remoteQueue?: readonly Pick<RemoteQueueItem, "status">[] | null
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

/** Queued count = remote pending + local steering/followUp + outbox; injected (and failed) remote items are excluded. */
export function queueCountOf(input: Pick<PiTrayInput, "remoteQueue" | "localQueue" | "outbox">): number {
  const remote = (input.remoteQueue ?? []).filter((x) => x.status === "pending").length
  const local = (input.localQueue?.steering.length ?? 0) + (input.localQueue?.followUp.length ?? 0)
  return remote + local + (input.outbox?.length ?? 0)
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

/**
 * Tray pill list in order: Tasks -> Subagents -> Queued -> Terminal.
 * Shows only active or waiting entries; completed/static items do not occupy space above the composer.
 */
export function trayItemsOf(input: PiTrayInput): PiTrayItem[] {
  const items: PiTrayItem[] = []
  const tasks = input.taskList ?? []
  if (tasks.some((x) => x.status === "in_progress")) {
    const done = tasks.filter((x) => x.status === "completed").length
    items.push({
      kind: "tasks",
      label: `Tasks ${done}/${tasks.length}`,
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
  const queued = queueCountOf(input)
  const scheduled = scheduledCountOf(input)
  if (queued > 0 || scheduled > 0) {
    const suffix = (input.outbox?.length ?? 0) > 0 && waitingForLink(input.linkOk, input.deviceOnline) ? " · Reconnecting" : ""
    const label =
      queued > 0 && scheduled > 0
        ? `Queued ${queued} · Scheduled ${scheduled}${suffix}`
        : queued > 0
          ? `Queued ${queued}${suffix}`
          : `Scheduled ${scheduled}`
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
  if (outbox && outbox.length > 0) {
    sections.push({ kind: "outbox", title: waitingForLink(linkOk, deviceOnline) ? t("Pending on this page · waiting to reconnect") : t("Pending on this page"), items: [...outbox] })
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
