import type { LiveUpdatePayload, LiveUpdatePhase } from "../../platform/liveActivity.ts"
import { historyRevision } from "../../relay/data/sessionAccess.ts"
import type { Relay } from "../../relay/useRelay.ts"

type SelectedSession = Pick<Relay, "authed" | "online" | "selectedDevice" | "selectedDeviceId" |
  "sidebarOwner" | "roomId" | "roomCryptoStatus" | "rooms" | "lazySession">

/** Only the selected, verified plaintext room can have a temporary
 * permission. A preview or a file copied to another computer cannot. */
export function liveDetailTarget(relay: SelectedSession) {
  const computer = relay.selectedDevice
  const account = relay.sidebarOwner?.accountId
  const revision = historyRevision(computer)
  if (!relay.authed || !relay.online || !account || !revision || relay.lazySession || relay.roomCryptoStatus ||
      !computer || computer.id !== relay.selectedDeviceId || computer.auth === "key" ||
      computer.requiresSealedContent !== false || (computer.accountId && computer.accountId !== account)) return null
  const room = relay.rooms.find(item => item.id === relay.roomId && !item.previewOnly && item.deviceId === computer.id)
  if (!room?.online || room.accountId !== account || room.accessRevision !== revision ||
      room.enc !== false || room.requiresSealedContent || room.firstMessageEnc) return null
  return JSON.stringify([account, computer.id, revision, room.id, room.hostRevision, room.clearedAt])
}

// Native chips use the same fixed English words on Android and iOS.
// Text coming from an agent, a terminal, or a user never supplies labels.
const STATUS: Record<Exclude<LiveUpdatePhase, "idle">, readonly [string, string, string]> = {
  asking: ["Asking", "Question for you", "Open Pi to reply"],
  waiting: ["Confirm", "Action required", "Open Pi to review"],
  thinking: ["Thinking", "Thinking", "Reasoning"],
  working: ["Working", "Working", "Generating response"],
  running: ["Running", "Running", "Tool in progress"],
  done: ["Worked", "Worked", "Response ready"],
  error: ["Failed", "Failed", "Open Pi to review the error"],
}

/** Construct a status-only card from scratch. New fields on a rich card
 * remain private unless deliberately included here. */
export function liveStatusOnly(input: LiveUpdatePayload): LiveUpdatePayload {
  const { phase, progress, taskCompleted, taskTotal, startedAt } = input
  if (phase === "idle" || !Object.hasOwn(STATUS, phase)) return { phase: "idle" }
  const [chip, title, detail] = STATUS[phase]
  const card: LiveUpdatePayload = { phase, chip, title, detail }
  if (startedAt != null && Number.isSafeInteger(startedAt) && startedAt > 0) card.startedAt = startedAt
  if (progress != null && Number.isInteger(progress) && progress >= 0 && progress <= 100) card.progress = progress
  if (taskTotal != null && Number.isInteger(taskTotal) && taskTotal > 0 && taskTotal <= 1_000_000 &&
      taskCompleted != null && Number.isInteger(taskCompleted) && taskCompleted >= 0 && taskCompleted <= taskTotal) {
    card.taskTotal = taskTotal
    card.taskCompleted = taskCompleted
    card.title = title + " · " + taskCompleted + "/" + taskTotal
  }
  return card
}
