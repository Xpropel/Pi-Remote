import assert from "node:assert/strict"
import { getEventListeners } from "node:events"
import { setImmediate as flush } from "node:timers/promises"
import test from "node:test"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"
import { CommandChannel } from "../ui/src/relay/commands.ts"
import { attributeSessionsAcrossDevices, RelayError } from "../ui/src/relay/devices.ts"
import { RelayQueries } from "../ui/src/relay/relayQueries.ts"
import { resolveLazySessionWithCache } from "../ui/src/relay/relayHelpers.ts"
import { lazyRoomFromRow } from "../ui/src/relay/lazySession.ts"
import { SessionPreview } from "../ui/src/relay/sessionPreview.ts"
import { archiveView } from "../ui/src/relay/sessionArchive.ts"
import { sessionChangesEnabled, SessionPageLoader, readSessionMatches } from "../ui/src/relay/sessionPages.ts"
import { sendUsageQueryFrame } from "../ui/src/relay/useRelayUsage.ts"
import { USAGE_VIEWER_TIMEOUT_MS } from "../ui/src/pi/usage/types.ts"
import {
  deleteSttProvider, fetchSttConfig, readCachedSttConfig, saveSttConfig, subscribeSttConfigChange,
  testSttProvider, transcribeAudioViaRelay,
} from "../ui/src/relay/stt.ts"

function socket() {
  return { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)) } }
}
function transport() {
  const ws = socket()
  const queries = new RelayQueries()
  const channel = new CommandChannel()
  const send = (frame, signal) => queries.send(ws, channel, frame, signal)
  function reply(frame, data) {
    const body = data.type === "usage_snapshot" ? { requestId: frame.requestId, ...data } : { id: frame.id, ...data }
    queries.settle(frame.id, body, null)
  }
  return { ws, channel, queries, send, reply }
}
const codeIs = code => error => error.code === code
const rejected = (promise, code) => assert.rejects(promise, codeIs(code))

test("query matching rejects a wrong reply type, target, incomplete list or malformed positive ack", async () => {
  const { send, ws, reply, queries } = transport()
  const list = { type: "get_sessions", deviceId: "left" }
  const answer = { type: "dialog_answer", room: "chat", dialogId: "pending", action: "allow" }
  for (const [request, response, code] of [
    [list, { type: "ack", ok: true }, "invalid_response"],
    [list, { type: "session_list", sessions: {}, deviceId: "left" }, "invalid_response"],
    [list, { type: "session_list", sessions: [{ id: "one", deviceId: "right" }] }, "invalid_response"],
    [list, { type: "session_list", sessions: [null] }, "invalid_response"],
    [list, { type: "session_list", sessions: [], deviceId: "right" }, "invalid_response"],
    [{ type: "pair_lookup", code: "ABC" }, { type: "session_list", sessions: [] }, "invalid_response"],
    [answer, { type: "ack" }, "result_unknown"],
    [answer, { type: "ack", ok: "true" }, "result_unknown"],
    [answer, { type: "ack", ok: true, room: "another" }, "result_unknown"],
    [answer, { type: "session_list", sessions: [] }, "result_unknown"],
  ]) {
    const pending = send(request)
    reply(ws.sent.at(-1), response)
    await rejected(pending, code)
    assert.equal(queries.size, 0)
  }
  const left = send(list)
  const first = send(answer)
  const second = send(answer)
  const [one, two, three] = ws.sent.slice(-3)
  assert.notEqual(two.id, three.id, "writes are independent")
  reply(three, { type: "ack", ok: true, room: "chat" })
  queries.settle(two.id, null, new RelayError("dialog_gone", "gone"))
  reply(two, { type: "ack", ok: true })
  reply(one, { type: "session_list", sessions: [] }) // old peer omitted deviceId
  assert.deepEqual((await left).sessions, [])
  await rejected(first, "dialog_gone")
  assert.equal((await second).ok, true)
  assert.equal(queries.size, 0)
})

test("offline, payload, serialization and transport errors settle without retaining timers or subscriptions", async () => {
  const { ws, channel, send, queries } = transport()
  const request = { type: "schedule_cancel", scheduleId: "one" }
  const controller = new AbortController()
  const signal = controller.signal
  await assert.rejects(send(request, AbortSignal.abort()), { name: "AbortError" })
  ws.readyState = 3
  await rejected(send(request), "offline")
  ws.readyState = 1
  const cycle = { ...request }
  cycle.self = cycle
  await rejected(send(cycle, signal), "bad_args")
  channel.connected("boot", true, 1)
  await rejected(send(request, signal), "payload_too_large")
  channel.connected("boot")
  assert.equal(ws.sent.length, 0)
  ws.send = () => { throw new Error("transport closed") }
  await rejected(send(request, signal), "offline")
  assert.equal(queries.size, 0)
  assert.equal(getEventListeners(signal, "abort").length, 0)
})

test("usage requests coalesce per device and force flag, while readers can cancel independently", async () => {
  const { ws, send, queries, reply } = transport()
  const request = { type: "usage_get", deviceId: "d" }
  const a = new AbortController(), b = new AbortController()
  const left = sendUsageQueryFrame(request, send, a.signal)
  const right = sendUsageQueryFrame(request, send, b.signal)
  const fresh = sendUsageQueryFrame({ ...request, force: true }, send)
  const other = sendUsageQueryFrame({ ...request, deviceId: "another" }, send)
  assert.equal(ws.sent.length, 3)
  assert.equal(ws.sent[0].id, ws.sent[0].requestId)
  a.abort()
  await assert.rejects(left, { name: "AbortError" })
  assert.equal(queries.size, 3)
  reply(ws.sent[0], { type: "usage_snapshot", available: false, reason: "no_data" })
  const received = await right
  assert.equal(received.reason, "no_data")
  assert.equal(received.deviceId, "d", "fill in the omitted device label from a correlated legacy response")
  assert.equal(getEventListeners(b.signal, "abort").length, 0)
  reply(ws.sent[1], { type: "usage_snapshot", available: true, deviceId: "d", snapshot: { deviceId: "other" } })
  await rejected(fresh, "invalid_response")
  queries.reject(new RelayError("offline", "offline"))
  assert.equal((await other).reason, "device_offline")
  const single = sendUsageQueryFrame(request, send, b.signal)
  b.abort()
  await assert.rejects(single, { name: "AbortError" })
  assert.equal(queries.size, 0)
  assert.equal(queries.retired(ws.sent.at(-1).id), true)
  assert.equal(queries.retired("sub-1"), false)
  reply(ws.sent.at(-1), { type: "usage_snapshot", available: false, reason: "no_data" })
  const next = sendUsageQueryFrame(request, send)
  assert.equal(ws.sent.length, 5)
  queries.reject(new RelayError("unknown_type", "legacy"), ws.sent.at(-1).id)
  assert.equal((await next).reason, "unsupported")
})

