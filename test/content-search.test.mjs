// Real relay, SQLite catalog, host and concurrent viewer sockets.
// The host can lie about its cursor or return a body after permissions
// have changed. The relay must not expose that data to the reader.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { join } from "node:path"
import { once } from "node:events"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { publisher, observation, holdCatalogCommit } from "./helpers/catalog.cjs"

const op = "sessions.searchContent"
const deviceId = "pc"
const params = { deviceId, query: "needle" }
const cwd = "/work/project"
const range = n => Array.from({ length: n }, (_, i) => observation({ id: "doc-" + i, updatedAt: 1_000 - i, cwd }))
const offered = frame => frame.type === "content_search"
const seal = JSON.stringify({ k: "meta", enc: 1, seq: 0, rev: "r", ackFp: "1".repeat(16), rckWrap: "wrapped" }) + "\n"
const header = JSON.stringify({ k: "meta", rev: "r", seq: 0 }) + "\n"

function hit(row) {
  return {
    id: row.id, session: row.path, title: row.name, cwd: row.cwd, mtime: row.updatedAt, fileRevision: row.fileRevision,
    clearedAt: row.clearedAt || 0, matchCount: 1, snippets: [{ text: "needle" }],
  }
}

async function barrier(peer) {
  const done = once(peer.socket, "pong")
  peer.socket.ping()
  await done
}

async function fixture(t, rows = range(4)) {
  const app = await openDataRelay({ persistTranscripts: true, prewarm: false })
  t.after(app.close)
  const { connect, relay } = app
  assert.equal(relay.store.prewarm, false)
  // Only count foreground reads below. The startup walk has a separate
  // overlap test with both settings in store-directory.test.cjs.
  await relay.store.prewarmReady()
  const pc = await connect([], "local")
  const device = { id: deviceId, name: "Studio", sessionAccess: "all", platform: "linux", requiresSealedContent: false }
  pc.send({ type: "device_register", device })
  await pc.next(m => m.type === "room_list")
  const catalog = publisher(pc)
  await catalog.publish(rows, { full: true })
  const directory = relay.store._ownedDir({ accountId: "admin", deviceId, platform: "linux", cwd, project: cwd })
  fs.mkdirSync(directory, { recursive: true })
  const path = (index, suffix = "jsonl") => join(directory, rows[index].id + "." + suffix)
  const read = () => pc.next(offered)
  const reply = (job, fields = {}, source = pc) => source.send({
    type: "content_result", deviceId, requestId: job.requestId, ok: true,
    data: { scannedFiles: job.files.length, partialFiles: 0, skippedFiles: 0, results: [], ...fields },
  })
  const [a, b] = await Promise.all([connect(), connect()])
  return { ...app, pc, a, b, catalog, read, rows, directory, path, reply, device }
}

test("search checks cold sealed, segmented, rotated and incomplete histories once per directory", async t => {
  const rows = range(12)
  rows[0].firstMessageEnc = { enc: 1, ct: "sealed" }
  const { a, rows: entries, read, reply, directory, path, relay } = await fixture(t, rows)
  fs.writeFileSync(path(1), header + seal)
  // An old plaintext generation followed by a late metadata record
  // whose encryption field straddles a 128 KiB read.
  const pad = 128 * 1024 - Buffer.byteLength(header + '{"k":"msg","m":"') - 3 - seal.indexOf('"enc"') - 2
  fs.writeFileSync(path(2), header + '{"k":"msg","m":"' + "a".repeat(pad) + '"}\n' + seal)
  fs.writeFileSync(path(3, "0001.jsonl"), seal)
  fs.writeFileSync(path(3), header)
  fs.writeFileSync(path(4, "index.json"), JSON.stringify({ encMeta: JSON.parse(seal) }))
  fs.writeFileSync(path(5, "ckpt.json"), JSON.stringify({ encMeta: JSON.parse(seal) }))
  fs.writeFileSync(path(6), header)
  fs.writeFileSync(path(7), header + JSON.stringify({ k: "msg", seq: 1, m: { role: "user", content: "enc" } }) + "\n")
  fs.writeFileSync(join(directory, ".migrate!doc-8!rev!new.tmp"), header)
  const legacy = relay.store._groupedDir({ deviceId, cwd })
  fs.mkdirSync(legacy, { recursive: true })
  fs.writeFileSync(join(legacy, "doc-9.jsonl"), seal)
  fs.writeFileSync(join(relay.store.dir, "doc-10.jsonl"), seal)
  const original = fs.promises.readdir
  const dirs = []
  t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
    dirs.push(dir)
    return original(dir, ...args)
  })
  const page = a.call(op, params)
  const job = await read()
  assert.deepEqual(job.files.map(f => f.id), ["doc-6", "doc-7", "doc-11"])
  assert.equal(dirs.filter(d => d === directory).length, 1)
  assert.ok(job.files.every(f => Object.keys(f).sort().join(",") === "clearedAt,fileRevision,id"))
  reply(job, { results: [hit(entries[6])] })
  const data = await page
  assert.equal(data.scannedFiles, 3)
  assert.equal(data.skippedFiles, 9)
  assert.equal(data.totalFiles, 12)
  assert.equal(data.results[0].id, "doc-6")
  assert.equal(data.nextCursor, null)
  assert.equal(data.truncated, true)
  assert.equal(relay.store.rooms.size, 0, "a search cannot load idle histories into the hot transcript cache")
})

