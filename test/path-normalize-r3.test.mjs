// Round 3 (S8): unified path normalization.
// 1. Canonicalize cwd by platform at session startup: attach launch dir, extension room registration and manifest rows,
//    relay storage and broadcast (Windows: uppercase drive, backslashes, strip trailing slash; macOS/Linux: strip trailing slash).
// 2. Web path comparison uses one platform-aware rule (pathKeyOf / samePath): Windows ignores case and slash style;
//    macOS ignores case; Linux is case-sensitive.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"
import attach from "../deploy/attach.cjs"
import { canonicalCwd as relayCanonicalCwd, normalizePlatform, normPath } from "../relay/devices.js"
import { startRelay } from "../relay/server.js"
import { bodySearchTargetsOf, mergeBodySearchReplies } from "../ui/src/relay/bodySearch.ts"
import { cwdInProjects, devicePlatformOf, findStartedRoom, folderAllowed, groupListedSessions, pathKeyOf, samePath, underRoots } from "../ui/src/relay/devices.ts"
import { authFrame } from "../ui/src/relay/protocol.ts"
import { breadcrumbOf, knownFoldersOf } from "../ui/src/pi/model/folderBrowser.ts"
import { folderExistenceOf, probeFolderExistence } from "../ui/src/pi/model/folderExistence.ts"
import { folderForDevice, hasRunningRoom, homeShort, newSessionDefaultsOf, recentFoldersOf, runningRoomOf } from "../ui/src/pi/model/newSession.ts"
import { paletteBodyHitsOf } from "../ui/src/pi/model/palette.ts"
import { sessionDeleteRouteOf } from "../ui/src/pi/model/sessionMenu.ts"
import { sidebarGroups } from "../ui/src/pi/model/sidebarGroups.ts"

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-path-r3-"))
const LOG_PATH = path.join(TMP, "ext.log")
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(TMP, "missing-attach.json")
process.env.PI_REMOTE_TOKEN = ""
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(TMP, "sessions")
after(() => fs.rmSync(TMP, { recursive: true, force: true }))
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const WIN = { id: "win", name: "Windows", online: true, platform: "windows", projects: ["D:\\pi-e2e\\s2"], browseRoots: ["D:\\pi-e2e"] }
const MAC = { id: "mac", name: "Mac", online: true, platform: "macos", projects: ["/Users/me/Work"], browseRoots: ["/Users/me"] }
const LNX = { id: "lnx", name: "Linux", online: true, platform: "linux", projects: ["/srv/App"], browseRoots: ["/srv"] }

/* ---------------- Web: single comparison rule ---------------- */

test("pathKeyOf / samePath (Windows): slash style, drive/folder case, and trailing slash ignored; drive root and UNC preserved", () => {
  for (const p of ["D:/pi-e2e/s2", "D:\\pi-e2e\\s2", "d:\\PI-E2E\\s2\\", "d:/pi-e2e/s2//"]) assert.equal(pathKeyOf(p, "windows"), "d:/pi-e2e/s2", p)
  assert.equal(samePath("D:/pi-e2e/s2", "D:\\pi-e2e\\s2", "windows"), true)
  assert.equal(samePath("D:\\pi-e2e\\s2", "D:\\pi-e2e\\s22", "windows"), false)
  assert.equal(samePath("D:\\", "d:/", "windows"), true)
  assert.equal(pathKeyOf("\\\\server\\share\\x\\", "windows"), "//server/share/x")
  assert.equal(samePath("", "", "windows"), false, "empty path never equals anything")
  assert.equal(samePath(null, undefined, "windows"), false)
})

test("pathKeyOf / samePath (macOS / Linux): macOS case-insensitive; Linux case-sensitive; backslash literal; root keeps /", () => {
  assert.equal(samePath("/Users/Me/Work", "/users/me/work/", "macos"), true)
  assert.equal(samePath("/Users/me/a\\b", "/Users/me/a/b", "macos"), false)
  assert.equal(samePath("/srv/App", "/srv/app", "linux"), false)
  assert.equal(samePath("/srv/app/", "/srv/app", "linux"), true)
  assert.equal(samePath("/srv/a\\b", "/srv/a/b", "linux"), false)
  assert.equal(pathKeyOf("/", "linux"), "/")
  assert.equal(pathKeyOf("//", "macos"), "/")
})

