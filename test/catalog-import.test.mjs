import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createHash, randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync } from "node:fs"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"
import { observation, publisher } from "./helpers/catalog.cjs"
import { observeRoster } from "./helpers/observe-roster.cjs"
import { catalogCheck } from "../relay/api/contract.mjs"

const id = () => randomBytes(16).toString("hex")
const records = (n = 300) => sessionRows(n).map(observation)

async function host(t, options = {}) {
  const { relay, close, connect } = await openDataRelay(options)
  t.after(close)
  const index = relay.index
  async function register(device = {}) {
    const pc = await connect(["session.batch"], "local")
    pc.send({ type: "device_register", device: { sessionAccess: "all", id: "pc", name: "PC", platform: "linux", ...device } })
    const pong = once(pc.socket, "pong")
    pc.socket.ping()
    await pong
    const write = publisher(pc)
    function upload(rows, chunks = 1, extra = {}) {
      const batchId = id(), updatedAt = Date.now()
      return Array.from({ length: chunks }, (_, index) =>
        write.make(rows.slice(Math.floor(rows.length * index / chunks), Math.floor(rows.length * (index + 1) / chunks)), {
          full: true, updatedAt, batch: { id: batchId, index, count: chunks, total: rows.length }, ...extra,
        }))
    }
    async function send(frames) {
      for (const frame of frames.slice(0, -1)) pc.send(frame)
      return write.submit(frames.at(-1))
    }
    function probe(frames, edits = {}) {
      const { root, coverage, batch } = frames[0]
      const hash = createHash("sha256").update(JSON.stringify([root, coverage]))
      for (const page of frames) hash.update(JSON.stringify(page.sessions))
      return {
        type: "session_catalog_check", deviceId: "pc", generation: pc.auth.manifestBatch.generation,
        sequence: write.sequence, batchId: id(), root, coverage, total: batch.total, digest: hash.digest("hex"), ...edits,
      }
    }
    return { pc, write, upload, send, probe }
  }
  return { relay, index, close, register, connect, ...await register() }
}

test("viewers learn about a new file version, order, counts and activation even when titles stay put", async t => {
  const { write, connect, relay, upload, send } = await host(t)
  const rows = records()
  assert.ok((await send(upload(rows))).ok)
  const viewer = await connect()
  const decode = observeRoster()
  const revision = roster => roster.devices.find(d => d.id === "pc").libraryRev
  let previous = revision(decode(viewer.auth))
  const params = { deviceId: "pc", limit: 3 }
  let page = await viewer.call("sessions.list", params)
  const target = rows[1]

  async function verify(change, publish) {
    const receipt = await publish()
    assert.ok(receipt.ok, receipt.code)
    assert.ok(relay.devices.get("pc").libraryRev > previous, JSON.stringify(change))
    const roster = decode(await viewer.next(frame => frame.type === "update" && frame.op === "roster"))
    previous++
    assert.equal(revision(roster), previous)
    page = await viewer.call("sessions.list", { ...params, ifRevision: page.revision, loaded: params.limit })
    assert.equal(page.kind, "changes")
    assert.equal(page.changes.upsert.length, 1)
    const [{ index, session }] = page.changes.upsert
    assert.equal(session.id, target.id)
    for (const [field, expected] of Object.entries(change)) assert.equal(session[field], expected)
    return index
  }

  for (const change of [{ fileRevision: "new-file" }, { messageCount: 97 }, { sizeBytes: 444 }, { active: true }]) {
    Object.assign(target, change)
    await verify(change, () => write.publish([target]))
  }
  target.updatedAt = 25000
  assert.equal(await verify({ updatedAt: 25000 }, () => send(upload(rows))), 0)
  // A listed-only observation may mark a missing row inactive, but it
  // cannot establish a deletion or change any of the other rows.
  await verify({ active: false }, () => send(upload(rows.filter(r => r !== target), 1, { coverage: "listed" })))
  await write.publish([{ ...target, active: false }])
  assert.equal(revision(await viewer.call("roster.get")), previous, "unchanged observation")
})

