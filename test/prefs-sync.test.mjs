import { inboxMutation } from "./helpers/inbox.cjs"
// R4-1 cross-device preference sync: relay persistence (per-account store + LWW + monotonic rev)
// and UI wiring in one file.
// Relay tests run a real relay over real WS; capability advertisement is checked with the UI's authFrame.
// P7 B4 (plan §6.5, decision 17): the legacy 5 appearance fields belonged only to deleted style/prefs.ts.
// Relay half (PrefsStore, cleanPrefsSubset, dual viewer, LWW, legacy strip, frame checks, restart, logging) stays intact.
import { observeRoster, rosterQuery } from "./helpers/observe-roster.cjs"
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import WebSocket from "ws"
import { startRelay } from "../relay/server.js"
import { createMobileNavSync } from "../ui/src/relay/mobileNavSync.ts"
import { authFrame } from "../ui/src/relay/protocol.ts"

const require = createRequire(import.meta.url)
const proto = require("../protocol/v5.json")
const { RELAY_CAPS } = require("../relay/wire.js")
const { PrefsStore, cleanPrefsSubset } = require("../relay/prefs.js")
const { safeKey } = require("../relay/index.js")

// Test fixture tokens (>=16 chars): assembled programmatically to avoid secret-scanner false positives
const LOCAL_TOKEN = ["local", "token", "prefs", "sync", "test", "fixture", "alpha"].join("-")
const VIEWER_TOKEN = ["viewer", "token", "prefs", "sync", "test", "fixture", "beta"].join("-")
const ADMIN_TOKEN = ["admin", "token", "prefs", "sync", "test", "fixture", "gamma"].join("-")
const CAPS = ["err.v5", "device.token", "dialog.respond", "room.attention", "prefs.sync"]
const SUBSET_A = { theme: "sea", chrome: "codex", font: "inter", size: 14, mono: "system" }
const SUBSET_B = { theme: "rose", chrome: "claude", font: "noto", size: 16, mono: "jetbrains" }

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-prefs-"))
}

function boot(dataDir = tmpDir()) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
  })
}

/** Frame-collecting WS client: wait returns the first unconsumed frame matching predicate. */
function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const frames = []
  const waiters = []
  const observe = observeRoster()
  ws.on("message", (data) => {
    const msg = observe(JSON.parse(data.toString()))
    frames.push(msg)
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue
      msg.__taken = true
      waiters.splice(waiters.indexOf(w), 1)
      clearTimeout(w.timer)
      w.resolve(msg)
      break
    }
  })
  const api = {
    ws,
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve)
      ws.once("error", reject)
    }),
    send(obj) {
      ws.send(JSON.stringify(obj))
    },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f))
      if (hit) {
        hit.__taken = true
        return Promise.resolve(hit)
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => reject(new Error("Timed out waiting for frame: " + what)), ms),
        }
        waiters.push(w)
      })
    },
    type(t, pred = () => true) {
      return api.wait((f) => f.type === t && pred(f), 3000, t)
    },
    close() {
      try {
        ws.close()
      } catch {}
    },
  }
  return api
}

/** viewer handshake: pass caps array for modern client, omit for legacy client (no caps). */
async function viewer(relay, caps) {
  const c = client(relay.viewerPort)
  await c.opened
  const hello = { type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN }
  if (Array.isArray(caps)) hello.caps = caps
  c.send(hello)
  const auth = await c.type("auth_result")
  assert.equal(auth.ok, true)
  return { c, auth }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- Registration parity ---------------- */

test("prefs.sync cap registered consistently across v4.json / RELAY_CAPS / VIEWER_CAPS and limits", () => {
  assert.ok(proto.caps["prefs.sync"], "protocol/v5.json must register prefs.sync")
  assert.equal(proto.limits.prefsSubsetMaxBytes, 2048, "subset frame byte limit must live in limits")
  assert.ok(RELAY_CAPS.includes("prefs.sync"), "relay RELAY_CAPS must declare prefs.sync")
  assert.ok(authFrame("t").caps.includes("prefs.sync"), "UI authFrame handshake must declare prefs.sync")
})

/* ---------------- Relay store unit tests ---------------- */

test("PrefsStore: monotonic rev, full replacement, disk reload, mode 0o600", () => {
  const dir = tmpDir()
  const store = new PrefsStore(dir)
  assert.equal(store.get("admin"), null)
  const r1 = store.set("admin", { ...SUBSET_A }, 1000)
  assert.equal(r1.rev, 1)
  assert.equal(r1.updatedAt, 1000)
  const r2 = store.set("admin", { ...SUBSET_B }, 2000)
  assert.equal(r2.rev, 2)
  assert.deepEqual(store.get("admin").subset, SUBSET_B)
  // New instance (simulates relay restart): rev does not regress
  const again = new PrefsStore(dir)
  const back = again.get("admin")
  assert.equal(back.rev, 2)
  assert.deepEqual(back.subset, SUBSET_B)
  const file = path.join(dir, safeKey("admin"), "prefs.json")
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "prefs file mode must be 0o600")
  }
  // Separate account is isolated
  assert.equal(again.get("other"), null)
})

