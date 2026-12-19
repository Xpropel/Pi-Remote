// P5.2 live fixtures (ui/src/pi/dev/fixtures/live/*.ts): one raw relay state per screen; computes key UI values via real functions,
// comparing against replica screens (R/replica/src/screens/pi/{a,b,c}/<id>.tsx). Gaps are noted with their gap id (see R2/logs/side-fixtures/report.md).
// Pure Node test: fixtures and models import .ts with explicit extensions so node --test loads them directly.
import test from "node:test"
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { attentionItemsOf, attentionCountOf, attentionCountByDevice } from "../ui/src/relay/attention.ts"
import { linkView, linkBannerText, firstConnecting } from "../ui/src/relay/presence.ts"
import {
  mergeDeviceSessions,
  rosterActive,
  attachCommand,
  formatPairCode,
  pairRemainText,
  pairCommands,
  deviceAuthState,
  canRevoke,
  windowRemainText,
  adminTokenReady,
  cwdInProjects,
  pickDefaultDevice,
} from "../ui/src/relay/devices.ts"
import { groupItems, toolDisplayState } from "../ui/src/relay/transcript.ts"
import { contextReadout, contextRingOf } from "../ui/src/relay/contextUsage.ts"
import { canMutateRemoteQueueItem, remoteQueueSourceLabel } from "../ui/src/relay/remoteQueue.ts"
import { deriveComposer, ATTACHMENT_MAX_COUNT } from "../ui/src/chat/composerMachine.ts"
import { searchSessions, bodySearchPageOf, highlightParts, BODY_SEARCH_QUERY_MIN } from "../ui/src/shell/searchModel.ts"
import { parseMentionTrigger, collectTranscriptFiles, filterMentionFiles } from "../ui/src/chat/composer/mention.ts"
import { parseResourceCommands } from "../ui/src/chat/slashParse.ts"
import { parseThinkingLevels, currentThinkingLevel, thinkingLevelLabel } from "../ui/src/chat/thinkingLevels.ts"
import { visibleTerminalItems, terminalRetentionMs } from "../ui/src/chat/capsules/terminalModel.ts"
import { workingCapsuleView } from "../ui/src/chat/capsules/workingModel.ts"
import { sidebarGroups } from "../ui/src/pi/model/sidebarGroups.ts"
import { rowMarkerOf } from "../ui/src/pi/model/rowMarker.ts"
import { trayItemsOf, queueSectionsOf } from "../ui/src/pi/model/tray.ts"
import { composerButtonOf, composerBlockOf, composerButtonLabel } from "../ui/src/pi/model/composerButton.ts"
import { composerReasonOf } from "../ui/src/pi/model/composerReason.ts"
import { dialogCardState } from "../ui/src/pi/model/dialogCard.ts"
import { phoneDockLayout } from "../ui/src/pi/model/phoneDock.ts"
import { mergeExploreRuns, toolWeightOf } from "../ui/src/pi/model/toolWeight.ts"
import { turnReceipts } from "../ui/src/pi/model/receipts.ts"
import { changesOfSession } from "../ui/src/pi/model/changes.ts"
import { costNoteOf } from "../ui/src/pi/model/costNote.ts"
import { migratePiPrefs, setPiPref, DEFAULT_PI_PREFS } from "../ui/src/pi/model/prefs.ts"
import { liveRelayOf } from "../ui/src/pi/dev/fixtures/derive.ts"
import { MOCK_NOW } from "../ui/src/pi/dev/fixtures/types.ts"
import { KEYBOARD_TEST_PATH, VIEWPORT_PATH, CONVERSATION_PATH, PI_REMOTE, NOTES, MBP, STUDIO, THINKPAD } from "../ui/src/pi/dev/fixtures/shared.ts"

const LIVE_DIR = new URL("../ui/src/pi/dev/fixtures/live/", import.meta.url)
const S = 1000

async function load(id, options) {
  const mod = await import(new URL(`${id}.ts`, LIVE_DIR).href)
  const fx = mod.default
  return { fx, mod, relay: liveRelayOf(fx, options) }
}

/* ---------------- Container glue (P5 containers slice relay state this way) ---------------- */

