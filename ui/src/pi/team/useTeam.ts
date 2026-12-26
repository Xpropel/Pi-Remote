import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { describe, TeamError, type TeamClient } from "./api"

type Reader<T> = {
  read?: (signal: AbortSignal, previous?: T) => Promise<T>
  missing?: () => void
}
type Snapshot<T> = {
  client: TeamClient; path: string; connection: number; generation: number; data?: T; error?: string
}

// The server may already have committed a create/delete when a grant is
// withdrawn. A delayed response must not change the next project's selection.
// Composer submissions deliberately keep their separate per-draft lifecycle.
export function useViewAction(client: TeamClient) {
  const scope = useRef<AbortController>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => controller.abort()
  }, [client])
  return useCallback(<T>(path: string, data: object, method = "POST") =>
    client.call<T>(path, data, method, scope.current?.signal), [client])
}

// Each resource has one outstanding read and one coalesced follow-up. Cancelling
// every pending read on a busy project would starve slower phones of updates.
export function useTeamData<T>(
  client: TeamClient, path: string, generation: number, onData?: (value: T) => void,
  connection = 0, reader?: Reader<T>,
): { data?: T; error?: string; generation?: number } {
  const update = useEffectEvent((value: T) => onData?.(value))
  const missing = useEffectEvent(() => reader?.missing?.())
  const read = useEffectEvent((signal: AbortSignal, previous?: T) =>
    reader?.read ? reader.read(signal, previous) : client.call<T>(path, undefined, "GET", signal))
  const [snapshot, setSnapshot] = useState<Snapshot<T>>()
  const request = useRef<(generation: number) => void>(() => {})
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    const { signal } = controller
    let pending = false
    let requested = 0
    let previous: T | undefined
    request.current = async revision => {
      requested = revision
      if (pending) return
      pending = true
      do {
        const current = requested
        try {
          const data = await read(signal, previous)
          if (signal.aborted) return
          previous = data
          update(data)
          setSnapshot({ client, path, connection, generation: current, data })
        } catch (err) {
          if (signal.aborted) return
          if (err instanceof TeamError && [401, 403, 404].includes(err.status)) {
            previous = undefined
            if (err.status === 404) missing()
          }
          if (requested === current) {
            setSnapshot({ client, path, connection, generation: current, data: previous, error: describe(err) })
          }
        }
        if (requested === current) break
      } while (!signal.aborted)
      pending = false
    }
    return () => { controller.abort() }
  }, [client, path, connection])
  useEffect(() => {
    if (path) request.current(generation)
  }, [client, path, generation, connection])
  return snapshot?.client === client && snapshot.path === path && snapshot.connection === connection ? snapshot : {}
}

type Scope = "admin" | "presence" | "sessions" | "tasks" | "messages" | "removed" | "project"
type Revisions = { revision: number; policy: number; sessions: number; tasks: number; messages: number }
type Stream = { thread: string; id: string; text: string; bytes: number; interrupted?: boolean }
const encoder = new TextEncoder()
const initial = { revision: 0, policy: 0, sessions: 0, tasks: 0, messages: 0 }
const all = Object.keys(initial) as (keyof Revisions)[]

