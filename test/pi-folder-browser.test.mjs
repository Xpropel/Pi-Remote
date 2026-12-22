// P9 C (spec §5.5 / §5.6): pure helpers for per-device folder selection — device scope labels, folder allowlist/roots (including Windows rules),
// device-isolated recent folders, breadcrumbs, `~/` shortening, known folders, search filter, browse capability & reasons, and list_dirs sanitization.
// Node loads ui/src .ts files directly (Node >= 22.18 type stripping); relative imports must keep .ts extensions.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import { DIR_LIST_MAX, devicesFromRoomList, folderAllowed, parseDirList, underRoots } from "../ui/src/relay/devices.ts"
import { deviceScopeLabel, folderForDevice, homeShort, newSessionDefaultsOf, recentFoldersOf } from "../ui/src/pi/model/newSession.ts"
import {
  BROWSE_REASON,
  browseAccessOf,
  breadcrumbOf,
  emptyFolderBrowserState,
  filterFolders,
  folderErrorText,
  initialBrowsePathOf,
  knownFoldersOf,
  middleEllipsis,
} from "../ui/src/pi/model/folderBrowser.ts"

/* ---------------- Device scope label (D9 / spec §5.5) ---------------- */

describe("deviceScopeLabel: single device on a platform says 'On this Mac'; multiple say device name", () => {
  const mac = (id, name) => ({ id, name, platform: "darwin" })

  test("single Mac: On this Mac", () => {
    const mbp = mac("d-mbp", "MacBook Pro")
    assert.equal(deviceScopeLabel(mbp, [mbp]), "On this Mac")
  })

  test("two Macs on the same platform: includes device name", () => {
    const mbp = mac("d-mbp", "MacBook Pro")
    const studio = mac("d-studio", "Mac Studio")
    assert.equal(deviceScopeLabel(mbp, [mbp, studio]), "On MacBook Pro")
    assert.equal(deviceScopeLabel(studio, [mbp, studio]), "On Mac Studio")
  })

  test("Windows / Linux behave identically, including relay-normalized platform names", () => {
    const win = { id: "d-win", name: "ThinkPad", platform: "win32" }
    assert.equal(deviceScopeLabel(win, [win]), "On this Windows")
    const linux = { id: "d-lin", name: "linux-vm", platform: "linux" }
    assert.equal(deviceScopeLabel(linux, [linux]), "On this Linux")
    const macos = { id: "d-p9", name: "p9-mac", platform: "macos" }
    assert.equal(deviceScopeLabel(macos, [macos]), "On this Mac")
  })

  test("multiple nameless devices fall back to platform name; unknown platform falls back to name or 'This device'", () => {
    const a = { id: "a", name: "", platform: "windows" }
    const b = { id: "b", name: "", platform: "windows" }
    assert.equal(deviceScopeLabel(a, [a, b]), "On Windows")
    const odd = { id: "c", name: "FreeBSD Box", platform: "freebsd" }
    assert.equal(deviceScopeLabel(odd, [odd]), "On FreeBSD Box")
    const nameless = { id: "d", name: "", platform: "" }
    assert.equal(deviceScopeLabel(nameless, [nameless]), "On This device")
  })
})

/* ---------------- Folder allowlist (folderAllowed / underRoots) ---------------- */