function attentionOf(r) {
  return attentionItemsOf({
    currentRoomId: r.roomId ?? "",
    rooms: r.rooms ?? [],
    dialogs: r.dialogs ?? [],
    uiPrompt: r.uiPrompt ?? null,
    turnEnd: r.turnEnd ?? null,
    roomTurnEnds: r.roomTurnEnds ?? [],
    selectedDevice: r.selectedDevice ?? null,
  })
}
/** Sidebar needs sessions from all devices: mergeDeviceSessions per device with deviceId attached (relay.listedSessions has only selected device) */
function sidebarSessionsOf(r) {
  return (r.devices ?? []).flatMap((d) => mergeDeviceSessions(d, r.rooms ?? [], r.sessionsByDevice?.[d.id] ?? []).map((s) => ({ ...s, deviceId: d.id })))
}
function linkOf(r, now) {
  return linkView({ token: r.token ?? "", authed: r.authed ?? false, everConnected: r.everConnected ?? false, retryAt: r.retryAt ?? null }, now)
}
function deviceOf(r) {
  return r.selectedDevice ? { name: r.selectedDevice.name, online: r.selectedDevice.online } : null
}
function trayOf(r, fx) {
  const link = linkOf(r, fx.now)
  return trayItemsOf({
    taskList: r.taskList,
    remoteQueue: r.remoteQueue?.items,
    localQueue: r.queue,
    outbox: fx.outbox,
    terminals: r.terminalItems,
    changes: changesOfSession(r.transcript?.items),
    linkOk: link.kind === "ok",
    deviceOnline: r.selectedDevice?.online ?? true,
  })
}
function reasonOf(r, fx, blockedBy = null) {
  return composerReasonOf(linkOf(r, fx.now), deviceOf(r), { state: r.composer.state }, blockedBy, !r.lazySession)
}
/** Last turn of the current session: starting from the last user message */
function lastTurn(items) {
  let k = items.length - 1
  while (k > 0 && items[k].kind !== "user") k--
  return items.slice(k)
}
const labels = (tray) => tray.map((x) => x.label)

/* ---------------- Common ---------------- */

const IDS = readdirSync(LIVE_DIR).filter((f) => f.endsWith(".ts")).map((f) => f.slice(0, -3)).sort()

test("every live fixture: id matches filename, now is pinned to MOCK_NOW, omits derived useRelay fields", async () => {
  // Verify every fixture individually
  assert.ok(IDS.length >= 32, `unexpected fixture count: ${IDS.length}`)
  assert.equal(MOCK_NOW, 1792809720000, "= replica shared/mock.ts MOCK_NOW")
  for (const id of IDS) {
    const { fx } = await load(id)
    assert.equal(fx.id, id)
    assert.equal(fx.now, MOCK_NOW)
    for (const key of ["composer", "listedSessions", "selectedDevice", "pendingStart", "retryReady"]) {
      assert.ok(!(key in fx.relay), `${id} must not hardcode derived field ${key}`)
    }
  }
})

/* ================================================================ lane a */

test("a/login: empty token has linkView ok (login page), not first connecting, Connect disabled", async () => {
  const { relay, fx } = await load("login")
  assert.equal(linkOf(relay, fx.now).kind, "ok")
  assert.equal(firstConnecting({ token: relay.token, authed: relay.authed, everConnected: relay.everConnected, retryAt: relay.retryAt }), false)
  assert.equal(relay.token.trim() !== "", false, "blank token disables Connect (design §9.2)")
  assert.deepEqual(attentionOf(relay), [])
})

test("a/boot-loading: first connecting, empty groups, no empty-session card", async () => {
  const { relay, fx } = await load("boot-loading")
  assert.equal(linkOf(relay, fx.now).kind, "first")
  assert.equal(firstConnecting({ token: relay.token, authed: relay.authed, everConnected: relay.everConnected, retryAt: relay.retryAt }), true)
  const model = sidebarGroups(sidebarSessionsOf(relay), relay.devices, attentionOf(relay))
  assert.equal(model.groups.length, 0)
  assert.equal(model.attentionRows.length, 0)
  assert.equal(relay.roomId, "", "no room -> main area shows Spinner only")
})

test("a/session-list: attention group, device/directory groups, More 7, folder row, offline group", async () => {
  const { relay } = await load("session-list")
  // P9 A (room.dialogs): relay now supplies waiting summaries for other rooms. Add waiting to r-s3 per protocol.
  const withWaiting = (answerable) => ({
    ...relay,
    rooms: relay.rooms.map((room) =>
      room.id === "r-s3"
        ? { ...room, waiting: [{ dialogId: "dlg-7f3", kind: "select", title: "Allow pi to run this command?", startedAt: MOCK_NOW - 60 * S, answerable }] }
        : room,
    ),
  })
  const live = withWaiting(true)
  const attention = attentionOf(live)
  // Replica 4 rows (waiting r-s3, error r-s6, device-offline ThinkPad [added by sidebar], done r-s4)
  assert.deepEqual(attention.map((x) => `${x.kind}:${x.roomId}`), ["waiting:r-s3", "error:r-s6", "done:r-s4"])
  const model = sidebarGroups(sidebarSessionsOf(live), live.devices, attention)
  assert.deepEqual(model.attentionRows.map((x) => `${x.id}:${x.marker}`), ["r-s3:waiting", "r-s6:error", "r-s4:unread"])
  assert.equal(model.attentionRows[0].trailingText, "Waiting for your response", "P9 A: trailing copy for waiting row")
  assert.equal(model.attentionRows[0].trailingTone, "attention")
  assert.deepEqual(model.groups.map((g) => g.label), [
    "MacBook Pro/pi-remote",
    "MacBook Pro/notes-app",
    "MacBook Pro/dotfiles",
    "Mac Studio/billing-service",
    "Mac Studio/infra",
    "ThinkPad/game-tools",
  ])
  assert.equal(model.groups.reduce((n, g) => n + g.rows.length, 0), 10)
  const piRemote = model.groups[0]
  assert.equal(piRemote.rows.length, 5)
  assert.equal(piRemote.more, 7)
  assert.equal(model.groups[2].folderOnly, true, "dotfiles has no sessions -> folder row")
  const thinkpad = model.groups[5]
  assert.equal(thinkpad.offline, true)
  assert.equal(thinkpad.rows[0].dimmed, true)
  assert.equal(thinkpad.rows[0].marker, "unloaded")
  const marker = Object.fromEntries(model.groups.flatMap((g) => g.rows).map((x) => [x.id, x.marker]))
  assert.equal(marker["r-s2"], "running")
  assert.equal(marker["r-s4"], "unread")
  assert.equal(marker["r-s6"], "error")
  assert.equal(marker["s7"], "unloaded")
  assert.equal(marker["r-s3"], "waiting", "P9 A: waiting now populated (G1 fixed)")
  const rS3 = piRemote.rows.find((x) => x.id === "r-s3")
  assert.equal(rS3.trailingText, "Waiting for your response")
  assert.equal(rS3.trailingTone, "attention")
  // Non-answerable on web: trailing copy changes to computer reply copy
  const notAnswerable = sidebarGroups(sidebarSessionsOf(withWaiting(false)), live.devices, attentionOf(withWaiting(false)))
  assert.equal(notAnswerable.groups[0].rows.find((x) => x.id === "r-s3").trailingText, "Waiting for your reply on the computer")
  // G3 (fixed in P5 lane a): active room updatedAt falls back to listed session / room lastActivity
  assert.equal(piRemote.rows.find((x) => x.id === "r-s1").at, MOCK_NOW - 2 * 60 * S)
  assert.equal(model.groups[4].rows[0].at, MOCK_NOW - 24 * 3600 * S, "indexed row has timestamp")
})