test("pathKeyOf: unknown platform (legacy device) keeps lenient legacy rule; darwin / win32 map to macos / windows", () => {
  assert.equal(samePath("D:/x", "d:\\X\\", ""), true)
  assert.equal(samePath("/Home/x", "/home/x", null), true)
  assert.equal(samePath("/Users/A", "/users/a", "darwin"), true)
  assert.equal(samePath("/Users/a\\b", "/Users/a/b", "darwin"), false)
  assert.equal(samePath("D:/x", "d:\\x", "win32"), true)
  assert.equal(devicePlatformOf([WIN, LNX], "lnx"), "linux")
  assert.equal(devicePlatformOf([WIN], "nope"), undefined)
  assert.equal(devicePlatformOf([WIN], null), undefined)
})

test("underRoots / cwdInProjects / folderAllowed: shared rule; prefix must be followed by separator", () => {
  assert.equal(underRoots(["D:\\pi-e2e"], "d:/pi-e2e/s7", "windows"), true)
  assert.equal(underRoots(["D:\\pi-e2e"], "D:\\pi-e2e-sandbox", "windows"), false)
  assert.equal(underRoots(["D:\\"], "d:/x", "windows"), true)
  assert.equal(underRoots(["/"], "/tmp/x", "linux"), true)
  assert.equal(underRoots(["/srv"], "/SRV/app", "linux"), false)
  assert.equal(underRoots(["/Users/me"], "/users/ME/x", "macos"), true)
  assert.equal(cwdInProjects(["D:\\pi-e2e\\s2"], "d:/pi-e2e/s2/", "windows"), true)
  assert.equal(cwdInProjects(["/srv/App"], "/srv/app", "linux"), false)
  assert.equal(cwdInProjects(["/srv/App"], "/srv/app"), true, "omitted platform uses lenient legacy rule")
  assert.equal(folderAllowed(WIN, "d:/pi-e2e/s2"), true)
  assert.equal(folderAllowed({ ...LNX, browseRoots: [] }, "/srv/app"), false)
  assert.equal(folderAllowed({ ...LNX, browseRoots: [] }, "/srv/App/"), true)
})

test("recent/known folders: Windows and macOS dedupe variants; Linux preserves case; exclusions share the same rule", () => {
  const winSessions = [
    { cwd: "D:/pi-e2e/s2", updatedAt: 30 },
    { cwd: "D:\\pi-e2e\\s2", updatedAt: 20 },
    { cwd: "d:\\pi-e2e\\s2\\", updatedAt: 10 },
    { cwd: "D:\\pi-e2e\\s7", updatedAt: 5 },
  ]
  assert.deepEqual(recentFoldersOf(winSessions, WIN), ["D:/pi-e2e/s2", "D:\\pi-e2e\\s7"])
  const macSessions = [{ cwd: "/Users/me/Work", updatedAt: 2 }, { cwd: "/users/me/work/", updatedAt: 1 }]
  assert.deepEqual(recentFoldersOf(macSessions, MAC), ["/Users/me/Work"])
  const lnxSessions = [{ cwd: "/srv/App", updatedAt: 2 }, { cwd: "/srv/app", updatedAt: 1 }]
  assert.deepEqual(recentFoldersOf(lnxSessions, LNX), ["/srv/App", "/srv/app"])
  // F3 exclusion written in an alternate variant still excludes the directory
  assert.deepEqual(recentFoldersOf(winSessions, WIN, 5, new Set(["d:/PI-E2E/s2"])), ["D:\\pi-e2e\\s7"])
  assert.deepEqual(recentFoldersOf(lnxSessions, LNX, 5, new Set(["/srv/app"])), ["/srv/App"])
  assert.deepEqual(knownFoldersOf(WIN, winSessions), ["D:\\pi-e2e\\s2", "D:\\pi-e2e\\s7"])
  assert.deepEqual(knownFoldersOf(LNX, lnxSessions), ["/srv/App", "/srv/app"])
  assert.equal(folderForDevice(WIN, "d:/pi-e2e/s2", new Set(["D:\\pi-e2e\\s2"])), "D:\\pi-e2e", "missing selected folder variant falls back to browse root")
  assert.equal(folderForDevice(LNX, "/srv/App", new Set(["/srv/app"])), "/srv/App", "on Linux the excluded path is a different folder")
})

