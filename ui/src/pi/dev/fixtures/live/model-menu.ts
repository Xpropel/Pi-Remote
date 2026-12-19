/** c/model-menu: model and thinking-level menu: current Claude Sonnet 4.5 · medium; Qwen3 Coder unconfigured. */
import { BASE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const MODELS = [
  { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000, input: ["text", "image"], reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high"] },
  { provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1", contextWindow: 200000, input: ["text", "image"], reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high"] },
  { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 400000, input: ["text", "image"], reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"] },
  // cost matches pi 1.3.0 model catalog (gemini-2.5-pro in pi-ai providers/data/google.json); tiers forwarded verbatim by extension toModel (G12)
  {
    provider: "google", id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    contextWindow: 1000000,
    input: ["text", "image"],
    reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high"],
    cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, tiers: [{ inputTokensAbove: 200000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 }] },
  },
  { provider: "deepseek", id: "deepseek-v3.1", name: "DeepSeek V3.1", contextWindow: 128000, input: ["text"], reasoning: true, thinkingLevels: ["off", "low", "medium", "high"] },
  { provider: "qwen", id: "qwen3-coder", name: "Qwen3 Coder", contextWindow: 262000, input: ["text"] },
]
/**
 * get_available_models response (replica c/mock.ts C_MODELS). Shape mirrors chat/slash.tsx: models = all, available = configured;
 * "unconfigured" = present in models but absent from available. Field-by-field parity with data-interface §4.11.2 not yet checked.
 * Fields added in 2026-11-09 redesign: entries include reasoning / thinkingLevels (per-model subset), top level includes
 * defaultModel (device default model; bridge still sends it, menu no longer shows an Auto row or reads it); when missing, menu degrades gracefully (adjustable after switching level).
 */
export const GET_MODELS = { models: MODELS, available: MODELS.filter((x) => x.provider !== "qwen"), defaultModel: { provider: "anthropic", id: "claude-sonnet-4-5" } }
/** get_available_thinking_levels response */
export const GET_THINKING_LEVELS = { levels: ["off", "minimal", "low", "medium", "high"] }

const fixture: PiLiveFixture = {
  id: "model-menu",
  now: MOCK_NOW,
  note: "Gemini's cost note ('2× price above 200k input') is derived by costNoteOf from cost.tiers in the response (G12 frontend fix); after the 2026-11-09 redesign the menu lists only `available` (Qwen3 Coder omitted) and Gemini's cost note only appears in the hover explainer card.",
  relay: {
    ...BASE,
    // get_git_branch (extension response { branch, repoRoot, detached }) supplies branch in the status row: added in P5 lane c
    runCommand: commandTable({
      get_available_models: GET_MODELS,
      get_available_thinking_levels: GET_THINKING_LEVELS,
      get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false },
    }),
  },
}
export default fixture
