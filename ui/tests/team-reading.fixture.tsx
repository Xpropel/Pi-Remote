import { useState, useLayoutEffect } from "react"
import { addHistory, taskData, taskReads } from "./team-reading.tasks"
import { createRoot } from "react-dom/client"
import "../src/pi/styles/tokens.local.css"
import "../src/pi/styles/tokens.css"
import "../src/pi/styles/index.css"
import "../src/pi/team/team.css"
import { PiRoot } from "../src/components/pi/shared/PiRoot"
import { PiLayerProvider } from "../src/components/pi/shared/layers"
import { usePiDevice } from "../src/pi/hooks/usePiDevice"
import { loadCatalog } from "../src/i18n"
import { TeamDrafts } from "../src/pi/team/drafts"
import { TeamPreview } from "../src/pi/team/stream"
import { messageLiteral } from "../src/pi/team/generated/models"
import type { SessionRef, TeamClient, History } from "../src/pi/team/api"
import type { Channel } from "../src/pi/team/useTeam"

await loadCatalog()
const { ProjectView } = await import("../src/pi/team/ProjectView")

// Mount the normal project reader with a local member and several pages of hits.
// Any extra lookup is visible to the test even when it returns the same data.
const sessions = [{ id: "plans", title: "发布计划" }, { id: "notes", title: "Project notes" }]
const archive = { id: "retrospective", title: "回顾 · Retrospective" }
const reads: string[] = []
const historyReads: string[] = []
let paging: PromiseWithResolvers<void> | undefined
Object.assign(window, { reads, taskReads, historyReads })
const paragraph = "交付时间 · Review the dates and confirm the estimates. **最新进展** 🧑🏽‍💻\n\n"
const long = "项目".repeat(9500) + "a".repeat(110000)
const messages: History["messages"] = Array.from({ length: 60 }, (_, index) => {
  const seq = index + 1
  const user = seq % 2 === 1
  return {
    seq, taskId: "job" + Math.floor(index / 2), author: user ? "小白" : "Pi", role: user ? "user" : "assistant",
    created: 1_750_000_000_000 + seq * 1000,
    body: user ? "Question " + seq : (seq === 20 ? long : paragraph) + "Release 计划 " + seq + "\n\n" + paragraph,
  }
})
// Successive previews must identify distinct tasks, including when the next
// one starts before the reader has cleared the previous preview.
const liveTask = () => "live-" + (messages.length + 1)
const history = (id: string, projectId: string, end: number): History => ({
  thread: { id, projectId, title: "Team" },
  running: id === "plans" && channel.preview.get()?.id === liveTask() ? liveTask() : null, more: end > 40,
  messages: id === "plans" ? messages.slice(Math.max(0, end - 40), end) : [],
})
const client = {
  account: { role: "member" },
  drafts: new TeamDrafts(),
  resource: (key: string, { projectId, taskId }: { projectId: string; taskId?: string }, query = {}) => ({
    key: JSON.stringify([key, projectId, taskId, query]), read: async () => {
      if (key === "threads") return { projectId, items: projectId === "Archive" ? [archive] : sessions, page: {} }
      if (projectId === "Archive") return { total: 0, pending: [] }
      return taskData(key, taskId, query)
    },
  }),
  transcript: (id: string, project: string) => ({ key: id, read: async () => {
    historyReads.push(id)
    return history(id, project, messages.length)
  } }),
  earlier: async (id: string, before: number, _signal: AbortSignal, project: string) => {
    historyReads.push("earlier")
    return history(id, project, before - 1)
  },
  matchedPage: async (id: string, project: string, hit: { seq: number }) => {
    reads.push("open " + hit.seq)
    return history(id, project, hit.seq)
  },
  searchMessages: async (_id: string, _project: string, { term, cursor }: { term: string; cursor?: string }) => {
    const start = Number(cursor ?? messages.length)
    reads.push("find " + start)
    if (cursor && paging) await paging.promise
    const rows = messages.slice(Math.max(0, start - 24), start).reverse()
    const items = rows.flatMap(({ body, ...message }) => {
      const match = messageLiteral(term).exec(body)
      if (!match) return []
      const offset = match.index, end = offset + match[0].length
      return [{ ...message, offset, match: match[0], units: body.length, prefix: body.slice(Math.max(0, offset - 75), offset),
        suffix: body.slice(end, end + 80), newer: message.seq < messages.length ? message.seq + 1 : null }]
    })
    return { items, upper: messages.length, scan: { count: rows.length, bytes: 1000, first: start, last: rows.at(-1)!.seq },
      page: { next: start > rows.length ? String(start - rows.length) : null } }
  },
} as unknown as TeamClient
const channel = { connected: true, connection: 1, threadReady: true, messages: 1, threads: 1, tasks: 1, preview: new TeamPreview() } as Channel

export function Reader() {
  const device = usePiDevice()
  const [generation, update] = useState(1)
  const [messageGeneration, publish] = useState(1)
  useLayoutEffect(() => {
    Object.assign(window, {
      pausePaging: () => { paging = Promise.withResolvers<void>() },
      resumePaging: () => { paging?.resolve(); paging = undefined },
      addTasks: (count: number) => { addHistory(count); update(n => n + 1) },
      installReplies: (replies: string[]) => {
        const [user, assistant] = messages.splice(0)
        for (const body of replies) {
          const seq = messages.length + 1, taskId = "job" + seq
          messages.push({ ...user, seq, taskId, body: "Question " + seq }, { ...assistant, seq: seq + 1, taskId, body })
        }
      },
      finishReply: (body: string) => {
        messages.push({ ...messages[1], seq: messages.length + 1, taskId: liveTask(), body })
        publish(n => n + 1)
      },
      appendReply: (text: string) => {
        const preview = channel.preview
        const taskId = liveTask()
        const prior = preview.get()
        const offset = prior?.id === taskId ? prior.bytes : 0
        preview.append("Studio", "plans", { taskId, text, offset }, false)
        if (!offset) publish(n => n + 1)
      },
    })
  }, [])
  const [thread, select] = useState<SessionRef | undefined>(sessions[0])
  const [name, change] = useState("Studio")
  const project = { id: name, name, device: "Lab", bits: 3, online: true, revision: 1, owner: null, approval: false, reviewerAvailable: null }
  return (
    <PiRoot ui="cursor" viewport={device.viewport} theme="light" device={device.frame}>
      <PiLayerProvider>
        <div className="pt-app"><div className="pt-shell">
          <header className="pt-header">
            <button className="pt-link" onClick={() => select(undefined)}>List</button>
            <button className="pt-link" onClick={() => { change("Archive"); select(archive) }}>Switch project</button>
          </header>
          <ProjectView key={project.id} client={client} project={project} channel={{ ...channel, tasks: generation, messages: messageGeneration }} phone={!device.desktop}
            thread={thread} select={select} inbox={false} clearInbox={() => {}} />
        </div></div>
      </PiLayerProvider>
    </PiRoot>
  )
}
createRoot(document.getElementById("root")!).render(<Reader />)