test("a/session-list states: expanding More 7 shows 12 rows; flat has 17 rows with offline subtitle suffix", async () => {
  const { relay } = await load("session-list")
  const sessions = sidebarSessionsOf(relay)
  const attention = attentionOf(relay)
  const open = sidebarGroups(sessions, relay.devices, attention, { expanded: [`d-mbp:${PI_REMOTE}`] })
  assert.equal(open.groups[0].rows.length, 12)
  assert.equal(open.groups[0].expanded, true)
  const flat = sidebarGroups(sessions, relay.devices, attention, { grouping: "flat" })
  assert.equal(flat.groups.length, 1)
  assert.equal(flat.groups[0].rows.length, 17)
  assert.equal(flat.groups[0].rows.find((x) => x.id === "r-s8").subtitle, "ThinkPad/game-tools · Disconnected")
  // G3 fixed: active rooms have real timestamps, sorted descending (r-s2 first, oldest s18 last)
  assert.equal(flat.groups[0].rows[0].id, "r-s2")
  assert.equal(flat.groups[0].rows.at(-1).id, "s18")
})

test("a/session-search: 2 title matches (local), 2 body matches (search_session_bodies, 13 files scanned), hit highlights", async () => {
  const { relay } = await load("session-search")
  const titles = searchSessions(relay.listedSessions, "keyboard")
  assert.deepEqual(titles.map((x) => x.id), ["r-s1", "r-s10"])
  assert.ok("keyboard".length >= BODY_SEARCH_QUERY_MIN, "query meets body search minimum length")
  const page = bodySearchPageOf(await relay.searchSessionBodies("keyboard"))
  assert.equal(page.results.length, 2)
  assert.deepEqual(page.results.map((x) => x.matchCount), [1, 2])
  assert.equal(page.scannedFiles, 13)
  assert.equal(page.truncated, false)
  assert.deepEqual(highlightParts(page.results[0].snippets[0].text, "keyboard").filter((p) => p.hit).map((p) => p.text), ["keyboard"])
})

test("a/session-menu: r-s4 is inactive, idle, loaded; messageCount falls back to manifest 31 (G3 fixed)", async () => {
  const { relay } = await load("session-menu")
  const row = relay.listedSessions.find((x) => x.id === "r-s4")
  assert.equal(row.openable, true)
  assert.equal(row.busy, false)
  assert.notEqual(row.id, relay.roomId, "r-s4 is not the current session")
  assert.equal(row.title, "Tidy up pairing steps in README")
  // Replica subtitle uses manifest messageCount of 31
  assert.equal(relay.sessionsByDevice["d-mbp"].find((x) => x.id === "r-s4").messageCount, 31)
  assert.equal(row.messageCount, 31)
})

test("a/session-info: context 30.9% (ok), cache hit 87%, branch main, device MacBook Pro", async () => {
  const { relay } = await load("session-info")
  const readout = contextReadout(relay.usage.contextUsage)
  assert.equal(readout.state, "ok")
  assert.equal(readout.label, "Context 30.9%")
  assert.deepEqual(contextRingOf(readout.percent), { fraction: 0.309, tone: "ok" })
  const t = relay.usage.tokens
  assert.equal(Math.round((t.cacheRead / (t.input + t.cacheRead)) * 100), 87, "computed via cache hit formula")
  assert.equal(relay.usage.cost, 3.84)
  assert.deepEqual(await relay.runCommand("get_git_branch"), { branch: "main", repoRoot: PI_REMOTE, detached: false })
  assert.equal(relay.selectedDevice.name, "MacBook Pro")
  assert.equal(`${relay.modelMeta.name} · ${relay.thinkingLevel}`, "Claude Sonnet 4.5 · medium")
})