test("PrefsStore short-circuit: deeply equal merge yields changed:false without bumping rev or writing disk", () => {
  const dir = tmpDir()
  const store = new PrefsStore(dir)
  const first = store.set("admin", { ...SUBSET_A }, 1000)
  assert.equal(first.rev, 1)
  assert.equal(first.changed, true)
  // A full re-send of the same subset is an echo, not a change.
  const echo = store.set("admin", { ...SUBSET_A }, 2000)
  assert.equal(echo.changed, false)
  assert.equal(echo.rev, 1, "identical subset does not bump rev")
  assert.equal(echo.updatedAt, 1000, "short-circuit preserves updatedAt")
  // A partial send that merges back to the same record is also an echo.
  const partialEcho = store.set("admin", { theme: SUBSET_A.theme }, 3000)
  assert.equal(partialEcho.changed, false)
  assert.equal(partialEcho.rev, 1)
  // The persisted file still holds rev 1: the short-circuit never wrote disk.
  const file = path.join(dir, safeKey("admin"), "prefs.json")
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(onDisk.rev, 1)
  assert.ok(!("changed" in onDisk), "persisted record omits changed flag")
  assert.ok(!("changed" in store.get("admin")), "in-memory record omits changed flag")
  // A real change still bumps rev and reports changed:true.
  const real = store.set("admin", { ...SUBSET_B }, 4000)
  assert.equal(real.changed, true)
  assert.equal(real.rev, 2)
})

test("cleanPrefsSubset (relay ingress): drops non-allowlisted and invalid fields, returns null if empty", () => {
  const cleaned = cleanPrefsSubset({
    ...SUBSET_A,
    color: { thinking: "sea" },
    completionSound: true,
    dialogRemoteAnswer: true,
    thinking: "antd",
  })
  assert.deepEqual(cleaned, SUBSET_A, "only the 5 allowed fields pass relay ingress")
  assert.deepEqual(cleanPrefsSubset({ theme: "sea", size: "big" }), { theme: "sea" }, "drops non-integer size and keeps valid fields")
  assert.equal(cleanPrefsSubset({ size: 99 }), null, "out-of-range size leaves empty subset -> null")
  assert.equal(cleanPrefsSubset({ theme: "has space" }), null)
  assert.equal(cleanPrefsSubset(null), null)
  assert.equal(cleanPrefsSubset("sea"), null)
  assert.equal(cleanPrefsSubset([1, 2]), null)
})

/* ---------------- Relay channel integration ---------------- */

test("dual viewer sync: A writes -> B receives prefs_changed, A receives only prefs_saved", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  const b = await viewer(relay, CAPS)
  t.after(() => {
    a.c.close()
    b.c.close()
  })
  // Empty relay record sends explicit null so UI can seed it
  assert.ok("prefs" in a.auth && a.auth.prefs === null)
  assert.ok("prefs" in b.auth && b.auth.prefs === null)

  // Extra non-allowlisted fields are stripped before broadcast
  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A, color: { thinking: "rose" }, completionSound: true, thinking: "antd" }, baseRev: 0 })
  const saved = await a.c.type("prefs_saved")
  assert.equal(saved.rev, 1)
  assert.equal(typeof saved.updatedAt, "number")
  const changed = await b.c.type("prefs_changed")
  assert.equal(changed.rev, 1)
  assert.deepEqual(changed.subset, SUBSET_A, "broadcast subset contains only the 5 fields")
  await sleep(150)
  assert.equal(a.c.frames.filter((f) => f.type === "prefs_changed").length, 0, "sender does not receive its own prefs_changed broadcast")
})

test("LWW + rev arbitration: stale baseRev accepted, arrival order wins, new viewer sees final state", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  const b = await viewer(relay, CAPS)
  t.after(() => {
    a.c.close()
    b.c.close()
  })

  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A }, baseRev: 0 })
  assert.equal((await a.c.type("prefs_saved")).rev, 1)
  assert.equal((await b.c.type("prefs_changed")).rev, 1)

  // B still sends stale baseRev=0: accepted, wins by arrival order
  b.c.send({ type: "prefs_set", subset: { ...SUBSET_B }, baseRev: 0 })
  assert.equal((await b.c.type("prefs_saved")).rev, 2)
  const win = await a.c.type("prefs_changed", (f) => f.rev === 2)
  assert.deepEqual(win.subset, SUBSET_B)

  // A sends stale baseRev=1: still accepted and rev keeps climbing
  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A }, baseRev: 1 })
  assert.equal((await a.c.type("prefs_saved")).rev, 3)

  // Newly connected viewer (via UI authFrame) sees final snapshot
  const c = client(relay.viewerPort)
  await c.opened
  t.after(() => c.close())
  c.send(authFrame(VIEWER_TOKEN))
  const auth = await c.type("auth_result")
  assert.equal(auth.ok, true)
  assert.equal(auth.prefs.rev, 3)
  assert.deepEqual(auth.prefs.subset, SUBSET_A)
})

test("legacy stripping: viewer without cap gets no prefs field, no broadcast, and prefs_set is rejected", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  const old = await viewer(relay) // no caps = legacy client
  t.after(() => {
    a.c.close()
    old.c.close()
  })
  assert.ok(!("prefs" in old.auth), "legacy auth_result omits prefs")
  assert.ok(Array.isArray(old.auth.rooms) && "devices" in old.auth, "existing rooms/devices fields remain")

  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A }, baseRev: 0 })
  await a.c.type("prefs_saved")
  await sleep(150)
  assert.equal(old.c.frames.filter((f) => f.type === "prefs_changed").length, 0, "legacy client does not receive prefs_changed")

  old.c.send({ type: "prefs_set", id: "old-set-1", subset: { ...SUBSET_B }, baseRev: 0 })
  const err = await old.c.type("error", (f) => f.id === "old-set-1")
  assert.equal(err.code, "unsupported")
})

