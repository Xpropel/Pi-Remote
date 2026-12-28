// Persistent account data is deliberately exercised through real SQLite
// files, including recovery in a new process. Fixtures are disposable.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { AccountIndex } from "../relay/index.js"
import { MAX_OPEN } from "../relay/catalogStore.js"
import { openDatabase } from "../relay/catalogDatabase.js"
import { observation } from "./helpers/catalog.cjs"

const account = "admin", device = "pc"
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "pi-catalog-transaction-"))
  const index = new AccountIndex(root)
  const file = index._sessionsFile(account, device)
  t.after(() => {
    index.release()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, index, file, source: file.replace(/\.sqlite$/, ".jsonl") }
}
function indexed(i, n) {
  const name = ["İZMİR-Σ", "[todo] 5%", "東京_项目", "version 2.1", "a+✈︎", "e\u0301xposé", "🙂\u200d↔️"]
  return observation({
    id: "x-" + i, fileRevision: "f" + i + "-" + n, updatedAt: (i * 47 + n * 5) % 117 + 5,
    cwd: "/work/project-" + i % 3, path: "/sessions/" + i + ".jsonl",
    name: name[(i + n) % name.length] + " " + n,
    firstMessage: i % 13 ? "needle #" + i + " / " + n : null,
    ...(!(i % 13) && { firstMessageEnc: { enc: 1, ct: "not-searchable-" + n } }),
  })
}

function projection(row) {
  return [row.id, row.updatedAt, row.name, row.fileRevision, row.clearedAt ?? 0]
}
function reference(rows, omit) {
  return [...rows.values()].filter(r => !r.deleted && !omit?.includes(r.id))
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
}

test("deep pages skip records on the compact ordering index before loading their bodies", t => {
  const { index } = fixture(t)
  const rows = Array.from({ length: 1100 }, (_, i) => indexed(i, 0))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  const ordered = reference(rows)
  const reads = t.mock.method(store, "sql")
  for (const omit of [[], [ordered[2].id, ordered[1002].id]]) {
    const hidden = omit.length ? JSON.stringify(omit) : null
    const page = store.page(1000, 8, hidden)
    assert.deepEqual(page.map(projection), reference(rows, omit).slice(1000, 1008).map(projection))
    const [query] = reads.mock.calls.at(-1).arguments
    const plan = store.db.prepare("EXPLAIN QUERY PLAN " + query).all(...(hidden ? [hidden] : []), 8, 1000)
    assert.ok(plan.some(row => row.detail.includes("COVERING INDEX recent")), JSON.stringify(plan))
  }
})

test("long identity scans stop at a small first batch, bound later batches and respect cleanup filters", t => {
  const { index } = fixture(t)
  const rows = Array.from({ length: 2700 }, (_, i) => indexed(i, 0))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  const ordered = reference(rows)
  const statement = Object.getPrototypeOf(store.sql("SELECT 1"))
  const reads = t.mock.method(statement, "all")
  const first = []
  for (const { id } of store.tags(37, 2500)) {
    first.push(id)
    if (first.length === 101) break
  }
  assert.deepEqual(first, ordered.slice(37, 138).map(row => row.id))
  if (statement.setReturnArrays) {
    assert.equal(reads.mock.callCount(), 1)
    assert.ok(reads.mock.calls[0].arguments[0] <= 200)
  }
  reads.mock.resetCalls()
  const ids = hidden => [...store.tags(37, 2500, hidden)].map(row => row.id)
  assert.deepEqual(ids(null), ordered.slice(37, 2537).map(row => row.id))
  if (statement.setReturnArrays) {
    assert.ok(reads.mock.callCount() >= 3)
    assert.ok(reads.mock.calls.every(call => call.arguments[0] <= 1024))
  }
  const omit = [ordered[28].id, ordered[260].id, ordered[900].id]
  assert.deepEqual(ids(JSON.stringify(omit)), reference(rows, omit).slice(37, 2537).map(row => row.id))
})

