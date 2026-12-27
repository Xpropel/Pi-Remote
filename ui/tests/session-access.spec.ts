import { createRequire } from "node:module"
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"
import { openDataRelay, sessionRows } from "../../test/helpers/data-relay.mjs"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { piUsageEmptySnapshot } from "../src/pi/usage/validate"

const load = createRequire(import.meta.url)
const { publisher } = load("../../test/helpers/catalog.cjs")

const deviceId = "desk"
const shared = "/work/shared"
const privateFolder = "/work/local"
const note = "Confidential notebook"
const draft = "Keep this draft locally"
const body = "First grant only"
const editor = (page: Page) => page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
const storedDrafts = (page: Page) => page.evaluate(() => localStorage.getItem("pi_remote_drafts_v1"))
const locationOf = (page: Page) => page.evaluate(() => sessionStorage.getItem("pi_lazy_session"))

async function signIn(page: Page, url: string, viewer: string) {
  await page.goto(url)
  await page.getByLabel("Viewer token", { exact: true }).fill(viewer)
  await page.getByRole("button", { name: "Connect", exact: true }).click()
}

async function clickRunning(page: Page, title: string) {
  const row = page.locator('[data-pi-row-key="same"]:visible').first()
  if (!(await row.isVisible())) {
    const folder = page.getByRole("button", { name: "local", exact: true })
    if (await folder.getAttribute("aria-expanded") === "false") await folder.click()
  }
  await expect(row).toContainText(title)
  await row.click()
}

async function findNote(page: Page, phone: boolean) {
  if (phone) return page.getByRole("button", { name: new RegExp("^" + note) }).first()
  const row = page.locator('[data-pi-row-key="session-00000"]:visible').first()
  if (!(await row.isVisible())) {
    const folder = page.getByRole("button", { name: "local", exact: true })
    if (await folder.getAttribute("aria-expanded") === "false") await folder.click()
  }
  return row
}

