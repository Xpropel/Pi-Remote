// P9 B (F-R7 + F-2): consistent deletion across client/relay/device. Web side:
// - sessionDeleteRouteOf precedence: running -> device (session.purge + session.files) -> online room in same cwd ->
//   device offline -> modern relay with old attach / legacy relay keeps R25 reason;
// - sessionMenuOf disables delete item using via/reason; sessionDeleteErrorText recognizes three new codes;
// - three confirmation copy variants (legacy relay / new relay+trash / new relay without trash);
// - wiring: SessionMenuContainer calls relay.deleteSession, useRelay.deleteSession prefers device command on session.purge
//   else falls back to deleteSessionFile; purge path skips localStorage hidden map (D6, server broadcasts session_removed).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { PI_MENU_REASON, sessionDeleteErrorText, sessionDeleteRouteOf, sessionMenuOf } from "../ui/src/pi/model/sessionMenu.ts"
import { RelayError, UNREGISTERED_DEVICE_ID } from "../ui/src/relay/devices.ts"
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
/** Device fixture: online + attach features (P9 B checks features for device-level deletion) */
const device = (extra = {}) => ({ online: true, features: ["session.files"], ...extra })
const noDevice = null

describe("sessionDeleteRouteOf (P9 B precedence)", () => {
  test("1. target has its own online room = running (via=null; sessionMenuOf applies deleteRunning)", () => {
    const rooms = [room("s1", "/w/proj", 5), room("s2", "/w/proj", 1)]
    assert.deepEqual(sessionDeleteRouteOf(target("s1", "/w/proj"), rooms, "s2", device(), true), {
      running: true,
      via: null,
      roomId: null,
    })
    assert.equal(sessionDeleteRouteOf(target("s1", "/w/proj"), [room("s1", "/w/proj", 5, { online: false }), room("s2", "/w/proj", 1)], "s2", device(), true).running, false, "offline room does not count as running")
  })
  test("2. relay has session.purge, device online with session.files -> device-level command (no sibling room needed)", () => {
    assert.deepEqual(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device(), true), { running: false, via: "device", roomId: null })
    // Device online without session.files (older attach): cannot use device route
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device({ features: [] }), true).via, null)
    // Device offline: cannot use device route
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device({ online: false }), true).via, null)
  })
  test("3. no device capability but online room in same cwd -> R25 room route (current room first, else most active)", () => {
    const rooms = [room("cur", "/w/proj", 1), room("hot", "/w/proj", 900)]
    assert.deepEqual(sessionDeleteRouteOf(target("old", "/w/proj"), rooms, "cur", device({ features: [] }), true), {
      running: false,
      via: "room",
      roomId: "cur",
    })
    const other = [room("cur", "/w/proj", 999), room("a", "/w/proj2", 10), room("b", "/w/proj2", 30), room("c", "/w/proj2", 30)]
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj2"), other, "cur", device({ features: [] }), true).roomId, "c", "later room wins tie")
    // Offline rooms and rooms on other devices are ignored
    const mixed = [room("off", "/w/proj2", 5, { online: false }), room("other", "/w/proj2", 9, { deviceId: "linux" })]
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj2"), mixed, "", device({ features: [] }), true).via, null)
  })
  test("4. device offline and no sibling room -> deleteDeviceOffline", () => {
    const route = sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device({ online: false }), true)
    assert.deepEqual(route, { running: false, via: null, roomId: null, reason: "Device not connected; connect before deleting" })
    assert.equal(route.reason, PI_MENU_REASON.deleteDeviceOffline)
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", noDevice, true).reason, PI_MENU_REASON.deleteDeviceOffline, "missing device counts as offline")
  })
  test("5. device online without session.files or sibling room -> deleteNeedsUpdate on new relay, deleteNoRoom on legacy", () => {
    assert.deepEqual(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device({ features: [] }), true), {
      running: false,
      via: null,
      roomId: null,
      reason: "The attach window for this device needs updating",
    })
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device({ features: [] }), true).reason, PI_MENU_REASON.deleteNeedsUpdate)
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [], "", device(), false).reason, PI_MENU_REASON.deleteNoRoom, "legacy relay without session.purge unchanged")
  })
  test("directory comparison matches hasRunningRoom (normalizes slashes, trailing slashes, and case)", () => {
    assert.equal(sessionDeleteRouteOf(target("old", "/w/Proj/"), [room("r", "/w/proj", 1)], "", device({ features: [] }), true).roomId, "r")
    assert.equal(sessionDeleteRouteOf(target("old", "C:\\w\\proj"), [room("r", "c:/w/proj", 1)], "", device({ features: [] }), true).roomId, "r")
    assert.equal(sessionDeleteRouteOf(target("old", ""), [room("r", "/w/proj", 1)], "", device({ features: [] }), true).roomId, null)
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [room("r", null, 1)], "", device({ features: [] }), true).roomId, null)
  })
  test("rooms without deviceId map to UNREGISTERED_DEVICE_ID via roomDeviceId", () => {
    const legacy = { id: "lg", cwd: "/w/proj", lastActivity: 1, online: true }
    assert.equal(sessionDeleteRouteOf({ id: "old", cwd: "/w/proj", deviceId: UNREGISTERED_DEVICE_ID }, [legacy], "", device({ features: [] }), true).roomId, "lg")
    assert.equal(sessionDeleteRouteOf(target("old", "/w/proj"), [legacy], "", device({ features: [] }), true).roomId, null)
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
    deleteRoute: { running: false, via: "room", roomId: "r2" },
  }
  const del = (patch) => sessionMenuOf({ ...base, ...patch }).items.delete
  test("with route (device or room) and not running: delete is enabled regardless of current session/device", () => {
    assert.deepEqual(del({}), { disabled: false })
    assert.deepEqual(del({ deleteRoute: { running: false, via: "device", roomId: null } }), { disabled: false })
    assert.deepEqual(del({ online: false, lazySessionId: "cur" }), { disabled: false })
    assert.deepEqual(del({ onSelectedDevice: false }), { disabled: false }, "sessions on other devices still route to their device")
  })
  test("running target reports deleteRunning even when path is absent", () => {
    assert.deepEqual(del({ deleteRoute: { running: true, via: null, roomId: null } }), { disabled: true, reason: "Session is running and can’t be deleted" })
    assert.equal(del({ deleteRoute: { running: true, via: null, roomId: null } }).reason, PI_MENU_REASON.deleteRunning)
    // P9 round 1 review B3: running sessions are active rooms whose list row may omit path.
    // "running" must take precedence over "no file path".
    assert.deepEqual(
      del({ row: { id: "run", openable: false, path: "", cwd: "" }, deleteRoute: { running: true, via: null, roomId: null } }),
      { disabled: true, reason: "Session is running and can’t be deleted" },
      "running session without path still reports running",
    )
  })
  test("via=null uses route.reason (offline / update / legacy no room), falling back to deleteNoRoom", () => {
    const reason = (route) => del({ deleteRoute: { running: false, via: null, roomId: null, ...route } }).reason
    assert.equal(reason({ reason: PI_MENU_REASON.deleteDeviceOffline }), "Device not connected; connect before deleting")
    assert.equal(reason({ reason: PI_MENU_REASON.deleteNeedsUpdate }), "The attach window for this device needs updating")
    assert.equal(reason({ reason: PI_MENU_REASON.deleteNoRoom }), "No pi is running in this project; can’t delete it right now")
    assert.equal(reason({}), PI_MENU_REASON.deleteNoRoom)
  })
  test("higher-precedence guards remain: current session, missing path, link down", () => {
    assert.equal(del({ row: { ...base.row, id: "cur" } }).reason, PI_MENU_REASON.deleteCurrent)
    assert.equal(del({ row: { ...base.row, path: undefined } }).reason, PI_MENU_REASON.noPath)
    assert.equal(del({ authed: false }).reason, PI_MENU_REASON.linkDown)
    assert.equal(del({ authed: false, deleteRoute: { running: true, via: null, roomId: null } }).reason, PI_MENU_REASON.linkDown)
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
  test("SessionMenuContainer: subtitle and delete copy adapt to cross-device context", () => {
    const src = read("pi/containers/SessionMenuContainer.tsx")
    assert.match(src, /crossDevice: sessionMenuCrossDeviceOf\(row\.deviceId, relay\.selectedDeviceId\)/, "derives crossDevice from row vs selected device")
    assert.match(src, /const subtitle = sessionMenuSubtitleOf\(\{/, "phone sheet subtitle uses sessionMenuSubtitleOf")
    assert.match(src, /subtitle=\{subtitle \?\? undefined\}/)
    assert.doesNotMatch(src, /\[t\.device\?\.name, t\.row\.cwd/, "legacy unconditional device/cwd join removed")
    assert.match(src, /const deleteDeviceName = t\.crossDevice \? t\.device\?\.name \|\| __piT\("This device"\) : __piT\("This device"\)/, "success notice matches single vs cross-device rule")
    assert.match(src, /deviceName=\{t\.crossDevice \? t\.device\?\.name : undefined\}/, "confirmation dialog drops device name in single-device context")
  })
  test("SessionMenuContainer: routes via sessionDeleteRouteOf(...device, serverPurge) and differentiates trash vs unlink toast", () => {
    const src = read("pi/containers/SessionMenuContainer.tsx")
    assert.match(src, /const serverPurge = relay\.serverCaps\.includes\("session\.purge"\)/)
    assert.match(src, /const deleteRoute = sessionDeleteRouteOf\(row, relay\.rooms, relay\.roomId, device, serverPurge\)/)
    assert.match(src, /deleteRoute,\n\s*\}\)/, "sessionMenuOf reuses same route for disabled state")
    assert.match(src, /await relay\.deleteSession\(\{ deviceId: t\.row\.deviceId, sessionId: t\.row\.id, sessionPath: t\.row\.path, roomId: route\.roomId \?\? "", requireTrash: !!t\.device\?\.trash, clearedAt: t\.row\.clearedAt \}\)/)
    assert.match(src, /throw new Error\(sessionDeleteErrorText\(error\)\)/)
    assert.match(src, /data\?\.method === "trash" \? tpl`Moved to the trash on \$\{deleteDeviceName\}` : tpl`Deleted from \$\{deleteDeviceName\}`/)
    assert.match(src, /serverPurge=\{serverPurge\}/)
    assert.match(src, /trash=\{!!t\.device\?\.trash\}/)
    assert.doesNotMatch(src, /runCommand\("delete_session"/, "no longer pinned to current room")
  })
  test("useRelay.deleteSession: uses device delete_session with session.purge (D6: no localStorage hidden map); else falls back to deleteSessionFile", () => {
    const src = read("relay/useRelay.ts")
    const at = src.indexOf("const deleteSession = useCallback(")
    assert.ok(at > 0)
    // Slice only deleteSession body so subsequent listeners are excluded
    const fn = src.slice(at, src.indexOf("\n  )\n", at))
    assert.match(fn, /if \(hasCap\(serverRef\.current, "session\.purge"\)\)/)
    assert.match(fn, /const args = \{ sessionId: id, expectedClearedAt: clearedAt \|\| 0, .*requireTrash: true/)
    assert.match(fn, /channel\.deviceCommand\(target, "delete_session", args,/)
    assert.match(fn, /await deleteSessionFile\(\{ sessionId: id, sessionPath, roomId \}\)/)
    assert.doesNotMatch(fn, /rememberDeletedSession\(/, "D6: purge path does not write hidden map")
    assert.doesNotMatch(fn, /setSessionsByDevice\(/, "D6: purge path waits for session_removed frame")
  })
  test("useRelay: session_removed runs before room filtering, clears caches/drafts, switches away with notice if active", () => {
    const src = read("relay/useRelay.ts")
    const at = src.indexOf('if (type === "session_removed") {')
    assert.ok(at > 0, "session_removed branch exists")
    const branch = src.slice(at, src.indexOf('if (type === "error")', at))
    assert.match(branch, /parseSessionRemoved\(msg\)/)
    assert.match(branch, /withoutRemovedSessions\(known, gone\)/)
    assert.match(branch, /withoutRemovedRooms\(roomsRef\.current, removed\.deviceId, gone\)/)
    assert.match(branch, /archiveKeysOf\(removed\.deviceId, removed\.ids\)/)
    assert.match(branch, /purgeSessionDrafts\(removed\.ids, owner, gone\)/)
    assert.match(branch, /purgeOutbox\(removed, gone, undefined, owner\?\.accountId\)/)
    assert.match(branch, /const target = removalTargetOf\(known, knownRoomIds, gone\)/)
    assert.match(branch, /else setPurgedRoom\(\{ deviceId: removed\.deviceId, id: current \|\| lazy, at: Date\.now\(\) \}\)/, "signals container to open new-session view when no fallback remains")
    assert.match(branch, /setNotice\(\{ text: t\("This session has been deleted"\), tone: "warn" \}\)/)
    const filterAt = src.indexOf("if (msg.room && msg.room !== roomRef.current) return", at)
    assert.ok(filterAt > at, "session_removed runs before room filter (account-level frame)")
  })
  test("delete confirmation copy has three accurate variants without inaccurate 'permanently delete'", () => {
    const src = read("components/pi/shell/PiDeleteDialog.tsx")
    const shown = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
    assert.doesNotMatch(shown, /permanently delete/i)
    assert.match(src, /const body = !serverPurge\n\s*\? tpl`The session files for “\$\{title\}” will be deleted from \$\{device\}\. There is no trash\. Cached copies on the server will not be deleted\.`/)
    assert.match(src, /: trash\n\s*\? tpl`“\$\{title\}” will be moved to \$\{device\}’s Trash, just like deleting it in pi\. The server record and copies will also be deleted\.`/)
    assert.match(src, /: tpl`The session files for “\$\{title\}” will be deleted from \$\{device\}\. This device has no Trash, so they cannot be recovered after deletion\. The server record and copies will also be deleted\.`/)
    // Interactive gallery (#/play lane a) matches new relay + trash wording
    const play = read("pi/dev/play/a.tsx")
    assert.match(play, /will be moved to Trash on \{deviceName\}, just like deleting in pi\. Server records and copies will be cleared as well\./)
    assert.doesNotMatch(play, /Cached copies on the server will not be deleted/)
  })
})
