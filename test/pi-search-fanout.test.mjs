// A search uses at most one paged query per computer, regardless of how
// many rooms and projects are open. All data here is synthetic.
import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as flush } from "node:timers/promises"
import { readContentPage, appendContentPage } from "../ui/src/relay/data/contentSearch.ts"
import { isQueryFrame, isResultFrame } from "../ui/src/relay/data/contract.generated.ts"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { SessionLibrary } from "../ui/src/relay/data/sessionLibrary.ts"
import { sealCtText, decryptCtText } from "../ui/src/relay/contentDecrypt.ts"

const revision = "x".repeat(16)
const hit = {
  id: "target", session: "/sample/target.jsonl", cwd: "/sample", title: "Example",
  mtime: 1, clearedAt: 0, fileRevision: "example", matchCount: 2,
  snippets: [{ text: "An amethyst sample", entryId: "entry" }],
}
const page = (extra = {}) => ({
  deviceId: "desk", revision, nextCursor: null, scannedFiles: 1, totalFiles: 1,
  truncated: false, partialFiles: 0, skippedFiles: 0, results: [hit], ...extra,
})
const accessRevision = "a".repeat(32)
const request = (extra = {}) => ({ accessRevision, deviceId: "desk", query: " amethyst ", signal: new AbortController().signal, ...extra })
const access = (extra = {}) => ({ keyAuth: false, requiresSealedContent: false, key: null, current: () => true, ...extra })
const makeKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
const assertInvalid = task => assert.rejects(task, { code: "invalid_response" })

test("one read covers all registered projects and an empty page retains the continuation cursor", async () => {
  const calls = []
  const first = await readContentPage(async (op, params) => {
    calls.push({ op, params })
    return page({ nextCursor: revision + ".200", scannedFiles: 191, partialFiles: 7, skippedFiles: 2,
      truncated: true, totalFiles: 201, results: [] })
  }, request(), access())
  assert.deepEqual(calls, [{ op: "sessions.searchContent", params: { accessRevision, deviceId: "desk", query: "amethyst", limit: 20 } }])
  const last = await readContentPage(async (_, params) => {
    assert.equal(params.cursor, first.nextCursor)
    return page({ totalFiles: 201 })
  }, request({ cursor: first.nextCursor }), access())
  const all = appendContentPage(first, last)
  assert.equal(all.truncated, true, "skipped or partial files are still visible after the last page")
  assert.equal(all.nextCursor, null)
  assert.deepEqual([all.scannedFiles, all.partialFiles, all.skippedFiles], [192, 7, 2])
  assert.deepEqual(all.results, [hit])
  assert.deepEqual(first.results, [])
  assert.equal((await readContentPage(async () => page({ scannedFiles: 0, totalFiles: 0, results: [] }), request(), access())).results.length, 0)
})

test("sealed search protects the term and replies are bound to the exact request, scope and schema", async () => {
  const key = await makeKey()
  const seen = new Set()
  let old
  const run = async (edit = body => body, replay = false) => readContentPage(async (op, params) => {
    assert.ok(isQueryFrame({ type: "query", id: "example", op, params }))
    assert.equal(JSON.stringify(params).includes("amethyst"), false)
    const data = JSON.parse(await decryptCtText(key, params.query.ct))
    assert.equal(data.type, "search.query")
    assert.equal(data.deviceId, "desk")
    assert.equal(data.text, "amethyst")
    assert.match(data.binding, /^[a-f0-9]{32}$/)
    assert.equal(seen.has(data.binding), false)
    seen.add(data.binding)
    const body = edit({ type: "search.results", deviceId: data.deviceId, binding: data.binding, results: [hit] })
    const ct = replay ? old : await sealCtText(key, JSON.stringify(body))
    old ??= ct
    return page({ results: { enc: 1, ct } })
  }, request(), access({ keyAuth: true, key }))
  assert.deepEqual((await run()).results, [hit])
  await assertInvalid(run(undefined, true))
  for (const patch of [
    { type: "search.query" }, { deviceId: "elsewhere" }, { binding: "another" }, { extra: "unexpected" },
    { results: [{ ...hit, session: "" }] }, { results: [{ ...hit, fileRevision: undefined }] },
    { results: [{ ...hit, snippets: [{ text: "x".repeat(161) }] }] },
  ]) await assertInvalid(run(body => ({ ...body, ...patch })))
})

test("sealed, key-authenticated and unspecified policies never fall back to plaintext", async () => {
  let calls = 0
  const read = async () => { calls++; return page() }
  for (const policy of [{ keyAuth: true }, { requiresSealedContent: true }, { requiresSealedContent: undefined }]) {
    await assert.rejects(readContentPage(read, request(), access(policy)), { code: "crypto_required" })
  }
  assert.equal(calls, 0)
  const key = await makeKey()
  await assert.rejects(readContentPage(read, request(), access({ key, requiresSealedContent: true })), { code: "crypto_required" })
  assert.equal(calls, 1)
  await assert.rejects(readContentPage(async () => page({ results: { enc: 1, ct: "wrong" } }), request(), access()), { code: "crypto_required" })
})

test("cancelled and superseded searches cannot send or surface a late result", async () => {
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(readContentPage(assert.fail, request({ signal: aborted.signal }), access()), { name: "AbortError" })
  const key = await makeKey()
  let current = true
  const task = readContentPage(assert.fail, request(), access({ keyAuth: true, key, current: () => current }))
  current = false
  await assert.rejects(task, { name: "AbortError" })
  current = true
  await assert.rejects(readContentPage(async () => {
    current = false
    return page()
  }, request(), access({ current: () => current })), { name: "AbortError" })
})