test("one content page resolves each distinct workspace once without reusing a previous layout", async t => {
  const rows = range(200).map((row, i) => ({ ...row, cwd: "/work/desk-" + (i % 4) }))
  const { a, read, reply, relay } = await fixture(t, rows)
  const direct = t.mock.method(relay.store, "_ownedDir")
  const legacy = t.mock.method(relay.store, "_groupedDir")
  for (const turn of [1, 2]) {
    const result = a.call(op, params)
    const job = await read()
    assert.deepEqual(job.files.map(row => row.id), rows.map(row => row.id))
    reply(job, { results: [hit(rows[0]), hit(rows[1]), hit(rows[199])] })
    assert.deepEqual((await result).results.map(row => row.id), ["doc-0", "doc-1", "doc-199"])
    assert.equal(direct.mock.callCount(), 4 * turn, "resolve each workspace once on this page")
    assert.equal(legacy.mock.callCount(), 5 * turn, "resolve the unclassified directory once too")
  }
})

test("a multi-project search retains one page of small directories without trusting earlier file access", async t => {
  const rows = range(200).map((row, i) => ({ ...row, cwd: "/work/many/" + i }))
  const { a, read, reply, relay } = await fixture(t, rows)
  const store = relay.store
  const layouts = rows.map(row => {
    const target = { accountId: "admin", deviceId, cwd: row.cwd, project: row.cwd, platform: "linux" }
    const active = store._ownedDir(target)
    const legacy = store._groupedDir(target)
    fs.mkdirSync(active, { recursive: true })
    fs.mkdirSync(legacy, { recursive: true })
    const file = join(active, row.id + ".jsonl")
    fs.writeFileSync(file, header)
    return { active, legacy, file }
  })
  const folders = new Set(layouts.flatMap(({ active, legacy }) => [active, legacy]))
  const scans = new Set()
  const readdir = fs.promises.readdir
  t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
    if (folders.has(dir)) scans.add(dir)
    return readdir(dir, ...args)
  })
  async function search(skip = 0) {
    scans.clear()
    const result = a.call(op, params)
    const req = await read()
    assert.deepEqual(req.files.map(row => row.id), rows.slice(skip).map(row => row.id))
    reply(req)
    assert.equal((await result).skippedFiles, skip)
    return scans.size
  }
  assert.equal(folders.size, 400)
  assert.equal(await search(), folders.size)
  assert.equal(await search(), 0, "the end of this page must not evict the beginning")
  // A warm listing proves neither file contents nor absence of a new
  // segment or incomplete migration. Exercise all three on the next read.
  fs.writeFileSync(layouts[0].file, header + seal)
  fs.writeFileSync(join(layouts[1].legacy, rows[1].id + ".0001.jsonl"), seal)
  fs.writeFileSync(join(layouts[2].active, ".migrate!" + rows[2].id + "!r!new.tmp"), header)
  const past = new Date(Date.now() - 60000)
  for (const dir of [layouts[1].legacy, layouts[2].active]) fs.utimesSync(dir, past, past)
  assert.equal(await search(3), 2)
  assert.equal(await search(3), 0)
  assert.equal(store.rooms.size, 0)
})