test("running session in same folder: matches alternate spelling on Windows; case-sensitive on Linux; defaults skip busy folder", () => {
  const rooms = [{ id: "r1", online: true, deviceId: "win", cwd: "D:\\pi-e2e\\s2" }]
  assert.equal(runningRoomOf(rooms, "win", "d:/pi-e2e/s2/", "windows")?.id, "r1")
  assert.equal(hasRunningRoom(rooms, "win", "D:/pi-e2e/s2"), true, "omitted platform uses lenient legacy rule")
  const lrooms = [{ id: "l1", online: true, deviceId: "lnx", cwd: "/srv/App" }]
  assert.equal(runningRoomOf(lrooms, "lnx", "/srv/app", "linux"), null)
  assert.equal(runningRoomOf(lrooms, "lnx", "/srv/App/", "linux")?.id, "l1")
  const defaults = newSessionDefaultsOf({
    devices: [WIN],
    rooms,
    sessionsByDevice: { win: [{ id: "a", cwd: "D:/pi-e2e/s2", updatedAt: 9 }, { id: "b", cwd: "D:\\pi-e2e\\s7", updatedAt: 1 }] },
    selectedDeviceId: "win",
  })
  assert.deepEqual(defaults, { deviceId: "win", folder: "D:\\pi-e2e\\s7" })
})

test("sidebar grouping: Windows merges variants using allowlist spelling; Linux keeps distinct cases separate", () => {
  const row = (id, cwd, updatedAt, deviceId) => ({ id, title: id, cwd, online: false, busy: false, updatedAt, openable: true, deviceId })
  const model = sidebarGroups(
    [row("a", "D:/pi-e2e/s2", 30, "win"), row("b", "d:\\pi-e2e\\s2\\", 20, "win"), row("c", "D:\\pi-e2e\\s7", 10, "win"), row("d", "D:/pi-e2e/s7", 5, "win")],
    [WIN],
    [],
  )
  assert.deepEqual(
    model.groups.map((g) => [g.key, g.cwd, g.label, g.rows.map((r) => r.id)]),
    [
      ["win:D:\\pi-e2e\\s2", "D:\\pi-e2e\\s2", "s2", ["a", "b"]],
      ["win:D:\\pi-e2e\\s7", "D:\\pi-e2e\\s7", "s7", ["c", "d"]],
    ],
  )
  const lmodel = sidebarGroups([row("x", "/srv/App/", 2, "lnx"), row("y", "/srv/app", 1, "lnx")], [LNX], [])
  assert.deepEqual(
    lmodel.groups.map((g) => [g.key, g.rows.map((r) => r.id)]),
    [
      ["lnx:/srv/App", ["x"]],
      ["lnx:/srv/app", ["y"]],
    ],
  )
  const listed = [{ id: "p", cwd: "D:/w" }, { id: "q", cwd: "d:\\W\\" }, { id: "r", cwd: "/srv/x" }]
  assert.deepEqual(groupListedSessions(listed, "windows").map((g) => [g.cwd, g.items.map((i) => i.id)]), [["D:/w", ["p", "q"]], ["/srv/x", ["r"]]])
})

