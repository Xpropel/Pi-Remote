// Session title chain: session name -> first message -> workspace name; device label
// (PI_REMOTE_LABEL, e.g. "My Computer") is never used as a session title, and raw session IDs
// never appear in the title slot. Verified across web, extension, relay, and legacy fallback.
// Node >= 22.18 strips TS types natively so relative .ts imports load directly.
import { page } from "./helpers/catalog.cjs"
import { observeRoster, rosterQuery } from "./helpers/observe-roster.cjs"
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { createJiti } from "jiti"
import { UNTITLED_SESSION_TITLE, roomTitle, sessionTitleOf } from "../ui/src/relay/titleText.ts"
import { mergeDeviceSessions } from "../ui/src/relay/devices.ts"
import { attentionRoomTitle } from "../ui/src/relay/attention.ts"
import { lazyRoomFromRow } from "../ui/src/relay/lazySession.ts"
import { inboxEntryTitleOf } from "../ui/src/pi/model/inboxView.ts"
import { attentionTitledBySessions, sidebarDataOf } from "../ui/src/pi/model/sidebarSource.ts"

const require = createRequire(import.meta.url)
const WebSocket = require("ws")
const { startRelay } = require("../relay/server.js")

// Extension reads env vars at module load time: set PI_REMOTE_LABEL to a device label first
process.env.PI_REMOTE_LABEL = "My Computer"
process.env.PI_REMOTE_LOG = path.join(os.tmpdir(), "pi-remote-session-title-test.log")
process.env.PI_REMOTE_TOKEN = ""
delete process.env.PI_REMOTE_DEVICE_ID
delete process.env.PI_REMOTE_ACCOUNT
delete process.env.PI_REMOTE_DEVICE_NAME
delete process.env.PI_REMOTE_ALWAYS_ONLINE
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const device = { id: "fc2f1b28", accountId: "admin", name: "Windows", platform: "windows", online: true, projects: [], lastAttachAt: 1 }
/** Legacy extension room registration: unnamed room carries device label in `label`. */
const oldRoom = (id, extra = {}) => ({
  id, label: "My Computer", name: null, cwd: "D:\\pi-e2e\\s3", online: true, busy: false, viewers: 0, deviceId: device.id, ...extra,
})
const entry = (id, extra = {}) => ({
  id, cwd: "D:\\pi-e2e\\s3", messageCount: 2, updatedAt: 5, active: false, online: false, ...extra,
})

/* ---------------- Web: single title resolution path ---------------- */

test("sessionTitleOf: session name -> first message (cleaned) -> workspace name -> placeholder; ignores label and id", () => {
  assert.equal(sessionTitleOf({ name: "Login refactor", firstMessage: "Please check", cwd: "D:\\work\\app" }), "Login refactor")
  assert.equal(sessionTitleOf({ name: "  ", firstMessage: "Please\n  check", cwd: "D:\\work\\app" }), "Please check")
  assert.equal(sessionTitleOf({ firstMessage: "\u0007", cwd: "D:\\work\\app\\" }), "app")
  assert.equal(sessionTitleOf({ label: "My Computer", id: "0f3c9a7e-5d1b-4c2a-9e8f-123456789abc" }), UNTITLED_SESSION_TITLE)
  assert.equal(sessionTitleOf(null, undefined), UNTITLED_SESSION_TITLE)
  // Across sources, any session name outranks any firstMessage regardless of argument order
  assert.equal(sessionTitleOf({ firstMessage: "First msg" }, { name: "Name from list" }), "Name from list")
  assert.equal(sessionTitleOf({ cwd: "/w/a" }, { firstMessage: "First msg" }), "First msg")
})