test("an identical read cannot share a reply from a replaced socket", async () => {
  const { queries, channel, send, ws, reply } = transport()
  const input = { type: "usage_get", deviceId: "d" }
  const pending = rejected(send(input), "offline")
  const next = socket()
  const current = queries.send(next, channel, input)
  await pending
  assert.equal(next.sent.length, 1)
  reply(ws.sent[0], { type: "usage_snapshot", available: false, reason: "unsupported" })
  assert.equal(queries.size, 1)
  reply(next.sent[0], { type: "usage_snapshot", available: false, reason: "no_data" })
  assert.equal((await current).reason, "no_data")
})

test("timeout and disconnect release all readers and preserve uncertainty of a submitted write", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { send, queries } = transport()
  const controller = new AbortController()
  const pending = sendUsageQueryFrame({ type: "usage_get", deviceId: "d" }, send, controller.signal)
  const write = send({ type: "schedule_cancel", scheduleId: "one" })
  t.mock.timers.tick(USAGE_VIEWER_TIMEOUT_MS)
  assert.equal((await pending).reason, "timeout")
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
  assert.equal(queries.size, 1)
  queries.reject(new RelayError("offline", "offline"))
  await rejected(write, "result_unknown")
  assert.equal(queries.size, 0)
  const retry = send({ type: "schedule_cancel", scheduleId: "one" })
  t.mock.timers.tick(10_000)
  await rejected(retry, "result_unknown")
  assert.equal(queries.size, 0)
})

function page(revision, total, start, count, deviceId = "d") {
  const end = Math.min(start + count, total)
  return {
    type: "session_list", deviceId, revision, total, truncated: end < total,
    nextCursor: end < total ? revision + "." + end : null,
    sessions: Array.from({ length: end - start }, (_, idx) => ({ id: "s" + (start + idx), name: revision })),
  }
}
async function readWindow(loader, mode, send, paged = true, deviceId = "d", changes = false) {
  const read = loader.begin(deviceId, mode, paged, changes)
  assert.ok(read)
  try {
    const result = await loader.fetch(read, send)
    loader.commit(read, result)
    return result
  } finally {
    loader.finish(read)
  }
}

test("session pages honor smaller server pages, retain deep cursors on unchanged and rebuild the visible depth on revision change", async () => {
  const loader = new SessionPageLoader()
  let rev = "A"
  const sent = []
  async function send(frame) {
    sent.push(frame)
    assert.equal(frame.limit, 100)
    if (frame.ifRevision === rev) {
      const { sessions: _sessions, ...meta } = page(rev, 259, 0, 70)
      return { ...meta, unchanged: true }
    }
    const offset = frame.cursor ? +frame.cursor.split(".")[1] : 0
    return page(rev, 259, offset, 70)
  }
  const first = await readWindow(loader, "ensure", send)
  assert.equal(first.sessions.length, 70)
  assert.deepEqual(loader.snapshot().d, { loaded: 70, total: 259, hasMore: true, loading: false, olderCursor: "A.70" })
  await readWindow(loader, "more", send)
  const cached = await readWindow(loader, "refresh", send)
  assert.equal(cached.sessions.length, 140)
  assert.equal(cached.page.nextCursor, "A.140")
  assert.deepEqual(sent, [
    { type: "get_sessions", deviceId: "d", limit: 100 },
    { type: "get_sessions", deviceId: "d", limit: 100, cursor: "A.70" },
    { type: "get_sessions", deviceId: "d", limit: 100, ifRevision: "A" },
  ])
  rev = "B"
  const updated = await readWindow(loader, "refresh", send)
  assert.equal(updated.sessions.length, 140)
  assert.ok(updated.sessions.every(row => row.name === "B"))
  assert.equal(loader.snapshot().d.expanded, true)
  assert.equal((await readWindow(loader, "more", send)).sessions.length, 210)
  assert.equal((await readWindow(loader, "more", send)).sessions.length, 259)
  assert.equal(loader.begin("d", "more", true), null)
  assert.equal(loader.snapshot().d.hasMore, false)
  loader.reset()
  assert.deepEqual(loader.snapshot(), {})
  await readWindow(loader, "ensure", send)
  assert.equal(loader.snapshot().d.expanded, undefined)
  assert.equal(sent.at(-1).ifRevision, undefined, "new login cannot use the previous index")
})

test("stale continuation retries exactly once from page one and never publishes a partial, mixed or duplicate window", async () => {
  const loader = new SessionPageLoader()
  await readWindow(loader, "ensure", async () => page("A", 9, 0, 2))
  const frames = []
  const stale = () => { throw new RelayError("stale_cursor", "stale") }
  const rebuilt = await readWindow(loader, "more", async frame => {
    frames.push(frame)
    if (frame.cursor === "A.2") stale()
    return page("B", 9, frame.cursor ? 2 : 0, 2)
  })
  assert.equal(frames.length, 3)
  assert.deepEqual(frames[1], { type: "get_sessions", deviceId: "d", limit: 100 })
  assert.equal(rebuilt.sessions.length, 4)
  assert.ok(rebuilt.sessions.every(row => row.name === "B"))
  const saved = loader.snapshot()
  let calls = 0
  await rejected(readWindow(loader, "more", async frame => {
    calls++
    if (frame.cursor) stale()
    return page("C", 9, 0, 2)
  }), "stale_cursor")
  assert.equal(calls, 3)
  for (const bad of [
    page("X", 9, 4, 2),
    page("B", 9, 3, 2),
    { ...page("B", 9, 4, 2), deviceId: "other" },
    { ...page("B", 9, 4, 2), total: 8 },
    { ...page("B", 9, 4, 2), nextCursor: "B.4" },
    { ...page("B", 9, 4, 2), sessions: [] },
    { ...page("B", 9, 4, 2), sessions: undefined, unchanged: true },
  ]) {
    await rejected(readWindow(loader, "more", async () => bad), "invalid_response")
    assert.deepEqual(loader.snapshot(), saved)
  }
  loader.invalidate("d")
  assert.deepEqual(loader.snapshot(), {})
  const restored = await readWindow(loader, "refresh", async frame => {
    assert.ok(!frame.ifRevision, "a purge invalidates the previous cache")
    return page("C", 9, frame.cursor ? 2 : 0, 2)
  })
  assert.equal(restored.sessions.length, 4)
})

