// lane-gapfix: regressions for two wiring gaps found in integration tests (R2/l3-findings.md items 9, 10).
// Item 9 checks container/component wiring via source text (.tsx with @/ aliases); item 10 tests pure default-folder logic directly.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { newSessionDefaultsOf, hasRunningRoom } from "../ui/src/pi/model/newSession.ts"
import { pageLinkView } from "../ui/src/relay/presence.ts"

const src = (path) => readFileSync(new URL(`../ui/src/${path}`, import.meta.url), "utf8")

describe("integration test 9: sidebar group header '+' (new session in directory)", () => {
  test("both group header and folder row '+' wire onNewSessionIn(deviceId, cwd); disabled in static mode", () => {
    const sidebar = src("components/pi/shared/PiSidebar.tsx")
    assert.match(sidebar, /onNewSessionIn\?: \(deviceId: string, cwd: string\) => void/, "PiSidebar declares optional onNewSessionIn callback")
    const btnAt = sidebar.indexOf("function GroupAddButton(")
    const btn = sidebar.slice(btnAt, sidebar.indexOf("function SidebarGroups(", btnAt))
    assert.match(btn, /onClick=\{onClick\}/, "GroupAddButton forwards onClick to button")
    assert.match(sidebar, /const addIn = \(group: PiSessionGroup\) => \(!isStatic && onNewSessionIn \? \(\) => onNewSessionIn\(group\.deviceId, group\.cwd\) : undefined\)/)
    assert.equal((sidebar.match(/<GroupAddButton [^>]*onClick=\{addIn\(group\)\}/g) ?? []).length, 2, "wired on both directory header and folder row")
    assert.equal((sidebar.match(/<GroupAddButton /g) ?? []).length, 2, "no other unwired usages")
  })
  test("Sidebar group selection is atomic and preserves the draft, but cannot replace a pending launch", async () => {
    const container = src("pi/containers/SidebarContainer.tsx")
    assert.match(container, /CursorUnifiedSidebar/, "desktop container delegates to P11 UnifiedSidebar adapter")
    assert.doesNotMatch(container, /piLinkSummary|PhoneSidebarList/, "legacy phone sidebar branch removed")
    const { clearNewSessionState, newSessionSnapshot, presetNewSession, resetNewSessionSelection,
      subscribeNewSession, updateNewSession } = await import("../ui/src/relay/newSessionState.ts")
    const { newSessionDraftOf, setNewSessionDraft } = await import("../ui/src/relay/drafts.ts")
    setNewSessionDraft("Unsent")
    updateNewSession({ deviceId: "a", folder: "/first", model: { provider: "local", modelId: "first" }, thinking: "high" })
    const events = []
    const detach = subscribeNewSession(() => events.push(newSessionSnapshot()))
    try {
      presetNewSession("a", "/same")
      assert.equal(events.length, 1)
      assert.equal(events[0].model.modelId, "first")
      presetNewSession("b", "/second")
      presetNewSession("b", "/second")
      assert.equal(events.length, 2, "one transition for a computer change and none for an identical request")
      assert.equal(events[1].deviceId, "b")
      assert.equal(events[1].folder, "/second")
      assert.equal(events[1].model, null)
      assert.equal(events[1].thinking, null)
      updateNewSession({ starting: { deviceId: "b", phase: "start" } })
      presetNewSession("a", "/back")
      resetNewSessionSelection()
      assert.equal(events.length, 3)
      assert.equal(newSessionSnapshot().deviceId, "b")
      assert.equal(newSessionDraftOf(), "Unsent")
    } finally {
      detach()
      clearNewSessionState()
      setNewSessionDraft("")
    }
  })
})

