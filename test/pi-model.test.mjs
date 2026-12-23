// P5.1 view models (ui/src/pi/model/*.ts): design v1.3 §10 signatures & cases, plan §8.4 checklist.
// Pure Node test: model files import only .ts with explicit extensions so node --test loads them directly.
import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { phoneDockLayout, sheetLayout } from "../ui/src/pi/model/phoneDock.ts"
import { diffRowsFromEdit, rowsFromPatch } from "../ui/src/pi/model/diffRows.ts"

const _prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-US"], language: "en-US" }, configurable: true })
let rowMarkerOf, rowMarkerA11y, sessionRowName
let sidebarGroups, groupHeaderOf, sidebarGroupKey, PI_FLAT_GROUP_KEY
let trayItemsOf, queueSectionsOf, queueCountOf
let composerButtonOf, composerBlockOf, composerButtonLabel, composerReasonOf
let dialogCardState, PI_DIALOG_RECEIPT_MS
let toolWeightOf, mergeExploreRuns, exploreSummaryOf, turnReceipts, changesOfSession
let migratePiPrefs, setPiPref, DEFAULT_PI_PREFS
let modelRowsOf, modelDefaultOf, modelMenuEntriesOf, modelThinkingOptionsOf, modelFactsLineOf
let nextComposerTextOverflow
try {
  ;({ rowMarkerOf, rowMarkerA11y, sessionRowName } = await import("../ui/src/pi/model/rowMarker.ts"))
  ;({ sidebarGroups, groupHeaderOf, sidebarGroupKey, PI_FLAT_GROUP_KEY } = await import("../ui/src/pi/model/sidebarGroups.ts"))
  ;({ trayItemsOf, queueSectionsOf, queueCountOf } = await import("../ui/src/pi/model/tray.ts"))
  ;({ composerButtonOf, composerBlockOf, composerButtonLabel } = await import("../ui/src/pi/model/composerButton.ts"))
  ;({ composerReasonOf } = await import("../ui/src/pi/model/composerReason.ts"))
  ;({ dialogCardState, PI_DIALOG_RECEIPT_MS } = await import("../ui/src/pi/model/dialogCard.ts"))
  ;({ toolWeightOf, mergeExploreRuns, exploreSummaryOf } = await import("../ui/src/pi/model/toolWeight.ts"))
  ;({ turnReceipts } = await import("../ui/src/pi/model/receipts.ts"))
  ;({ changesOfSession } = await import("../ui/src/pi/model/changes.ts"))
  ;({ migratePiPrefs, setPiPref, DEFAULT_PI_PREFS } = await import("../ui/src/pi/model/prefs.ts"))
  ;({ modelRowsOf, modelDefaultOf, modelMenuEntriesOf, modelThinkingOptionsOf, modelFactsLineOf } = await import("../ui/src/pi/model/models.ts"))
  ;({ nextComposerTextOverflow } = await import("../ui/src/components/pi/composer/options.ts"))
} finally {
  if (_prevNav) Object.defineProperty(globalThis, "navigator", _prevNav)
  else delete globalThis.navigator
}

const NOW = Date.UTC(2026, 9, 24, 8, 0, 0)
const MIN = 60_000
const H = 60 * MIN

/* ---------------- rowMarker ---------------- */

test("rowMarkerOf: 6 kinds and priority order", () => {
  assert.equal(rowMarkerOf({ kind: "waiting" }, true, true, true), "waiting")
  assert.equal(rowMarkerOf({ kind: "error" }, true, true, true), "error")
  assert.equal(rowMarkerOf(null, true, true, true), "running")
  assert.equal(rowMarkerOf({ kind: "done" }, true, true, true), "running", "running overrides unread done")
  assert.equal(rowMarkerOf({ kind: "done" }, false, true, true), "unread")
  assert.equal(rowMarkerOf(null, false, false, false), "unloaded")
  assert.equal(rowMarkerOf(null, false, true, true), "idle")
})

test("rowMarkerOf: edge cases and missing data", () => {
  assert.equal(rowMarkerOf(null, true, false, true), "idle", "offline room is never running")
  assert.equal(rowMarkerOf({ kind: "device-offline" }, false, false, true), "idle", "device-offline does not attach to rows")
  assert.equal(rowMarkerOf(undefined, false, true, true), "idle")
})

test("rowMarkerA11y: distinct shapes, role, and English labels; idle is hidden", () => {
  assert.deepEqual(rowMarkerA11y("idle"), { hidden: true })
  const expect = {
    waiting: "Waiting for your response",
    error: "Unread errors",
    unread: "Unread completions",
    running: "Running",
    unloaded: "Not loaded",
  }
  const shapes = new Set()
  for (const [kind, label] of Object.entries(expect)) {
    const a = rowMarkerA11y(kind)
    assert.equal(a.role, "img")
    assert.equal(a.label, label)
    shapes.add(a.shape)
  }
  assert.equal(shapes.size, 5, "all five shapes are distinct (not color-only)")
})

test("sessionRowName: title, marker label, full relative time; omits idle and missing timestamps", () => {
  assert.equal(sessionRowName("Refund script failed", "error", NOW - 38 * MIN, NOW), "Refund script failed, Unread errors, 38 minutes ago")
  assert.equal(sessionRowName("a", "idle", NOW - 2 * H, NOW), "a, 2 hours ago")
  assert.equal(sessionRowName("a", "running", null, NOW), "a, Running")
  assert.equal(sessionRowName("a", "idle", 0, NOW), "a")
})

/* ---------------- sidebarGroups ---------------- */

const DEVICES = [
  { id: "d-mbp", name: "MacBook Pro", online: true, platform: "darwin", projects: ["/u/pi-remote", "/u/notes-app", "/u/dotfiles"] },
  { id: "d-win", name: "ThinkPad", online: false, platform: "win32", projects: ["C:\\code\\game-tools"] },
]
function sess(id, deviceId, cwd, updatedAt, extra = {}) {
  return { id, deviceId, cwd, title: `t-${id}`, online: true, busy: false, updatedAt, openable: true, ...extra }
}
const SESSIONS = [
  ...Array.from({ length: 12 }, (_, k) => sess(`p${k}`, "d-mbp", "/u/pi-remote", NOW - (k + 1) * MIN)),
  sess("n1", "d-mbp", "/u/notes-app", NOW - 5 * H),
  sess("g1", "d-win", "C:\\code\\game-tools", NOW - 27 * H, { online: false, openable: false }),
  sess("orphan", "d-gone", "/x", NOW),
]
const ATTENTION = [
  { key: "dialog:1", kind: "waiting", roomId: "p3", deviceId: "d-mbp", dialogId: "1", title: "t-p3", detail: "", at: NOW - MIN },
  { key: "turn:n1:1", kind: "error", roomId: "n1", deviceId: "d-mbp", dialogId: null, title: "t-n1", detail: "", at: NOW - 2 * MIN },
  { key: "device:d-win", kind: "device-offline", roomId: "", deviceId: "d-win", dialogId: null, title: "ThinkPad", detail: "", at: 0 },
]