test("a proof requires a durable complete import and cannot consume a failed sequence", async t => {
  const { write, index, upload, probe, send, relay } = await host(t)
  const frames = upload(records(), 5)
  const check = probe(frames)
  assert.ok(catalogCheck.is(check))
  const file = index._sessionsFile("admin", "pc")
  assert.equal(existsSync(file), false)
  const miss = await write.submit(check)
  assert.equal(miss.code, "upload_required")
  assert.equal(Object.hasOwn(miss, "retryAfterMs"), false)
  assert.equal(existsSync(file), false)
  assert.deepEqual(await write.submit(check), miss)
  assert.equal(write.sequence, 1)
  const receipt = await send(frames)
  assert.ok(receipt.ok, receipt.code)
  const store = index.sessionCatalog("admin", "pc")
  assert.equal(store.total, 300)
  assert.match(store.proof, /^[0-9a-f]{64}$/)
  const { revision } = store
  const jobs = relay.rooms.catalogImports.sequence
  for (const edits of [{ total: 301 }, { root: "/else" }, { coverage: "both" }, { digest: "a".repeat(64) }]) {
    assert.equal((await write.submit(probe(frames, edits))).code, "upload_required")
  }
  assert.equal(write.sequence, 2)
  const known = probe(frames, { resyncId: id() })
  const accepted = await write.submit(known)
  assert.ok(accepted.ok, accepted.code)
  assert.deepEqual(await write.submit(known), accepted)
  assert.equal((await write.submit({ ...known, digest: "0".repeat(64) })).code, "batch_mismatch")
  assert.equal((await write.submit(check)).code, "out_of_order")
  assert.equal(store.revision, revision)
  assert.equal(write.sequence, 3)
  assert.equal(relay.rooms.catalogImports.sequence, jobs)
  assert.ok((await send(upload(records(), 5))).ok)
  assert.equal(relay.rooms.catalogImports.sequence, jobs)
  assert.equal(store.revision, revision)
  await write.publish([{ ...frames[0].sessions[0], name: "Revised" }])
  assert.equal(store.proof, null)
  assert.equal((await write.submit(probe(frames))).code, "upload_required")
  assert.equal(store.read(frames[0].sessions[0].id).name, "Revised")
})

test("invalid proofs are rejected without replacing or discarding a live transfer", async t => {
  const { pc, write, index, upload, probe, send } = await host(t)
  const frames = upload(records(), 3)
  for (const edits of [
    { digest: "A".repeat(64) }, { digest: null }, { digest: "0".repeat(65) }, { total: 0 }, { total: 255 },
    { total: 16385 }, { coverage: "all" }, { root: "  " }, { root: "\0" }, { resyncId: "oops" }, { sessions: [] },
  ]) assert.equal((await write.submit(probe(frames, edits))).code, "bad_args")
  assert.equal((await write.submit(probe(frames, { generation: id() }))).code, "wrong_generation")
  pc.send(frames[0])
  assert.equal((await write.submit(probe(frames))).code, "busy")
  assert.ok((await send(frames.slice(1))).ok)
  assert.ok((await write.submit(probe(frames))).ok)
  assert.equal(index.sessionCatalog("admin", "pc").total, 300)
})

test("committed proofs survive a relay restart but never cross platform, project, or authority boundaries", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-catalog-handoff-"))
  const opts = { dataDir: join(dir, "rooms"), accountsDir: join(dir, "accounts") }
  try {
    const first = await host(t, opts)
    const frames = first.upload(records())
    assert.ok((await first.send(frames)).ok)
    const version = first.index.sessionRevision("admin", "pc")
    const stale = first.probe(frames)
    await first.close()
    const second = await host(t, opts)
    assert.equal((await second.write.submit(stale)).code, "wrong_generation")
    assert.ok((await second.write.submit(second.probe(frames))).ok)
    assert.equal(second.index.sessionRevision("admin", "pc"), version)
    assert.equal(second.relay.rooms.catalogImports.sequence, 0)
    for (const device of [{ platform: "win32" }, { projects: ["/another"] }]) {
      const next = await second.register(device)
      assert.equal((await next.write.submit(next.probe(frames))).code, "upload_required")
    }
    await second.close()
  } finally { await rm(dir, { force: true, recursive: true }) }
})

