import { DATA_LIMITS } from "./data/contract.generated.ts"
import type { ShellInputPart, ShellTicket } from "./shellCrypto.ts"

// Bound both backlog and frame size. In the worst case JSON escapes a
// control character to six bytes before encryption and base64 encoding.
export const SHELL_INPUT_CHUNK = Math.min(16 * 1024, DATA_LIMITS.shellInputChars)
export const SHELL_INPUT_BACKLOG = 256 * 1024

type Write = (part: ShellInputPart, text: string) => Promise<unknown>
type Failure = "overflow" | "delivery"

function confirms(value: unknown, part: ShellInputPart) {
  if (typeof value !== "object" || !value) return false
  const receipt = value as Record<string, unknown>
  return receipt.ok === true && receipt.inputId === part.inputId &&
    receipt.shellId === part.shellId && receipt.seq === part.seq
}

/** One writer per terminal attachment. Send the first key immediately.
 * Keystrokes typed while it travels share the next acknowledgement.
 * Don't send a later Enter after a gap or an uncertain previous write. */
export class ShellInputQueue {
  private readonly ticket: ShellTicket
  private readonly write: Write
  private readonly fail: (reason: Failure) => void
  private pending = ""
  private active = false
  private stopped = false
  private seq = 0

  constructor(ticket: ShellTicket, write: Write, fail: (reason: Failure) => void) {
    this.ticket = { shellId: ticket.shellId, inputId: ticket.inputId }
    this.write = write
    this.fail = fail
  }

  push(text: string) {
    if (!text || this.stopped) return
    if (this.pending.length + text.length > SHELL_INPUT_BACKLOG) {
      this.interrupt("overflow")
      return
    }
    this.pending += text
    if (!this.active) void this.drain()
  }

  dispose() {
    this.pending = ""
    this.stopped = true
  }

  private interrupt(reason: Failure) {
    if (this.stopped) return
    this.dispose()
    this.fail(reason)
  }

  private async drain() {
    this.active = true
    try {
      while (this.pending && !this.stopped) {
        let end = Math.min(SHELL_INPUT_CHUNK, this.pending.length)
        if (end < this.pending.length && /[\uD800-\uDBFF]/.test(this.pending[end - 1])) end--
        const text = this.pending.slice(0, end)
        this.pending = this.pending.slice(end)
        const part = { ...this.ticket, seq: ++this.seq }
        if (!confirms(await this.write(part, text), part)) this.interrupt("delivery")
      }
    } catch {
      this.interrupt("delivery")
    } finally {
      this.active = false
    }
  }
}