test("per-device reads deduplicate, keep one trailing refresh and never commit after reset", async () => {
  const loader = new SessionPageLoader()
  const a = loader.begin("d", "ensure", true)
  const b = loader.begin("other", "ensure", true)
  assert.equal(loader.begin("d", "ensure", true), null)
  for (let i = 0; i < 30; i++) assert.equal(loader.begin("d", "refresh", true), null)
  const first = await loader.fetch(a, async () => page("A", 20, 0, 10))
  loader.commit(a, first)
  assert.equal(loader.finish(a), "refresh")
  assert.ok(loader.loading)
  const more = loader.begin("d", "more", true)
  assert.equal(loader.begin("d", "more", true), null)
  assert.equal(loader.finish(more), undefined)
  loader.interrupt()
  assert.equal(b.controller.signal.aborted, true)
  assert.equal(loader.snapshot().d.loaded, 10)
  assert.equal(loader.loading, false)
  loader.reset()
  loader.commit(a, first)
  assert.deepEqual(loader.snapshot(), {})
  const legacy = await readWindow(loader, "ensure", async frame => {
    assert.deepEqual(frame, { type: "get_sessions", deviceId: "d" })
    return { sessions: [{ id: "old" }], truncated: true }
  }, false)
  assert.equal(legacy.truncated, true)
  assert.deepEqual(loader.snapshot(), {})
})

test("rate-limited session reads wait for refill, retry the same cursor twice at most, and cancel promptly", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const loader = new SessionPageLoader()
  await readWindow(loader, "ensure", async () => page("A", 6, 0, 2))
  const calls = []
  const limited = async frame => {
    calls.push(frame)
    throw new RelayError("rate_limited", "slow", 17)
  }
  const denied = rejected(readWindow(loader, "more", limited), "rate_limited")
  await flush()
  t.mock.timers.tick(17)
  await flush()
  assert.equal(calls.length, 1)
  for (const delay of [25, 42]) {
    t.mock.timers.tick(delay)
    await flush()
  }
  await denied
  assert.deepEqual(calls.map(frame => frame.cursor), ["A.2", "A.2", "A.2"])
  const cancelled = assert.rejects(readWindow(loader, "more", limited), { name: "AbortError" })
  await flush()
  loader.interrupt()
  await cancelled
  t.mock.timers.tick(10_000)
  await flush()
  assert.equal(calls.length, 4)
  const resumes = readWindow(loader, "more", async frame => {
    if (calls.length === 4) return limited(frame)
    return page("A", 6, 2, 2)
  })
  await flush()
  t.mock.timers.tick(42)
  assert.equal((await resumes).sessions.length, 4)
  await rejected(readWindow(loader, "more", async () => { throw new RelayError("rate_limited", "slow") }), "rate_limited")
  await rejected(readWindow(loader, "more", async () => { throw new RelayError("offline", "offline", 10) }), "offline")
})

test("only boolean command acks on their original target can settle success", async () => {
  const ch = new CommandChannel()
  const ws = socket()
  ch.attach(ws, () => ({ deviceId: "d", accountId: "a" }))
  for (const ack of [
    { ok: "false" }, { ok: 1 }, { ok: true, room: "wrong" },
    { ok: true, deviceId: "other" }, { ok: true, notForwarded: true },
  ]) {
    const task = ch.command("chat", "prompt", { message: "check" })
    ch.ack({ id: ws.sent.at(-1).id, ...ack })
    await rejected(task, "result_unknown")
  }
  const read = ch.deviceCommand("one", "get_file", {}, 1_000, "lost")
  const id = ws.sent.at(-1).id
  assert.equal(ch.accepted(id, 2_000, { deviceId: "two" }), false)
  ch.ack({ id, deviceId: "two", ok: true })
  await rejected(read, "invalid_response")
  const malformed = {}
  malformed.self = malformed
  await rejected(ch.raw(malformed), "bad_args")
  await rejected(ch.command("chat", "prompt", malformed), "bad_args")
  await rejected(ch.deviceCommand("one", "new_session", malformed, 40, "lost"), "bad_args")
  assert.equal(ch.size, 0)
})

test("interrupted writes stay uncertain unless the relay proves the message was never forwarded", async () => {
  const channel = new CommandChannel()
  const initial = socket()
  channel.attach(initial)
  channel.connected("same", true)
  const device = channel.deviceCommand("d", "harness_start", {}, 1_000, "lost")
  channel.accepted(initial.sent.at(-1).id, 300)
  const read = channel.deviceCommand("d", "get_settings", {}, 1_000, "lost")
  const raw = channel.raw({ type: "device_revoke", deviceId: "d" })
  const prompt = channel.command("chat", "prompt", { cid: "once" })
  const id = initial.sent.at(-1).id
  const update = channel.command("chat", "settings_set", {})
  channel.disconnected()
  assert.equal(channel.ack({ id, ok: true }), false)
  assert.equal(channel.accepted(id, 999), false)
  await Promise.all([rejected(device, "result_unknown"), rejected(read, "offline"), rejected(raw, "result_unknown")])
  const next = socket()
  channel.attach(next)
  channel.connected("same", true)
  assert.deepEqual(next.sent.map(frame => frame.command), ["prompt", "settings_set"])
  assert.ok(next.sent.every(frame => frame.lookupOnly))
  channel.ack({ id, ok: false, code: "offline" })
  channel.error({ id: next.sent[1].id, code: "rate_limited", message: "declined" })
  await Promise.all([rejected(prompt, "result_unknown"), rejected(update, "result_unknown")])
  assert.equal(channel.size, 0)
})

test("repeated short reconnects cannot keep an unaccepted write alive indefinitely", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const channel = new CommandChannel({ acceptTimeoutMs: 250, graceMs: 60 })
  channel.attach(socket())
  channel.connected("same", true)
  const pending = rejected(channel.command("chat", "prompt", { cid: "once" }), "result_unknown")
  for (let i = 0; i < 3; i++) {
    channel.disconnected()
    t.mock.timers.tick(15)
    const again = socket()
    channel.attach(again)
    channel.connected("same", true)
    assert.equal(again.sent[0].lookupOnly, true)
  }
  t.mock.timers.tick(16)
  await pending
  assert.equal(channel.size, 0)
})

