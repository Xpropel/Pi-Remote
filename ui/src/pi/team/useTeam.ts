import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { watchAppVisibility } from "@/platform/appVisibility"
import { isNativeApp } from "@/platform/android"
import { describe, TeamError, type Resource, type TeamClient, type ViewerMutation } from "./api"
import type { Body, Params } from "./generated/contract"
import { sockets, viewerEvent, viewerReady, type Change, type Subscribe } from "./generated/events"
import { TeamPreview } from "./stream"

// Abort a view's mutations when it leaves the screen. Composer submissions
// deliberately follow their separate, per-draft lifecycle.
export function useViewAction(client: TeamClient) {
  const scope = useRef<AbortController>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => controller.abort()
  }, [client])
  return useCallback(<K extends ViewerMutation>(operation: K, params: Params<K>, body: Body<K>) =>
    client.write(operation, params, body, scope.current?.signal), [client])
}

type Snapshot<T> = {
  client: TeamClient; key: string; connection: number; generation: number; data?: T; error?: string
}
type ReadOptions<T> = {
  onData?: (value: T) => void
  onMissing?: () => void
  connection?: number
  restart?: number
  /** Refresh in the background without invalidating the current authority. */
  refresh?: number
  /** Retain the last snapshot but cancel the active fetch and its retry. */
  paused?: boolean
  observe?: (read: () => void) => () => void
}

// Keep one in-flight read plus one coalesced follow-up for each resource.
// View changes cancel obsolete reads before any new view can display them.
export function useTeamData<T>(
  client: TeamClient, resource: Resource<T> | undefined, generation: number,
  { onData, onMissing, connection = 0, restart = 0, refresh = 0, paused = false, observe }: ReadOptions<T> = {},
): { data?: T; error?: string; generation?: number } {
  const key = resource?.key
  const update = useEffectEvent((value: T) => onData?.(value))
  const missing = useEffectEvent(() => onMissing?.())
  const read = useEffectEvent((signal: AbortSignal, previous?: T) => resource!.read(signal, previous))
  const [snapshot, setSnapshot] = useState<Snapshot<T>>()
  if (snapshot && (snapshot.client !== client || snapshot.key !== key || snapshot.connection !== connection)) {
    setSnapshot(undefined)
  }
  const retain = useEffectEvent(() =>
    snapshot?.client === client && snapshot.key === key && snapshot.connection === connection ? snapshot.data : undefined)
  const request = useRef<(generation: number) => void>(() => {})
  useLayoutEffect(() => {
    // A retry belongs to the connection or view which started the read.
    // Keep the last confirmed data available for offline editing, but do
    // not let a delayed 404 clear it before the new subscription arrives.
    if (!key || paused) return
    const controller = new AbortController()
    const { signal } = controller
    let pending = false, requested: number | undefined
    // An explicit restart supersedes a delayed read without unmounting
    // unaffected views that still use the same resource and login.
    let previous = retain()
    request.current = async revision => {
      if (signal.aborted) return
      requested = revision
      if (pending) return
      pending = true
      do {
        const current = requested
        requested = undefined
        try {
          const data = await read(signal, previous)
          if (signal.aborted) return
          previous = data
          update(data)
          setSnapshot({ client, key, connection, generation: current, data })
        } catch (err) {
          if (signal.aborted) return
          if (err instanceof TeamError && [401, 403, 404].includes(err.status)) {
            previous = undefined
            if (err.status === 403 || err.status === 404) missing()
          }
          if (requested === undefined) {
            setSnapshot({ client, key, connection, generation: current, data: previous, error: describe(err) })
          }
        }
      } while (requested !== undefined && !signal.aborted)
      pending = false
    }
    return () => {
      controller.abort()
      // A disabled resource can outlive its last read, for example when an
      // open file is withdrawn. The callback still closes over that payload.
      previous = undefined
      request.current = () => {}
    }
  }, [client, key, connection, restart, paused])
  useEffect(() => {
    if (!key || paused) return
    const read = () => request.current(generation)
    read()
    return observe?.(read)
  }, [client, key, generation, connection, restart, refresh, paused, observe])
  return snapshot?.client === client && snapshot.key === key && snapshot.connection === connection ? snapshot : {}
}

