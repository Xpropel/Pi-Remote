import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import fs from "node:fs"
import { purgeSessions } from "../relay/purge.js"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { hash, randomUUID } from "node:crypto"
import { loadConfig } from "../relay/config.js"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { publisher, observation } from "./helpers/catalog.cjs"
import { projectKey, nextPolicy, allows } from "../relay/sessionAccess.js"
import { sessionProjectKey } from "../deploy/lib/config-io.cjs"
import { usageEmptySnapshot } from "../deploy/lib/attach-usage.cjs"

const deviceId = "desk", accountId = "admin"
const target = { deviceId }
const A = "/private/Project A", B = "/private/Project B"
const folders = [A, A + "/child", B]
const rows = folders.map((cwd, i) => observation({
  id: "sample-" + i, name: "Title " + i, cwd, firstMessage: "confidential-" + i, fileRevision: "source-" + i,
}))
const missing = { ...target, sessionId: rows[2].id }
const identity = { ...missing, fileRevision: rows[2].fileRevision, clearedAt: 0 }
const active = message => message.type === "room_list"
const list = (viewer, params = {}) => viewer.call("sessions.list", { deviceId, ...params })

const cleanupsByTest = new WeakMap()

async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-scope-"))
  const cleanups = []
  cleanupsByTest.set(t, cleanups)
  t.after(async () => {
    while (cleanups.length) await cleanups.pop()()
    await rm(dir, { force: true, recursive: true })
  })
  return { dataDir: join(dir, "rooms"), accountsDir: join(dir, "accounts"), persistTranscripts: true, defer: fn => cleanups.push(fn) }
}

async function server(t, options) {
  const { defer, ...relayOptions } = options || {}
  const env = await openDataRelay(relayOptions)
  const stack = cleanupsByTest.get(t)
  if (stack) stack.push(env.close)
  else if (defer) defer(env.close)
  else t.after(env.close)
  const { index } = env.relay
  async function host(projects, id = deviceId, other = {}) {
    const sessionAccess = projects ? "projects" : "all"
    const pc = await env.connect([], "local")
    pc.send({ type: "device_register", device: {
      id, sessionAccess, projects: projects || [A, B], platform: "linux", name: "private computer",
      requiresSealedContent: false, ...other,
    } })
    const hello = await pc.next(m => active(m) || m.type === "error")
    assert.equal(hello.type, "room_list", hello.code)
    const view = hello.devices.find(d => d.id === id)
    assert.equal(view?.sessionAccess, sessionAccess)
    assert.match(view.accessRevision, /^[a-f0-9]{32}$/)
    const write = publisher(pc, id)
    const sync = (input, options) => write.publish(input, { full: true, coverage: projects ? "listed" : "flat", ...options })
    return { ...pc, write, sync, revision: view.accessRevision }
  }
  return { ...env, index, host }
}

test("host and relay agree on exact native projects, including absent lists and repeated aliases", () => {
  const common = ["", " ", ".", "..", "a/b", "/work", "/work/../other", "/work/.", "/tmp/child", "/private/tmp/child",
    "/Users/Example/", "/case/Foo", "/case/foo", "/bad\0dir", "/bad;dir", "//server/share/path",
    "C:/work/./nested", "C:relative", "C:\\", "D:/demo", "d:\\demo\\", "\\\\host\\share\\demo", "\\\\host\\share\\..\\private"]
  for (const [node, relay] of [["linux", "linux"], ["win32", "windows"], ["darwin", "macos"]]) {
    for (const item of common) assert.equal(projectKey(item, relay), sessionProjectKey(item, node), item + " on " + relay)
  }
  const limited = (input, previous = null) => nextPolicy(previous, { platform: "linux", sessionAccess: "projects", ...input })
  const prior = limited({ projects: [B, A] })
  assert.equal(limited({ projects: [A, A + "/", B] }, prior), prior)
  assert.ok(allows(prior, A))
  for (const item of [A + "/child", A + "2", A.toUpperCase(), A + "/.", A + "/sub/.."]) {
    assert.equal(allows(prior, item), false)
  }
  assert.equal(allows(prior, A, "macos"), false)
  assert.equal(allows(limited({ projects: [] }), A), false)
  for (const projects of [null, undefined, ["relative"], ["/a", "/a/../b"], Array(65).fill(A)]) {
    assert.throws(() => limited({ projects }), { code: "invalid_session_access" })
  }
})

test("a scope transition preserves only the intersection across reopens and never implies physical deletion", async t => {
  const opts = await files(t)
  let app = await server(t, opts)
  const all = await app.host()
  await all.sync(rows)
  const peer = await app.connect()
  const page = await list(peer, { limit: 1 })
  assert.equal(page.total, 3)
  const restricted = await app.host([A])
  assert.notEqual(all.revision, restricted.revision)
  const refresh = await peer.call("roster.get")
  assert.equal(refresh.devices.find(d => d.id === deviceId).accessRevision, restricted.revision)
  const permitted = await list(peer)
  assert.equal(permitted.total, 1)
  assert.deepEqual(permitted.sessions.map(r => r.id), [rows[0].id])
  assert.equal((await peer.request("sessions.list", { ...target, cursor: page.nextCursor })).error.code, "stale_cursor")
  assert.equal((await peer.request("sessions.list", { ...target, accessRevision: all.revision })).error.code, "access_changed")
  const hidden = await peer.request("sessions.get", missing)
  const absent = await peer.request("sessions.get", { ...target, sessionId: "other" })
  assert.deepEqual(hidden.error, absent.error)
  const state = await peer.call("sessions.check", { ...target, ids: [rows[1].id, rows[2].id, "absent"] })
  assert.deepEqual(state, { deviceId, accessRevision: restricted.revision, removed: [], restored: [], pending: [] })
  assert.deepEqual((await peer.call("sessions.search", { ...target, query: "confidential-2" })).sessions, [])
  assert.equal((await peer.call("sessions.preview", missing)).code, "not_found")
  assert.equal((await peer.request("sessions.export", identity)).error.code, "session_not_found")
  assert.equal((await peer.mutate("sessions.delete", { ...identity, requireTrash: false })).error.code, "session_not_found")
  assert.equal(app.relay.rooms.cleanup.pending.size, 0)
  assert.equal(app.index.getSession(accountId, deviceId, rows[2].id), null)
  assert.equal(app.index.sessionCatalog(accountId, deviceId).stored(rows[2].id).gone, 0)
  assert.equal(restricted.messages.some(m => m.type === "session_file" || m.type === "session_preview"), false)
  await app.close()
  app = await server(t, opts)
  const offline = await app.connect()
  assert.equal(offline.grants.get(deviceId), restricted.revision)
  assert.equal((await list(offline)).total, 1)
  const reconnected = await app.host([A + "/", A])
  assert.equal(reconnected.revision, restricted.revision)
  const relaxed = await app.host()
  assert.notEqual(relaxed.revision, restricted.revision)
  assert.notEqual(relaxed.revision, all.revision)
  await offline.call("roster.get")
  assert.equal((await list(offline)).total, 1)
  await relaxed.sync([rows[2]], { full: false })
  const fresh = await list(offline)
  assert.equal(fresh.total, 2)
  assert.deepEqual(fresh.sessions.map(s => s.id).sort(), [rows[0].id, rows[2].id])
  assert.ok(!fresh.sessions.some(x => x.clearedAt))
})