test("a masked page advances locally even when no file may be offered; partial replies resume at the first unread row", async t => {
  const rows = range(207)
  for (const i of [...Array.from({ length: 200 }, (_, i) => i), 201, 203]) rows[i].firstMessageEnc = { enc: 1, ct: "hidden" }
  const { a, pc, read, reply, catalog } = await fixture(t, rows)
  const first = await a.call(op, params)
  assert.equal(first.skippedFiles, 200)
  assert.ok(first.nextCursor.endsWith(".200"))
  assert.equal(pc.messages.some(offered), false)
  const second = a.call(op, { ...params, cursor: first.nextCursor })
  const target = await read()
  assert.deepEqual(target.files.map(f => f.id), ["doc-200", "doc-202", "doc-204", "doc-205", "doc-206"])
  reply(target, { scannedFiles: 1, partialFiles: 1, results: [hit(rows[200])] })
  const partial = await second
  assert.equal(partial.skippedFiles, 2)
  assert.ok(partial.nextCursor.endsWith(".204"))
  const third = a.call(op, { ...params, cursor: partial.nextCursor })
  const tail = await read()
  assert.deepEqual(tail.files.map(f => f.id), ["doc-204", "doc-205", "doc-206"])
  reply(tail)
  assert.equal((await third).truncated, false)
  await catalog.publish([{ ...rows[205], fileRevision: "updated" }])
  assert.equal((await a.request(op, { ...params, cursor: partial.nextCursor })).error.code, "stale_cursor")
})

test("a search reply keeps file order across sparse matches and cannot overstate snippets", async t => {
  const { read, reply, a, rows } = await fixture(t)
  const first = hit(rows[0])
  const last = hit(rows[3])
  for (const results of [[last, first], [{ ...first, snippets: [first.snippets[0], { text: "Other needle" }] }]]) {
    const pending = a.request(op, params)
    reply(await read(), { results })
    assert.equal((await pending).error?.code, "invalid_response")
  }
  const valid = a.call(op, params)
  reply(await read(), { results: [first, last] })
  assert.deepEqual((await valid).results, [first, last])
})

test("the relay verifies host identity, counts, record membership, native path and exact revision", async t => {
  const { read, reply, a, rows, connect } = await fixture(t)
  const second = await connect([], "local")
  const valid = hit(rows[0])
  for (const change of [
    { scannedFiles: 0 }, { scannedFiles: 5 }, { skippedFiles: 1 }, { results: [valid, valid] },
    { results: [{ ...valid, fileRevision: "other" }] }, { results: [{ ...valid, clearedAt: 3 }] },
    { results: [{ ...valid, session: "/other" }] }, { results: [{ ...valid, cwd: "/outside" }] },
    { results: [hit(rows[2])], scannedFiles: 2 }, { results: [{ ...valid, id: "unknown" }] },
    { results: [valid], scannedFiles: 0, skippedFiles: 2 }, { results: { enc: 1, ct: "opaque" } },
  ]) {
    const result = a.request(op, params)
    const job = await read()
    reply(job, { results: [valid] }, second)
    await barrier(second)
    reply(job, change)
    assert.equal((await result).error.code, "invalid_response")
  }
})

function stallDirectory(t, directory) {
  const original = fs.promises.readdir
  const observed = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let count = 0
  t.mock.method(fs.promises, "readdir", async (dir, ...args) => {
    if (dir === directory) {
      count++
      observed.resolve()
      await resume.promise
    }
    return original(dir, ...args)
  })
  t.after(resume.resolve)
  return { started: observed.promise, release: resume.resolve, count: () => count }
}