test("sidebarGroups device: 5 rows + More N, folder rows, offline dimmed", () => {
  const { groups, attentionRows, truncated } = sidebarGroups(SESSIONS, DEVICES, ATTENTION, {})
  assert.equal(truncated, false)
  assert.deepEqual(groups.map((g) => g.label), ["MacBook Pro/pi-remote", "MacBook Pro/notes-app", "MacBook Pro/dotfiles", "ThinkPad/game-tools"])
  const [pi, notes, dot, game] = groups
  assert.equal(pi.rows.length, 5)
  assert.equal(pi.more, 7)
  assert.equal(pi.expanded, undefined)
  assert.equal(pi.rows[0].id, "p0", "newest first")
  assert.equal(pi.rows.find((r) => r.id === "p3").marker, "waiting")
  assert.equal(notes.rows[0].marker, "error")
  assert.equal(dot.folderOnly, true)
  assert.equal(game.offline, true)
  assert.equal(game.rows[0].dimmed, true)
  assert.equal(game.rows[0].marker, "unloaded", "offline only dims; marker stays accurate")
  assert.ok(!groups.some((g) => g.rows.some((r) => r.id === "orphan")), "orphan session without a known device is omitted")
  assert.equal(attentionRows.length, 3)
  assert.deepEqual(attentionRows[2], { id: "device:d-win", title: "ThinkPad", marker: "idle", trailingText: "Not connected", platform: "win32", deviceId: "d-win" })
})

test("P9 A: waiting trailing text (default vs answerable=false) and error trailing status", () => {
  const rows = (attention) => sidebarGroups(SESSIONS, DEVICES, attention, {})
  // p3 waiting item lacks answerable (legacy relay / live dialog): defaults to "Waiting for your response"
  const plain = rows(ATTENTION)
  const p3 = plain.groups[0].rows.find((r) => r.id === "p3")
  assert.equal(p3.marker, "waiting")
  assert.equal(p3.trailingText, "Waiting for your response")
  assert.equal(p3.trailingTone, "attention", "trailing text uses attention tone")
  const attentionRow = plain.attentionRows.find((r) => r.id === "p3")
  assert.equal(attentionRow.trailingText, "Waiting for your response")
  assert.equal(attentionRow.trailingTone, "attention")
  // Web client cannot answer directly (computer only)
  const notAnswerable = ATTENTION.map((a) => (a.key === "dialog:1" ? { ...a, answerable: false } : a))
  const answerableRow = rows(notAnswerable).groups[0].rows.find((r) => r.id === "p3")
  assert.equal(answerableRow.trailingText, "Waiting for your reply on the computer")
  // Design D §2.4 tier 2: error rows also yield trailing time slot to status word
  const n1 = rows(notAnswerable).groups.flatMap((g) => g.rows).find((r) => r.id === "n1")
  assert.equal(n1.marker, "error")
  assert.equal(n1.trailingText, "Something went wrong")
  const n1Attention = rows(notAnswerable).attentionRows.find((r) => r.id === "n1")
  assert.equal(n1Attention.trailingText, "Something went wrong", "attention group error row matches")
})

test("sidebarGroups device: expanded groups show all rows", () => {
  const key = sidebarGroupKey("d-mbp", "/u/pi-remote")
  const pi = sidebarGroups(SESSIONS, DEVICES, [], { expanded: [key] }).groups[0]
  assert.equal(pi.rows.length, 12)
  assert.equal(pi.more, undefined)
  assert.equal(pi.expanded, true)
  const notes = sidebarGroups(SESSIONS, DEVICES, [], { expanded: [sidebarGroupKey("d-mbp", "/u/notes-app")] }).groups[1]
  assert.equal(notes.expanded, undefined, "groups with <=5 rows do not mark expanded")
})

test("sidebarGroups filter: single device shows directory name only in header", () => {
  const { groups } = sidebarGroups(SESSIONS, DEVICES, [], { filter: "d-win" })
  assert.deepEqual(groups.map((g) => g.label), ["game-tools"])
})

test("sidebarGroups flat: single reverse-chronological list with subtitles, no folder rows, offline dimmed", () => {
  const { groups } = sidebarGroups(SESSIONS, DEVICES, ATTENTION, { grouping: "flat" })
  assert.equal(groups.length, 1)
  const [flat] = groups
  assert.equal(flat.key, PI_FLAT_GROUP_KEY)
  assert.equal(flat.flat, true)
  assert.equal(flat.rows.length, 14)
  assert.equal(flat.more, undefined)
  assert.deepEqual(flat.rows.slice(0, 2).map((r) => r.id), ["p0", "p1"])
  assert.equal(flat.rows[0].subtitle, "MacBook Pro/pi-remote")
  const g = flat.rows.find((r) => r.id === "g1")
  assert.equal(g.subtitle, "ThinkPad/game-tools · Disconnected")
  assert.equal(g.dimmed, true)
  const filtered = sidebarGroups(SESSIONS, DEVICES, [], { grouping: "flat", filter: "d-mbp" }).groups[0]
  assert.equal(filtered.rows[0].subtitle, "pi-remote", "filtered to one device shows dir name only")
})

test("sidebarGroups flat: truncates at 200 rows", () => {
  const many = Array.from({ length: 230 }, (_, k) => sess(`m${k}`, "d-mbp", "/u/pi-remote", NOW - k * MIN))
  const model = sidebarGroups(many, DEVICES, [], { grouping: "flat" })
  assert.equal(model.groups[0].rows.length, 200)
  assert.equal(model.truncated, true)
  assert.equal(sidebarGroups(many.slice(0, 200), DEVICES, [], { grouping: "flat" }).truncated, false)
})

