/** Multiple consumers may wait on one read. A consumer can leave without
 * cancelling the others. The underlying resource is released exactly once. */
export class RequestReaders<T> {
  private listeners = new Set<{ resolve: (value: T) => void; reject: (error: unknown) => void; detach: () => void }>()
  private readonly release: (abandoned: boolean) => void
  private closed = false

  constructor(release: (abandoned: boolean) => void) {
    this.release = release
  }

  join(signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.listeners.delete(listener)
        if (!this.listeners.size) this.finish(true)
        reject(new DOMException("Aborted", "AbortError"))
      }
      const listener = { resolve, reject, detach: () => signal?.removeEventListener("abort", cancel) }
      if (signal?.aborted || this.closed) return cancel()
      this.listeners.add(listener)
      signal?.addEventListener("abort", cancel, { once: true })
    })
  }

  private finish(abandoned = false) {
    if (this.closed) return
    this.closed = true
    for (const listener of this.listeners) listener.detach()
    this.release(abandoned)
  }

  resolve(value: T) {
    this.finish()
    for (const listener of this.listeners) listener.resolve(value)
    this.listeners.clear()
  }

  reject(error: unknown) {
    this.finish()
    for (const listener of this.listeners) listener.reject(error)
    this.listeners.clear()
  }
}