test("deep searches seek into the term index and keep exact positions across tied timestamps", t => {
  const { index } = fixture(t)
  const rows = Array.from({ length: 1300 }, (_, i) => ({
    ...indexed(i, 0), updatedAt: Math.min(900, 1950 - i),
    name: i % 3 ? "needle" : "other", firstMessage: null,
  }))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  const reads = t.mock.method(store, "sql")
  for (const omit of [[], ["x-100", "x-954", "x-1054"]]) {
    const hidden = omit.length ? JSON.stringify(omit) : null
    const expected = reference(rows, omit)
    const start = 1030
    const page = store.search(start, 150, hidden, "needle", 1024 * 1024, 40)
    const [query] = reads.mock.calls.at(-1).arguments
    const plan = store.db.prepare("EXPLAIN QUERY PLAN " + query).all()
    assert.ok(plan.some(row => row.detail.includes("SEARCH terms USING PRIMARY KEY")), JSON.stringify(plan))
    assert.deepEqual(page.hits.map(hit => hit.id),
      expected.slice(start, start + 150).filter(row => row.name === "needle").slice(0, 41).map(row => row.id))
    for (const hit of page.hits) {
      assert.equal(store.position(hit, hidden, page.origin), expected.findIndex(row => row.id === hit.id))
    }
    const limited = store.search(start, 150, hidden, "needle", 100, 40)
    assert.ok(limited.end > start && limited.end < page.end)
    assert.deepEqual(limited.hits.map(hit => hit.id),
      expected.slice(start, limited.end).filter(row => row.name === "needle").map(row => row.id))
  }
})

test("a transient read failure after narrowing access retries the committed scope", t => {
  const { index } = fixture(t)
  const target = { id: device, platform: "linux" }
  assert.ok(index.upsertDevice(account, { ...target, sessionAccess: "all" }).ok)
  const rows = [indexed(0, 0), indexed(1, 0)]
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  assert.equal(store.page(0, 2).length, 2)
  const narrower = index.upsertDevice(account, { ...target, sessionAccess: "projects", projects: [rows[1].cwd] })
  const state = store.sql("SELECT revision, total, proof, access FROM catalog")
  const failure = t.mock.method(state, "get", () => { throw new Error("temporary read failure") })
  assert.throws(() => index.sessionCatalog(account, device), /temporary read failure/)
  failure.mock.restore()
  assert.equal(state.get().access, narrower.row.sessionPolicy.revision)
  const current = index.sessionCatalog(account, device)
  assert.deepEqual(current.page(0, 2).map(row => row.id), [rows[1].id])
  assert.equal(current.read(rows[0].id), null)
})

test("missing or incomplete catalog metadata keeps a cached view fenced until the next successful read", t => {
  const { file, index } = fixture(t)
  const target = indexed(0, 1)
  assert.ok(index.applyManifest(account, device, { sessions: [target] }).ok)
  const store = index.sessionCatalog(account, device)
  const before = store.page(0, 1)
  const state = store.sql("SELECT revision, total, proof, access FROM catalog")
  const saved = state.get()
  for (const invalid of [undefined, { ...saved, total: null }, { ...saved, revision: undefined }]) {
    index.catalogs.invalidate(file)
    const failed = t.mock.method(state, "get", () => invalid)
    assert.throws(() => index.sessionCatalog(account, device), { code: "catalog_invalid" })
    assert.throws(() => index.listSessions(account, device), { code: "catalog_invalid" })
    failed.mock.restore()
    assert.deepEqual(index.listSessions(account, device).sessions, before)
  }
})

