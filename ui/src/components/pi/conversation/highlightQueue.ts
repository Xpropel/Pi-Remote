import { canHighlightSource, type HighlightLine } from "../../../pi/model/highlight.ts"

type Job = {
  id: number
  code: string
  lang: string
  settle: (lines: HighlightLine[] | null) => void
}

// Give interactive work a single thread and a bounded queue. If the
// environment cannot start a module worker, keep selectable plain text.
const LIMIT = 8
const BUDGET_MS = 6_000
const pending: Job[] = []
let worker: Worker | null = null
let active: Job | null = null
let next = 1
let timer: ReturnType<typeof setTimeout> | undefined
let unavailable = false

export function stopHighlighting(): void {
  clearTimeout(timer)
  worker?.terminate()
  worker = null
  active?.settle(null)
  active = null
  for (const job of pending.splice(0)) job.settle(null)
}

function failed() {
  unavailable = true
  stopHighlighting()
}

function begin() {
  if (active || !pending.length) return
  try {
    if (!worker) {
      const current = new Worker(new URL("./highlightWorker.ts", import.meta.url), { type: "module" })
      worker = current
      current.onerror = event => {
        event.preventDefault()
        if (worker === current) failed()
      }
      current.onmessageerror = () => { if (worker === current) failed() }
      current.onmessage = ({ data }: MessageEvent<{ id: number; lines: HighlightLine[] | null; unsupported?: true }>) => {
        if (worker !== current || !active || data?.id !== active.id) return
        if (data.unsupported) { failed(); return }
        clearTimeout(timer)
        active.settle(data.lines)
        active = null
        begin()
      }
    }
    active = pending.shift()!
    const { id, code, lang } = active
    timer = setTimeout(() => { if (active?.id === id) failed() }, BUDGET_MS)
    worker.postMessage({ id, code, lang })
  } catch {
    failed()
  }
}

export function workerHighlight(code: string, lang: string): Promise<HighlightLine[] | null> {
  if (unavailable || typeof Worker === "undefined" || !canHighlightSource(code, lang) ||
      pending.length + Number(!!active) >= LIMIT || (typeof document !== "undefined" && document.hidden)) {
    return Promise.resolve(null)
  }
  return new Promise(settle => {
    pending.push({ id: next++, code, lang, settle })
    begin()
  })
}