test("hidden cleanup rows, removed files, partial uploads and unobserved paths cannot be certified", async t => {
  const { relay, write, index, upload, probe, send } = await host(t)
  const rows = records()
  await write.publish([{ ...observation("separate"), path: "/external/a.jsonl" }])
  const frames = upload(rows)
  const match = () => write.submit(probe(frames))
  assert.ok((await send(frames)).ok)
  const store = index.sessionCatalog("admin", "pc")
  assert.equal(store.total, rows.length + 1)
  assert.equal((await match()).code, "upload_required")
  assert.ok(index.forgetSession("admin", "pc", "separate"))
  assert.ok((await send(upload(rows, 1, { truncated: true }))).ok)
  assert.equal((await match()).code, "upload_required")
  const stamp = store.revision
  assert.ok((await send(upload(rows))).ok)
  assert.equal(store.revision, stamp, "storing a proof alone must not change a public revision")
  assert.ok((await match()).ok)
  assert.ok(relay.rooms.cleanup.begin("admin", "pc", [rows[0].id]))
  assert.equal((await match()).code, "upload_required")
  assert.ok(index.forgetSession("admin", "pc", rows[0].id))
  assert.equal((await send(upload(rows))).code, "restore_unavailable")
  assert.equal(store.total, rows.length - 1)
  assert.equal((await match()).code, "upload_required")
})

test("a failed revision reload cannot serve a superseded page or confirm the prior catalog", async t => {
  const { relay, index, connect, upload, write, probe, send } = await host(t)
  const rows = records()
  const first = upload(rows)
  assert.ok((await send(first)).ok)
  const viewer = await connect()
  const params = { deviceId: "pc", limit: 2 }
  const original = await viewer.call("sessions.list", params)
  const notified = relay.devices.get("pc").libraryRev
  assert.ok(relay.rooms.archiveCache.put(relay.devices.get("pc"), { id: rows[1].id, messages: [] }, rows[1].fileRevision))
  const store = index.sessionCatalog("admin", "pc")
  const sql = store.sql
  const failure = t.mock.method(store, "sql", function (text) {
    if (text.includes("FROM catalog")) throw new Error("temporary metadata read failure")
    return sql.call(this, text)
  })
  const locked = { ...rows[0], fileRevision: "changed", firstMessage: null, firstMessageEnc: { enc: 1, ct: "sealed" } }
  const second = upload([locked, ...rows.slice(1)])
  assert.equal((await send(second)).code, "write_failed")
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  assert.equal(store.read(locked.id).fileRevision, locked.fileRevision, "the worker committed")
  assert.equal((await viewer.request("sessions.list", params)).error?.code, "server_error")
  failure.mock.restore()
  const latest = await viewer.call("sessions.list", params)
  assert.notEqual(latest.revision, original.revision)
  assert.equal(latest.sessions[0].fileRevision, locked.fileRevision)
  assert.deepEqual(latest.sessions[0].firstMessage, locked.firstMessageEnc)
  assert.equal((await viewer.request("sessions.list", { ...params, cursor: original.nextCursor })).error.code, "stale_cursor")
  assert.equal((await write.submit(probe(first))).code, "upload_required")
  assert.ok((await send(second)).ok)
  assert.ok(relay.devices.get("pc").libraryRev > notified)
})

test("the worker validates every row and never exposes part of a failed import", async t => {
  const { write, index, upload, send } = await host(t)
  await write.publish(["previous"])
  const store = index.sessionCatalog("admin", "pc")
  const initial = store.revision
  for (const bad of [
    { path: "" }, { cwd: "\0" }, { extra: true }, { fileRevision: "bad revision" },
    { firstMessage: null, firstMessageEnc: { enc: 1, ct: "A".repeat(8196) } },
    { firstMessage: "leak", firstMessageEnc: { enc: 1, ct: "x" } }, { id: records()[0].id },
  ]) {
    const data = records()
    Object.assign(data.at(-1), bad)
    const failure = await send(upload(data, 4))
    assert.equal(failure.ok, false)
    assert.match(failure.code, /^bad_(args|sessions)$/)
    assert.equal(store.revision, initial)
    assert.equal(store.total, 1)
    assert.equal(store.read("previous").deleted, false)
    assert.equal(store.read(data[1].id), null)
  }
  assert.ok((await send(upload(records(), 3))).ok)
  assert.equal(store.total, 300)
  assert.equal(store.read("previous").deleted, true)
})


