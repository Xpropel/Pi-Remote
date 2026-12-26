// A v5 deletion names a computer, session and generation. Browser-only
// hiding remains a local preference independent of device availability.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { PI_MENU_REASON, sessionDeleteErrorText, sessionDeleteRouteOf, sessionMenuOf } from "../ui/src/pi/model/sessionMenu.ts"
import { RelayError } from "../ui/src/relay/devices.ts"
import {
  DELETED_SESSIONS_KEY,
  DELETED_SESSION_TTL_MS,
  readDeletedSessions,
  rememberDeletedSession,
  withoutDeletedRooms,
  withoutDeletedSessions,
} from "../ui/src/relay/deletedSessions.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const room = (id, cwd, lastActivity, extra = {}) => ({ id, cwd, lastActivity, online: true, deviceId: "mac", ...extra })
const target = (id, cwd, extra = {}) => ({ id, cwd, deviceId: "mac", ...extra })
const device = (extra = {}) => ({ online: true, ...extra })
describe("sessionDeleteRouteOf", () => {
  const selected = target("notes", "/work")
  test("a running session cannot be deleted even when the same device has file access", () => {
    const current = room("notes", "/work", 1)
    assert.deepEqual(sessionDeleteRouteOf(selected, [current], device()), { running: true, via: null })
    assert.equal(sessionDeleteRouteOf(selected, [{ ...current, online: false }], device()).running, false)
  })
  test("a copied ID on another computer is distinct", () => {
    const remote = room("notes", "/work", 3, { deviceId: "linux" })
    assert.deepEqual(sessionDeleteRouteOf(selected, [remote], device()), { running: false, via: "device" })
  })
  test("the owning computer handles deletion without requiring any running session", () => {
    assert.deepEqual(sessionDeleteRouteOf(selected, [], device()), { running: false, via: "device" })
  })
  test("an online sibling in the same directory cannot substitute for missing file access", () => {
    const siblings = [room("a", "/work", 2), room("b", "/work", 10)]
    assert.deepEqual(sessionDeleteRouteOf(selected, siblings, device({ roomOnly: true })), {
      running: false, via: null, reason: PI_MENU_REASON.deleteDeviceOffline,
    })
  })
  test("an absent or offline computer cannot delete files", () => {
    for (const host of [undefined, null, device({ online: false })]) {
      assert.deepEqual(sessionDeleteRouteOf(selected, [room("other", "/work", 1)], host), {
        running: false, via: null, reason: PI_MENU_REASON.deleteDeviceOffline,
      })
    }
  })
})

describe("sessionMenuOf availability (items.delete)", () => {
  const base = {
    row: { id: "old", openable: false, path: "/s/old.jsonl", cwd: "/w/proj2" },
    currentRoomId: "cur",
    lazySessionId: null,
    authed: true,
    online: true,
    busy: false,
    deviceMode: true,
    deviceOnline: true,
    onSelectedDevice: true,
    deleteRoute: { running: false, via: "device" },
  }
  const del = (patch) => sessionMenuOf({ ...base, ...patch }).items.delete
  test("a device-bound deletion needs the selected computer, not an active room", () => {
    assert.deepEqual(del({}), { disabled: false })
    assert.deepEqual(del({ deleteRoute: { running: false, via: "device" } }), { disabled: false })
    assert.deepEqual(del({ online: false, lazySessionId: "cur" }), { disabled: false })
    assert.deepEqual(del({ onSelectedDevice: false }), { disabled: true, reason: PI_MENU_REASON.otherDevice })
  })
  test("running target reports deleteRunning even when path is absent", () => {
    assert.deepEqual(del({ deleteRoute: { running: true, via: null } }), { disabled: true, reason: "Session is running and can’t be deleted" })
    assert.equal(del({ deleteRoute: { running: true, via: null } }).reason, PI_MENU_REASON.deleteRunning)
    // P9 round 1 review B3: running sessions are active rooms whose list row may omit path.
    // "running" must take precedence over "no file path".
    assert.deepEqual(
      del({ row: { id: "run", openable: false, path: "", cwd: "" }, deleteRoute: { running: true, via: null } }),
      { disabled: true, reason: "Session is running and can’t be deleted" },
      "running session without path still reports running",
    )
  })
  test("via=null uses route.reason (offline / unavailable), falling back to deleteNoRoom", () => {
    const reason = (route) => del({ deleteRoute: { running: false, via: null, ...route } }).reason
    assert.equal(reason({ reason: PI_MENU_REASON.deleteDeviceOffline }), "Device not connected; connect before deleting")
    assert.equal(reason({ reason: PI_MENU_REASON.deleteNoRoom }), "No pi is running in this project; can’t delete it right now")
    assert.equal(reason({}), PI_MENU_REASON.deleteNoRoom)
  })
  test("deletion uses the file revision and never a client-provided path", () => {
    assert.equal(del({ row: { ...base.row, id: "cur" } }).reason, PI_MENU_REASON.deleteCurrent)
    assert.deepEqual(del({ row: { ...base.row, path: undefined } }), { disabled: false })
    const fileActions = sessionMenuOf({ ...base, row: { ...base.row, path: undefined } }).items
    for (const action of ["fork","rename","export"]) assert.equal(fileActions[action].disabled, false)
    assert.equal(del({ authed: false }).reason, PI_MENU_REASON.linkDown)
    assert.equal(del({ authed: false, deleteRoute: { running: true, via: null } }).reason, PI_MENU_REASON.linkDown)
  })
})