test("the wire denies undeclared access and rejects even one outside project in a batch", async t => {
  const { connect, host, index } = await server(t)
  const pc = await connect([], "local")
  for (const sessionAccess of [undefined, true, "any"]) {
    pc.send({ type: "device_register", device: { ...target, id: deviceId, platform: "linux", name: "invalid", sessionAccess } })
    assert.equal((await pc.next(m => m.type === "error")).code, "bad_args")
  }
  assert.equal(index.getDeviceRow(accountId, deviceId), null)
  const restricted = await host([A])
  const viewer = await connect()
  for (const count of [3, 300]) {
    const data = Array.from({ length: count }, (_, i) => ({ ...rows[0], id: "s-" + i }))
    data.at(-1).cwd = B
    const nack = await restricted.write.submit(restricted.write.make(data, { full: true, coverage: "listed" }))
    assert.equal(nack.code, "session_outside_root")
    assert.equal((await list(viewer)).total, 0)
  }
  await restricted.sync([rows[0]])
  const rejected = await restricted.write.submit(restricted.write.make([], { coverage: "listed", removed: [rows[2].id] }))
  assert.equal(rejected.code, "session_outside_root")
  const auth = await host([])
  assert.notEqual(auth.revision, restricted.revision)
  await viewer.call("roster.get")
  assert.equal((await list(viewer)).total, 0)
})


async function room(app, row) {
  const socket = await app.connect([], "local")
  socket.send({ type: "room_register", room: {
    id: row.id, deviceId, label: row.name, cwd: row.cwd, platform: "linux", epoch: 1, instance: "local-" + row.id,
  } })
  const result = await socket.next(m => m.type === "room_registered" || m.type === "error")
  return { socket, result }
}

test("a hidden live room loses its subscription, durable schedule and inbox context without deleting its transcript", async t => {
  const opts = await files(t)
  const app = await server(t, opts)
  const all = await app.host()
  await all.sync(rows)
  const { relay } = app
  const caps = ["room.schedule", "room.inbox"]
  const peer = await app.connect(caps)
  const roomId = rows[2].id
  const opened = await room(app, rows[2])
  assert.equal(opened.result.type, "room_registered")
  relay.store.seedOrMerge(roomId, [{ role: "user", content: [{ type: "text", text: "restricted body" }], timestamp: 1 }])
  relay.store.flushAll()
  assert.equal(relay.store.exists(roomId), true)
  const schedule = id => relay.rooms.createSchedule(accountId, {
    roomId: id, kind: "once", segment: "steer", at: Date.now() + 3600_000, text: "pending-" + id,
  }).entry
  const timer = schedule(roomId)
  const allowed = await room(app, rows[0])
  assert.equal(allowed.result.type, "room_registered")
  const kept = schedule(rows[0].id)
  assert.ok(timer && kept)
  relay.inbox.upsertScheduleError({ accountId, deviceId, roomId, key: "sched:" + timer.id, at: Date.now() })
  peer.send({ type: "subscribe", room: roomId })
  await peer.next(m => m.type === "subscribed" && m.room === roomId)
  assert.equal(relay.rooms.peek(roomId).viewers.size, 1)
  await app.host([A])
  const reduced = await peer.call("roster.get")
  assert.equal(reduced.rooms.some(r => r.id === roomId), false)
  assert.equal(reduced.inbox.some(r => r.roomId === roomId), false)
  assert.equal(relay.store.exists(roomId), true)
  assert.deepEqual(relay.rooms.scheduleList(accountId, roomId), [])
  assert.equal(relay.rooms.scheduleText(accountId, timer.id), null)
  assert.equal(relay.rooms.scheduleText(accountId, kept.id).text, "pending-" + rows[0].id)
  assert.equal((await room(app, rows[2])).result.code, "session_outside_root")
  const deny = async client => {
    client.send({ type: "subscribe", room: roomId, id: "old" })
    const refusal = await client.next(m => m.id === "old" || (m.type === "subscribed" && m.room === roomId))
    assert.equal(refusal.code, "no_room")
    const old = await client.request("schedules.text", {
      roomId, deviceId, ifAccountId: accountId, clearedAt: 0,
      accessRevision: client.grants.get(deviceId) ?? null, scheduleId: timer.id,
    }, "old-timer")
    assert.ok(["access_changed", "session_switched", "not_found"].includes(old.error.code))
    assert.equal(Object.hasOwn(old, "data"), false)
  }
  await deny(peer)
  await app.close()
  const fresh = await server(t, opts)
  const later = await fresh.connect(caps)
  assert.equal(later.auth.rooms.some(r => r.id === roomId), false)
  assert.equal(later.auth.inbox.some(r => r.roomId === roomId), false)
  await deny(later)
  assert.equal(fresh.relay.rooms.scheduleText(accountId, kept.id).text, "pending-" + rows[0].id)
  const widened = await fresh.host()
  await widened.sync(rows)
  await room(fresh, rows[2])
  assert.equal(fresh.relay.rooms.scheduleText(accountId, timer.id), null)
  assert.equal(fresh.relay.schedule.store.armedCount(accountId), 1)
})

