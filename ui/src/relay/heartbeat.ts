import { CONNECT_TIMEOUT_MS, PING_INTERVAL_MS, PROBE_TIMEOUT_MS } from "./relayTypes.ts"

/** End a connection once, even when a stalled peer never returns a close
 * frame. A replaced socket must not schedule another attempt. */
export function watchRelaySocket(
  socket: WebSocket,
  authenticated: () => boolean,
  disconnected: (suspended: boolean) => void,
) {
  // A user can try a LAN connection while the OS reports no network.
  // A failed manual attempt must not start a background retry loop.
  const startedOffline = window.navigator?.onLine === false
  let active = true
  let handshake = true
  const timer = window.setTimeout(() => {
    if (active && handshake && !authenticated()) finish("timeout")
  }, CONNECT_TIMEOUT_MS)

  function confirm() {
    if (!handshake) return
    handshake = false
    window.clearTimeout(timer)
  }
  function dispose() {
    if (!active) return
    active = false
    confirm()
    // A closing transport may be retained by the browser long after a
    // replacement signs in. Detach application closures immediately.
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
  }
  function finish(reason: "closed" | "timeout" | "offline") {
    if (!active) return
    dispose()
    disconnected(reason === "offline" || (startedOffline && window.navigator?.onLine === false))
    if (reason !== "closed") {
      try { socket.close() } catch { /* already retired */ }
    }
  }
  socket.onclose = () => finish("closed")
  return { confirm, dispose, suspend: () => finish("offline") }
}

type Sample = { socket: WebSocket; received: number }

/**
 * Liveness depends on traffic on this exact socket. A wall-clock timestamp
 * cannot distinguish two frames in the same millisecond or survive a clock
 * correction. Sleeping tabs start with a fresh probe on foreground return.
 */
export function watchRelayHeartbeat(
  current: () => WebSocket | null,
  authenticated: () => boolean,
  received: () => number,
  reconnect: (force: boolean) => void,
  suspend: () => void,
) {
  let suspended = window.navigator?.onLine === false
  let pending: Sample | null = null
  let probe: (Sample & { timer: number }) | null = null
  const visible = () => document.visibilityState === "visible"
  const silent = (sample: Sample) =>
    sample.socket === current() && authenticated() && visible() && sample.received === received()
  const send = (socket: WebSocket): Sample | null => {
    const sample = { socket, received: received() }
    try {
      socket.send(JSON.stringify({ type: "ping" }))
      return sample
    } catch {
      if (current() === socket) reconnect(true)
      return null
    }
  }
  const cancelProbe = () => {
    if (probe) window.clearTimeout(probe.timer)
    probe = null
  }
  // A browser can leave the old socket OPEN while the network is gone.
  // Retire it immediately. Online work must wait for a new authenticated
  // connection, even if a late event arrives from the previous transport.
  const down = () => {
    if (suspended) return
    suspended = true
    pending = null
    cancelProbe()
    suspend()
  }
  const resume = () => {
    suspended = false
    reconnect(false)
  }
  // A frozen page can miss an online event. Check the browser again on
  // pageshow and foreground return before deciding to wait or reconnect.
  const checkNetwork = () => {
    if (window.navigator?.onLine === false) down()
    else if (suspended && visible() && window.navigator?.onLine === true) {
      resume()
      return false
    }
    return !suspended
  }
  const interval = window.setInterval(() => {
    if (!checkNetwork()) return
    const socket = current()
    const last = pending
    pending = null
    if (!socket || socket.readyState !== WebSocket.OPEN || !authenticated()) return
    if (last && silent(last)) {
      reconnect(true)
      return
    }
    const sample = send(socket)
    if (visible()) pending = sample
  }, PING_INTERVAL_MS)

  const wake = () => {
    if (!checkNetwork()) return
    pending = null
    const socket = current()
    if (visible() && probe && probe.socket === socket) return
    cancelProbe()
    if (!visible()) return
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reconnect(false)
      return
    }
    if (!authenticated()) return
    const sample = send(socket)
    if (!sample) return
    const timer = window.setTimeout(() => {
      if (probe?.timer !== timer) return
      probe = null
      if (silent(sample)) reconnect(true)
    }, PROBE_TIMEOUT_MS)
    probe = { ...sample, timer }
  }

  document.addEventListener("visibilitychange", wake)
  const up = () => {
    if (suspended) resume()
    else wake()
  }
  window.addEventListener("offline", down)
  window.addEventListener("online", up)
  window.addEventListener("pageshow", wake)
  return () => {
    window.clearInterval(interval)
    cancelProbe()
    document.removeEventListener("visibilitychange", wake)
    window.removeEventListener("offline", down)
    window.removeEventListener("online", up)
    window.removeEventListener("pageshow", wake)
  }
}
