/**
 * s5/usage: populated Settings page (for screenshots / visual diffing; open Settings from the sidebar).
 * Builds on `settings`: room commands return settings docs, providers, models, MCP servers, skills, and templates, while getUsage returns a seeded ~1-year snapshot
 * so "Models & Sessions", "Extensions", and "Usage Activity" all show realistic content; dates anchor "today" to MOCK_NOW (+08:00) for deterministic screenshots.
 */
import type { ProfileSettings } from "../../../../relay/data/contract.generated.ts"
import { previewProfiles } from "../../../settings/dev/previewProfiles.ts"
import { addDaysToDayKey } from "../../../usage/format.ts"
import type { UsageDay, UsageSnapshotV1 } from "../../../usage/types.ts"
import { BASE, MBP } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const TODAY = "2026-10-24"
const DAYS = 364

function seeded(seed: number): () => number {
  let value = seed
  return () => {
    value = (value * 1664525 + 1013904223) % 4294967296
    return value / 4294967296
  }
}

function usageSnapshot(): UsageSnapshotV1 {
  const rnd = seeded(20261024)
  const days: UsageDay[] = Array.from({ length: DAYS }, (_, index) => {
    const date = addDaysToDayKey(TODAY, index - (DAYS - 1))
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay()
    const base = weekday === 0 || weekday === 6 ? 0.3 : 1
    const ramp = 0.25 + 0.75 * (index / DAYS)
    const wave = 0.55 + 0.45 * Math.sin(index / 11)
    const activity = rnd() < 0.18 ? 0 : Math.max(0, base * ramp * wave * (0.3 + rnd() * 1.2))
    const tokens = Math.round(activity * (160_000 + rnd() * 240_000))
    const messages = Math.round(activity * (40 + rnd() * 60))
    return {
      date,
      tokens: {
        total: tokens,
        input: Math.round(tokens * 0.72),
        output: Math.round(tokens * 0.2),
        cacheRead: Math.round(tokens * 0.06),
        cacheWrite: tokens - Math.round(tokens * 0.72) - Math.round(tokens * 0.2) - Math.round(tokens * 0.06),
      },
      messages: { user: messages, assistant: messages },
      sessions: messages > 0 ? Math.max(1, Math.round(activity * 5)) : 0,
    }
  })
  const recent = days.slice(-30)
  const totals = recent.reduce(
    (acc, day) => ({
      tokens: acc.tokens + day.tokens.total,
      messagesUser: acc.messagesUser + day.messages.user,
      messagesAssistant: acc.messagesAssistant + day.messages.assistant,
      sessions: acc.sessions + day.sessions,
      activeDays: acc.activeDays + (day.sessions > 0 ? 1 : 0),
    }),
    { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 },
  )
  let current = 0
  for (let index = days.length - 1; index >= 0 && days[index].sessions > 0; index--) current += 1
  let longest = 0
  let run = 0
  for (const day of days) {
    run = day.sessions > 0 ? run + 1 : 0
    longest = Math.max(longest, run)
  }
  const peakOf = (pick: (day: UsageDay) => number) =>
    days.reduce<{ date: string; value: number } | null>((best, day) => (pick(day) > (best?.value ?? 0) ? { date: day.date, value: pick(day) } : best), null)
  return {
    v: "usage.activity.v1",
    generatedAt: MOCK_NOW,
    deviceId: MBP.id,
    timezone: { id: "Asia/Shanghai", offsetMinutes: 480 },
    range: { firstDay: days[0].date, lastDay: days[days.length - 1].date, days: days.length },
    days,
    summary: {
      totals,
      streaks: { current, longest },
      peaks: { tokens: peakOf((day) => day.tokens.total), messages: peakOf((day) => day.messages.user) },
      models: [
        { provider: "anthropic", model: "claude-sonnet-4-5", tokens: Math.round(totals.tokens * 0.64) },
        { provider: "39api", model: "deepseek-v4.1-flash", tokens: Math.round(totals.tokens * 0.22) },
        { provider: "openai", model: "gpt-5.1-codex", tokens: Math.round(totals.tokens * 0.09) },
        { provider: "local", model: "llama-3.3", tokens: Math.round(totals.tokens * 0.03) },
        { provider: "local", model: "qwen3-coder", tokens: Math.round(totals.tokens * 0.02) },
      ],
      modelsWindowDays: 30,
    },
    coverage: { files: 212, parsedFiles: 212, cacheHitFiles: 188, skippedFiles: 0, truncated: false, errors: 0, scanMs: 140, source: "pi-sessions" },
    cache: { hit: false, generatedFrom: "incremental" },
  }
}