type Selection = { project: string; thread: string; admin: boolean; devices: boolean }
const initial = { home: 0, project: 0, files: 0, directory: 0, workers: 0, workload: 0, audit: 0, threads: 0, tasks: 0, taskStatus: 0, messages: 0, logins: 0 }
type Revision = keyof typeof initial
const all = Object.keys(initial) as Revision[]

export function useTeamChannel(
  client: TeamClient, project: string, thread: string, admin: boolean, devices: boolean,
  onRevoke: (projectId: string) => void, onRemoved: (threadId: string) => void,
) {
  const revoke = useEffectEvent(onRevoke)
  const removed = useEffectEvent(onRemoved)
  const [connection, setConnection] = useState(0)
  const [connected, setConnected] = useState(false)
  const [disconnected, setDisconnected] = useState(false)
  const [confirmed, setConfirmed] = useState<Selection>()
  const [revisions, setRevisions] = useState(initial)
  const [preview] = useState(() => new TeamPreview())
  const selection = useRef({ project, thread, admin, devices })
  const wakeSocket = useRef<(refreshOpen: boolean) => void>(() => {})
  const resume = useCallback(() => wakeSocket.current(false), [])
  const retry = useCallback(() => wakeSocket.current(true), [])
  const subscribe = useRef<() => void>(() => {})
  const dirty = useRef(new Set<Revision>())
  const batch = useRef<number | undefined>(undefined)
  const transcript = useRef<number | undefined>(undefined)
  const readMessages = useRef<(() => void) | undefined>(undefined)
  const observeMessages = useCallback((read: () => void) => {
    readMessages.current = read
    return () => { if (readMessages.current === read) readMessages.current = undefined }
  }, [])

  const flush = useCallback(() => {
    window.clearTimeout(batch.current)
    batch.current = undefined
    if (!dirty.current.size) return
    if (dirty.current.has("messages")) {
      window.clearTimeout(transcript.current)
      transcript.current = undefined
    }
    const keys = [...dirty.current]
    dirty.current.clear()
    setRevisions(old => {
      const next = { ...old }
      for (const key of keys) next[key]++
      // File lists belong to a particular project read. Presence changes
      // can refresh the project without invalidating an open snapshot.
      if (keys.includes("files")) next.files = next.project
      return next
    })
  }, [])
  const refresh = useCallback(() => {
    all.forEach(key => dirty.current.add(key))
    flush()
  }, [flush])
  const changed = useCallback((id: string, resource: Change["resource"], session?: string, tasks = true, addedOnly = false) => {
    const keys = dirty.current
    const active = selection.current
    if (resource === "removed" && session) {
      client.drafts.prune((p, target) => p !== id || target !== session)
      if (preview.get()?.threadId === session) preview.clear()
      if (!active.project && !active.admin && tasks) keys.add("home")
    }
    if (resource === "logins") keys.add("logins")
    else if (resource === "workers") {
      if (active.admin) keys.add("workers")
    } else if (resource === "directory" || resource === "workload" || resource === "audit") {
      if (active.admin) {
        keys.add("audit")
        if (resource !== "audit") keys.add("workload")
        if (resource === "directory") keys.add("directory")
      }
    } else if (resource === "projects") keys.add("home")
    else if (id === active.project) {
      if (resource === "files") {
        keys.add("project")
        keys.add("files")
        flush()
        return
      }
      // A new, independent submission shifts pages and counts but cannot
      // supersede a pinned review. Any other task change in the same batch
      // still invalidates that review, even if the latest event was an add.
      if (resource === "tasks") {
        keys.add("tasks")
        if (!addedOnly) keys.add("taskStatus")
      } else if (resource === "project" || resource === "threads") keys.add(resource)
      else {
        keys.add("threads")
        if (tasks) {
          keys.add("tasks")
          keys.add("taskStatus")
        }
        if (resource === "messages" && session === active.thread) {
          // Start the active transcript read without waiting for a workspace
          // render. A burst during that read still produces one follow-up.
          transcript.current ??= window.setTimeout(() => {
            transcript.current = undefined
            readMessages.current?.()
          }, 4)
        }
      }
    }
    if (keys.size) batch.current ??= window.setTimeout(flush, 65)
  }, [client, flush, preview])

  useLayoutEffect(() => {
    if (project !== selection.current.project || thread !== selection.current.thread) {
      window.clearTimeout(transcript.current)
      transcript.current = undefined
      preview.clear()
    }
    selection.current = { project, thread, admin, devices }
    subscribe.current()
  }, [project, thread, admin, devices, preview])

  useEffect(() => {
    let stopped = false, subscribed = false, retryDelay = 400, lastFrame = 0
    let timer: number | undefined
    let current: WebSocket | undefined
    function connect() {
      if (stopped || !client.active) return
      subscribed = false
      lastFrame = Date.now()
      const socket = current = new WebSocket(client.origin.replace(/^http/, "ws") + sockets.viewer)
      let phase: "hello" | "auth" | "ready" = "hello"
      let seq = 0, watchId = 0
      let timeout = window.setTimeout(() => socket.close(), 12000)
      const schedule = () => {
        window.clearTimeout(timeout)
        timeout = window.setTimeout(() => socket.close(), 12000)
      }
      subscribe.current = () => {
        if (socket.readyState !== WebSocket.OPEN || phase !== "ready") return
        const { project, thread, admin, devices } = selection.current
        const stream = preview.get()
        const request: Subscribe = {
          type: "subscribe", watchId: ++watchId, projectId: project || null, threadId: thread || null, administration: admin,
          ...(devices ? { devices: true } : {}),
        }
        if (stream && stream.threadId === thread && stream.projectId === project) {
          request.resume = { taskId: stream.id, offset: stream.bytes }
        }
        schedule()
        socket.send(JSON.stringify(request))
      }
      socket.onmessage = event => {
        if (stopped || current !== socket || !client.active || socket.readyState !== WebSocket.OPEN) return
        try {
          const frame: unknown = JSON.parse(event.data)
          lastFrame = Date.now()
          if (phase === "hello") {
            phase = "auth"
            client.authorize(socket, frame)
            return
          }
          if (phase === "auth") {
            if (!viewerReady.is(frame)) throw new Error("Invalid team handshake")
            phase = "ready"
            subscribe.current()
            return
          }
          if (!viewerEvent.is(frame) || frame.seq !== ++seq) throw new Error("Team event gap")
          const active = selection.current
          if (frame.type === "subscribed") {
            if (frame.watchId !== watchId) return
            if (frame.threadId !== (active.thread || null) || frame.projectId !== (active.project || null)) {
              throw new Error("Unexpected subscription")
            }
            window.clearTimeout(timeout)
            if (frame.preview) {
              if (!frame.available || !frame.threadId || !frame.projectId) throw new Error("Unexpected preview")
              preview.append(frame.projectId, frame.threadId, frame.preview, true)
            } else if (preview.get()?.threadId === active.thread) preview.clear()
            if (!frame.available && active.project) {
              // An offline viewer can miss a removal. Hide the previous view
              // before slow HTTP reads finish. A missing thread alone does
              // not invalidate its siblings, so check the project next.
              setConfirmed(undefined)
              if (active.thread) {
                changed(active.project, "removed", active.thread)
                removed(active.thread)
              } else revoke(active.project)
            } else setConfirmed(active)
            if (!subscribed) {
              subscribed = true
              retryDelay = 400
              setDisconnected(false)
              setConnected(true)
              setConnection(n => n + 1)
              refresh()
            } else if (!frame.available) refresh()
          } else if (frame.type === "progress") {
            if (frame.watchId !== watchId) return
            if (frame.threadId !== active.thread || frame.projectId !== active.project) throw new Error("Unexpected progress")
            preview.append(frame.projectId, frame.threadId, frame, false)
          } else if (frame.type === "access") {
            if (frame.revoked) {
              client.drafts.prune(id => id !== frame.projectId)
              if (preview.get()?.projectId === frame.projectId) preview.clear()
              revoke(frame.projectId)
            }
            changed("", "projects")
            if (frame.revoked && frame.projectId === active.project) flush()
          } else if (frame.type === "change") {
            changed("projectId" in frame ? frame.projectId : "", frame.resource,
              "threadId" in frame ? frame.threadId : undefined, "tasks" in frame ? frame.tasks : true,
              frame.resource === "tasks" && frame.addedOnly)
            if (frame.resource === "removed") {
              if (frame.threadId === active.thread) flush()
              removed(frame.threadId)
            }
          }
        } catch { socket.close(4002) }
      }
      socket.onclose = event => {
        window.clearTimeout(timeout)
        if (stopped || current !== socket || !client.active) return
        setConnected(false)
        setDisconnected(true)
        if (event.code === 4001) {
          preview.clear()
          return client.onExpired?.()
        }
        timer = window.setTimeout(connect, retryDelay + Math.floor(Math.random() * 200))
        retryDelay = Math.min(12000, retryDelay * 2)
      }
    }
    function wake(refreshOpen: boolean) {
      if (document.hidden || stopped || !client.active) return
      if (current?.readyState === WebSocket.OPEN) {
        if (Date.now() - lastFrame > 75000) current.close()
        // Visibility can return just after the online event. Until the
        // current socket confirms its first selection, HTTP would still
        // read the prior grant. That confirmation already refreshes once.
        else if (subscribed && refreshOpen) refresh()
      } else if (!current || current.readyState === WebSocket.CLOSED) {
        clearTimeout(timer)
        connect()
      }
    }
    const offline = () => {
      setConnected(false)
      setDisconnected(true)
      current?.close()
    }
    wakeSocket.current = wake
    const monitor = window.setInterval(() => {
      if (current?.readyState === WebSocket.OPEN && Date.now() - lastFrame > 75000) offline()
    }, 15000)
    connect()
    // On a WebView, visibility and native activity arrive independently.
    // Refresh once when both are present. Late native signals still
    // check the transport. A new socket already refreshes when its first
    // subscription is confirmed. Keep both recovery paths on the web.
    let foreground = true
    const unwatch = isNativeApp() ? watchAppVisibility(visible => {
      const returning = visible && !foreground
      foreground = visible
      if (returning) wake(true)
    }) : undefined
    const online = unwatch ? resume : retry
    if (!unwatch) document.addEventListener("visibilitychange", retry)
    window.addEventListener("online", online)
    window.addEventListener("offline", offline)
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(batch.current)
      batch.current = undefined
      clearTimeout(transcript.current)
      transcript.current = undefined
      clearInterval(monitor)
      current?.close()
      unwatch?.()
      window.removeEventListener("online", online)
      window.removeEventListener("offline", offline)
      document.removeEventListener("visibilitychange", retry)
    }
  }, [client, changed, refresh, preview, flush, resume, retry])
  const projectReady = confirmed?.project === project && confirmed.admin === admin
  return {
    connected, connection, disconnected, projectReady, threadReady: projectReady && confirmed.thread === thread,
    devicesReady: connected && !!confirmed?.devices,
    retry, resume, ...revisions, refresh, changed, flushChanges: flush,
    preview, observeMessages,
  }
}

export type Channel = ReturnType<typeof useTeamChannel>