test("a shared search page preserves individual limits and releases its rows after dispatch", async t => {
  const { a, b, directory, read, reply, rows, relay } = await fixture(t, range(205))
  const scan = t.mock.method(relay.index.sessionCatalog("admin", deviceId), "scan")
  const gate = stallDirectory(t, directory)
  const first = a.call(op, { ...params, query: "amber", limit: 1 })
  await gate.started
  const second = b.call(op, { ...params, query: "blue", limit: 2 })
  await barrier(b)
  assert.equal(scan.mock.callCount(), 1)
  gate.release()
  const requests = [await read(), await read()]
  for (const job of requests) {
    assert.equal(job.files.length, 200)
    assert.equal(job.limit, job.query === "amber" ? 1 : 2)
    reply(job, { scannedFiles: job.limit, results: rows.slice(0, job.limit).map(hit) })
  }
  const one = await first
  const two = await second
  assert.equal(one.results.length, 1)
  assert.equal(two.results.length, 2)
  assert.equal(one.nextCursor, one.revision + ".1")
  assert.equal(two.nextCursor, two.revision + ".2")
  const again = a.call(op, params)
  reply(await read())
  await again
  assert.equal(scan.mock.callCount(), 2, "a later search reads the catalog again")
})

test("simultaneous pages from the same catalog must keep their own start and coverage", async t => {
  const { a, b, directory, read, reply, rows, relay } = await fixture(t, range(211))
  const first = a.call(op, params)
  reply(await read())
  const cursor = (await first).nextCursor
  // A fresh directory stamp forces this pair to overlap at the disk read.
  const past = new Date(Date.now() - 60000)
  fs.utimesSync(directory, past, past)
  const gate = stallDirectory(t, directory)
  const scan = t.mock.method(relay.index.sessionCatalog("admin", deviceId), "scan")
  const left = a.call(op, { ...params, cursor })
  await gate.started
  const right = b.call(op, params)
  await barrier(b)
  assert.equal(scan.mock.callCount(), 2)
  gate.release()
  const jobs = [await read(), await read()]
  assert.deepEqual(jobs.map(job => job.files.length).sort((a, b) => a - b), [11, 200])
  for (const job of jobs) {
    const index = job.files.length === 11 ? 200 : 0
    assert.equal(job.files[0].id, rows[index].id)
    reply(job, { results: [hit(rows[index])] })
  }
  const [tail, head] = await Promise.all([left, right])
  assert.deepEqual([head.results[0].id, tail.results[0].id], ["doc-0", "doc-200"])
  assert.equal(head.nextCursor, cursor)
  assert.equal(tail.nextCursor, null)
})

test("shared disk checks coalesce concurrent readers, not their terms; one cancellation preserves the other", async t => {
  const { pc, a, b, directory, path, read, reply, rows, relay } = await fixture(t)
  const catalog = relay.index.sessionCatalog("admin", deviceId)
  const scan = t.mock.method(catalog, "scan")
  fs.writeFileSync(path(0), header)
  const gate = stallDirectory(t, directory)
  const send = (caller, id, query) => caller.send({ id, type: "query", op, params: caller.scoped(op, { deviceId, query }) })
  send(a, "first", "apple")
  await gate.started
  send(b, "second", "orange")
  await barrier(b)
  assert.equal(scan.mock.callCount(), 1, "two readers of this exact page need one candidate scan")
  a.send({ type: "cancel", op, id: "first" })
  await barrier(a)
  const active = await a.call("sessions.list", { deviceId })
  assert.equal(active.total, 4, "another reader can use SQLite while a disk lookup is blocked")
  assert.equal(pc.messages.some(offered), false)
  gate.release()
  const job = await read()
  assert.equal(gate.count(), 1)
  assert.equal(job.query, "orange")
  reply(job, { results: [hit(rows[2])] })
  const result = await b.next(f => f.id === "second")
  assert.equal(result.data.results[0].id, "doc-2")
  assert.equal(pc.messages.some(offered), false)
  assert.equal(a.messages.some(f => f.id === "first"), false)
})