const SNAPSHOT = usageSnapshot()

const previewSettings = {
  piRemote: { launcher: "hidden" as const, idleTimeoutMinutes: 0 },
  defaultProvider: "anthropic",
  defaultModel: "claude-sonnet-4-5",
  defaultThinkingLevel: "medium",
  hideThinkingBlock: false,
  enableSkillCommands: true,
  enableInstallTelemetry: true,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  images: { blockImages: false, autoResize: true },
  compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 24576 },
  modelThinkingLevels: { "claude-sonnet-4-5": "medium" },
  packages: [],
  extensions: [],
} satisfies ProfileSettings

const RESPONSES: Record<string, unknown> = {
  get_provider_auth: {
    providers: [
      { id: "anthropic", displayName: "Anthropic", models: 3, configured: true, authSource: "stored" },
      { id: "39api", displayName: "39api", models: 2, configured: true, authSource: "models_json_key", baseUrl: "https://api.39api.com/v1" },
      { id: "openai", displayName: "OpenAI", models: 1, configured: false },
    ],
  },
  get_available_models: {
    models: [
      { provider: "anthropic", id: "claude-sonnet-4-5" },
      { provider: "anthropic", id: "claude-opus-4-1" },
      { provider: "anthropic", id: "claude-haiku-4-5" },
      { provider: "39api", id: "deepseek-v4.1-flash" },
      { provider: "39api", id: "deepseek-v4.1" },
    ],
  },
  get_commands: {
    commands: [
      { name: "code-review", description: "Review code changes and list issues", source: "skill" },
      { name: "literature", description: "Search and organize academic papers", source: "skill", sourceInfo: { disableModelInvocation: true } },
      { name: "review", description: "Code review template · with file arguments", source: "prompt" },
      { name: "summarize", description: "Summarize long text into key points", source: "prompt" },
    ],
  },
  get_active_tools: { tools: ["read", "bash", "edit", "write", "grep", "ls"] },
  get_all_tools: {
    tools: [
      { name: "read", description: "Read files" },
      { name: "bash", description: "Run commands" },
      { name: "edit", description: "Edit files" },
      { name: "write", description: "Write files" },
      { name: "grep", description: "Search files" },
      { name: "ls", description: "List directory" },
    ],
  },
  get_host_diag: { piVersion: "1.3.0", nodeVersion: "v22.18.0", platform: "darwin", arch: "arm64", extensionVersion: "4.0.0" },
}

const fixture: PiLiveFixture = {
  id: "s5-usage",
  now: MOCK_NOW,
  note: "Populated Settings state: room commands return settings / providers / models / MCP / skills, getUsage returns a ~1-year snapshot; all demo values.",
  relay: {
    ...BASE,
    ...previewProfiles(MBP.id, previewSettings),
    runCommand: async (command: string) => RESPONSES[command] ?? {},
    runDeviceCommand: async (_deviceId: string, command: string) => RESPONSES[command] ?? {},
    getUsage: async (deviceId: string) => ({ deviceId, available: true, snapshotId: "ab".repeat(16), receivedAt: SNAPSHOT.generatedAt, stale: false, snapshot: { ...SNAPSHOT, deviceId } }),
  },
}
export default fixture