test("sidebarGroups missing data: empty inputs and rows without timestamps omit at", () => {
  assert.deepEqual(sidebarGroups([], [], [], { grouping: "flat" }), { attentionRows: [], groups: [], truncated: false })
  assert.deepEqual(sidebarGroups([], [], []), { attentionRows: [], groups: [], truncated: false })
  const row = sidebarGroups([sess("z", "d-mbp", "/u/pi-remote", 0)], DEVICES, []).groups[0].rows[0]
  assert.equal("at" in row, false)
})

test("groupHeaderOf: Device/Dir across multiple devices; Dir only for single or filtered device", () => {
  const mbp = { name: "MacBook Pro" }
  assert.equal(groupHeaderOf(2, null, mbp, "/u/pi-remote"), "MacBook Pro/pi-remote")
  assert.equal(groupHeaderOf(1, null, mbp, "/u/pi-remote"), "pi-remote")
  assert.equal(groupHeaderOf(3, "d-mbp", mbp, "C:\\code\\game-tools"), "game-tools")
  assert.equal(groupHeaderOf(2, null, mbp, ""), "MacBook Pro")
  assert.equal(groupHeaderOf(1, null, mbp, ""), null)
})

/* ---------------- tray / queueSections ---------------- */

const OUTBOX = [{ cid: "c1", text: "hi", status: "queued" }]
const base = { linkOk: true, deviceOnline: true }
const queuePill = (items) => items.find((x) => x.kind === "queue")

test("trayItemsOf: omits queue pill when all counts are 0; empty input returns []", () => {
  assert.deepEqual(trayItemsOf({ ...base, remoteQueue: [], localQueue: { steering: [], followUp: [] }, outbox: [] }), [])
  assert.deepEqual(trayItemsOf({ linkOk: false, deviceOnline: false }), [])
})

test("trayItemsOf: outbox-only pill across the three link states", () => {
  assert.equal(queuePill(trayItemsOf({ ...base, outbox: OUTBOX })).label, "Queued 1")
  assert.equal(queuePill(trayItemsOf({ linkOk: false, deviceOnline: true, outbox: OUTBOX })).label, "Queued 1 · Reconnecting")
  assert.equal(queuePill(trayItemsOf({ linkOk: true, deviceOnline: false, outbox: OUTBOX })).label, "Queued 1 · Reconnecting")
})

test("queue counts show a pending host cid only once and separate uncertain sends from waiting", () => {
  const remote = [{ id: "host", status: "pending", cid: "same", text: "edited" }]
  const outbox = [
    { text: "same text", cid: "same", status: "awaiting" },
    { text: "same text", cid: "other", status: "queued" },
    { text: "same text", cid: "failed", status: "failed", unknown: true },
  ]
  const input = { ...base, remoteQueue: remote, outbox }
  assert.equal(queueCountOf(input), 3)
  assert.equal(queuePill(trayItemsOf(input)).label, "Queued 2 · Review 1")
  const sections = queueSectionsOf(remote, null, outbox, true, true)
  assert.deepEqual(sections[0].items.map(entry => entry.cid), ["other", "failed"])
  assert.equal(sections[1].items[0].text, "edited")
  assert.equal(outbox.length, 3)
  assert.equal(queuePill(trayItemsOf({ ...base, outbox: [outbox[2]] })).label, "Review 1")
})

test("trayItemsOf: combined count excludes injected remote items; no suffix without outbox", () => {
  const input = {
    ...base,
    linkOk: false,
    remoteQueue: [{ status: "pending" }, { status: "injected" }, { status: "failed" }],
    localQueue: { steering: [{}], followUp: [{}, {}] },
    outbox: OUTBOX,
  }
  assert.equal(queueCountOf(input), 5)
  assert.equal(queuePill(trayItemsOf(input)).label, "Queued 5 · Reconnecting")
  assert.equal(queuePill(trayItemsOf({ ...input, outbox: [] })).label, "Queued 4")
  assert.equal(queuePill(trayItemsOf({ ...base, remoteQueue: [{ status: "injected" }] })), undefined)
})

test("trayItemsOf: shows active pills only (tasks / subagents / queue / terminal); hides completed and static changes", () => {
  const items = trayItemsOf({
    ...base,
    taskList: [{ status: "completed" }, { status: "completed" }, { status: "in_progress" }, { status: "pending" }],
    subagents: 2,
    outbox: OUTBOX,
    terminals: [{ state: "running" }, { state: "succeeded" }],
    changes: { added: 12, removed: 4, files: [{}] },
  })
  assert.deepEqual(items.map((x) => x.kind), ["tasks", "subagents", "queue", "terminal"])
  assert.equal(items[0].kind, "tasks")
  assert.equal(items[0].label, "Tasks 2/4")
  assert.equal(items[0].running, true)
  assert.equal(items[1].kind, "subagents")
  assert.equal(items[1].label, "Subagents 2")
  assert.equal(items[1].running, true)
  assert.equal(items[3].kind, "terminal")
  assert.equal(items[3].label, "Terminal 1")
  assert.equal(items[3].running, true)
  assert.deepEqual(trayItemsOf({ ...base, terminals: [{ state: "failed" }] }), [])
  assert.deepEqual(trayItemsOf({ ...base, terminals: [{ state: "succeeded" }] }), [])
  assert.deepEqual(trayItemsOf({ ...base, taskList: [{ status: "completed" }] }), [])
  assert.deepEqual(trayItemsOf({ ...base, changes: { added: 12, removed: 4, files: [{}] } }), [])
})

test("queueSectionsOf: three-section order and omits empty sections", () => {
  const remote = [{ id: "r1", status: "pending", text: "a" }, { id: "r2", status: "injected", text: "b" }]
  const local = { steering: [{ role: "user", content: [{ type: "text", text: "quick note" }] }], followUp: ["later"] }
  const s = queueSectionsOf(remote, local, OUTBOX, false, true)
  assert.deepEqual(s.map((x) => x.title), ["Pending on this page · waiting to reconnect", "Sent from web", "Queued in terminal · Read-only"])
  assert.deepEqual(s[1].items.map((x) => x.id), ["r1"])
  assert.deepEqual(s[2].items, [{ segment: "steer", text: "quick note" }, { segment: "follow_up", text: "later" }])
  assert.deepEqual(queueSectionsOf([], null, [], true, true), [])
  assert.deepEqual(queueSectionsOf(null, local, null, true, true).map((x) => x.kind), ["local"])
  assert.deepEqual(queueSectionsOf(remote.slice(1), null, null, true, true), [], "omits section when only injected items exist")
})