describe("folderAllowed: allowlist + browse roots matching relay rules", () => {
  test("allowlist directories require exact match (ignoring trailing slash)", () => {
    const device = { projects: ["/Users/user/CLI/Pi-Remote"], browseRoots: [], platform: "macos" }
    assert.equal(folderAllowed(device, "/Users/user/CLI/Pi-Remote"), true)
    assert.equal(folderAllowed(device, "/Users/user/CLI/Pi-Remote/"), true)
    assert.equal(folderAllowed(device, "/Users/user/CLI/Pi-Remote/ui"), false, "subdirectories are not in allowlist (matches relay cwdAllowed)")
    assert.equal(folderAllowed(device, "/Users/user/CLI"), false)
  })

  test("browse roots allow the root and descendants, rejecting non-boundary prefixes", () => {
    const device = { projects: [], browseRoots: ["/Users/user"], platform: "macos" }
    assert.equal(folderAllowed(device, "/Users/user"), true)
    assert.equal(folderAllowed(device, "/Users/user/code/pi-remote"), true)
    assert.equal(folderAllowed(device, "/Users/userb/x"), false)
    assert.equal(folderAllowed(device, "/Users/user2"), false)
  })

  test("macOS / Windows ignore case and slash direction; Linux is case-sensitive", () => {
    const mac = { projects: [], browseRoots: ["/Users/user"], platform: "macos" }
    assert.equal(folderAllowed(mac, "/users/user/code"), true)
    const win = { projects: [], browseRoots: ["C:\\Users\\user"], platform: "windows" }
    assert.equal(folderAllowed(win, "C:\\Users\\user\\code"), true)
    assert.equal(folderAllowed(win, "c:/users/user/code"), true, "Windows treats backslashes and forward slashes identically")
    assert.equal(folderAllowed(win, "C:\\Users\\userb"), false)
    const linux = { projects: [], browseRoots: ["/srv/Apps"], platform: "linux" }
    assert.equal(folderAllowed(linux, "/srv/Apps/web"), true)
    assert.equal(folderAllowed(linux, "/srv/apps/web"), false, "Linux is case-sensitive")
  })

  test("Windows: UNC paths do not match non-UNC browse roots", () => {
    const win = { projects: [], browseRoots: ["C:\\Users\\user"], platform: "windows" }
    assert.equal(folderAllowed(win, "\\\\server\\share\\code"), false)
    assert.equal(underRoots(["\\\\server\\share"], "\\\\server\\share\\code", "windows"), true, "UNC root matches its descendants")
  })

  test("disabled browsing / missing browseRoots falls back to allowlist", () => {
    assert.equal(folderAllowed({ projects: ["/p"], browseRoots: [], platform: "" }, "/p"), true)
    assert.equal(folderAllowed({ projects: ["/p"], browseRoots: [], platform: "" }, "/p/x"), false)
    assert.equal(folderAllowed({ projects: ["/p"], browseRoots: undefined, platform: "" }, "/p"), true)
  })

  test("browseRoots from relay are parsed by parseDevice, defaulting to [] and capped at 8", () => {
    const [dev] = devicesFromRoomList([{ id: "d1", online: true, browseRoots: ["/Users/user", "", 3, "/srv"] }], [])
    assert.deepEqual(dev.browseRoots, ["/Users/user", "/srv"])
    const [old] = devicesFromRoomList([{ id: "d2", online: true }], [])
    assert.deepEqual(old.browseRoots, [])
    const [many] = devicesFromRoomList([{ id: "d3", online: true, browseRoots: Array.from({ length: 12 }, (_, i) => `/r${i}`) }], [])
    assert.equal(many.browseRoots.length, 8)
  })
})

/* ---------------- Recent folders stay scoped per device ---------------- */

