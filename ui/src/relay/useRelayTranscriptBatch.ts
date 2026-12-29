import { useEffect, useReducer, useState } from "react"
import { emptyTranscript, reduceTranscript } from "./transcript.ts"
import { createTranscriptBatch } from "./transcriptBatch.ts"

export function useRelayTranscriptBatch() {
  const [transcript, apply] = useReducer(reduceTranscript, undefined, emptyTranscript)
  const [batch] = useState(() => createTranscriptBatch(apply))
  useEffect(() => batch.clear, [batch])
  return { transcript, dispatch: batch.dispatch }
}
