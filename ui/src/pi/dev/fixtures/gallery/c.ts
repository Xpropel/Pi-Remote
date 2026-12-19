/**
 * Area c gallery mock (design §3.5; moved from components/pi/composer/mock.ts in P3.3 for pi/dev only; types in components/pi/composer/types.ts, copy/options in c/options.ts): draft, pending images, slash commands, @ candidate pool, models, queue, preferences, command palette, usage stats.
 * Field shapes mirror ui/src types (via shared/types.ts), with fake but self-consistent values: every timestamp and count shown in screenshots derives from here or shared/mock.ts.
 * All timestamps are relative to C_NOW (= MOCK_NOW in shared/mock.ts, 2026-10-24 10:42 +08:00).
 */
import { piBaseName } from "@/components/pi/shared/format"
import type { PiRemoteQueueState } from "@/components/pi/shared/types"
import type { CHostMessage, CImage, CModel, CPrefs, PaletteCommand, PaletteSession, SlashGroup, SlashRow } from "@/components/pi/composer/types"
import { MOCK_NOW, mockDevice, mockSession, piSessionRow } from "./shared"

export const C_NOW = MOCK_NOW
const S = 1000
const M = 60 * S

/* ---------------- composer: draft and attachments ---------------- */

/** Draft for composer-keyboard (S1): two lines of text + 1 @ mention + 1 image */
export const C_DRAFT = "Test landscape mode too — when the keyboard opens,\nthe composer should stay pinned above it"
export const C_DRAFT_MENTIONS = ["ui/src/mobile/useMobileViewport.ts"]
export const C_DRAFT_IMAGES: CImage[] = [{ mimeType: "image/jpeg", bytes: 96 * 1024 }]

/** Model and thinking level for current session r-s1 (shared MOCK_MODEL + thinkingLevel "medium") */
export const C_MODEL_LABEL = { name: "Sonnet 4.5", thinking: "medium" }

/* ---------------- Slash commands (E09, matching COMMANDS in ui/src/chat/slash.tsx) ---------------- */

/** The 19 built-in slash commands from slash.tsx COMMANDS, same order and descriptions (/commands renamed to "Command palette" per G01, inferred) */
export const SLASH_BUILTINS: SlashRow[] = [
  { key: "model", name: "/model", desc: "Switch model" },
  { key: "thinking", name: "/thinking", desc: "Switch thinking level" },
  { key: "name", name: "/name", desc: "Rename session (followed by new name)" },
  { key: "compact", name: "/compact", desc: "Compact context" },
  { key: "regenerate", name: "/regenerate", desc: "Regenerate previous reply" },
  { key: "session", name: "/session", desc: "View current session" },
  { key: "copy", name: "/copy", desc: "Copy previous reply" },
  { key: "settings", name: "/settings", desc: "List setting names" },
  { key: "system", name: "/system", desc: "View current system prompt" },
  { key: "follow", name: "/follow", desc: "Send text after this turn finishes" },
  { key: "new", name: "/new", desc: "New session" },
  { key: "resume", name: "/resume", desc: "Switch to another session" },
  { key: "fork", name: "/fork", desc: "Fork from a user message" },
  { key: "clone", name: "/clone", desc: "Clone current branch into a new session" },
  { key: "tree", name: "/tree", desc: "Jump to a node in the session tree" },
  { key: "stats", name: "/stats", desc: "Messages, tokens, and cost" },
  { key: "usage", name: "/usage", desc: "Context usage" },
  { key: "tools", name: "/tools", desc: "Manage enabled tools" },
  { key: "commands", name: "/commands", desc: "Open command palette" },
]

/** Resource commands from get_commands (pi on MacBook Pro): desc = [action, source, description].join(" · ") (slash.tsx resourceRow) */
export const SLASH_RESOURCES: SlashRow[] = [
  { key: "resource:review-pr", name: "/review-pr", desc: "Run · Template · Review changes against the team checklist" },
  { key: "resource:release-notes", name: "/release-notes", desc: "Run · Skill · Draft release notes from commit history" },
]

/** slashUsage ordering (count descending, ties by recency): drives the Frequent group */
export const SLASH_USAGE_ORDER = ["compact", "model", "fork"]

