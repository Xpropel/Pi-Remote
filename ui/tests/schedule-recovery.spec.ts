import { once } from "node:events"
import { createRequire } from "node:module"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, type Page } from "@playwright/test"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"
import { toLocalInputValue } from "../src/relay/schedule"

const load = createRequire(import.meta.url)
const { configure } = load("../../deploy/personal.cjs")
const roomId = "review-after-restore"
const deviceId = "desk"
const text = "Confirm this prior message before scheduling. " + "原始内容 ".repeat(40) + "end"
const activity = (base: string) => openDataRelay({
  accountsDir: join(base, "accounts"), dataDir: join(base, "rooms"), scheduleTickMs: 600000,
})

async function register(app: Awaited<ReturnType<typeof activity>>) {
  const computer = await app.connect([], "local")
  computer.send({ type: "device_register", device: {
    id: deviceId, name: "Workstation", sessionAccess: "all", platform: "linux", projects: ["/work"],
  } })
  const pong = once(computer.socket, "pong")
  computer.socket.ping()
  await pong
  const host = await app.connect([], "local")
  host.send({ type: "room_register", room: { id: roomId, deviceId, label: "Restore review",
    name: "Restore review", platform: "linux", cwd: "/work", epoch: 1, instance: "restore-lab" } })
  expect((await host.next(frame => frame.type === "room_registered" || frame.type === "error")).type).toBe("room_registered")
  return host
}

async function restore(root: string) {
  const source = join(root, "app")
  const data = join(source, "data")
  const original = await activity(data)
  try {
    original.populate([{ id: roomId, name: "Restore review", cwd: "/work", path: "/sessions/work.jsonl",
      updatedAt: 12, fileRevision: "original" }], 0, deviceId)
    await register(original)
    for (const message of [text, "Dismiss this message"]) {
      const result = original.relay.schedule.create("admin", {
        roomId, kind: "every", intervalMs: 60000, segment: "follow_up", text: message,
      })
      expect(result.entry?.state).toBe("armed")
    }
  } finally { await original.close() }
  const copy = join(root, "copy")
  const out = join(root, "review")
  const run = (...args: string[]) => configure({ root: source, args, env: {}, write() {} })
  const saved = run("--backup", copy)
  expect(run("--restore-backup", copy, "--out", out, "--expect", saved.sha256).heldSchedules).toBe(2)
  return activity(out)
}

async function review(page: Page, url: string, token: string, phone: boolean) {
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1366, height: 800 })
  await page.addInitScript(room => sessionStorage.setItem("pi_room", room), roomId)
  await page.goto(url)
  await page.getByLabel("Viewer token", { exact: true }).fill(token)
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const tray = page.locator('[data-cw-id="pi-tray-queue"]:visible').first()
  const row = page.locator(`[data-pi-row-key="${roomId}"]:visible`).first()
  const folder = page.getByRole("button", { name: "work", exact: true }).first()
  await expect(tray.or(row).or(folder).first()).toBeVisible()
  if (!(await tray.isVisible())) {
    if (!await row.isVisible() && await folder.isVisible() && await folder.getAttribute("aria-expanded") === "false") await folder.click()
    if (!(await tray.isVisible())) await row.click()
  }
  await expect(tray).toContainText("Review 2")
  await tray.click()
  const held = page.locator('[data-slot="pi-schedule-row"][data-state="held"]:visible')
  await expect(held).toHaveCount(2)
  const first = held.filter({ hasText: "Confirm this prior message" })
  await expect(first).toContainText("On hold after restore")
  await first.getByRole("button", { name: /View scheduled message/ }).click()
  const form = first.locator('[data-slot="pi-schedule-form"]')
  await expect(form.getByLabel("Scheduled message content")).toHaveValue(text)
  await expect(form.getByLabel("Scheduled time")).toHaveValue("")
  await form.getByRole("button", { name: "Create schedule", exact: true }).click()
  await expect(form.getByRole("alert")).toContainText("Select a time in the future")
  return { form, held }
}