// A real relay and three authenticated publisher registrations. No Pi
// process or model runs. Hold the final roster pushes during revocation
// to verify that the subscription error alone withdraws a visible body.
for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " discards revoked previews and keeps drafts through a delayed roster and a fresh grant", async ({ page }) => {
    const host = await openDataRelay()
    const { relay } = host
    let block = false, drop = 0
    const operations: { op: string; params: Record<string, string> }[] = []
    const denied: string[] = []
    const jobs: string[] = []
    const rows = sessionRows(2).map((row, i) => ({
      ...row, cwd: i ? shared : privateFolder, updatedAt: Date.now() - i,
      fileRevision: "file-" + i, name: i ? "Shared notebook" : note, firstMessage: i ? "Accessible" : "Local draft subject",
    }))
    const publish = async (restrict: boolean) => {
      const source = await host.connect([], "local")
      source.send({ type: "device_register", device: {
        id: deviceId, name: "Private computer", platform: "linux", requiresSealedContent: false,
        sessionAccess: restrict ? "projects" : "all", projects: restrict ? [shared] : [shared, privateFolder],
      } })
      const hello = await source.next((frame: { type: string }) => frame.type === "room_list" || frame.type === "error")
      expect(hello.type).toBe("room_list")
      const accessRevision = hello.devices.find((item: { id: string }) => item.id === deviceId).accessRevision
      expect(accessRevision).toMatch(/^[a-f0-9]{32}$/)
      return { source, accessRevision, upload: publisher(source, deviceId) }
    }
    try {
      if (phone) {
        await page.setViewportSize({ width: 390, height: 844 })
        await page.addInitScript(() => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme: "light", mobileNav: "list" })))
      }
      const initial = await publish(false)
      await initial.upload.publish(rows, { full: true })
      await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
        const server = client.connectToServer()
        client.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          if (frame.type === "query") operations.push({ op: frame.op, params: frame.params })
          if (frame.type === "mutation" || frame.type === "harness_start" || frame.args?.cid) jobs.push(frame.type)
          server.send(raw)
        })
        server.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          if (frame.op === "sessions.preview" && !frame.ok) denied.push(frame.type + " " + frame.error?.code)
          if (block && frame.type === "update" && frame.op === "roster") {
            drop++
            return
          }
          client.send(raw)
        })
      })
      await signIn(page, "http://127.0.0.1:" + relay.viewerPort + "/", relay.cfg.viewerToken)
      await expect.poll(() => operations.some(row => row.op === "sessions.list")).toBeTruthy()
      await expect(page.getByText(phone ? note : "local", { exact: true }).first().or(page.getByText(note, { exact: true }).first()).first()).toBeVisible()
      const row = await findNote(page, phone)
      await row.click()
      const read = await initial.source.next((msg: { type: string }) => msg.type === "session_preview")
      initial.source.send({
        type: "session_archive", previewId: read.previewId, deviceId, fileRevision: read.fileRevision,
        session: { id: read.sessionId, messages: [{ id: "entry", role: "user", text: body }] },
      })
      await expect(page.getByText(body, { exact: true })).toBeVisible()
      await editor(page).fill(draft)
      await expect.poll(() => storedDrafts(page)).toContain(draft)
      const saved = await locationOf(page)
      expect(saved).toContain(initial.accessRevision)
      expect(saved).not.toMatch(/Confidential|Local draft|work|file-0|thinking/i)
      if (phone) {
        // Leave an address beneath a sheet when the grant is retired.
        await page.locator("[data-pi-session-more]").click()
        await expect(page.getByRole("dialog").first()).toBeVisible()
      }
      block = true
      const restricted = await publish(true)
      expect(restricted.accessRevision).not.toBe(initial.accessRevision)
      await expect.poll(() => drop).toBeGreaterThan(0)
      await expect.poll(() => denied).toContain("update access_changed")
      await expect.poll(() => operations.filter(item => item.op === "roster.get").length).toBeGreaterThan(0)
      await expect.poll(() => operations.some(item => item.op === "sessions.list" && item.params.accessRevision === restricted.accessRevision)).toBeTruthy()
      await expect(page.getByText(body, { exact: true })).toHaveCount(0)
      await expect(page.getByText(note, { exact: true })).toHaveCount(0)
      await expect.poll(() => locationOf(page)).toBeNull()
      expect(await storedDrafts(page)).toContain(draft)
      expect(await page.evaluate(() => document.body.innerText)).not.toContain(draft)
      if (phone) expect(page.url()).not.toContain(rows[0].id)
      block = false
      const relaxed = await publish(false)
      expect(relaxed.accessRevision).not.toBe(initial.accessRevision)
      await expect.poll(() => operations.some(item => item.op === "sessions.list" && item.params.accessRevision === relaxed.accessRevision)).toBeTruthy()
      await expect(page.getByText(note, { exact: true })).toHaveCount(0)
      await relaxed.upload.publish(rows, { full: true })
      await expect(page.getByText(phone ? note : "local", { exact: true }).first().or(page.getByText(note, { exact: true }).first()).first()).toBeVisible()
      if (phone) {
        await page.goBack()
        await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
        expect(page.url()).not.toContain(rows[0].id)
        expect(operations.filter(item => item.op === "sessions.preview")).toHaveLength(1)
      }
      await (await findNote(page, phone)).click()
      await expect(editor(page)).toHaveValue(draft)
      await expect(page.getByText(body, { exact: true })).toHaveCount(0)
      expect(operations.filter(row => row.op === "sessions.preview").map(row => row.params.accessRevision))
        .toEqual([initial.accessRevision, relaxed.accessRevision])
      expect(jobs).toEqual([])
    } finally {
      await page.close()
      await host.close()
    }
  })
}

type Grant = { accessRevision: string; sessionAccess: "projects" | "all" }
const B: Grant = { accessRevision: "b".repeat(32), sessionAccess: "projects" }
const C: Grant = { accessRevision: "c".repeat(32), sessionAccess: "all" }
const token = "local-browser"
const roomId = "same"
const row = (name: string) => ({
  id: "session-00000", name, cwd: privateFolder, updatedAt: Date.now(),
  firstMessage: "Confidential local subject", path: "/sessions/test.jsonl", parentSession: null,
  messageCount: 2, sizeBytes: 240, active: false, online: false, fileRevision: "version",
})