for (const change of ["cancel", "duplicate", "withdraw", "edit", "replace"]) {
  test("a pending search never reaches the wrong host after " + change, async t => {
    const { a, pc, directory, device, catalog, rows, connect } = await fixture(t)
    const gate = stallDirectory(t, directory)
    const id = "interrupted"
    const query = { type: "query", id, op, params: a.scoped(op, params) }
    a.send(query)
    await gate.started
    let current = pc
    if (change === "cancel") a.send({ type: "cancel", op, id })
    if (change === "duplicate") a.send(query)
    if (change === "withdraw") {
      current = await connect([], "local")
      current.send({ type: "device_register", device: { ...device, sessionAccess: "projects", projects: [] } })
      await current.next(m => m.type === "room_list" && m.devices.some(d => d.sessionAccess === "projects"))
    }
    if (change === "edit") await catalog.publish([{ ...rows[0], fileRevision: "changed" }])
    if (change === "replace") {
      current = await connect([], "local")
      current.send({ type: "device_register", device })
      await current.next(m => m.type === "room_list")
    }
    await barrier(a)
    gate.release()
    if (change !== "cancel") {
      const response = await a.next(msg => msg.id === id)
      const expected = { duplicate: "duplicate_request", withdraw: "access_changed", edit: "stale_cursor", replace: "device_offline" }
      assert.equal(response.error.code, expected[change])
    }
    await a.call("roster.get")
    await barrier(current)
    assert.equal(pc.messages.some(offered), false)
    assert.equal(current.messages.some(offered), false)
    assert.equal(a.messages.some(m => m.id === id), false)
  })
}

test("cancel after handoff targets precisely one reader and a late result is ignored", async t => {
  const { a, pc, read, reply, rows } = await fixture(t)
  const id = "in-flight"
  a.send({ type: "query", id, op, params: a.scoped(op, params) })
  const first = await read()
  const pending = a.call(op, { ...params, query: "another" }, "keep")
  const other = await read()
  assert.notEqual(first.requestId, other.requestId)
  a.send({ type: "cancel", id, op })
  const cancel = await pc.next(msg => msg.type === "content_cancel")
  assert.equal(cancel.requestId, first.requestId)
  reply(first, { results: [hit(rows[0])] })
  reply(other)
  const result = await pending
  assert.deepEqual(result.results, [])
  assert.equal(a.messages.some(f => f.id === id), false)
})

test("an in-flight content result cannot cross the gap between catalog COMMIT and revision publication", async t => {
  const { a, b, catalog, read, reply, rows, relay } = await fixture(t, range(300))
  const page = await b.call("sessions.list", { deviceId, limit: 1 })
  const pending = a.request(op, params)
  const job = await read()
  assert.equal(job.files[0].id, rows[0].id)

  const hold = holdCatalogCommit(t, relay)
  const locked = { ...rows[0], fileRevision: "private", firstMessageEnc: { enc: 1, ct: "sealed" } }
  const publication = catalog.publish([locked, ...rows.slice(1)], { full: true })
  let refresh, result
  try {
    await hold.ready(publication)
    assert.ok(relay.rooms.catalogImports.committing.has(deviceId))
    assert.equal(relay.index.getSession("admin", deviceId, locked.id).fileRevision, locked.fileRevision)
    refresh = b.call("sessions.list", { deviceId, limit: 1, ifRevision: page.revision })
    await barrier(b)
    reply(job, { results: [hit(rows[0])] })
    result = await pending
  } finally {
    hold.release()
    await publication
  }
  const current = await refresh
  assert.notEqual(current.revision, page.revision)
  assert.equal(current.sessions[0].fileRevision, locked.fileRevision)
  assert.doesNotMatch(JSON.stringify(result), /needle/)
  assert.equal(result.error?.code, "stale_cursor")
})

test("a cold file sealed during a search invalidates the pending reply and the previous cleartext proof", async t => {
  const { a, path, read, reply, rows } = await fixture(t)
  const file = path(0)
  fs.writeFileSync(file, header + " ".repeat(seal.length))
  const before = fs.statSync(file)
  const pending = a.request(op, params)
  const job = await read()
  assert.equal(job.files[0].id, "doc-0")
  const replacement = file + ".replacement"
  fs.writeFileSync(replacement, header + seal)
  fs.utimesSync(replacement, before.atime, before.mtime)
  fs.renameSync(replacement, file)
  assert.equal(fs.statSync(file).size, before.size)
  reply(job, { results: [hit(rows[0])] })
  const denied = await pending
  assert.equal(denied.error.code, "crypto_required")
  assert.doesNotMatch(JSON.stringify(denied), /needle/)
  const next = a.call(op, params)
  const fresh = await read()
  assert.equal(fresh.files.some(f => f.id === "doc-0"), false)
  reply(fresh)
  assert.equal((await next).skippedFiles, 1)
})