test("queueSectionsOf: when link is back and only failed outbox rows remain, title omits waiting suffix (R2-M-10)", () => {
  const failed = [{ cid: "c9", text: "x", status: "failed" }]
  assert.equal(queueSectionsOf([], null, failed, true, true)[0].title, "Pending on this page")
  assert.equal(queueSectionsOf([], null, failed, true, false)[0].title, "Pending on this page · waiting to reconnect")
})

/* ---------------- composerButton / composerBlock ---------------- */

const STATES = ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"]

test("composerButtonOf: S0-S7 map to black circle button states (design §1.6)", () => {
  const v = (s, c = false) => composerButtonOf(s, c)
  assert.deepEqual(v("S0"), { variant: "send-muted", disabled: true, ghostStop: false })
  assert.deepEqual(v("S1", true), { variant: "send", disabled: false, ghostStop: false })
  assert.deepEqual(v("S2", true), { variant: "send", disabled: true, ghostStop: false })
  assert.deepEqual(v("S3"), { variant: "stop", disabled: false, ghostStop: false })
  assert.deepEqual(v("S4", true), { variant: "send", disabled: false, ghostStop: true })
  assert.deepEqual(v("S5", true), { variant: "send", disabled: false, ghostStop: false }, "S5 stays sendable into outbox")
  assert.deepEqual(v("S5", false), { variant: "send-muted", disabled: true, ghostStop: false })
  assert.equal(v("S6", true).variant, "send")
  assert.equal(v("S6", false).variant, "send-muted")
  assert.deepEqual(v("S7", true), { variant: "send-muted", disabled: true, ghostStop: false })
})

test("composerButtonLabel: Send / Stop / Send (unavailable)", () => {
  assert.equal(composerButtonLabel(composerButtonOf("S1", true)), "Send")
  assert.equal(composerButtonLabel(composerButtonOf("S3", false)), "Stop")
  assert.equal(composerButtonLabel(composerButtonOf("S0", false)), "Send (unavailable)")
})

test("composerBlockOf: during approval S3 stays stop, S1/S2/S4/S5 become send-muted, S4 keeps ghostStop, readOnly", () => {
  assert.equal(composerBlockOf("S3", "approval").button.variant, "stop")
  for (const s of ["S1", "S2", "S4", "S5"]) {
    const b = composerBlockOf(s, "approval", true)
    assert.equal(b.button.variant, "send-muted", s)
    assert.equal(b.button.disabled, true, s)
    assert.equal(b.readOnly, true, s)
    assert.equal(b.menusEnabled, false, s)
    assert.equal(b.hideModelOnPhone, true, s)
  }
  assert.equal(composerBlockOf("S4", "approval", true).button.ghostStop, true)
})

test("composerBlockOf: null/undefined blockedBy matches composerButtonOf; S7 is readOnly", () => {
  for (const s of STATES) {
    for (const c of [true, false]) {
      assert.deepEqual(composerBlockOf(s, null, c).button, composerButtonOf(s, c), `${s}/${c}`)
      assert.deepEqual(composerBlockOf(s, undefined, c).button, composerButtonOf(s, c))
    }
  }
  assert.equal(composerBlockOf("S1", null, true).readOnly, false)
  assert.equal(composerBlockOf("S7", null).readOnly, true)
  assert.equal(composerBlockOf("S7", null).hideModelOnPhone, true)
  assert.deepEqual(composerBlockOf("S5", null).button, composerButtonOf("S5", false), "two-arg form defaults hasContent=false")
})

/* ---------------- composerReason ---------------- */

const OK = { kind: "ok" }
const TP_OFF = { name: "ThinkPad", online: false }
const MBP = { name: "MacBook Pro", online: true }
const st = (state, extra = {}) => ({ state, ...extra })

test("composerReasonOf: default", () => {
  assert.deepEqual(composerReasonOf(OK, MBP, st("S0"), null, true), { placeholder: "Continue asking…", note: null, tone: "default", showDevice: true, live: true })
})

test("composerReasonOf: S5 disconnected -> queue placeholder, warn, showDevice true, live false", () => {
  for (const kind of ["waiting", "reconnecting"]) {
    assert.deepEqual(composerReasonOf({ kind }, MBP, st("S5"), null, true), {
      placeholder: "Queue when ready",
      note: "Server disconnected · messages will be queued",
      tone: "warn",
      showDevice: true,
      live: false,
    })
  }
})

test("composerReasonOf: S5 device offline -> note includes device name, showDevice false (R2-D-01), live true", () => {
  assert.deepEqual(composerReasonOf(OK, TP_OFF, st("S5"), null, true), {
    placeholder: "Queue when ready",
    note: "ThinkPad disconnected · will send when online",
    tone: "warn",
    showDevice: false,
    live: true,
  })
})

test("composerReasonOf: not loaded -> load when sending, default, showDevice false (R2-D-01)", () => {
  assert.deepEqual(composerReasonOf(OK, { name: "Mac Studio", online: true }, st("S0"), null, false), {
    placeholder: "Load when sending",
    note: "Mac Studio · Not loaded; will load when you send the first message",
    tone: "default",
    showDevice: false,
    live: true,
  })
})

test("composerReasonOf: approval block, S7 revoked / readonly, and S2 slowAck", () => {
  assert.deepEqual(composerReasonOf(OK, MBP, st("S3"), "approval", true), {
    placeholder: "Input disabled",
    note: "Answer the question above first",
    tone: "warn",
    showDevice: true,
    live: true,
  })
  assert.equal(composerReasonOf(OK, MBP, st("S7", { s7: "revoked" }), null, true).note, "This device has been revoked · Re-pair it in Settings")
  const ro = composerReasonOf(OK, MBP, st("S7", { s7: "readonly" }), null, true)
  assert.equal(ro.note, "This session is read-only · You can only view history")
  assert.equal(ro.placeholder, "Input disabled")
  assert.equal(ro.tone, "warn")
  const slow = composerReasonOf(OK, MBP, st("S2", { slowAck: true }), null, true)
  assert.deepEqual([slow.placeholder, slow.note, slow.tone], ["Continue asking…", "Sending…", "default"])
  assert.equal(composerReasonOf(OK, MBP, st("S2"), null, true).note, null, "no Sending… note within 200ms")
})