describe("recentFoldersOf: recent folders never mix across devices", () => {
  const SESSIONS_A = [
    { cwd: "/Users/user/work/proj", updatedAt: 30 },
    { cwd: "/Users/user/work/shared", updatedAt: 20 },
    { cwd: "/Users/user/work/proj", updatedAt: 10 },
  ]
  const SESSIONS_B = [
    { cwd: "/Users/b/other", updatedAt: 40 },
    { cwd: "/Users/b/other", updatedAt: 5 },
  ]
  const DEVICE_A = { projects: ["/Users/user/work/proj"], browseRoots: ["/Users/user"], platform: "macos" }
  const DEVICE_B = { projects: [], browseRoots: ["/Users/b"], platform: "macos" }

  test("sorts by updatedAt descending, deduplicates, keeps only allowed folders for that device", () => {
    assert.deepEqual(recentFoldersOf(SESSIONS_A, DEVICE_A), ["/Users/user/work/proj", "/Users/user/work/shared"])
    assert.deepEqual(recentFoldersOf(SESSIONS_B, DEVICE_B), ["/Users/b/other"])
  })

  test("passing device A sessions to device B yields empty (no cross-device mixing)", () => {
    assert.deepEqual(recentFoldersOf(SESSIONS_A, DEVICE_B), [])
    assert.deepEqual(recentFoldersOf(SESSIONS_B, DEVICE_A), [])
  })

  test("limit applies; passing a string array keeps legacy projects behavior", () => {
    assert.deepEqual(recentFoldersOf(SESSIONS_A, DEVICE_A, 1), ["/Users/user/work/proj"])
    assert.deepEqual(recentFoldersOf(SESSIONS_A, ["/Users/user/work/proj"]), ["/Users/user/work/proj"])
  })

  test("folderForDevice keeps allowed folder or falls back to the device's first folder", () => {
    assert.equal(folderForDevice(DEVICE_A, "/Users/user/work/shared"), "/Users/user/work/shared")
    assert.equal(folderForDevice(DEVICE_A, "/opt/elsewhere"), "/Users/user/work/proj")
    assert.equal(folderForDevice({ projects: [], browseRoots: ["/Users/user"], platform: "macos" }, null), "/Users/user")
    assert.equal(folderForDevice(null, "/x"), null)
  })

  test("newSessionDefaultsOf preselects folder using device folderAllowed", () => {
    const pick = newSessionDefaultsOf({
      devices: [{ id: "d-mbp", name: "MacBook Pro", platform: "darwin", online: true, projects: [], browseRoots: ["/Users/user"], ...baseDevice() }],
      rooms: [],
      sessionsByDevice: { "d-mbp": [{ ...baseSession(), id: "s1", cwd: "/Users/user/work/x", updatedAt: 10 }] },
      selectedDeviceId: "d-mbp",
    })
    assert.deepEqual(pick, { deviceId: "d-mbp", folder: "/Users/user/work/x" })
  })
})

function baseDevice() {
  return { accountId: "a", lastAttachAt: null, firstSeenAt: null, windowExpiresAt: null, auth: null, paired: false }
}
function baseSession() {
  return { name: "", firstMessage: "", path: "/s/x.jsonl", messageCount: 1, sizeBytes: 1, active: false, online: false }
}

/* ---------------- Breadcrumbs / ~/ display ---------------- */

describe("breadcrumbOf: each segment from browse root to current folder carries full path", () => {
  test("macOS: first segment is ~ followed by directory names", () => {
    assert.deepEqual(breadcrumbOf("/Users/user/CLI/Pi-Remote", "/Users/user"), [
      { label: "~", path: "/Users/user" },
      { label: "CLI", path: "/Users/user/CLI" },
      { label: "Pi-Remote", path: "/Users/user/CLI/Pi-Remote" },
    ])
  })

  test("root itself produces one segment; trailing slashes do not matter", () => {
    assert.deepEqual(breadcrumbOf("/Users/user", "/Users/user"), [{ label: "~", path: "/Users/user" }])
    assert.deepEqual(breadcrumbOf("/Users/user/", "/Users/user/"), [{ label: "~", path: "/Users/user" }])
  })

  test("Windows: splits backslash paths and normalizes breadcrumb paths to /", () => {
    assert.deepEqual(breadcrumbOf("C:\\Users\\dev\\src", "C:\\Users\\dev"), [
      { label: "~", path: "C:/Users/dev" },
      { label: "src", path: "C:/Users/dev/src" },
    ])
  })

  test("outside root or empty path returns root segment or empty array", () => {
    assert.deepEqual(breadcrumbOf("/Users/other/x", "/Users/user"), [{ label: "~", path: "/Users/user" }])
    assert.deepEqual(breadcrumbOf("", "/Users/user"), [])
  })
})

describe("homeShort: shortens browse root (home directory) prefix to ~/", () => {
  test("inside root, exact root, outside root, and empty roots", () => {
    assert.equal(homeShort("/Users/user/code/pi-remote", ["/Users/user"]), "~/code/pi-remote")
    assert.equal(homeShort("/Users/user", ["/Users/user"]), "~")
    assert.equal(homeShort("/Users/user/", ["/Users/user/"]), "~")
    assert.equal(homeShort("/opt/tools", ["/Users/user"]), "/opt/tools")
    assert.equal(homeShort("/Users/user/x", []), "/Users/user/x")
    assert.equal(homeShort("", ["/Users/user"]), "")
  })

  test("picks deepest matching root; handles Windows backslashes", () => {
    assert.equal(homeShort("/Users/user/code/x", ["/Users/user", "/Users/user/code"]), "~/x")
    assert.equal(homeShort("C:\\Users\\dev\\src", ["C:\\Users\\dev"]), "~/src")
  })
})

