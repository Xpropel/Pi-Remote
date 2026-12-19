/**
 * Unified entry point for Section B mocks (design §6.4: a / c import CONVO_* and ARCHIVE directly from here).
 * All numbers are derived from the same data: tray "Changes +N −M" = changes view total = git diff --stat;
 * "Terminal 1" = running command count; "Tasks 2/4" = completed / total.
 */
import { CHANGES_TOTAL } from "@/pi/dev/fixtures/gallery/bChanges"
import { TASKS, TERMINALS } from "@/pi/dev/fixtures/gallery/bConvo"

export * from "./bChanges"
export * from "./bConvo"
export * from "./bFiles"
export * from "./bOther"

/** Tray pill data (shape = PiTrayItem in Section C PiComposerDock) */
export const TRAY_TASKS = {
  kind: "tasks" as const,
  label: `Tasks ${TASKS.filter((t) => t.status === "completed").length}/${TASKS.length}`,
}
export const TRAY_TERMINAL = {
  kind: "terminal" as const,
  label: `Terminal ${TERMINALS.filter((t) => t.state === "running").length}`,
  running: TERMINALS.some((t) => t.state === "running"),
}
export const TRAY_CHANGES = {
  kind: "changes" as const,
  label: "Changes",
  added: CHANGES_TOTAL.added,
  removed: CHANGES_TOTAL.removed,
}