test("a certified patch replaces only existing rows and atomically promotes its own baseline", async t => {
  const { write, index, upload, probe, send, connect, relay } = await host(t)
  const rows = records()
  const frames = upload(rows, 4)
  const first = await send(frames)
  assert.equal(first.catalogDigest, probe(frames).digest)
  const pc = index.sessionCatalog("admin", "pc")
  const initial = pc.revision
  const beforeJobs = relay.rooms.catalogImports.sequence
  const viewer = await connect()
  const original = await viewer.call("sessions.list", { deviceId: "pc", limit: 100 })
  const replacement = { ...rows[1], name: "Corrected", fileRevision: "edited", updatedAt: 50000 }
  function patch(replacements, baseDigest = first.catalogDigest) {
    const { digest, ...ref } = probe(frames)
    return { ...ref, type: "session_catalog_patch", baseDigest, replacements }
  }
  for (const [bad, error] of [
    [patch([]), "bad_args"], [patch(rows.slice(0, 65)), "bad_args"],
    [patch([replacement, replacement]), "bad_sessions"],
    [patch([replacement, observation("unknown")]), "upload_required"],
    [patch([replacement], "b".repeat(64)), "upload_required"],
    [patch([{ ...replacement, path: "\0" }]), "bad_args"],
    [patch([{ ...replacement, firstMessage: null, firstMessageEnc: { enc: 1, ct: "A".repeat(8196) } }]), "bad_args"],
    [patch([{ ...replacement, name: "q".repeat(100000) }]), "payload_too_large"],
    [{ ...patch([replacement]), removed: [rows[2].id] }, "bad_args"],
    [{ ...patch([replacement]), root: "/alternate" }, "upload_required"],
  ]) {
    assert.equal((await write.submit(bad)).code, error)
    assert.equal(write.sequence, 2)
    assert.equal(pc.revision, initial)
    assert.equal(pc.read(replacement.id).name, rows[1].name)
    assert.equal(pc.total, rows.length)
  }
  const good = patch([replacement])
  const confirmed = await write.submit(good)
  assert.equal(confirmed.ok, true)
  assert.notEqual(confirmed.catalogDigest, first.catalogDigest)
  assert.match(confirmed.catalogDigest, /^[a-f0-9]{64}$/)
  const nextRevision = pc.revision
  assert.deepEqual(await write.submit(good), confirmed)
  assert.equal(pc.revision, nextRevision)
  assert.notEqual(pc.revision, initial)
  assert.equal((await write.submit(probe(frames))).code, "upload_required")
  assert.ok((await write.submit(probe(frames, { digest: confirmed.catalogDigest }))).ok)
  const latest = await viewer.call("sessions.list", { deviceId: "pc", limit: 100 })
  assert.notEqual(original.revision, latest.revision)
  assert.equal(latest.sessions[0].name, "Corrected")
  assert.equal(latest.sessions[0].fileRevision, "edited")
  assert.equal(relay.rooms.catalogImports.sequence, beforeJobs)
  assert.equal((await viewer.call("sessions.search", { deviceId: "pc", query: "corrected" })).sessions[0].id, replacement.id)
  assert.equal((await viewer.call("sessions.search", { deviceId: "pc", query: rows[1].name })).sessions
    .some(x => x.id === replacement.id), false)
})

test("a competing deletion or local storage error blocks a whole patch including earlier rows", async t => {
  const { index, write, upload, probe, send } = await host(t)
  const rows = records()
  const frames = upload(rows)
  const { catalogDigest } = await send(frames)
  const { digest, ...ref } = probe(frames)
  const replacements = rows.slice(0, 2).map(r => ({ ...r, name: "must roll back" }))
  const patch = { ...ref, type: "session_catalog_patch", baseDigest: catalogDigest, replacements }
  const store = index.sessionCatalog("admin", "pc")
  const proof = store.proof, version = store.revision
  store.db.exec(`CREATE TEMP TRIGGER test_interrupted BEFORE UPDATE ON entries
    WHEN new.id='session-00001' BEGIN SELECT RAISE(ABORT, 'test write failed'); END`)
  assert.equal((await write.submit(patch)).code, "write_failed")
  assert.equal(store.read(rows[0].id).name, rows[0].name)
  assert.equal(store.proof, proof)
  assert.equal(store.revision, version)
  assert.equal(write.sequence, 2)
  store.db.exec("DROP TRIGGER test_interrupted")
  assert.ok(index.forgetSession("admin", "pc", rows[1].id))
  assert.equal((await write.submit({ ...patch, batchId: id() })).code, "upload_required")
  assert.equal(store.read(rows[0].id).name, rows[0].name)
  assert.equal(store.read(rows[1].id).deleted, true)
  assert.equal(store.proof, null)
})