test("in-flight searches, previews and usage reports cannot cross an access change", async t => {
  const app = await server(t)
  const full = await app.host()
  await full.sync(rows)
  const reader = await app.connect()
  const ready = await reader.call("sessions.preview", missing, "watch")
  assert.equal(ready.state, "loading")
  const preview = await full.next(m => m.type === "session_preview")
  const search = reader.request("sessions.searchContent", { ...target, query: "confidential" })
  await full.next(f => f.type === "content_search")
  const report = reader.request("usage.get", target)
  await full.next(f => f.type === "usage_refresh")
  const restricted = await app.host([A])
  assert.equal((await search).error.code, "access_changed")
  assert.equal((await report).error.code, "access_changed")
  const stop = await reader.next(m => m.id === "watch")
  assert.equal(stop.type, "update")
  assert.equal(stop.error.code, "access_changed")
  const viewer = await app.connect()
  assert.equal((await list(viewer)).total, 1)
  assert.ok(!restricted.messages.some(m => m.previewId === preview.previewId || m.type === "session_preview"))
  const stats = viewer.request("usage.get", target)
  const call = await restricted.next(m => m.type === "usage_refresh")
  const snapshot = usageEmptySnapshot({ deviceId, now: Date.now() })
  restricted.send({ ...call, type: "usage_snapshot", ok: true, snapshot })
  assert.equal((await stats).data.available, true)
  const closed = once(restricted.socket, "close")
  restricted.socket.close()
  await closed
  assert.equal((await viewer.call("usage.get", target)).stale, true)
  const next = await app.host([])
  const close = once(next.socket, "close")
  next.socket.close()
  await close
  await viewer.call("roster.get")
  assert.deepEqual(await viewer.call("usage.get", target), { deviceId, available: false, reason: "device_offline" })
})


test("local personal changes take effect before the first viewer even if attach never reconnects", async t => {
  const opts = await files(t)
  const root = join(opts.dataDir, "..")
  const configPath = join(root, "relay", "config.json")
  const work = join(root, "allowed folder")
  await mkdir(join(root, "relay"))
  await mkdir(work)
  const localToken = randomUUID()
  await writeFile(configPath, JSON.stringify({
    ...opts, localToken, viewerToken: randomUUID(), accountId, localPort: 7001, viewerPort: 7002,
    localHost: "127.0.0.1", viewerHost: "127.0.0.1", personalAccess: "local",
  }), { mode: 0o600 })
  const update = mode => writeFile(join(root, ".env"), [
    "PI_REMOTE_RELAY=ws://127.0.0.1:7001", "PI_REMOTE_TOKEN=" + localToken, "PI_REMOTE_DEVICE_ID=" + deviceId,
    "PI_REMOTE_PROJECTS=" + work, "PI_REMOTE_SESSION_ACCESS=" + mode, "",
  ].join("\n"), { mode: 0o600 })
  const start = () => server(t, { ...loadConfig(configPath), localPort: 0, viewerPort: 0 })
  await update("all")
  const unrestricted = await start()
  const initial = await unrestricted.host(null, deviceId, { platform: process.platform })
  await initial.sync([{ ...rows[0], cwd: work }, rows[2]])
  assert.equal((await list(await unrestricted.connect())).total, 2)
  await unrestricted.close()
  await update("projects")
  const isolated = await start()
  const first = await isolated.connect()
  const limited = first.auth.devices.find(x => x.id === deviceId)
  assert.equal(limited.online, false)
  assert.equal(limited.sessionAccess, "projects")
  assert.notEqual(limited.accessRevision, initial.revision)
  assert.deepEqual((await list(first)).sessions.map(x => x.id), [rows[0].id])
  const stale = await isolated.connect([], "local")
  stale.send({ type: "device_register", device: {
    id: deviceId, name: "old attach", platform: process.platform, sessionAccess: "all", projects: [work, B],
  } })
  assert.equal((await stale.next(f => f.type === "error")).code, "session_outside_root")
  assert.equal((await list(first)).total, 1)
  await isolated.close()
  await update("bad")
  await assert.rejects(start(), /PI_REMOTE_SESSION_ACCESS/)
  // A configuration failure must release the directory lease immediately.
  await update("projects")
  const repaired = await start()
  assert.equal((await list(await repaired.connect())).total, 1)
})


async function seedPrivateBody(app, row) {
  const writer = await room(app, row)
  assert.equal(writer.result.type, "room_registered")
  app.relay.store.seedOrMerge(row.id, [{ role: "user", content: [{ type: "text", text: "bound-only-to-source" }], timestamp: 123 }])
  app.relay.store.flushAll()
  assert.equal(app.relay.store.exists(row.id), true)
}

async function subscribeAs(client, id, computer, expectedAccessRevision = client.grants.get(computer)) {
  const request = randomUUID()
  client.send({
    type: "subscribe", id: request, room: id,
    expectedDeviceId: computer, expectedAccountId: accountId, expectedAccessRevision, expectedClearedAt: 0,
  })
  return client.next(m => m.id === request)
}

