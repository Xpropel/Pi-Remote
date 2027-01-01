// UI relay connection/state correctness regressions (pure functions + static wiring; no browser):
//  - Stale snapshot guard: same-rev lower seq is ignored;
//  - Reconnect backoff resets only after auth_result.ok (not ws.onopen);
//  - Other-room turn-end seeds overwrite older entries by timestamp;
//  - archivesRef LRU cap + clear on logout.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { emptySync, eventStep, snapshotStep } from "../ui/src/relay/sync.ts"
import { ConnectionCycle } from "../ui/src/relay/connectionCycle.ts"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { accessUpdate, managementAccess, authorizeWrites } from "../ui/src/relay/adminAccess.ts"
import { emptyRoomTurnTracker, roomTurnEndsOf, seedRoomTurnEnds } from "../ui/src/relay/attention.ts"
import {
  SESSION_ARCHIVE_MAX_ENTRIES,
  rememberSessionArchive,
  selectedArchiveSession,
  touchSessionArchive,
} from "../ui/src/relay/sessionArchive.ts"
import { isViaTunnelHostname, TUNNEL_COPY } from "../ui/src/relay/devices.ts"

const relaySource = () => readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
const archiveOf = (id) => ({ id, messages: [{ id: `${id}-m1`, role: "user", text: "hi" }] })

test("stale snapshot guard: same rev lower seq ignored; equal/greater applies full; new rev or legacy applies full", () => {
  const sync = { room: "r", rev: "A", seq: 10 }
  assert.equal(snapshotStep(sync, { rev: "A", seq: 9 }).action, "ignore", "late stale snapshot must not rewind seq/content")
  assert.deepEqual(snapshotStep(sync, { rev: "A", seq: 9 }).next, sync)
  assert.equal(snapshotStep(sync, { rev: "A", seq: 10 }).action, "full", "same snapshot resent still resets full")
  assert.deepEqual(snapshotStep(sync, { rev: "A", seq: 10 }).next, { room: "r", rev: "A", seq: 10 })
  assert.equal(snapshotStep(sync, { rev: "B", seq: 3 }).action, "full", "rev change rebuilds from new snapshot")
  assert.deepEqual(snapshotStep(sync, { rev: "B", seq: 3 }).next, { room: "r", rev: "B", seq: 3 })
  // Legacy relay without rev or missing seq: accept full
  assert.equal(snapshotStep(emptySync("r"), { seq: 0 }).action, "full")
  assert.equal(snapshotStep({ room: "r", rev: null, seq: 8 }, { seq: 7 }).action, "full")
  assert.equal(snapshotStep(sync, { rev: "A" }).action, "full")
})

test("delta path unchanged: append/ignore/resync-since/resync-full semantics preserved", () => {
  const sync = { room: "r", rev: "A", seq: 10 }
  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 10, seq: 12 }).action, "append")
  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 5, seq: 9 }).action, "ignore")
  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 11, seq: 13 }).action, "resync-since")
  assert.equal(snapshotStep(sync, { delta: true, rev: "B", baseSeq: 10, seq: 12 }).action, "resync-full")
  assert.equal(eventStep({ room: "r", rev: "A", seq: 4 }, 5, "A").action, "apply")
})

const viewerParams = { ifAccountId: "A", ifBoot: "current" }
const viewerPolicy = { auth: "token", accountId: "A", requireAdminForCommands: false }
function directory(authorize = authorizeWrites(viewerPolicy, () => true, () => null, () => "temporary")) {
  const sent = []
  const ws = { readyState: 1, send(wire) { sent.push(JSON.parse(wire)) } }
  const client = new QueryClient()
  client.connect(ws, { acceptsFrame: () => true }, authorize)
  const read = (params = {}) => client.query("viewers.list", { ...viewerParams, ...params })
  const reply = (result, request = sent.at(-1)) =>
    client.receive(ws, { type: "result", id: request.id, op: "viewers.list", ...result })
  return { client, sent, read, reply }
}

