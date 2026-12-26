import { limits } from "./generated/models.ts"
import { utf8Length } from "./generated/schema.ts"

export type Stream = { projectId: string; threadId: string; id: string; text: string; bytes: number }
type Fragment = { taskId: string; offset: number; text: string }

// A subscription acknowledgement can explicitly replace a stale prefix.
// Ordinary progress is append-only. A byte mismatch requires a new subscription.
export function appendProgress(
  previous: Stream | undefined, projectId: string, threadId: string, fragment: Fragment, snapshot: boolean,
): Stream {
  const { taskId, offset, text } = fragment
  const same = previous?.id === taskId && previous.projectId === projectId && previous.threadId === threadId
  const prior = same && !(snapshot && offset === 0) ? previous : undefined
  const bytes = offset + utf8Length(text)
  if (offset !== (prior?.bytes ?? 0) || bytes > limits.responseBytes) throw new Error("Invalid team stream position")
  return { projectId, threadId, id: taskId, text: (prior?.text ?? "") + text, bytes }
}

// One live task per selected conversation. Update the cursor synchronously
// before notifying readers so reconnect always resumes after the last byte.
// Only the mounted live reply needs to render when a fragment arrives.
export class TeamPreview {
  private value?: Stream
  private readers = new Set<() => void>()
  get = () => this.value
  subscribe = (read: () => void) => {
    this.readers.add(read)
    return () => this.readers.delete(read)
  }
  clear() {
    if (!this.value) return
    this.value = undefined
    this.readers.forEach(read => read())
  }
  append(projectId: string, threadId: string, fragment: Fragment, snapshot: boolean) {
    this.value = appendProgress(this.value, projectId, threadId, fragment, snapshot)
    this.readers.forEach(read => read())
  }
}