test("a visible catalog copy on another computer cannot resurrect the hidden transcript after restart", async t => {
  const opts = await files(t)
  const original = await server(t, opts)
  const source = await original.host()
  await source.sync([rows[2]])
  await seedPrivateBody(original, rows[2])
  await original.host([A])
  const other = await original.host(null, "other")
  await other.sync([{ ...rows[2], cwd: A }])
  await original.close()

  const app = await server(t, opts)
  const viewer = await app.connect()
  const denied = await subscribeAs(viewer, rows[2].id, "other")
  assert.equal(denied.code, "no_room")
  assert.equal(app.relay.rooms.peek(rows[2].id), null)
  // A fresh bridge for the copy gets an empty transcript. No source
  // sequence or sync anchors may be forwarded to it either.
  const bridge = await app.connect([], "local")
  bridge.send({ type: "room_register", room: {
    id: rows[2].id, deviceId: "other", cwd: A, platform: "linux", epoch: 1, instance: "copy",
  } })
  const response = await bridge.next(m => m.type === "room_registered" || m.type === "error")
  assert.deepEqual([response.type, response.msgCount, response.lastHash], ["room_registered", 0, null])
  assert.equal((await subscribeAs(viewer, rows[2].id, "other")).type, "subscribed")
  await viewer.call("roster.get")
  assert.ok(!JSON.stringify(viewer.messages).includes("bound-only-to-source"))
  await app.close()

  const reopened = await server(t, opts)
  const permitted = await reopened.host([B])
  await permitted.sync([rows[2]])
  const reader = await reopened.connect()
  assert.equal((await subscribeAs(reader, rows[2].id, deviceId)).type, "subscribed")
  const snapshot = await reader.next(m => m.type === "snapshot" && m.room === rows[2].id)
  assert.match(JSON.stringify(snapshot), /bound-only-to-source/)
})

test("project directories with the same Pi folder spelling never share a cold transcript", async t => {
  const opts = await files(t)
  const original = await server(t, opts)
  const cwd1 = "/private/a-b", cwd2 = "/private/a/b"
  const first = { ...rows[0], cwd: cwd1 }
  const second = { ...rows[0], cwd: cwd2, fileRevision: "second-file" }
  const one = await original.host([cwd1])
  await one.sync([first])
  await seedPrivateBody(original, first)
  const two = await original.host([cwd2])
  await two.sync([second])
  await original.close()
  const app = await server(t, opts)
  const reader = await app.connect()
  assert.equal((await list(reader)).sessions[0].cwd, cwd2)
  assert.equal((await subscribeAs(reader, first.id, deviceId)).code, "no_room")
  const { result } = await room(app, second)
  assert.equal(result.type, "room_registered")
  assert.equal(result.msgCount, 0)
  assert.ok(!JSON.stringify(app.relay.store.snapshot(first.id)).includes("bound-only-to-source"))
})


test("stale subscriptions, answers and remote controls cannot be applied to a new sharing revision", async t => {
  const app = await server(t)
  const first = await app.host()
  await first.sync([rows[0]])
  const opened = await room(app, rows[0])
  const id = rows[0].id
  assert.equal(opened.result.type, "room_registered")
  const viewer = await app.connect(["dialog.respond"])
  const next = await app.host([A])
  await viewer.call("roster.get")
  assert.equal((await subscribeAs(viewer, id, deviceId, first.revision)).code, "access_changed")
  assert.equal(app.relay.rooms.peek(id).viewers.size, 0)
  assert.equal((await subscribeAs(viewer, id, deviceId)).type, "subscribed")
  const actions = ["dialog_answer", "approval_gate_switch", "dialog_answer_switch", "ask_user_switch"]
  for (const type of actions) {
    const post = async changed => {
      const token = randomUUID()
      viewer.send({ id: token, type, room: id, dialogId: "temporary", enabled: true,
        expectedAccountId: accountId, expectedDeviceId: deviceId, expectedAccessRevision: next.revision,
        expectedClearedAt: 0, ...changed })
      const ack = await viewer.next(message => message.id === token)
      assert.equal(ack.type, "ack")
      return ack.code
    }
    assert.equal(await post({ expectedAccessRevision: first.revision }), "access_changed", type)
    assert.equal(await post({ expectedAccessRevision: undefined }), "access_changed", type)
    assert.equal(await post({ expectedClearedAt: 1 }), "session_switched", type)
    assert.equal(await post({ expectedDeviceId: "wrong" }), "session_switched", type)
  }
  assert.ok(!opened.socket.messages.some(msg => actions.includes(msg.type) && msg.enabled))
})

test("file and image commands require the exact selected target before routing or consulting the project cache", async t => {
  const app = await server(t)
  const pc = await app.host([A])
  const copy = { ...rows[0], id: "sibling", fileRevision: "sibling" }
  await pc.sync([rows[0], copy])
  const opened = await room(app, rows[0])
  const other = await room(app, { ...rows[0], id: "other-room" })
  const reader = await app.connect()
  const cache = app.relay.fileCache
  const scope = { accountId, deviceId, roomId: rows[0].id, cwd: A, platform: "linux" }
  const path = "notes.txt"
  const original = { name: path, data: "cached", encoding: "utf8" }
  assert.ok(cache.put(scope, { path, file: original }))
  let req = 0
  function run(where, args, command = "get_file") {
    const id = "read-" + ++req
    reader.send({ type: "command", id, command, expectedAccessRevision: pc.revision, ...where, args: { path, ...args } })
    return reader.next(m => m.type === "ack" && m.id === id)
  }
  const address = { room: rows[0].id }
  const selected = { sessionId: rows[0].id, cwd: A }
  for (const [where, args, command, code] of [
    [target, { sessionId: rows[2].id, cwd: A }, "get_file", "session_not_found"],
    [target, { sessionId: "unknown", cwd: A }, "get_file", "session_not_found"],
    [target, { sessionId: rows[0].id, cwd: B }, "get_file", "cwd_not_allowed"],
    [target, { cwd: A + "/child" }, "get_file", "cwd_not_allowed"],
    [target, {}, "get_file", "bad_args"],
    [address, { sessionId: copy.id, cwd: A }, "get_file", "session_switched"],
    [address, { sessionId: copy.id, entryId: "e", blockIndex: 0 }, "get_image", "session_switched"],
    [target, { entryId: "e", blockIndex: 0 }, "get_image", "bad_args"],
    [target, { cwd: A }, "list_dirs", "cwd_not_allowed"],
    [target, { cwd: A + "/child" }, "harness_start", "cwd_not_allowed"],
  ]) {
    const result = await run(where, args, command)
    assert.equal(result.code, code, JSON.stringify({ where, args, command, result }))
    assert.equal(result.data, undefined)
  }
  const hit = await run(target, selected)
  assert.equal(hit.data.data, "cached")
  assert.equal(hit.room, selected.sessionId)
  const action = run(target, { ...selected, forceRefresh: true })
  const forwarded = await opened.socket.next(m => m.type === "command" && m.command === "get_file")
  opened.socket.send({ type: "command_result", id: forwarded.id, room: rows[0].id, ok: true, data: original })
  assert.equal((await action).ok, true)
  assert.equal(other.socket.messages.some(m => m.type === "command" && m.command === "get_file"), false)
  const archive = run(target, { sessionId: copy.id })
  const direct = await pc.next(m => m.type === "command" && m.command === "get_file")
  assert.equal(direct.args.sessionId, copy.id)
  assert.equal(direct.args.cwd, A, "attach rechecks the selected project even if the caller supplied only the id")
  pc.send({ type: "command_result", id: direct.id, ok: true, data: { ...original, data: "from-disk" } })
  assert.equal((await archive).data.data, "from-disk")
})