test("read failures, non-regular transcript paths and pending migrations cannot authorize plaintext", async t => {
  const { a, path, read, reply } = await fixture(t)
  fs.writeFileSync(path(0), header)
  fs.mkdirSync(path(1))
  fs.writeFileSync(path(2), header)
  const open = fs.promises.open
  t.mock.method(fs.promises, "open", (file, ...args) => {
    if (file === path(0)) throw Object.assign(new Error("synthetic read failure"), { code: "EIO" })
    return open(file, ...args)
  })
  const page = a.call(op, params)
  const job = await read()
  assert.deepEqual(job.files.map(f => f.id), ["doc-2", "doc-3"])
  reply(job)
  const data = await page
  assert.equal(data.skippedFiles, 2)
  assert.equal(data.truncated, true)
})

const previewOp = "sessions.preview"
const exportOp = "sessions.export"
const selected = row => ({ deviceId, sessionId: row.id })
const forExport = row => ({ ...selected(row), fileRevision: row.fileRevision, clearedAt: row.clearedAt ?? 0 })
const reading = frame => frame.type === "session_preview" || frame.type === "session_file"
const previewBody = (read, text) => ({
  type: "session_archive", deviceId, previewId: read.previewId, fileRevision: read.fileRevision,
  session: { id: read.sessionId, messages: [{ id: "user", role: "user", text }] },
})
const exportBody = (row, read, text) => ({
  type: "session_file_result", deviceId, requestId: read.requestId, ok: true,
  data: { ...selected(row), fileRevision: row.fileRevision, text, format: "text",
    bytes: Buffer.byteLength(text), chars: text.length },
})

async function watchPreview(peer, row, id) {
  const first = await peer.call(previewOp, selected(row), id)
  if (first.state !== "loading") return first
  return (await peer.next(m => m.type === "update" && m.id === id && m.data?.state !== "loading")).data
}

test("a cold history sealed during preview and export cannot expose either response", async t => {
  const { a, b, pc, path, rows, relay } = await fixture(t)
  const item = rows[0]
  fs.writeFileSync(path(0), header + " ".repeat(seal.length))
  const preview = watchPreview(a, item, "watch")
  const exporting = b.request(exportOp, forExport(item))
  const first = await pc.next(m => m.type === "session_preview")
  const second = await pc.next(m => m.type === "session_file")
  const marker = "closed after the computer started reading"
  fs.writeFileSync(path(0), header + seal)
  pc.send(previewBody(first, marker))
  pc.send(exportBody(item, second, marker))
  const results = await Promise.all([preview, exporting])
  assert.deepEqual([results[0].code, results[1].error?.code], ["crypto_required", "crypto_required"])
  assert.equal(JSON.stringify(results).includes(marker), false)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
})

test("a previously cached preview is private when encryption appears in a separate checkpoint", async t => {
  const { a, b, pc, path, rows, relay } = await fixture(t)
  const item = rows[1]
  const marker = "only for the first read"
  const readingBody = watchPreview(a, item, "watch")
  pc.send(previewBody(await pc.next(m => m.type === "session_preview"), marker))
  assert.ok(JSON.stringify(await readingBody).includes(marker))
  assert.ok(relay.rooms.archiveCache.bytes > 0)
  fs.writeFileSync(path(1, "ckpt.json"), JSON.stringify({ metaExtra: JSON.parse(seal) }))
  const blocked = await watchPreview(b, item, "lock")
  assert.equal(blocked.code, "crypto_required")
  assert.equal(JSON.stringify(blocked).includes(marker), false)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  await barrier(pc)
  assert.ok(!pc.messages.some(reading))
})

test("a pending migration never authorizes a plaintext computer request", async t => {
  const { a, b, pc, directory, rows } = await fixture(t)
  const item = rows[2]
  fs.writeFileSync(join(directory, ".migrate!" + item.id + "!rev!old.tmp"), header)
  const send = a.request(exportOp, forExport(item))
  const readingPreview = watchPreview(b, item, "underway")
  const [exported, viewed] = await Promise.all([send, readingPreview])
  assert.deepEqual([exported.error?.code, viewed.code], ["crypto_required", "crypto_required"])
  await barrier(pc)
  assert.ok(!pc.messages.some(reading))
})