test("legacy extension (label='My Computer', no sessionName): falls back to first message then workspace name", () => {
  const rooms = [
    oldRoom("a", { firstMessage: "Fix login page" }),
    oldRoom("b", { firstMessage: "Run test suite", cwd: "D:\\pi-e2e\\s4" }),
    oldRoom("c", { cwd: "D:\\pi-e2e\\s6" }),
  ]
  const rows = mergeDeviceSessions(device, rooms, [])
  assert.deepEqual(
    rows.map((row) => [row.id, row.title]).sort(),
    [["a", "Fix login page"], ["b", "Run test suite"], ["c", "s6"]],
  )
  assert.deepEqual(rooms.map(attentionRoomTitle), ["Fix login page", "Run test suite", "s6"])
})

test("explicit session name (/name or web rename) wins everywhere; room label never does", () => {
  const named = oldRoom("a", { label: "My Computer", name: "Login refactor", firstMessage: "Fix login page" })
  assert.equal(mergeDeviceSessions(device, [named], [])[0].title, "Login refactor")
  assert.equal(attentionRoomTitle(named), "Login refactor")
  const rows = mergeDeviceSessions(device, [oldRoom("a", { firstMessage: "Fix login page" })], [entry("a", { name: "Renamed in list", firstMessage: "Fix login page" })])
  assert.equal(rows[0].title, "Renamed in list")
})

test("synthetic lazy room: derived title does not pose as session name so later real name wins", () => {
  const row = {
    id: "z", deviceId: device.id, title: "Fix login page", firstMessage: "Fix login page", cwd: "D:\\pi-e2e\\s3",
    online: false, busy: false, viewers: 0, messageCount: 2, updatedAt: 5, openable: false,
  }
  const lazy = lazyRoomFromRow(row)
  assert.equal(lazy.name, null)
  assert.equal(attentionRoomTitle(lazy), "Fix login page")
  const merged = mergeDeviceSessions(device, [lazy], [entry("z", { name: "Later rename", firstMessage: "Fix login page" })])
  assert.equal(merged[0].title, "Later rename")
  const namedLazy = lazyRoomFromRow({ ...row, title: "Login refactor" })
  assert.equal(namedLazy.name, "Login refactor", "title differing from firstMessage and cwd is treated as session name")
  assert.equal(attentionRoomTitle(namedLazy), "Login refactor")
})

test("inbox title: sidebar row first (with time suffix), then room, then device name, then 'Sessions'", () => {
  const item = { key: "turn:a:1", accountId: "admin", roomId: "a", deviceId: device.id, kind: "done", subkind: "turn", at: 1 }
  const rooms = new Map([["a", oldRoom("a", { firstMessage: "Fix login page" })]])
  const rows = new Map([["a", { id: "a", title: "Fix login page · 14:05" }]])
  const devices = new Map([[device.id, device]])
  assert.equal(inboxEntryTitleOf(item, rooms, rows, devices), "Fix login page · 14:05")
  assert.equal(inboxEntryTitleOf(item, rooms, new Map(), devices), "Fix login page")
  assert.equal(inboxEntryTitleOf(item, new Map(), new Map(), devices), "Windows")
  assert.equal(inboxEntryTitleOf({ ...item, deviceId: null }, new Map(), new Map(), new Map()), "Sessions")
})

test("sidebar attention item matches sidebar row title including duplicate time suffix", () => {
  const twin = (id, createdAt, extra = {}) => oldRoom(id, { firstMessage: "Run test suite", createdAt, lastActivity: createdAt, ...extra })
  const rooms = [
    twin("a", Date.UTC(2026, 10, 13, 6, 5)),
    twin("b", Date.UTC(2026, 10, 13, 7, 30), { waiting: [{ dialogId: "d1", title: "Confirm delete?", startedAt: 9, answerable: true }] }),
  ]
  const data = sidebarDataOf({
    devices: [device], rooms, sessionsByDevice: {}, roomId: "a",
    dialogs: [], uiPrompt: null, turnEnd: null, roomTurnEnds: [], selectedDevice: device,
  })
  const row = data.sessions.find((s) => s.id === "b")
  assert.match(row.title, /^Run test suite · /, "two live sessions with same cwd/firstMessage get start-time suffix")
  const waiting = data.attention.find((i) => i.roomId === "b" && i.kind === "waiting")
  assert.equal(waiting.title, row.title)
})

