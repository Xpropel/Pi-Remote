/**
 * Derived layer (pure functions) for the Working capsule (subagents).
 *
 * Data comes from the full `agent_state` snapshot produced by the future bridge layer
 * (isomorphic to `task_list_state`):
 *  - `{agents: [...]}` replaces the entire frame; an empty array clears it; invalid frames keep the previous one;
 *  - unrecognized entries are skipped without inventing default status;
 *  - only depth=1 entries are rendered; deeper entries fold into their parent's currentActivity;
 *  - the backend may not have a producer yet: return null / empty when no valid frame exists, never fabricate subagents.
 */

import { formatCapsuleElapsed } from "./capsuleFormat.ts"
import { t, tpl } from "../../i18n/index.ts"

export const WORKING_DONE_MS = 30_000

export type AgentStatus = "queued" | "running" | "succeeded" | "failed" | "aborted"

export type AgentEntry = {
  id: string
  seq: number | null
  name: string
  status: AgentStatus
  task: string
  description: string
  startedAt: number | null
  endedAt: number | null
  durationMs: number | null
  currentActivity: string
  finalOutput: string
  error: string
  model: string
  mode: string
  step: number | null
}

export type WorkingCapsuleView =
  | {
      kind: "working"
      /** queued + running: counted as working as soon as dispatched. */
      count: number
      succeeded: number
      failed: number
      aborted: number
    }
  | {
      kind: "done"
      count: number
      succeeded: number
      failed: number
      aborted: number
      glyph: "success" | "failure" | "cancel"
      expiresAt: number | null
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

const AGENT_STATUSES: readonly AgentStatus[] = ["queued", "running", "succeeded", "failed", "aborted"]

export function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === "string" && (AGENT_STATUSES as readonly string[]).includes(value)
}

/**
 * Parse agent_state. `agents` is the primary key; also accepts legacy snapshots named `items`.
 *  - neither field is an array: null (invalid frame, keep previous);
 *  - empty array: [] (clear);
 *  - entry missing id / invalid status: skip;
 *  - depth > 1: not rendered or counted (not an invalid frame);
 *  - non-empty array with zero recognized entries: null (invalid frame).
 */
export function parseAgentStateEvent(event: unknown): AgentEntry[] | null {
  if (!isRecord(event)) return null
  const raw = Array.isArray(event.agents) ? event.agents : Array.isArray(event.items) ? event.items : null
  if (!raw) return null
  const entries: AgentEntry[] = []
  const seen = new Set<string>()
  let recognized = 0
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = textField(item.id)
    if (!id || seen.has(id) || !isAgentStatus(item.status)) continue
    seen.add(id)
    recognized += 1
    const depth = finiteNumber(item.depth)
    if (depth !== null && depth > 1) continue
    const seq = finiteNumber(item.seq)
    const name = textField(item.name) || (seq !== null ? `Agent ${seq}` : "Agent")
    const startedAt = finiteNumber(item.startedAt)
    const endedAt = finiteNumber(item.endedAt)
    const durationFromStamps = startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : null
    const durationMs = durationFromStamps ?? finiteNumber(item.durationMs)
    entries.push({
      id,
      seq,
      name,
      status: item.status,
      task: textField(item.task),
      description: textField(item.description),
      startedAt,
      endedAt,
      durationMs,
      currentActivity: textField(item.currentActivity),
      finalOutput: typeof item.finalOutput === "string" ? item.finalOutput : "",
      error: textField(item.error),
      model: textField(item.model),
      mode: textField(item.mode),
      step: finiteNumber(item.step),
    })
  }
  return raw.length && !recognized ? null : entries
}

/** Valid frame replaces state, invalid frame keeps previous; empty array clears. */
export function agentStateAfterEvent(current: AgentEntry[], event: unknown): AgentEntry[] {
  return parseAgentStateEvent(event) ?? current
}