test("a/no-devices: active empty roster shows no groups or attention items and allows pairing", async () => {
  const { relay } = await load("no-devices")
  assert.equal(rosterActive({ deviceMode: relay.deviceMode, devices: relay.devices, rooms: relay.rooms }), true)
  const model = sidebarGroups(sidebarSessionsOf(relay), relay.devices, attentionOf(relay))
  assert.equal(model.groups.length, 0)
  assert.equal(model.attentionRows.length, 0)
  assert.equal(relay.canManageDevices, true, "shows Pair new device")
  assert.equal(relay.selectedDevice, null)
})

test("a/reconnecting: waiting 4s, composer queue copy, tray Queued 1 · Reconnecting", async () => {
  const { relay, fx } = await load("reconnecting")
  const link = linkOf(relay, fx.now)
  assert.deepEqual(link, { kind: "waiting", seconds: 4, first: false })
  assert.equal(linkBannerText(link), "Connection to server lost. Reconnecting in 4 seconds")
  assert.equal(relay.retryCount, 3)
  // Replica marks dock S5; empty disconnected composer is S0 in the real state machine
  assert.equal(relay.composer.state, "S0")
  const reason = reasonOf(relay, fx)
  assert.equal(reason.placeholder, "Queue when ready")
  assert.equal(reason.note, "Server disconnected · messages will be queued")
  assert.equal(reason.tone, "warn")
  assert.equal(reason.live, false, "connection status announced by PiStatusLine")
  assert.equal(labels(trayOf(relay, fx))[0], "Queued 1 · Reconnecting")
  const sections = queueSectionsOf(relay.remoteQueue.items, relay.queue, fx.outbox, false, true)
  assert.deepEqual(sections.map((x) => x.title), ["Pending on this page · waiting to reconnect"])
})

test("a/device-offline: ThinkPad offline copy, Windows attach command, attention entry, offline group", async () => {
  const { relay, fx } = await load("device-offline")
  const reason = reasonOf(relay, fx)
  assert.equal(reason.note, "ThinkPad disconnected · will send when online")
  assert.equal(reason.placeholder, "Queue when ready")
  assert.equal(reason.tone, "warn")
  assert.equal(reason.showDevice, false, "note already names the device")
  assert.equal(attachCommand(relay.selectedDevice.platform), "deploy\\attach.cmd")
  const attention = attentionOf(relay)
  assert.ok(attention.some((x) => x.kind === "device-offline" && x.key === "device:d-win" && x.title === "ThinkPad"))
  assert.equal(relay.composer.canType, true, "composer remains editable")
  const model = sidebarGroups(sidebarSessionsOf(relay), relay.devices, attention)
  assert.equal(model.groups.find((g) => g.deviceId === "d-win").offline, true)
  assert.equal(relay.transcript.items.length, 2, "retains last snapshot")
})

test("a/device-pairing: pair code K7Q4-MX2P with 9:12 remaining, two attach commands, paired auth states, revoke allowed", async () => {
  const { relay, fx } = await load("device-pairing")
  assert.equal(adminTokenReady(relay.adminToken), true)
  const pair = await relay.createPairCode(relay.adminToken)
  assert.equal(formatPairCode(pair.code), "K7Q4-MX2P")
  assert.equal(pairRemainText(pair.expiresAt - fx.now), "9:12")
  const commands = Object.fromEntries(pairCommands(pair.code).map((x) => [x.platform, x.command]))
  assert.equal(commands.unix, "deploy/attach.sh --pair K7Q4-MX2P")
  assert.equal(commands.windows, "node deploy\\attach.cjs --pair K7Q4-MX2P")
  assert.deepEqual(relay.devices.map((d) => deviceAuthState(d).text), ["Paired", "Paired", "Paired"])
  assert.equal(canRevoke(THINKPAD), true)
  // windowRemainText formats as 21:00
  assert.equal(windowRemainText(STUDIO.windowExpiresAt - fx.now), "21:00")
})

test("a/background-alerts: 1 warning notice shown with 2 queued; attention count 2", async () => {
  const { relay } = await load("background-alerts")
  assert.equal(relay.notices.length, 1)
  assert.equal(relay.notices[0].level, "warning")
  assert.equal(relay.notices[0].title, "Previous action outcome unknown")
  assert.equal(relay.noticeQueue, 2)
  assert.equal(attentionCountOf(attentionOf(relay)), 2)
})

/* ================================================================ lane b */