for (const phone of [false, true]) test((phone ? "phone" : "desktop") + " holds restored messages until one viewer chooses a new time", async ({ page, browser }) => {
  const root = mkdtempSync(join(tmpdir(), "pi-restored-page-"))
  const other = await browser.newPage({ serviceWorkers: "block" })
  try {
    const app = await restore(root)
    try {
      const host = await register(app)
      const url = "http://127.0.0.1:" + app.relay.viewerPort
      // Deliver the two review decisions together, so the first update
      // cannot remove the other form before its client has submitted.
      const pending: Array<() => void> = []
      let submissions = 0
      await Promise.all([page, other].map(view => view.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
        const server = client.connectToServer()
        client.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          if (frame.op !== "schedules.create") return server.send(raw)
          submissions++
          pending.push(() => server.send(raw))
          if (pending.length === 2) for (const send of pending.splice(0)) send()
        })
      })))
      const [main, second] = await Promise.all([review(page, url, app.relay.cfg.viewerToken, phone),
        review(other, url, app.relay.cfg.viewerToken, !phone)])
      const reviewedAt = toLocalInputValue(Date.now() + 10 * 60000)
      for (const { form } of [main, second]) {
        await form.getByLabel("Scheduled time").fill(reviewedAt)
      }
      // Both editors were reviewing the same recovered record.
      await Promise.all([main, second].map(({ form }) => form.getByRole("button", { name: "Create schedule", exact: true }).click()))
      await expect.poll(() => submissions).toBe(2)
      await expect(main.held).toHaveCount(1)
      await expect(second.held).toHaveCount(1)
      const scheduled = page.locator('[data-slot="pi-schedule-row"][data-state="armed"]:visible')
      await expect(scheduled).toHaveCount(1)
      await main.held.getByRole("button", { name: /Dismiss restored message/ }).click()
      await expect(second.held).toHaveCount(0)
      const [newEntry] = app.relay.schedule.store.armedEntries()
      expect(app.relay.schedule.store.armedCount("admin")).toBe(1)
      expect(newEntry.kind).toBe("once")
      expect(newEntry.text).toBe(text)
      expect(newEntry.segment).toBe("follow_up")
      app.relay.schedule.tick(newEntry.nextAt + 1)
      const scheduledPrompt = (frame: { type: string; command?: string }) =>
        frame.type === "command" && frame.command === "prompt"
      const command = await host.next(scheduledPrompt)
      expect(command.args.cid).toBe(newEntry.id + "_1")
      host.send({ type: "command_result", id: command.id, ok: true, room: roomId, data: { disposition: "started" } })
      host.send({ type: "sync", room: roomId })
      await host.next(frame => frame.type === "room_registered")
      expect(host.messages.some(scheduledPrompt)).toBe(false)
    } finally { await app.close() }
  } finally {
    await other.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("a phone retry after a time zone change cannot create a second schedule", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "pi-schedule-retry-"))
  try {
    const app = await restore(root)
    try {
      await register(app)
      const clock = await page.context().newCDPSession(page)
      await clock.send("Emulation.setTimezoneOverride", { timezoneId: "America/Los_Angeles" })
      const writes: { key: string; at: number; expiry: number }[] = []
      await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
        const server = client.connectToServer()
        client.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          if (frame.op === "schedules.create") {
            writes.push({ key: frame.idempotencyKey, at: frame.params.at, expiry: frame.params.expireAt })
          }
          server.send(raw)
        })
        server.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          // Commit the first request but leave the phone without a receipt.
          if (writes.length === 1 && frame.op === "schedules.create" && frame.ok) {
            return client.send(JSON.stringify({ type: "result", id: frame.id, op: frame.op, ok: false,
              error: { code: "result_unknown", message: "Unconfirmed", retryable: false } }))
          }
          client.send(raw)
        })
      })
      const { form: restored } = await review(page, "http://127.0.0.1:" + app.relay.viewerPort, app.relay.cfg.viewerToken, true)
      await restored.getByRole("button", { name: "Collapse", exact: true }).click()
      await page.getByRole("button", { name: "New schedule", exact: true }).click()
      const form = page.locator('[data-slot="pi-schedule-form"]:visible')
      const message = form.getByLabel("Scheduled message content")
      const submit = form.getByRole("button", { name: "Create schedule" })
      await message.fill("Check report")
      await form.getByLabel("Scheduled time").fill("2099-07-04T11:52")
      await submit.click()
      await expect(form.getByRole("alert")).toContainText("Creation unconfirmed")
      expect(app.relay.schedule.store.armedCount("admin")).toBe(1)
      await clock.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" })
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      await message.fill("Check report ")
      await submit.click()
      await expect(form).toHaveCount(0)
      expect(app.relay.schedule.store.armedCount("admin")).toBe(1)
      expect(writes).toHaveLength(2)
      expect(writes[0].at).toBe(Date.parse("2099-07-04T18:52Z"))
      expect(writes[1]).toEqual(writes[0])
    } finally { await app.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("an unrelated roster change cannot bring a dismissed recovery prompt back", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "pi-restored-changes-"))
  try {
    const app = await restore(root)
    try {
      await register(app)
      let advance: () => void = () => { throw new Error("Viewer has no baseline") }
      let repairs = 0
      let block = false
      await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
        const server = client.connectToServer()
        let revision = 0
        client.onMessage(raw => {
          const msg = JSON.parse(String(raw))
          if (block && msg.op === "roster.get") { repairs++; return }
          server.send(raw)
        })
        server.onMessage(raw => {
          const msg = JSON.parse(String(raw))
          if (msg.type === "auth_result" && msg.ok) revision = msg.rosterRev
          if (msg.type === "update" && msg.op === "roster") revision = msg.data.rosterRev
          if (msg.type === "result" && msg.op === "roster.get" && msg.ok) revision = msg.data.rosterRev
          if (!block) client.send(raw)
        })
        advance = () => {
          expect(revision).toBeGreaterThan(0)
          block = true
          // Deliver a delta for another device, with no changes to the current
          // room. A subsequent gap gives the test a barrier before any full
          // repair can hide a regression in the cached projection.
          client.send(JSON.stringify({ type: "update", op: "roster", data: { kind: "changes",
            baseRev: revision, rosterRev: revision + 1, devices: { upsert: [
              { id: "second", accountId: "admin", online: false, name: "Workstation 2" },
            ], removed: [] } } }))
          client.send(JSON.stringify({ type: "pong", rosterRev: revision + 2 }))
        }
      })
      const { held } = await review(page, "http://127.0.0.1:" + app.relay.viewerPort, app.relay.cfg.viewerToken, false)
      const second = held.filter({ hasText: "Dismiss this message" })
      await second.getByRole("button", { name: /Dismiss restored message/ }).click()
      const canceled = page.locator('[data-slot="pi-schedule-row"][data-state="retired"]:visible').filter({ hasText: "Dismiss this message" })
      await expect(canceled).toHaveCount(1)
      advance()
      await expect.poll(() => repairs).toBe(1)
      await expect(held).toHaveCount(1)
      await expect(canceled).toHaveCount(1)
    } finally { await app.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a delayed full message cannot reappear after real project access is withdrawn", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "pi-restored-withdraw-"))
  try {
    const app = await restore(root)
    try {
      await register(app)
      const heldReplies: (() => void)[] = []
      let defer = false
      await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
        const server = client.connectToServer()
        server.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          if (defer && frame.op === "schedules.text" && frame.ok) {
            heldReplies.push(() => client.send(raw))
          } else client.send(raw)
        })
      })
      const { held, form } = await review(page, "http://127.0.0.1:" + app.relay.viewerPort, app.relay.cfg.viewerToken, true)
      const row = held.filter({ hasText: "Confirm this prior message" })
      await row.getByRole("button", { name: /Collapse scheduled message/ }).click()
      await expect(form).toHaveCount(0)
      defer = true
      await row.getByRole("button", { name: /View scheduled message/ }).click()
      await expect.poll(() => heldReplies.length).toBe(1)
      const computer = await app.connect([], "local")
      computer.send({ type: "device_register", device: {
        id: deviceId, name: "Workstation", platform: "linux", sessionAccess: "projects", projects: ["/another"],
      } })
      expect((await computer.next(msg => msg.type === "room_list" || msg.type === "error")).type).toBe("room_list")
      await expect(held).toHaveCount(0)
      heldReplies[0]()
      await expect(page.getByLabel("Scheduled message content")).toHaveCount(0)
      await expect(page.getByText("Confirm this prior message", { exact: false })).toHaveCount(0)
      expect(app.relay.schedule.store.listRoom("admin", roomId)).toEqual([])
    } finally { await app.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const phone of [true, false]) test((phone ? "phone" : "desktop") +
  " keeps a failed dismissal on hold and lets the viewer retry without scheduling it", async ({ page }) => {
  const root = mkdtempSync(join(tmpdir(), "pi-held-write-"))
  try {
    const app = await restore(root)
    try {
      const host = await register(app)
      const { held, form } = await review(page, "http://127.0.0.1:" + app.relay.viewerPort, app.relay.cfg.viewerToken, phone)
      const store = app.relay.schedule.store
      const persist = store._persist
      try {
        store._persist = () => false
        await held.getByRole("button", { name: /Dismiss restored message: Confirm/ }).click()
        const error = held.filter({ hasText: "Dismissal could not be saved." })
        await expect(error).toHaveCount(1)
        await expect(error).toContainText("This message is still on hold.")
        await expect(page.getByText(/message may still be sent/i)).toHaveCount(0)
        await expect(form).toHaveCount(0)
        await expect(error).toContainText("Confirm this prior message")
        expect(store.armedCount("admin")).toBe(0)
        expect(store.writePending).toBe(true)
      } finally { store._persist = persist }
      await held.getByRole("button", { name: /Retry dismissal/ }).click()
      await expect(held).toHaveCount(1)
      await expect(held).toContainText("Dismiss this message")
      expect(store.writePending).toBe(false)
      app.relay.schedule.tick(Date.now() + 60000)
      const pong = once(host.socket, "pong")
      host.socket.ping()
      await pong
      const commands = host.messages.filter(frame => frame.type === "command").map(frame => frame.command)
      // Opening a conversation also asks the computer for its state.
      expect(commands).not.toContain("prompt")
      expect(store.armedCount("admin")).toBe(0)
    } finally { await app.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
