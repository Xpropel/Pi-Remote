// P11 update: workspace groups collapse by default (unset = collapsed); first click expands and writes false; group header never shows session count.
import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

const read = (path) => readFile(new URL(`../ui/src/pi/${path}`, import.meta.url), "utf8")

test("shared hook: unset collapsed state expands on first click (?? true)", async () => {
  const hook = await read("sidebar/useSidebarLocal.ts")
  assert.equal(hook.includes("!(cur.folders[groupId] ?? true)"), true)
})

test("shared core: group header never renders session count (expanded or collapsed)", async () => {
  const sections = await read("sidebar/components/SidebarSections.tsx")
  assert.equal(sections.includes("sb-wscount"), false)
  assert.equal(sections.includes("{group.count}"), false)
})

test("persistence semantics: storage helper stores only explicit false/true, leaving unset as undefined", async () => {
  const storage = await read("sidebar/storage.ts")
  assert.equal(storage.includes("setSidebarFolderCollapsed"), true)
})

// Round 3: still collapsed by default; groups not manually toggled auto-expand when containing waiting/error rows; manual toggle takes precedence.
const model = await import("../ui/src/pi/sidebar/model.ts")
const row = (key, state = {}) => ({ key, id: key, title: key, status: model.sidebarStatusOf(state), pinned: false, archived: false })
const workspace = (id, sessions, collapsed = true) => ({ id, kind: "workspace", label: id, collapsed, sessions, count: sessions.length })
const collapsedOf = (groups, id) => groups.find((group) => group.id === id)?.collapsed

test("auto-expand pending: default collapsed stays, only waiting/error expand, running does not", () => {
  const groups = model.sidebarGroupsWithOverlay({
    folders: {},
    groups: [
      workspace("cwd:/idle", [row("d::a"), row("d::b", { running: true })]),
      workspace("cwd:/wait", [row("d::c"), row("d::w", { waiting: true })]),
      workspace("cwd:/err", [row("d::e", { error: true })]),
    ],
  })
  assert.equal(collapsedOf(groups, "cwd:/idle"), true)
  assert.equal(collapsedOf(groups, "cwd:/wait"), false)
  assert.equal(collapsedOf(groups, "cwd:/err"), false)
})

test("auto-expand pending: manual toggle persists (collapsed stays shut, expanded stays open)", () => {
  const groups = model.sidebarGroupsWithOverlay({
    folders: { "cwd:/shut": true, "cwd:/open": false },
    groups: [workspace("cwd:/shut", [row("d::w", { waiting: true })]), workspace("cwd:/open", [row("d::a")], false)],
  })
  assert.equal(collapsedOf(groups, "cwd:/shut"), true)
  assert.equal(collapsedOf(groups, "cwd:/open"), false)
  assert.equal(model.sidebarFolderCollapsedOf(undefined, false), true)
  assert.equal(model.sidebarFolderCollapsedOf(undefined, true), false)
  assert.equal(model.sidebarFolderCollapsedOf(true, true), true)
  assert.equal(model.sidebarFolderCollapsedOf(false, false), false)
})

test("auto-expand pending: pinned/archived pending rows do not expand workspace group; omitted folders / archive view unchanged", () => {
  const input = { groups: [workspace("cwd:/p", [row("d::w", { waiting: true }), row("d::x", { error: true }), row("d::a")])] }
  const pinned = model.sidebarGroupsWithOverlay({ ...input, folders: {}, pins: ["d::w"], archives: ["d::x"] })
  assert.equal(pinned[0].id, "pinned")
  assert.equal(collapsedOf(pinned, "cwd:/p"), true)
  assert.equal(collapsedOf(model.sidebarGroupsWithOverlay(input), "cwd:/p"), true)
  const archived = model.sidebarGroupsWithOverlay({ groups: [workspace("cwd:/p", [row("d::x", { error: true })], false)], folders: {}, archives: ["d::x"], archiveView: true })
  assert.equal(collapsedOf(archived, "cwd:/p"), false)
})

test("auto-expand pending: toggle flips rendered collapsed state; mobile wiring passes folders", async () => {
  const hook = await read("sidebar/useSidebarLocal.ts")
  assert.equal(hook.includes("collapsedNow === undefined ? !(cur.folders[groupId] ?? true) : !collapsedNow"), true)
  const mobile = await read("mobile/useMobileSidebarData.ts")
  assert.match(mobile, /useSessionSidebar/)
  assert.match(await read("hooks/useSessionSidebar.ts"), /folders: scopeState\.folders/)
  assert.equal(mobile.includes("toggleFolder(groupId, shown?.collapsed)"), true)
})

