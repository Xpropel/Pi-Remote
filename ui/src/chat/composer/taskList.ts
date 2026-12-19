/**
 * Pure parsing and progress summary for the task list (`task_list_state` event).
 * P7 B2g: moved verbatim from chat/composer/TaskListCard.tsx (unchanged logic and types); relay/useRelay.ts imports from here.
 * TaskListCard.tsx only re-exports it so removing it in B3c does not affect useRelay or tests. Pure functions, directly loadable via node --test.
 */
import { t } from "../../i18n/index.ts"
export type TaskStatus = "pending" | "in_progress" | "completed"

export type TaskListItem = {
  id: string
  content: string
  status: TaskStatus
  activeForm?: string
}

/** How long the list stays temporarily expanded after all tasks complete: long enough to see the wrap-up without keeping composer height occupied. */
export const TASK_LIST_AUTO_COLLAPSE_MS = 1500

const TASK_STATUSES: readonly TaskStatus[] = ["pending", "in_progress", "completed"]

function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value)
}

/**
 * Parse a `task_list_state` event payload.
 *  - `tasks` is not an array: return null (ignore this frame and keep current state);
 *  - `tasks: []`: return an empty array (contract "clear" semantics);
 *  - item missing id/content/status or invalid status: skip it without filling defaults;
 *  - non-empty array with zero valid items: return null (bad frame) instead of clearing the list.
 */
export function parseTaskListEvent(event: unknown): TaskListItem[] | null {
  if (!event || typeof event !== "object") return null
  const raw = (event as { tasks?: unknown }).tasks
  if (!Array.isArray(raw)) return null
  const tasks: TaskListItem[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === "string" ? row.id.trim() : ""
    const content = typeof row.content === "string" ? row.content.trim() : ""
    const status = row.status
    if (!id || !content || !isTaskStatus(status) || seen.has(id)) continue
    seen.add(id)
    const activeForm = typeof row.activeForm === "string" ? row.activeForm.trim() : ""
    tasks.push(activeForm ? { id, content, status, activeForm } : { id, content, status })
  }
  // Non-empty array with zero recognized items: treat as a bad frame so a parse failure never clears the existing list.
  return raw.length && !tasks.length ? null : tasks
}

/** Event reducer: valid frame replaces, invalid frame preserves current state, empty array clears. */
export function taskListAfterEvent(current: TaskListItem[], event: unknown): TaskListItem[] {
  return parseTaskListEvent(event) ?? current
}

export type TaskSummary = {
  total: number
  completed: number
  allComplete: boolean
  current: TaskListItem | null
  currentLabel: string
}

/**
 * Current item: prefer in_progress (use activeForm if present), otherwise the first pending item;
 * when all are done, show "All done". Count only true completed items, never in_progress.
 */
export function summarizeTasks(tasks: readonly TaskListItem[]): TaskSummary {
  let completed = 0
  let active: TaskListItem | null = null
  let firstPending: TaskListItem | null = null
  for (const task of tasks) {
    if (task.status === "completed") completed += 1
    else if (task.status === "in_progress" && !active) active = task
    else if (task.status === "pending" && !firstPending) firstPending = task
  }
  const total = tasks.length
  const allComplete = total > 0 && completed === total
  const current = active ?? firstPending
  const currentLabel = allComplete
    ? t("All done")
    : current
      ? current.status === "in_progress"
        ? current.activeForm || current.content
        : current.content
      : ""
  return { total, completed, allComplete, current, currentLabel }
}
