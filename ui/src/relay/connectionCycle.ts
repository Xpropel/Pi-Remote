import { watchRelaySocket } from "./heartbeat.ts"

const FIRST_RETRY_MS = 1000
const MAX_RETRY_MS = 20_000

type Link = {
  socket: WebSocket
  watch: ReturnType<typeof watchRelaySocket>
  release: () => void
}
type Retry = { timer: number; attempt: number; at: number }

/** A login owns at most one socket watch or one pending retry. Keep the
 * attempt count through OPEN and through foreground changes. Only an
 * authenticated connection or a new login starts a new retry sequence. */
export class ConnectionCycle {
  private link?: Link
  private pending?: Retry
  private failures = 0
  private wait = FIRST_RETRY_MS

  bind(socket: WebSocket, authenticated: () => boolean, release: () => void, disconnected: (offline: boolean) => void) {
    this.retire()
    const watch = watchRelaySocket(socket, authenticated, offline => {
      if (this.link?.watch !== watch) return
      this.link = undefined
      release()
      disconnected(offline)
    })
    this.link = { socket, watch, release }
  }

  confirm(socket: WebSocket) {
    if (this.link?.socket !== socket || socket.readyState !== WebSocket.OPEN) return false
    this.link.watch.confirm()
    this.resetDelay()
    return true
  }

  schedule(connect: () => void) {
    if (this.link || this.pending) return
    const wait = this.wait
    this.wait = Math.min(MAX_RETRY_MS, wait * 2)
    const retry: Retry = {
      at: Date.now() + wait,
      attempt: ++this.failures,
      timer: window.setTimeout(() => {
        // A cancelled callback can already be queued. Timer IDs can be
        // reused, so check the identity of the scheduled attempt.
        if (this.pending !== retry) return
        this.pending = undefined
        connect()
      }, wait),
    }
    this.pending = retry
    return { at: retry.at, attempt: retry.attempt }
  }

  mayReconnect(force: boolean, manual: boolean) {
    if (this.pending && !manual && !force) return false
    const state = this.link?.socket.readyState
    return state !== WebSocket.CONNECTING && (state !== WebSocket.OPEN || force)
  }

  private cancelRetry() {
    const pending = this.pending
    this.pending = undefined
    if (pending) window.clearTimeout(pending.timer)
  }

  suspend() {
    this.cancelRetry()
    this.link?.watch.suspend()
  }

  // Superseding a socket does not represent another network failure.
  retire() {
    this.cancelRetry()
    const link = this.link
    if (!link) return
    this.link = undefined
    link.watch.dispose()
    link.release()
    if (link.socket.readyState <= WebSocket.OPEN) {
      try { link.socket.close() } catch { /* already detached */ }
    }
  }

  private resetDelay() {
    this.wait = FIRST_RETRY_MS
    this.failures = 0
  }

  stop() {
    this.retire()
    this.resetDelay()
  }
}