test("cached file identity preserves exact project case, aliases and revocation, and skips private configuration", async t => {
  const { relay } = await server(t)
  const cache = relay.fileCache
  const scope = { accountId, deviceId, roomId: "case", cwd: "/Users/me/App", platform: "macos" }
  const file = { encoding: "utf8", name: "source.txt", data: "app version" }
  const remember = (path, resolvedPath) => cache.put(scope, { path, resolvedPath, file })
  assert.ok(remember("source.txt"))
  assert.equal(cache.get({ ...scope, cwd: "/Users/me/app" }, "source.txt"), null)
  assert.equal(cache.get({ ...scope, cwd: "/Users/me/App/" }, "source.txt").data, file.data)
  assert.equal(cache.get({ ...scope, cwd: "/Users/me/App/../App" }, "source.txt"), null)
  assert.equal(cache.get({ ...scope, deviceId: "desk-2" }, "source.txt"), null)
  assert.equal(cache.get({ ...scope, accountId: "elsewhere" }, "source.txt"), null)
  for (const secret of [".env", ".env.production", "config/.env.private", ".pi/agent/auth.json", "app/relay/config.json",
    "relay/.//config.json", "private/.ssh/config", "/Users/me/Elsewhere/file", "a/../.env", "notes.txt\0x"]) {
    assert.equal(remember(secret), false, "direct " + secret)
    assert.equal(remember("file.txt", secret), false, "resolves to " + secret)
    assert.equal(remember(secret, "regular.txt"), false, "requested as " + secret)
  }
  assert.ok(remember(".env.example"))
  assert.ok(remember("docs/config.json"))
  const pending = cache.beginRead(scope, "delayed.md")
  const other = { ...scope, deviceId: "desk-2" }
  assert.ok(cache.put(other, { path: "other.txt", file }))
  cache.withdraw(accountId, deviceId)
  assert.equal(cache.get(scope, "source.txt"), null)
  assert.equal(pending(file), false)
  assert.ok(cache.get(other, "other.txt"))
})

test("a room switch is tied to a visible selection and an immutable observed file version, never a caller path", async t => {
  const app = await server(t)
  const pc = await app.host([A])
  const selected = { ...rows[0], id: "selected", fileRevision: "source-file", path: "/project/.pi/history/selected.jsonl" }
  await pc.sync([rows[0], selected])
  const opened = await room(app, rows[0])
  const reader = await app.connect()
  const args = { sessionId: selected.id, clearedAt: 0, fileRevision: selected.fileRevision }
  function change(fields) {
    const id = randomUUID()
    reader.send({ type: "command", command: "switch_session", room: rows[0].id, id, expectedDeviceId: deviceId,
      expectedAccessRevision: pc.revision, args: fields })
    return reader.next(m => m.type === "ack" && m.id === id)
  }
  for (const [fields, code] of [
    [{ ...args, sessionPath: selected.path }, "bad_args"],
    [{ sessionId: selected.id }, "bad_args"],
    [{ ...args, sessionId: "elsewhere" }, "session_not_found"],
    [{ ...args, clearedAt: 1 }, "revision_conflict"],
    [{ ...args, fileRevision: "stale" }, "revision_conflict"],
  ]) assert.equal((await change(fields)).code, code)
  const pending = change(args)
  const forwarded = await opened.socket.next(m => m.type === "command")
  assert.deepEqual(forwarded.args, { sessionId: selected.id, sessionPath: selected.path, fileRevision: selected.fileRevision })
  opened.socket.send({ type: "command_result", room: rows[0].id, id: forwarded.id, ok: true, data: { nextRoomId: selected.id } })
  assert.deepEqual((await pending).data, { nextRoomId: selected.id })
  await pc.sync([rows[0], { ...selected, fileRevision: "new-version" }])
  assert.equal((await change(args)).code, "revision_conflict")
  assert.equal(opened.socket.messages.some(m => m.type === "command"), false)
})

test("unclassified commands, device writes with a room id and raw abort never reach a live bridge", async t => {
  const app = await server(t, { cryptoPlaintextRooms: "readonly" })
  const pc = await app.host([A])
  const { socket: writer } = await room(app, rows[0])
  const reader = await app.connect()
  const request = { room: rows[0].id, expectedAccessRevision: pc.revision }
  const checks = [
    ...["device_special", "get_mcp_servers", "upsert_mcp_server", "get_settings", "list_sessions", "get_provider_auth", "__proto__"]
      .map(command => [command, "unknown_command"]),
    ...["queue_send", "queue_cancel", "set_active_tools", "set_approval_policy", "abort_bash", "abort"].map(command => [command, "unsupported"]),
    ["harness_start", "bad_args"], ["set_prevent_sleep", "bad_args"], ["list_dirs", "bad_args"],
  ]
  for (const [command, code] of checks) {
    const id = randomUUID()
    reader.send({ type: "command", ...request, id, command, args: {} })
    assert.equal((await reader.next(m => m.id === id)).code, code, command)
  }
  reader.send({ type: "abort", ...request, id: "old" })
  assert.equal((await reader.next(m => m.id === "old")).code, "unknown_type")
  assert.ok(!writer.messages.some(m => m.type === "command" || m.type === "abort"))
  assert.ok(!pc.messages.some(m => m.type === "command"))
})