function inventory(app, rows = records(), count = 3) {
  const scanId = id()
  const updatedAt = Date.now()
  const batches = Array.from({ length: count }, (_, index) =>
    rows.slice(Math.floor(index * rows.length / count), Math.floor((index + 1) * rows.length / count)))
  function page(index, edits = {}) {
    return app.write.make(batches[index], {
      full: true, truncated: true, updatedAt,
      inventory: { id: scanId, index, count, total: rows.length }, ...edits,
    })
  }
  const hash = createHash("sha256").update("pi-remote-catalog-presence-v1\n")
    .update(JSON.stringify(["/sessions", "flat", rows.length, count]))
  for (const batch of batches) hash.update(JSON.stringify(batch))
  const digest = hash.digest("hex")
  function probe(override = {}) {
    return { ...app.probe([page(0)]), presence: true, digest, total: rows.length, ...override }
  }
  function patch(replacements, override = {}) {
    const { digest, ...target } = probe()
    return { ...target, type: "session_catalog_patch", baseDigest: digest, replacements, ...override }
  }
  async function submit() {
    let receipt
    for (let i = 0; i < count; i++) {
      const frame = page(i, i + 1 === count ? { resyncId: id() } : {})
      receipt = await app.write.submit(frame)
      assert.ok(receipt.ok, "page " + i + " " + receipt.code)
      if (i < count - 1) assert.equal(receipt.catalogDigest, undefined)
    }
    return receipt
  }
  return { page, probe, patch, batches, digest, submit }
}

