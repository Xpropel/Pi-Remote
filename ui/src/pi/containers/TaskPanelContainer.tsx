import { PiTaskPanel, PiTaskRows, taskProgress } from "@/components/pi/conversation/PiTaskPanel"
import { PiSheet } from "@/components/pi/shared"
import { PI_UI_IDS, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Task panel (plan section 7.2 task-panel, P5.4, lane b): relay.taskList (raw task_list_state frame, unmodified by frontend),
 * row copy mirrors chat/composer/TaskListCard.tsx (active item shows activeForm); blue progress bar removed.
 * Open state (cross-lane contract, R2/p5-lanes.md section 2): opened by tray "Tasks n/m" pill in lane c --
 * - Desktop: ui.menu?.id === PI_UI_IDS.tasks; ComposerContainer mounts it in PiComposerDock's panel slot (popover above tray, width 360).
 * - Mobile: ui.sheet?.id === PI_UI_IDS.tasks; PhoneApp mounts it in the sheet slot (half PiSheet "Tasks · 2/4 complete", row height 48, M-03).
 * Renders nothing when closed; desktop also hides when the list is empty (tray omits the pill too).
 */
export function TaskPanelContainer(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const tasks = relay.taskList
  if (variant === "desktop") {
    if (ui.menu?.id !== PI_UI_IDS.tasks || tasks.length === 0) return null
    return <PiTaskPanel tasks={tasks} />
  }
  if (ui.sheet?.id !== PI_UI_IDS.tasks) return null
  const { done, total } = taskProgress(tasks)
  return (
    <PiSheet
      title={t("Tasks")}
      subtitle={tpl`${done}/${total} complete`}
      size="half"
      onOpenChange={(open) => {
        if (!open) act.closeSheet()
      }}
    >
      <PiTaskRows tasks={tasks} variant="phone" />
    </PiSheet>
  )
}