/** Empty-query browse groups (matches slashParse.ts groupSlashBrowse; group titles per design: Frequent / Built-in / Local resources) */
export function slashBrowseGroups(): SlashGroup[] {
  const frequent = SLASH_USAGE_ORDER.map((k) => SLASH_BUILTINS.find((r) => r.key === k)).filter(
    (r): r is SlashRow => !!r,
  )
  const taken = new Set(frequent.map((r) => r.key))
  return [
    { title: "Frequent", rows: frequent },
    { title: "Built-in", rows: SLASH_BUILTINS.filter((r) => !taken.has(r.key)) },
    { title: "Local resources", rows: SLASH_RESOURCES },
  ]
}

/* ---------------- @ mentions (E08, ui/src/chat/composer/mention.ts) ---------------- */

/** Candidate pool: files from tool inputs + file pane reads (most recent first, cap MENTION_CANDIDATE_MAX = 20) */
export const MENTION_POOL = [
  "ui/src/mobile/useMobileViewport.ts",
  "ui/src/mobile/MobileConversation.tsx",
  "test/mobile.test.mjs",
  "ui/src/mobile/mobile.css",
  "ui/src/shell/shell.css",
  "ui/src/relay/presence.ts",
]

/** Input for mention-menu screen: "Check out @mob", with shell.css already selected */
export const MENTION_QUERY = "mob"
export const MENTION_TEXT_BEFORE = "Check out "
export const MENTION_SELECTED = ["ui/src/shell/shell.css"]

/* ---------------- Models and thinking levels (E10 E11 G02) ---------------- */