function sttSnapshot(name, stamp) {
  return {
    ok: true, configured: true, activeProviderId: "one", updatedAt: stamp, providers: [{
      id: "one", name, protocol: "openai_whisper", model: "model", baseUrl: "https://example.invalid",
      builtin: false, hasApiKey: true, models: ["model"], apiKey: "must never be cached",
    }],
  }
}
const response = value => new Response(JSON.stringify(value))
const scope = name => ({ relayUrl: "ws://127.0.0.1:7013/", token: "fixture-" + name })

test("shared STT GET resolves to a newer save even if the old transport ignores abort and returns later", async t => {
  const params = scope("save")
  const received = []
  const stop = subscribeSttConfigChange(config => received.push(config), params)
  t.after(stop)
  const stale = Promise.withResolvers()
  let reads = 0, active
  const fetchImpl = (_url, options) => {
    assert.equal(options.redirect, "error")
    if (options.method === "GET") {
      reads++
      active = options.signal
      return stale.promise
    }
    return response(sttSnapshot("edited", 200))
  }
  const ctrl = new AbortController()
  const one = fetchSttConfig({ ...params, fetchImpl, signal: ctrl.signal })
  const two = fetchSttConfig({ ...params, fetchImpl })
  assert.equal(reads, 1)
  ctrl.abort()
  await assert.rejects(one, { name: "AbortError" })
  assert.equal(active.aborted, false)
  const latest = await saveSttConfig({ ...params, fetchImpl, activeProviderId: "one" })
  assert.equal(await two, latest)
  assert.equal(active.aborted, true)
  assert.equal("apiKey" in latest.providers[0], false)
  stale.resolve(response(sttSnapshot("old", 100)))
  await flush()
  assert.equal(readCachedSttConfig(params), latest)
  assert.deepEqual(received, [latest])
  assert.equal(readCachedSttConfig(scope("other")), null)
  stop()
  assert.equal(readCachedSttConfig(params), null, "retire cached credentials with the last subscriber")
})

test("speech reads are scoped by endpoint and viewer, cancel when the last listener leaves, and recover after cancellation", async t => {
  const params = scope("cancel")
  const pending = []
  const fetchImpl = (_url, options) => {
    const task = Promise.withResolvers()
    pending.push({ ...task, signal: options.signal })
    return task.promise
  }
  const received = []
  t.after(subscribeSttConfigChange(config => received.push(config), params))
  const ctrl = new AbortController()
  const read = fetchSttConfig({ ...params, fetchImpl, signal: ctrl.signal })
  const other = fetchSttConfig({ ...scope("second"), fetchImpl })
  const anotherServer = fetchSttConfig({ ...params, relayUrl: "ws://127.0.0.1:7014/", fetchImpl })
  assert.equal(pending.length, 3)
  ctrl.abort()
  await assert.rejects(read, { name: "AbortError" })
  assert.ok(pending[0].signal.aborted)
  for (const item of pending) item.resolve(response(sttSnapshot("foreign", 5)))
  await Promise.all([other, anotherServer])
  assert.deepEqual(received, [])
  const again = await fetchSttConfig({ ...params, fetchImpl: () => response(sttSnapshot("fresh", 10)) })
  assert.deepEqual(received, [again])
  const deletion = await deleteSttProvider({ ...params, id: "one", fetchImpl: () => response({ ok: true, providers: [], updatedAt: 11 }) })
  assert.equal(deletion.providers.length, 0)
  assert.equal(readCachedSttConfig(params), deletion)
})

test("speech config rejects malformed success responses, stale writes, and post-abort admin fallback", async () => {
  const params = scope("bad-data")
  const first = Promise.withResolvers()
  const old = saveSttConfig({ ...params, fetchImpl: () => first.promise })
  const latest = await saveSttConfig({ ...params, fetchImpl: () => response(sttSnapshot("new", 30)) })
  first.resolve(response(sttSnapshot("old", 10)))
  assert.equal(await old, latest)
  for (const data of ["<html>proxy failure</html>", "null", "[]", "{}", '{"providers":[null]}', '{"ok":"false","providers":[]}']) {
    await assert.rejects(fetchSttConfig({ ...params, fetchImpl: () => new Response(data) }), /Incomplete server response/)
    assert.equal(readCachedSttConfig(params), latest)
  }
  const controller = new AbortController()
  let attempts = 0
  await assert.rejects(saveSttConfig({
    ...params, adminToken: "fake-admin", signal: controller.signal,
    fetchImpl: () => {
      attempts++
      controller.abort()
      return new Response("", { status: 401 })
    },
  }), { name: "AbortError" })
  assert.equal(attempts, 1)
  await assert.rejects(testSttProvider({ ...params, fetchImpl: () => response({ ok: true }) }), /Incomplete server response/)
  await assert.rejects(transcribeAudioViaRelay({
    ...params, audio: new Uint8Array(0), fetchImpl: () => response({ ok: true, text: ["not text"] }),
  }), /Incomplete server response/)
})

test("shared device libraries resolve every copied session in linear work and keep all rows on the first live owner", () => {
  let count = 0
  const rows = Array.from({ length: 4_000 }, (_, i) => {
    const id = "session-" + i
    return ["first", "second", "third"].map(deviceId => ({
      id, deviceId, openable: true,
      get online() { count++; return deviceId !== "first" && i % 2 === 0 },
    }))
  }).flat()
  let accessed = 0
  const observed = new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        assert.ok(++accessed <= rows.length * 4, "avoid rescanning the entire table for every contested id")
      }
      return Reflect.get(target, key, receiver)
    },
  })
  const selected = attributeSessionsAcrossDevices(observed)
  assert.equal(selected.length, 4_000)
  assert.ok(selected.every((row, i) => row.deviceId === (i % 2 === 0 ? "second" : "first")))
  assert.ok(count < 3 * rows.length)
})
function previewFixture(caps = ["session.preview", "session.preview-status"]) {
  const server = { proto: 4, caps }
  const ws = socket()
  const screens = [], stored = []
  const preview = new SessionPreview(view => screens.push(view))
  const watch = (deviceId = "a", socket = ws, current = () => true) =>
    preview.watch(socket, server, { deviceId, sessionId: "shared" }, current)
  const archive = (payload, decrypt = () => assert.fail("unexpected decryption"), socket = ws, current = () => true) =>
    preview.archive(socket, server, { type: "session_archive", ...payload }, current, decrypt, (deviceId, session) => stored.push({ deviceId, session }))
  const status = () => screens.at(-1)?.status ?? null
  return { server, ws, watch, preview, screens, stored, archive, status }
}
const emptyFile = { id: "shared", messages: [] }
const sealedFile = { ...emptyFile, enc: 1, ct: "fixture" }