test("viewer roster requires a current signed authority or one explicitly supplied credential", async () => {
  const active = { auth: "key", viewerId: "mine", accountId: "A", viewerAdmin: true, requireAdminForCommands: false }
  const identity = { registered: true, viewerId: "mine", accountId: "A", admin: true }
  const direct = { type: "query", op: "viewers.list", params: viewerParams }
  const bound = { ...direct, adminBy: "mine", adminSig: "test", adminTs: 12345, adminNonce: "generated" }
  const signed = frame => {
    const signer = { snapshot: () => identity, signAdminFrame: async () => frame }
    return authorizeWrites(active, () => true, () => signer, () => "temporary")
  }
  assert.equal(managementAccess(active, identity, ""), "signature")
  assert.equal(await signed(bound)(direct), bound)
  for (const frame of [direct, { ...bound, adminToken: "unused" }, { ...bound, adminBy: "other" },
    { ...bound, adminNonce: undefined }, { ...bound, adminTs: undefined }, { ...bound, adminSig: "" }]) {
    await assert.rejects(signed(frame)(direct), { code: "admin_required" })
  }
  const token = viewerPolicy
  const byToken = value => authorizeWrites(token, () => true, () => null, () => value)
  assert.equal(managementAccess(token, undefined, ""), "required")
  await assert.rejects(byToken("")(direct), { code: "admin_required" })
  await assert.rejects(byToken("temporary")(bound), { code: "admin_required" })
  await assert.rejects(byToken("temporary")({ ...direct, op: "roster.get" }), { code: "bad_args" })
  assert.deepEqual(await byToken(" temporary ")(direct), { ...direct, adminToken: "temporary" })
  assert.equal("adminToken" in direct, false)

  const change = patch => ({ type: "update", op: "viewer.access", data: { viewerId: "mine", accountId: "A", viewerAdmin: false, ...patch } })
  for (const patch of [{ accountId: "B" }, { viewerId: "other" }, { viewerAdmin: null }, { extra: true }]) {
    assert.equal(accessUpdate(active, change(patch)), null)
  }
  assert.equal(accessUpdate(token, change()), null)
  const demoted = accessUpdate(active, change())
  assert.equal(demoted.viewerAdmin, false)
  assert.equal(managementAccess(demoted, identity, "temporary"), "required", "a stale signer cannot fall through to a token")
  assert.equal(managementAccess(demoted, { ...identity, admin: false }, "temporary"), "token")

  let context = { ...active, requireAdminForCommands: true }
  const signer = { snapshot: () => identity, signAdminFrame: async frame => {
    context = { ...context, viewerAdmin: false }
    return { ...frame, ...bound }
  } }
  const submit = authorizeWrites(() => context, () => true, () => signer, () => "temporary")
  await assert.rejects(submit({ type: "mutation" }), { code: "closed" })
})

test("viewer reads share a wire request, preserve refusal codes and retire on grant changes", async () => {
  const { client, sent, read, reply } = directory()
  const first = read(), same = read()
  await Promise.resolve()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0], { type: "query", op: "viewers.list", id: sent[0].id, params: viewerParams, adminToken: "temporary" })
  const rejection = { ok: false, error: { code: "admin_required", message: "No access", retryable: false } }
  reply(rejection)
  await Promise.all([first, same].map(reader => assert.rejects(reader, { code: "admin_required" })))
  assert.equal(client.size, 0)
  const old = Array.from({ length: 8 }, (_, i) => read({ limit: i + 1 }))
  await Promise.resolve()
  assert.equal(sent.length, 5, "only four reads active")
  const late = sent.at(-1)
  client.retireViewerReads()
  await Promise.all(old.map(reader => assert.rejects(reader, { code: "closed" })))
  assert.equal(client.size, 0)
  assert.equal(sent.length, 5, "queued requests were never authorized")
  const fresh = read()
  await Promise.resolve()
  reply(rejection, late)
  assert.equal(client.size, 1)
  const data = { accountId: "A", boot: "current", revision: "a".repeat(32), viewers: [], offset: 0, total: 0, nextCursor: null }
  reply({ ok: true, data })
  assert.deepEqual(await fresh, data)
})

test("a pending viewer signature cannot send after its grant is withdrawn", async () => {
  let finish
  const { client, sent, read } = directory(request => new Promise(resolve => {
    finish = () => resolve({ ...request, adminToken: "temporary" })
  }))
  const pending = read()
  client.retireViewerReads()
  finish()
  await assert.rejects(pending, { code: "closed" })
  assert.equal(client.size, 0)
  assert.deepEqual(sent, [])
})