for (const remaining of ["preview", "export", "neither"]) {
  test("overlapping preview and export share one disk scan and keep only " + remaining, async t => {
    const { a, b, rows, pc, path, directory, relay } = await fixture(t)
    fs.writeFileSync(path(0), header)
    const row = rows[0]
    const gate = stallDirectory(t, directory)
    const read = await a.call(previewOp, selected(row), "pick")
    assert.equal(read.state, "loading")
    await gate.started
    b.send({ type: "query", op: exportOp, id: "save", params: b.scoped(exportOp, forExport(row)) })
    await barrier(b)
    if (remaining !== "preview") a.send({ type: "cancel", op: previewOp, id: "pick" })
    if (remaining !== "export") b.send({ type: "cancel", op: exportOp, id: "save" })
    await Promise.all([barrier(a), barrier(b)])
    assert.equal((await a.call("sessions.list", { deviceId })).total, rows.length)
    assert.ok(!pc.messages.some(reading))
    gate.release()
    if (remaining === "preview") {
      const handoff = await pc.next(reading)
      assert.equal(handoff.type, "session_preview")
      assert.equal(handoff.requireSealed, false)
      pc.send(previewBody(handoff, "for a only"))
      const ready = await a.next(m => m.id === "pick" && m.type === "update")
      assert.equal(ready.data.session.messages[0].text, "for a only")
    } else if (remaining === "export") {
      const handoff = await pc.next(reading)
      assert.equal(handoff.type, "session_file")
      pc.send(exportBody(row, handoff, "for b only"))
      assert.equal((await b.next(m => m.id === "save")).data.text, "for b only")
    } else {
      // A new read is independent, even if the old fs operation is
      // still resolving. No fake cancellation goes out to the computer.
      const scan = a.call(op, params)
      const task = await pc.next(m => offered(m) || reading(m))
      assert.ok(offered(task))
      pc.send({ type: "content_result", deviceId, requestId: task.requestId, ok: true, data: {
        results: [], partialFiles: 0, skippedFiles: 0, scannedFiles: task.files.length,
      } })
      await scan
    }
    assert.equal(gate.count(), remaining === "neither" ? 2 : 1)
    assert.equal(relay.devices.get(deviceId).conn._previewRequests.size, 0)
    await Promise.all([barrier(a), barrier(b), barrier(pc)])
    assert.equal(pc.messages.some(m => reading(m) || /^(session_preview|session_file)_cancel$/.test(m.type)), false)
    assert.ok(!a.messages.some(m => m.id === "pick"))
    assert.ok(!b.messages.some(m => m.id === "save"))
  })
}

test("a changed path cannot claim a preview or export on an unchanged revision string", async t => {
  const { a, b, rows, pc, path, catalog } = await fixture(t)
  fs.writeFileSync(path(0), header)
  const row = rows[0]
  const initial = await a.call(previewOp, selected(row), "pick")
  assert.equal(initial.state, "loading")
  const first = await pc.next(f => f.type === "session_preview")
  const exportRead = b.request(exportOp, forExport(row))
  const file = await pc.next(f => f.type === "session_file")
  const changed = { ...row, cwd: "/different", path: "/sessions/renamed.jsonl" }
  await catalog.publish([changed])
  const canceled = await pc.next(m => m.type === "session_preview_cancel")
  assert.equal(canceled.previewId, first.previewId)
  const second = await pc.next(f => f.type === "session_preview")
  assert.notEqual(first.previewId, second.previewId)
  pc.send(exportBody(row, file, "obsolete"))
  assert.equal((await exportRead).error.code, "revision_conflict")
  pc.send(previewBody(first, "obsolete"))
  pc.send(previewBody(second, "current"))
  const latest = await a.next(m => m.id === "pick" && m.data?.state === "ready")
  assert.equal(latest.data.session.messages[0].text, "current")
  assert.equal(JSON.stringify(a.messages).includes("obsolete"), false)
})

test("the relay rejects a multiline query containing NUL before it reaches the computer", async t => {
  const { a, pc, read, reply } = await fixture(t)
  const bad = await a.request(op, { ...params, query: "first\nsecond\0line" })
  assert.equal(bad.error.code, "bad_args")
  await barrier(pc)
  assert.equal(pc.messages.some(offered), false)
  const query = "first\nsecond line"
  const good = a.call(op, { ...params, query })
  const job = await read()
  assert.equal(job.query, query)
  reply(job)
  assert.deepEqual((await good).results, [])
})