describe("sessionDeleteErrorText", () => {
  const err = (code, message) => new RelayError(code, message)
  test("extension refusals (bad_args): rewritten copy with raw message in parentheses", () => {
    const jail = "Session path is out of bounds (must be inside /tmp/home/.pi/agent/sessions/--tmp-proj--)"
    assert.equal(sessionDeleteErrorText(err("bad_args", jail)), `Delete failed: Session is outside the deletable range (${jail})`)
    assert.equal(sessionDeleteErrorText(err("bad_args", "Cannot delete the current session (switch away first)")), "Delete failed: Session is running and can’t be deleted (Cannot delete the current session (switch away first))")
    assert.equal(sessionDeleteErrorText(err("bad_args", "Only .jsonl session files are supported")), "Delete failed: This is not a session file (Only .jsonl session files are supported)")
    assert.equal(sessionDeleteErrorText(err("bad_args", "weird reason")), "Delete failed: Pi on the computer rejected this deletion (weird reason)")
  })
  test("missing file, not ready, delete error (without duplicating Delete failed:), permission denied", () => {
    assert.equal(sessionDeleteErrorText(err("not_found", "Session file not found: /s/a.jsonl")), "Delete failed: The session file is already gone (Session file not found: /s/a.jsonl)")
    assert.equal(sessionDeleteErrorText(err("not_ready", "Could not determine session directory; refusing to switch session")), "Delete failed: Pi for this project isn't ready yet (Could not determine session directory; refusing to switch session)")
    assert.equal(sessionDeleteErrorText(err("internal", "Delete failed: EBUSY: resource busy")), "Delete failed: Error deleting file on the computer (EBUSY: resource busy)")
    assert.equal(sessionDeleteErrorText(err("internal", "Check session path failed: permission denied (EACCES)")), "Delete failed: You don't have permission to delete this file (Check session path failed: permission denied (EACCES))")
  })
  test("P9 B three new codes: session_running / device_update_required / device_offline", () => {
    assert.equal(sessionDeleteErrorText(err("session_running", "Session is running and can’t be deleted")), "Delete failed: session is running and cannot be deleted")
    assert.equal(sessionDeleteErrorText(err("device_update_required", "x")), "Delete failed: this device's connection window (attach) needs to be updated")
    assert.equal(sessionDeleteErrorText(err("device_offline", "y")), "Delete failed: device is disconnected; reconnect it before deleting")
  })
  test("link/timeout errors follow deviceErrorText with Delete failed: prefix; empty raw message omits parens", () => {
    assert.equal(sessionDeleteErrorText(err("timeout", "x")), "Delete failed: No response from local device; please try again")
    assert.equal(sessionDeleteErrorText(err("room_offline", "Host is not connected; cannot execute")), "Delete failed: Host is not connected; cannot execute")
    assert.equal(sessionDeleteErrorText(err("not_found", "")), "Delete failed: The session file is already gone")
    assert.equal(sessionDeleteErrorText(new Error("")), "Delete failed: Failed")
  })
})