test("frame validation: oversize -> payload_too_large, invalid subset -> bad_args, valid write unaffected", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  t.after(() => a.c.close())

  a.c.send({ type: "prefs_set", id: "big-1", subset: { ...SUBSET_A, pad: "x".repeat(3000) }, baseRev: 0 })
  const big = await a.c.type("error", (f) => f.id === "big-1")
  assert.equal(big.code, "payload_too_large")

  a.c.send({ type: "prefs_set", id: "bad-1", subset: { theme: 42, size: "huge" }, baseRev: 0 })
  const bad = await a.c.type("error", (f) => f.id === "bad-1")
  assert.equal(bad.code, "bad_args")

  // Rejections do not poison channel: valid write starts at rev 1
  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A }, baseRev: 0 })
  assert.equal((await a.c.type("prefs_saved")).rev, 1)
})

test("relay restart preserves latest prefs on disk for new viewers", async (t) => {
  const dir = tmpDir()
  const relay1 = await boot(dir)
  const a = await viewer(relay1, CAPS)
  a.c.send({ type: "prefs_set", subset: { ...SUBSET_B }, baseRev: 0 })
  assert.equal((await a.c.type("prefs_saved")).rev, 1)
  a.c.close()
  await relay1.close()

  const relay2 = await boot(dir)
  t.after(() => relay2.close())
  const b = await viewer(relay2, CAPS)
  t.after(() => b.c.close())
  assert.equal(b.auth.prefs.rev, 1)
  assert.deepEqual(b.auth.prefs.subset, SUBSET_B)
})

/* ---------------- Storm suppression (short-circuit + token bucket) ---------------- */

// Poll a condition over the client's collected frames (response counting for
// the burst tests, where one request earns exactly one response frame).
async function until(condition, ms = 5000, what = "condition") {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (condition()) return
    await sleep(10)
  }
  throw new Error("Timed out waiting for: " + what)
}

test("repeated identical subset: sender gets prefs_saved at same rev, peers receive no broadcast", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  const b = await viewer(relay, CAPS)
  t.after(() => {
    a.c.close()
    b.c.close()
  })

  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A }, baseRev: 0 })
  assert.equal((await a.c.type("prefs_saved")).rev, 1)
  assert.equal((await b.c.type("prefs_changed")).rev, 1)

  // Two echoes: a full re-send, then a partial send that merges to the same
  // record. Both must be answered (rev stays 1) and neither may broadcast.
  a.c.send({ type: "prefs_set", subset: { ...SUBSET_A }, baseRev: 1 })
  assert.equal((await a.c.type("prefs_saved")).rev, 1, "echo ack does not bump rev")
  a.c.send({ type: "prefs_set", subset: { theme: SUBSET_A.theme }, baseRev: 1 })
  assert.equal((await a.c.type("prefs_saved")).rev, 1, "partial echo ack does not bump rev")
  await sleep(200)
  assert.equal(b.c.frames.filter((f) => f.type === "prefs_changed").length, 1, "echo does not broadcast to peer")
})

test("prefs_set token bucket: bursts within 10 pass; sustained flood hits rate_limited", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  t.after(() => a.c.close())

  // Every frame carries a new size, so every admitted write really changes
  // the record (rev climbs 1, 2, 3, ... per prefs_saved).
  const TOTAL = 30
  for (let i = 0; i < TOTAL; i++) {
    a.c.send({ type: "prefs_set", id: "burst-" + i, subset: { theme: "sea", chrome: "codex", font: "inter", size: 10 + (i % 23), mono: "system" } })
  }
  const saved = () => a.c.frames.filter((f) => f.type === "prefs_saved")
  const limited = () => a.c.frames.filter((f) => f.type === "error" && f.code === "rate_limited")
  await until(() => saved().length + limited().length >= TOTAL, 8000, "burst responses")
  assert.equal(saved().length + limited().length, TOTAL, "every frame gets one reply (saved or rate_limited)")
  assert.ok(saved().length >= 10, `burst capacity 10 should pass (saved=${saved().length})`)
  assert.ok(limited().length >= 5, `sustained flood should be rate-limited (limited=${limited().length})`)
  // Admitted writes changed the value every time, so their revs are 1..N in order.
  assert.deepEqual(saved().map((f) => f.rev), saved().map((_, i) => i + 1), "admitted revs increment contiguously")
  assert.ok(limited().every((f) => /^burst-\d+$/.test(f.id || "")), "rate_limited replies carry request id")
})

test("prefs_set token bucket: refills after pause and resumes normal arbitration", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const a = await viewer(relay, CAPS)
  t.after(() => a.c.close())

  const subsetFor = (i) => ({ theme: "sea", chrome: "codex", font: "inter", size: 10 + (i % 23), mono: "system" })
  // Drain the burst capacity (10) well past any per-write fsync refill on slow disks.
  const DRAIN = 30
  for (let i = 0; i < DRAIN; i++) a.c.send({ type: "prefs_set", id: "drain-" + i, subset: subsetFor(i) })
  const saved = () => a.c.frames.filter((f) => f.type === "prefs_saved")
  const limited = () => a.c.frames.filter((f) => f.type === "error" && f.code === "rate_limited")
  await until(() => saved().length + limited().length >= DRAIN, 8000, "drain responses")
  assert.ok(limited().length >= 1, "exhausted burst triggers rate_limited")
  const lastRev = saved()[saved().length - 1].rev

  // 5 tokens/second: a 1.2 s pause refills ~6 tokens, well past one send.
  await sleep(1200)
  a.c.send({ type: "prefs_set", id: "after-pause", subset: subsetFor(DRAIN) })
  const recovered = await a.c.type("prefs_saved", (f) => f.rev === lastRev + 1)
  assert.equal(recovered.rev, lastRev + 1, "after refill, prefs_set resumes monotonic rev updates")
})