test("started-room lookup, delete route, body search, and palette dedupe all compare by device platform", () => {
  const list = [{ id: "n", online: true, deviceId: "win", cwd: "D:\\pi-e2e\\s7", lastActivity: 1 }]
  assert.equal(findStartedRoom({ kind: "cwd", key: "d:/pi-e2e/s7/", seen: new Set() }, "win", list, "windows")?.id, "n")
  assert.equal(findStartedRoom({ kind: "cwd", key: "/srv/app", seen: new Set() }, "lnx", [{ id: "m", online: true, deviceId: "lnx", cwd: "/srv/App" }], "linux"), null)

  const delRooms = [{ id: "r1", online: true, deviceId: "win", cwd: "D:\\pi-e2e\\s2", lastActivity: 1 }]
  assert.deepEqual(sessionDeleteRouteOf({ id: "old", deviceId: "win", cwd: "d:/pi-e2e/s2" }, delRooms, "", { online: true, features: [], platform: "windows" }, false), { running: false, via: "room", roomId: "r1" })
  const lDel = sessionDeleteRouteOf({ id: "old", deviceId: "lnx", cwd: "/srv/app" }, [{ id: "l1", online: true, deviceId: "lnx", cwd: "/srv/App", lastActivity: 1 }], "", { online: true, features: [], platform: "linux" }, false)
  assert.equal(lDel.via, null)

  const rooms = [
    { id: "a", cwd: "D:\\pi-e2e\\s2", lastActivity: 1, online: true, deviceId: "win" },
    { id: "b", cwd: "d:/pi-e2e/s2", lastActivity: 2, online: true, deviceId: "win" },
  ]
  assert.deepEqual(bodySearchTargetsOf("win", rooms, null, "windows").map((t) => t.roomId), ["b"], "query only one room per session directory")
  const lrooms = [
    { id: "x", cwd: "/srv/App", lastActivity: 1, online: true, deviceId: "lnx" },
    { id: "y", cwd: "/srv/app", lastActivity: 2, online: true, deviceId: "lnx" },
  ]
  assert.deepEqual(bodySearchTargetsOf("lnx", lrooms, null, "linux").map((t) => t.roomId), ["y", "x"])
  const T = { kind: "room", roomId: "a", cwd: "D:\\pi-e2e\\s2" }
  const hit = (session, matchCount) => ({ session, id: session, title: "t", cwd: "", mtime: 1, matchCount, snippets: [{ text: "x" }] })
  const page = (results) => ({ query: "q", results, truncated: false, scannedFiles: 1, totalFiles: 1 })
  const merged = mergeBodySearchReplies(
    "q",
    [
      { target: T, ok: true, data: page([hit("C:/Users/me/.pi/agent/sessions/--D--pi-e2e-s2--/a.jsonl", 1)]) },
      { target: T, ok: true, data: page([hit("C:\\Users\\me\\.pi\\agent\\sessions\\--d--pi-e2e-s2--\\a.jsonl", 2)]) },
    ],
    "windows",
  )
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.page.results.map((r) => r.matchCount), [2])
  const lmerged = mergeBodySearchReplies(
    "q",
    [
      { target: T, ok: true, data: page([hit("/home/me/.pi/agent/sessions/--srv-App--/a.jsonl", 1)]) },
      { target: T, ok: true, data: page([hit("/home/me/.pi/agent/sessions/--srv-app--/a.jsonl", 2)]) },
    ],
    "linux",
  )
  assert.equal(lmerged.page.results.length, 2)

  const bodyPage = page([hit("/srv/app/s.jsonl", 1)])
  assert.equal(paletteBodyHitsOf(bodyPage, { id: "lnx", name: "Linux", platform: "linux" }, [{ id: "t", path: "/srv/App/s.jsonl" }]).length, 1)
  assert.equal(paletteBodyHitsOf(page([hit("D:\\s\\a.jsonl", 1)]), { id: "win", name: "Windows", platform: "windows" }, [{ id: "t", path: "d:/S/a.jsonl" }]).length, 0)
})