describe("integration test 10: default directory hits a running session", () => {
  const PROJ = "/tmp/pi-stg/proj"
  const PROJ2 = "/tmp/pi-stg/proj2"
  const device = { id: "stg-mac", accountId: "a", name: "stg-mac", platform: "darwin", online: true, projects: [PROJ2, PROJ], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: "token", paired: true }
  const entry = (id, cwd, updatedAt) => ({ id, name: "", firstMessage: "", path: `/s/${id}.jsonl`, cwd, messageCount: 1, sizeBytes: 1, updatedAt, active: false, online: false })
  const room = (id, cwd, online = true) => ({ id, label: null, cwd, online, busy: false, viewers: 1, lastActivity: 5, deviceId: "stg-mac" })
  const pick = (rooms, sessions) => newSessionDefaultsOf({ devices: [device], rooms, sessionsByDevice: { "stg-mac": sessions }, selectedDeviceId: "stg-mac" })

  test("most recent directory has an online session: skip to next recent idle directory", () => {
    const sessions = [entry("l3-vm", PROJ, 300), entry("old", PROJ2, 100)]
    assert.deepEqual(pick([room("l3-vm", PROJ)], sessions), { deviceId: "stg-mac", folder: PROJ2 })
    // Trailing slash variant still matches the same directory (same rule as cwdInProjects)
    assert.deepEqual(pick([room("l3-vm", `${PROJ}/`)], sessions), { deviceId: "stg-mac", folder: PROJ2 })
  })
  test("offline room or room on another device does not count as running: pick most recent directory", () => {
    const sessions = [entry("l3-vm", PROJ, 300), entry("old", PROJ2, 100)]
    assert.equal(pick([room("l3-vm", PROJ, false)], sessions).folder, PROJ)
    assert.equal(pick([{ ...room("x", PROJ), deviceId: "other" }], sessions).folder, PROJ)
    assert.equal(hasRunningRoom([room("l3-vm", PROJ)], "stg-mac", PROJ), true)
    assert.equal(hasRunningRoom([room("l3-vm", PROJ)], "stg-mac", PROJ2), false)
  })
  test("already_running: createSession returns result to NewSessionContainer; switches to existing session with draft kept unsent", () => {
    const relay = src("relay/useRelay.ts")
    assert.match(relay, /return \{ ok: true, roomId: String\(data\.roomId\), alreadyRunning: true \}/, "already_running branch sets alreadyRunning")
    const csAt = relay.indexOf("const createSession = useCallback(")
    assert.match(relay.slice(csAt, relay.indexOf("}, [beginHarness", csAt)), /return beginHarness\("cwd", cwd, \{ cwd \}\)/, "createSession returns start result")
    const ns = src("pi/containers/NewSessionContainer.tsx")
    const flowAt = ns.indexOf("function useStartFlow(")
    const flow = ns.slice(flowAt, ns.indexOf("function NewComposer(", flowAt))
    assert.match(flow, /relay\.createSession\(s\.cwd\)\.then\(\(result\) => \{[\s\S]*?result\.alreadyRunning[\s\S]*?phase: "existing", roomId: result\.roomId/, "existing session routes to existing phase")
    const ex = flow.slice(flow.indexOf('if (s.phase === "existing") {'), flow.indexOf('if (s.phase === "start") {', flow.indexOf('if (s.phase === "existing") {')))
    assert.ok(ex.length > 0, "existing branch precedes start")
    assert.match(ex, /relay\.setDraft\(/, "places draft in the existing session composer")
    assert.match(ex, /clearNewSessionState\(\)\s+setNewSessionDraft\(""\)/, "releases launch state after placing the draft")
    assert.match(ex, /act\.openSession\(\)/, "returns to session view")
    assert.doesNotMatch(ex, /sendText/, "does not auto-send")
  })
  test("all recent directories busy: pick idle allowlisted project, falling back to most recent if all busy", () => {
    const sessions = [entry("a", PROJ, 300), entry("b", PROJ2, 100)]
    assert.equal(pick([room("a", PROJ), room("b", PROJ2)], sessions).folder, PROJ)
    // Only one recent directory and it is running: switch to idle allowlisted projects[0]
    assert.equal(pick([room("a", PROJ)], [entry("a", PROJ, 300)]).folder, PROJ2)
    // No recent directories: first allowlisted directory
    assert.equal(pick([], []).folder, PROJ2)
  })
})

describe("integration test L16: account area and composer agree when browser reports offline", () => {
  const base = { token: "t", authed: true, everConnected: true, retryAt: null }
  test("pageLinkView: browser offline before socket close reads reconnecting; online matches linkView", () => {
    assert.deepEqual(pageLinkView({ ...base, browserOnline: false }, 0), { kind: "reconnecting" })
    assert.deepEqual(pageLinkView({ ...base, browserOnline: true }, 0), { kind: "ok" })
    assert.deepEqual(pageLinkView({ ...base, authed: false, retryAt: 4000, browserOnline: true }, 0), { kind: "waiting", seconds: 4, first: false })
  })
  test("P11 sidebar / status row / composer use pageLinkView as the single link source; legacy phone footer removed", () => {
    const sidebar = src("pi/containers/SidebarContainer.tsx")
    assert.doesNotMatch(sidebar, /import .*PhoneAccountFooter|export function PhoneAccountFooter|piLinkSummary\(/, "legacy phone account footer removed")
    assert.match(src("pi/containers/LinkStatusContainer.tsx"), /const link = pageLinkView\(relay, now\)/)
    const composer = src("pi/containers/ComposerContainer.tsx")
    assert.match(composer, /function linkOf\(relay: Relay, now: number\) \{\n\s*return pageLinkView\(relay, now\)/)
  })
})