test("composerReasonOf: precedence and missing data", () => {
  assert.equal(composerReasonOf({ kind: "waiting" }, TP_OFF, st("S7", { s7: "readonly" }), "approval", false).note, "This session is read-only · You can only view history")
  assert.equal(composerReasonOf({ kind: "waiting" }, TP_OFF, st("S5"), "approval", true).note, "Answer the question above first")
  assert.equal(composerReasonOf({ kind: "waiting" }, TP_OFF, st("S5"), null, false).note, "Server disconnected · messages will be queued")
  assert.equal(composerReasonOf(OK, TP_OFF, st("S5"), null, false).note, "ThinkPad disconnected · will send when online")
  const noName = composerReasonOf(OK, { name: "", online: false }, st("S5"), null, true)
  assert.equal(noName.note, "Device is disconnected · Send when it’s online")
  assert.equal(noName.showDevice, true)
  assert.equal(composerReasonOf(null, null, st("S0"), undefined, null).note, null, "does not invent reason when state is unknown")
  assert.equal(composerReasonOf(OK, null, st("S0"), null, false).note, "Not loaded; will load when you send the first message")
})

/* ---------------- dialogCard ---------------- */

const DIALOG = { dialogId: "d1", startedAt: NOW, timeout: 60_000, answerable: true }

test("dialogCardState: open state and remaining seconds", () => {
  assert.deepEqual(dialogCardState(DIALOG, null, NOW + 10_500), { state: "open", remainingSec: 50, observe: false, blocksComposer: true, hideAt: null })
  assert.equal(dialogCardState({ ...DIALOG, timeout: undefined }, null, NOW).remainingSec, null, "no fabricated countdown without host timeout")
})

test("dialogCardState: all six states", () => {
  const r = (status, at = NOW + 1000) => ({ dialogId: "d1", status, at })
  assert.equal(dialogCardState(DIALOG, null, NOW).state, "open")
  const sending = dialogCardState(DIALOG, r("sending"), NOW + 2000)
  assert.deepEqual([sending.state, sending.blocksComposer], ["sending", true])
  const failed = dialogCardState(DIALOG, r("failed"), NOW + 2000)
  assert.deepEqual([failed.state, failed.blocksComposer, failed.remainingSec], ["failed", true, 58])
  for (const status of ["answered-elsewhere", "denied"]) {
    const v = dialogCardState(DIALOG, r(status), NOW + 2000)
    assert.deepEqual([v.state, v.blocksComposer, v.remainingSec, v.hideAt], [status, false, null, NOW + 1000 + PI_DIALOG_RECEIPT_MS])
  }
  const expired = dialogCardState(DIALOG, null, NOW + 60_000)
  assert.deepEqual(expired, { state: "expired", remainingSec: null, observe: false, blocksComposer: false, hideAt: NOW + 60_000 + 8000 })
  assert.equal(dialogCardState(DIALOG, r("failed"), NOW + 61_000).state, "expired", "timeout after failure becomes expired")
  assert.equal(dialogCardState(DIALOG, r("expired", NOW + 30_000), NOW + 31_000).state, "expired")
})

test("dialogCardState: answerable !== true observes without blocking composer; missing data and mismatched receipts", () => {
  for (const answerable of [undefined, false]) {
    const v = dialogCardState({ ...DIALOG, answerable }, null, NOW)
    assert.equal(v.observe, true)
    assert.equal(v.blocksComposer, false)
  }
  assert.equal(dialogCardState(null, null, NOW), null)
  assert.equal(dialogCardState(DIALOG, { dialogId: "other", status: "denied", at: NOW }, NOW).state, "open")
})

/* ---------------- phoneDock / sheetLayout ---------------- */

test("phoneDockLayout: 50% collapsed / 60% keyboard open, approval card capped at 40% with keyboard", () => {
  assert.deepEqual(phoneDockLayout(844, false, 0), { dockMax: 422, approvalMax: 422, approvalHeight: 0 })
  assert.deepEqual(phoneDockLayout(508, true, 260), { dockMax: 305, approvalMax: 203, approvalHeight: 203 })
  assert.deepEqual(phoneDockLayout(508, true, 120), { dockMax: 305, approvalMax: 203, approvalHeight: 120 })
  assert.deepEqual(phoneDockLayout(844, false, 500), { dockMax: 422, approvalMax: 422, approvalHeight: 422 })
  assert.equal(phoneDockLayout(844, false, null).approvalHeight, 0)
  assert.equal(phoneDockLayout(0, true, 100), null)
  assert.equal(phoneDockLayout(Number.NaN, true, 100), null)
})

const SHEET = { vvHeight: 508, vvOffsetTop: 0, headerHeight: 56, footerHeight: 64, safeTop: 47 }

test("sheetLayout: shorter than cap, clamped when tall, and shifted by offsetTop", () => {
  assert.deepEqual(sheetLayout({ ...SHEET, contentHeight: 100 }), { top: 288, height: 220, bodyHeight: 100, compact: false })
  assert.deepEqual(sheetLayout({ ...SHEET, contentHeight: 900 }), { top: 71, height: 437, bodyHeight: 317, compact: false })
  assert.deepEqual(sheetLayout({ ...SHEET, vvOffsetTop: 120, contentHeight: 100 }), { top: 408, height: 220, bodyHeight: 100, compact: false })
})

test("sheetLayout: full size pins to 437; height < 160 enables compact", () => {
  assert.deepEqual(sheetLayout({ ...SHEET, contentHeight: 40, size: "full" }), { top: 71, height: 437, bodyHeight: 437 - 56 - 64, compact: false })
  const tiny = sheetLayout({ ...SHEET, vvHeight: 220, contentHeight: 300 })
  assert.deepEqual(tiny, { top: 71, height: 149, bodyHeight: 85, compact: true })
  assert.equal(sheetLayout({ ...SHEET, vvHeight: 0, contentHeight: 10 }), null)
})

/* ---------------- toolWeight / mergeExploreRuns ---------------- */

const tool = (name, extra = {}) => ({ kind: "tool", id: name + Math.random(), name, argsText: "", outputText: "", state: "output-available", ...extra })

test("toolWeightOf: line / terminal / diff / tray / subagent", () => {
  assert.equal(toolWeightOf("read", "balanced"), "line")
  assert.equal(toolWeightOf("grep", "compact"), "line")
  assert.equal(toolWeightOf("fetch", "detailed"), "line")
  assert.equal(toolWeightOf("bash", "balanced"), "terminal")
  assert.equal(toolWeightOf("PowerShell", "balanced"), "terminal")
  assert.equal(toolWeightOf("edit", "balanced"), "diff")
  assert.equal(toolWeightOf("write", "balanced"), "diff")
  assert.equal(toolWeightOf("todo_write", "balanced"), "tray")
  assert.equal(toolWeightOf("subagent", "balanced"), "subagent")
  assert.equal(toolWeightOf("", "balanced"), "line")
})