test("attentionTitledBySessions: leaves device-offline, mismatched device, and rowless items untouched", () => {
  const items = [
    { key: "device:x", kind: "device-offline", roomId: "", deviceId: "x", dialogId: null, title: "Mac", detail: "", at: 0 },
    { key: "dialog:a:1", kind: "waiting", roomId: "a", deviceId: device.id, dialogId: "1", title: "Old title", detail: "", at: 1 },
    { key: "dialog:b:1", kind: "waiting", roomId: "b", deviceId: "other", dialogId: "1", title: "Other device", detail: "", at: 2 },
    { key: "turn:c:1", kind: "done", roomId: "c", deviceId: null, dialogId: null, title: "No row", detail: "", at: 3 },
  ]
  const sessions = [
    { id: "a", deviceId: device.id, title: "Row title a" },
    { id: "b", deviceId: device.id, title: "Row title b" },
  ]
  assert.deepEqual(attentionTitledBySessions(items, sessions).map((i) => i.title), ["Mac", "Row title a", "Other device", "No row"])
})

test("the page and the connected session use the same fallback chain", () => {
  assert.equal(roomTitle(null), "Select a session")
  for (const room of [{ name: "Personal", firstMessage: "Example" }, { firstMessage: "Line 1\\nLine 2" }, { cwd: "/work" }]) {
    assert.equal(roomTitle(room), sessionTitleOf(room))
  }
  const hooks = fs.readFileSync(new URL("../ui/src/chat/hooks.ts", import.meta.url), "utf8")
  assert.match(hooks, /import \{ roomTitle \} from "@\/relay\/titleText"/)
})

/* ---------------- Extension: label excludes device label; sessionName sent separately ---------------- */

test("extension: PI_REMOTE_LABEL excluded from room label; room_register and room_label include sessionName", () => {
  const bridge = new ext.Bridge()
  bridge.platform = "win32"
  bridge.roomId = "r1"
  bridge.cwd = "D:\\pi-e2e\\s3"
  const unnamed = bridge.roomPayload()
  assert.equal(unnamed.label, "s3", "unnamed room uses directory name, not device label")
  assert.equal(unnamed.sessionName, null)
  bridge.sessionName = "Login refactor"
  assert.equal(bridge.roomPayload().label, "Login refactor")
  assert.equal(bridge.roomPayload().sessionName, "Login refactor")

  const sent = []
  bridge.send = (frame) => {
    sent.push(frame)
    return true
  }
  bridge.emitEvent = () => {}
  bridge.syncOutboundQueue = () => {}
  bridge.enqueueManifest = () => {}
  bridge.authed = true
  bridge.forward({ type: "session_info_changed", name: "New name" })
  assert.deepEqual(sent.find((f) => f.type === "room_label"), { type: "room_label", room: "r1", label: "New name", sessionName: "New name" })
})

/* ---------------- Relay: source of room_list.name ---------------- */

const LOCAL_TOKEN = "session-title-local-token-9f2c"
const VIEWER_TOKEN = "session-title-viewer-token-4b7e"

async function bootRelay(t) {
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-title-")),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
  })
  t.after(() => relay.close())
  return relay
}