export const C_MODELS: CModel[] = [
  { key: "anthropic/claude-sonnet-4-5", provider: "anthropic", modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", spec: "200k · Images", current: true },
  { key: "anthropic/claude-opus-4-1", provider: "anthropic", modelId: "claude-opus-4-1", name: "Claude Opus 4.1", spec: "200k · Images" },
  { key: "openai/gpt-5", provider: "openai", modelId: "gpt-5", name: "GPT-5", spec: "400k · Images" },
  { key: "google/gemini-2.5-pro", provider: "google", modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", spec: "1M · Images", costNote: "2× price above 200k input" },
  { key: "deepseek/deepseek-v3.1", provider: "deepseek", modelId: "deepseek-v3.1", name: "DeepSeek V3.1", spec: "128k" },
  { key: "qwen/qwen3-coder", provider: "qwen", modelId: "qwen3-coder", name: "Qwen3 Coder", spec: "262k", unconfigured: true },
]

/** Explainer card when hovering Gemini (ch4/ModelExplainer shape) */
export const GEMINI_EXPLAINER = {
  title: "Gemini 2.5 Pro",
  tagline: ["Google's long-context model"],
  context: "1M context window",
  cost: ["Above 200k input tokens,", "unit price doubles"],
  version: ["google/gemini-2.5-pro"],
}

/** Result of get_available_thinking_levels (currently medium) */
export const THINKING_LEVELS = [
  { value: "off", label: "Off" },
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
]
export const THINKING_CURRENT = "medium"

/* ---------------- Queue (F08 F09) ---------------- */

/**
 * Active remote_queue_state for r-s1: q1 is still pending, q2 has been injected into the current turn.
 * q1 text avoids the design draft's "also test landscape" because that nearly duplicates the current turn's user message in area b CONVO_LIVE (NOW−42s).
 * q2 is injected yet absent from the transcript: data-interface §5.3 "busy steer folds into the current turn: pi emits neither a user message event nor queue_update".
 */
export const C_REMOTE_QUEUE: PiRemoteQueueState = {
  rev: 12,
  items: [
    { id: "q1", segment: "follow_up", source: "web", text: "After testing, update the keyboard notes in README too", images: [], status: "pending", at: C_NOW - 40 * S },
    // Design wrote at NOW−55s / injectedAt NOW−10s: at NOW−55s pi was still idle (this turn began at NOW−42s) so it wouldn't queue;
    // steer injects after the tool finishes and before the next model call — in area b CONVO_LIVE that moment is NOW−32s (a-r1-52 start).
    { id: "q2", segment: "steer", source: "web", text: "Leave shell.css untouched for now", images: [], status: "injected", at: C_NOW - 38 * S, injectedAt: C_NOW - 32 * S },
  ],
}

/** Local terminal queue_update (read-only): one follow-up queued locally */
export const C_HOST_QUEUE: { steering: CHostMessage[]; followUp: CHostMessage[] } = {
  steering: [],
  followUp: [{ role: "user", content: [{ type: "text", text: "Run lint" }], timestamp: C_NOW - 25 * S }],
}

/** N in tray "Queued N" = items still waiting (remote pending + local) */
export function queueWaitingCount(): number {
  return (
    C_REMOTE_QUEUE.items.filter((i) => i.status === "pending").length +
    C_HOST_QUEUE.steering.length +
    C_HOST_QUEUE.followUp.length
  )
}

/* ---------------- Preferences (settings page and display options) ---------------- */

export const C_PREFS: CPrefs = {
  ui: "cursor",
  theme: "system",
  fontSize: "standard",
  density: "balanced",
  /** Default delivery when sending while busy (open confirmation 10) */
  busyDelivery: "steer",
  /** Behavior for "Send now" on queued messages */
  sendNow: "interrupt",
  /** Answer desktop confirmation dialogs from the web UI */
  dialogRemote: true,
  /** G1: allow the agent to ask questions via ask_user (default off) */
  askUser: false,
  /** G2: tool execution approval gate (default off) */
  approvalGate: false,
  /** G2 approval tier (default high-risk only) */
  approvalGateTier: "high-risk",
  /** Completion chime (default off) */
  sound: false,
  /** List grouping */
  grouping: "device",
}

/* ---------------- Command palette (G01 G07 B14) ---------------- */

export const PALETTE_COMMANDS: PaletteCommand[] = [
  { key: "new", label: "New session", keys: ["⇧", "⌘", "O"], icon: "new" },
  { key: "sidebar", label: "Toggle sidebar", keys: ["⌘", "B"], icon: "sidebar" },
  { key: "pane", label: "Toggle right pane", keys: ["⌘", "."], icon: "pane" },
  { key: "compact", label: "Compact context", icon: "compact" },
  { key: "regenerate", label: "Regenerate", icon: "regenerate" },
  { key: "tree", label: "Session tree", icon: "tree" },
  { key: "usage", label: "Usage & cost", icon: "usage" },
  { key: "inspect", label: "Inspect host info", icon: "inspect" },
  { key: "settings", label: "Settings", keys: ["⌘", ","], icon: "settings" },
]

/**
 * 4 most recent sessions (r-s1..r-s4): titles and leading markers computed from shared mock (piSessionRow: r-s1 idle, r-s2 running, r-s3 waiting, r-s4 done unread),
 * group name = "device/folder".
 */
export const PALETTE_SESSIONS: PaletteSession[] = ["r-s1", "r-s2", "r-s3", "r-s4"].flatMap((id) => {
  const s = mockSession(id)
  if (!s) return []
  const row = piSessionRow(s)
  const device = mockDevice(s.deviceId)
  return [{ id, title: row.title, marker: row.marker, group: `${device?.name ?? s.deviceId}/${piBaseName(s.cwd)}` }]
})

/* ---------------- Usage (G05 G06) ---------------- */

/**
 * Counts from get_session_stats (r-s1). Field names match data-interface §4.11.2:
 * `{ sessionFile, sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages, tokens, cost, usageByKind, costByModel, contextUsage? }`;
 * tokens, cost, costByModel, and contextUsage come from shared MOCK_USAGE (same usage_state).
 * totalMessages includes every message (including toolResult): 8 + 20 + 20 = 48 = r-s1 messageCount in shared mock.
 * The design draft's "You 12 · pi 36 · Tool calls 63" couldn't sum to 48 (63 calls imply 63 toolResults), so counts were adjusted.
 */
export const C_STATS = {
  userMessages: 8,
  assistantMessages: 20,
  toolCalls: 20,
  toolResults: 20,
  totalMessages: 48,
}

/* ---------------- New session (C06 D22) ---------------- */

/** Empty-session suggestions (mirrors the existing empty-session suggestion list) */
export const NEW_SESSION_SUGGESTIONS = [
  { key: "tests", label: "Check why tests are failing" },
  { key: "explain", label: "Explain the layout of this directory" },
  { key: "todo", label: "List TODOs in the code" },
]

/** Folder picker: recently used (by session updatedAt: pi-remote 2m ago, notes-app 5h ago) */
export const RECENT_FOLDERS = ["/Users/dev/code/pi-remote", "/Users/dev/code/notes-app"]

export const MINUTE = M