async function fake(page: Page, active = true) {
  const device = (id: string, grant?: Grant) => ({ ...grant, id, name: "Workstation", online: true, platform: "linux", requiresSealedContent: false })
  let grant: Grant | undefined = historyGrant
  let id = deviceId
  let revision = 0
  let live = active
  let clearedAt = 0
  let label = note
  let current: WebSocketRoute
  const subscriptions: string[] = []
  const frames: Record<string, unknown>[] = []
  const queries: { op: string; params: Record<string, string> }[] = []
  const sends: { device: string; access: string; text: string }[] = []
  let restoring = false
  let reply: (() => void) | undefined
  const roster = () => ({
    devices: [device(id, grant)], rosterRev: ++revision, inbox: [], cleanupPending: false,
    rooms: !live ? [] : [{
      id: roomId, enc: 0, name: label, label, online: true, busy: false, accountId: "admin", deviceId: id, cwd: privateFolder,
    }],
  })
  const update = (deviceId: string, next: Grant | undefined, online: boolean, name: string) => {
    id = deviceId
    grant = next
    live = online
    label = name
    current.send(JSON.stringify({ type: "update", op: "roster", data: { kind: "snapshot", ...roster() } }))
  }
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    const send = (data: object) => ws.send(JSON.stringify(data))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const id = frame.id
      if (frame.type === "auth") {
        current = ws
        send({ ...viewerHello, ...roster() })
      } else if (frame.type === "subscribe") {
        frames.push(frame)
        subscriptions.push(frame.room)
        send({ type: "subscribed", id, room: frame.room, online: true, busy: false })
        send({ type: "snapshot", room: frame.room, rev: "current", seq: 0, busy: false, messages: [], truncated: false })
      } else if (frame.type === "dialog_answer" || frame.type.endsWith("_switch")) {
        frames.push(frame)
        send({ type: "ack", id, room: roomId, ok: true })
      } else if (frame.type === "command" && frame.command === "export_session") {
        frames.push(frame)
        const text = "From the previous selection"
        reply = () => send({ type: "ack", id, room: roomId, ok: true,
          data: { text, format: "text", truncated: false, chars: text.length } })
      } else if (frame.type === "command") {
        if (frame.args?.cid) sends.push({ device: frame.expectedDeviceId, access: frame.expectedAccessRevision, text: frame.args.message })
        send({ type: "ack", id, room: roomId, ok: true, data: { disposition: "queued", settings: {}, available: [] } })
      } else if (frame.type === "ping") send({ type: "pong", rosterRev: revision })
      else if (frame.type === "query") {
        const { op, params } = frame
        queries.push({ op, params })
        const ok = (data: object) => send({ type: "result", id, op, ok: true, data })
        if (op === "sessions.list") {
          const sessions = !active && !restoring
            ? [{ ...row(label), ...(clearedAt ? { clearedAt, fileRevision: "fresh" } : {}) }] : []
          ok({ deviceId: params.deviceId, kind: "page", revision: "a".repeat(16), sessions, total: sessions.length, truncated: false, nextCursor: null })
        } else if (op === "sessions.get") {
          const saved = row("Fresh after verification")
          reply = () => ok({ deviceId: params.deviceId, revision: "a".repeat(16), session: saved })
        } else if (op === "sessions.preview") {
          ok({ deviceId: params.deviceId, sessionId: params.sessionId, state: "ready", session: {
            id: params.sessionId, messages: [{ id: "text", role: "user", text: restoring ? "Verified new preview" : body }],
          } })
        } else if (op === "usage.get") {
          if (params.accessRevision !== historyGrant.accessRevision) {
            ok({ deviceId: params.deviceId, available: false, reason: "no_data" })
            return
          }
          const snapshot = piUsageEmptySnapshot({ deviceId: params.deviceId, timezone: { id: "UTC", offsetMinutes: 0 } })
          const date = new Date(snapshot.generatedAt).toISOString().slice(0, 10)
          snapshot.days.push({
            date, tokens: { total: 30, input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
            messages: { user: 1, assistant: 1 }, sessions: 1,
          })
          snapshot.range = { days: 1, firstDay: date, lastDay: date }
          snapshot.summary.totals = { tokens: 30, messagesUser: 1, messagesAssistant: 1, sessions: 1, activeDays: 1 }
          snapshot.summary.streaks = { current: 1, longest: 1 }
          snapshot.summary.peaks = { tokens: { date, value: 30 }, messages: { date, value: 1 } }
          snapshot.summary.models = [{ provider: "fixture", model: "Private model label", tokens: 30 }]
          ok({ deviceId: params.deviceId, available: true, stale: false, snapshotId: "dc".repeat(16), receivedAt: Date.now(), snapshot })
        } else send(emptyData(frame))
      }
    })
  })
  await signIn(page, "/", token)
  return {
    subscriptions, frames, queries, sends, update, release: () => reply?.(),
    beforeReload: () => { restoring = true; reply = undefined },
    showNewCopy() {
      const next = roster()
      label = "Revived session"
      clearedAt = 200
      const liveRoom = { id: "session-00000", name: label, label,
        online: true, busy: false, accountId: "admin", deviceId: id, cwd: privateFolder, clearedAt }
      current.send(JSON.stringify({ type: "update", op: "roster", data: { kind: "snapshot", ...next, rooms: [liveRoom] } }))
    },
    push: (data: object) => current.send(JSON.stringify(data)),
  }
}