function cycleFixture(t) {
  const previous = globalThis.window
  const cycle = new ConnectionCycle()
  const events = [], timers = new Map()
  globalThis.window = {
    navigator: { onLine: true },
    // Force timer ID reuse so stale callbacks cannot rely on the handle.
    setTimeout(fn, ms) {
      assert.equal(timers.size, 0)
      timers.set(1, { ms, run() { if (timers.get(1) === this) timers.delete(1); fn() } })
      return 1
    },
    clearTimeout(id) { timers.delete(id) },
  }
  t.after(() => {
    cycle.stop()
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  t.mock.method(Date, "now", () => 1234)
  const start = () => {
    const socket = {
      onopen() {}, onmessage() {}, readyState: WebSocket.CONNECTING,
      close() {
        events.push("closed")
        this.readyState = WebSocket.CLOSED
        this.onclose?.()
      },
    }
    cycle.bind(socket, () => false, () => events.push("release"), offline => events.push(offline ? "offline" : "retry"))
    return socket
  }
  return { cycle, events, timers, start }
}

test("foreground changes preserve backoff until the current socket completes authentication", t => {
  const { cycle, start, events, timers } = cycleFixture(t)
  let dialed = 0
  for (const [index, delay] of [1000, 2000, 4000, 8000, 16000, 20000, 20000].entries()) {
    const socket = start()
    assert.equal(cycle.mayReconnect(true, true), false)
    assert.equal(cycle.schedule(() => assert.fail()), undefined)
    const lateTimeout = timers.get(1)
    socket.readyState = WebSocket.OPEN
    assert.equal(cycle.mayReconnect(false, true), false)
    assert.equal(cycle.mayReconnect(true, false), true)
    const closed = socket.onclose
    socket.close()
    closed()
    assert.equal(socket.onmessage, null)
    assert.equal(socket.onopen, null)
    assert.deepEqual(events.splice(0), ["closed", "release", "retry"])
    assert.deepEqual(cycle.schedule(() => dialed++), { at: 1234 + delay, attempt: index + 1 })
    assert.equal(cycle.schedule(() => assert.fail()), undefined)
    assert.equal(cycle.mayReconnect(false, false), false)
    assert.equal(cycle.mayReconnect(false, true), true)
    assert.equal(cycle.confirm(socket), false)
    lateTimeout.run()
    assert.equal(timers.get(1).ms, delay)
    timers.get(1).run()
    assert.equal(dialed, index + 1)
  }
  const current = start()
  const staleWatch = timers.get(1)
  current.readyState = WebSocket.OPEN
  assert(cycle.confirm(current))
  assert.equal(timers.size, 0)
  staleWatch.run()
  assert.equal(current.readyState, WebSocket.OPEN)
  current.close()
  assert.deepEqual(cycle.schedule(() => dialed++), { at: 2234, attempt: 1 })
})

test("manual retry, offline suspension and logout permanently retire pending callbacks", t => {
  const { cycle, start, events, timers } = cycleFixture(t)
  const failed = () => assert.fail("superseded attempt dialed")
  cycle.schedule(failed)
  const replaced = timers.get(1)
  const first = start()
  replaced.run()
  const oldClose = first.onclose
  cycle.suspend()
  assert.equal(first.onmessage, null)
  assert.deepEqual(events.splice(0), ["release", "offline", "closed"])
  assert.equal(timers.size, 0)
  assert.equal(cycle.mayReconnect(false, false), true)
  const current = start()
  oldClose()
  assert.equal(cycle.confirm(first), false)
  assert.equal(timers.get(1).ms, 12000)
  assert.equal(current.readyState, WebSocket.CONNECTING)
  cycle.retire()
  assert.deepEqual(events.splice(0), ["release", "closed"])
  assert.equal(cycle.schedule(failed).attempt, 2)
  const offline = timers.get(1)
  cycle.suspend()
  offline.run()
  assert.equal(timers.size, 0)
  assert.equal(cycle.schedule(failed).attempt, 3)
  const signedOut = timers.get(1)
  cycle.stop()
  const next = start()
  signedOut.run()
  next.close()
  assert.deepEqual(cycle.schedule(failed), { at: 2234, attempt: 1 })
  cycle.stop()
  assert.equal(timers.size, 0)
})

test("stale full snapshot does not set snapshotPending: ignore decision runs before pending flag", () => {
  const relay = relaySource()
  // Phase 3 extracted the snapshot bookkeeping into processSnapshotFrame
  // (shared by the synchronous plaintext path and the async decrypt
  // chain); the ordering invariant lives there now.
  const at = relay.indexOf("const processSnapshotFrame")
  const branch = relay.slice(at, relay.indexOf("const processRoomEventFrame", at))
  const stepAt = branch.indexOf("snapshotStep(syncRef.current, msg)")
  const ignoreAt = branch.indexOf('if (step.action === "ignore") return')
  const pendingAt = branch.indexOf("setSnapshotPending(true)")
  assert.ok(stepAt >= 0 && ignoreAt > stepAt && pendingAt > ignoreAt, "order: step -> ignore -> pending")
})

test("other-room turn-end seed: newer timestamp overwrites older entry", () => {
  let tracker = emptyRoomTurnTracker()
  tracker = seedRoomTurnEnds(tracker, [{ roomId: "r1", kind: "done", at: 1000 }], "current")
  assert.equal(roomTurnEndsOf(tracker)[0].error, false)

  // Second turn finished with error while disconnected: newer seed must overwrite
  const later = seedRoomTurnEnds(tracker, [{ roomId: "r1", kind: "error", at: 2000 }], "current")
  assert.notEqual(later, tracker, "overwrite returns new reference so reducers re-render")
  assert.equal(roomTurnEndsOf(later).length, 1)
  assert.equal(roomTurnEndsOf(later)[0].error, true)
  assert.equal(roomTurnEndsOf(later)[0].at, 2000)

  // Older or equal timestamps do not overwrite
  assert.equal(seedRoomTurnEnds(later, [{ roomId: "r1", kind: "done", at: 1500 }], "current"), later)
  assert.equal(seedRoomTurnEnds(later, [{ roomId: "r1", kind: "done", at: 2000 }], "current"), later)

  // Current room skipped; no-op keeps reference; new room seeds even at at=0
  assert.equal(seedRoomTurnEnds(later, [{ roomId: "current", kind: "done", at: 3000 }], "current"), later)
  assert.equal(seedRoomTurnEnds(later, [{ roomId: "r1", kind: "done", at: 900 }], "current"), later)
  const fresh = seedRoomTurnEnds(later, [{ roomId: "r2", kind: "done", at: 0 }], "current")
  assert.notEqual(fresh, later)
  assert.equal(roomTurnEndsOf(fresh).length, 2)
})

test("session archive LRU cache: evicts oldest, touch refreshes position, overwrite keeps size", () => {
  assert.equal(SESSION_ARCHIVE_MAX_ENTRIES, 32)
  const map = new Map()
  for (let i = 0; i < 5; i += 1) rememberSessionArchive(map, `dev\\ns${i}`, archiveOf(`s${i}`), 3)
  assert.deepEqual([...map.keys()], ["dev\\ns2", "dev\\ns3", "dev\\ns4"], "keeps latest 3")
  assert.equal(map.has("dev\\ns0"), false)

  // Touch s2 -> moves to end; inserting s5 evicts s3
  assert.equal(touchSessionArchive(map, "dev\\ns2")?.id, "s2")
  rememberSessionArchive(map, "dev\\ns5", archiveOf("s5"), 3)
  assert.deepEqual([...map.keys()], ["dev\\ns4", "dev\\ns2", "dev\\ns5"])
  assert.equal(touchSessionArchive(map, "dev\\nmissing"), undefined)

  // Overwriting existing key does not grow size
  rememberSessionArchive(map, "dev\\ns2", archiveOf("s2b"), 3)
  assert.equal(map.size, 3)
  assert.equal(map.get("dev\\ns2")?.id, "s2b")

  // Limit floored at 1 so 0 never empties cache completely
  rememberSessionArchive(map, "dev\\ns9", archiveOf("s9"), 0)
  assert.equal(map.size, 1)
  assert.equal(map.has("dev\\ns9"), true)
})

test("archive reads keep one immutable selection across unrelated updates and reject retired versions", () => {
  const a = { ...archiveOf("same"), clearedAt: 8 }
  const b = { ...archiveOf("same"), clearedAt: 8 }
  const index = new Map([["a\nsame", a], ["b\nsame", b]])
  const target = { id: "same", deviceId: "a", clearedAt: 8 }
  assert.equal(selectedArchiveSession(index, target, null), a)
  const next = new Map(index)
  next.set("c\nother", archiveOf("other"))
  assert.equal(selectedArchiveSession(next, target, { state: "loading" }), a)
  assert.equal(selectedArchiveSession(next, { ...target, deviceId: "b" }, null), b)
  assert.equal(selectedArchiveSession(next, { ...target, clearedAt: 9 }, null), undefined)
  assert.equal(selectedArchiveSession(next, null, null), undefined)
  assert.equal(selectedArchiveSession(next, target, { state: "unavailable", code: "device_offline" }), a)
  for (const code of ["not_found", "crypto_required", "invalid_response", "access_changed", "session_outside_root"]) {
    assert.equal(selectedArchiveSession(next, target, { state: "unavailable", code }), undefined)
  }
  assert.deepEqual([...next.keys()], ["a\nsame", "b\nsame", "c\nother"])
  next.clear()
  assert.equal(selectedArchiveSession(next, target, null), undefined)
})

test("wiring: session_archive uses LRU/touch/clear; branch reads invalidated on snapshot/room change", () => {
  const relay = relaySource()
  assert.match(relay, /rememberSessionArchive\(archivesRef\.current/, "writes go through LRU")
  assert.match(relay, /touchSessionArchive\(archivesRef\.current/, "reads refresh LRU position")
  assert.match(relay, /archivesRef\.current\.clear\(\)/, "logout clears archive cache")
  assert.match(relay, /generation: \+\+historyGenRef\.current/, "each full read creates a new lifetime")
  assert.ok((relay.match(/resetHistoryRead\(\)/g) || []).length >= 3, "clear, select and full snapshot invalidate the previous read")
  assert.match(relay, /await readBranchPage\(history\.room, input, runCommand\)/)
  assert.doesNotMatch(relay, /historyCacheRef|fetchHistoryWindow|discoverHistoryAnchor/, "no expanding reads or duplicate entry caches")
})

test("crypto gate order: snapshot keyInfo recorded before enc early return", () => {
  const relay = relaySource()
  const gateAt = relay.indexOf("const frameNeedsCrypto")
  assert.ok(gateAt > 0, "frameNeedsCrypto must exist")
  const gate = relay.slice(gateAt, relay.indexOf("const processEncSnapshot", gateAt))
  const extractAt = gate.indexOf("snapshotKeyInfoOf(msg)")
  const noteAt = gate.indexOf("noteRoomKeyInfo(roomId, keyInfo)")
  const earlyAt = gate.indexOf("if (entry?.enc) return true")
  assert.ok(extractAt >= 0, "gate extracts keyInfo via snapshotKeyInfoOf")
  assert.ok(noteAt > extractAt, "records keyInfo via noteRoomKeyInfo after extraction")
  assert.ok(earlyAt > noteAt, "recording must precede enc early return so roster-premarked rooms still get wrap")
  const noters = gate.match(/noteRoomKeyInfo\(/g) ?? []
  assert.equal(noters.length, 1, "single noteRoomKeyInfo recording point in gate")
})

test("logout clears viewer and admin together in memory, saved session and every tab sharing that login", async () => {
  const { LoginSession, SIGN_OUT_KEY } = await import("../ui/src/relay/loginSession.ts")
  const map = new Map()
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }
  const origin = "ws://127.0.0.1:7012/"
  const url = "ws://office.lan:7002/"
  const tab = new LoginSession(storage, origin)
  tab.begin(url, url)
  tab.accept(url, "test-viewer")
  tab.setAdmin("test-admin")
  const another = new LoginSession(storage, origin)
  assert.equal(tab.admin, "test-admin")
  assert.equal(another.admin, "")
  assert.ok(!JSON.stringify([...map]).includes("test-admin"))
  assert.equal(another.viewer, "test-viewer")
  tab.forget("test-viewer", true)
  assert.equal(another.signedOutElsewhere(map.get(SIGN_OUT_KEY)), true)
  assert.equal(tab.admin, "")
  assert.equal(tab.viewer, "")
  assert.ok(!JSON.stringify([...map]).includes("test-admin"))
  assert.ok(!JSON.stringify([...map]).includes("test-viewer"))
  assert.equal(new LoginSession(storage, origin).admin, "")
  const relay = relaySource()
  const start = relay.indexOf("const resetLogin = useCallback")
  const commands = relay.indexOf("useLoginCommands(account", start)
  assert.ok(start >= 0 && commands > start)
  const reset = relay.slice(start, commands)
  assert.match(reset, /setAdminToken\(""\)/)
  assert.match(reset, /\}, \[[^\]]*setAdminToken[^\]]*\]\)/)
  assert.match(reset, /const logout = useCallback\(\(\) => \{\s*forgetLogin\(tokenRef.current, true\)\s*resetLogin\(\)/)
  assert.match(reset, /usePeerLogout\(loginSession, resetLogin\)/)
})

test("tunnel detection: true only for hostnames ending with .trycloudflare.com (serverless mode §4.3)", () => {
  assert.equal(isViaTunnelHostname("abc-def.trycloudflare.com"), true, "quick tunnel URL matches")
  assert.equal(isViaTunnelHostname("ABC-DEF.trycloudflare.com"), true, "case-insensitive")
  assert.equal(isViaTunnelHostname("trycloudflare.com"), false, "bare apex domain excluded")
  assert.equal(isViaTunnelHostname("eviltrycloudflare.com"), false, "spoofed suffix excluded")
  assert.equal(isViaTunnelHostname("x.trycloudflare.com.evil.com"), false, "middle segment excluded")
  assert.equal(isViaTunnelHostname("192.168.1.10"), false, "LAN IP excluded")
  assert.equal(isViaTunnelHostname("pi-remote.upropel2.xyz"), false, "custom domain excluded")
  assert.equal(isViaTunnelHostname(""), false)
})

test("wiring: useRelay exposes isViaTunnel and PiApp renders TUNNEL_COPY.badge (serverless mode §4.3)", () => {
  const relay = relaySource()
  const account = readFileSync(new URL("../ui/src/relay/useRelayLogin.ts", import.meta.url), "utf8")
  assert.match(account, /isViaTunnelHostname\(location\.hostname\)/, "login checks location.hostname")
  assert.match(relay, /\n    isViaTunnel,\n/, "isViaTunnel included in useRelay return")
  const app = readFileSync(new URL("../ui/src/pi/PiApp.tsx", import.meta.url), "utf8")
  assert.match(app, /entry\.account\.isViaTunnel/, "the tunnel badge is present before and after connecting")
  assert.match(app, /TUNNEL_COPY\.badge/, "badge text comes from TUNNEL_COPY")
  assert.equal(TUNNEL_COPY.badge, "Connected through a Cloudflare tunnel")
  const fake = readFileSync(new URL("../ui/src/pi/dev/fakeRelay.ts", import.meta.url), "utf8")
  assert.match(fake, /isViaTunnel: false/, "fake relay includes isViaTunnel default")
})

async function setupSocketWatch(t, { online = true, throwsOnClose = false } = {}) {
  const { watchRelaySocket } = await import("../ui/src/relay/heartbeat.ts")
  const prev = globalThis.window
  const timers = new Map()
  const network = { onLine: online }
  globalThis.window = {
    navigator: network,
    setTimeout(fn, ms) { timers.set(1, { fn, ms }); return 1 },
    clearTimeout(id) { timers.delete(id) },
  }
  t.after(() => {
    if (prev === undefined) delete globalThis.window
    else globalThis.window = prev
  })
  const actions = []
  const socket = {
    onclose: null,
    close() {
      actions.push("close")
      if (throwsOnClose) throw Error("transport unavailable")
      this.onclose?.()
    },
  }
  let authed = false
  const watch = watchRelaySocket(socket, () => authed, suspended => actions.push(suspended ? "suspend" : "retry"))
  const { fn, ms } = timers.get(1)
  assert.equal(ms, 12000)
  return {
    ...watch, actions, timers, network, expire: fn, closed: socket.onclose,
    login: () => { authed = true },
  }
}

test("a silent handshake retires before close, even if close fails or arrives late", async t => {
  const s = await setupSocketWatch(t, { throwsOnClose: true })
  s.expire()
  assert.deepEqual(s.actions, ["retry", "close"])
  assert.equal(s.timers.size, 0)
  s.closed()
  s.expire()
  s.suspend()
  assert.deepEqual(s.actions, ["retry", "close"], "one attempt schedules only one retry")
})

test("an authenticated socket outlives the handshake timer and a normal close is counted once", async t => {
  const s = await setupSocketWatch(t)
  s.login()
  s.expire()
  assert.deepEqual(s.actions, [])
  s.closed()
  s.closed()
  assert.equal(s.timers.size, 0)
  assert.deepEqual(s.actions, ["retry"])
})

test("offline suspension wins a race with handshake timeout and synchronous close", async t => {
  const s = await setupSocketWatch(t)
  s.suspend()
  s.expire()
  s.closed()
  assert.deepEqual(s.actions, ["suspend", "close"])
  assert.equal(s.timers.size, 0)
})

test("replacing a socket cancels the handshake and ignores callbacks already queued", async t => {
  const s = await setupSocketWatch(t)
  s.dispose()
  s.closed()
  s.expire()
  s.suspend()
  assert.equal(s.timers.size, 0)
  assert.deepEqual(s.actions, [])
})

test("one manual attempt while the browser is offline does not launch a retry loop", async t => {
  const s = await setupSocketWatch(t, { online: false })
  s.closed()
  assert.deepEqual(s.actions, ["suspend"])
})

test("link recovery during a manual attempt permits ordinary backoff if the handshake then stalls", async t => {
  const s = await setupSocketWatch(t, { online: false })
  s.network.onLine = true
  s.expire()
  assert.deepEqual(s.actions, ["retry", "close"])
})

test("viewer heartbeat follows one socket through wakeups, stale callbacks, same-tick frames and cleanup", async t => {
  const { watchRelayHeartbeat } = await import("../ui/src/relay/heartbeat.ts")
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" })
  const timers = new Map()
  let serial = 0
  const add = (fn, ms) => { timers.set(++serial, { fn, ms }); return serial }
  const clear = id => timers.delete(id)
  const win = Object.assign(new EventTarget(), {
    setInterval: add, setTimeout: add, clearInterval: clear, clearTimeout: clear,
  })
  const oldWindow = globalThis.window, oldDocument = globalThis.document
  globalThis.window = win
  globalThis.document = doc
  t.after(() => {
    if (oldWindow === undefined) delete globalThis.window
    else globalThis.window = oldWindow
    if (oldDocument === undefined) delete globalThis.document
    else globalThis.document = oldDocument
  })
  const reconnects = []
  const socket = () => ({
    readyState: 1, pings: 0,
    send(data) { assert.deepEqual(JSON.parse(data), { type: "ping" }); this.pings++ },
  })
  let ws = socket(), received = 0, authenticated = true
  let retired = 0
  const stop = watchRelayHeartbeat(() => ws, () => authenticated, () => received, force => reconnects.push(force),
    () => { retired++; ws = null; authenticated = false })
  const tick = () => [...timers.values()].find(t => t.ms === 25000).fn()
  const probe = () => [...timers.values()].find(t => t.ms === 8000).fn
  tick()
  received++
  tick()
  assert.deepEqual(reconnects, [], "traffic in a single millisecond is still visible")
  win.dispatchEvent(new Event("online"))
  win.dispatchEvent(new Event("pageshow"))
  assert.equal(timers.size, 2, "coalesce two foreground probes")
  const old = probe()
  ws = socket()
  win.dispatchEvent(new Event("online"))
  old()
  assert.deepEqual(reconnects, [], "discard a probe from the superseded connection")
  const pending = probe()
  doc.visibilityState = "hidden"
  doc.dispatchEvent(new Event("visibilitychange"))
  pending()
  tick()
  assert.equal(timers.size, 1)
  assert.deepEqual(reconnects, [])
  doc.visibilityState = "visible"
  doc.dispatchEvent(new Event("visibilitychange"))
  probe()()
  assert.deepEqual(reconnects, [true])
  clear(serial)
  authenticated = false
  tick()
  tick()
  assert.deepEqual(reconnects, [true])
  ws = null
  win.dispatchEvent(new Event("online"))
  assert.deepEqual(reconnects, [true, false])
  win.navigator = { onLine: true }
  ws = socket()
  authenticated = true
  win.dispatchEvent(new Event("pageshow"))
  const abandoned = probe()
  win.navigator.onLine = false
  win.dispatchEvent(new Event("offline"))
  win.dispatchEvent(new Event("offline"))
  assert.equal(retired, 1, "detach a stale OPEN socket once without waiting for its close")
  assert.equal(timers.size, 1)
  abandoned()
  doc.dispatchEvent(new Event("visibilitychange"))
  tick()
  assert.equal(reconnects.length, 2, "avoid a retry loop during the outage")
  doc.visibilityState = "hidden"
  win.navigator.onLine = true
  doc.dispatchEvent(new Event("visibilitychange"))
  assert.equal(reconnects.length, 2)
  doc.visibilityState = "visible"
  win.dispatchEvent(new Event("pageshow"))
  assert.deepEqual(reconnects, [true, false, false], "recover after a missed online event")
  ws = socket()
  authenticated = true
  win.navigator.onLine = false
  doc.dispatchEvent(new Event("visibilitychange"))
  assert.equal(retired, 2, "detect a missed offline event as well")
  win.navigator.onLine = true
  win.dispatchEvent(new Event("online"))
  assert.deepEqual(reconnects, [true, false, false, false])
  stop()
  win.dispatchEvent(new Event("online"))
  win.dispatchEvent(new Event("offline"))
  assert.equal(timers.size, 0)
  assert.equal(retired, 2)
  assert.equal(reconnects.length, 4)
})
test("WebSocket failover rotates past a healthy HTTP-only primary even if probes finish in either order", async () => {
  const { RelayEndpointRotation } = await import("../ui/src/relay/relayEndpoint.ts")
  for (const early of [true, false]) {
    const routes = new RelayEndpointRotation()
    assert.equal(routes.next("home"), "home")
    if (early) routes.probed(["home", "lan", "tailnet"])
    routes.failedBeforeAuth("home")
    if (!early) routes.probed(["home", "lan", "tailnet"])
    assert.equal(routes.next("home"), "lan")
    routes.failedBeforeAuth("lan")
    assert.equal(routes.probed(["lan", "home", "tailnet"]), "tailnet")
    assert.equal(routes.next("home"), "tailnet")
    routes.authenticated("tailnet")
    assert.equal(routes.next("home"), "tailnet", "stay on the authenticated endpoint")
    routes.failedBeforeAuth("tailnet")
    routes.probed(["home", "tailnet"])
    assert.equal(routes.next("home"), "home", "success reset the prior sweep")
  }
})

test("failed endpoints are exhausted before starting a fresh sweep", async () => {
  const { RelayEndpointRotation } = await import("../ui/src/relay/relayEndpoint.ts")
  const routes = new RelayEndpointRotation()
  const ranked = ["lan", "lan2", "tailnet"]
  for (const url of ["home", ...ranked]) {
    assert.equal(routes.next("home"), url)
    routes.probed(ranked)
    routes.failedBeforeAuth(url)
  }
  assert.equal(routes.next("home"), "home")
  routes.failedBeforeAuth("home")
  assert.equal(routes.next("home"), "lan")
})

test("a different login target cannot inherit previously verified fallback addresses", async () => {
  const { RelayEndpointRotation } = await import("../ui/src/relay/relayEndpoint.ts")
  const routes = new RelayEndpointRotation()
  routes.next("home")
  routes.authenticated("home-lan")
  assert.equal(routes.next("work"), "work")
  assert.equal(routes.next("home"), "home")
  const source = relaySource()
  assert.match(source, /localViewerCheck\(activeWsUrl, safeStore\)/)
  assert.match(source, /rememberLocalRelay\(activeWsUrl, safeStore\)/)
})

test("directory rejects wrong or invalid pages, times out and releases on disconnect", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
  const { client, read, reply, sent } = directory()
  const revision = "a".repeat(32)
  const row = { viewerId: "id", registration: "b".repeat(32), name: "", keyFp: "abc", admin: false, createdAt: 1, revokedAt: null, online: false }
  const data = { accountId: "A", boot: "current", revision, viewers: [row], offset: 1, total: 3, nextCursor: revision + ".2" }
  const params = { cursor: revision + ".1", limit: 2 }
  for (const change of [{ accountId: "B" }, { boot: "old" }, { offset: 0 }, { viewers: [] }, { total: 1 },
    { viewers: [row, row], nextCursor: null }, { nextCursor: null }, { nextCursor: revision + ".3" },
    { revision: "b".repeat(32), nextCursor: "b".repeat(32) + ".2" }, { viewers: "invalid" }]) {
    const pending = read(params)
    await Promise.resolve()
    reply({ ok: true, data: { ...data, ...change } })
    await assert.rejects(pending, { code: "invalid_response" })
  }
  const valid = read(params)
  await Promise.resolve()
  reply({ ok: true, data })
  assert.deepEqual(await valid, data)
  const expired = read()
  await Promise.resolve()
  t.mock.timers.tick(10_000)
  await assert.rejects(expired, { code: "timeout" })
  assert.equal(client.size, 0)
  const stale = read()
  const before = sent.length
  client.disconnect()
  await assert.rejects(stale, { code: "offline" })
  await assert.rejects(read(), { code: "offline" })
  assert.equal(sent.length, before)
  assert.equal(client.size, 0)
})

test("connection state keeps the banner and composer aligned through verification, recovery and logout", async () => {
  const { transitionConnection, initialConnection, connectionView } = await import("../ui/src/relay/connectionState.ts")
  const { linkView, firstConnecting } = await import("../ui/src/relay/presence.ts")
  let state = initialConnection
  const move = event => {
    state = transitionConnection(state, event)
    const view = connectionView(state)
    assert(!(view.authed && view.trying))
    if (view.retryAt !== null) assert(!view.authed && !view.trying && view.retryCount > 0)
    if (view.authed) assert(view.everConnected && !view.retryCount && view.retryAt === null)
    return { token: "local", ...view }
  }
  assert(firstConnecting(move("dial")))
  assert.equal(move("authenticate").trying, true)
  const initial = move({ type: "retry", attempt: 1, at: 2000 })
  assert.deepEqual(linkView(initial, 1100), { kind: "waiting", first: true, seconds: 1 })
  assert.equal(move("connected").authed, false, "a late success cannot end a wait")
  assert.equal(move("dial").retryAt, null)
  assert.equal(move("authenticate").retryCount, 1)
  assert.equal(move("connected").status, "Connected")
  const next = move({ type: "retry", attempt: 1, at: 3000 })
  assert.deepEqual(linkView(next, 2200), { kind: "waiting", first: false, seconds: 1 })
  const lost = move("offline")
  assert.deepEqual(linkView(lost, 3200), { kind: "reconnecting" })
  assert.equal(lost.retryCount, 1)
  assert.equal(move("dial").trying, true)
  assert.equal(move("authenticate").everConnected, true)
  const denied = move("blocked")
  assert.equal(denied.everConnected, true)
  assert.equal(denied.trying, false)
  assert.equal(denied.retryCount, 0)
  assert.equal(move("reset").everConnected, false)
  assert.equal(move("authenticate").trying, false, "a late callback cannot revive a retired login")
  assert.equal(move("connected").authed, false)
  assert.equal(state, initialConnection)
})