test("preview IDs require both capabilities, keep old subscription frames and preserve legacy push caches", async () => {
  for (const caps of [[], ["session.preview-status"], ["session.preview"]]) {
    const { ws, watch, archive, stored, screens } = previewFixture(caps)
    const stop = watch()
    await archive({ deviceId: "b", session: emptyFile })
    stop()
    assert.deepEqual(stored, [{ deviceId: "b", session: emptyFile }])
    assert.deepEqual(screens, [])
    assert.deepEqual(ws.sent, caps.includes("session.preview")
      ? [{ type: "session_preview", deviceId: "a", sessionId: "shared" }, { type: "session_preview" }]
      : [])
  }
})

test("preview errors are local, retry is read-only, cancellation carries the latest ID and an empty file completes", async () => {
  const { ws, watch, preview, status, stored, archive } = previewFixture()
  const stop = watch()
  const first = ws.sent[0]
  assert.match(first.id, /^[a-zA-Z0-9_-]{1,64}$/)
  assert.equal(first.sessionId, "shared")
  assert.deepEqual(status(), { state: "loading" })
  assert.equal(preview.handle(ws, { type: "error", id: "q12_else", code: "rate_limited" }), false)
  assert.equal(preview.handle(ws, { type: "error", id: first.id, code: "rate_limited" }), true)
  assert.deepEqual(status(), { state: "unavailable", code: "rate_limited" })
  preview.retry("wrong", "shared")
  assert.equal(ws.sent.length, 1)
  preview.retry("a", "shared")
  preview.retry("a", "shared")
  assert.equal(ws.sent.length, 2)
  const second = ws.sent.at(-1)
  assert.notEqual(second.id, first.id)
  assert.equal(preview.handle(ws, { type: "error", id: first.id, code: "payload_too_large" }), true)
  assert.deepEqual(status(), { state: "loading" })
  await archive({ id: first.id, deviceId: "a", session: emptyFile })
  await archive({ id: second.id, deviceId: "b", session: emptyFile })
  await archive({ id: second.id, deviceId: "a", session: { ...emptyFile, id: "other" } })
  await archive({ deviceId: "a", session: emptyFile })
  assert.equal(stored.length, 0)
  await archive({ id: second.id, deviceId: "a", session: emptyFile })
  assert.equal(status(), null)
  assert.equal(stored.length, 1)
  assert.deepEqual(archiveView(stored[0].session).items, [])
  stop()
  assert.deepEqual(ws.sent.at(-1), { type: "session_preview", id: second.id })
  assert.ok(ws.sent.every(frame => frame.type === "session_preview"), "retry and cancellation cannot start a model")
  preview.retry("a", "shared")
  assert.equal(ws.sent.length, 3)
})

test("preview watches reject wrong devices, sessions, sockets and delayed reads across A → B → A", async () => {
  const { ws, watch, preview, archive, stored, status } = previewFixture()
  const endFirst = watch()
  const first = ws.sent[0]
  const statusFrame = { ...first, type: "session_preview_status", state: "unavailable", code: "not_found" }
  preview.handle(ws, { ...statusFrame, deviceId: "other" })
  preview.handle(ws, { ...statusFrame, sessionId: "other" })
  preview.handle(socket(), statusFrame)
  assert.deepEqual(status(), { state: "loading" })
  const gate = Promise.withResolvers()
  const pending = archive({ id: first.id, deviceId: "a", session: sealedFile }, () => gate.promise)
  watch("b")
  const second = ws.sent.at(-1)
  endFirst()
  assert.equal(ws.sent.at(-1), second, "old cleanup must not cancel a newer selection")
  await archive({ id: second.id, deviceId: "b", session: emptyFile })
  assert.equal(status(), null)
  const after = socket()
  const close = watch("a", after)
  const third = after.sent.at(-1)
  preview.handle(ws, { ...statusFrame, id: third.id })
  await archive({ id: third.id, deviceId: "a", session: emptyFile }, undefined, ws)
  await archive({ id: first.id, deviceId: "a", session: emptyFile }, undefined, after)
  gate.resolve(emptyFile)
  await pending
  assert.deepEqual(stored, [{ deviceId: "b", session: emptyFile }])
  assert.deepEqual(status(), { state: "loading" })
  preview.handle(after, { ...statusFrame, id: third.id, code: "device_offline" })
  assert.deepEqual(status(), { state: "unavailable", code: "device_offline" })
  preview.handle(after, { ...statusFrame, id: third.id, state: "loading" })
  assert.deepEqual(status(), { state: "loading" })
  await archive({ id: third.id, deviceId: "a", session: emptyFile }, undefined, after)
  assert.equal(status(), null)
  after.readyState = 3
  close()
  assert.equal(after.sent.length, 1, "a retired socket gets no cancellation write")
})

test("preview decryption retires on a newer frame, a purge, a changed selection or socket teardown", async () => {
  for (const reason of ["replaced", "purged", "selection", "socket", "unavailable", "malformed"]) {
    const { preview, ws, watch, archive, stored, status } = previewFixture()
    let selected = true, connected = true
    watch("a", ws, () => selected)
    const request = ws.sent[0]
    const gate = Promise.withResolvers()
    const body = { deviceId: "a", id: request.id }
    const pending = archive({ ...body, session: sealedFile }, () => gate.promise, ws, () => connected)
    if (reason === "purged") preview.forget("a", ["shared"])
    if (reason === "selection") selected = false
    if (reason === "socket") connected = false
    if (reason === "unavailable") preview.handle(ws, { ...request, type: "session_preview_status", state: "unavailable", code: "timeout" })
    if (reason === "malformed") await archive({ ...body, session: { id: "shared", messages: [null] } })
    if (reason === "replaced") await archive({ ...body, session: { ...emptyFile, name: "newer" } })
    gate.resolve({ ...emptyFile, name: "stale" })
    await pending
    assert.deepEqual(stored.map(row => row.session.name), reason === "replaced" ? ["newer"] : [])
    if (reason === "unavailable") assert.deepEqual(status(), { state: "unavailable", code: "timeout" })
    if (reason === "malformed") assert.deepEqual(status(), { state: "unavailable", code: "server_error" })
  }
})