test("the runtime tool inventory exposes only bounded, explicitly requested information for that room", async t => {
  const app = await server(t)
  const pc = await app.host()
  const { socket: host } = await room(app, rows[0])
  const reader = await app.connect()
  async function fetch(data, error) {
    const id = randomUUID()
    reader.send({ type: "command", id, room: rows[0].id, command: "get_mcp_runtime", expectedAccessRevision: pc.revision })
    const cmd = await host.next(m => m.type === "command")
    host.send({ type: "command_result", id: cmd.id, room: rows[0].id, ...(error ? { ok: false, error, code: "unsupported" } : { ok: true, data }) })
    return reader.next(msg => msg.id === id && msg.type === "ack")
  }
  const summary = {
    sessionId: rows[0].id, projectTrusted: false, available: true, truncated: false, registrations: ["file-search"],
    namespaces: [{ name: "file_search", toolCount: 1 }],
  }
  assert.deepEqual((await fetch(summary)).data, summary)
  const marker = "fixture-only-hidden-args"
  for (const extra of [
    { sessionId: "other" }, { connected: true }, { args: [marker] },
    { registrations: Array(101).fill("fixture") }, { namespaces: [{ name: "files", toolCount: 2, endpoint: marker }] },
  ]) {
    const no = await fetch({ ...summary, ...extra })
    assert.equal(no.code, "invalid_response")
    assert.ok(!JSON.stringify(no).includes(marker))
  }
  const denied = await fetch(undefined, marker)
  assert.equal(denied.code, "unsupported")
  assert.ok(!JSON.stringify(denied).includes(marker))
})

test("a pending cleanup that predates a sharing change stays private both before and after durable recovery", async t => {
  const opts = await files(t)
  const app = await server(t, opts)
  const computer = await app.host()
  await computer.sync(rows)
  const { relay } = app
  const cleanup = relay.rooms.cleanup
  const sessionId = missing.sessionId
  assert.ok(cleanup.begin(accountId, deviceId, [sessionId]))
  const grant = await app.host([A])
  const viewer = await app.connect()
  assert.equal((await viewer.request("sessions.get", missing)).error.code, "session_not_found")
  assert.equal((await viewer.request("sessions.export", identity)).error.code, "session_not_found")
  assert.equal((await viewer.call("sessions.preview", missing)).code, "not_found")
  assert.equal((await subscribeAs(viewer, sessionId, deviceId)).code, "no_room")
  const check = () => viewer.call("sessions.check", { ...target, ids: [sessionId] })
  const expected = { ...target, accessRevision: grant.revision, removed: [], pending: [], restored: [] }
  assert.deepEqual(await check(), expected)
  const entries = []
  cleanup.retry((a, device, ids) => {
    entries.push(...purgeSessions({ accountId: a, deviceId: device, ids, index: app.index, rooms: relay.rooms,
      store: relay.store, config: relay.cfg, devices: new Map(), recovering: true }))
  })
  assert.deepEqual(entries, [sessionId])
  assert.equal(cleanup.holdsRoom(sessionId), false)
  assert.deepEqual(await check(), expected)
  assert.ok(!JSON.stringify(viewer.messages).includes(sessionId))
  const stored = app.index.sessionCatalog(accountId, deviceId).stored(sessionId)
  assert.equal(stored.visible, 0)
  assert.equal(stored.gone, 1)
  assert.equal(stored.body, null)
  const restored = await app.host([B])
  await restored.sync([rows[2]])
  await viewer.call("roster.get")
  const row = (await viewer.call("sessions.get", missing)).session
  assert.equal(row.clearedAt, stored.modified)
})

test("an unflushed cleanup journal cannot authorize deleting a transcript, on the event loop or catalog worker", async t => {
  const app = await server(t, await files(t))
  const pc = await app.host()
  await pc.sync(rows)
  await seedPrivateBody(app, rows[0])
  const { rooms, store } = app.relay
  const id = rows[0].id
  const writer = rooms.peek(id).local
  const offline = once(writer, "close")
  writer.close()
  await offline
  assert.ok(!rooms.peek(id)?.online)
  const rename = fs.renameSync
  const lock = t.mock.method(fs, "renameSync", function (from, to) {
    if (String(to).endsWith("pending-removals.json")) throw Object.assign(new Error("test journal unavailable"), { code: "ENOSPC" })
    return rename.apply(this, arguments)
  })
  try {
    const initial = app.index.sessionRevision(accountId, deviceId)
    const small = await pc.write.submit(pc.write.make([], { removed: [id] }))
    assert.equal(small.ok, false)
    assert.equal(small.code, "cleanup_unavailable")
    assert.equal(app.index.sessionRevision(accountId, deviceId), initial)
    assert.equal(rooms.cleanup.dirty, true)
    assert.equal(rooms.cleanup.holdsRoom(id), true)
    const more = Array.from({ length: 300 }, (_, i) => ({ ...rows[1], id: "bulk-" + i }))
    const large = await pc.write.submit(pc.write.make(more, { full: true, coverage: "flat" }))
    assert.equal(large.ok, false)
    assert.equal(large.code, "cleanup_unavailable")
    assert.equal(app.index.sessionRevision(accountId, deviceId), initial)
    assert.equal(store.exists(id), true)
    assert.ok(!app.index.getSession(accountId, deviceId, id).deleted)
    rooms.cleanup.retry(() => assert.fail("cleanup must wait for a durable recovery record"))
  } finally { lock.mock.restore() }
  const confirmed = await pc.write.submit(pc.write.make([], { removed: [id] }))
  assert.equal(confirmed.ok, true, confirmed.code)
  assert.equal(rooms.cleanup.dirty, false)
  assert.equal(store.exists(id), false)
  assert.equal(app.index.getSession(accountId, deviceId, id).deleted, true)
})

