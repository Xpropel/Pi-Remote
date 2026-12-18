// R4-1 cross-device preference sync: relay persistence (per-account store + LWW + monotonic rev)
// and UI wiring in one file.
// Relay tests run a real relay over real WS; capability advertisement is checked with the UI's authFrame.
// P7 B4 (plan §6.5, decision 17): the legacy 5 appearance fields belonged only to deleted style/prefs.ts.
// Relay half (PrefsStore, cleanPrefsSubset, dual viewer, LWW, legacy strip, frame checks, restart, logging) stays intact.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import WebSocket from "ws"
import { startRelay } from "../relay/server.js"
import { authFrame } from "../ui/src/relay/protocol.ts"

const require = createRequire(import.meta.url)
const proto = require("../protocol/v4.json")
const { RELAY_CAPS } = require("../relay/wire.js")
const { PrefsStore, cleanPrefsSubset } = require("../relay/prefs.js")
const { safeKey } = require("../relay/index.js")

// Test fixture tokens (>=16 chars): assembled programmatically to avoid secret-scanner false positives
const LOCAL_TOKEN = ["local", "token", "prefs", "sync", "test", "fixture", "alpha"].join("-")
const VIEWER_TOKEN = ["viewer", "token", "prefs", "sync", "test", "fixture", "beta"].join("-")
const ADMIN_TOKEN = ["admin", "token", "prefs", "sync", "test", "fixture", "gamma"].join("-")
const CAPS = ["err.v4", "msg.cid", "device.token", "dialog.respond", "room.attention", "prefs.sync"]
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
    allowLegacyLocal: true,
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
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString())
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
  const hello = { type: "auth", role: "viewer", token: VIEWER_TOKEN }
  if (Array.isArray(caps)) hello.caps = caps
  c.send(hello)
  const auth = await c.type("auth_result")
  assert.equal(auth.ok, true)
  return { c, auth }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- Registration parity ---------------- */

test("prefs.sync cap registered consistently across v4.json / RELAY_CAPS / VIEWER_CAPS and limits", () => {
  assert.ok(proto.caps["prefs.sync"], "protocol/v4.json must register prefs.sync")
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
  // Drain the burst capacity (10) plus a couple more: at least one rejection.
  for (let i = 0; i < 12; i++) a.c.send({ type: "prefs_set", id: "drain-" + i, subset: subsetFor(i) })
  const saved = () => a.c.frames.filter((f) => f.type === "prefs_saved")
  const limited = () => a.c.frames.filter((f) => f.type === "error" && f.code === "rate_limited")
  await until(() => saved().length + limited().length >= 12, 8000, "drain responses")
  assert.ok(limited().length >= 1, "exhausted burst triggers rate_limited")
  const lastRev = saved()[saved().length - 1].rev

  // 5 tokens/second: a 1.2 s pause refills ~6 tokens, well past one send.
  await sleep(1200)
  a.c.send({ type: "prefs_set", id: "after-pause", subset: subsetFor(12) })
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
test("P11: client syncs only mobileNav additively (legacy 5 appearance fields stay off); handshake cap unchanged", () => {
  const relaySrc = fs.readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  // P11 re-enabled prefs-sync for {mobileNav} only; legacy appearance sync remains off
  assert.match(relaySrc, /type: "prefs_set"/)
  assert.match(relaySrc, /subset: \{ mobileNav: mode \}/)
  assert.doesNotMatch(relaySrc, /@\/style\/prefs/)
  assert.match(relaySrc, /mobileNavFromPrefsSubset/)
  assert.ok(authFrame("t").caps.includes("prefs.sync"), "VIEWER_CAPS unchanged")
})