export function useTeamChannel(client: TeamClient, project: string, thread: string, admin: boolean, onRevoke: (ids: string[]) => void) {
  const revoke = useEffectEvent(onRevoke)
  const [connection, setConnection] = useState(0)
  const [access, setAccess] = useState(0)
  const [connected, setConnected] = useState(false)
  const [disconnected, setDisconnected] = useState(false)
  const tryAgain = useRef<() => void>(() => {})
  const [revisions, setRevisions] = useState<Revisions>(initial)
  const [stream, setStream] = useState<Stream>()
  const activeProject = useRef(project)
  const activeThread = useRef(thread)
  const administration = useRef(admin)
  const changedWatch = useRef(false)
  const current = useRef<WebSocket | null>(null)
  const watching = useRef<{ socket: WebSocket; thread: string }>(null)
  const dirty = useRef(new Set<keyof Revisions>())
  const batch = useRef<number | undefined>(undefined)
  const flush = useCallback(() => {
    window.clearTimeout(batch.current)
    batch.current = undefined
    const keys = [...dirty.current]
    dirty.current.clear()
    setRevisions(old => {
      const next = { ...old }
      for (const key of keys) next[key]++
      return next
    })
  }, [])
  const refresh = useCallback(() => {
    all.forEach(key => dirty.current.add(key))
    flush()
  }, [flush])
  const changed = useCallback((id?: string, scope?: Scope, session?: string, tasks = true) => {
    const keys = dirty.current
    if (administration.current) keys.add("revision")
    if (scope === "removed" && session) {
      client.drafts.prune((p, path) => p !== id || path !== "sessions/" + session)
      setStream(prev => prev?.thread === session ? undefined : prev)
    }
    if (scope === "presence") keys.add("policy")
    else if (scope !== "admin") {
      if (!scope || !id) all.forEach(key => keys.add(key)) // legacy unscoped invalidation
      else if (id === activeProject.current) {
        if (scope !== "tasks") keys.add("sessions")
        if (scope !== "sessions" && tasks) keys.add("tasks")
        if (scope === "project" || (session && session === activeThread.current)) keys.add("messages")
      }
    }
    if (keys.size) batch.current ??= window.setTimeout(flush, 65)
  }, [client, flush])
  const resume = useCallback(() => {
    const socket = current.current
    const thread = activeThread.current
    if (socket?.readyState === WebSocket.OPEN && (watching.current?.socket !== socket || watching.current.thread !== thread)) {
      socket.send(JSON.stringify({ type: "watch", thread: thread || null }))
      watching.current = { socket, thread }
    }
  }, [])

  useLayoutEffect(() => {
    activeProject.current = project
    administration.current = admin
    if (activeThread.current && activeThread.current !== thread) changedWatch.current = true
    activeThread.current = thread
    if (connected) resume()
  }, [connected, resume, thread, project, admin])

  useEffect(() => {
    let stopped = false, dropped = false, retry = 400, lastFrame = Date.now()
    let timer: number | undefined
    function connect() {
      if (stopped || !client.active) return
      const socket = new WebSocket(client.origin.replace(/^http/, "ws") + "/team/v1/events")
      current.current = socket
      let phase = "hello"
      const timeout = window.setTimeout(() => socket.close(), 12000)
      socket.onmessage = event => {
        if (stopped || current.current !== socket || !client.active) return
        try {
          lastFrame = Date.now()
          const frame = JSON.parse(event.data)
          if (phase === "hello" && frame.type === "hello") {
            phase = "auth"
            client.authorize(socket, frame)
          } else if (phase === "auth" && frame.type === "ready") {
            phase = "ready"
            retry = 400
            window.clearTimeout(timeout)
            // Subscribe before announcing reconnection. A fast worker can
            // already be streaming by the time a passive React effect runs.
            resume()
            setDisconnected(false)
            setConnection(n => n + 1)
            setConnected(true)
            refresh()
          } else if (phase === "ready" && frame.type === "delta" && frame.thread === activeThread.current) {
            const switched = changedWatch.current
            const hadGap = dropped || switched
            dropped = changedWatch.current = false
            setStream(prev => {
              const prior = prev && prev.id === frame.id && prev.thread === frame.thread ? prev : undefined
              const expected = prior?.bytes ?? 0
              const offset = Number.isSafeInteger(frame.offset) ? frame.offset : expected
              const missing = offset !== expected || Boolean(prior && switched && !Number.isSafeInteger(frame.offset))
              const text = (prior?.text ?? "") + (missing ? "\n\n…\n\n" : "") + frame.text
              const bytes = offset + encoder.encode(frame.text).byteLength
              const interrupted = missing || Boolean(prior && (prior.interrupted || hadGap))
              return { id: frame.id, thread: frame.thread, text, interrupted, bytes }
            })
          } else if (phase === "ready" && (frame.type === "policy" || frame.type === "refresh")) {
            if (frame.type === "policy" && Array.isArray(frame.revoked)) {
              if (frame.revoked.length) {
                client.drafts.prune(id => !frame.revoked.includes(id))
                if (frame.revoked.includes(activeProject.current)) setStream(undefined)
                revoke(frame.revoked)
                setAccess(value => value + 1)
                changed(undefined, "admin")
              } else changed(undefined, "presence")
            } else changed(frame.project, frame.scope, frame.thread, frame.tasks)
          }
        } catch { socket.close() }
      }
      socket.onclose = event => {
        window.clearTimeout(timeout)
        if (stopped || current.current !== socket || !client.active) return
        setConnected(false)
        setDisconnected(true)
        if (event.code === 4001) {
          dropped = false
          setStream(undefined)
          return client.onExpired?.()
        }
        dropped = true
        setStream(prev => (prev ? { ...prev, interrupted: true } : prev))
        timer = window.setTimeout(connect, retry)
        retry = Math.min(12000, retry * 2)
      }
    }
    function wake() {
      if (document.hidden || stopped || !client.active) return
      if (current.current?.readyState === WebSocket.OPEN) {
        refresh()
      } else if (!current.current || current.current.readyState === WebSocket.CLOSED) {
        clearTimeout(timer)
        connect()
      }
    }
    const offline = () => {
      setConnected(false)
      setDisconnected(true)
      current.current?.close()
    }
    tryAgain.current = wake
    // WebViews can resume with a half-open socket. The server sends an
    // authenticated pulse even if the project has no events or time limits.
    const monitor = window.setInterval(() => {
      if (current.current?.readyState === WebSocket.OPEN && Date.now() - lastFrame > 75000) offline()
    }, 15000)
    connect()
    window.addEventListener("online", wake)
    window.addEventListener("offline", offline)
    document.addEventListener("visibilitychange", wake)
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(batch.current)
      batch.current = undefined
      clearInterval(monitor)
      current.current?.close()
      window.removeEventListener("online", wake)
      window.removeEventListener("offline", offline)
      document.removeEventListener("visibilitychange", wake)
    }
  }, [client, changed, refresh, resume])
  return { connected, connection, access, disconnected, retry: () => tryAgain.current(), ...revisions, refresh, changed, stream: stream?.thread === thread ? stream : undefined }
}

export type Channel = ReturnType<typeof useTeamChannel>