async function selectArchivedCopy(page: Page) {
  const host = await fake(page, false)
  const desktop = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
  await expect(page.locator('.sb-wsrow-main:visible, [data-pi-row-key="session-00000"]:visible').first()).toBeVisible()
  if (await desktop.isVisible()) await desktop.click()
  await page.locator('[data-pi-row-key="session-00000"]:visible').first().click()
  await expect(page.getByText(body, { exact: true })).toBeVisible()
  await editor(page).fill(draft)
  await expect.poll(() => storedDrafts(page)).toContain(draft)
  return host
}

test("a newer live generation retires the old preview before the file change notice arrives", async ({ page }) => {
  const host = await selectArchivedCopy(page)
  await expect.poll(() => locationOf(page)).not.toBeNull()
  host.showNewCopy()
  await expect.poll(() => locationOf(page)).toBeNull()
  await expect(page.getByText(body, { exact: true })).toHaveCount(0)
  expect(await editor(page).evaluateAll(nodes => nodes.map(n => (n as HTMLTextAreaElement).value))).not.toContain(draft)
  expect(await storedDrafts(page)).toContain(draft)
  expect(host.sends).toEqual([])
  expect(host.subscriptions).toEqual([])
  const revived = await findNote(page, false)
  await expect(revived).toContainText("Revived session")
  await revived.click()
  await expect(editor(page)).toHaveValue("")
  await expect.poll(() => host.subscriptions).toEqual(["session-00000"])
  expect(host.frames.find(frame => frame.type === "subscribe")).toMatchObject({
    expectedDeviceId: deviceId, expectedClearedAt: 200, expectedAccessRevision: historyGrant.accessRevision,
  })
  expect(host.sends).toEqual([])
  expect(await storedDrafts(page)).toContain(draft)
})

test("an unloaded selection stays empty until its login, computer, access revision and generation are verified", async ({ page }) => {
  const host = await selectArchivedCopy(page)
  host.beforeReload()
  await page.reload()
  await expect.poll(() => host.queries.some(q => q.op === "sessions.get")).toBeTruthy()
  await expect(page.getByText(note, { exact: true })).toHaveCount(0)
  await expect(page.getByText(body, { exact: true })).toHaveCount(0)
  expect(await editor(page).evaluateAll(nodes => nodes.map(n => (n as HTMLTextAreaElement).value))).not.toContain(draft)
  host.release()
  await expect(page.getByText("Verified new preview", { exact: true })).toBeVisible()
  await expect(editor(page)).toHaveValue(draft)
  host.beforeReload()
  await page.reload()
  await expect.poll(() => host.queries.filter(q => q.op === "sessions.get").length).toBe(2)
  host.update(deviceId, B, false, "Only other projects")
  await expect.poll(() => locationOf(page)).toBeNull()
  host.release()
  await expect(page.getByText("Verified new preview", { exact: true })).toHaveCount(0)
  expect(await storedDrafts(page)).toContain(draft)
  expect(host.queries.filter(q => q.op === "sessions.preview")).toHaveLength(2)
  expect(host.sends).toEqual([])
})