test("appending a message page requires contiguous coverage even when both pages have no hits", async () => {
  const first = page({ totalFiles: 4, nextCursor: revision + ".1", truncated: true, results: [] })
  const middle = page({ totalFiles: 4, nextCursor: revision + ".2", truncated: true, results: [] })
  const last = page({ totalFiles: 4, scannedFiles: 2, results: [] })
  const saved = structuredClone(first)
  for (const [before, next] of [
    [first, first], [first, last], [first, { ...middle, nextCursor: revision + ".3" }],
    [{ ...first, nextCursor: revision + ".2" }, middle],
    [first, { ...middle, scannedFiles: 0, nextCursor: first.nextCursor }],
  ]) assert.throws(() => appendContentPage(before, next), { code: "invalid_response" })
  assert.deepEqual(first, saved)
  const covered = appendContentPage(appendContentPage(first, middle), last)
  assert.deepEqual(covered, { ...last, scannedFiles: 4, filtered: undefined })
  await assertInvalid(readContentPage(async () => page({ truncated: true }), request(), access()))
})

test("search excerpts cannot outnumber their matching messages", () => {
  const extra = { ...hit, matchCount: 1, snippets: [hit.snippets[0], { text: "amethyst again" }] }
  const frame = { id: "samples", type: "result", ok: true, op: "sessions.searchContent" }
  assert.equal(isResultFrame({ ...frame, data: page({ results: [extra] }) }), false)
  assert.equal(isResultFrame({ ...frame, data: page({ results: [{ ...extra, matchCount: 2 }] }) }), true)
})

test("a stale cursor, malformed counters, extra fields or a generation mismatch cannot invent complete results", async () => {
  const op = "sessions.searchContent"
  const frame = { id: "test", type: "result", ok: true, op }
  for (const data of [page({ results: [{ ...hit, clearedAt: -1 }] }), page({ unsafe: true }),
    page({ results: [{ ...hit, id: "../file" }] }), page({ results: [{ ...hit, snippets: [] }] })]) {
    assert.equal(isResultFrame({ ...frame, data }), false)
  }
  for (const invalid of [
    { deviceId: "other" }, { scannedFiles: 0 }, { scannedFiles: 2 }, { partialFiles: 1 }, { skippedFiles: 1 },
    { totalFiles: 2 }, { nextCursor: revision + ".1" },
    { totalFiles: 2, truncated: true, nextCursor: revision + ".2" },
    { totalFiles: 2, nextCursor: revision + ".1", truncated: false },
    { totalFiles: 2, scannedFiles: 2, results: [hit, hit] },
    { totalFiles: 1, scannedFiles: 0, skippedFiles: 1, truncated: true },
  ]) await assertInvalid(readContentPage(async () => page(invalid), request(), access()))
  const previous = page({ totalFiles: 2, nextCursor: revision + ".1", truncated: true })
  assert.throws(() => appendContentPage(previous, page({ totalFiles: 2 })), { code: "invalid_response" })
  assert.throws(() => appendContentPage(previous, page({ totalFiles: 2, results: [], revision: "new" })), { code: "invalid_response" })
  let calls = 0
  const failure = Object.assign(new Error("Please refresh"), { code: "stale_cursor" })
  await assert.rejects(readContentPage(async () => { calls++; throw failure }, request({ cursor: previous.nextCursor }), access()), failure)
  assert.equal(calls, 1, "never automatically restart a message scan")
})

test("protect ordinary reads while at most two body searches are active and cancel each abandoned host request", async () => {
  const frames = []
  const socket = { readyState: 1, send: wire => frames.push(JSON.parse(wire)) }
  const client = new QueryClient()
  client.connect(socket, { acceptsFrame: () => true })
  const controller = new AbortController()
  const jobs = ["one", "two", "three"].map(deviceId =>
    client.query("sessions.searchContent", { accessRevision, deviceId, query: "test" }, { signal: controller.signal }))
  const urgent = client.query("sessions.check", { accessRevision, deviceId: "desk", ids: ["open"] })
  assert.deepEqual(frames.map(frame => frame.op), ["sessions.searchContent", "sessions.searchContent", "sessions.check"])
  controller.abort()
  await Promise.all(jobs.map(job => assert.rejects(job, { name: "AbortError" })))
  const sent = frames.filter(frame => frame.type === "query" && frame.op === "sessions.searchContent")
  assert.equal(sent.length, 2, "an abandoned waiting reader never reaches the host")
  const withdrawn = frames.filter(frame => frame.type === "cancel")
  assert.deepEqual(withdrawn.map(item => item.id).sort(), sent.map(item => item.id).sort())
  client.disconnect()
  await assert.rejects(urgent, { code: "offline" })
})

test("the account library projects hidden, purged and restored rows onto content matches", async () => {
  const query = async op => op === "sessions.list" ? {
    deviceId: "desk", kind: "page", revision, sessions: [], total: 0, nextCursor: null, truncated: false,
  } : page()
  const library = new SessionLibrary(query)
  library.connect({ loginId: "a", accountId: "a", relayId: "local" }, new Map([[hit.id, Date.now() + 10000]]))
  library.roster([{ id: "desk", sessionAccess: "all", accessRevision, online: true }], "desk")
  await flush()
  const search = () => library.searchContent(request(), access())
  assert.deepEqual((await search()).results, [])
  library.setHidden(new Map())
  assert.deepEqual((await search()).results, [hit])
  const update = { deviceId: "desk", ids: [hit.id] }
  library.invalidate(update)
  assert.deepEqual((await search()).results, [])
  library.invalidate(update, true)
  assert.deepEqual((await search()).results, [hit])
  library.reset()
})
