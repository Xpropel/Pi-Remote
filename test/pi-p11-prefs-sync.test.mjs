// P11 B0: prefs additions + mobileNav prefs-sync (additive) tests.
// Covers: PiPrefs migration defaults/invalid/clamp (version unchanged); cleanPrefsSubset allowlist/enums/legacy compatibility;
// live relay cross-device sync (A sets drawer -> B reads -> B sets list -> A receives broadcast); width/collapsed excluded from sync subset;
// serverName additive (auth_result + healthz; UI fallback when missing covered in pi-p11-framework).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const WebSocket = require("ws")
const { startRelay } = require("../relay/server.js")
const { cleanPrefsSubset } = require("../relay/prefs.js")
const prefs = await import("../ui/src/pi/model/prefs.ts")
const { viewerHandshake } = await import("../ui/src/relay/protocol.ts")

const LOCAL_TOKEN = "p11-test-local-token-00001"
const VIEWER_TOKEN = "p11-test-viewer-token-001"
const ADMIN_TOKEN = "p11-test-admin-token-0001"

function mkTemp() { return fs.mkdtempSync(path.join(os.tmpdir(), "pi-p11-prefs-")) }
async function bootRelay(dataDir, extra = {}) {
  return startRelay({
    localPort: 0, viewerPort: 0, dataDir, quiet: true, exitOnListenError: false,
    localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN, adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10, perMessageDeflate: false, ...extra,
  })
}
function viewerClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
    const frames = []
    const waiters = []
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString())
      frames.push(msg)
      for (const w of [...waiters]) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(msg); break }
    })
    ws.once("error", reject)
    ws.once("open", () => resolve({
      ws, frames,
      send(o) { ws.send(JSON.stringify(o)) },
      wait(pred, ms = 4000, what = "frame") {
        const hit = frames.find((f) => !f.__taken && pred(f))
        if (hit) { hit.__taken = true; return Promise.resolve(hit) }
        return new Promise((res, rej) => {
          const w = { pred, resolve: (m) => { m.__taken = true; res(m) }, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`Timed out waiting for ${what}`)) }, ms) }
          waiters.push(w)
        })
      },
      type(t, extraPred = () => true, ms) { return this.wait((f) => f.type === t && extraPred(f), ms, t) },
      close() { try { ws.terminate() } catch {} },
    }))
  })
}
async function viewerAuth(relay) {
  const v = await viewerClient(relay.viewerPort)
  v.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5, caps: ["prefs.sync"] })
  const auth = await v.type("auth_result")
  assert.equal(auth.ok, true)
  return v
}

test("PiPrefs additions: defaults list/272/expanded/persistent-search-off; invalid fallbacks; width clamp; version unchanged", () => {
  assert.equal(prefs.PI_PREFS_VERSION, 1)
  const d = prefs.migratePiPrefs(null)
  assert.equal(d.mobileNav, "list")
  assert.equal(d.sidebarWidth, 272)
  assert.equal(d.sidebarCollapsed, false)
  assert.equal(d.sidebarPersistentSearch, false)
  const bad = prefs.migratePiPrefs({ mobileNav: "drawer2", sidebarWidth: 9999, sidebarCollapsed: "yes", sidebarPersistentSearch: 1 })
  assert.equal(bad.mobileNav, "list")
  assert.equal(bad.sidebarWidth, 360)
  assert.equal(bad.sidebarCollapsed, false)
  assert.equal(bad.sidebarPersistentSearch, false)
  assert.equal(prefs.migratePiPrefs({ mobileNav: "drawer", sidebarWidth: 100 }).mobileNav, "drawer")
  assert.equal(prefs.migratePiPrefs({ sidebarWidth: 100 }).sidebarWidth, 220)
  assert.equal(prefs.migratePiPrefs({ sidebarWidth: 288 }).sidebarWidth, 288)
  const changed = prefs.setPiPref(d, "mobileNav", "drawer")
  assert.equal(changed.prefs.mobileNav, "drawer")
  assert.deepEqual(prefs.prefsSyncSubsetOf({ mobileNav: "drawer" }), { mobileNav: "drawer" })
  assert.equal(prefs.mobileNavFromPrefsSubset({ mobileNav: "list" }), "list")
  assert.equal(prefs.mobileNavFromPrefsSubset({ mobileNav: "bogus" }), null)
  assert.equal(prefs.mobileNavFromPrefsSubset(undefined), null)
  assert.equal(prefs.mobileNavFromPrefsSubset({}), null)
})