test("an incompatible manifest scope receives a correlated refusal and a corrected upload can reuse its sequence", async t => {
  const app = await server(t)
  const pc = await app.host([A])
  const invalid = pc.write.make([rows[0]], { coverage: "tree", full: true })
  pc.send(invalid)
  const outcome = await pc.next(msg => msg.type === "session_manifest_applied" || msg.type === "error")
  assert.deepEqual([outcome.type, outcome.ok, outcome.code], ["session_manifest_applied", false, "session_outside_root"])
  assert.equal(outcome.batchId, invalid.batch.id)
  assert.equal(outcome.generation, invalid.generation)
  assert.equal(outcome.sequence, invalid.sequence)
  const ok = await pc.write.submit(pc.write.make([rows[0]], { coverage: "listed", full: true }))
  assert.equal(ok.ok, true)
  assert.equal(ok.sequence, invalid.sequence)
})

function sources(project = "", source = null, root = "a".repeat(64)) {
  return { root, overrides: project ? [{ project: hash("sha256", project), source }] : [] }
}

async function reportSources(pc, sessionSources, projects = folders, sessionAccess = "projects") {
  await new Promise(resolve => setImmediate(resolve))
  const pong = once(pc.socket, "pong")
  pc.socket.ping()
  await pong
  pc.messages.length = 0
  pc.send({ type: "device_register", device: {
    id: deviceId, sessionAccess, projects, platform: "linux", name: "private computer",
    requiresSealedContent: false, sessionSources,
  } })
  return pc.next(m => active(m) || m.type === "error")
}

for (const mode of ["all", "projects"]) {
  test(mode + " sharing rechecks changed Pi storage settings without removing the user's history", async t => {
    const opts = await files(t)
    let app = await server(t, opts)
    const allowed = mode === "projects" ? folders : undefined
    const pc = await app.host(allowed, deviceId, { sessionSources: sources() })
    await pc.sync(rows)
    const viewer = await app.connect()
    const page = await list(viewer, { limit: 1 })
    const marker = "body from the former directory"
    const preview = await viewer.call("sessions.preview", missing, "preview-old")
    assert.equal(preview.state, "loading")
    const read = await pc.next(m => m.type === "session_preview")
    pc.send({ type: "session_archive", deviceId, previewId: read.previewId, fileRevision: read.fileRevision,
      session: { id: read.sessionId, messages: [{ id: "user", role: "user", text: marker }] } })
    assert.ok(JSON.stringify(await viewer.next(m => m.id === "preview-old")).includes(marker))
    assert.ok(JSON.stringify(await viewer.call("sessions.preview", missing)).includes(marker))
    const usage = viewer.request("usage.get", target)
    const job = await pc.next(m => m.type === "usage_refresh")
    pc.send({ ...job, type: "usage_snapshot", ok: true, snapshot: usageEmptySnapshot({ deviceId }) })
    assert.equal((await usage).data.available, true)

    const update = await reportSources(pc, sources(B), folders, mode)
    assert.equal(update.type, "room_list", update.code)
    const revision = update.devices.find(d => d.id === deviceId).accessRevision
    assert.notEqual(revision, pc.revision)
    assert.ok(!JSON.stringify(update).includes(hash("sha256", B)))
    assert.equal(app.relay.rooms.archiveCache.bytes, 0)
    await viewer.call("roster.get")
    assert.equal((await list(viewer)).total, 2)
    assert.equal((await viewer.request("sessions.list", { ...target, cursor: page.nextCursor })).error.code, "stale_cursor")
    assert.equal((await viewer.call("sessions.preview", missing)).code, "not_found")
    assert.equal((await viewer.request("sessions.get", missing)).error.code, "session_not_found")
    assert.equal((await viewer.request("sessions.export", identity)).error.code, "session_not_found")
    assert.equal((await room(app, rows[2])).result.code, "session_outside_root")
    const stale = pc.write.make([rows[2]], { coverage: "listed" })
    const denied = await pc.write.submit(stale)
    assert.equal(denied.code, "session_outside_root")
    assert.equal(app.index.sessionCatalog(accountId, deviceId).stored(rows[2].id).gone, 0)
    assert.equal(app.relay.rooms.cleanup.pending.size, 0)
    const pending = viewer.request("usage.get", target)
    const next = await pc.next(m => m.type === "usage_refresh")
    assert.notEqual(next.requestId, job.requestId)
    pc.send({ ...next, type: "usage_snapshot", ok: true, snapshot: usageEmptySnapshot({ deviceId }) })
    assert.equal((await pending).data.available, true)
    await app.close()

    app = await server(t, opts)
    const offline = await app.connect()
    assert.equal(offline.grants.get(deviceId), revision)
    assert.equal((await list(offline)).total, 2)
    const same = await app.host(allowed, deviceId, { sessionSources: sources(B) })
    assert.equal(same.revision, revision)
    const fresh = await reportSources(same, sources(B, "c".repeat(64)), folders, mode)
    assert.equal(fresh.type, "room_list", fresh.code)
    await offline.call("roster.get")
    assert.equal((await list(offline)).total, 2)
    await same.sync([{ ...rows[2], name: "new directory" }], { full: false })
    const visible = await list(offline)
    assert.equal(visible.total, 3)
    assert.equal(visible.sessions.find(r => r.id === rows[2].id).name, "new directory")
    assert.ok(visible.sessions.every(row => !row.clearedAt))
  })
}

test("a location update never widens the project grant on an existing connection", async t => {
  const app = await server(t)
  const pc = await app.host([A], deviceId, { sessionSources: sources() })
  await pc.sync([rows[0]])
  const next = await reportSources(pc, sources(A, "d".repeat(64)), [A, B])
  assert.equal(next.code, "access_changed")
  assert.equal(app.index.sessionPolicy(accountId, deviceId).revision, pc.revision)
  assert.equal(app.index.sessionPolicy(accountId, deviceId).projects.length, 1)
})