test("mergeExploreRuns: merges consecutive explore calls; non-explore breaks run; singletons stay separate", () => {
  const blocks = [
    tool("grep"),
    tool("find", { outputText: "a.ts\nb.ts\n" }),
    tool("ls", { outputText: "c.ts" }),
    { kind: "text", text: "x" },
    tool("grep"),
    tool("bash"),
    tool("read"),
    tool("grep"),
  ]
  const runs = mergeExploreRuns(blocks)
  assert.deepEqual(runs.map((r) => r.kind), ["explore", "single", "single", "single", "single", "single"])
  assert.deepEqual(runs[0].summary, { files: 3, searches: 1, text: "Viewed 3 files, Searched 1 times" })
  assert.deepEqual(mergeExploreRuns([]), [])
})

test("mergeExploreRuns: compact density also merges read; missing results fall back to call count", () => {
  const runs = mergeExploreRuns([tool("read"), tool("read"), tool("grep")], "compact")
  assert.equal(runs.length, 1)
  assert.equal(runs[0].summary.text, "Viewed 2 files, Searched 1 times")
  assert.equal(mergeExploreRuns([tool("read"), tool("read")], "balanced").length, 2)
  assert.equal(exploreSummaryOf([tool("find", { outputText: "" }), tool("ls", { outputText: "" })]).text, "Viewed 2 times")
})

/* ---------------- turnReceipts ---------------- */

const user = (ts) => ({ kind: "user", key: "u", text: "q", images: [], timestamp: ts })
const asst = (extra = {}) => ({ kind: "assistant", key: "a", blocks: [{ kind: "text", text: "a" }], ...extra })

test("turnReceipts: duration and thinking text", () => {
  const thinking = asst({ blocks: [{ kind: "thinking", text: "…" }], timestamp: NOW + 1000, endedAt: NOW + 134_000 })
  assert.deepEqual(turnReceipts({ items: [user(NOW), thinking], thinkingObservedMs: 6200 }), { workedMs: 134_000, thinking: { text: "Thought for 6 seconds", ms: 6200 } })
  assert.deepEqual(turnReceipts({ items: [user(NOW), thinking] }), { workedMs: 134_000, thinking: { text: "Thought", ms: null } })
  assert.deepEqual(turnReceipts({ items: [user(NOW), asst({ timestamp: NOW + 5000 })] }), { workedMs: 5000, thinking: null })
  assert.equal(turnReceipts({ items: [user(NOW), thinking], thinkingObservedMs: 200 }).thinking.text, "Thought for 1 seconds")
})

test("turnReceipts: missing timestamps return null", () => {
  assert.equal(turnReceipts({ items: [user(undefined), asst({ timestamp: NOW })] }), null)
  assert.equal(turnReceipts({ items: [user(NOW), asst()] }), null)
  assert.equal(turnReceipts({ items: [user(NOW)] }), null, "user message alone has no duration")
  assert.equal(turnReceipts({ items: [] }), null)
  assert.equal(turnReceipts(null), null)
  const r = turnReceipts({ items: [user(undefined), asst({ blocks: [{ kind: "thinking", text: "" }], timestamp: NOW })] })
  assert.deepEqual(r, { workedMs: null, thinking: { text: "Thought", ms: null } })
})

/* ---------------- diffRows / changes ---------------- */

const PATCH = ["--- a/x.ts", "+++ b/x.ts", "@@ -10,3 +10,4 @@", " keep", "-old", "+new", "+more", " tail", "\\ No newline at end of file", ""].join("\n")

test("diffRowsFromEdit: details.patch takes precedence with line numbers and counts", () => {
  const r = diffRowsFromEdit({ path: "x.ts", oldText: "zzz", newText: "yyy" }, { patch: PATCH })
  assert.equal(r.source, "patch")
  assert.deepEqual(r.rows, [
    { kind: "context", n: 10, text: "keep" },
    { kind: "del", n: 11, text: "old" },
    { kind: "add", n: 11, text: "new" },
    { kind: "add", n: 12, text: "more" },
    { kind: "context", n: 13, text: "tail" },
  ])
  assert.deepEqual([r.added, r.removed], [2, 1])
})

test("diffRowsFromEdit: args oldText/newText, edits[], and write content", () => {
  const e = diffRowsFromEdit({ path: "x", oldText: "a\nb\nc", newText: "a\nB\nc" }, null)
  assert.deepEqual(e.rows, [
    { kind: "context", n: null, text: "a" },
    { kind: "del", n: null, text: "b" },
    { kind: "add", n: null, text: "B" },
    { kind: "context", n: null, text: "c" },
  ])
  assert.equal(e.source, "args")
  const multi = diffRowsFromEdit({ path: "x", edits: [{ oldText: "1", newText: "2" }, { oldText: "3", newText: "" }, null] }, {})
  assert.deepEqual([multi.added, multi.removed], [1, 2])
  const w = diffRowsFromEdit({ path: "n.ts", content: "l1\nl2\n" }, undefined)
  assert.deepEqual(w.rows, [{ kind: "add", n: 1, text: "l1" }, { kind: "add", n: 2, text: "l2" }])
})

test("diffRowsFromEdit: missing data returns null; bad patch falls back to args", () => {
  assert.equal(diffRowsFromEdit(null, null), null)
  assert.equal(diffRowsFromEdit({ path: "x" }, { patch: 42 }), null)
  assert.equal(rowsFromPatch("not a patch"), null)
  assert.equal(diffRowsFromEdit({ path: "x", oldText: "a", newText: "b" }, { patch: "garbage" }).source, "args")
})