test("another computer with the same room ID cannot receive the editor or a queued offline send", async ({ page, context }) => {
  const host = await fake(page)
  await expect(editor(page)).toBeVisible()
  await context.setOffline(true)
  await editor(page).fill("Keep offline")
  await editor(page).press("Enter")
  await expect(editor(page)).toHaveValue("")
  await editor(page).fill(draft)
  await expect.poll(() => storedDrafts(page)).toContain(draft)
  host.update("laptop", B, true, "Other computer")
  await context.setOffline(false)
  await expect(page.getByText(note, { exact: true })).toHaveCount(0)
  await clickRunning(page, "Other computer")
  await expect(editor(page)).toHaveValue("")
  expect(await storedDrafts(page)).toContain(draft)
  expect(host.sends).toEqual([])
  host.update(deviceId, C, true, "Fresh computer")
  await expect(page.getByText("Other computer", { exact: true })).toHaveCount(0)
  await clickRunning(page, "Fresh computer")
  await expect(editor(page)).toHaveValue(draft)
  await editor(page).fill("Only this send")
  await editor(page).press("Enter")
  await expect.poll(() => host.sends).toEqual([{ device: deviceId, access: C.accessRevision, text: "Only this send" }])
})

test("a missing grant does not fetch history or purge drafts and can only address a confirmed live room", async ({ page }) => {
  const host = await fake(page)
  await expect(editor(page)).toBeVisible()
  await editor(page).fill(draft)
  await expect.poll(() => storedDrafts(page)).toContain(draft)
  const seen = host.queries.length
  host.update(deviceId, undefined, false, "Unverified")
  await expect(page.getByText(note, { exact: true })).toHaveCount(0)
  host.push({ type: "update", op: "sessions.check", data: {
    deviceId, accessRevision: historyGrant.accessRevision, removed: [roomId], restored: [], pending: [],
  } })
  host.update(deviceId, undefined, true, "Live only")
  await clickRunning(page, "Live only")
  await expect(editor(page)).toHaveValue(draft)
  expect(host.queries.slice(seen).filter(item => item.op.startsWith("sessions.") || item.op === "usage.get")).toEqual([])
  host.push({ type: "room_offline", room: roomId })
  await expect(page.getByText("Live only", { exact: true })).toHaveCount(0)
  expect(await storedDrafts(page)).toContain(draft)
  expect(host.sends).toEqual([])
})

test("data export verifies the live computer grant through completion and will not download a stale reply", async ({ page }) => {
  const host = await fake(page)
  let downloads = 0
  page.on("download", () => { downloads++ })
  await expect(editor(page)).toBeVisible()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Data & privacy", exact: true }).click()
  const screen = page.locator('[data-settings-page="privacy"]')
  await expect(screen.locator("[data-message-storage]")).toHaveAttribute("data-message-storage", "unknown")
  await expect(screen.locator("[data-message-protection]")).toHaveAttribute("data-message-protection", "plaintext")
  const open = screen.getByRole("button", { name: "Export my data", exact: true })
  const review = screen.locator("[data-privacy-transfer=export]")
  const calls = () => host.frames.filter(frame => frame.command === "export_session")
  const save = review.getByRole("button", { name: "Download selected data", exact: true })
  await open.click()
  await review.getByLabel("Current session text", { exact: true }).check()
  await save.click()
  await expect.poll(() => calls().length).toBe(1)
  expect(calls()[0]).toMatchObject({
    room: roomId, expectedDeviceId: deviceId, expectedAccessRevision: historyGrant.accessRevision,
    args: { maxChars: 500_000 },
  })
  host.update(deviceId, C, true, "Current")
  await expect(screen.locator("[data-message-protection]")).toHaveAttribute("data-message-protection", "unknown")
  await expect(review).toHaveCount(0)
  host.release()
  await page.getByRole("button", { name: "Return to session", exact: true }).click()
  await clickRunning(page, "Current")
  await expect(editor(page)).toBeVisible()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Data & privacy", exact: true }).click()
  await expect(screen.locator("[data-message-protection]")).toHaveAttribute("data-message-protection", "plaintext")
  expect(downloads).toBe(0)

  // Starting a new transfer after the change uses its new grant. User
  // cancellation remains final even if the trusted host subsequently replies.
  await open.click()
  await review.getByLabel("Current session text", { exact: true }).check()
  await save.click()
  await expect.poll(() => calls().length).toBe(2)
  expect(calls()[1].expectedAccessRevision).toBe(C.accessRevision)
  await review.getByRole("button", { name: "Cancel", exact: true }).click()
  host.release()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(downloads).toBe(0)

  host.update(deviceId, undefined, true, "Live only")
  await expect(screen.locator("[data-message-protection]")).toHaveAttribute("data-message-protection", "unknown")
  await open.click()
  await expect(review.getByLabel("Session list", { exact: true })).toBeDisabled()
})