test("preview transport and crypto failures are visible and stale body replies cannot complete a retry", async () => {
  const { preview, ws, watch, status, archive, stored } = previewFixture()
  const send = ws.send
  ws.send = () => { throw new Error("gone") }
  watch()
  assert.deepEqual(status(), { state: "unavailable", code: "device_offline" })
  ws.send = send
  preview.retry("a", "shared")
  const id = ws.sent[0].id
  await archive({ deviceId: "a", id, session: sealedFile }, async () => null)
  assert.deepEqual(status(), { state: "unavailable", code: "crypto_required" })
  preview.retry("a", "shared")
  preview.handle(ws, { type: "error", id: ws.sent[1].id, code: "payload_too_large" })
  await archive({ deviceId: "a", id, session: emptyFile })
  assert.equal(stored.length, 0)
  assert.deepEqual(status(), { state: "unavailable", code: "payload_too_large" })
})

test("selected unloaded metadata follows the latest matching device without erasing a manual rename on sparse or older rows", () => {
  const selected = {
    id: "shared", deviceId: "left", title: "Notebook 1", updatedAt: 20, cwd: "/old",
    path: "/old/file", messageCount: 1, firstMessage: "old first message",
  }
  const edited = {
    id: "shared", name: "Updated title", updatedAt: 30, cwd: "/moved", path: "/moved/file",
    messageCount: 4, firstMessage: "current first message", lastThinkingLevel: "medium",
  }
  const foreign = { ...edited, name: "Other owner" }
  const result = resolveLazySessionWithCache(selected, { left: [edited], right: [foreign] })
  assert.equal(result.title, "Updated title")
  assert.equal(lazyRoomFromRow(result).name, "Updated title")
  assert.equal(result.cwd, "/moved")
  assert.equal(result.path, "/moved/file")
  assert.equal(result.firstMessage, "current first message")
  assert.equal(result.messageCount, 4)
  assert.equal(resolveLazySessionWithCache(result, { left: [edited] }), result, "no second render for an unchanged selection")
  assert.equal(resolveLazySessionWithCache(result, { right: [foreign] }), result)
  assert.equal(resolveLazySessionWithCache(result, { left: [{ ...foreign, clearedAt: 6 }] }), result)
  const renamed = { ...result, title: "My new name", updatedAt: 50 }
  const stale = resolveLazySessionWithCache(renamed, { left: [edited] })
  assert.equal(stale.title, "My new name")
  const sparse = resolveLazySessionWithCache(renamed, {
    left: [{ id: selected.id, name: "   ", path: "", cwd: "", firstMessage: "", updatedAt: 60 }],
  })
  assert.equal(sparse.title, "My new name")
  assert.equal(sparse.path, "/moved/file")
  assert.equal(sparse.cwd, "/moved")
  const first = { ...selected, title: "old first message" }
  const derived = resolveLazySessionWithCache(first, { left: [{ ...edited, name: "" }] })
  assert.equal(derived.title, "current first message")
  assert.equal(lazyRoomFromRow(derived).name, null, "derived titles remain distinguishable from manual names")
})

function changeSet(baseCount, total, removed, upsert, loaded = total) {
  return {
    type: "session_list", deviceId: "d", revision: "B", total, truncated: loaded < total,
    nextCursor: loaded < total ? "B." + loaded : null,
    changes: { baseRevision: "A", baseCount, removed, upsert },
  }
}

function refreshChanged(loader, send) {
  return readWindow(loader, "refresh", send, true, "d", true)
}

test("real relay and client apply a one-row edit, recover a broken reply and restore a purged session without stale content", async t => {
  const fixture = await openDataRelay()
  t.after(fixture.close)
  const rows = sessionRows(431)
  fixture.populate(rows, 0, "d")
  const viewer = await fixture.connect(["session.pages", "session.changes"])
  assert.equal(sessionChangesEnabled(viewer.auth), true)
  const loader = new SessionPageLoader()
  const queries = new RelayQueries()
  const channel = new CommandChannel()
  const requests = []
  let corrupt = false
  const ws = {
    get readyState() { return viewer.socket.readyState },
    send(data) { requests.push(JSON.parse(data)); viewer.socket.send(data) },
  }
  const send = (frame, signal) => queries.send(ws, channel, frame, signal)
  viewer.socket.on("message", data => {
    const msg = JSON.parse(data)
    if (!queries.has(msg.id)) return
    if (corrupt && msg.changes) {
      corrupt = false
      msg.changes.baseCount++
    }
    const error = msg.type === "error" ? new RelayError(msg.code, msg.message, msg.retryAfterMs) : null
    queries.settle(msg.id, msg, error)
  })
  let prior = await refreshChanged(loader, send)
  while (prior.truncated) prior = await readWindow(loader, "more", send, true, "d", true)
  assert.equal(requests.length, 5)
  assert.ok(requests.every(frame => !("loaded" in frame)))
  // Hiding an entry locally does not change the number of cached wire rows.
  assert.equal(prior.sessions.filter(row => row.id !== rows[2].id).length, 430)
  const last = rows.at(-1)
  const update = (name, at, preview) => {
    const applied = fixture.relay.index.applyManifest("admin", "d", {
      updatedAt: at, sessions: [{ ...last, name, updatedAt: at, firstMessage: preview }],
    })
    assert.equal(applied.ok, true)
  }
  update("Renamed", 200001, { enc: 1, ct: "fixture" })
  const changed = await refreshChanged(loader, send)
  assert.equal(requests.length, 6)
  assert.equal(requests.at(-1).loaded, 431)
  assert.equal(requests.at(-1).ifRevision, prior.page.revision)
  assert.equal(changed.sessions.length, 431)
  assert.equal(changed.sessions[0].id, last.id)
  assert.equal(changed.sessions[0].firstMessageEnc, "fixture")
  assert.equal(changed.sessions[0].firstMessage, "")
  assert.equal(changed.sessions[0].name, "Renamed")
  assert.ok(changed.sessions.slice(1).every((item, i) => item === prior.sessions[i]))
  assert.equal(prior.sessions.at(-1).name, last.name, "the prior window remained immutable")
  assert.equal(await refreshChanged(loader, send), changed)
  assert.equal(requests.length, 7)

  update("Rebuilt", 200002, "updated preview")
  corrupt = true
  const rebuilt = await refreshChanged(loader, send)
  assert.equal(corrupt, false)
  assert.equal(requests.length, 13, "one faulty delta and five clean pages")
  assert.ok(requests.slice(-5).every(frame => !("ifRevision" in frame) && !("loaded" in frame)))
  const selected = { id: last.id, deviceId: "d", updatedAt: last.updatedAt, title: last.name }
  assert.equal(resolveLazySessionWithCache(selected, { d: rebuilt.sessions }).title, "Rebuilt")

  assert.equal(fixture.relay.index.forgetSession("admin", "d", last.id, 200003), true)
  loader.invalidate("d", [last.id])
  const removed = await refreshChanged(loader, send)
  assert.equal(requests.length, 14)
  assert.equal(requests.at(-1).loaded, 431)
  assert.equal(removed.sessions.some(item => item.id === last.id), false)
  update("Restored", 200004, "fresh preview")
  loader.invalidate("d", [last.id])
  const restored = await refreshChanged(loader, send)
  assert.equal(requests.length, 15)
  assert.equal(requests.at(-1).loaded, 430)
  assert.equal(restored.sessions[0].name, "Restored")
  assert.equal(restored.sessions[0].firstMessage, "fresh preview")
  assert.equal(restored.sessions[0].clearedAt, 200003)
  assert.deepEqual(loader.snapshot().d, { loaded: 431, total: 431, hasMore: false, loading: false, expanded: true })
  assert.equal(queries.size, 0)
})

