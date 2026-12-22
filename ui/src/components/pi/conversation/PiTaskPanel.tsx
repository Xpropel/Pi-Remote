import { useLayoutEffect, useRef } from "react"
import type { TaskProgress } from "@/chat/composer/taskList"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { CircleCheck } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { T_SECONDARY } from "./styles"
import type { PiTaskListItem, PiTaskStatus } from "@/components/pi/shared/types"
import { translate as __piT } from "../../../i18n/index.ts"

const STATUS_TEXT: Record<PiTaskStatus, string> = { completed: __piT("Done"), in_progress: __piT("In progress"), pending: __piT("To do") }

/** 14px status icon (matches card headers and tool rows in stream) */
function TaskIcon({ status }: { status: PiTaskStatus }) {
  if (status === "completed")
    return <CircleCheck aria-hidden size={14} strokeWidth={1.5} className="shrink-0 text-(--cw-text-3)" />
  if (status === "in_progress")
    return (
      <span className="inline-grid size-[14px] shrink-0 place-items-center">
        <PiSpinner size={12} tone="muted" arc={0.5} label={__piT("In progress")} />
      </span>
    )
  return (
    <span aria-hidden className="inline-grid size-[14px] shrink-0 place-items-center">
      <span className="size-[11.5px] rounded-full border-[1.5px] border-(--cw-status-idle-ring)" />
    </span>
  )
}

/** Completed / total task count */
export function taskProgress(tasks: readonly PiTaskListItem[], progress?: TaskProgress) {
  if (progress) return { done: progress.completed, total: progress.total }
  return { done: tasks.filter((t) => t.status === "completed").length, total: tasks.length }
}

export interface PiTaskRowsProps {
  tasks: readonly PiTaskListItem[]
  variant: "desktop" | "phone"
}

/** Task row: status circle + title + trailing muted status; active item is bold (layout follows ch5/TaskRow, copy is Pi's) */
export function PiTaskRows({ tasks, variant }: PiTaskRowsProps) {
  const list = useRef<HTMLUListElement>(null)
  const active = tasks.find(task => task.status === "in_progress")?.id
  // Reveal progress on open and when the active task changes, without
  // jumping back while a reader is reviewing a different row.
  useLayoutEffect(() => {
    if (active) list.current?.querySelector('[data-status="in_progress"]')?.scrollIntoView({ block: "nearest" })
  }, [active])
  const phone = variant === "phone"
  return (
    <ul ref={list} data-pi-part="task-rows" className={cn("m-0 list-none p-0", !phone && "max-h-[min(42dvh,24rem)] overflow-y-auto overscroll-contain")}>
      {tasks.map((t) => (
        <li
          key={t.id}
          data-status={t.status}
          className={cn(
            "flex items-center gap-2 rounded-(--cw-radius-row)",
            phone ? "min-h-12 px-3 text-(length:--cw-text-base)" : "min-h-8 px-2.5 text-(length:--cw-text-md)",
          )}
        >
          <TaskIcon status={t.status} />
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              // Completed tasks stay readable: secondary gray (§4.6; B5), one shade lighter than todo --cw-text-2 with subtle strikethrough so active task stands out
              t.status === "completed" && cn(T_SECONDARY, "line-through decoration-(--cw-text-4)"),
              t.status === "in_progress" && "font-(--cw-weight-semibold) text-(--cw-text)",
              t.status === "pending" && "text-(--cw-text-2)",
            )}
          >
            {t.status === "in_progress" && t.activeForm ? t.activeForm : t.content}
          </span>
          <span className={cn("shrink-0 text-(length:--cw-text-sm)", T_SECONDARY)}>{STATUS_TEXT[t.status]}</span>
        </li>
      ))}
    </ul>
  )
}

export interface PiTaskPanelProps {
  tasks: readonly PiTaskListItem[]
  progress?: TaskProgress
  preview?: string
  className?: string
}

/**
 * Task panel (PiTaskPanel; compose from kit: Spinner; modeled on ch3/TodoProgressCard header and ch5/TaskRow rows).
 * Desktop: floating overlay above tray, 360px wide, header "Tasks · 2/4 done", borderless indented rows. Panel layout inferred (run-brief ⑦: expanded tray unverified).
 * Mobile wraps PiTaskRows inside a PiSheet (assembled by screen).
 */
export function PiTaskPanel({ tasks, progress, preview, className }: PiTaskPanelProps) {
  const { done, total } = taskProgress(tasks, progress)
  return (
    <section
      data-pi-part="task-panel"
      aria-label={__piT("Tasks")}
      className={cn(
        "w-[360px] rounded-(--cw-radius-popover) border border-(--cw-border) bg-(--cw-surface) p-1.5 shadow-(--cw-shadow-popover)",
        className,
      )}
    >
      <header className="flex h-8 items-center px-2.5 text-(length:--cw-text-md)">
        <span className="font-(--cw-weight-semibold) text-(--cw-text)">{__piT("Tasks")}</span>
        <span className={cn("ml-1.5", T_SECONDARY)}>
          · {done}/{total}{__piT(" Done")}</span>
      </header>
      {preview && <p className={cn("mx-2.5 mb-1 mt-0 text-(length:--cw-text-sm)", T_SECONDARY)}>{preview}</p>}
      <PiTaskRows tasks={tasks} variant="desktop" />
    </section>
  )
}