test("usage withdraws its chart immediately and never reuses an older scope's report ID", async ({ page }) => {
  const host = await fake(page)
  await expect(editor(page)).toBeVisible()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Usage activity", exact: true }).click()
  const chart = page.locator('[data-settings-page="usage"]')
  await expect(chart).toContainText("Private model label")
  host.update(deviceId, undefined, true, "Live only")
  await expect(chart).toContainText("Waiting for session access")
  await expect(chart).not.toContainText("Private model label")
  await expect(chart.getByRole("button", { name: /Retry|Refresh/ })).toHaveCount(0)
  const calls = () => host.queries.filter(query => query.op === "usage.get").map(query => query.params)
  expect(calls()).toHaveLength(1)
  host.update(deviceId, C, true, "Verified again")
  await expect(chart).toContainText("No usage activity yet")
  await expect(chart).not.toContainText("Private model label")
  expect(calls()).toHaveLength(2)
  expect(calls()[1]).toEqual({ deviceId, accessRevision: C.accessRevision })
})

test("another settings tab cannot silently change approval policy, but an explicit change carries the room grant", async ({ page, context }) => {
  const host = await fake(page)
  await expect(editor(page)).toBeVisible()
  const controls = () => host.frames.filter(frame => String(frame.type).endsWith("_switch"))
  const report = (switches: object | null) => host.push({ type: "room_event", room: roomId, event: {
    type: "ext_status", statuses: {}, widgets: [], tap: { state: "ok" }, at: Date.now(), ...(switches && { switches }),
  } })
  report(null)
  report({ dialogRemoteAnswer: true, askUserEnabled: true, approvalGate: { enabled: false, tier: "high-risk" } })
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const ask = page.getByRole("switch", { name: "Allow the agent to ask me questions", exact: true })
  await expect(ask).toBeEnabled()
  expect(controls()).toEqual([])
  // Two genuine storage areas on the same origin. This tab can be using a
  // different computer or have adopted a report from another account.
  const other = await context.newPage()
  await other.goto("/favicon.ico")
  await page.evaluate(() => {
    window.addEventListener("storage", event => {
      if (event.key === "pi_remote_style") document.body.dataset.otherTab = "received"
    })
  })
  await other.evaluate(() => localStorage.setItem("pi_remote_style", JSON.stringify({
    askUserEnabled: false, dialogRemoteAnswer: false, approvalGateEnabled: true, approvalGateTier: "all-non-readonly",
  })))
  await expect(page.locator("body")).toHaveAttribute("data-other-tab", "received")
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await other.close()
  expect(controls()).toEqual([])
  await expect(ask).toBeChecked()
  await ask.click()
  await expect.poll(() => controls()).toHaveLength(1)
  const expected = {
    room: roomId, expectedAccountId: "admin", expectedDeviceId: deviceId, expectedClearedAt: 0,
    expectedAccessRevision: historyGrant.accessRevision,
  }
  expect(controls()[0]).toMatchObject({ type: "ask_user_switch", enabled: false, ...expected })
  expect(host.frames[0]).toMatchObject({ type: "subscribe", ...expected })
  report({ dialogRemoteAnswer: true, askUserEnabled: false, approvalGate: { enabled: false, tier: "high-risk" } })
  await expect(ask).not.toBeChecked()
  expect(controls()).toHaveLength(1)
})

