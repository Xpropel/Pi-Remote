// S4 round 6: new session page ("Open that session" entry, preselect idle allowlisted dir when all recent dirs are running). Pure functions run directly; wiring checked via source.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { hasRunningRoom, newSessionDefaultsOf, runningRoomOf } from "../ui/src/pi/model/newSession.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
const between = (src, from, to) => {
  const at = src.indexOf(from)
  assert.ok(at >= 0, `Could not find ${from}`)
  return src.slice(at, to ? src.indexOf(to, at) : undefined)
}

describe("new session: offer Open that session when directory already has a running session", () => {
  const room = (id, cwd, extra = {}) => ({ id, cwd, online: true, deviceId: "pc", ...extra })
  test("runningRoomOf returns that room (matching hasRunningRoom); offline, other device, and parent dir do not match", () => {
    const rooms = [room("off", "D:\\w\\a", { online: false }), room("other", "D:\\w\\a", { deviceId: "mac" }), room("parent", "D:\\w"), room("hit", "D:\\w\\a")]
    assert.equal(runningRoomOf(rooms, "pc", "d:/w/a/")?.id, "hit")
    assert.equal(runningRoomOf(rooms, "pc", "D:\\w\\b"), null)
    assert.equal(hasRunningRoom(rooms, "pc", "D:\\w\\a"), true)
    assert.equal(hasRunningRoom(rooms.slice(0, 3), "pc", "D:\\w\\a"), false)
  })
  test("inline button switches device (when different), switches room, opens session view, without mutating draft or selections", () => {
    const src = code(read("pi/containers/NewSessionContainer.tsx"))
    const open = between(src, "const openRunning = (roomId: string) => {", "\n  }\n")
    assert.match(open, /if \(device && device\.id !== relay\.selectedDeviceId\) relay\.selectDevice\(device\.id\)\s*relay\.selectRoom\(roomId\)\s*act\.openSession\(\)/)
    assert.doesNotMatch(open, /setStore|setNewSessionDraft|setDraft/)
    const notes = between(src, "let note: ReactNode = null", "const pickSuggestion")
    const btn = between(between(notes, "} else if (runningRoom) {"), "<button", "</button>")
    assert.match(btn, /type="button"/)
    assert.match(btn, /data-cw-id="pi-new-open-running"/)
    assert.match(btn, /phone && TOUCH_44_DOWN/, "44px touch target on phone expands downward only so it does not cover input buttons")
    assert.match(btn, /onClick=\{\(\) => openRunning\(runningRoom\.id\)\}/)
    assert.match(btn, />\{t\("Open that session"\)\}\s*$/)
  })
})

describe("new session: preselect idle allowlisted dir when all recent dirs are running", () => {
  const device = { id: "pc", name: "Windows", platform: "win32", online: true, projects: ["D:\\w\\a", "D:\\w\\b", "D:\\w\\c"], browseRoots: ["D:\\"] }
  const entry = (cwd, updatedAt) => ({ id: cwd, cwd, updatedAt })
  const room = (cwd, online = true) => ({ id: cwd, cwd, online, deviceId: "pc", lastActivity: 1 })
  const pick = (rooms, sessions, exclude) =>
    newSessionDefaultsOf({ devices: [device], rooms, sessionsByDevice: { pc: sessions }, selectedDeviceId: "pc" }, exclude).folder

  test("recent idle dir exists: keep picking most recent idle dir instead of jumping to allowlist", () => {
    assert.equal(pick([room("D:\\w\\a")], [entry("D:\\w\\a", 3), entry("D:\\pi\\x", 2)]), "D:\\pi\\x")
  })
  test("all recent dirs are running: pick first allowlisted dir without an online session", () => {
    assert.equal(pick([room("D:\\w\\a"), room("D:\\pi\\x")], [entry("D:\\w\\a", 3), entry("D:\\pi\\x", 2)]), "D:\\w\\b")
    assert.equal(pick([room("D:\\w\\a"), room("D:\\w\\b")], [entry("D:\\w\\a", 3)]), "D:\\w\\c")
  })
  test("all allowlisted dirs also running: fall back to most recent (hint shows entry link); offline rooms do not count as running", () => {
    const all = [room("D:\\w\\a"), room("D:\\w\\b"), room("D:\\w\\c")]
    assert.equal(pick(all, [entry("D:\\w\\b", 3)]), "D:\\w\\b")
    assert.equal(pick([room("D:\\w\\a", false)], [entry("D:\\w\\a", 3)]), "D:\\w\\a")
  })
  test("confirmed missing allowlisted dir is skipped", () => {
    assert.equal(pick([room("D:\\w\\a")], [entry("D:\\w\\a", 3)], new Set(["d:/w/b"])), "D:\\w\\c")
  })
})