test("a reconnect consumes pending library changes only for the device it actually refreshes", () => {
  const loader = new SessionPageLoader()
  assert.ok(loader.schedule("a"))
  assert.equal(loader.schedule("a"), false)
  assert.equal(loader.schedule("b"), false)
  const read = loader.begin("a", "ensure", true, true)
  assert.deepEqual(loader.takeScheduled(), ["b"])
  assert.ok(loader.schedule("a"))
  assert.deepEqual(loader.takeScheduled(), ["a"])
  assert.equal(loader.begin("a", "refresh", true, true), null)
  assert.equal(loader.finish(read), "refresh", "new edits while reading still get a trailing refresh")
  loader.schedule("a")
  loader.begin("b", "more", true, true) // no cached continuation, so no request
  loader.begin("c", "ensure", true, true)
  assert.deepEqual([...loader.interrupt()], ["a", "c"], "revalidate both scheduled and interrupted reads")
  assert.deepEqual(loader.takeScheduled(), [])
})

test("partial change sets reorder and replace rows at absolute positions, then continue with the new cursor", async () => {
  const loader = new SessionPageLoader()
  const first = await readWindow(loader, "ensure", async () => page("A", 7, 0, 4))
  const changed = await refreshChanged(loader, async () => changeSet(4, 8, ["s1", "s3"], [
    { index: 0, session: { id: "new" } },
    { index: 1, session: { id: "s2", name: "moved" } },
    { index: 3, session: { id: "s7" } },
  ], 4))
  assert.deepEqual(changed.sessions.map(row => row.id), ["new", "s2", "s0", "s7"])
  assert.equal(changed.sessions[2], first.sessions[0])
  assert.equal(changed.page.nextCursor, "B.4")
  const appended = await readWindow(loader, "more", async frame => {
    assert.deepEqual(frame, { type: "get_sessions", deviceId: "d", limit: 100, cursor: "B.4" })
    return page("B", 8, 4, 3)
  }, true, "d", true)
  assert.deepEqual(appended.sessions.map(row => row.id), ["new", "s2", "s0", "s7", "s4", "s5", "s6"])
})

test("complete and partial windows handle insertions, shrinkage and a transition to empty without synthetic rows", async () => {
  for (const [oldTotal, count, total, removed, inserted, expected] of [
    [3, 3, 4, [], [{ index: 3, session: { id: "last" } }], ["s0", "s1", "s2", "last"]],
    [5, 3, 2, ["s1"], [], ["s0", "s2"]],
    [5, 3, 8, [], [], ["s0", "s1", "s2"]],
    [2, 2, 0, ["s0", "s1"], [], []],
  ]) {
    const loader = new SessionPageLoader()
    await readWindow(loader, "ensure", async () => page("A", oldTotal, 0, count))
    const next = await refreshChanged(loader, async () => changeSet(count, total, removed, inserted, expected.length))
    assert.deepEqual(next.sessions.map(item => item.id), expected)
    assert.equal(next.truncated, expected.length < total)
    assert.equal(loader.snapshot().d.loaded, expected.length)
  }
})

test("malformed changes or a different device trigger one unconditional reload without mutating committed data", async () => {
  const a = { index: 0, session: { id: "s0", name: "update" } }
  const b = { index: 1, session: { id: "s1" } }
  const normal = changeSet(4, 4, [], [a])
  const variant = patch => ({ ...normal, changes: { ...normal.changes, ...patch } })
  for (const invalid of [
    { ...normal, deviceId: "other" }, { ...normal, changes: null },
    { ...normal, revision: "A" }, { ...normal, sessions: [] }, { ...normal, unchanged: true },
    { ...normal, total: 5 }, { ...normal, nextCursor: "wrong", truncated: true },
    variant({ baseRevision: "older" }), variant({ baseCount: 3 }), variant({ removed: ["unknown"] }),
    variant({ removed: ["s0"] }), variant({ removed: ["s1", "s1"] }),
    variant({ upsert: [b, a] }), variant({ upsert: [a, { ...b, index: 0 }] }),
    variant({ upsert: [a, { ...a, index: 1 }] }), variant({ upsert: [{ ...a, index: -1 }] }),
    variant({ upsert: [{ ...a, index: 4 }] }), variant({ upsert: [{ ...a, index: 0.5 }] }),
    variant({ upsert: [{ ...a, session: null }] }), variant({ upsert: [{ ...a, session: { id: "" } }] }),
    variant({ upsert: [{ ...a, session: { id: "s0", deviceId: "other" } }] }),
    variant({ upsert: [{ ...a, session: { id: "s0", deleted: true } }] }),
  ]) {
    const loader = new SessionPageLoader()
    const prior = await readWindow(loader, "ensure", async () => page("A", 4, 0, 4))
    const calls = []
    const recovered = await refreshChanged(loader, async frame => {
      calls.push(frame)
      if (calls.length === 1) return invalid
      assert.deepEqual(frame, { type: "get_sessions", deviceId: "d", limit: 100 })
      return page("C", 4, 0, 4)
    })
    assert.equal(calls.length, 2)
    assert.equal(recovered.page.revision, "C")
    assert.ok(prior.sessions.every(row => row.name === "A"))
  }
  const loader = new SessionPageLoader()
  const before = await readWindow(loader, "ensure", async () => page("A", 4, 0, 4))
  let count = 0
  await rejected(refreshChanged(loader, async () => {
    count++
    return variant({ baseRevision: "wrong" })
  }), "invalid_response")
  assert.equal(count, 2, "no recursive retries when a clean reload is bad too")
  assert.equal(await refreshChanged(loader, async frame => {
    assert.equal(frame.ifRevision, "A")
    return { ...page("A", 4, 0, 4), sessions: undefined, unchanged: true }
  }), before)
})