test("changesOfSession: aggregates per file for successful edit/write only and skips unparseable tools", () => {
  const items = [
    user(NOW),
    asst({
      blocks: [
        tool("edit", { input: { path: "/r/a.ts", oldText: "x", newText: "y" } }),
        tool("write", { input: { path: "/r/b.ts", content: "1\n2\n3" } }),
        tool("edit", { input: { path: "/r/a.ts", oldText: "p", newText: "q\nr" } }),
        tool("edit", { input: { path: "/r/c.ts" } }),
        tool("edit", { state: "output-error", input: { path: "/r/d.ts", oldText: "1", newText: "2" } }),
        tool("bash", { input: { command: "rm x" } }),
        tool("edit", { input: { oldText: "1", newText: "2" } }),
      ],
    }),
  ]
  const c = changesOfSession(items)
  assert.deepEqual(c.files.map((f) => [f.path, f.added, f.removed, f.edits]), [["/r/a.ts", 3, 2, 2], ["/r/b.ts", 3, 0, 1]])
  assert.deepEqual([c.added, c.removed], [6, 2])
})

test("changesOfSession: no changes or missing data returns null; uses details.patch when present", () => {
  assert.equal(changesOfSession([]), null)
  assert.equal(changesOfSession(null), null)
  assert.equal(changesOfSession([asst()]), null)
  const c = changesOfSession([asst({ blocks: [tool("edit", { input: { path: "x.ts" }, patch: PATCH })] })])
  assert.deepEqual([c.added, c.removed, c.files[0].rows[0].n], [2, 1, 10])
})

/* ---------------- prefs ---------------- */

test("migratePiPrefs: empty storage returns defaults (steer delivery, device grouping)", () => {
  assert.deepEqual(migratePiPrefs(null), DEFAULT_PI_PREFS)
  assert.equal(DEFAULT_PI_PREFS.delivery, "steer")
  assert.equal(DEFAULT_PI_PREFS.grouping, "device")
  assert.equal(DEFAULT_PI_PREFS.completionSound, false)
})

test("migratePiPrefs: validates each field (including grouping), falls back on bad values, drops unknown keys", () => {
  const p = migratePiPrefs(JSON.stringify({ v: 1, theme: "dark", density: "compact", grouping: "flat", deviceFilter: "d-mbp", delivery: "follow_up", completionSound: true, junk: 1 }))
  assert.deepEqual(p, { v: 1, theme: "dark", density: "compact", grouping: "flat", delivery: "follow_up", completionSound: true, dialogRemoteAnswer: true, askUserEnabled: true, approvalGateEnabled: false, approvalGateTier: "high-risk", sidebarWidth: 272, sidebarCollapsed: false, mobileNav: "list", sidebarPersistentSearch: false })
  // The removed deviceFilter pref stays in old stored data: it is dropped like any other unknown key, without an error.
  assert.equal("deviceFilter" in p, false)
  const bad = migratePiPrefs({ theme: "claude", grouping: "tree", deviceFilter: "", completionSound: "yes", askUserEnabled: "yes", approvalGateTier: "bogus" })
  assert.deepEqual([bad.theme, bad.grouping, bad.completionSound], ["system", "device", false])
  // askUserEnabled falls back to the new default ON (fix wave 2026-10-30);
  // the approval gate still defaults OFF.
  assert.deepEqual([bad.askUserEnabled, bad.approvalGateEnabled, bad.approvalGateTier], [true, false, "high-risk"], "G1/G2 fields validate identically and fall back to defaults")
  assert.deepEqual(migratePiPrefs("{broken"), DEFAULT_PI_PREFS)
})

test("migratePiPrefs: silently drops legacy skin/platform tab keys while preserving other prefs", () => {
  for (const ui of ["claude", "codex", "cursor"]) {
    const old = { v: 1, ui, uiPlatformTab: "android", deviceByPlatform: { android: "d-pixel" }, theme: "light", grouping: "flat", completionSound: true, mobileNav: "drawer" }
    const p = migratePiPrefs(JSON.stringify(old))
    assert.deepEqual(p, { ...DEFAULT_PI_PREFS, theme: "light", grouping: "flat", completionSound: true, mobileNav: "drawer" }, `ui=${ui}`)
    for (const gone of ["ui", "uiPlatformTab", "deviceByPlatform"]) assert.equal(gone in p, false, `${gone} must no longer appear in prefs`)
  }
})

test("migratePiPrefs: migrates only two switches from legacy pi_remote_style when new key is absent", () => {
  const legacy = JSON.stringify({ uiRevision: 4, theme: "claudeDark", queueSend: "steer", completionSound: true, dialogRemoteAnswer: true })
  assert.deepEqual(migratePiPrefs(null, legacy), { ...DEFAULT_PI_PREFS, completionSound: true, dialogRemoteAnswer: true })
  assert.equal(migratePiPrefs({ v: 1 }, legacy).completionSound, false)
  assert.deepEqual(migratePiPrefs(undefined, "nope"), DEFAULT_PI_PREFS)
})

test("setPiPref: changing grouping clears expanded state", () => {
  const a = setPiPref(DEFAULT_PI_PREFS, "grouping", "flat")
  assert.deepEqual([a.prefs.grouping, a.clearExpanded], ["flat", true])
  assert.equal(setPiPref(DEFAULT_PI_PREFS, "grouping", "device").clearExpanded, false)
  assert.equal(setPiPref(DEFAULT_PI_PREFS, "theme", "dark").clearExpanded, false)
})

/* ---------------- models: 2026-11-09 model picker redesign (fields, default, variant folding, facts line) ---------------- */

test("modelRowsOf: exposes contextWindow / per-model levels / reasoning / image; borrows levels from available twin", () => {
  const item = { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000, input: ["text", "image"], reasoning: true, thinkingLevels: ["off", "low", "medium", "high"] }
  const [row] = modelRowsOf({ models: [item], available: [item] })
  assert.deepEqual([row.contextWindow, row.thinkingLevels, row.reasoning, row.supportsImage], [200000, ["off", "low", "medium", "high"], true, true])
  const bare = { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000 }
  const [borrowed] = modelRowsOf({ models: [bare], available: [item] })
  assert.deepEqual(borrowed.thinkingLevels, ["off", "low", "medium", "high"], "borrows levels from configured twin when catalog entry omits them")
  assert.equal(borrowed.reasoning, undefined, "does not invent omitted fields")
  const [plain] = modelRowsOf({ available: [{ provider: "a", id: "m", name: "M" }] })
  assert.deepEqual([plain.contextWindow, plain.thinkingLevels, plain.reasoning, plain.supportsImage], [undefined, undefined, undefined, undefined])
})