/* ---------------- UI pure helpers ---------------- */




/* ---------------- useRelay wiring (echo suppression and frame order) ---------------- */


/* ---------------- Round 4 review fixes (low A-1 / A-2 / A-3) ---------------- */



test("A-3 logging channel: relay/prefs.js routes failure warnings through log helper with no console.*", () => {
  const src = fs.readFileSync(new URL("../relay/prefs.js", import.meta.url), "utf8")
  assert.ok(!src.includes("console."), "prefs.js must not bypass relay log helper with console.*")
  assert.ok(src.includes('log("prefs fsync failed'), "fsync failure warning uses log helper")
})
const confirmCaps = [...CAPS, "prefs.confirm"]
const owner = { relayId: "ws://localhost:7002/", accountId: "admin", loginId: "one" }
function navClient(cache = new Map()) {
  const frames = [], adopted = [], states = []
  const client = createMobileNavSync({
    get: key => cache.get(key),
    set: (key, value) => { cache.set(key, value); return true },
    remove: key => { cache.delete(key) },
  }, mode => adopted.push(mode), state => states.push(state))
  const login = (snapshot, identity = owner, caps = confirmCaps) => client.connect(identity, caps, snapshot, frame => { frames.push(frame); return true })
  return { client, frames, states, adopted, cache, login }
}

test("viewer wires an explicit mobileNav edit only, with no account seed or retired fields", () => {
  const source = fs.readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(source, /pushMobileNav: navSync.choose/)
  assert.doesNotMatch(source, /@\/style\/prefs/)
  for (const cap of ["prefs.sync", "prefs.confirm"]) {
    assert.ok(proto.caps[cap])
    assert.ok(authFrame("t").caps.includes(cap))
    assert.ok(RELAY_CAPS.includes(cap))
  }
  const { login, client, frames, adopted, cache } = navClient()
  login(null)
  assert.deepEqual([frames, adopted], [[], []])
  assert.equal(client.choose("drawer"), true)
  assert.equal(client.choose("bogus"), false)
  assert.deepEqual(frames.map(f => [f.type, f.subset]), [["prefs_set", { mobileNav: "drawer" }]])
  const receipt = { type: "prefs_saved", rev: 2, navRev: 1, subset: { mobileNav: "drawer", ...SUBSET_B } }
  client.receive({ ...receipt, id: "foreign" })
  assert.equal(cache.size, 1)
  client.receive({ ...receipt, id: frames[0].id })
  client.receive({ ...receipt, type: "prefs_changed", rev: 1, subset: { mobileNav: "list" } })
  assert.deepEqual(adopted, ["drawer"])
  assert.equal(cache.size, 0)
  assert.equal(frames.length, 1)
})

test("temporary disk failures: close retries preferences and keeps a failed dismissal visible until explicitly retried", async (t) => {
  const dir = tmpDir()
  const relay = await boot(dir)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const caps = [...CAPS, "room.inbox"]
  const { c } = await viewer(relay, caps)
  const save = async (mobileNav) => {
    c.send({ type: "prefs_set", subset: { mobileNav } })
    return c.type("prefs_saved")
  }
  let stopped = false
  try {
    await save("list")
    const key = "sched:retry"
    relay.inbox.upsertScheduleError({ key, accountId: "admin", roomId: "r", at: Date.now() })
    relay.inbox.drainChanges()
    c.send(rosterQuery("visible"))
    const visible = await c.type("roster", f => f.id === "visible" && f.inbox.some(e => e.key === key))
    const rename = fs.renameSync
    const block = t.mock.method(fs, "renameSync", (from, to) => {
      if (["inbox.json", "prefs.json"].includes(path.basename(to))) throw new Error("temporary disk failure")
      return rename(from, to)
    })
    const displayed = visible.inbox.find(e => e.key === key)
    c.send(inboxMutation(displayed, "inbox.dismiss", "blocked"))
    assert.equal((await c.type("result", frame => frame.id === "blocked")).error.code, "inbox_save_failed")
    const pending = await save("drawer")
    const repeated = await save("drawer")
    assert.equal(pending.rev, repeated.rev)
    block.mock.restore()
    c.close()
    await relay.close()
    stopped = true
    const reopened = await boot(dir)
    try {
      const { c: next, auth } = await viewer(reopened, caps)
      assert.deepEqual([auth.prefs.subset.mobileNav, auth.prefs.rev, auth.inbox], ["drawer", pending.rev, [displayed]])
      next.send(inboxMutation(displayed, "inbox.dismiss", "retry"))
      assert.equal((await next.type("result", frame => frame.id === "retry")).data.changed, true)
      await next.type("roster", f => f.removed.includes(key))
      next.close()
      assert.equal(pending.persisted, false)
      assert.equal(repeated.persisted, false)
      const files = fs.readdirSync(path.join(dir, "accounts", safeKey("admin")))
      assert.equal(files.some(name => name.endsWith(".tmp")), false)
    } finally { await reopened.close() }
  } finally {
    if (!stopped) { c.close(); await relay.close() }
  }
})