test("display prefix (~/) and breadcrumbs match root by device platform while preserving original spelling", () => {
  assert.equal(homeShort("d:/pi-e2e/s7", ["D:\\pi-e2e"], "windows"), "~/s7")
  assert.equal(homeShort("/Home/me/x", ["/home/me"], "linux"), "/Home/me/x")
  assert.equal(homeShort("/Home/me/x", ["/home/me"]), "~/x", "omitted platform uses lenient legacy rule")
  assert.deepEqual(breadcrumbOf("D:\\pi-e2e\\s7\\sub", "d:/pi-e2e", "windows").map((c) => [c.label, c.path]), [["~", "d:/pi-e2e"], ["s7", "d:/pi-e2e/s7"], ["sub", "d:/pi-e2e/s7/sub"]])
  assert.deepEqual(breadcrumbOf("/srv/App/x", "/srv/app", "linux"), [{ label: "~", path: "/srv/app" }])
})

test("folder existence cache keys by device platform: Windows variant hits missing cache; Linux case variant is distinct", async () => {
  const notFound = async () => {
    throw Object.assign(new Error("gone"), { code: "fs_not_found" })
  }
  assert.equal(await probeFolderExistence("r3-win", "D:\\pi-e2e\\gone", notFound, "windows"), "missing")
  assert.equal(folderExistenceOf("r3-win", "d:/PI-E2E/gone/", "windows"), "missing")
  assert.equal(await probeFolderExistence("r3-lnx", "/srv/Gone", notFound, "linux"), "missing")
  assert.equal(folderExistenceOf("r3-lnx", "/srv/Gone/", "linux"), "missing")
  assert.equal(folderExistenceOf("r3-lnx", "/srv/gone", "linux"), null, "not probed yet")
})

/* ---------------- Canonical spelling at startup: relay / extension / attach ---------------- */

const CANON_CASES = [
  ["d:/pi-e2e/s2/", "windows", "D:\\pi-e2e\\s2"],
  ["D:\\pi-e2e\\s2", "windows", "D:\\pi-e2e\\s2"],
  ["D:/pi-e2e/s2", "", "D:\\pi-e2e\\s2"],
  ["d:/", "windows", "D:\\"],
  ["D:\\\\", "win32", "D:\\"],
  ["//server/share/x/", "windows", "\\\\server\\share\\x"],
  ["/work", "windows", "/work"],
  ["/Users/me/Work/", "macos", "/Users/me/Work"],
  ["/", "linux", "/"],
  ["/srv/a\\b/", "linux", "/srv/a\\b"],
  ["C:/x", "linux", "C:/x"],
  ["/tmp/", "", "/tmp"],
]

test("relay canonicalCwd: Windows uppercases drive, uses backslashes, strips trailing sep (keeps D:\\); macOS/Linux strip trailing /; matches normPath", () => {
  for (const [input, platform, want] of CANON_CASES) assert.equal(relayCanonicalCwd(input, platform), want, `${input} @ ${platform || "unknown"}`)
  for (const [input, platform] of CANON_CASES) assert.equal(normPath(relayCanonicalCwd(input, platform), platform), normPath(input, platform), `${input} comparison key unchanged after normalization`)
  assert.equal(relayCanonicalCwd(null, "windows"), null)
  assert.equal(relayCanonicalCwd("", "windows"), "")
})

test("web pathKeyOf matches relay normPath for the same input and normalized platform", () => {
  const paths = ["D:\\pi-e2e\\s2", "d:/PI-E2E/s2/", "D:\\", "C:/", "\\\\server\\Share\\x\\", "/Users/me/Work/", "/srv/App", "/srv/a\\b/", "/", "", "relative\\Dir/"]
  for (const platform of ["windows", "win32", "macos", "darwin", "linux", "freebsd", "", undefined]) {
    for (const p of paths) assert.equal(pathKeyOf(p, platform), normPath(p, normalizePlatform(platform)), `${JSON.stringify(p)} @ ${platform}`)
  }
})