test("purge and restoration keep only IDs for correlation and forbid resurrection of a stale row", async () => {
  for (const action of ["removed", "restored", "unchanged", "omitted"]) {
    const loader = new SessionPageLoader()
    await readWindow(loader, "ensure", async () => page("A", 4, 0, 4))
    loader.invalidate("d", ["s1"])
    assert.equal(loader.snapshot().d.loaded, 3)
    if (action === "restored") loader.invalidate("d", ["s1"])
    let calls = 0
    const after = await refreshChanged(loader, async frame => {
      if (++calls === 2) {
        assert.equal(frame.ifRevision, undefined)
        return { ...page("C", 3, 0, 3), sessions: [{ id: "s0" }, { id: "s2" }, { id: "s3" }] }
      }
      assert.equal(frame.loaded, 4)
      if (action === "removed") return changeSet(4, 3, ["s1"], [])
      if (action === "restored") return changeSet(4, 4, [], [{ index: 1, session: { id: "s1", clearedAt: 15, name: "fresh" } }])
      if (action === "omitted") return changeSet(4, 3, [], [])
      return { ...page("A", 4, 0, 4), sessions: undefined, unchanged: true }
    })
    assert.equal(calls, action === "removed" || action === "restored" ? 1 : 2)
    assert.equal(after.sessions.find(row => row.id === "s1")?.name, action === "restored" ? "fresh" : undefined)
  }
})

test("session change negotiation keeps legacy, empty and ordinary page requests compatible", async () => {
  for (const caps of [[], ["session.changes"], ["session.pages"], ["session.pages", "session.changes"]]) {
    const negotiated = sessionChangesEnabled({ proto: 4, caps })
    assert.equal(negotiated, caps.length === 2)
  }
  const loader = new SessionPageLoader()
  await refreshChanged(loader, async () => page("A", 0, 0, 0))
  await refreshChanged(loader, async frame => {
    assert.equal(frame.ifRevision, "A")
    assert.equal("loaded" in frame, false)
    return page("B", 4, 0, 4)
  })
  await rejected(readWindow(loader, "refresh", async frame => {
    assert.deepEqual(frame, { type: "get_sessions", deviceId: "d", limit: 100, ifRevision: "B" })
    return { ...changeSet(4, 4, [], []), revision: "C" }
  }), "invalid_response")
  const ordinary = await refreshChanged(loader, async frame => {
    assert.equal(frame.loaded, 4)
    return page("D", 4, 0, 4)
  })
  assert.equal(ordinary.sessions.length, 4)
  assert.equal(ordinary.page.revision, "D")
})

test("only the last local usage reader withdraws the negotiated request, never a different device or a completed read", async () => {
  const { ws, queries, send, reply } = transport()
  queries.enableUsageCancel(ws)
  const a = new AbortController(), b = new AbortController()
  const request = { type: "usage_get", deviceId: "dev" }
  const one = send(request, a.signal), two = send(request, b.signal)
  assert.equal(ws.sent.length, 1)
  a.abort()
  await assert.rejects(one, { name: "AbortError" })
  assert.equal(ws.sent.length, 1)
  b.abort()
  await assert.rejects(two, { name: "AbortError" })
  const { id, requestId } = ws.sent[0]
  assert.deepEqual(ws.sent[1], { type: "usage_cancel", deviceId: "dev", requestId, id })
  assert.equal(queries.size, 0)
  const c = new AbortController()
  const normal = send(request, c.signal)
  reply(ws.sent[2], { type: "usage_snapshot", available: false, reason: "no_data" })
  await normal
  c.abort()
  assert.equal(ws.sent.length, 3)
})

test("page pacing is cancellable and cannot slow down a different socket", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const loader = new SessionPageLoader()
  let reads = 0
  const send = async frame => {
    reads++
    return { ...page("paced", 250, frame.cursor ? 100 : 0, 100), nextReadAfterMs: 1000 }
  }
  await readWindow(loader, "ensure", send)
  const inFlight = readWindow(loader, "more", send)
  assert.equal(reads, 1)
  loader.interrupt()
  await assert.rejects(inFlight, { name: "AbortError" })
  const resumed = readWindow(loader, "more", send)
  assert.equal(reads, 2)
  await resumed
  t.mock.timers.tick(2000)
  assert.equal(reads, 2)
})

test("index matches have a distinct envelope, bounded results and cancellable reader", async () => {
  const { send, ws, reply, queries } = transport()
  const base = { type: "session_matches", deviceId: "pc", revision: "a", truncated: false, nextCursor: null, sessions: [{ id: "one" }] }
  const start = () => readSessionMatches(send, "pc", "find", "a.100", new AbortController().signal)
  for (const wrong of [
    { type: "session_list" }, { revision: "" }, { truncated: true }, { deviceId: "laptop" },
    { nextCursor: "a.100", truncated: true }, { nextCursor: "x" }, { sessions: [{ id: "x" }, { id: "x" }] },
    { sessions: [{ id: "x", deviceId: "other" }] }, { sessions: sessionRows(41) }, { changes: {} },
  ]) {
    const task = start()
    const request = ws.sent.at(-1)
    assert.equal(request.type, "search_sessions")
    assert.equal(request.cursor, "a.100")
    reply(request, { ...base, ...wrong })
    await rejected(task, "invalid_response")
    assert.equal(queries.size, 0)
  }
  const signal = new AbortController()
  const obsolete = readSessionMatches(send, "pc", "find", "a.100", signal.signal)
  const request = ws.sent.at(-1)
  signal.abort()
  await assert.rejects(obsolete, { name: "AbortError" })
  reply(request, base)
  assert.equal(queries.size, 0)
  const next = start()
  queries.settle(ws.sent.at(-1).id, null, new RelayError("stale_cursor", "changed"))
  await flush()
  assert.equal(ws.sent.at(-1).cursor, undefined)
  reply(ws.sent.at(-1), { ...base, revision: "b" })
  const result = await next
  assert.equal(result.restarted, true)
  assert.equal(result.sessions[0].id, "one")
  const fail = start()
  for (let i = 0; i < 2; i++) {
    queries.settle(ws.sent.at(-1).id, null, new RelayError("stale_cursor", "changed"))
    if (!i) await flush()
  }
  await rejected(fail, "stale_cursor")
  assert.equal(queries.size, 0)
})
