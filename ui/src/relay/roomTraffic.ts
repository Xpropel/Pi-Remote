/** Keep the foreground subscription ahead of optional metadata requests.
 * Selecting another session cancels any locally delayed work. Only a
 * refused subscription and a small list of read-only calls may retry. */
type Socket = Pick<WebSocket, "send" | "readyState">
type Frame = { type: string; room: string; since?: unknown }
type Ticket = { id: string; room: string; ws: Socket; frame: string; retries: number; current: () => boolean }
type Timer = ReturnType<typeof setTimeout>
const READS = new Set(["get_state", "get_settings", "get_git_branch", "get_commands"])
const DELAYS = [250, 600, 1200, 2400]

export function createRoomTraffic() {
  let serial = 0
  let refused = ""
  let pending: Ticket | null = null
  let retry: Timer | undefined
  let active: { room: string; ws: Socket; entered: number; current: () => boolean } | null = null
  const waiting = new Set<() => void>()
  const inFlight = new Map<string, Promise<unknown>>()

  function cancelTicket() {
    clearTimeout(retry)
    retry = undefined
    pending = null
  }
  function reset() {
    cancelTicket()
    active = null
    refused = ""
    for (const done of waiting) done()
    inFlight.clear()
  }
  function subscribe(ws: Socket, frame: Frame, current: () => boolean) {
    if (active?.room !== frame.room || active.ws !== ws) {
      reset()
      active = { room: frame.room, ws, entered: performance.now(), current }
    } else cancelTicket()
    refused = ""
    const id = "sub-" + ++serial
    const request = JSON.stringify({ ...frame, id })
    pending = { id, room: frame.room, ws, frame: request, current, retries: 0 }
    ws.send(request)
  }
  function confirmed(room: string, id?: unknown) {
    if (typeof id === "string" && id.startsWith("sub-") && pending?.id !== id) return false
    if (pending?.room === room) cancelTicket()
    return true
  }
  function handled(id: string, code: string) {
    if (!id.startsWith("sub-")) return false
    const ticket = pending
    if (!ticket || ticket.id !== id || !ticket.current()) return true
    if (code !== "rate_limited" || ticket.retries >= DELAYS.length) {
      refused = ticket.room
      cancelTicket()
      return false
    }
    if (retry === undefined) {
      retry = setTimeout(() => {
        retry = undefined
        if (pending !== ticket || !ticket.current() || ticket.ws.readyState !== 1) return
        ticket.ws.send(ticket.frame)
      }, DELAYS[ticket.retries++])
    }
    return true
  }
  function pause(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        waiting.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      waiting.add(done)
    })
  }

  function read(command: string, room: string, run: () => Promise<unknown>) {
    const target = active
    if (!READS.has(command) || !target || target.room !== room) return run()
    const share = command === "get_git_branch" || command === "get_commands"
    const previous = share && inFlight.get(command)
    if (previous) return previous
    const execute = async () => {
      const wait = target.entered + 210 - performance.now()
      if (wait > 0) await pause(wait)
      for (let i = 0; ; i++) {
        if (target !== active || !target.current() || target.ws.readyState !== 1) {
          throw Object.assign(new Error("Selection changed"), { code: "canceled" })
        }
        try { return await run() }
        catch (e) {
          if (i >= DELAYS.length || (e as { code?: unknown } | null)?.code !== "rate_limited" || active !== target) throw e
          await pause(DELAYS[i])
        }
      }
    }
    const result = execute().finally(() => {
      if (inFlight.get(command) === result) inFlight.delete(command)
    })
    if (share) inFlight.set(command, result)
    return result
  }
  return { subscribe, confirmed, handled, read, reset, refused: (room: string) => !!room && refused === room }
}
