// A history page carries up to 512 KiB of text. JSON can encode one byte
// of control text as six bytes. Other replies (including a single file)
// fit in the ordinary envelope with their metadata.
import type { Operation } from "./contract.mts"
import { limits } from "./models.mts"
import { objectValue } from "./schema.mts"

const envelopeBytes = 1024 * 1024
const pageBytes = 6 * limits.historyBytes + envelopeBytes

export function discardTeamBody(response: Response) {
  if (response.body && !response.body.locked) void response.body.cancel().catch(() => {})
}

// Consume the decoded stream, even for compressed or chunked responses.
// A proxy can omit Content-Length or report the compressed size.
export async function readTeamJson(response: Response, operation: Operation): Promise<unknown> {
  const limit = operation === "messages" ? pageBytes : envelopeBytes
  const length = response.headers.get("content-length")
  if (!response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "") ||
      (length !== null && Number(length) > limit)) {
    discardTeamBody(response)
    throw new TypeError("Invalid team response")
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let text = "", bytes = 0, complete = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        complete = true
        break
      }
      bytes += value.byteLength
      if (bytes > limit) throw new TypeError("Team response is too large")
      text += decoder.decode(value, { stream: true })
    }
    const payload: unknown = JSON.parse(text + decoder.decode())
    const requestId = response.headers.get("x-request-id")
    if (requestId !== null && (!objectValue(payload) || payload.requestId !== requestId)) {
      throw new TypeError("Mismatched team response")
    }
    return payload
  } finally {
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