test("modelDefaultOf: accepts defaultModel with id or modelId; returns null when missing or malformed", () => {
  const data = { models: [{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }], defaultModel: { provider: "anthropic", id: "claude-sonnet-4-5" } }
  assert.deepEqual(modelDefaultOf(data), { provider: "anthropic", modelId: "claude-sonnet-4-5", key: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" })
  assert.equal(modelDefaultOf({ defaultModel: { provider: "openai", modelId: "gpt-5" } }).name, "gpt-5", "falls back to modelId when absent from catalog")
  assert.equal(modelDefaultOf({ models: [] }), null)
  assert.equal(modelDefaultOf({ defaultModel: { provider: "anthropic" } }), null)
  assert.equal(modelDefaultOf(null), null)
})

test("modelMenuEntriesOf: folds same provider + name across distinct context windows (current representative, sorted ascending)", () => {
  const rows = [
    { key: "openai/gpt-x-272k", provider: "openai", modelId: "gpt-x-272k", name: "GPT-X", contextWindow: 272000 },
    { key: "openai/gpt-x-922k", provider: "openai", modelId: "gpt-x-922k", name: "GPT-X", contextWindow: 922000, current: true },
    { key: "openai/gpt-y", provider: "openai", modelId: "gpt-y", name: "GPT-Y", contextWindow: 128000 },
  ]
  const entries = modelMenuEntriesOf(rows)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].hasContextVariants, true)
  assert.equal(entries[0].representative.key, "openai/gpt-x-922k", "representative is the active entry in the group")
  assert.deepEqual(entries[0].variants.map((v) => v.contextWindow), [272000, 922000])
  assert.deepEqual([entries[1].key, entries[1].hasContextVariants, entries[1].variants.length], ["openai/gpt-y", false, 1])
})

test("modelMenuEntriesOf: does not over-fold distinct ids with same window, different providers, or missing windows", () => {
  const rows = [
    { key: "a/m1", provider: "a", modelId: "m1", name: "M", contextWindow: 200000 },
    { key: "a/m2", provider: "a", modelId: "m2", name: "M", contextWindow: 200000 },
    { key: "b/m1", provider: "b", modelId: "m1", name: "M", contextWindow: 1000000 },
    { key: "a/m3", provider: "a", modelId: "m3", name: "M" },
  ]
  const entries = modelMenuEntriesOf(rows)
  assert.equal(entries.length, 4)
  assert.ok(entries.every((e) => !e.hasContextVariants))
  assert.deepEqual(modelMenuEntriesOf([]), [])
})

test("modelThinkingOptionsOf: maps level values to deduplicated English labels; empty array when absent", () => {
  assert.deepEqual(modelThinkingOptionsOf(["off", "medium", "high", "medium"]), [
    { value: "off", label: "Off" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
  ])
  assert.deepEqual(modelThinkingOptionsOf(undefined), [])
})

test("modelFactsLineOf: includes only present facts; falls back to spec string when none exist", () => {
  assert.equal(modelFactsLineOf({ contextWindow: 1000000, supportsImage: true, reasoning: true }), "Context 1M · Image input supported · Thinking supported")
  assert.equal(modelFactsLineOf({ contextWindow: 128000, reasoning: false }), "Context 128k")
  assert.equal(modelFactsLineOf({ spec: "200k · Images" }), "200k · Images")
  assert.equal(modelFactsLineOf({}), "")
})

/* ---------------- piDuration / piRelativeTime (components/pi/shared/format.ts) ---------------- */

const FORMAT = new URL("../ui/src/components/pi/shared/format.ts", import.meta.url)
const hasFormat = existsSync(FORMAT)

test("piDuration: drops zero secondary unit on exact units; keeps 2m 14s", { skip: hasFormat ? false : "format.ts not yet present" }, async () => {
  const { piDuration } = await import(FORMAT.href)
  assert.equal(piDuration(21 * H), "21h")
  assert.equal(piDuration(3 * MIN), "3m")
  assert.equal(piDuration(134_000), "2m 14s")
  assert.equal(piDuration(5 * H + 12 * MIN), "5h 12m")
  assert.equal(piDuration(42_000), "42s")
  assert.equal(piDuration(10), "1s")
})

test("piRelativeTime: five buckets", { skip: hasFormat ? false : "format.ts not yet present" }, async () => {
  const { piRelativeTime } = await import(FORMAT.href)
  assert.equal(piRelativeTime(NOW - 10_000, NOW), "Just now")
  assert.equal(piRelativeTime(NOW - 5 * MIN, NOW), "5m")
  assert.equal(piRelativeTime(NOW - 5 * H, NOW), "5h")
  assert.equal(piRelativeTime(NOW - 26 * H, NOW), "1d")
  const old = NOW - 10 * 24 * H
  const d = new Date(old)
  assert.equal(piRelativeTime(old, NOW), `${d.getMonth() + 1}/${d.getDate()}`)
})

test("nextComposerTextOverflow: independent width check + IME composition lock + hysteresis against flicker", () => {
  // Empty string and width within single slot -> stay single-line
  assert.equal(nextComposerTextOverflow({ prev: false, value: "", textWidth: 0, singleSlotWidth: 480, composing: false }), false)
  assert.equal(nextComposerTextOverflow({ prev: false, value: "hello", textWidth: 400, singleSlotWidth: 480, composing: false }), false)
  // Exceeds single-line slot width (with 2px margin) -> promote to two-tier layout
  assert.equal(nextComposerTextOverflow({ prev: false, value: "long line", textWidth: 479, singleSlotWidth: 480, composing: false }), true)

  // Once two-tier, keep it even if text shrinks slightly while typing or composing
  assert.equal(nextComposerTextOverflow({ prev: true, value: "long line a", textWidth: 485, singleSlotWidth: 480, composing: false }), true)
  assert.equal(nextComposerTextOverflow({ prev: true, value: "long line ce shi", textWidth: 300, singleSlotWidth: 480, composing: true }), true)
  // Committed text slightly shorter but still inside hysteresis band (480 - 48 = 432) -> stay two-tier
  assert.equal(nextComposerTextOverflow({ prev: true, value: "long line committed", textWidth: 460, singleSlotWidth: 480, composing: false }), true)
  assert.equal(nextComposerTextOverflow({ prev: true, value: "long line edge", textWidth: 432, singleSlotWidth: 480, composing: false }), true)

  // Clearly shortened past hysteresis band or cleared -> collapse back to single-line
  assert.equal(nextComposerTextOverflow({ prev: true, value: "short", textWidth: 431, singleSlotWidth: 480, composing: false }), false)
  assert.equal(nextComposerTextOverflow({ prev: true, value: "", textWidth: 500, singleSlotWidth: 480, composing: true }), false)
})