test("bulk cleanup skips retired rows in bounded reads and preserves replacement generations", t => {
  const { index } = fixture(t)
  const rows = Array.from({ length: 1100 }, (_, i) => indexed(i, 0))
  const ids = rows.map(row => row.id)
  const now = Date.now()
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  assert.ok(index.applyManifest(account, device, { sessions: [], removed: ids }, now).ok)
  const store = index.sessionCatalog(account, device)
  const revision = store.revision
  const statement = Object.getPrototypeOf(store.sql("SELECT 1"))
  const reads = t.mock.method(statement, "get")
  const batches = t.mock.method(statement, "iterate")
  assert.ok(index.forgetSessions(account, device, [...ids, ...ids], now + 1))
  assert.equal(store.revision, revision)
  assert.equal(reads.mock.callCount(), 0)
  assert.deepEqual(batches.mock.calls.map(call => JSON.parse(call.arguments[0]).length), [512, 512, 76])
  reads.mock.restore()
  batches.mock.restore()
  const restored = [rows[0], rows[512], rows.at(-1)]
  assert.ok(index.applyManifest(account, device, { sessions: restored }, now + 2).ok)
  assert.equal(store.total, restored.length)
  assert.equal(index.forgetSessions(account, device, [...ids, "../bad"], now), false)
  assert.equal(store.total, restored.length)
  assert.ok(index.forgetSessions(account, device, [...ids, "new-id"], now - 10))
  assert.equal(store.total, 0)
  for (const item of restored) assert.equal(store.read(item.id).updatedAt, now + 1)
  assert.equal(store.read(ids[2]).updatedAt, now)
  assert.equal(store.read("new-id").updatedAt, now - 10)
})

test("every hot-prefix read and filtered search agrees with a separate reference across edits, deletions, restorations and clock changes", t => {
  const { index } = fixture(t)
  const rows = new Map()
  let seed = 0x6d63b881
  const choose = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n)
  const begin = Date.now()
  const store = index.sessionCatalog(account, device, true)
  const initial = Array.from({ length: 413 }, (_, i) => indexed(i, 0))
  assert.ok(index.applyManifest(account, device, { sessions: initial }).ok)
  for (const item of initial) rows.set(item.id, item)
  const inspect = (step, omit) => {
    const expected = reference(rows, omit)
    const hidden = omit ? JSON.stringify(omit) : null
    assert.equal(store.visibleTotal(hidden), expected.length)
    for (const [start, size] of [[0, 200], [190, 32], [choose(500), choose(37) + 1]]) {
      assert.deepEqual(store.page(start, size, hidden).map(projection), expected.slice(start, start + size).map(projection))
    }
    if (!omit) {
      assert.ok(store.head.length <= 200)
      assert.ok(store.headBytes <= 384 * 1024)
      for (const item of store.head) assert.ok(Object.isFrozen(item.row))
    }
    const phrase = ["İzmİr-Σ", "[todo]", "_项目", "5%", "a+", "e\u0301", "🙂", "needle #", "not-searchable", "miss"][step % 10]
    const needle = phrase.toLowerCase()
    const start = choose(100)
    const through = start + 233
    const matches = expected.slice(start, through).filter(row =>
      [row.name, row.cwd, row.firstMessage || ""].some(field => field.toLowerCase().includes(needle))).slice(0, 11)
    const page = store.search(start, 233, hidden, needle, 1024 * 1024, 10)
    assert.deepEqual(page.hits.map(row => row.id), matches.map(row => row.id))
    assert.equal(page.end, Math.min(expected.length, through))
    if (page.hits.length) {
      const last = page.hits.at(-1)
      assert.equal(store.position(last, hidden), expected.findIndex(row => row.id === last.id))
    }
  }
  inspect(0)
  for (let step = 1; step <= 70; step++) {
    const picks = new Set()
    const width = step % 11 === 0 ? 190 : choose(16) + 1
    while (picks.size < width) picks.add(choose(465))
    const sessions = [], removed = []
    const now = begin + 100 - step
    for (const id of picks) {
      const row = indexed(id, step)
      const prior = rows.get(row.id)
      if (!choose(4) && prior && !prior.deleted) {
        removed.push(row.id)
        rows.set(row.id, { id: row.id, deleted: true, updatedAt: Math.max(now, (prior.clearedAt || 0) + 1) })
      } else {
        sessions.push(row)
        rows.set(row.id, { ...row, clearedAt: prior?.deleted ? prior.updatedAt : prior?.clearedAt })
      }
    }
    const outcome = index.applyManifest(account, device, { sessions, removed }, now)
    assert.equal(outcome.ok, true, outcome.reason)
    inspect(step)
    if (step % 7 === 1) inspect(step, [...rows.keys()].filter((_key, n) => n % 5 === 0))
  }
  const records = reference(rows)
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM terms").get().n, records.length)
  assert.deepEqual([...store.tags(0, records.length)].map(({ id }) => id), records.map(({ id }) => id))
})