test("b/conversation: 2 groups in last turn, explore merged as 'Viewed 3 files, Searched 2 times', 2m 14s, Thought", async () => {
  const { relay, fx } = await load("conversation")
  const turn = lastTurn(relay.transcript.items)
  assert.deepEqual(groupItems(turn).map((g) => g.role), ["user", "assistant"])
  const runs = mergeExploreRuns(turn[1].blocks)
  assert.deepEqual(runs.map((x) => (x.kind === "explore" ? x.summary.text : x.block.kind)), ["thinking", "Viewed 3 files, Searched 2 times", "tool"])
  const receipts = turnReceipts({ items: turn })
  assert.equal(receipts.workedMs, 134 * S)
  assert.deepEqual(receipts.thinking, { text: "Thought", ms: null }, "timed label requires observedMs")
  assert.equal(toolWeightOf("edit"), "diff")
  assert.equal(toolWeightOf("bash"), "terminal")
  assert.equal(relay.composer.state, "S0")
  assert.deepEqual(composerButtonOf(relay.composer.state, false), { variant: "send-muted", disabled: true, ghostStop: false })
  assert.deepEqual(trayOf(relay, fx), [], "static changes do not linger in tray")
  const sessionChanges = changesOfSession(relay.transcript.items)
  assert.equal(sessionChanges.added, 32, "added lines come from details.patch (G5)")
  assert.equal(sessionChanges.removed, 9, "removed lines come from details.patch (G5)")
  assert.equal(turn[0].images[0].omitted, true, "user image loads via get_image")
})

test("b/conversation-streaming: S3 black stop circle, tray Tasks 2/4 · Terminal 1, 1 running subagent", async () => {
  const { relay, fx } = await load("conversation-streaming")
  assert.equal(relay.composer.state, "S3")
  assert.equal(relay.composer.stopVisible, true)
  assert.equal(composerBlockOf(relay.composer.state, null).button.variant, "stop")
  const tray = trayOf(relay, fx)
  assert.deepEqual(tray.map((x) => x.kind), ["tasks", "terminal"])
  assert.equal(tray[0].label, "Tasks 2/4")
  assert.equal(tray[0].running, true)
  assert.equal(tray[1].label, "Terminal 1")
  assert.equal(tray[1].running, true)
  assert.deepEqual(workingCapsuleView(relay.agentState, fx.now), { kind: "working", count: 1, succeeded: 0, failed: 0, aborted: 0 })
  const live = relay.transcript.items.find((x) => x.key === relay.transcript.liveKey)
  assert.equal(live.live, true)
  assert.equal(toolDisplayState(live.blocks.at(-1)), "running")
  assert.equal(reasonOf(relay, fx).placeholder, "Continue asking…")
})

test("b/approval-waiting: S3 + blockedBy approval -> Input disabled / Answer the question above first, stop kept, 82s left", async () => {
  const { relay, fx } = await load("approval-waiting")
  assert.equal(relay.composer.state, "S3", "approval block is not S7")
  const card = dialogCardState(relay.dialogs[0], null, fx.now)
  assert.equal(card.state, "open")
  assert.equal(card.remainingSec, 82)
  assert.equal(card.observe, false)
  assert.equal(card.blocksComposer, true)
  const blockedBy = card.blocksComposer ? "approval" : null
  const block = composerBlockOf(relay.composer.state, blockedBy)
  assert.equal(block.button.variant, "stop")
  assert.equal(block.readOnly, true)
  assert.equal(block.menusEnabled, false)
  const reason = reasonOf(relay, fx, blockedBy)
  assert.equal(reason.placeholder, "Input disabled")
  assert.equal(reason.note, "Answer the question above first")
  assert.equal(reason.tone, "warn")
  const attention = attentionOf(relay)
  assert.equal(attention[0].key, "dialog:r-s3:dlg-7f3")
  assert.equal(attention[0].title, "Add tests for history-backfill")
  assert.equal(attention[0].detail, "Waiting for your response: Allow pi to run this command?")
  // Protocol keeps blocked bash at input-available (G6)
  assert.equal(toolDisplayState(relay.transcript.items.at(-1).blocks.at(-1)), "running")
  assert.deepEqual(trayOf(relay, fx), [])
  assert.equal(changesOfSession(relay.transcript.items).added, 12)
})

test("b/stream-errors: entering r-s6 clears its error item; failed/denied/timeout tools; overloaded_error; failed send", async () => {
  const { relay } = await load("stream-errors")
  const attention = attentionOf(relay)
  assert.ok(!attention.some((x) => x.roomId === "r-s6"))
  assert.deepEqual(attention.map((x) => x.key), ["turn:r-s4:7"])
  const tools = relay.transcript.items.flatMap((x) => (x.kind === "assistant" ? x.blocks.filter((b) => b.kind === "tool") : []))
  assert.deepEqual(tools.map((b) => toolDisplayState(b)), ["failed", "denied", "failed"])
  assert.equal(tools[2].outcome, "timeout")
  const failedTurn = relay.transcript.items.find((x) => x.kind === "assistant" && x.stopReason === "error")
  assert.equal(failedTurn.errorMessage, "overloaded_error")
  const lastUser = relay.transcript.items.at(-1)
  assert.equal(lastUser.failed, "ack timeout")
  assert.equal(relay.history.status, "error", "shows history load failure retry banner")
  assert.equal(relay.retryReady, true, "retry button enabled on user card")
})