test("extension: room registration and manifest cwd canonicalize by platform (same rule as relay); session file path unchanged", () => {
  const nodePlatform = { windows: "win32", win32: "win32", macos: "darwin", linux: "linux", "": "linux" }
  for (const [input, platform, want] of CANON_CASES) {
    if (platform === "") continue
    assert.equal(ext.canonicalCwd(input, nodePlatform[platform]), want, `${input} @ ${platform}`)
  }
  const row = ext.normalizeSessionEntry({ id: "s1", path: "C:\\Users\\me\\.pi\\s1.jsonl", cwd: "d:/pi-e2e/s2" }, "", "win32")
  assert.equal(row.cwd, "D:\\pi-e2e\\s2")
  assert.equal(row.path, "C:/Users/me/.pi/s1.jsonl")
  assert.equal(ext.normalizeSessionEntry({ id: "s2" }, "/srv/app/", "linux").cwd, "/srv/app")
  const b = new ext.Bridge()
  b.roomId = "R"
  b.platform = "win32"
  b.cwd = "d:\\pi-e2e\\s7\\"
  assert.equal(b.roomPayload().cwd, "D:\\pi-e2e\\s7")
  b.platform = "linux"
  b.cwd = "/srv/App/"
  assert.equal(b.roomPayload().cwd, "/srv/App")
})

test("attach: harness_start launch dir uppercases Windows drive, uses backslashes, strips trailing slash (including session resume)", async () => {
  assert.equal(attach.launchDir("d:/pi-e2e/s7/", "win32"), "D:\\pi-e2e\\s7")
  assert.equal(attach.launchDir("D:\\", "win32"), "D:\\")
  assert.equal(attach.launchDir("/srv/app/", "linux"), "/srv/app")
  const dir = fs.mkdtempSync(path.join(TMP, "attach-"))
  const ctl = new attach.AttachController({
    platform: "win32",
    relay: "ws://127.0.0.1:7001",
    token: "tok",
    deviceId: "dev-1",
    accountId: "admin",
    deviceName: "Windows",
    projects: ["D:\\pi-e2e\\s7"],
    attachFile: path.join(dir, "remote-attach.json"),
    maxHours: 12,
    existsDir: () => true,
    exitHome: dir,
    launchWaitMs: 0,
    spawnImpl: () => ({ unref() {}, on() {} }),
    sessionLookup: async (id) => (id === "s1" ? { id: "s1", path: "C:\\sess\\t_s1.jsonl", cwd: "d:\\pi-e2e\\s7", deleted: false } : null),
    writeOut: () => {},
    exit: () => {},
    status: false,
  })
  const plan = await ctl.planLaunch({ cwd: "d:/pi-e2e/s7/", source: "remote" })
  assert.equal(plan.status, "spawn")
  assert.equal(plan.cwd, "D:\\pi-e2e\\s7")
  const resumed = await ctl.planLaunch({ sessionId: "s1", source: "remote" })
  assert.equal(resumed.status, "spawn")
  assert.equal(resumed.cwd, "D:\\pi-e2e\\s7")
})

/* ---------------- relay real WS: storage and broadcast ---------------- */

const LOCAL_TOKEN = "local-token-path-r3-000001"
const VIEWER_TOKEN = "viewer-token-path-r3-0001"
const ADMIN_TOKEN = "admin-token-path-r3-000001"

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
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve)
      ws.once("error", reject)
    }),
    send(obj) {
      ws.send(JSON.stringify(obj))
    },
    type(type, extra = () => true, ms = 3000) {
      const pred = (f) => f.type === type && extra(f)
      const hit = frames.find((f) => !f.__taken && pred(f))
      if (hit) {
        hit.__taken = true
        return Promise.resolve(hit)
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1)
            reject(new Error(`Timed out waiting for ${type}; received: ${frames.map((f) => f.type).join(",")}`))
          }, ms),
        }
        waiters.push(w)
      })
    },
    close() {
      ws.terminate()
    },
  }
  return api
}

async function authedLocal(relay) {
  const c = client(relay.localPort)
  await c.opened
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN })
  assert.equal((await c.type("auth_result")).ok, true)
  return c
}

