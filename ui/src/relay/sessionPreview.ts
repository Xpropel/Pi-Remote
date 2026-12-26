/** One live preview subscription. Re-reading a file never launches Pi,
 * sends a prompt or goes through the write retry path. */
import type { SocketLike } from "./commands.ts"
import { hasCap, type ServerInfo } from "./protocol.ts"
import { isSealedArchiveSession } from "./relayFrameParsers.ts"
import type { ArchiveSession } from "./sessionArchive.ts"

type Frame = Record<string, unknown>
type Target = { deviceId: string; sessionId: string }
export type PreviewStatus = { state: "loading" | "unavailable"; code?: string }
export type PreviewSnapshot = Target & { server: ServerInfo; status: PreviewStatus }
type Subscription = Target & {
  server: ServerInfo
  socket: SocketLike
  id: string
  current: () => boolean
  status: PreviewStatus | null
}

function tracksPreview(server: ServerInfo) {
  return hasCap(server, "session.preview") && hasCap(server, "session.preview-status")
}

function validArchive(raw: unknown): raw is ArchiveSession {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const s = raw as Frame
  return typeof s.id === "string" && !!s.id && Array.isArray(s.messages) &&
    (s.enc !== 1 || typeof s.ct === "string") && s.messages.every(m => m &&
      (m.role === "assistant" || m.role === "user") &&
      (m.enc === 1 ? typeof m.ct === "string" : typeof m.text === "string"))
}

export class SessionPreview {
  private active: Subscription | null = null
  private serial = 0
  private opening = new Map<string, symbol>()
  private readonly publish: (view: PreviewSnapshot | null) => void

  constructor(publish: (view: PreviewSnapshot | null) => void) {
    this.publish = publish
  }

  private show(sub: Subscription, status: PreviewStatus | null) {
    if (!sub.id || this.active !== sub) return
    if (sub.status?.state === status?.state && sub.status?.code === status?.code) return
    sub.status = status
    const { deviceId, sessionId, server } = sub
    this.publish(status ? { deviceId, sessionId, server, status } : null)
  }

  private send(sub: Subscription) {
    const { socket, deviceId, sessionId } = sub
    if (tracksPreview(sub.server)) {
      sub.id = "pv_" + (++this.serial).toString(36) + "_" + Math.random().toString(36).slice(2, 9)
      this.show(sub, { state: "loading" })
    }
    try {
      socket.send(JSON.stringify({ type: "session_preview", deviceId, sessionId, ...(sub.id && { id: sub.id }) }))
    } catch {
      this.show(sub, { state: "unavailable", code: "device_offline" })
    }
  }

  watch(socket: SocketLike, server: ServerInfo, target: Target, current: () => boolean): () => void {
    this.cancel()
    if (socket.readyState !== 1 || !hasCap(server, "session.preview") || !current()) return () => {}
    const sub: Subscription = { ...target, socket, server, current, id: "", status: null }
    this.active = sub
    this.send(sub)
    return () => {
      if (this.active === sub) this.cancel()
    }
  }

  private cancel() {
    const sub = this.active
    if (!sub) return
    this.active = null
    this.opening.delete(`${sub.deviceId}\n${sub.sessionId}`)
    if (sub.id) this.publish(null)
    if (sub.socket.readyState !== 1) return
    try {
      sub.socket.send(JSON.stringify({ type: "session_preview", ...(sub.id && { id: sub.id }) }))
    } catch { /* Retired socket. */ }
  }

  retry(deviceId?: string, sessionId?: string) {
    const sub = this.active
    if (!sub || sub.status?.state !== "unavailable" || sub.deviceId !== deviceId ||
        sub.sessionId !== sessionId || !sub.current() || sub.socket.readyState !== 1) return
    this.send(sub)
  }

  /** Consume only preview status frames and errors in our id namespace.
   * Late errors from a previous selection must not become global notices. */
  handle(socket: SocketLike, msg: Frame): boolean {
    const error = msg.type === "error"
    if (msg.type !== "session_preview_status" && !(error && typeof msg.id === "string" && msg.id.startsWith("pv_"))) return false
    const sub = this.active
    if (!sub?.id || sub.socket !== socket || msg.id !== sub.id || !sub.current()) return true
    if ((!error || msg.deviceId != null) && msg.deviceId !== sub.deviceId) return true
    if ((!error || msg.sessionId != null) && msg.sessionId !== sub.sessionId) return true
    if (!error && msg.state !== "loading" && msg.state !== "unavailable") return true
    this.opening.delete(`${sub.deviceId}\n${sub.sessionId}`)
    if (!error && msg.state === "loading") this.show(sub, { state: "loading" })
    else this.show(sub, { state: "unavailable", code: typeof msg.code === "string" ? msg.code : "server_error" })
    return true
  }

  /** A purge may be followed by restoration of the same id while an
   * earlier encrypted body is still being opened. */
  forget(deviceId: string, sessionIds: readonly string[]) {
    for (const id of sessionIds) this.opening.delete(`${deviceId}\n${id}`)
  }

  async archive(
    socket: SocketLike, server: ServerInfo, msg: Frame,
    current: (deviceId: string, sessionId: string) => boolean,
    decrypt: (session: ArchiveSession) => Promise<ArchiveSession | null>,
    store: (deviceId: string, session: ArchiveSession) => void,
  ): Promise<void> {
    const sub = this.active
    const tracked = tracksPreview(server)
    if (tracked && (!sub?.id || sub.socket !== socket || sub.server !== server || sub.id !== msg.id || !sub.current())) return
    const deviceId = msg.deviceId
    const session = msg.session
    if (typeof deviceId !== "string" || !deviceId || (tracked && deviceId !== sub?.deviceId)) return
    if (tracked && session && typeof session === "object" && "id" in session && session.id !== sub?.sessionId) return
    if (!validArchive(session)) {
      if (tracked && sub) {
        this.opening.delete(`${sub.deviceId}\n${sub.sessionId}`)
        this.show(sub, { state: "unavailable", code: "server_error" })
      }
      return
    }
    const matched = sub?.socket === socket && sub.deviceId === deviceId && sub.sessionId === session.id
    if (tracked ? !matched : msg.id != null) return
    if (!current(deviceId, session.id)) return
    const key = `${deviceId}\n${session.id}`
    const token = Symbol()
    this.opening.set(key, token)
    const id = sub?.id
    // Old relays may push unrequested archives. Keep those caches warm,
    // but never let a slower decrypt replace a later update of the key.
    const active = () => this.opening.get(key) === token && current(deviceId, session.id) &&
      (!matched || (this.active === sub && sub.id === id && sub.current()))
    try {
      const data = isSealedArchiveSession(session) ? await decrypt(session) : session
      if (!active()) return
      if (!data || data.id !== session.id) {
        if (tracked && sub) this.show(sub, { state: "unavailable", code: "crypto_required" })
        return
      }
      store(deviceId, data)
      if (tracked && sub) this.show(sub, null)
    } catch {
      if (tracked && sub && active()) this.show(sub, { state: "unavailable", code: "server_error" })
    } finally {
      if (this.opening.get(key) === token) this.opening.delete(key)
    }
  }
}