/* ---------------- Secondary menu folder list / search ---------------- */

describe("knownFoldersOf / filterFolders: allowlist + recent deduplicated; search filters known folders only", () => {
  const DEVICE = { projects: ["/Users/user/pi-remote", "/Users/user/notes-app"], browseRoots: ["/Users/user"], platform: "macos" }
  const SESSIONS = [
    { cwd: "/Users/user/pi-remote", updatedAt: 30 },
    { cwd: "/Users/user/dotfiles", updatedAt: 20 },
    { cwd: "/Users/user/notes-app", updatedAt: 10 },
  ]

  test("allowlist first, then recent folders descending, deduplicated", () => {
    assert.deepEqual(knownFoldersOf(DEVICE, SESSIONS), ["/Users/user/pi-remote", "/Users/user/notes-app", "/Users/user/dotfiles"])
  })

  test("filterFolders matches directory name or full path case-insensitively", () => {
    const list = ["/Users/user/code/pi-remote", "/Users/user/code/notes-app", "/Users/user/work/billing"]
    assert.deepEqual(filterFolders("", list), list)
    assert.deepEqual(filterFolders("notes", list), ["/Users/user/code/notes-app"])
    assert.deepEqual(filterFolders("CODE", list), ["/Users/user/code/pi-remote", "/Users/user/code/notes-app"])
    assert.deepEqual(filterFolders("missing-folder", list), [])
  })
})

/* ---------------- Browse capability / reasons (spec §5.1-6) ---------------- */

describe("browseAccessOf: three disabled reasons match spec copy", () => {
  test("device offline", () => {
    assert.deepEqual(browseAccessOf({ online: false, browseRoots: ["/Users/user"] }), { canBrowse: false, reason: BROWSE_REASON.offline })
    assert.equal(BROWSE_REASON.offline, "Device is not connected; connect to browse folders")
  })

  test("legacy attach (missing fs.browse capability)", () => {
    assert.deepEqual(browseAccessOf({ online: true, browseRoots: ["/Users/user"], features: [] }), { canBrowse: false, reason: BROWSE_REASON.update })
    assert.equal(BROWSE_REASON.update, "The attach window for this device needs updating")
  })

  test("browsing disabled on device (empty browseRoots)", () => {
    assert.deepEqual(browseAccessOf({ online: true, browseRoots: [] }), { canBrowse: false, reason: BROWSE_REASON.disabled })
    assert.equal(BROWSE_REASON.disabled, "Folder browsing is not enabled on this device")
  })

  test("online + fs.browse + browseRoots enables browsing", () => {
    assert.deepEqual(browseAccessOf({ online: true, browseRoots: ["/Users/user"], features: ["fs.browse"] }), { canBrowse: true, reason: null })
  })
})

describe("initialBrowsePathOf: starts at selected folder or delegates to first root if outside scope", () => {
  const DEVICE = { browseRoots: ["/Users/user"], platform: "macos" }
  test("returns current path when inside root, else null (attach uses first root)", () => {
    assert.equal(initialBrowsePathOf(DEVICE, "/Users/user/code/pi-remote"), "/Users/user/code/pi-remote")
    assert.equal(initialBrowsePathOf(DEVICE, "/opt/elsewhere"), null)
    assert.equal(initialBrowsePathOf(DEVICE, null), null)
  })
})

/* ---------------- list_dirs sanitization / error copy / middle ellipsis ---------------- */