test("a failure in a later bulk search block rolls back data, terms, cached rows, cursor and proof together", t => {
  const { index } = fixture(t)
  const store = index.sessionCatalog(account, device, true)
  const rows = Array.from({ length: 405 }, (_, i) => indexed(i, 0))
  const proof = "c".repeat(64)
  const start = index.applyManifest(account, device, { sessions: rows, replacementProof: undefined })
  assert.equal(start.ok, true)
  store.commit([], 0, Date.now(), proof)
  const before = store.page(0, rows.length)
  const revision = store.revision
  store.db.exec("CREATE TEMP TRIGGER interrupt_batch BEFORE INSERT ON terms WHEN NEW.id='x-291' BEGIN SELECT RAISE(ABORT,'test stop'); END;")
  const result = index.applyManifest(account, device, { sessions: rows.map((_, i) => indexed(i, 1)) })
  assert.equal(result.ok, false)
  store.reload()
  assert.equal(store.revision, revision)
  assert.equal(store.proof, proof)
  assert.equal(store.total, rows.length)
  assert.deepEqual(store.page(0, rows.length), before)
  assert.equal(store.db.prepare("PRAGMA quick_check").get().quick_check, "ok")
  assert.ok(!store.db.prepare("SELECT 1 FROM entries WHERE tag<>?").get(revision))
  assert.equal(store.db.prepare("SELECT count(*) n FROM terms").get().n, rows.length)
  store.db.exec("DROP TRIGGER interrupt_batch")
  assert.ok(index.applyManifest(account, device, { sessions: rows.map((_, i) => indexed(i, 1)) }).ok)
  assert.notEqual(store.revision, revision)
  assert.equal(store.proof, null)
})

test("the last committed catalog survives an interrupted writer with dirty pages already spilled to disk", t => {
  const { file, index } = fixture(t)
  const rows = Array.from({ length: 512 }, (_, i) => indexed(i, 0))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  const before = store.page(0, rows.length)
  const revision = store.revision
  index.release()
  const child = spawnSync(process.execPath, ["-e", `
    const {openDatabase} = require("./catalogDatabase")
    const {CatalogStore} = require("./catalogStore")
    const db=openDatabase(process.argv[1], "admin","pc",false)
    const store=new CatalogStore(process.argv[1],db)
    const rows=store.page(0,store.total).map(r => ({...r,name:"uncommitted-"+r.id,firstMessage:"private".repeat(450)}))
    db.exec("PRAGMA cache_size=4; PRAGMA cache_spill=ON; BEGIN IMMEDIATE")
    store.stage(rows,0,Date.now(),"not-published")
    if (db.prepare("SELECT COUNT(*) n FROM entries WHERE tag='not-published'").get().n !== rows.length) process.exit(2)
    // Terminate without a COMMIT, rollback or normal close.
    process.exit(73)
  `, file], {
    cwd: fileURLToPath(new URL("../relay/", import.meta.url)), encoding: "utf8", timeout: 15000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })
  assert.equal(child.status, 73, child.stderr)
  const db = openDatabase(file, account, device, false)
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
    assert.equal(db.prepare("SELECT revision FROM catalog").get().revision, revision)
    assert.equal(db.prepare("SELECT count(*) n FROM terms").get().n, rows.length)
    assert.equal(db.prepare("SELECT count(*) n FROM terms WHERE instr(words,'uncommitted')").get().n, 0)
    assert.deepEqual(db.prepare("SELECT body FROM entries ORDER BY modified DESC, id").all().map(r => JSON.parse(r.body)), before)
  } finally { db.close() }
})

