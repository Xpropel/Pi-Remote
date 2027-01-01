import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as next } from "node:timers/promises"
import { ShellInputQueue, SHELL_INPUT_BACKLOG, SHELL_INPUT_CHUNK } from "../ui/src/relay/shellInputQueue.ts"

const ticket = { shellId: "sh_0123456789ab", inputId: "a".repeat(32) }
function writer() {
  const chunks = []
  const failures = []
  const queue = new ShellInputQueue(ticket, (part, data) => {
    const { resolve, reject, promise } = Promise.withResolvers()
    chunks.push({ part, data, ok: () => resolve({ ...part, ok: true }), reject, resolve })
    return promise
  }, code => failures.push(code))
  return { queue, chunks, failures }
}

test("terminal sends the first character immediately and batches pending input without changing shortcuts or line endings", async () => {
  const { queue, chunks, failures } = writer()
  const data = "first command\r\n测量 📂\x1b[A\t\b\x03"
  for (const char of data) queue.push(char)
  assert.deepEqual(chunks.map(item => item.data), ["f"])
  chunks[0].ok()
  await next()
  assert.equal(chunks.length, 2)
  assert.equal(chunks.map(c => c.data).join(""), data)
  assert.deepEqual(chunks.map(c => c.part), [{ ...ticket, seq: 1 }, { ...ticket, seq: 2 }])
  chunks[1].ok()
  await next()
  assert.deepEqual(failures, [])
})

test("split a long paste on a code point boundary with no skipped or duplicated UTF-8", async () => {
  const { queue, chunks, failures } = writer()
  const text = "x".repeat(SHELL_INPUT_CHUNK - 1) + "📂" + "日志".repeat(38674) + "\r\n"
  queue.push(text)
  for (let i = 0; i < chunks.length; i++) {
    assert.equal(chunks[i].part.seq, i + 1)
    assert.ok(chunks[i].data.length <= SHELL_INPUT_CHUNK)
    assert.equal(Buffer.from(chunks[i].data).toString(), chunks[i].data)
    chunks[i].ok()
    await next()
  }
  assert.equal(chunks.map(item => item.data).join(""), text)
  assert.deepEqual(failures, [])
})

test("never forward a pending newline when the prior terminal acknowledgement is missing, wrong or rejected", async () => {
  for (const response of [
    undefined, {}, { ...ticket, seq: 1, ok: false }, { ...ticket, seq: 2, ok: true },
    { ...ticket, seq: 1, ok: true, inputId: "d".repeat(32) },
    { ...ticket, seq: 1, ok: true, shellId: "sh_other" }, new Error("connection lost"),
  ]) {
    const { queue, chunks, failures } = writer()
    queue.push("previous")
    queue.push("\r")
    if (response instanceof Error) chunks[0].reject(response)
    else chunks[0].resolve(response)
    await next()
    queue.push("unrelated\r")
    assert.equal(chunks.length, 1)
    assert.deepEqual(failures, ["delivery"])
  }
})

test("a closed attachment cannot flush into a new terminal, even with the same public session ID", async () => {
  const a = writer(), b = writer()
  a.queue.push("before")
  a.queue.push(" must stay here")
  a.queue.dispose()
  b.queue.push("after")
  a.chunks[0].ok()
  b.chunks[0].ok()
  await next()
  assert.equal(a.chunks.length, 1)
  assert.equal(b.chunks.length, 1)
  assert.equal(b.chunks[0].data, "after")
  assert.deepEqual(a.failures, [])
})

test("oversized input cannot send a prefix or schedule later bytes behind it", async () => {
  const { queue, chunks, failures } = writer()
  queue.push("x".repeat(SHELL_INPUT_BACKLOG + 1))
  queue.push("\r")
  await next()
  assert.equal(chunks.length, 0)
  assert.deepEqual(failures, ["overflow"])
})