test("confirmed viewers can distinguish a live preference from the same revision after disk recovery", async t => {
  const dir = tmpDir()
  const relay = await boot(dir)
  const clients = []
  const connect = async caps => {
    const { c, auth } = await viewer(relay, caps)
    clients.push(c)
    return { c, auth }
  }
  t.after(async () => {
    for (const c of clients) c.close()
    await relay.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const { c: sender } = await connect(confirmCaps)
  const { c: peer } = await connect(confirmCaps)
  const { c: legacy } = await connect(CAPS)
  const set = PrefsStore.prototype.set
  let store
  t.mock.method(PrefsStore.prototype, "set", function (...args) {
    store = this
    return set.apply(this, args)
  })
  const rename = fs.renameSync
  const blocked = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(to) === "prefs.json") throw Object.assign(new Error("not now"), {code:"EIO"})
    return rename(from, to)
  })
  sender.send({type:"prefs_set", id:"drawer-1", subset:{ mobileNav:"drawer" }})
  const receipt = await sender.type("prefs_saved")
  assert.equal(receipt.persisted, false)
  assert.equal(receipt.savedNavRev, 0)
  assert.equal((await peer.type("prefs_changed")).persisted, false)
  assert.equal((await legacy.type("prefs_changed")).persisted, undefined)
  const joined = await connect(confirmCaps)
  assert.equal(joined.auth.prefs.persisted, false)
  assert.equal(joined.auth.prefs.savedNavRev, 0)
  assert.equal(joined.auth.prefs.navEdit, receipt.id)
  assert.equal(store.storageBacklog.writes, 1)
  blocked.mock.restore()
  store.retryWrites()
  store.retryWrites()
  assert.equal(store.storageBacklog.writes, 0)
  for (const c of [sender, peer, joined.c]) {
    const saved = await c.type("prefs_changed")
    assert.equal(saved.rev, receipt.rev)
    assert.equal(saved.navEdit, receipt.id)
    assert.equal(saved.persisted, undefined)
    assert.equal(saved.savedNavRev, undefined)
    assert.equal(saved.subset.mobileNav, "drawer")
  }
  const next = await connect(confirmCaps)
  assert.equal(next.auth.prefs.persisted, undefined)
  assert.equal(next.auth.prefs.rev, receipt.rev)
  assert.equal(legacy.frames.filter(frame => frame.type === "prefs_changed").length, 1)
  assert.equal(sender.frames.filter(frame => frame.type === "prefs_changed").length, 1)
})

test("a cached preference never overwrites an unreadable, absent or conflicting saved revision", t => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir,{force:true,recursive:true}))
  const notifications = []
  const store = new PrefsStore(dir, (id, row) => notifications.push([id, row?.rev]))
  const file = path.join(dir, safeKey("admin"), "prefs.json")
  store.set("admin", SUBSET_A, 1234)
  const saved = fs.readFileSync(file)
  const conflict = Buffer.from(JSON.stringify({ ...JSON.parse(saved), subset: SUBSET_B }))
  for (const bytes of [Buffer.from("{broken"), null, conflict]) {
    if (bytes) fs.writeFileSync(file, bytes)
    else fs.unlinkSync(file)
    assert.equal(store.set("admin", { mobileNav: "drawer" }), null)
    assert.equal(store.get("admin"), undefined)
    store.retryWrites()
    assert.deepEqual(store.storageBacklog, { reads: 1, writes: 0 })
    if (bytes) assert.ok(fs.readFileSync(file).equals(bytes))
    else assert.equal(fs.existsSync(file), false)
    fs.writeFileSync(file, saved)
    store.retryWrites()
    assert.equal(store.get("admin").rev, 1)
    assert.deepEqual(store.storageBacklog, { reads: 0, writes: 0 })
  }
  assert.deepEqual(notifications, Array.from({ length: 3 }, () => ["admin", 1]))
  assert.equal(store.set("admin", { mobileNav: "drawer" }).rev, 2)
  assert.deepEqual(new PrefsStore(dir).get("admin").subset, { ...SUBSET_A, mobileNav: "drawer" })
})

test("a cached revision observes a newer complete navigation edit before checking an offline replay", t => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir,{force:true,recursive:true}))
  const store = new PrefsStore(dir)
  assert.equal(store.get("admin"), null)
  const other = new PrefsStore(dir)
  other.set("admin", { ...SUBSET_B, mobileNav: "list" }, 100, null, { id: "one" })
  const first = store.set("admin", { mobileNav: "drawer" }, 101, null, { id: "old", expectedNavRev: 0 })
  assert.equal(first.conflict, true)
  assert.equal(first.navEdit, "one")
  other.set("admin", { mobileNav: "drawer" }, 102, null, { id: "two" })
  const next = store.set("admin", { mobileNav: "list" }, 103, null, { id: "late", expectedNavRev: 1 })
  assert.equal(next.conflict, true)
  assert.equal(next.navEdit, "two")
  assert.equal(next.rev, 2)
  assert.deepEqual(new PrefsStore(dir).get("admin").subset, { ...SUBSET_B, mobileNav: "drawer" })
})

