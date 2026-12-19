/** b/task-panel: r-s1 running, task_list_state has 4 items (2 completed / 1 in progress / 1 pending) -> tray "Tasks 2/4" selected, panel open. */
import { STREAMING } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "task-panel",
  now: MOCK_NOW,
  note: "Panel open state and selected pill are UI state (usePiUiState), not in relay.",
  relay: { ...STREAMING },
}
export default fixture