test("b/session-archived: 3 local messages, 22 omitted; lazy load placeholder and note", async () => {
  const { relay, fx } = await load("session-archived")
  const view = relay.sessionArchive("s7")
  assert.equal(view.items.length, 3)
  assert.equal(view.truncated, true)
  assert.equal(view.omitted, 22)
  assert.equal(view.total, 64)
  // ArchiveSession holds user/assistant text only (G9)
  assert.deepEqual([...new Set(view.items.map((x) => x.kind))], ["user", "assistant"])
  assert.ok(relay.rooms.some((x) => x.id === "s7"), "withLazyRoom merges synthetic room")
  const reason = reasonOf(relay, fx)
  assert.equal(reason.placeholder, "Load when sending")
  assert.equal(reason.note, "Mac Studio · Not loaded; will load when you send the first message")
  assert.equal(reason.tone, "default")
  assert.equal(relay.retryReady, false)
})

test("b/changes-pane: 3 files in first-edit order, viewport edited twice, patch line numbers, total +32 -9 (G5)", async () => {
  const { relay, fx } = await load("changes-pane")
  const changes = changesOfSession(relay.transcript.items)
  assert.deepEqual(changes.files.map((f) => f.path), [KEYBOARD_TEST_PATH, VIEWPORT_PATH, CONVERSATION_PATH])
  assert.deepEqual(changes.files.map((f) => f.edits), [1, 2, 1])
  assert.deepEqual([changes.files[0].added, changes.files[0].removed], [12, 0], "new write file is all additions")
  assert.equal(changes.files[0].rows[0].n, 1)
  assert.deepEqual(changes.files.slice(1).map((f) => [f.added, f.removed]), [[16, 6], [4, 3]], "edit counts come from details.patch")
  assert.equal(changes.files[1].rows[0].n, 30, "patch carries file line numbers (hunk @@ -30,8 +30,9 @@)")
  assert.equal(changes.files[1].rows.find((r) => r.kind === "add").n, 34, "first added line = firstChangedLine")
  const viewportEdit = relay.transcript.items.flatMap((x) => (x.kind === "assistant" ? x.blocks : [])).find((b) => b.id === "toolu_01Kp2q")
  assert.equal(viewportEdit.firstChangedLine, 34)
  assert.deepEqual([changes.added, changes.removed], [32, 9])
  assert.deepEqual(trayOf(relay, fx), [])
})

test("b/terminal-pane: 3 commands within retention (30s succeeded / 60s failed), terminal pill counts 1 running", async () => {
  const { relay, fx } = await load("terminal-pane")
  assert.equal(visibleTerminalItems(relay.terminalItems, fx.now).length, 3)
  assert.deepEqual(relay.terminalItems.map((x) => x.state), ["succeeded", "failed", "running"])
  assert.equal(terminalRetentionMs({ state: "succeeded" }), 30 * S)
  assert.equal(terminalRetentionMs({ state: "failed" }), 60 * S)
  assert.ok(fx.now - relay.terminalItems[0].endedAt < 30 * S)
  const pill = trayOf(relay, fx).find((x) => x.kind === "terminal")
  assert.equal(pill.label, "Terminal 1")
})

test("b/file-pane: get_file matches extension readFileInRoot contract (G10): name, utf8, exact byte size, not truncated", async () => {
  const { relay } = await load("file-pane")
  const file = await relay.getFile(VIEWPORT_PATH)
  assert.equal(file.name, "useMobileViewport.ts")
  assert.equal(file.encoding, "utf8")
  assert.equal(file.size, new TextEncoder().encode(file.data).length)
  assert.equal(file.truncated, false)
  assert.equal(file.data.split("\n").length - 1, 32, "32 lines")
  assert.equal("path" in file || "text" in file, false, "replica path/text are not contract fields")
})

test("b/task-panel: tray Tasks 2/4 running, in-progress item carries activeForm", async () => {
  const { relay, fx } = await load("task-panel")
  const pill = trayOf(relay, fx).find((x) => x.kind === "tasks")
  assert.equal(pill.label, "Tasks 2/4")
  assert.equal(pill.running, true)
  const doing = relay.taskList.filter((x) => x.status === "in_progress")
  assert.deepEqual(doing.map((x) => x.activeForm), ["Running landscape tests"])
  assert.equal(relay.taskList.filter((x) => x.status === "pending").length, 1)
})

/* ================================================================ lane c */

test("c/new-session: no room and empty draft -> S0 muted button; cwd restricted to MacBook Pro projects", async () => {
  const { relay, fx } = await load("new-session")
  assert.equal(relay.composer.state, "S0")
  assert.deepEqual(composerButtonOf(relay.composer.state, false), { variant: "send-muted", disabled: true, ghostStop: false })
  assert.equal(composerButtonLabel(composerButtonOf(relay.composer.state, false)), "Send (unavailable)")
  assert.equal(cwdInProjects(relay.selectedDevice.projects, PI_REMOTE), true)
  assert.equal(cwdInProjects(relay.selectedDevice.projects, "/tmp/elsewhere"), false)
  assert.equal(pickDefaultDevice(relay.devices, relay.rooms), "d-mbp")
  assert.equal(reasonOf(relay, fx).note, null)
})

