import type { Pending } from "../src/pi/team/api"
const now = Date.UTC(2027, 0, 2, 0, 5)
const day = 86_400_000
const full = "完整的任务说明 · Project delivery notes\n".repeat(480)
const encoder = new TextEncoder()
let latest = 80
const states = ["failed", "rejected", "failed", "interrupted", "failed", "missed"] as const
function item(seq: number): Pending {
  const long = seq === 64
  const preview = long ? full.slice(0, 300) : "任务 " + seq + " · Plan the release, compare estimates and check the data with the team."
  return {
    id: String(seq), revision: 1, seq, threadId: "plans", title: "Release " + seq, author: "小白",
    own: true, memberId: "local", state: states[seq % states.length], issue: null,
    preview, promptBytes: encoder.encode(long ? full : preview).length, due: null, updated: null, created: now - (80 - seq) * 1000,
  }
}
export const taskReads: string[] = []
export function addHistory(amount: number) { latest += amount }
const pending = ["running", "queued"].map((state, index) => ({
  ...item(102 - index), threadId: "notes", state,
}))
export function taskData(key: string, taskId?: string, query: { before?: string; after?: string; state?: string; days?: string } = {}) {
  taskReads.push(key)
  if (key === "summary") return { projectId: "Studio", total: latest + pending.length, pending, history: latest, reviews: 0 }
  if (key === "active") return { total: pending.length, items: pending, page: {} }
  if (key === "history") {
    const rows = Array.from({ length: latest }, (_, i) => item(latest - i))
      .filter(row => !query.state || row.state === query.state)
    const start = query.before ? rows.findIndex(row => row.seq < Number(query.before))
      : query.after ? Math.max(0, rows.findIndex(row => row.seq <= Number(query.after)) - 40) : 0
    const items = rows.slice(start, start + 40)
    return { total: rows.length, items, page: {
      next: start + items.length < rows.length ? items.at(-1)?.id : null,
      previous: start > 0 ? items[0]?.id : null,
    } }
  }
  if (key === "task") return { ...item(Number(taskId)), projectId: "Studio" }
  if (key === "taskPrompt") return { taskId, revision: 1, threadId: "plans", projectId: "Studio", prompt: full, reviewId: null }
  if (key === "usage") {
    const days = Number(query.days)
    const items = Array.from({ length: days }, (_, index) => {
      // The aggregate reaches MAX_SAFE_INTEGER microdollars exactly.
      const count = index === 0 ? 9_007_200 : 1
      const reported = index === 3 ? 0 : count
      const priced = index === 2 ? 0 : reported
      return {
        day: Date.UTC(2027, 0, 2) - day * index,
        replies: count, reported, priced,
        input: reported, output: reported ? 90 : 0, cacheRead: reported ? 8 : 0, cacheWrite: reported ? 2 : 0,
        estimatedUsdMicros: index === 0 ? Number.MAX_SAFE_INTEGER - days + 3 : priced ? 1 : null,
      }
    })
    return { projectId: "Studio", projectRevision: 1, scope: "mine", from: items.at(-1)!.day, asOf: now, days, items }
  }
  throw new Error(key)
}