describe("localStorage record for deleted sessions' offline rooms", () => {
  /** In-memory localStorage mock matching browser null-return behavior */
  const memoryStorage = (init = {}) => {
    const data = new Map(Object.entries(init))
    return {
      data,
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => data.set(k, String(v)),
      removeItem: (k) => data.delete(k),
    }
  }
  const NOW = 1_800_000_000_000
  const H = 3600 * 1000
  test("entries persist 6h under pi_remote_deleted_sessions and prune expired/corrupt values on read", () => {
    const s = memoryStorage()
    assert.equal(DELETED_SESSIONS_KEY, "pi_remote_deleted_sessions")
    assert.equal(DELETED_SESSION_TTL_MS, 6 * H)
    rememberDeletedSession(s, "s3", NOW)
    assert.deepEqual(JSON.parse(s.data.get(DELETED_SESSIONS_KEY)), { s3: NOW + 6 * H })
    assert.deepEqual([...readDeletedSessions(s, NOW + 6 * H - 1)], [["s3", NOW + 6 * H]])
    // Record another after the first expires: read drops expired key
    rememberDeletedSession(s, "s2a", NOW + 6 * H)
    assert.deepEqual(JSON.parse(s.data.get(DELETED_SESSIONS_KEY)), { s2a: NOW + 12 * H })
    // All expired: remove key completely
    assert.equal(readDeletedSessions(s, NOW + 12 * H).size, 0)
    assert.equal(s.data.has(DELETED_SESSIONS_KEY), false)
    // Corrupt entries: drop bad keys and rewrite valid ones
    const bad = memoryStorage({ [DELETED_SESSIONS_KEY]: JSON.stringify({ ok: NOW + H, junk: "x", "": NOW + H }) })
    assert.deepEqual([...readDeletedSessions(bad, NOW)], [["ok", NOW + H]])
    assert.deepEqual(JSON.parse(bad.data.get(DELETED_SESSIONS_KEY)), { ok: NOW + H })
    const notJson = memoryStorage({ [DELETED_SESSIONS_KEY]: "{oops" })
    assert.equal(readDeletedSessions(notJson, NOW).size, 0)
    assert.equal(notJson.data.has(DELETED_SESSIONS_KEY), false)
    // Unavailable storage (null / throwing): returns in-memory map without throwing
    assert.deepEqual([...rememberDeletedSession(null, "x", NOW)], [["x", NOW + 6 * H]])
    assert.equal(readDeletedSessions(null, NOW).size, 0)
    const throwing = { getItem: () => { throw new Error("denied") }, setItem: () => { throw new Error("denied") }, removeItem: () => {} }
    assert.equal(rememberDeletedSession(throwing, "x", NOW).get("x"), NOW + 6 * H, "still returns current record when write throws")
  })
  test("strips offline rooms of deleted sessions while keeping online and currently open rooms", () => {
    const rooms = [room("s3", "/w/proj", 1, { online: false }), room("s2a", "/w/proj2", 2, { online: false }), room("live", "/w/proj", 3), room("other", "/w/proj", 4, { online: false })]
    const deleted = new Map([["s3", NOW + H], ["s2a", NOW + H], ["live", NOW + H]])
    assert.deepEqual(withoutDeletedRooms(rooms, deleted).map((r) => r.id), ["live", "other"], "online room stays visible")
    assert.deepEqual(withoutDeletedRooms(rooms, deleted, "s2a").map((r) => r.id), ["s2a", "live", "other"], "currently open room stays visible")
    assert.equal(withoutDeletedRooms(rooms, new Map()), rooms)
    assert.equal(withoutDeletedRooms(rooms, new Map([["nope", NOW + H]])), rooms)
  })
  test("also strips deleted entries from session list; returns same array when unchanged", () => {
    const sessions = [{ id: "s3" }, { id: "keep" }]
    assert.deepEqual(withoutDeletedSessions(sessions, new Map([["s3", NOW + H]])), [{ id: "keep" }])
    assert.equal(withoutDeletedSessions(sessions, new Map()), sessions)
    assert.equal(withoutDeletedSessions(sessions, new Map([["nope", NOW + H]])), sessions)
  })
})

describe("wiring (source checks)", () => {
  test("SessionMenuContainer keeps the device in the subtitle for a cross-device context", () => {
    const src = read("pi/containers/SessionMenuContainer.tsx")
    assert.match(src, /crossDevice: sessionMenuCrossDeviceOf\(row\.deviceId, relay\.selectedDeviceId\)/, "derives crossDevice from row vs selected device")
    assert.match(src, /const subtitle = sessionMenuSubtitleOf\(\{/, "phone sheet subtitle uses sessionMenuSubtitleOf")
    assert.match(src, /subtitle=\{subtitle \?\? undefined\}/)
    assert.doesNotMatch(src, /\[t\.device\?\.name, t\.row\.cwd/, "legacy unconditional device/cwd join removed")
  })
  test("confirmation distinguishes browser-only hiding, trash and direct deletion", () => {
    const src = read("components/pi/shell/PiDeleteDialog.tsx")
    assert.doesNotMatch(src, /serverPurge|Cached copies on the server will not be deleted/)
    assert.match(src, /will be removed from the current browser’s list/)
    assert.match(src, /will be moved to .* Trash, just like deleting it in pi/)
    assert.match(src, /This device has no Trash, so they cannot be recovered after deletion/)
    assert.match(src, /Browsers will also clear drafts and queued messages/)
    // Interactive gallery (#/play lane a) matches new relay + trash wording
    const play = read("pi/dev/play/a.tsx")
    assert.match(play, /will be moved to Trash on \{deviceName\}, just like deleting in pi\. Server records and copies will be cleared as well\./)
    assert.doesNotMatch(play, /Cached copies on the server will not be deleted/)
  })
})