/** Frame-receiving client: checks buffered frames from `from`, then waits for incoming frames. */
async function client(t, port, hello) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const frames = []
  const waiters = []
  const observe = observeRoster()
  ws.on("message", (data) => {
    const frame = observe(JSON.parse(data.toString()))
    frames.push(frame)
    for (const w of [...waiters]) {
      if (!w.pred(frame)) continue
      waiters.splice(waiters.indexOf(w), 1)
      clearTimeout(w.timer)
      w.resolve(frame)
    }
  })
  await new Promise((resolve, reject) => {
    ws.once("open", resolve)
    ws.once("error", reject)
  })
  t.after(() => ws.terminate())
  const api = {
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
    wait(pred, what = "frame", ms = 3000, from = 0) {
      const hit = frames.slice(from).find(pred)
      if (hit) return Promise.resolve(hit)
      return new Promise((resolve, reject) => {
        const w = { pred, resolve, timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1)
          reject(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`))
        }, ms) }
        waiters.push(w)
      })
    },
  }
  api.send(hello)
  api.auth = await api.wait(f => f.type === "auth_result", "auth_result")
  return api
}

const roomIn = (list, id) => (list.type === "roster" && Array.isArray(list.rooms) ? list.rooms.find((r) => r.id === id) : undefined)

test("relay: sessionName from new extension immediately populates room_list.name; room_label updates without manifest", async (t) => {
  const relay = await bootRelay(t)
  const extension = await client(t, relay.localPort, { type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN })
  extension.send({ type: "room_register", room: { id: "r-new", label: "Login refactor", sessionName: "Login refactor", cwd: "D:\\pi-e2e\\s3", epoch: 1, instance: "i-new" } })
  await extension.wait((f) => f.type === "room_registered", "room_registered")
  const viewer = await client(t, relay.viewerPort, { type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN })
  viewer.send(rosterQuery())
  await viewer.wait((f) => roomIn(f, "r-new")?.name === "Login refactor", "room_list with session name")

  extension.send({ type: "room_label", room: "r-new", label: "New name", sessionName: "New name" })
  const renamed = await viewer.wait((f) => roomIn(f, "r-new")?.name === "New name", "renamed room_list")
  assert.equal(roomIn(renamed, "r-new").label, "New name")
})

test("relay: legacy extension (no sessionName) and sessionName=null fall back to session index; label passes through", async (t) => {
  const relay = await bootRelay(t)
  const DEV = "dev-title"
  const win = await client(t, relay.localPort, {
    type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps: [],
    client: { kind: "attach", version: "5.0.0", platform: "windows" },
  })
  win.send({ type: "device_register", device: { sessionAccess: "all", id: DEV, name: "Windows", platform: "windows", projects: [] } })
  await win.wait((f) => f.type === "room_list", "device room_list")
  const beforeManifest = win.frames.length
  win.send(page(win.auth.manifestBatch.generation, 1, [
      { id: "s-old", path: "/sessions/--s3--/1700000000000_s-old.jsonl", cwd: "D:\\pi-e2e\\s3", name: "Name from index", firstMessage: "Fix login page", updatedAt: Date.now() },
      { id: "s-null", path: "/sessions/--s3--/1700000000001_s-null.jsonl", cwd: "D:\\pi-e2e\\s3", name: "Index name", firstMessage: "Run test suite", updatedAt: Date.now() },
    ], {
    deviceId: DEV, full: true, coverage: "tree",
  }))
  assert.ok((await win.wait(f => f.type === "session_manifest_applied", "catalog commit", 3000, beforeManifest)).ok)
  const oldExt = await client(t, relay.localPort, { type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN })
  oldExt.send({ type: "room_register", room: { id: "s-old", label: "My Computer", cwd: "D:\\pi-e2e\\s3", deviceId: DEV, epoch: 1, instance: "i-old" } })
  await oldExt.wait((f) => f.type === "room_registered", "room_registered")
  const newExt = await client(t, relay.localPort, { type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN })
  newExt.send({ type: "room_register", room: { id: "s-null", label: "s3", sessionName: null, cwd: "D:\\pi-e2e\\s3", deviceId: DEV, epoch: 1, instance: "i-null" } })
  await newExt.wait((f) => f.type === "room_registered", "room_registered")

  const viewer = await client(t, relay.viewerPort, { type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN })
  viewer.send(rosterQuery())
  const list = await viewer.wait((f) => roomIn(f, "s-old")?.online === true && roomIn(f, "s-null")?.online === true, "both rooms online")
  assert.equal(roomIn(list, "s-old").name, "Name from index")
  assert.equal(roomIn(list, "s-old").label, "My Computer", "relay preserves label verbatim; web UI ignores it for titles")
  assert.equal(roomIn(list, "s-null").name, "Index name", "null sessionName from older pi must not overwrite index name")
})

test("same-title grouping keeps workspace and title boundaries separate on every platform", () => {
  for (const platform of ["linux", "macos", "windows"]) {
    const rooms = [
      oldRoom("one", { name: "build", cwd: "/dev/a", createdAt: 1 }),
      oldRoom("two", { name: "uild", cwd: "/dev/ab", createdAt: 1 }),
      oldRoom("three", { name: "build", cwd: "/other/a", createdAt: 1 }),
    ]
    assert.deepEqual(mergeDeviceSessions({ ...device, platform }, rooms, []).map(row => row.title), ["build", "uild", "build"])
    const same = oldRoom("four", { name: "build", cwd: "/dev/a/", createdAt: 1 })
    const next = mergeDeviceSessions({ ...device, platform }, [...rooms, same], [])
    assert.match(next[0].title, /^build · /)
    assert.notEqual(next[3].title, next[0].title)
    assert.equal(next[1].title, "uild")
    assert.equal(next[2].title, "build")
  }
})

test("a newer generation cannot inherit the old file's title, parent, preview, model or message count", () => {
  const old = entry("same", {
    name: "Old title", firstMessage: "Old preview", messageCount: 200, lastModel: { modelId: "old" },
    path: "/sessions/old.jsonl", fileRevision: "old", parentSession: "/sessions/parent.jsonl", lastThinkingLevel: "high",
  })
  const parent = entry("parent", { name: "Old parent", path: old.parentSession })
  const current = oldRoom("same", { clearedAt: 25, firstMessage: "New message" })
  const rows = mergeDeviceSessions(device, [current], [old, parent])
  const fresh = rows.find(row => row.id === current.id)
  assert.equal(fresh.title, "New message")
  assert.equal(fresh.firstMessage, "New message")
  assert.equal(fresh.clearedAt, 25)
  assert.equal(fresh.messageCount, 0)
  for (const key of ["lastModel", "lastThinkingLevel", "parentLabel", "path", "fileRevision"]) assert.equal(fresh[key], undefined, key)
  const [matching] = mergeDeviceSessions(device, [current], [{ ...old, clearedAt: 25, name: "Saved title" }])
  assert.equal(matching.title, "Saved title")
  assert.equal(matching.fileRevision, "old")
})

test("ambiguous filenames do not consume unrelated entries, and a direct ID keeps priority", () => {
  const path = "file.jsonl"
  const a = entry("a", { path: "/one/" + path, name: "A" })
  const b = entry("b", { path: "/two/" + path, name: "B" })
  const other = oldRoom(path, { firstMessage: "Other" })
  for (const rows of [[a, b], [b, a]]) {
    const merged = mergeDeviceSessions(device, [other], rows)
    assert.equal(merged[0].title, "Other")
    assert.deepEqual(new Set(merged.map(row => row.id)), new Set([path, "a", "b"]))
  }
  const direct = mergeDeviceSessions(device, [oldRoom("a"), other], [a])
  assert.deepEqual(direct.map(row => row.title), ["A", "Other"])
  assert.equal(mergeDeviceSessions(device, [other], [a]).length, 1)
})

test("same-second sessions stay distinguishable after punctuation folding and list reordering", () => {
  const same = ["a-b", "ab", "AB"].map(id => oldRoom(id, { createdAt: 5, name: "Work" }))
  const titles = rows => new Map(mergeDeviceSessions(device, rows, []).map(item => [item.id, item.title]))
  const before = titles(same)
  assert.equal(new Set(before.values()).size, same.length)
  assert.deepEqual(titles([...same].reverse()), before)
  assert.ok([...before.values()].every(title => title.startsWith("Work · ")))
})