test("legacy rows normalize before live catalog checks, including an older sealed first message", t => {
  const { index, source } = fixture(t)
  fs.mkdirSync(join(source, ".."), { recursive: true })
  const sealed = { enc: 1, ct: "opaque" }
  const records = [
    { kind: "session", id: "one", updatedAt: 3, firstMessage: sealed },
    { kind: "session", id: "one", updatedAt: 2, firstMessage: "earlier" },
    { kind: "session", id: "retired", deleted: true, name: "stale" },
  ]
  fs.writeFileSync(source, records.map(row => JSON.stringify(row)).join("\n"), { mode: 0o600 })
  const store = index.sessionCatalog(account, device)
  assert.equal(store.total, 1)
  const row = store.read("one")
  assert.deepEqual(row.firstMessageEnc, sealed)
  assert.equal(row.firstMessage, "")
  assert.equal(row.name, "")
  assert.equal(row.fileRevision, undefined)
  assert.deepEqual(store.page(0, 2), [row])
  assert.deepEqual(store.read("retired"), { kind: "session", id: "retired", deleted: true, updatedAt: 1 })
})

test("startup resumes after committing an imported catalog and refuses a changed import source", t => {
  const { file, source, index } = fixture(t)
  fs.mkdirSync(join(source, ".."), { recursive: true })
  const contents = Array.from({ length: 259 }, (_, i) => JSON.stringify({ ...indexed(i, 0), kind: "session" })).join("\n")
  fs.writeFileSync(source, contents, { mode: 0o600 })
  const unlink = fs.unlinkSync
  const blocked = t.mock.method(fs, "unlinkSync", function (name) {
    if (name === source) throw Object.assign(new Error("local test interruption"), { code: "EIO" })
    return unlink.apply(this, arguments)
  })
  assert.throws(() => index.sessionCatalog(account, device), { code: "EIO" })
  blocked.mock.restore()
  assert.ok(fs.existsSync(source) && fs.existsSync(file))
  const saved = fs.readFileSync(file)
  fs.appendFileSync(source, "\n" + JSON.stringify({ ...indexed(999, 0), kind: "session" }))
  assert.throws(() => index.sessionCatalog(account, device), { code: "catalog_conflict" })
  assert.deepEqual(fs.readFileSync(file), saved)
  assert.equal(fs.existsSync(source), true)
  fs.writeFileSync(source, contents)
  const store = index.sessionCatalog(account, device)
  assert.equal(store.total, 259)
  assert.equal(store.read("x-1").name, indexed(1, 0).name)
  assert.equal(fs.existsSync(source), false)
  assert.equal(store.db.prepare("SELECT imported FROM catalog").get().imported, null)
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0)
})

test("open catalogs are bounded, reopen independently and never accept a different device's database", t => {
  const { file, index } = fixture(t)
  for (let i = 0; i <= MAX_OPEN + 4; i++) {
    const target = i ? "pc-" + i : device
    assert.ok(index.applyManifest(account, target, { sessions: [indexed(i, 0)] }).ok)
    assert.ok(index.catalogs.live.size <= MAX_OPEN)
  }
  assert.ok(!index.catalogs.live.has(file))
  assert.equal(index.getSession(account, device, "x-0").id, "x-0")
  const duplicate = index._sessionsFile(account, "different")
  fs.copyFileSync(file, duplicate)
  assert.throws(() => index.sessionCatalog(account, "different"), { code: "catalog_owner" })
  assert.equal(index.sessionCatalog(account, device).total, 1)
  assert.equal(index.catalogs.live.has(duplicate), false)
})

