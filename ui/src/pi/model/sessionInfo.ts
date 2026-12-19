/**
 * Session info (plan §7.1 session-info, P5.3; design §3.3 session-info, §1.9 honest data). Pure functions loaded directly by node --test.
 * Missing data always returns null (entire row omitted); never fill defaults.
 */

/** Token counts in usage_state (same as UsageState.tokens in useRelay) */
import { tpl } from "../../i18n/index.ts"
export type PiUsageTokens = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number }

/** Cache hit percentage (rounded) = cacheRead / (input + cacheRead); null if missing or denominator is 0 */
export function cacheHitOf(tokens: PiUsageTokens | null | undefined): number | null {
  const input = tokens?.input
  const read = tokens?.cacheRead
  if (typeof input !== "number" || typeof read !== "number" || !Number.isFinite(input) || !Number.isFinite(read)) return null
  if (input + read <= 0) return null
  return Math.round((read / (input + read)) * 100)
}

/** get_git_branch response (G11, verified against extension/pi-remote-sync.ts cmdGetGitBranch): { branch, repoRoot, detached, error? } */
export type PiGitBranch = { branch: string; detached: boolean }

/**
 * Response -> branch. Returns null if branch is null (not in a repo), errored, or malformed (branch row omitted).
 * detached = HEAD points to a commit rather than a branch; branch is a short SHA.
 */
export function gitBranchOf(reply: unknown): PiGitBranch | null {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return null
  const rec = reply as Record<string, unknown>
  if (typeof rec.branch !== "string" || !rec.branch.trim()) return null
  return { branch: rec.branch.trim(), detached: rec.detached === true }
}

/** Branch row text: when detached, branch is a short SHA followed by " (detached)" so commit hashes aren't mistaken for branch names */
export function gitBranchText(branch: PiGitBranch | null): string | null {
  if (!branch) return null
  return branch.detached ? tpl`${branch.branch} (detached)` : branch.branch
}

/** Model row: "Claude Sonnet 4.5 · medium" (modelMeta.name, then modelId, then relay.model; null if no model) */
export function sessionModelLine(meta: { name?: string; modelId?: string } | null | undefined, model: string | null | undefined, thinkingLevel: string | null | undefined): string | null {
  const name = meta?.name || meta?.modelId || model || ""
  if (!name) return null
  return thinkingLevel ? `${name} · ${thinkingLevel}` : name
}
