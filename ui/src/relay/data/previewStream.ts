import type { WithdrawHistory } from "./sessionAccess.ts"
import type { CommandChannel, SocketLike } from "../commands.ts"
import { isQueryFrame, isResultFrame, isUpdateFrame, type QueryMap, type SessionPreviewData } from "./contract.generated.ts"

type Link = { withdraw?: WithdrawHistory; socket: SocketLike; channel: Pick<CommandChannel, "acceptsFrame"> }
export type PreviewTarget = QueryMap["sessions.preview"]["params"]
type Listener = (data: SessionPreviewData) => void
type Watch = {
  link: Link
  target: PreviewTarget
  listener: Listener
  id: string
  started: boolean
  timer?: ReturnType<typeof setTimeout>
}
export type WatchPreview = (target: PreviewTarget, listener: Listener) => () => void

/** One live preview per connection. The first reply establishes the
 * stream. A loading update must eventually produce data or a retry. */
export class PreviewStream {
  private serial = 0
  private active?: Watch

  watch(link: Link | null, target: PreviewTarget, listener: Listener) {
    this.disconnect()
    const unavailable = (code: string) => listener({ ...target, state: "unavailable", code })
    if (!link || link.socket.readyState !== 1) {
      unavailable("device_offline")
      return () => {}
    }
    const id = "preview-" + ++this.serial
    const query = { type: "query", op: "sessions.preview", id, params: target }
    const wire = JSON.stringify(query)
    if (!isQueryFrame(query) || !link.channel.acceptsFrame(wire)) {
      unavailable(isQueryFrame(query) ? "payload_too_large" : "bad_args")
      return () => {}
    }
    const watch: Watch = { link, target, listener, id, started: false }
    this.active = watch
    this.arm(watch)
    try { link.socket.send(wire) }
    catch { this.fail(watch, "device_offline") }
    return () => { if (this.active === watch) this.cancel(watch) }
  }

  private arm(watch: Watch) {
    if (watch.timer !== undefined) return
    watch.timer = setTimeout(() => this.fail(watch, "timeout"), 15_000)
  }

  receive(socket: SocketLike, frame: Record<string, unknown>): boolean {
    if ((frame.type !== "result" && frame.type !== "update") ||
        typeof frame.id !== "string" || !frame.id.startsWith("preview-")) return false
    const watch = this.active
    if (!watch || watch.link.socket !== socket || watch.id !== frame.id) return true
    if ((!isUpdateFrame(frame) && !isResultFrame(frame)) || frame.op !== "sessions.preview" ||
        watch.started !== (frame.type === "update")) {
      this.fail(watch, "invalid_response")
      return true
    }
    watch.started = true
    if ((!frame.ok && frame.error.code === "access_changed") ||
        (frame.ok && frame.data.state === "unavailable" && frame.data.code === "access_changed" &&
          frame.data.deviceId === watch.target.deviceId && frame.data.sessionId === watch.target.sessionId)) {
      this.fail(watch, "access_changed")
      watch.link.withdraw?.(watch.target.deviceId, watch.target.accessRevision)
      return true
    }
    if (!frame.ok) {
      this.fail(watch, frame.error.code)
      return true
    }
    const { data } = frame
    if (data.deviceId !== watch.target.deviceId || data.sessionId !== watch.target.sessionId ||
        (data.state === "ready" && data.session.id !== watch.target.sessionId)) {
      this.fail(watch, "invalid_response")
      return true
    }
    if (data.state === "loading") this.arm(watch)
    else {
      clearTimeout(watch.timer)
      watch.timer = undefined
    }
    watch.listener(data)
    return true
  }

  private fail(watch: Watch, code: string) {
    if (this.active !== watch) return
    this.cancel(watch)
    watch.listener({ ...watch.target, state: "unavailable", code })
  }

  private cancel(watch: Watch) {
    this.disconnect()
    const { channel, socket } = watch.link
    const cancel = JSON.stringify({ type: "cancel", id: watch.id, op: "sessions.preview" })
    try { if (socket.readyState === 1 && channel.acceptsFrame(cancel)) socket.send(cancel) }
    catch { /* Socket teardown releases the watch. */ }
  }

  retire(deviceId: string) {
    if (this.active?.target.deviceId === deviceId) this.cancel(this.active)
  }

  disconnect() {
    clearTimeout(this.active?.timer)
    this.active = undefined
  }
}
