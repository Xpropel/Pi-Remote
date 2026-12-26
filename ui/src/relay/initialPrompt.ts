import type { SendImage } from "./transcript.ts"
import { t } from "../i18n/index.ts"

export type ModelChoice = { provider: string; modelId: string }
export type PromptSelection = {
  model?: ModelChoice
  thinkingLevel?: string
  askOnly?: boolean
}

export function expectedChoice(choice?: PromptSelection | null): PromptSelection | undefined {
  if (!choice) return
  const { model, thinkingLevel, askOnly } = choice
  return {
    ...(model ? { model: { provider: model.provider, modelId: model.modelId } } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}), ...(askOnly ? { askOnly: true } : {}),
  }
}

/** A retry of an explicit slash action must preserve its original meaning.
 * Resource prompts expand on the workstation. Ordinary prose never does. */
export type PromptIntent = "resource" | "follow"
export type SendContext = InitialPrompt | { intent: PromptIntent; onAccepted?: (dispatched: boolean) => void }

export type InitialPrompt = {
  intent?: "follow"
  roomId: string
  deviceId: string
  expected: PromptSelection
  retryImages?: SendImage[]
  unchanged: () => boolean
  onAccepted?: () => void
}

type RunCommand = (command: string, args: Record<string, unknown> | undefined, targetRoomId: string) => Promise<unknown>
type Options = {
  roomId: string
  active: () => boolean
  run: RunCommand
  model?: ModelChoice | null
  thinkingLevel?: string | null
  askOnly?: boolean
  canSetTools?: boolean
}
const readTools = ["read", "grep", "ls", "find", "tool_search"]

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function confirmsModel(value: unknown, requested: ModelChoice): boolean {
  const model = record(value)
  return model.provider === requested.provider && (model.modelId || model.id) === requested.modelId
}

/** A first message belongs to one selection. Acknowledging a command and
 * confirming the chosen value are separate checks. An old host may return
 * a bare ack, in which case read back from the same room before continuing. */
export async function prepareInitialPrompt(options: Options): Promise<PromptSelection | null> {
  const { roomId, active, run, model, thinkingLevel, askOnly } = options
  const expected: PromptSelection = {}
  if (!roomId || !active()) return null
  // Reject before applying a model or reasoning level. The actual tools
  // write also verifies current authority after encryption and signing.
  if (askOnly && !options.canSetTools) throw new Error(t("Admin token required"))
  if (model) {
    const choice = { provider: model.provider, modelId: model.modelId }
    const result = record(await run("set_model", choice, roomId))
    if (!active()) return null
    const selected = result.model ?? record(await run("get_state", undefined, roomId)).model
    if (!active()) return null
    if (result.ok === false || !confirmsModel(selected, choice)) throw new Error(t("Pi did not confirm the selected model."))
    expected.model = choice
  }
  if (thinkingLevel) {
    const result = record(await run("set_thinking_level", { level: thinkingLevel }, roomId))
    if (!active()) return null
    const applied = result.level ?? record(await run("get_state", undefined, roomId)).thinkingLevel
    if (!active()) return null
    if (result.ok === false || applied !== thinkingLevel) throw new Error(t("Pi did not confirm the selected reasoning level."))
    expected.thinkingLevel = thinkingLevel
  }
  if (askOnly) {
    const result = record(await run("set_active_tools", { tools: [...readTools] }, roomId))
    if (!active()) return null
    const tools = result.tools ?? record(await run("get_active_tools", undefined, roomId)).tools
    if (!active()) return null
    if (result.ok === false || !Array.isArray(tools) || tools.some(name => !readTools.includes(name))) {
      throw new Error(t("Pi could not confirm Ask only mode. Review the tools before sending."))
    }
    expected.askOnly = true
  }
  return expected
}