test("c/new-session-picker: 3 allowed folders; recent order is pi-remote, notes-app (dotfiles unused)", async () => {
  const { relay } = await load("new-session-picker")
  assert.equal(relay.selectedDevice.projects.length, 3)
  const latest = new Map()
  for (const s of relay.sessionsByDevice[relay.selectedDeviceId]) latest.set(s.cwd, Math.max(latest.get(s.cwd) ?? 0, s.updatedAt))
  const recent = [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([cwd]) => cwd)
  assert.deepEqual(recent, [PI_REMOTE, NOTES])
  assert.ok(!recent.includes(MBP.projects[2]))
})

test("c/composer-keyboard: S1 sendable with black Send button; phone keyboard open gives dock 305 / approval 203", async () => {
  const { relay, fx } = await load("composer-keyboard", { mobile: true })
  assert.equal(relay.composer.state, "S1")
  assert.equal(relay.composer.canSend, true)
  const button = composerButtonOf(relay.composer.state, true)
  assert.deepEqual(button, { variant: "send", disabled: false, ghostStop: false })
  assert.equal(composerButtonLabel(button), "Send")
  assert.ok(!/Enter/.test(relay.composer.placeholder), "phone placeholder omits key names")
  assert.deepEqual(phoneDockLayout(508, true, 0), { dockMax: 305, approvalMax: 203, approvalHeight: 0 })
  assert.equal(reasonOf(relay, fx).note, null)
  assert.equal(relay.composer.delivery.command, "prompt", "S1 sends prompt when idle")
})

test("c/slash-menu: '/' is S1; 2 executable local resource commands", async () => {
  const { relay } = await load("slash-menu")
  assert.equal(relay.composer.state, "S1")
  const resources = parseResourceCommands(await relay.runCommand("get_commands"))
  assert.deepEqual(resources.map((x) => x.name), ["review-pr", "release-notes"])
  assert.ok(resources.every((x) => x.executable))
})

test("c/mention-menu: trigger 'mob', sorted prefix-first so useMobileViewport.ts comes last", async () => {
  const { relay } = await load("mention-menu")
  const trigger = parseMentionTrigger(relay.draft, relay.draft.length)
  assert.deepEqual(trigger, { start: 6, query: "mob" })
  const chosen = new Set(relay.pendingFiles.map((x) => x.path))
  const pool = collectTranscriptFiles(relay.transcript.items).filter((f) => !chosen.has(f.path))
  const hits = filterMentionFiles(pool, trigger.query).map((f) => f.path)
  assert.deepEqual(hits, [KEYBOARD_TEST_PATH, CONVERSATION_PATH, VIEWPORT_PATH])
  assert.equal(relay.composer.state, "S1")
})

test("c/attach-menu: S0 allows attachments and menus; limit 5", async () => {
  const { relay } = await load("attach-menu")
  assert.equal(relay.composer.canAttach, true)
  assert.equal(composerBlockOf(relay.composer.state, null).menusEnabled, true)
  assert.equal(ATTACHMENT_MAX_COUNT, 5)
  assert.equal(relay.lazySession ?? null, null, "loaded: Commands menu enabled")
})

test("c/model-menu: 5 thinking levels, current medium, model Claude Sonnet 4.5", async () => {
  const { relay } = await load("model-menu")
  const levels = parseThinkingLevels(await relay.runCommand("get_available_thinking_levels"))
  assert.deepEqual(levels, ["off", "minimal", "low", "medium", "high"])
  assert.equal(currentThinkingLevel(levels, relay.thinkingLevel), "medium")
  assert.equal(thinkingLevelLabel("medium"), "Medium")
  assert.equal(relay.modelMeta.name, "Claude Sonnet 4.5")
  const models = await relay.runCommand("get_available_models")
  const configured = new Set(models.available.map((x) => `${x.provider}/${x.id}`))
  assert.deepEqual(models.models.filter((x) => !configured.has(`${x.provider}/${x.id}`)).map((x) => x.name), ["Qwen3 Coder"], "unconfigured means absent from available")
  // G12: cost note derived from cost.tiers; only Gemini has tiers
  assert.deepEqual(
    models.models.map((x) => costNoteOf(x.cost)),
    [null, null, null, "Input over 200k is priced at Double per unit", null, null],
  )
})

test("c/queue-panel: two sections (web q1, 1 terminal item), injected q2 hidden; tray Queued 2", async () => {
  const { relay, fx } = await load("queue-panel")
  const sections = queueSectionsOf(relay.remoteQueue.items, relay.queue, fx.outbox, true, true)
  assert.deepEqual(sections.map((x) => x.title), ["Sent from web", "Queued in terminal · Read-only"])
  assert.deepEqual(sections[0].items.map((x) => x.id), ["q1"])
  assert.deepEqual(sections[1].items, [{ segment: "follow_up", text: "Run lint" }])
  assert.equal(canMutateRemoteQueueItem(sections[0].items[0]), true)
  assert.equal(remoteQueueSourceLabel("web"), "Web")
  const tray = trayOf(relay, fx)
  assert.deepEqual(tray.map((x) => x.label).slice(0, 2), ["Tasks 2/4", "Queued 2"])
})

