import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react"
import { describe, type TeamClient } from "./api"

// Never allow a late response for another account, project or session to
// replace the current view. Refreshes keep only the last matching snapshot.
export function useTeamData<T>(client: TeamClient, path: string, generation: number, onData?: (value: T) => void, connection = 0): { data?: T; error?: string; generation?: number } {
  const update = useEffectEvent((value: T) => onData?.(value))
  const [snapshot, setSnapshot] = useState<{ path: string; connection: number; generation?: number; data?: T; error?: string }>()
  useEffect(() => {
    let current = true
    if (path) {
      client.call<T>(path).then(data => {
        if (current) {
          update(data)
          setSnapshot({ path, connection, generation, data })
        }
      }).catch(err => {
        if (current) setSnapshot({ path, connection, generation, error: describe(err) })
      })
    }
    return () => { current = false }
  }, [client, path, generation, connection])
  return snapshot?.path === path && snapshot.connection === connection ? snapshot : {}
}

export function useTeamChannel(client: TeamClient, thread: string) {
  const [connection, setConnection] = useState(0)
  const [connected, setConnected] = useState(false)
  const [disconnected, setDisconnected] = useState(false)
  const tryAgain = useRef<() => void>(() => {})
  const [revision, setRevision] = useState(0)
  const [policy, setPolicy] = useState(0)
  const [stream, setStream] = useState<{ thread: string; id: string; text: string; interrupted?: boolean }>()
  const activeThread = useRef(thread)
  const current = useRef<WebSocket | null>(null)
  const refresh = useCallback(() => setRevision(n => n + 1), [])
  const resume = useCallback(() => {
    const socket = current.current
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "watch", thread: activeThread.current || null }))
    }
  }, [])

  useEffect(() => {
    activeThread.current = thread
    if (connected) resume()
  }, [connected, resume, thread])

  useEffect(() => {
    let stopped = false, dropped = false, retry = 400, lastFrame = Date.now()
    let timer: number | undefined, batch: number | undefined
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
            setDisconnected(false)
            setConnection(n => n + 1)
            setConnected(true)
            setPolicy(n => n + 1)
            refresh()
          } else if (phase === "ready" && frame.type === "delta" && frame.thread === activeThread.current) {
            const hadGap = dropped
            dropped = false
            setStream(prev => {
              if (prev && prev.id === frame.id && prev.text && hadGap) {
                return { id: frame.id, thread: frame.thread, text: prev.text + " … " + frame.text, interrupted: true }
              }
              if (prev && prev.id === frame.id && prev.interrupted) {
                return { id: frame.id, thread: frame.thread, text: prev.text + frame.text, interrupted: true }
              }
              return { id: frame.id, thread: frame.thread, text: (prev && prev.id === frame.id ? prev.text : "") + frame.text }
            })
          } else if (phase === "ready" && (frame.type === "policy" || frame.type === "refresh")) {
            if (frame.type === "policy") setPolicy(n => n + 1)
            if (!batch) batch = window.setTimeout(() => { batch = undefined; refresh() }, 65)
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
        setPolicy(n => n + 1)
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
      clearTimeout(batch)
      clearInterval(monitor)
      current.current?.close()
      window.removeEventListener("online", wake)
      window.removeEventListener("offline", offline)
      document.removeEventListener("visibilitychange", wake)
    }
  }, [client, refresh])
  return { connected, connection, disconnected, retry: () => tryAgain.current(), policy, revision, refresh, stream: stream?.thread === thread ? stream : undefined }
}

export type Channel = ReturnType<typeof useTeamChannel>