test("relay cleanPrefsSubset (additive): allows mobileNav enum, keeps legacy fields, drops unknown fields", () => {
  assert.deepEqual(cleanPrefsSubset({ mobileNav: "drawer" }), { mobileNav: "drawer" })
  assert.deepEqual(cleanPrefsSubset({ mobileNav: "list" }), { mobileNav: "list" })
  assert.equal(cleanPrefsSubset({ mobileNav: "drawer2" }), null)
  assert.equal(cleanPrefsSubset({ mobileNav: 1 }), null)
  assert.deepEqual(cleanPrefsSubset({ theme: "night", mobileNav: "list" }), { theme: "night", mobileNav: "list" }, "legacy appearance field stays compatible")
  assert.deepEqual(cleanPrefsSubset({ theme: "night", sidebarWidth: 300, sidebarCollapsed: true, faces: "x" }), { theme: "night" }, "device-local and unknown fields are excluded from sync")
  assert.deepEqual(cleanPrefsSubset({ sidebarWidth: 300 }), null, "device-local fields only yields null")
})

test("live relay cross-device sync: A sets drawer -> B reads snapshot; B sets list -> A receives prefs_changed", async () => {
  const dir = mkTemp()
  const relay = await bootRelay(dir)
  try {
    const a = await viewerAuth(relay)
    a.send({ type: "prefs_set", subset: { mobileNav: "drawer" } })
    const saved = await a.type("prefs_saved")
    assert.ok(saved.rev >= 1)
    // Device B (another viewer connection) receives the account snapshot on auth.
    const b = await viewerAuth(relay)
    assert.equal(b.frames.find((f) => f.type === "auth_result").prefs.subset.mobileNav, "drawer")
    // B switches back to list -> A receives broadcast (sender gets no echo).
    b.send({ type: "prefs_set", subset: { mobileNav: "list" } })
    const changed = await a.type("prefs_changed")
    assert.equal(changed.subset.mobileNav, "list")
    // Reconnecting viewer restores the latest persisted value.
    b.close()
    const c = await viewerAuth(relay)
    assert.equal(c.frames.find((f) => f.type === "auth_result").prefs.subset.mobileNav, "list")
    a.close(); c.close()
  } finally {
    await relay.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("serverName additive: auth_result sends only when non-empty; healthz includes it; missing field handled cleanly", async () => {
  const server = serverName => viewerHandshake({
    type: "auth_result", ok: true, proto: 5, auth: "token", requireAdminForCommands: false, serverName, boot: "test", accountId: "admin", caps: [],
    devices: [], rooms: [], inbox: [], rosterRev: 1, cleanupPending: false,
  }).server
  assert.equal(server().serverName, undefined)
  assert.equal(server("Shanghai Relay").serverName, "Shanghai Relay")
  assert.equal(server("   ").serverName, undefined)
  assert.equal(server("x".repeat(100)).serverName.length, 64)
  const dir = mkTemp()
  const relay = await bootRelay(dir, { serverName: "Shanghai Relay" })
  try {
    const v = await viewerAuth(relay)
    assert.equal(v.frames.find((f) => f.type === "auth_result").serverName, "Shanghai Relay")
    const res = await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`)
    const body = await res.json()
    assert.equal(body.serverName, "Shanghai Relay")
    v.close()
  } finally {
    await relay.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  // No serverName configured: auth_result omits the field (client falls back to hostname).
  const dir2 = mkTemp()
  const relay2 = await bootRelay(dir2)
  try {
    const v = await viewerAuth(relay2)
    assert.equal("serverName" in v.frames.find((f) => f.type === "auth_result"), false)
    v.close()
  } finally {
    await relay2.close()
    fs.rmSync(dir2, { recursive: true, force: true })
  }
})


test("mobileNav adoption logic: only adopts on server value change so local toggles never revert to stale server state", () => {
  const fs = require("node:fs")
  const path = require("node:path")
  const src = fs.readFileSync(path.join(process.cwd(), "ui/src/pi/PersonalRelay.tsx"), "utf8")
  assert.match(src, /lastAdoptedNav/, "tracks last adopted server value to avoid reverting local clicks")
  assert.match(src, /localNavRef\.current = ui\.prefs\.mobileNav/, "reads current local value via ref instead of adding mobileNav to deps")
  assert.match(src, /if \(!syncedNav \|\| syncedNav === lastAdoptedNav\.current\) return/, "does not re-adopt unchanged server value")
  assert.doesNotMatch(src, /\}, \[syncedNav, ui\.prefs\.mobileNav, act\]\)/, "adoption effect must not depend on local mobileNav")
})