test("roster reads use bounded primary-key batches and keep visible tombstones and sealed previews", t => {
  const { index } = fixture(t)
  const target = { id: device, platform: "linux" }
  assert.ok(index.upsertDevice(account, { ...target, sessionAccess: "all" }).ok)
  const rows = Array.from({ length: 1100 }, (_, i) => indexed(i, 1))
  const ids = rows.map(row => row.id)
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  assert.ok(index.forgetSession(account, device, ids[330], Date.now()))
  const store = index.sessionCatalog(account, device)
  const first = store.readMany(["absent", ids[0], ids[330], ids[0]])
  assert.equal(first.size, 2)
  assert.deepEqual(first.get(ids[0]).firstMessageEnc, store.read(ids[0]).firstMessageEnc)
  assert.equal(first.get(ids[330]).deleted, true)
  const sql = t.mock.method(store, "sql")
  const batches = t.mock.method(Object.getPrototypeOf(store.sql("SELECT 1")), "iterate")
  const merged = store.readMany([...ids].reverse())
  const [query] = sql.mock.calls.at(-1).arguments
  const plan = store.db.prepare("EXPLAIN QUERY PLAN " + query).all(JSON.stringify(ids.slice(0, 16)))
  assert.ok(plan.some(row => /SEARCH .*PRIMARY KEY/.test(row.detail)), JSON.stringify(plan))
  assert.ok(!plan.some(row => /SCAN entries/.test(row.detail)), JSON.stringify(plan))
  assert.ok(batches.mock.callCount() > 1 && batches.mock.callCount() <= 8)
  for (const call of batches.mock.calls) assert.ok(JSON.parse(call.arguments[0]).length <= 512)
  assert.equal(merged.size, rows.length)
  for (const id of ids) assert.deepEqual(merged.get(id), store.read(id))
  batches.mock.restore()
  sql.mock.restore()
  const narrowed = index.upsertDevice(account, { ...target, sessionAccess: "projects", projects: [rows[1].cwd] })
  assert.ok(narrowed.ok)
  const visible = index.sessionCatalog(account, device).readMany(ids)
  assert.equal(visible.has(ids[0]), false)
  assert.equal(visible.has(ids[330]), false)
  assert.equal(visible.get(ids[1]).id, ids[1])
  assert.ok(index.upsertDevice(account, { ...target, sessionAccess: "all" }).ok)
  assert.deepEqual(index.sessionCatalog(account, device).readMany(ids), visible)
  assert.equal(index.sessionCatalog(account, "missing").readMany(ids).size, 0)
})

test("one unreadable roster preview does not hide valid records or removal markers from the same device", t => {
  const { index } = fixture(t)
  const rows = Array.from({ length: 4 }, (_, i) => indexed(i, 1))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  assert.ok(index.forgetSession(account, device, rows[2].id, Date.now()))
  const store = index.sessionCatalog(account, device)
  const bad = store.read(rows[1].id)
  const update = store.sql("UPDATE entries SET body=? WHERE id=?")
  const ids = rows.map(row => row.id)
  const expected = store.readMany([ids[0], ids[2], ids[3]])
  assert.equal(expected.size, 3)
  assert.equal(expected.get(ids[2]).deleted, true)
  for (const body of [
    "{", "null", "{}", JSON.stringify(store.read(ids[3])),
    JSON.stringify({ ...bad, updatedAt: bad.updatedAt + 1 }),
    JSON.stringify({ ...bad, deleted: true }),
    JSON.stringify({ ...bad, name: 42 }),
    JSON.stringify({ ...bad, firstMessageEnc: { enc: 1, ct: "sealed" } }),
  ]) {
    update.run(body, bad.id)
    assert.equal(store.readMany([bad.id]).size, 0)
    assert.deepEqual(store.readMany(ids), expected)
    assert.throws(() => store.read(bad.id), { code: "catalog_invalid" })
    assert.throws(() => store.page(0, 1), { code: "catalog_invalid" })
    assert.deepEqual(store.page(1, 2).map(row => row.id), [ids[3], ids[0]])
  }
  update.run(JSON.stringify(bad), bad.id)
  assert.deepEqual(store.readMany([bad.id]).get(bad.id), bad)
  assert.equal(store.read("absent"), null)
  const prototype = Object.getPrototypeOf(update)
  for (const [method, keys] of [["get", [bad.id]], ["iterate", ids]]) {
    const failed = t.mock.method(prototype, method, () => { throw new Error("simulated database read failure") })
    assert.throws(() => store.readMany(keys), /simulated database read failure/)
    failed.mock.restore()
  }
})

