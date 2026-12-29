type OutputRun = { text: string; error: boolean; line?: number }

// Keep native selection and wrapping across short lines. End each text
// node at a newline so appends only change the last node, even in large
// command output. The numbered pane already limits its input to 200 rows.
const RUN_CHARS = 4096

export function terminalOutputRuns(output: string, stderr = "", tailLines?: number, numbered = false): OutputRun[] {
  const runs: OutputRun[] = []
  if (numbered) {
    const add = (text: string, error: boolean) => {
      if (!text) return
      for (const row of text.replace(/\n$/, "").split("\n")) {
        runs.push({ text: row, error, line: runs.length + 1 })
      }
    }
    add(output, false)
    add(stderr, true)
    return tailLines ? runs.slice(-tailLines) : runs
  }

  let remaining = tailLines || Infinity

  function take(text: string) {
    if (!text || remaining <= 0) return
    const end = text.length - Number(text.endsWith("\n"))
    if (remaining === Infinity) return text.slice(0, end)
    // stderr is displayed after stdout and consumes the tail budget first.
    let start = end
    while (remaining > 0) {
      remaining--
      start = start > 0 ? text.lastIndexOf("\n", start - 1) : -1
      if (start < 0) return text.slice(0, end)
    }
    return text.slice(start + 1, end)
  }

  function append(text: string | undefined, error: boolean) {
    if (text === undefined) return
    let start = 0
    for (;;) {
      const end = text.indexOf("\n", start + RUN_CHARS)
      if (end < 0) break
      runs.push({ text: text.slice(start, end), error })
      start = end + 1
    }
    runs.push({ text: text.slice(start), error })
  }

  const errors = take(stderr)
  append(take(output), false)
  append(errors, true)
  return runs
}