test("c/queue-panel states: offline outbox adds pending section and increments pill count", async () => {
  const { relay, fx } = await load("queue-panel")
  const outbox = (await load("reconnecting")).fx.outbox
  const sections = queueSectionsOf(relay.remoteQueue.items, relay.queue, outbox, false, true)
  assert.deepEqual(sections.map((x) => x.title), ["Pending on this page · waiting to reconnect", "Sent from web", "Queued in terminal · Read-only"])
  const tray = trayItemsOf({ remoteQueue: relay.remoteQueue.items, localQueue: relay.queue, outbox, linkOk: false, deviceOnline: true })
  assert.equal(tray[0].label, "Queued 3 · Reconnecting")
  assert.equal(queueSectionsOf(relay.remoteQueue.items, relay.queue, outbox, true, true)[0].title, "Pending on this page", "omits reconnect suffix when online")
  assert.equal(fx.outbox, undefined, "main screen has no outbox")
})

test("c/command-palette: leading markers for 4 recent sessions; commands enabled while online", async () => {
  const { relay } = await load("command-palette")
  const attention = attentionOf(relay)
  const forRoom = (id) => attention.find((x) => x.roomId === id && x.kind !== "device-offline") ?? null
  const rows = ["r-s1", "r-s2", "r-s3", "r-s4"].map((id) => {
    const s = relay.listedSessions.find((x) => x.id === id)
    return rowMarkerOf(forRoom(id), s.busy, s.online, s.openable)
  })
  // r-s3 waiting is absent in this fixture (G1)
  assert.deepEqual(rows, ["idle", "running", "idle", "unread"])
  assert.equal(relay.authed && relay.online, true, "commands enabled")
})

test("c/dialog-usage: 48 messages = 8 user + 20 assistant + 20 tool results; context 30.9%, cache hit 87%", async () => {
  const { relay } = await load("dialog-usage")
  const stats = await relay.runCommand("get_session_stats")
  assert.equal(stats.userMessages + stats.assistantMessages + stats.toolResults, stats.totalMessages)
  assert.equal(stats.totalMessages, relay.sessionsByDevice["d-mbp"].find((x) => x.id === "r-s1").messageCount)
  assert.equal(contextReadout(stats.contextUsage).label, "Context 30.9%")
  assert.equal(Math.round((stats.tokens.cacheRead / (stats.tokens.input + stats.tokens.cacheRead)) * 100), 87)
  assert.equal(Object.keys(stats.costByModel).length, 2, "two model rows")
})

test("c/settings: empty storage uses defaults; device auth state and remaining window", async () => {
  const { relay, fx } = await load("settings")
  const prefs = migratePiPrefs(null, null)
  assert.deepEqual(prefs, DEFAULT_PI_PREFS)
  assert.equal(prefs.delivery, "steer")
  assert.equal(prefs.completionSound, false)
  assert.equal(deviceAuthState(THINKPAD).text, "Paired")
  assert.equal(windowRemainText(MBP.windowExpiresAt - fx.now), "5:12")
  assert.ok(relay.serverCaps.includes("device.token"))
})

test("c/quick-settings: session counts per device, MacBook Pro filter shows folder names only, grouping change clears expanded", async () => {
  const { relay } = await load("quick-settings")
  const counts = Object.fromEntries(relay.devices.map((d) => [d.name, relay.sessionsByDevice[d.id].length]))
  assert.deepEqual(counts, { "MacBook Pro": 13, "Mac Studio": 3, ThinkPad: 1 })
  const filtered = sidebarGroups(sidebarSessionsOf(relay), relay.devices, attentionOf(relay), { filter: "d-mbp" })
  assert.deepEqual(filtered.groups.map((g) => g.label), ["pi-remote", "notes-app", "dotfiles"])
  assert.equal(setPiPref(DEFAULT_PI_PREFS, "grouping", "flat").clearExpanded, true)
  const byDevice = attentionCountByDevice(attentionOf(relay))
  assert.deepEqual([byDevice.get("d-mbp"), byDevice.get("d-studio"), byDevice.get("d-win")], [1, 1, undefined])
})

/* ---------------- P5 lane c: unloaded session with online device computes as online (composerFactsOf) -> draft gives S1, first send uses lazySend ---------------- */

test("unloaded session: draft on session-archived yields S1 / sendKind send while device online; S5 when offline", async () => {
  const { fx } = await load("session-archived")
  assert.equal(liveRelayOf(fx).composer.state, "S0", "empty draft")
  const drafted = liveRelayOf({ ...fx, relay: { ...fx.relay, draft: "canary one host first" } })
  assert.equal(drafted.composer.state, "S1")
  assert.equal(drafted.composer.sendKind, "send")
  // Device offline: deviceOnline=false still gives S5 (outbox)
  const offline = liveRelayOf({
    ...fx,
    relay: { ...fx.relay, draft: "canary one host first", devices: fx.relay.devices.map((d) => (d.id === "d-studio" ? { ...d, online: false } : d)) },
  })
  assert.equal(offline.composer.state, "S5")
  // Loaded offline room (not lazySession): still S5
  const notLazy = liveRelayOf({ ...fx, relay: { ...fx.relay, draft: "x", lazySession: null } })
  assert.equal(notLazy.composer.state, "S5")
  assert.equal(deriveComposer({ draft: "x", online: true }).state, "S1")
})