test("a damaged live row cannot be counted again as a new observation", t => {
  const { index } = fixture(t)
  const manifest = { sessions: [indexed(0, 1)] }
  assert.ok(index.applyManifest(account, device, manifest).ok)
  const store = index.sessionCatalog(account, device)
  const before = store.revision
  store.sql("UPDATE entries SET body='null' WHERE id=?").run(manifest.sessions[0].id)
  assert.deepEqual(index.applyManifest(account, device, manifest), {
    ok: false, reason: "write_failed", cause: "catalog_invalid",
  })
  assert.equal(store.revision, before)
  assert.equal(store.total, 1)
  assert.equal(store.sql("SELECT total FROM catalog").get().total, 1)
})

test("one lifecycle check reads a bounded batch and keeps caller order, pending work and live restorations", async t => {
  const { sessionCheck } = await import("../relay/api/lifecycle.js")
  const { index } = fixture(t)
  assert.ok(index.upsertDevice(account, { id: device, platform: "linux", sessionAccess: "all" }).ok)
  const rows = Array.from({ length: 196 }, (_, i) => indexed(i, 1))
  const ids = rows.map(item => item.id)
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const now = Date.now()
  for (const i of [1, 4, 6, 8]) assert.ok(index.forgetSession(account, device, ids[i], now))
  assert.ok(index.applyManifest(account, device, { sessions: [rows[4]] }, now + 1).ok)
  const store = index.sessionCatalog(account, device)
  const rooms = {
    cleanup: { has: (_account, _device, id) => id === ids[12] },
    peek: id => id === ids[6] ? { accountId: account, deviceId: device, id, online: true } : null,
  }
  const order = ["missing", ids[8], ids[6], ...ids, ids[8]]
  const read = () => sessionCheck({ deviceId: device, ids: order, accessRevision: "b".repeat(32) },
    { index, rooms, accountId: account })
  const point = t.mock.method(store, "read")
  const scan = t.mock.method(Object.getPrototypeOf(store.sql("SELECT 1")), "iterate")
  const response = read()
  const batches = scan.mock.calls.filter(({ this: stmt }) => stmt.sourceSQL.includes("json_each"))
  scan.mock.restore()
  assert.equal(batches.length, 1)
  assert.deepEqual(JSON.parse(batches[0].arguments[0]), [...new Set(order)])
  assert.deepEqual(response.removed, [ids[8], ids[1]])
  assert.deepEqual(response.restored, [[ids[6], now], [ids[4], now]])
  assert.deepEqual(response.pending, [ids[12]])
  assert.equal(point.mock.callCount(), 0)
  point.mock.restore()
  const bad = store.read(ids.at(-1))
  const update = store.sql("UPDATE entries SET body=? WHERE id=?")
  update.run("{}", bad.id)
  assert.throws(read, { code: "catalog_invalid" })
  update.run(JSON.stringify(bad), bad.id)
  assert.deepEqual(read(), response)
})

test("a live selection keeps key order, stops on demand and never substitutes a neighbor for missing or damaged rows", t => {
  const { index } = fixture(t)
  const rows = Array.from({ length: 160 }, (_, i) => indexed(i, 2))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  const order = [47, 3, 98, 54, 3].map(i => rows[i].id)
  store.db.exec("PRAGMA reverse_unordered_selects=1")
  const expected = order.map(id => store.read(id))
  assert.deepEqual([...store.readLive(order)], expected)
  assert.deepEqual([...store.readLive([])], [])
  const change = store.sql("UPDATE entries SET body=? WHERE id=?")
  change.run("{}", order[2])
  const seen = []
  for (const item of store.readLive(order)) {
    seen.push(item)
    if (seen.length === 2) break
  }
  assert.deepEqual(seen, expected.slice(0, 2))
  assert.throws(() => [...store.readLive(order)], { code: "catalog_invalid" })
  change.run(JSON.stringify(expected[2]), order[2])
  assert.deepEqual([...store.readLive(order)], expected)
  assert.ok(index.forgetSession(account, device, order[3], Date.now()))
  for (const id of ["missing", order[3]]) {
    assert.throws(() => [...store.readLive([id])], { code: "catalog_invalid" })
    assert.throws(() => [...store.readLive([order[0], id, order[1]])], { code: "catalog_invalid" })
  }
})