test("a large inventory commits independent pages and reuses only a complete verified observation after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-large-inventory-"))
  const opts = { dataDir: join(dir, "rooms"), accountsDir: join(dir, "accounts"), rateBurst: 256 }
  try {
    const rows = records(16_385)
    const first = await host(t, opts)
    const a = inventory(first, rows, 32)
    const accepted = await a.submit()
    assert.equal(accepted.catalogDigest, a.digest)
    assert.equal(first.index.sessionCatalog("admin", "pc").total, rows.length)
    const revision = first.index.sessionRevision("admin", "pc")
    assert.ok((await first.write.submit(a.probe())).ok)
    await first.close()

    const second = await host(t, opts)
    const b = inventory(second, rows, 32)
    for (const [patch, error] of [
      [{ presence: undefined }, "bad_args"], [{ presence: false }, "bad_args"],
      [{ total: 262145 }, "bad_args"], [{ coverage: "listed" }, "upload_required"],
      [{ root: "/other" }, "upload_required"], [{ total: 16400 }, "upload_required"],
    ]) assert.equal((await second.write.submit(b.probe(patch))).code, error)
    const match = await second.write.submit(b.probe({ resyncId: id() }))
    assert.equal(match.catalogDigest, a.digest)
    assert.equal(second.index.sessionRevision("admin", "pc"), revision)
    assert.equal(second.relay.rooms.catalogImports.sequence, 0)
    const changed = { ...rows.at(-1), fileRevision: "new", name: "Updated last", updatedAt: Date.now() }
    assert.equal((await second.write.submit(b.patch([observation("new-id")]))).code, "upload_required")
    const saved = await second.write.submit(b.patch([changed]))
    const expected = createHash("sha256").update(JSON.stringify([a.digest, [changed]])).digest("hex")
    assert.equal(saved.catalogDigest, expected)
    assert.equal(second.index.getSession("admin", "pc", changed.id).name, changed.name)
    assert.equal((await second.write.submit(b.probe())).code, "upload_required")
    assert.ok((await second.write.submit(b.probe({ digest: expected }))).ok)
    assert.equal(second.relay.rooms.catalogImports.sequence, 0)
    const replaced = await second.register({ platform: "win32" })
    assert.equal((await replaced.write.submit(inventory(replaced, rows, 32).probe({ digest: expected }))).code, "upload_required")
    await second.close()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("presence pages and atomic observations cannot use each other's proof or imply deletion", async t => {
  const app = await host(t)
  const rows = records()
  const a = inventory(app, rows)
  assert.equal((await a.submit()).catalogDigest, a.digest)
  const wrongMode = a.probe({ presence: undefined })
  assert.equal((await app.write.submit(wrongMode)).code, "upload_required")
  const whole = await app.send(app.upload(rows))
  assert.ok(whole.catalogDigest)
  assert.equal((await app.write.submit(a.probe({ digest: whole.catalogDigest }))).code, "upload_required")
  await app.write.publish([observation("untouched")])
  const unproven = inventory(app, rows)
  assert.equal((await unproven.submit()).catalogDigest, undefined)
  assert.equal(app.index.sessionCatalog("admin", "pc").total, rows.length + 1)
  assert.equal(app.index.getSession("admin", "pc", "untouched").deleted, false)
  assert.equal((await app.write.submit(unproven.probe())).code, "upload_required")
})

test("a competing revision, malformed continuation or cross-page duplicate leaves earlier pages intact", async t => {
  const app = await host(t, { rateBurst: 256 })
  const rows = records()
  for (const fault of ["duplicate", "reverse", "skip", "root", "count", "stale", "early-resync", "mixed", "missing-row"]) {
    const scan = inventory(app, rows)
    const first = scan.page(0)
    const accepted = await app.write.submit(first)
    assert.ok(accepted.ok)
    assert.deepEqual(await app.write.submit(first), accepted)
    const next = scan.page(1)
    if (fault === "duplicate") next.sessions[0] = first.sessions.at(-1)
    if (fault === "reverse") next.sessions.reverse()
    if (fault === "skip") next.inventory.index = 2
    if (fault === "root") next.root = "/other"
    if (fault === "count") next.inventory.count = 4
    if (fault === "stale") {
      assert.ok(app.index.applyManifest("admin", "pc", {
        full: false, sessions: [observation({ ...rows[3], name: "Independent edit" })],
      }).ok)
    }
    if (fault === "early-resync") next.resyncId = id()
    if (fault === "mixed") next.truncated = false
    if (fault === "missing-row") { next.sessions.pop(); next.batch.total-- }
    const answer = await app.write.submit(next)
    if (fault === "missing-row") {
      assert.equal(answer.ok, true)
      assert.equal((await app.write.submit(scan.page(2))).code, "batch_mismatch")
    } else {
      assert.equal(answer.code, fault === "stale" ? "stale_revision" :
        ["mixed", "early-resync"].includes(fault) ? "bad_args" : "batch_mismatch", fault)
    }
    assert.equal(app.index.getSession("admin", "pc", rows[0].id).name, rows[0].name)
    assert.equal(app.index.getSession("admin", "pc", rows.at(-1).id), null)
    assert.equal((await app.write.submit(scan.probe())).code, "upload_required")
  }
  const fresh = inventory(app, rows)
  assert.equal((await fresh.submit()).catalogDigest, fresh.digest)
})

test("closing the relay joins a catalog worker already retiring for idleness", async t => {
  const { relay, upload, send } = await host(t)
  assert.ok((await send(upload(records()))).ok)
  const imports = relay.rooms.catalogImports
  const worker = imports.worker
  let exited = false
  worker.once("exit", () => { exited = true })
  const retiring = imports.retire()
  const closing = imports.close()
  assert.equal(imports.close(), closing)
  try {
    await closing
    assert.ok(exited, "shutdown reported completion before the SQLite worker exited")
    imports.warm()
    assert.equal(imports.worker, null)
  } finally {
    await retiring
  }
})

test("an import during slow worker retirement transfers once after the prior worker exits", async t => {
  const { relay, upload, send, index, pc } = await host(t)
  const rows = records()
  assert.ok((await send(upload(rows))).ok)
  const imports = relay.rooms.catalogImports
  const old = imports.worker
  const release = Promise.withResolvers()
  const terminate = old.terminate.bind(old)
  t.mock.method(old, "terminate", async () => {
    await release.promise
    return terminate()
  })
  const retiring = imports.retire()
  const previous = imports.sequence
  rows[1].name = "During retirement"
  const result = send(upload(rows, 2))
  try {
    const pong = once(pc.socket, "pong")
    pc.socket.ping()
    await pong
    assert.equal(imports.sequence, previous + 1)
    assert.equal(imports.worker, null)
    assert.equal(imports.queue.length, 1)
  } finally {
    release.resolve()
    await retiring
    await result
  }
  assert.equal((await result).ok, true)
  assert.equal(imports.queue.length, 0)
  assert.notEqual(imports.worker, old)
  assert.equal(index.getSession("admin", "pc", rows[1].id).name, "During retirement")
})