test("a new root and a restored project each require fresh observations", async t => {
  const app = await server(t, await files(t))
  const pc = await app.host(folders, deviceId, { sessionSources: sources() })
  await pc.sync(rows)
  const viewer = await app.connect()
  const previous = await room(app, rows[0])
  assert.equal(previous.result.type, "room_registered")
  const id = rows[0].id
  app.relay.store.seedOrMerge(id, [{ role: "user", content: "from source A" }])
  app.relay.store.flushAll()
  const file = app.relay.store.rooms.get(id).file
  assert.ok(fs.statSync(file).size > 0)
  const other = sources(A, "d".repeat(64))
  const changed = await reportSources(pc, other)
  assert.equal(changed.type, "room_list", changed.code)
  await viewer.call("roster.get")
  assert.equal((await list(viewer)).total, 2)
  assert.equal(app.relay.rooms.peek(id) ?? null, null)
  await pc.sync([rows[0]], { full: false })
  const current = await room(app, rows[0])
  assert.equal(current.result.type, "room_registered", current.result.code)
  assert.equal(app.relay.store.info(id).msgCount, 0)
  assert.notEqual(app.relay.store._roomDir(id), join(file, ".."))
  assert.ok(fs.readFileSync(file, "utf8").includes("from source A"))
  const stopped = await reportSources(pc, sources("", null, null))
  assert.equal(stopped.type, "room_list")
  await viewer.call("roster.get")
  assert.equal((await list(viewer)).total, 0)
  const resumed = await reportSources(pc, sources())
  assert.equal(resumed.type, "room_list")
  await viewer.call("roster.get")
  assert.equal((await list(viewer)).total, 0)
  await pc.sync([rows[0]], { full: false })
  assert.equal((await room(app, rows[0])).result.type, "room_registered")
  assert.equal(app.relay.store.info(id).msgCount, 1)
  assert.equal(app.relay.store.rooms.get(id).file, file)
})

test("the source declaration is bounded, canonical and cannot be cleared by an unrelated roster write", () => {
  const entry = { sessionAccess: "all", platform: "linux", projects: [] }
  const current = nextPolicy(null, { ...entry, sessionSources: sources(A) })
  assert.ok(!allows(current, A))
  assert.ok(allows(current, B))
  const copy = JSON.parse(JSON.stringify(current))
  assert.equal(nextPolicy(copy, entry), copy)
  assert.ok(!allows(copy, A))
  const item = sources(A).overrides[0]
  for (const value of [null, false, [], {}, { ...sources(), extra: true }, { ...sources(A), root: null },
    { ...sources(), overrides: [item, item] }, { ...sources(), overrides: [{ ...item, source: "missing" }] },
    { ...sources(), overrides: [{ ...item, project: "F".repeat(64) }] }, { ...sources(), overrides: Array(1025).fill(item) }]) {
    assert.throws(() => nextPolicy(current, { ...entry, sessionSources: value }), { code: "invalid_session_access" })
  }
})

test("approval reads and updates keep only complete validated state for the selected live room", async t => {
  const app = await server(t, { cryptoPlaintextRooms: "allow" })
  const pc = await app.host([A])
  await pc.sync([rows[0]])
  const { socket: writer } = await room(app, rows[0])
  const reader = await app.connect()
  const approval = { revision: "f".repeat(32), scope: "workspace", allowlist: ["status"] }
  const next = { expectedRevision: approval.revision, scope: "read-only", allowlist: [] }
  const send = (name, args) => {
    const id = randomUUID()
    reader.send({ type: "command", id, room: rows[0].id, expectedAccessRevision: pc.revision, command: name, args })
    return reader.next(m => m.type === "ack" && m.id === id)
  }
  const query = "get_approval_policy", update = "set_approval_policy"
  assert.equal((await send(update, { scope: "full" })).code, "bad_args")
  assert.equal((await send(query, { unused: "extra" })).code, "bad_args")
  assert.equal((await send(update, { ...next, allowlist: ["  "] })).code, "bad_args")
  assert.equal(writer.messages.some(m => m.type === "command"), false)
  async function respond(name, args, data, error) {
    const result = send(name, args)
    const request = await writer.next(m => m.type === "command")
    assert.equal(request.command, name)
    assert.deepEqual(request.args, args)
    writer.send({ type: "command_result", id: request.id, room: request.room,
      ...(error ? { ok: false, code: "revision_conflict", error } : { ok: true, data }) })
    return await result
  }
  assert.deepEqual((await respond(query, {}, approval)).data, approval)
  assert.equal((await respond(query, {}, { ...approval, unexpected: 1 })).code, "invalid_response")
  assert.equal((await respond(update, next, { ...approval, ok: true })).code, "invalid_response")
  const denied = await respond(update, next, null, "sensitive local detail")
  assert.equal(denied.code, "revision_conflict")
  assert.equal(JSON.stringify(denied).includes("sensitive local detail"), false)
  const accepted = { ok: true, revision: "e".repeat(32), scope: next.scope, allowlist: [] }
  assert.deepEqual((await respond(update, next, accepted)).data, accepted)
})

test("an approval switch reaches just the selected running session of a private account", async t => {
  const app = await server(t)
  const pc = await app.host([A, B])
  const first = await room(app, rows[0])
  const second = await room(app, rows[2])
  assert.equal(first.result.type, "room_registered")
  assert.equal(second.result.type, "room_registered")
  const viewer = await app.connect()
  viewer.send({ type: "approval_gate_switch", id: "only-first", room: rows[0].id,
    enabled: true, tier: "high-risk", expectedAccessRevision: pc.revision })
  assert.ok((await viewer.next(m => m.type === "ack" && m.id === "only-first")).ok)
  const forwarded = await first.socket.next(m => m.type === "approval_gate_switch")
  assert.deepEqual(forwarded, { type: "approval_gate_switch", room: rows[0].id, enabled: true, tier: "high-risk" })
  const roundTrip = once(second.socket.socket, "pong")
  second.socket.socket.ping()
  await roundTrip
  assert.equal(second.socket.messages.some(m => m.type === "approval_gate_switch"), false)
  assert.equal(app.relay.rooms.accountSwitchesFor(accountId).approvalGateSwitch, undefined)
})