test("typing another search reuses numeric scan bounds only for the same unchanged window and byte limit", t => {
  const { index } = fixture(t)
  const sessions = Array.from({ length: 730 }, (_, i) => observation({
    id: "row-" + i, name: "Record " + i, updatedAt: 5000 - i, firstMessage: i % 2 ? "alpha" : "beta",
  }))
  assert.ok(index.applyManifest(account, device, { sessions }).ok)
  const store = index.sessionCatalog(account, device)
  const sql = t.mock.method(store, "sql")
  const aggregateCount = () => sql.mock.calls.filter(({ arguments: [query] }) => query.includes("sum(weight)")).length
  const names = page => page.hits.map(hit => hit.id)
  const search = (text, start = 0, maxBytes = 4096, hidden = null, limit = 4, scan = 512) =>
    store.search(start, scan, hidden, text, maxBytes, limit)
  const first = search("alpha")
  assert.ok(first.end > 10 && first.end < 512)
  assert.deepEqual(names(first), [1, 3, 5, 7, 9].map(i => sessions[i].id))
  const second = search("beta", 0, 4096, null, 2)
  assert.equal(second.end, first.end)
  assert.deepEqual(names(second), [0, 2, 4].map(i => sessions[i].id))
  assert.equal(aggregateCount(), 1)
  assert.equal(search("alpha", 0, 1).end, 1)
  assert.equal(search("alpha", 0, 4096, null, 4, 3).end, 3)
  assert.equal(search("alpha", 5, 4096, null, 4, 3).end, 8)
  assert.equal(search("alpha").end, first.end)
  assert.equal(names(search("beta", 0, 4096, JSON.stringify(["row-0"])))[0], "row-2")
  assert.equal(names(search("beta"))[0], "row-0")
  assert.ok(index.applyManifest(account, device, { sessions: [{ ...sessions[0], firstMessage: "x".repeat(6000) }] }).ok)
  assert.equal(search("beta").end, 1)
  assert.deepEqual(names(search("beta")), [])
  assert.ok(index.forgetSession(account, device, sessions[0].id))
  assert.ok(search("beta").end > 1)
  assert.equal(names(search("beta"))[0], "row-2")
})

test("search boundaries follow worker commits and project filtering, and never retain a rolled-back span", t => {
  const { index, root, file } = fixture(t)
  const deviceInfo = { id: device, platform: "linux", sessionAccess: "all" }
  assert.ok(index.upsertDevice(account, deviceInfo).ok)
  const rows = Array.from({ length: 60 }, (_, i) => observation({
    id: "r-" + i, name: "Header " + i, updatedAt: 100 - i, cwd: i % 2 ? "/odd" : "/even",
  }))
  assert.ok(index.applyManifest(account, device, { sessions: rows }).ok)
  const store = index.sessionCatalog(account, device)
  const search = () => store.search(0, 100, null, "header", 20000, 10)
  assert.equal(search().end, 60)
  store.db.exec("BEGIN")
  try {
    store.sql("UPDATE entries SET weight=? WHERE id=?").run(25000, rows[0].id)
    assert.equal(search().end, 1)
  } finally { store.db.exec("ROLLBACK") }
  assert.equal(search().end, 60)

  const writer = new AccountIndex(root)
  try {
    const change = { ...rows[0], firstMessage: "文".repeat(9000) }
    assert.ok(writer.applyManifest(account, device, { sessions: [change] }).ok)
  } finally { writer.release() }
  index.catalogs.invalidate(file)
  assert.equal(index.sessionCatalog(account, device), store)
  assert.equal(search().end, 1)
  assert.ok(index.upsertDevice(account, { ...deviceInfo, sessionAccess: "projects", projects: ["/odd"] }).ok)
  assert.equal(index.sessionCatalog(account, device), store)
  const restricted = search()
  assert.equal(restricted.end, 30)
  assert.deepEqual(restricted.hits.map(hit => hit.id), rows.filter((_, i) => i % 2).slice(0, 11).map(row => row.id))
})