/** Display status: official data cannot distinguish queued from running, so v1 renders both as running. */
export function agentDisplayStatus(status: AgentStatus): Exclude<AgentStatus, "queued"> {
  return status === "queued" ? "running" : status
}

export function agentIsActive(entry: AgentEntry): boolean {
  return entry.status === "queued" || entry.status === "running"
}

function lastEndedAt(items: readonly AgentEntry[]): number | null {
  let last: number | null = null
  for (const item of items) {
    if (item.endedAt === null) continue
    if (last === null || item.endedAt > last) last = item.endedAt
  }
  return last
}

/**
 * Retention window: keep all entries while any are active; hold 30s after all finish (or until the next turn, caller decides whether to clear).
 * Finished entries missing endedAt cannot be timed and remain visible (never fabricate an end time).
 */
export function visibleAgentItems(items: readonly AgentEntry[], now: number): AgentEntry[] {
  const list = items as AgentEntry[]
  if (!list.length) return list
  if (list.some(agentIsActive)) return list
  const last = lastEndedAt(list)
  if (last === null) return list
  return now - last > WORKING_DONE_MS ? [] : list
}

/** Capsule summary: n = queued + running; when done, m = total entries in this turn. Returns null if no data. */
export function workingCapsuleView(items: readonly AgentEntry[], now: number): WorkingCapsuleView | null {
  const visible = visibleAgentItems(items, now)
  if (!visible.length) return null
  const active = visible.filter(agentIsActive)
  const succeeded = visible.filter((item) => item.status === "succeeded").length
  const failed = visible.filter((item) => item.status === "failed").length
  const aborted = visible.filter((item) => item.status === "aborted").length
  if (active.length) {
    return { kind: "working", count: active.length, succeeded, failed, aborted }
  }
  const last = lastEndedAt(visible)
  return {
    kind: "done",
    count: visible.length,
    succeeded,
    failed,
    aborted,
    glyph: failed ? "failure" : aborted ? "cancel" : "success",
    expiresAt: last !== null ? last + WORKING_DONE_MS : null,
  }
}

/** Live elapsed time while running (anchored at startedAt); frozen endedAt - startedAt once finished. */
export function agentElapsed(entry: AgentEntry, now: number): number | null {
  if (entry.status === "queued" || entry.status === "running") {
    return entry.startedAt !== null ? Math.max(0, now - entry.startedAt) : null
  }
  if (entry.durationMs !== null) return entry.durationMs
  if (entry.startedAt !== null && entry.endedAt !== null) return Math.max(0, entry.endedAt - entry.startedAt)
  return null
}

/** Activity line: currentActivity while running; result summary when finished (first line of error takes priority on failure). */
export function agentActivityLine(entry: AgentEntry): string {
  if (entry.status === "queued") return t("Queued")
  if (entry.status === "running") return entry.currentActivity || t("Running")
  if (entry.status === "aborted") return t("Canceled")
  if (entry.status === "failed") return firstLine(entry.error) || firstLine(entry.finalOutput) || t("Failed")
  return firstLine(entry.finalOutput) || t("Completed")
}

/** Full result text in details: final output or failure reason; empty string if absent (never fabricate). */
export function agentResultText(entry: AgentEntry): string {
  if (entry.status === "failed") return entry.error || entry.finalOutput
  return entry.finalOutput || entry.error
}

export function firstLine(text: string): string {
  const line = (text || "").replace(/\r\n?/g, "\n").split("\n")[0].trim()
  return line.length > 160 ? `${line.slice(0, 159)}…` : line
}

export function agentDurationLabel(entry: AgentEntry, now: number): string | null {
  const ms = agentElapsed(entry, now)
  return ms === null ? null : formatCapsuleElapsed(ms)
}

export function agentSecondaryLine(entry: AgentEntry): string {
  const bits: string[] = []
  if (entry.model) bits.push(entry.model)
  if (entry.mode) bits.push(entry.step !== null ? tpl`${entry.mode} · Step ${entry.step}` : entry.mode)
  return bits.join(" · ")
}