test("relay: room_register and manifest ingest canonicalize cwd by platform; legacy index entry (D:/x) stays unchanged on disk and on wire", async (t) => {
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: fs.mkdtempSync(path.join(TMP, "relay-")),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
  })
  t.after(() => relay.close())
  const win = await authedLocal(relay)
  t.after(() => win.close())
  win.send({ type: "device_register", device: { id: "dev-w", name: "Windows", platform: "windows", projects: ["D:\\pi-e2e\\s7"], windowExpiresAt: Date.now() + 3600e3 } })
  await new Promise((r) => setTimeout(r, 30))
  const accountId = relay.devices.get("dev-w").accountId
  // Legacy on-disk format from an older relay: seed directly into index to simulate pre-upgrade data
  relay.index.applyManifest(accountId, "dev-w", { full: false, updatedAt: 1, sessions: [{ id: "legacy", name: "Legacy", cwd: "D:/pi-e2e/s7", updatedAt: 1 }] })

  const extc = await authedLocal(relay)
  t.after(() => extc.close())
  extc.send({ type: "room_register", room: { id: "R3", label: "s7", cwd: "d:/pi-e2e/s7/", deviceId: "dev-w", deviceName: "Windows", platform: "windows", epoch: 1, instance: "i" } })
  await extc.type("room_registered")
  assert.equal(relay.rooms.peek("R3").cwd, "D:\\pi-e2e\\s7")
  extc.send({
    type: "session_manifest",
    deviceId: "dev-w",
    full: false,
    updatedAt: 100,
    sessions: [
      { id: "R3", name: "", cwd: "D:/pi-e2e/s7", updatedAt: 20, active: true },
      { id: "old", name: "Old session", cwd: "d:\\pi-e2e\\s7\\", updatedAt: 10 },
      { id: "nodrive", name: "x", cwd: "/work/", updatedAt: 5 },
    ],
  })
  await new Promise((r) => setTimeout(r, 40))
  const stored = Object.fromEntries(relay.index.listSessions(accountId, "dev-w").sessions.map((s) => [s.id, s.cwd]))
  assert.deepEqual(stored, { R3: "D:\\pi-e2e\\s7", old: "D:\\pi-e2e\\s7", nodrive: "/work", legacy: "D:/pi-e2e/s7" }, "new rows canonicalized on ingest; pre-existing legacy row unchanged")

  const v = client(relay.viewerPort)
  await v.opened
  t.after(() => v.close())
  v.send(authFrame(VIEWER_TOKEN))
  assert.equal((await v.type("auth_result")).ok, true)
  v.send({ type: "list_rooms" })
  const roster = await v.type("room_list", (f) => (f.rooms || []).some((r) => r.id === "R3"))
  assert.equal(roster.rooms.find((r) => r.id === "R3").cwd, "D:\\pi-e2e\\s7")
  v.send({ type: "get_sessions", id: "g1", deviceId: "dev-w" })
  const page = await v.type("session_list", (f) => f.id === "g1")
  assert.deepEqual(Object.fromEntries(page.sessions.map((s) => [s.id, s.cwd])), { R3: "D:\\pi-e2e\\s7", old: "D:\\pi-e2e\\s7", nodrive: "/work", legacy: "D:\\pi-e2e\\s7" })
})

test("activity on a different server cannot suppress a restored folder, even with identical device IDs", async t => {
  const { missingFoldersOf } = await import("../ui/src/pi/model/folderExistence.ts")
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const missing = () => { throw Object.assign(new Error("gone"), { code: "fs_not_found" }) }
  const found = async () => []
  const probe = (fn, scope, name = "/trial") => probeFolderExistence("scope-device", name, fn, "linux", scope)
  assert.equal(await probe(missing, "old"), "missing")
  assert.equal(await probe(found, "new"), "exists")
  now += 30_001
  assert.equal(await probe(found, "old"), "exists")
  assert.equal(await probe(() => { throw Error("offline") }, "retry"), null)
  assert.equal(await probe(found, "retry"), "exists")
  for (let i = 0; i < 800; i++) await probe(missing, "many", "/trial/" + i)
  assert.equal(missingFoldersOf("scope-device", "many").size, 512)
  assert.equal(missingFoldersOf("scope-device", "new").size, 0)
})