// A copied Pi file can have the same header ID and path on two computers.
// The live room is unique. It must not replace the other computer's listing.
test("two computers keep separate copies in the palette, editor, previews and send target", async ({ page }) => {
  const host = await openDataRelay()
  const jobs: string[] = [], subscriptions: string[] = [], previews: string[] = []
  const copy = async (id: string) => {
    const source = await host.connect([], "local")
    source.send({ type: "device_register", device: {
      id, name: id, platform: "linux", requiresSealedContent: false, sessionAccess: "all", projects: [shared],
    } })
    const hello = await source.next((m: { type: string }) => m.type === "room_list" || m.type === "error")
    expect(hello.type).toBe("room_list")
    const row = {
      ...sessionRows(1)[0], id: "copy", cwd: shared, updatedAt: Date.now(), name: id + " notebook",
      fileRevision: "file-" + id, firstMessage: id + " first",
    }
    await publisher(source, id).publish([row], { full: true })
    return source
  }
  try {
    await copy("Studio")
    const mobile = await copy("Laptop")
    const room = await host.connect([], "local")
    room.send({ type: "room_register", room: {
      id: "copy", deviceId: "Studio", name: "Studio notebook", cwd: shared, platform: "linux", epoch: 1, instance: "studio",
    } })
    expect((await room.next(m => m.type === "room_registered" || m.type === "error")).type).toBe("room_registered")
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "query" && frame.op === "sessions.preview") previews.push(frame.params.deviceId)
        if (frame.type === "subscribe") subscriptions.push(frame.expectedDeviceId)
        if (frame.type === "mutation" || frame.type === "harness_start" ||
            frame.command === "harness_start" || frame.args?.cid) jobs.push(frame.command || frame.type)
        server.send(raw)
      })
    })
    await signIn(page, "http://127.0.0.1:" + host.relay.viewerPort + "/", host.relay.cfg.viewerToken)
    const select = async (name: string) => {
      const device = page.getByRole("button", { name: /Device:/ }).first()
      await expect(device).toBeVisible()
      if (!(await device.getAttribute("aria-label"))?.includes(name)) {
        await device.click()
        await page.getByRole("menuitem", { name: new RegExp(name) }).click()
      }
      const target = page.locator('[data-pi-row-key="copy"]:visible').first()
      await expect(page.locator('.sb-wsrow-main:visible, [data-pi-row-key="copy"]:visible').first()).toBeVisible()
      if (!(await target.isVisible())) await page.locator('.sb-wsrow-main[aria-expanded="false"]').first().click()
      await expect(target).toContainText(name + " notebook")
      await target.click()
    }
    await select("Studio")
    await editor(page).fill("Draft for Studio")
    await select("Laptop")
    const read = await mobile.next((m: { type: string }) => m.type === "session_preview")
    mobile.send({
      type: "session_archive", previewId: read.previewId, deviceId: "Laptop", fileRevision: read.fileRevision,
      session: { id: "copy", messages: [{ id: "entry", role: "user", text: "Laptop history" }] },
    })
    await expect(page.getByText("Laptop history", { exact: true })).toBeVisible()
    await expect(editor(page)).toHaveValue("")
    await editor(page).fill("Draft for Laptop")
    const choose = async (name: string) => {
      await page.keyboard.press("Control+k")
      const input = page.getByRole("combobox", { name: "Search commands and sessions" })
      await input.fill("notebook")
      const choices = page.getByRole("option", { name: /notebook/ })
      await expect(choices).toHaveCount(2)
      await choices.filter({ hasText: name + " notebook" }).click()
    }
    await choose("Studio")
    await expect(editor(page)).toHaveValue("Draft for Studio")
    await expect(page.getByText("Laptop history", { exact: true })).toHaveCount(0)
    await choose("Laptop")
    await expect(editor(page)).toHaveValue("Draft for Laptop")
    await editor(page).press("Enter")
    await expect(page.getByText(/running on another computer/).first()).toBeVisible()
    await expect(editor(page)).toHaveValue("Draft for Laptop")
    expect(jobs).toEqual([])
    expect(new Set(previews)).toEqual(new Set(["Laptop"]))
    expect(new Set(subscriptions)).toEqual(new Set(["Studio"]))
  } finally {
    await page.close()
    await host.close()
  }
})