test("a staged preference edit checks the original again before replacing it", t => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir,{force:true,recursive:true}))
  const store = new PrefsStore(dir)
  const file = path.join(dir, safeKey("admin"), "prefs.json")
  store.set("admin", SUBSET_A, 100)
  const newer = { subset: { ...SUBSET_B, mobileNav: "list" }, updatedAt: 101, rev: 2, navRev: 2, navEdit: "outside" }
  const change = fs.writeFileSync
  let replaced = false
  const edit = t.mock.method(fs, "writeFileSync", (name, ...args) => {
    const result = change(name, ...args)
    if (!replaced && String(name).includes("prefs.json.") && String(name).endsWith(".tmp")) {
      replaced = true
      change(file, JSON.stringify(newer))
    }
    return result
  })
  try { assert.equal(store.set("admin", { mobileNav: "drawer" }, 102), null) }
  finally { edit.mock.restore() }
  assert.equal(replaced, true)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), newer)
  assert.deepEqual(store.get("admin"), newer)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["prefs.json"])
  assert.deepEqual(store.storageBacklog, { reads: 0, writes: 0 })
})

test("a preference write retry cannot replace an unexpected file during the outage", t => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir,{force:true,recursive:true}))
  const saved = []
  const store = new PrefsStore(dir, undefined, (id, row) => saved.push([id, row.rev]))
  const file = path.join(dir, safeKey("admin"), "prefs.json")
  store.set("admin", SUBSET_A, 100)
  const original = fs.readFileSync(file)
  const write = t.mock.method(fs, "renameSync", () => { throw new Error("full") })
  try {
    assert.equal(store.set("admin", { mobileNav: "drawer" }, 101).persisted, false)
    assert.equal(store.set("admin", { font: "other" }, 102).persisted, false)
  } finally { write.mock.restore() }
  const other = Buffer.from(JSON.stringify({ subset: SUBSET_B, updatedAt: 200, rev: 4, navRev: 0 }))
  fs.writeFileSync(file, other)
  store.retryWrites()
  assert.ok(fs.readFileSync(file).equals(other))
  assert.equal(store.get("admin"), undefined)
  assert.deepEqual(saved, [])
  assert.deepEqual(store.storageBacklog, { reads: 1, writes: 1 })
  fs.writeFileSync(file, original)
  store.retryWrites()
  store.retryWrites()
  assert.deepEqual(saved, [["admin", 3]])
  const latest = new PrefsStore(dir).get("admin")
  assert.equal(latest.rev, 3)
  assert.equal(latest.navRev, 2)
  assert.equal(latest.subset.mobileNav, "drawer")
  assert.equal(latest.subset.font, "other")
})

test("unreadable preferences never look like an empty profile, and a recovered revision is merged", t => {
  const dir = tmpDir()
  t.after(() => fs.rmSync(dir,{force:true,recursive:true}))
  const previous = new PrefsStore(dir)
  previous.set("admin", SUBSET_A, 1000)
  const file = path.join(dir,safeKey("admin"),"prefs.json")
  const raw = fs.readFileSync(file,"utf8")
  fs.writeFileSync(file,"{broken")
  const notifications=[]
  const reload = new PrefsStore(dir,(id,record)=>notifications.push([id,record.rev]))
  assert.equal(reload.get("admin"),undefined)
  assert.equal(reload.set("admin",{mobileNav:"drawer"}),null)
  assert.equal(fs.readFileSync(file,"utf8"),"{broken")
  fs.writeFileSync(file,raw)
  reload.retryWrites()
  assert.deepEqual(notifications,[["admin",1]])
  const next = reload.set("admin",{mobileNav:"drawer"})
  assert.equal(next.rev,2)
  assert.deepEqual(next.subset,{...SUBSET_A,mobileNav:"drawer"})
  assert.equal(new PrefsStore(dir).get("admin").rev,2)
})