describe("parseDirList: trusts only name / path and caps at 500 entries", () => {
  test("normal reply", () => {
    assert.deepEqual(
      parseDirList({
        root: "/Users/user",
        path: "/Users/user/code",
        parent: "/Users/user",
        entries: [{ name: "pi-remote", path: "/Users/user/code/pi-remote" }],
        truncated: false,
      }),
      {
        root: "/Users/user",
        path: "/Users/user/code",
        parent: "/Users/user",
        entries: [{ name: "pi-remote", path: "/Users/user/code/pi-remote" }],
        truncated: false,
      },
    )
  })

  test("drops invalid fields; root parent is null; missing path defaults to empty string", () => {
    const parsed = parseDirList({ parent: 3, entries: [{ name: "x" }, { name: "", path: "/x" }, { name: "ok", path: "/y" }, 5] })
    assert.equal(parsed.path, "")
    assert.equal(parsed.parent, null)
    assert.deepEqual(parsed.entries, [{ name: "ok", path: "/y" }])
    assert.equal(parseDirList(null).entries.length, 0)
  })

  test(`caps entries at ${DIR_LIST_MAX} and marks truncated`, () => {
    const entries = Array.from({ length: DIR_LIST_MAX + 1 }, (_, i) => ({ name: `d${i}`, path: `/d${i}` }))
    const parsed = parseDirList({ root: "/", path: "/", entries, truncated: false })
    assert.equal(parsed.entries.length, DIR_LIST_MAX)
    assert.equal(parsed.truncated, true)
  })
})

describe("folderErrorText / middleEllipsis / emptyFolderBrowserState", () => {
  test("error codes match spec §5.2; unknown codes fall back to message then default", () => {
    assert.equal(folderErrorText("fs_outside_root"), "Outside the allowed browsing area")
    assert.equal(folderErrorText("fs_not_found"), "Folder doesn't exist")
    assert.equal(folderErrorText("fs_not_dir"), "This is not a folder")
    assert.equal(folderErrorText("fs_denied"), "No permission to read this folder")
    assert.equal(folderErrorText("browse_disabled"), "Folder browsing is not enabled on this device")
    assert.equal(folderErrorText("device_update_required"), "The attach window for this device needs updating")
    assert.equal(folderErrorText("device_offline"), "Device is not connected; connect to browse folders")
    assert.equal(folderErrorText("weird", "Device error message"), "Device error message")
    assert.equal(folderErrorText(), "Failed to read folder")
  })

  test("middleEllipsis keeps head and tail with … in the middle", () => {
    assert.equal(middleEllipsis("/short", 56), "/short")
    const long = "/Users/user/code/" + "x".repeat(60)
    const out = middleEllipsis(long, 20)
    assert.equal(out.length, 20)
    assert.ok(out.includes("…"))
    assert.ok(out.startsWith("/Users/user"))
    assert.ok(out.endsWith("xxxx"))
  })

  test("emptyFolderBrowserState returns default empty state with patch overrides", () => {
    assert.deepEqual(emptyFolderBrowserState(), {
      path: "",
      root: "",
      parent: null,
      entries: [],
      truncated: false,
      loading: false,
      error: null,
      showHidden: false,
    })
    assert.equal(emptyFolderBrowserState({ loading: true }).loading, true)
  })
})

test("root breadcrumbs remain absolute and POSIX names containing backslashes stay intact", () => {
  assert.deepEqual(breadcrumbOf("/a/b", "/", "linux").map(c => c.path), ["/", "/a", "/a/b"])
  assert.deepEqual(breadcrumbOf("D:\\a\\b", "D:\\", "windows").map(c => c.path), ["D:/", "D:/a", "D:/a/b"])
  assert.deepEqual(breadcrumbOf("/a/b\\c", "/a", "linux").at(-1), { label: "b\\c", path: "/a/b\\c" })
})

test("a directory page continuation refers to the final returned name only", () => {
  const page = { entries: [{ name: "archive", path: "/work/archive" }], truncated: true, nextAfter: "archive" }
  assert.equal(parseDirList(page).nextAfter, "archive")
  assert.ok(!("nextAfter" in parseDirList({ ...page, nextAfter: "/other" })))
  assert.ok(!("nextAfter" in parseDirList({ ...page, truncated: false })))
  assert.ok(!("nextAfter" in parseDirList({ truncated: true })), "older attach retains a truncation-only page")
})