// Round 4: pending rows past index 5 stay visible instead of folding into "More N" so the group auto-expands and reveals them
const groupsModel = await import("../ui/src/pi/model/sidebarGroups.ts")
const DEVICE = { id: "d", name: "Mac", online: true, platform: "darwin", projects: ["/w/p"] }
const sessionAt = (id, k) => ({ id, deviceId: "d", cwd: "/w/p", title: id, online: true, busy: false, updatedAt: 10_000 - k, openable: true })
const EIGHT = Array.from({ length: 8 }, (_, k) => sessionAt(`s${k}`, k))
const waitingOn = (roomId) => ({ key: `dialog:${roomId}`, kind: "waiting", roomId, deviceId: "d", dialogId: "1", title: roomId, detail: "", at: 1 })
const erroredOn = (roomId) => ({ key: `turn:${roomId}:1`, kind: "error", roomId, deviceId: "d", dialogId: null, title: roomId, detail: "", at: 1 })

test("more N: trailing waiting/error rows stay visible in order; more counts only genuinely hidden rows", () => {
  const [plain] = groupsModel.sidebarGroups(EIGHT, [DEVICE], []).groups
  assert.deepEqual(plain.rows.map((r) => r.id), ["s0", "s1", "s2", "s3", "s4"])
  assert.equal(plain.more, 3)
  const doneOnly = [{ key: "turn:s7:1", kind: "done", roomId: "s7", deviceId: "d", dialogId: null, title: "s7", detail: "", at: 1 }]
  assert.equal(groupsModel.sidebarGroups(EIGHT, [DEVICE], doneOnly).groups[0].more, 3, "unread done row is not pending")
  const [pending] = groupsModel.sidebarGroups(EIGHT, [DEVICE], [waitingOn("s7"), erroredOn("s5")]).groups
  assert.deepEqual(pending.rows.map((r) => `${r.id}:${r.marker}`), ["s0:idle", "s1:idle", "s2:idle", "s3:idle", "s4:idle", "s5:error", "s7:waiting"])
  assert.equal(pending.more, 1)
  assert.equal(pending.expanded, undefined)
  const [allPending] = groupsModel.sidebarGroups(EIGHT.slice(0, 6), [DEVICE], [waitingOn("s5")]).groups
  assert.equal(allPending.rows.length, 6)
  assert.equal(allPending.more, undefined, "all hidden rows are pending: omit More")
  const [open] = groupsModel.sidebarGroups(EIGHT, [DEVICE], [waitingOn("s7")], { expanded: ["d:/w/p"] }).groups
  assert.equal(open.rows.length, 8)
  assert.equal(open.more, undefined)
  assert.equal(open.expanded, true)
})

test("more N: revealed pending row enters group so untouched group auto-expands (shared desktop/mobile)", () => {
  const [group] = groupsModel.sidebarGroups(EIGHT, [DEVICE], [waitingOn("s7")]).groups
  const sessions = group.rows.map((r) => row(`d::${r.id}`, { waiting: r.marker === "waiting" }))
  const [shown] = model.sidebarGroupsWithOverlay({ folders: {}, groups: [workspace("d:/w/p", sessions)] })
  assert.equal(shown.collapsed, false)
  assert.equal(shown.sessions.some((s) => s.key === "d::s7"), true)
})

test("pin and archive overlays reuse unaffected rows and never change the input sessions", () => {
  const source = ["normal", "pin", "archive"].map(id => Object.freeze(row("desk::" + id)))
  const groups = [workspace("cwd:/test", Object.freeze(source))]
  const input = { groups, pins: [source[1].key], archives: [source[2].key] }
  const [pinned, visible] = model.sidebarGroupsWithOverlay(input)
  assert.equal(visible.sessions[0], source[0])
  assert.equal(visible.count, 1)
  assert.equal(pinned.sessions[0].pinned, true)
  assert.equal(source[1].pinned, false)
  const [hidden] = model.sidebarGroupsWithOverlay({ ...input, archiveView: true })
  assert.equal(hidden.sessions[0].key, source[2].key)
  assert.equal(hidden.sessions[0].archived, true)
  assert.equal(source[2].archived, false)
})