test("offline replay checks navigation atomically, preserves legacy fields, and survives a relay restart", async t => {
  const dir = tmpDir()
  let relay = await boot(dir)
  const clients = []
  const connect = async (caps = confirmCaps) => {
    const { c, auth } = await viewer(relay, caps)
    clients.push(c)
    return { c, prefs: auth.prefs }
  }
  t.after(async () => {
    clients.forEach(c => c.close())
    await relay.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const { c: phone } = await connect()
  const { c: legacy } = await connect(CAPS)
  const { c: desktop } = await connect()
  const send = (c, id, mobileNav, expectedNavRev) => c.send({ type: "prefs_set", id, subset: { mobileNav }, expectedNavRev })
  send(phone, "first", "drawer", 0)
  const ack = await phone.type("prefs_saved")
  assert.deepEqual([ack.id, ack.subset, ack.rev, ack.navRev, ack.navEdit], ["first", { mobileNav: "drawer" }, 1, 1, "first"])
  assert.equal((await desktop.type("prefs_changed")).navEdit, "first")
  assert.equal("navEdit" in await legacy.type("prefs_changed"), false)
  legacy.send({ type: "prefs_set", subset: SUBSET_B, baseRev: 0 })
  const legacyAck = await legacy.type("prefs_saved")
  assert.equal(legacyAck.rev, 2)
  assert.equal("subset" in legacyAck || "id" in legacyAck || "navRev" in legacyAck, false)
  const change = await phone.type("prefs_changed")
  assert.deepEqual([change.navRev, change.navEdit, change.subset], [1, "first", { ...SUBSET_B, mobileNav: "drawer" }])
  send(phone, "second", "list", 1)
  assert.equal((await phone.type("prefs_saved")).navRev, 3)
  const file = path.join(dir, "accounts", safeKey("admin"), "prefs.json")
  const current = fs.readFileSync(file, "utf8")
  send(desktop, "old", "drawer", 1)
  const conflict = await desktop.type("prefs_saved", f => f.id === "old")
  assert.deepEqual([conflict.conflict, conflict.navEdit, conflict.navRev, conflict.subset], [true, "second", 3, { ...SUBSET_B, mobileNav: "list" }])
  for (const value of [false, "3", null, -1, 1.1, 2**55]) {
    send(phone, "bad", "drawer", value)
    assert.equal((await phone.type("error", f => f.id === "bad")).code, "bad_args")
  }
  send(legacy, "stale", "drawer", 3)
  assert.equal((await legacy.type("error")).code, "bad_args")
  assert.equal(fs.readFileSync(file, "utf8"), current)
  assert.equal(legacy.frames.filter(f => f.type === "prefs_changed").length, 2)
  clients.forEach(c => c.close())
  await relay.close()
  relay = await boot(dir)
  const restored = (await connect()).prefs
  assert.deepEqual([restored.rev, restored.navRev, restored.navEdit, restored.subset.mobileNav], [3, 3, "second", "list"])
  assert.equal("navRev" in (await connect(CAPS)).prefs, false)
})

test("queued choices belong to the authenticated relay, account and login, including after a page reload", () => {
  const row = { rev: 4, navRev: 2, subset: { mobileNav: "list" } }
  for (const [field, value] of [["loginId", "two"], ["relayId", "ws://localhost:7102/"], ["accountId", "other"]]) {
    const { client, cache, login } = navClient()
    login(row)
    client.disconnect()
    client.choose("drawer")
    assert.equal(cache.size, 1)
    const reload = navClient(cache)
    reload.login(row, { ...owner, [field]: value })
    assert.deepEqual(reload.frames, [])
    assert.deepEqual(reload.adopted, ["list"])
    assert.equal(cache.size, 0)
  }
  const { client, cache, login, frames } = navClient()
  login(row)
  client.choose("drawer")
  client.choose("list")
  assert.equal(frames.length, 1, "one in flight")
  client.disconnect()
  const next = navClient(cache)
  next.login({ rev: 6, navRev: 5, navEdit: frames[0].id, subset: { mobileNav: "drawer", theme: "night" } })
  assert.deepEqual(next.frames.map(f => [f.subset, f.expectedNavRev]), [[{ mobileNav: "list" }, 5]], "the previous lost receipt was ours")
  next.client.reset()
  assert.equal(cache.size, 0)
  assert.equal(next.client.choose("drawer"), false, "after logout no upstream write")
})

test("a navigation receipt that is only in memory survives a restart from the last saved revision", () => {
  const row = { rev: 4, navRev: 2, subset: { mobileNav: "list" } }
  const { client, cache, login, frames, states } = navClient()
  login(row)
  client.choose("drawer")
  const volatile = { rev: 5, navRev: 5, navEdit: frames[0].id, persisted: false, subset: { mobileNav: "drawer" } }
  client.receive({ ...volatile, type: "prefs_saved", id: frames[0].id })
  assert.equal(cache.size, 1)
  assert.equal(states.at(-1), "saving")
  assert.equal(frames.length, 1, "the relay owns disk retries")
  const live = navClient(cache)
  live.login(volatile)
  assert.equal(live.frames.length, 0)
  assert.equal(cache.size, 1)
  const restarted = navClient(cache)
  restarted.login(row)
  assert.equal(restarted.frames.length, 1)
  assert.equal(restarted.frames[0].expectedNavRev, 2)
  assert.deepEqual(restarted.frames[0].subset, { mobileNav: "drawer" })
  restarted.client.receive({ type: "prefs_saved", id: restarted.frames[0].id,
    rev: 5, navRev: 5, subset: { mobileNav: "drawer" } })
  assert.equal(cache.size, 0)
  assert.equal(restarted.states.at(-1), "ready")
})

test("navigation keeps the last disk base across several memory-only edits and an offline restart", () => {
  for (const overlap of [true, false]) {
    const { client, cache, login, frames } = navClient()
    login(null)
    client.choose("drawer")
    if (overlap) client.choose("list")
    const acknowledge = (n, mobileNav) => client.receive({
      type: "prefs_saved", id: frames[n].id, rev: n + 1, navRev: n + 1, navEdit: frames[n].id,
      subset: { mobileNav }, persisted: false,
    })
    acknowledge(0, "drawer")
    if (!overlap) client.choose("list")
    assert.equal(frames.length, 2)
    acknowledge(1, "list")
    client.disconnect()
    const again = navClient(cache)
    again.login(null)
    assert.deepEqual(again.frames.map(f => [f.subset.mobileNav, f.expectedNavRev]), [["list", 0]])
  }
})

test("a peer sees temporary navigation storage status until confirmation without applying the choice twice", () => {
  const row = { rev: 3, navRev: 2, navEdit: "edit-2", subset: { mobileNav: "drawer" } }
  for (const connected of [true, false]) {
    const { client, cache, login, frames, states, adopted } = navClient()
    const live = { ...row, persisted: false, savedNavRev: 1 }
    if (connected) {
      login(null)
      client.receive({ type: "prefs_changed", ...live })
    } else login(live)
    assert.equal(states.at(-1), "saving")
    assert.deepEqual(adopted, ["drawer"])
    client.receive({ type: "prefs_changed", ...row })
    assert.equal(states.at(-1), "ready")
    assert.deepEqual(adopted, ["drawer"])
    assert.equal(cache.size, 0)
    assert.deepEqual(frames, [])
  }
})

test("a newly joined viewer can restore its own choice after an earlier in-memory edit disappears", () => {
  const { client, cache, login, frames } = navClient()
  login({ rev: 3, navRev: 3, navEdit: "other", subset: { mobileNav: "drawer" }, persisted: false, savedNavRev: 0 })
  client.choose("list")
  client.receive({ type: "prefs_saved", id: frames[0].id, rev: 4, navRev: 4, navEdit: frames[0].id,
    subset: { mobileNav: "list" }, persisted: false, savedNavRev: 0 })
  client.disconnect()
  const restarted = navClient(cache)
  restarted.login(null)
  assert.deepEqual(restarted.frames.map(f => [f.subset.mobileNav, f.expectedNavRev]), [["list", 0]])
})

test("the matching durable revision retires only its own pending navigation choice", () => {
  const row = { rev: 1, navRev: 1, subset: { mobileNav: "list" } }
  const { client, cache, login, frames, states } = navClient()
  login(row)
  client.choose("drawer")
  const prior = frames[0].id
  const snapshot = { rev: 2, navRev: 2, navEdit: prior, subset: { mobileNav: "drawer" } }
  client.receive({ ...snapshot, type: "prefs_saved", id: prior, persisted: false })
  client.receive({ ...snapshot, type: "prefs_changed", persisted: false })
  client.receive({ ...snapshot, type: "prefs_changed", navEdit: "other" })
  client.receive({ ...snapshot, type: "prefs_changed", subset: row.subset })
  assert.equal(cache.size, 1)
  assert.equal(frames.length, 1)
  client.receive({ ...snapshot, type: "prefs_changed" })
  assert.equal(cache.size, 0)
  assert.equal(states.at(-1), "ready")
  client.choose("list")
  const later = { ...row, rev: 3, navRev: 3, navEdit: frames[1].id }
  client.receive({ ...later, type: "prefs_saved", id: frames[1].id, persisted: false })
  client.receive({ ...snapshot, type: "prefs_changed" })
  assert.equal(cache.size, 1)
  client.receive({ ...snapshot, type: "prefs_changed", rev: 4, navRev: 4, navEdit: "another" })
  assert.equal(cache.size, 0)
  assert.equal(states.at(-1), "conflict")
  assert.equal(frames.length, 2)
})

test("a temporary read failure never seeds defaults. Recovery wins on conflict and keeps offline edits when applicable", () => {
  const { client, frames, adopted, states, login } = navClient()
  login(undefined)
  client.choose("drawer")
  assert.deepEqual(frames, [])
  client.receive({ type: "prefs_changed", subset: { mobileNav: "list" }, navRev: 8, rev: 9 })
  assert.deepEqual(frames, [])
  assert.deepEqual(adopted, ["list"])
  assert.equal(states.at(-1), "conflict")
  client.disconnect()
  client.choose("drawer")
  login(undefined)
  assert.equal(frames.length, 0)
  client.receive({ type: "prefs_changed", subset: { mobileNav: "list", size: 16 }, navRev: 8, rev: 10 })
  assert.equal(frames.length, 1)
  assert.equal(frames[0].expectedNavRev, 8)
  client.receive({ type: "prefs_saved", id: frames[0].id, conflict: true, subset: { mobileNav: "list" }, navRev: 12, rev: 12 })
  assert.equal(states.at(-1), "conflict")
  assert.equal(adopted.at(-1), "list")
})

test("temporary rate limits coalesce edits, erase stale timers on logout, and match only their own request", async () => {
  const { client, frames, login } = navClient()
  login(null)
  client.choose("list")
  assert.equal(client.rejected("other", "rate_limited"), false)
  assert.equal(client.rejected(frames[0].id, "rate_limited"), true)
  for (let i=0;i<39;i++) client.choose(i%2 === 0 ? "drawer" : "list")
  assert.equal(frames.length, 1)
  await sleep(455)
  assert.deepEqual(frames.map(f => f.subset.mobileNav), ["list", "drawer"])
  client.rejected(frames[1].id, "server_error")
  client.reset()
  await sleep(780)
  assert.equal(frames.length, 2)
})

test("legacy receipts without ids still converge after peer changes. No automatic offline replay on legacy relays", () => {
  const { client, frames, adopted, login } = navClient()
  login(null, owner, CAPS)
  client.choose("drawer")
  client.receive({ type: "prefs_changed", rev: 1, subset: { mobileNav: "list" } })
  client.receive({ type: "prefs_saved", rev: 2 })
  assert.deepEqual(adopted, ["drawer"])
  client.disconnect()
  assert.equal(client.choose("list"), false)
  login({ rev: 2, subset: { mobileNav: "drawer" } }, owner, CAPS)
  assert.equal(frames.length, 1)
  login(undefined, owner, [])
  assert.equal(client.choose("drawer"), false)
  assert.equal(frames.length, 1)
})
