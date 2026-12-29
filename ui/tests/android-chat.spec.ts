import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"

const header = '[data-pi-topbar="phone-chat"]'
const body = '.pm-session-host [data-pi-phone-body]'
const scroller = body + ' > [data-pi-scroller]'

async function connectToList(
  page: Page,
  theme: "light" | "dark",
  native: boolean,
  mobileNav: "list" | "drawer" = "list",
  history?: ReturnType<typeof historyFixture>,
  restore = false,
) {
  await page.addInitScript(({ native, theme, mobileNav }) => {
    if (native) {
      Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } })
      localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
    }
    localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme, mobileNav }))
    sessionStorage.setItem("pi_room", "weekly")
  }, { native, theme, mobileNav })
  const sends: { message: string; cid: string }[] = []
  let connection!: WebSocketRoute
  const originals: ((data: string) => void)[] = []
  let closed = false
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    if (closed) return
    connection = ws
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type, id, room } = frame
      if (type === "auth") {
        send({
          ...viewerHello, caps: ["err.v5", "sync.v3", "device.token"],
          devices: [{ ...historyGrant, id: "home", name: "Laptop", online: true, platform: "linux" }],
          rooms: [{ enc: 0, id: "weekly", busy: false, accountId: "admin", name: "Weekly report", label: "Weekly report", cwd: "/reports", online: true, deviceId: "home" }],
        })
      } else if (type === "query") {
        send(emptyData(frame))
      } else if (type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        const snapshot = {
          type: "snapshot", room, rev: "initial", seq: 0, busy: false,
          truncated: history?.truncated,
          messages: history?.snapshot() ?? Array.from({ length: 30 }, (_, n) => ({
            role: n % 2 ? "assistant" : "user", content: "Message " + n, timestamp: Date.now() - 60000 + n * 1000,
          })),
        }
        if (history) history.reply(() => send(snapshot), "snapshot")
        else send(snapshot)
      } else if (type === "command") {
        if (["prompt", "follow_up", "steer"].includes(frame.command)) {
          sends.push({ message: frame.args.message, cid: frame.args.cid })
          send({ type: "ack", room, id, ok: true, data: { disposition: "queued" } })
          return
        }
        if (frame.command === "get_image") {
          const { entryId, blockIndex } = frame.args
          originals.push(data => send({ type: "ack", room, id, ok: true,
            data: { entryId, blockIndex, data, mimeType: "image/png" } }))
          return
        }
        if (frame.command === "get_entries" && history) {
          const data = history.read(frame.args)
          history.reply(() => send({ type: "ack", room, id, ok: true, data }))
        } else send({ type: "ack", room, id, ok: true, data: { settings: {}, available: [] } })
      } else if (type === "ping") send({ type: "pong" })
    })
  })
  await page.goto("/")
  if (!restore) {
    await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer")
    await page.getByRole("button", { name: "Connect", exact: true }).click()
  }
  await expect(page.locator('[data-pi-row-key="weekly"]').first()).toBeVisible()
  let seq = 0
  return {
    sends,
    originals,
    close: () => { closed = true; return connection.close() },
    replaceHistory: (content: string | object[]) => connection.send(JSON.stringify({
      type: "snapshot", room: "weekly", rev: "replacement", seq: 0, busy: false,
      messages: Array.isArray(content) ? content : [{ role: "assistant", content, timestamp: Date.now() }],
    })),
    event: (event: object) => connection.send(JSON.stringify({ type: "room_event", room: "weekly", rev: "initial", seq: ++seq, event })),
  }
}

async function openConversation(page: Page, theme: "light" | "dark", native: boolean) {
  const host = await connectToList(page, theme, native)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await expect(page.locator(header)).toBeVisible()
  await expect(page.getByText("Message 0", { exact: true })).toBeAttached()
  // Finish the horizontal page entrance before comparing the dock's bounds.
  await page.locator(".pm-session-host").evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished))
  })
  await expect(page.locator("html")).toHaveAttribute("data-pi-platform", native ? "android" : "web")
  return host
}

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

test("timestamps follow the mobile reader after sleep without moving the draft selection or reading position", async ({ page }) => {
  const base = Date.now()
  await page.clock.setFixedTime(base)
  const host = await openConversation(page, "light", false)
  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await editor.fill("Review this input later")
  await editor.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(7, 17))
  const list = page.locator(scroller)
  const ages = list.locator('[data-pi-part="reply-actions"] .pi-tabular')
  await expect(ages.last()).toHaveText("just now")
  await list.dispatchEvent("touchstart")
  await list.evaluate(el => { el.scrollTop = el.scrollHeight / 3 })
  await expect(list.locator('[data-pi-part="transcript"]')).toHaveAttribute("data-pi-stick", "free")
  const reading = () => list.evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect()
    const rows = [...el.querySelectorAll('[data-pi-part="reply-actions"] .pi-tabular')]
    const visible = rows.find(r => {
      const rect = r.getBoundingClientRect()
      return rect.top > top + 72 && rect.bottom < bottom - 32
    })
    const input = document.querySelector<HTMLTextAreaElement>('textarea[data-cw-id="pi-composer-input"]')!
    return {
      top: el.scrollTop, time: visible?.textContent,
      row: visible?.closest('[data-pi-part="turn"]')?.querySelector('[data-pi-part="user-turn"]')?.textContent,
      focused: document.activeElement === input,
      start: input.selectionStart, end: input.selectionEnd, draft: input.value,
    }
  })
  const before = await reading()
  expect(before).toMatchObject({ time: "just now", start: 7, end: 17, focused: true })
  // Simulate the document events fired when a WebView pauses. Only its
  // wall clock moves; the active tab still uses real timers.
  const visible = (shown: boolean) => page.evaluate(on => {
    Object.defineProperties(document, {
      hidden: { configurable: true, value: !on },
      visibilityState: { configurable: true, value: on ? "visible" : "hidden" },
    })
    document.dispatchEvent(new Event("visibilitychange"))
  }, shown)
  await visible(false)
  await page.clock.setFixedTime(base + 6 * 60_000)
  await visible(true)
  // Android deliberately blurs on pause to avoid reserving space for
  // a dismissed keyboard. The draft and its selection must survive.
  await expect.poll(reading).toEqual({ ...before, time: "6m ago", focused: false })
  await list.evaluate(el => { el.scrollTop = 0 })
  await expect(ages.first()).toHaveText("6m ago")
  await expect(editor).toHaveValue("Review this input later")
  await editor.focus()
  await page.keyboard.insertText("the report")
  await expect(editor).toHaveValue("Review the report later")
  expect(host.sends).toHaveLength(0)
})

test("a fresh running turn and reconnect countdown start at the actual time after idle", async ({ page }) => {
  const base = Date.now()
  await page.clock.setFixedTime(base)
  const host = await openConversation(page, "light", true)
  const timestamp = base + 360_000
  await page.clock.setFixedTime(timestamp)
  host.event({ type: "message_end", message: { role: "user", timestamp, content: "Start now" } })
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { role: "assistant", timestamp, content: [], provider: "local", model: "test" } })
  host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "thinking_start" } })
  host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "thinking_delta", delta: "Review" } })
  const timer = page.locator(scroller + ' [data-pi-part="receipt"] .pi-tabular').last()
  await expect(timer).toHaveText("0s")
  const thought = page.locator(scroller + ' [data-pi-part="thinking"]')
  await expect(thought).toBeVisible()
  await expect(thought.locator(".pi-tabular")).toHaveCount(0)
  await page.clock.setFixedTime(timestamp + 3_000)
  await expect(timer).toHaveText("3s")
  await expect(thought.locator(".pi-tabular")).toHaveText("3s")
  host.event({ type: "message_end", message: { role: "assistant", timestamp, content: "Done", stopReason: "stop" } })
  host.event({ type: "agent_end" })
  await expect(timer).toHaveCount(0)
  await page.clock.setFixedTime(timestamp + 600_000)
  await host.close()
  const status = page.locator(".pm-session-host [data-pi-status-line]")
  await expect(status).toHaveAttribute("data-pi-status-line", /^(waiting|reconnecting)$/)
  await page.clock.setFixedTime(timestamp + 631_000)
  await expect(status).toHaveAttribute("data-pi-status-line", "offline")
  await expect(status.getByRole("link", { name: "Reconnect now" })).toBeVisible()
})

test("a retried question keeps its first attempt open and moves Regenerate to the latest answer", async ({ page }) => {
  const host = await openConversation(page, "light", true)
  const list = page.locator(scroller)
  // An error offers a text link. A successful answer has a toolbar button.
  const action = { name: "Regenerate", exact: true }
  const retry = list.getByRole("link", action).or(list.getByRole("button", action))
  const draft = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await draft.fill("Unsent draft")
  const stamp = Date.now() - 12_000
  const question = (at: number) => host.event({
    type: "message_end", message: { role: "user", timestamp: stamp + at, content: "Recheck the plan" },
  })
  const reply = { role: "assistant", provider: "local", model: "test" }
  question(0)
  host.event({ type: "message_end", message: {
    ...reply, timestamp: stamp + 1_000, stopReason: "error", errorMessage: "Request interrupted", content: "First partial answer",
  } })
  await expect(list.getByText("First partial answer", { exact: true })).toBeVisible()
  await expect(retry).toHaveCount(1)

  question(2_000)
  host.event({ type: "agent_start" })
  const message = { ...reply, timestamp: stamp + 5_000 }
  host.event({ type: "message_start", message: { ...message, content: [] } })
  const attempts = list.locator('[data-pi-part="retried-attempts"]')
  await attempts.getByRole("button", { name: /Previous attempt failed, retrying/ }).click()
  await expect(attempts.getByText("First partial answer", { exact: true })).toBeVisible()
  await expect(retry).toHaveCount(0)
  const delta = (event: object) => host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...event } })
  delta({ type: "text_start" })
  delta({ type: "text_delta", delta: "Preliminary" })
  await expect(list.getByText("Preliminary", { exact: true })).toBeVisible()
  host.event({ type: "message_end", message: { ...message, content: "Corrected answer", stopReason: "stop" } })
  host.event({ type: "agent_end" })
  const turn = list.locator('[data-pi-part="turn"]').filter({ hasText: "Corrected answer" })
  await expect(attempts.getByRole("button", { name: /Previous attempt failed, retried/ })).toHaveAttribute("aria-expanded", "true")
  await expect(list.getByText("Preliminary", { exact: true })).toHaveCount(0)
  await expect(attempts.getByText("First partial answer", { exact: true })).toBeVisible()
  await expect(turn.getByText("Worked for 3s", { exact: true })).toBeVisible()
  await expect(turn.getByRole("button", { name: "Regenerate" })).toBeVisible()

  // Repeating a successful question must create a separate turn.
  question(6_000)
  host.event({ type: "message_end", message: { ...reply, timestamp: stamp + 8_000, content: "Another answer", stopReason: "stop" } })
  await expect(list.getByText("Another answer", { exact: true })).toBeVisible()
  await expect(list.getByText("Recheck the plan", { exact: true })).toHaveCount(2)
  await expect(attempts.getByText("First partial answer", { exact: true })).toBeVisible()
  await expect(turn.getByRole("button", { name: "Regenerate" })).toHaveCount(0)
  await expect(retry).toHaveCount(1)
  await expect(draft).toHaveValue("Unsent draft")
  expect(host.sends).toEqual([])
})


test("live subagents stay on the running question before and after the first fragment", async ({ page }) => {
  const host = await openConversation(page, "light", true)
  const start = Date.now()
  const list = page.locator(scroller)
  const active = list.locator('[data-pi-part="turn"]').filter({ hasText: "Compare files" })
  const agents = list.locator('[data-pi-part="subagent"]')
  const worker = { id: "review", name: "Reviewer", task: "Read changes", startedAt: start, status: "running" }
  host.event({ type: "message_end", message: { role: "user", timestamp: start, content: "Compare files" } })
  host.event({ type: "agent_start" })
  host.event({ type: "agent_state", agents: [worker] })
  await expect(agents).toHaveCount(1)
  await expect(active.getByText("Read changes")).toBeVisible()
  const message = { role: "assistant", timestamp: start + 1000, provider: "local", model: "test" }
  host.event({ type: "message_start", message: { ...message, content: [] } })
  host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "text_start" } })
  host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "text_delta", delta: "Looking" } })
  await expect(active.getByText("Looking", { exact: true })).toBeVisible()
  await expect(agents).toHaveCount(1)
  await expect(active.locator('[data-pi-part="assistant"] [data-pi-part="subagent"]')).toHaveText(/Read changes/)
  host.event({ type: "agent_state", agents: [{ ...worker, task: "Write summary" }] })
  await expect(agents).toHaveText(/Write summary/)
  host.event({ type: "message_end", message: { ...message, content: "Files match", stopReason: "stop" } })
  host.event({ type: "agent_end" })
  await expect(active.getByText("Files match", { exact: true })).toBeVisible()
  await expect(agents).toHaveCount(0)
  expect(host.sends).toEqual([])
})

test("late clipboard confirmations belong to the original reply and code only", async ({ page }) => {
  const host = await openConversation(page, "light", false)
  await page.evaluate(() => {
    const writes: string[] = []
    const pending = Promise.withResolvers<void>()
    Reflect.set(window, "testCopy", { writes, finish: pending.resolve })
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText(text: string) {
        writes.push(text)
        return pending.promise
      },
    } })
  })
  const writes = () => page.evaluate(() => Reflect.get(window, "testCopy").writes as string[])
  const replace = async (answer: string) => {
    host.replaceHistory([
      { role: "user", timestamp: 1700000000000, content: "Current version" },
      { role: "assistant", timestamp: 1700000001000, content: answer + "\n\n```text\nCode " + answer + "\n```" },
    ])
    await expect(page.getByText(answer, { exact: true })).toBeVisible()
  }
  const transcript = page.locator(scroller + ' [data-pi-part="transcript"]')
  const reply = transcript.getByRole("button", { name: "Copy reply", exact: true })
  const code = transcript.getByRole("button", { name: "Copy code", exact: true })
  await replace("Before")
  await reply.click()
  await code.click()
  await expect.poll(writes).toEqual(["Before\n\n```text\nCode Before\n```", "Code Before"])
  await replace("After")
  await page.evaluate(async () => {
    Reflect.get(window, "testCopy").finish()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  // Inspect immediately. Polling until the feedback clears could mask a
  // success indicator that was briefly applied to the wrong content.
  expect(await transcript.getByRole("button", { name: "Copied", exact: true }).count()).toBe(0)
  await reply.click()
  await expect(transcript.locator('[data-cw-id="pi-reply-copy"]')).toHaveAttribute("data-copied", "true")
  await code.click()
  await expect(transcript.locator('[data-pi-part="code-head"]').getByRole("button", { name: "Copied" })).toBeVisible()
  await expect.poll(async () => (await writes()).slice(2)).toEqual(["After\n\n```text\nCode After\n```", "Code After"])
  await replace("Newest")
  expect(await transcript.getByRole("button", { name: "Copied", exact: true }).count()).toBe(0)
  expect(host.sends).toEqual([])
})

test("a replacement history cannot inherit the last live thinking duration from the same slot", async ({ page }) => {
  const stamp = Date.now()
  await page.clock.setFixedTime(stamp)
  const host = await connectToList(page, "light", true, "list", historyFixture(1, 1))
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await expect(page.getByText("Record 0", { exact: true })).toBeVisible()
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { role: "assistant", timestamp: stamp, content: [] } })
  host.event({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } })
  host.event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Current progress" } })
  const thought = page.locator(scroller + ' [data-pi-part="thinking"]')
  await expect(thought).toBeVisible()
  await page.clock.setFixedTime(stamp + 5000)
  await expect(thought.locator(".pi-tabular")).toHaveText("5s")
  const answer = (text: string, timestamp: number) => ({
    role: "assistant", timestamp, stopReason: "stop",
    content: [{ type: "thinking", thinking: text + " progress" }, { type: "text", text }],
  })
  host.event({ type: "message_end", message: answer("Current", stamp) })
  host.event({ type: "agent_end" })
  await expect(thought).toContainText("5s")
  await expect(page.getByText("Current", { exact: true })).toBeVisible()
  host.replaceHistory([
    { role: "user", content: "Another branch", timestamp: stamp - 31000 },
    answer("Restored", stamp - 30000),
  ])
  await expect(page.getByText("Restored", { exact: true })).toBeVisible()
  await expect(thought).toContainText("Thought")
  await expect(thought).not.toContainText("5s")
})

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQYV2NgYAAAAAMAASsJTYQAAAAASUVORK5CYII="
function imageEntry(text: string, omitted: boolean) {
  return { role: "user", timestamp: 1700000000000, content: [
    { type: "text", text },
    { type: "image", mimeType: "image/png", entryId: "photo", blockIndex: 1,
      ...(omitted ? { omitted: true, omittedBytes: 240000 } : { data: pixel }) },
  ] }
}

async function openImageChat(page: Page, omitted: boolean) {
  const history = historyFixture(0, 0)
  history.snapshot = () => [imageEntry("First image", omitted)]
  const host = await connectToList(page, "light", true, "list", history)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await expect(page.getByText("First image", { exact: true })).toBeVisible()
  return host
}

test("replacing history dismisses an open image from the previous branch", async ({ page }) => {
  const host = await openImageChat(page, false)
  await page.getByRole("button", { name: "View image", exact: true }).click()
  const image = page.locator('[data-pi-part="lightbox-image"]')
  await expect(image).toBeVisible()
  host.replaceHistory("Different branch")
  await expect(image).toHaveCount(0)
  await expect(page.getByText("Different branch", { exact: true })).toBeVisible()
  expect(host.sends).toEqual([])
})

test("a delayed original cannot fill the same image slot on a new branch", async ({ page }) => {
  const host = await openImageChat(page, true)
  const load = page.getByText("Load original", { exact: true })
  const open = page.locator('[data-pi-part="image-open"]')
  await load.click()
  await expect.poll(() => host.originals.length).toBe(1)
  host.replaceHistory([imageEntry("Another image", true)])
  await expect(page.getByText("Another image", { exact: true })).toBeVisible()
  await expect(load).toBeVisible()
  await load.click()
  await expect.poll(() => host.originals.length).toBe(2)
  host.originals[0](pixel)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(open).toHaveCount(0)
  host.originals[1](pixel)
  await expect(open).toHaveCount(1)
  expect(host.sends).toEqual([])
})

for (const native of [true, false]) {
  test(`${native ? "Android" : "web"} terminal keeps a reader's line and follows again at the end`, async ({ page }) => {
    const host = await openConversation(page, "light", native)
    const card = page.locator('[data-pi-part="transcript"] [data-pi-part="terminal-card"]').last()
    const panel = card.locator('[data-pi-part="terminal-output"]')
    const send = (delta: string) => host.event({ type: "bash_execution_update", delta })
    const bottom = () => panel.evaluate(el => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))
    const text = Array.from({ length: 1200 }, (_, i) => "Step " + (i + 1) + " 🍵").join("\n") + "\n"
    send(text)
    const toggle = card.locator("button[aria-expanded]").first()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.click()
    await expect(panel).toContainText("Step 1200")
    await expect.poll(bottom).toBeLessThanOrEqual(1)
    const read = await panel.evaluate(async el => {
      el.scrollTop = 240
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return el.scrollTop
    })
    expect(read).toBeGreaterThan(0)
    send("Still reading\n")
    await expect(panel).toContainText("Still reading")
    expect(await panel.evaluate(el => el.scrollTop)).toBe(read)
    expect(await panel.locator("*").count()).toBeLessThan(32)
    expect(await panel.innerText()).toBe(text + "Still reading")
    await panel.evaluate(async el => {
      el.scrollTop = el.scrollHeight
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    send("Following again\n")
    await expect(panel).toContainText("Following again")
    await expect.poll(bottom).toBeLessThanOrEqual(1)
    await toggle.click()
    await expect(panel).toHaveCount(0)
    send("After closing\n")
    await toggle.click()
    await expect(panel).toContainText("After closing")
    await expect.poll(bottom).toBeLessThanOrEqual(1)
    expect(host.sends).toEqual([])
  })
}

test("returning to the command log catches up a running timer and a finished result stays fixed", async ({ page }) => {
  const base = Date.now()
  await page.clock.setFixedTime(base)
  const host = await openConversation(page, "dark", true)
  const pane = page.locator('[data-pi-part="terminal-pane"]:visible')
  const open = async () => {
    await page.locator('[data-cw-id="pi-phone-pane-trigger"]:visible').click()
    await page.getByText("Terminal", { exact: true }).first().click()
    await expect(pane).toBeVisible()
  }
  await open()
  await expect(pane).toHaveAttribute("data-empty", "")
  const startedAt = base + 120_000
  await page.clock.setFixedTime(startedAt)
  const tool = { toolName: "bash", toolCallId: "sample", args: { command: "demo command" } }
  host.event({ type: "agent_start" })
  host.event({ type: "tool_execution_start", startedAt, ...tool })
  const card = pane.locator('[data-pi-part="terminal-card"]')
  await expect(card).toContainText("demo command")
  await expect(card).toContainText("0s")
  await page.clock.setFixedTime(startedAt + 3_000)
  await expect(card).toContainText("3s")
  await page.getByRole("button", { name: "Back", exact: true }).first().click()
  await expect(pane).toHaveCount(0)
  await page.clock.setFixedTime(startedAt + 65_000)
  await open()
  await expect(card).toContainText("1m 5s")
  host.event({ type: "tool_execution_end", ...tool, startedAt, endedAt: startedAt + 65_000, isError: false,
    result: { content: [{ type: "text", text: "Demo ready" }] },
  })
  host.event({ type: "agent_end" })
  await expect(card).toHaveAttribute("data-state", "succeeded")
  await page.clock.setFixedTime(startedAt + 70_000)
  await page.evaluate(() => dispatchEvent(new Event("pageshow")))
  await expect(card).toContainText("1m 5s")
  expect(host.sends).toHaveLength(0)
})

test("the phone panels menu follows keyboard input and counts changes made while open or closed", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  const host = await openConversation(page, "light", false)
  const write = (id: string, content: string) => {
    const timestamp = Date.now()
    host.event({ type: "message_end", message: {
      role: "assistant", timestamp, stopReason: "toolUse",
      content: [{ type: "toolCall", name: "write", id, arguments: { path: id + ".txt", content } }],
    } })
    host.event({ type: "message_end", message: {
      role: "toolResult", timestamp: timestamp + 1, toolName: "write", toolCallId: id, content: "Saved",
    } })
  }
  const trigger = page.locator('[data-cw-id="pi-phone-pane-trigger"]:visible')
  const menu = page.getByRole("menu", { name: "Panels & tools" })
  const items = menu.getByRole("menuitem")
  const changes = menu.getByRole("menuitem", { name: /Changes/ })
  write("first", "one\ntwo")
  await trigger.click()
  await expect(changes).toContainText("+2 −0")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(items.last()).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("End")
  await page.keyboard.press("ArrowUp")
  await expect(changes).toBeFocused()
  write("second", "three")
  await expect(changes).toContainText("+3 −0")
  await expect(changes).toBeFocused()
  await page.keyboard.press("Home")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  write("third", "four\nfive")
  await trigger.press("Enter")
  await expect(changes).toContainText("+5 −0")
  await page.keyboard.press("End")
  await page.keyboard.press("ArrowUp")
  await page.keyboard.press("Enter")
  await expect(page.locator('[data-pi-part="changes-pane"]')).toContainText("third.txt")
})

for (const width of [390, 1440]) {
  test("large changes keep native text, selection, and wrapped row positions at " + width, async ({ page }) => {
    const phone = width === 390
    await page.setViewportSize({ width, height: 844 })
    await page.emulateMedia({ reducedMotion: "reduce" })
    const host = await connectToList(page, "light", false)
    await page.locator('[data-pi-row-key="weekly"]').first().click()
    await expect(page.getByText("Message 0", { exact: true })).toBeAttached()
    const lines = Array.from({ length: 1536 }, (_, i) =>
      i % 37 === 35 ? "" : "row_" + String(i + 1).padStart(4, "0") + (i % 23 ? "" : " repeated 中文".repeat(12)))
    const stamp = Date.now()
    host.event({ type: "message_end", message: {
      role: "assistant", timestamp: stamp, stopReason: "toolUse",
      content: [{ type: "toolCall", name: "edit", id: "large", arguments: { path: "large.ts" } }],
    } })
    host.event({ type: "message_end", message: {
      role: "toolResult", timestamp: stamp + 1, toolName: "edit", toolCallId: "large", content: "Saved",
      details: { patch: "@@ -0,0 +1,1536 @@\n+" + lines.join("\n+") + "\n" },
    } })
    if (phone) {
      await page.locator('[data-cw-id="pi-phone-pane-trigger"]:visible').click()
      const changes = page.getByRole("menuitem", { name: /Changes/ })
      await expect(changes).toContainText("+1536")
      await changes.click()
    } else {
      const changes = page.locator('[data-cw-id="pi-pane-rail-changes"]:visible')
      await expect(changes.locator('[data-pi-part="pane-rail-dot"]')).toBeAttached()
      await changes.click()
    }
    const pane = page.locator('[data-pi-part="changes-pane"]')
    const diff = pane.locator('[data-slot="unified-diff"]')
    const rows = diff.locator('[data-slot="diff-line"]')
    await expect(rows.first()).toContainText("row_0001")
    expect(await rows.count()).toBeLessThan(400)
    await expect(diff).toContainText("row_0801")
    await expect(diff).toContainText("row_1536")
    // Start a native selection spanning multiple segments before scrolling.
    const pick = await diff.evaluate(root => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      const range = new Range()
      while (walker.nextNode()) {
        const node = walker.currentNode
        const text = node.textContent ?? ""
        if (text.includes("row_0797")) range.setStart(node, text.indexOf("row_0797"))
        if (text.includes("row_0907")) {
          range.setEnd(node, text.indexOf("row_0907") + 8)
          break
        }
      }
      const selection = getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      range.startContainer.parentElement?.scrollIntoView({ block: "center" })
      return selection.toString()
    })
    expect(pick).toBe(lines.slice(796, 907).join("\n"))
    const box = pane.locator('[data-slot="diff-file-section"]').locator("..")
    const read = () => box.evaluate(el => ({ y: el.scrollTop, height: el.scrollHeight, selection: getSelection()?.toString() }))
    await box.evaluate(el => { el.scrollTop = el.scrollHeight / 2 })
    const middle = await read()
    expect(middle.y).toBeGreaterThan(0)
    host.event({ type: "agent_start" })
    host.event({ type: "message_start", message: { role: "assistant", id: "more", timestamp: stamp + 2, content: [] } })
    host.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "New unrelated text" } })
    if (!phone) await expect(page.getByText("New unrelated text", { exact: true })).toBeAttached()
    await page.evaluate(async () => { for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame) })
    expect((await read()).selection).toBe(pick)
    await page.evaluate(() => getSelection()?.removeAllRanges())
    await expect(rows.filter({ hasText: "row_0801" })).toHaveCount(1)
    const restored = await read()
    expect(Math.abs(restored.height - middle.height)).toBeLessThanOrEqual(2)
    expect(Math.abs(restored.y - middle.y)).toBeLessThanOrEqual(2)
    await box.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(rows.last()).toContainText("row_1536")
    await expect(rows.last().locator('[data-slot="diff-lineno"]')).toHaveText("1536")
    await expect(rows.last()).toBeInViewport()
    expect(await rows.count()).toBeLessThan(400)
    await box.evaluate(el => { el.scrollTop = 0 })
    await expect(rows.first()).toContainText("row_0001")
    await expect(rows.first()).toBeInViewport()
    // Begin Find inside this pane. On desktop the transcript can also
    // display the same tool result. The scriptable Find API selects the
    // text but does not scroll a nested viewport on its own.
    const found = await diff.evaluate(root => {
      const selection = getSelection()!
      selection.collapse(root, 0)
      if (!Reflect.get(window, "find").call(window, "row_1242", true, false, false)) return false
      if (!root.contains(selection.anchorNode)) return false
      selection.anchorNode?.parentElement?.scrollIntoView({ block: "center" })
      return true
    })
    expect(found).toBe(true)
    await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame) })
    expect((await read()).selection).toBe("row_1242")
    await page.evaluate(() => getSelection()?.removeAllRanges())
    await expect(rows.filter({ hasText: "row_1242" })).toBeInViewport()
  })
}

test("a visible reply advances at its own minute boundary without a navigation event", async ({ page }) => {
  await page.clock.install({ time: Date.now() })
  await openConversation(page, "light", false)
  const last = page.locator(scroller + ' [data-pi-part="reply-actions"] .pi-tabular').last()
  await expect(last).toBeInViewport()
  await expect(last).toHaveText("just now")
  await page.clock.fastForward(34_000)
  await expect(last).toHaveText("1m ago")
  await page.clock.fastForward(60_000)
  await expect(last).toHaveText("2m ago")
})

test("Android reconnect keeps the notice below the controls", async ({ page }) => {
  const relay = await openConversation(page, "dark", true)
  const bar = page.locator(header)
  await expect(bar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  const before = await bar.boundingBox()
  await relay.close()
  const status = page.locator(".pm-session-host [data-pi-status-line]")
  await expect(status).toBeVisible()
  await expect(bar).toHaveCSS("background-color", "rgb(17, 17, 17)")
  expect(await bar.boundingBox()).toEqual(before)
  const banner = await status.boundingBox()
  expect(banner!.y).toBeGreaterThanOrEqual(before!.y + before!.height)
  expect((await page.locator(scroller).boundingBox())!.y).toBeGreaterThanOrEqual(banner!.y + banner!.height)
})

for (const theme of ["dark", "light"] as const) {
  test("Android chat fades under fixed controls and clears at the first message in " + theme, async ({ page }) => {
    await openConversation(page, theme, true)
    const list = page.locator(scroller)
    const fadeStyle = () => page.locator(body).evaluate(el => {
      const s = getComputedStyle(el, "::after")
      return { opacity: Number(s.opacity), bg: s.backgroundColor, pointerEvents: s.pointerEvents }
    })
    const opacity = async () => (await fadeStyle()).opacity
    const scrollTo = (top: number) => list.evaluate((el, y) => { el.scrollTop = y }, top)
    await list.dispatchEvent("touchstart")
    await scrollTo(0)
    await expect.poll(opacity).toBe(0)
    expect((await fadeStyle()).bg).toBe(theme === "dark" ? "rgb(17, 17, 17)" : "rgb(245, 246, 248)")
    const pill = await page.locator(header + " .pm-topbar-heading").evaluate(el => {
      const s = getComputedStyle(el)
      return { borderRadius: s.borderRadius, bg: s.backgroundColor }
    })
    expect(pill.borderRadius).toBe("999px")
    expect(pill.bg).not.toBe("rgba(0, 0, 0, 0)")
    const top = await page.locator(header).boundingBox()
    const first = page.getByText("Message 0", { exact: true })
    expect((await first.boundingBox())!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
    const dockEl = page.locator("[data-pi-dock]")
    const dock = await dockEl.boundingBox()
    expect(dock!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
    expect(dock!.y + dock!.height).toBeLessThanOrEqual(844)
    await expect(dockEl.locator('[data-slot="pi-follow-up-composer"]')).toBeVisible()
    await scrollTo(18)
    await expect.poll(opacity).toBeCloseTo(0.5, 1)
    await scrollTo(36)
    await expect.poll(opacity).toBe(1)
    await scrollTo(46)
    await expect.poll(opacity).toBe(1)
    expect((await first.boundingBox())!.y).toBeLessThan(top!.y + top!.height)
    expect(await page.locator(header).boundingBox()).toEqual(top)
    expect(await dockEl.boundingBox()).toEqual(dock)
    expect((await fadeStyle()).pointerEvents).toBe("none")
    await scrollTo(0)
    await expect.poll(opacity).toBe(0)
    await page.locator("[data-pi-session-more]").click()
    const sessionDialog = page.getByRole("dialog").first()
    await expect(sessionDialog).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(sessionDialog).toBeHidden()
  })
}

for (const native of [false, true]) {
  test((native ? "Android" : "mobile web") + " honors the saved drawer preference in a live chat", async ({ page }) => {
    await connectToList(page, "dark", native, "drawer")
    await page.locator('[data-pi-row-key="weekly"]').first().click()
    const toggle = page.getByRole("button", { name: /Open sidebar/ })
    await toggle.click()
    const sidebar = page.getByRole("dialog", { name: "Sidebar" })
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('[data-pi-row-key="weekly"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(sidebar).toBeHidden()
    await expect(toggle).toBeVisible()
  })
}

const nativeEdgeBridge = (page: Page) => page.addInitScript(() => {
  Object.defineProperty(window, "webkit", { value: { messageHandlers: { bridge: { postMessage() {} } } } })
  localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
})

for (const native of [false, true]) {
  test((native ? "native edge" : "browser") + " Back closes the device menu, actions and drawer before leaving chat", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    if (native) await nativeEdgeBridge(page)
    const back = () => native ? page.evaluate(() => dispatchEvent(new Event("pi:ios-edge-back"))) : page.goBack()
    await connectToList(page, "dark", false, "drawer")
    const row = page.locator('[data-pi-row-key="weekly"]').first()
    await row.click()
    await expect(page.locator(header)).toBeVisible()
    const address = page.url()
    await page.getByRole("button", { name: /Open sidebar/ }).click()
    const drawer = page.getByRole("dialog", { name: "Sidebar" })
    const trigger = drawer.getByRole("button", { name: /Switch device/ })
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await back()
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toBeFocused()
    await row.press("Shift+F10")
    const card = page.locator(".pm-longpress-card")
    await expect(card).toBeVisible()
    await back()
    await expect(card).toHaveCount(0)
    await expect(drawer).toBeVisible()
    await expect(row).toBeFocused()
    await back()
    await expect(drawer).toHaveCount(0)
    await expect(page.locator(header)).toBeVisible()
    await expect(page).toHaveURL(address)
    await back()
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
    await row.press("Shift+F10")
    await expect(card).toBeVisible()
    await back()
    await expect(card).toHaveCount(0)
    await expect(row).toBeFocused()
  })
}

test("native edge Back cancels a pending phone link before its timeout", async ({ page }) => {
  await nativeEdgeBridge(page)
  await connectToList(page, "dark", false)
  await page.goto("/?device=home&session=missing#keep")
  await expect(page.locator('[data-pi-opening="loading"]')).toBeVisible()
  await page.evaluate(() => dispatchEvent(new Event("pi:ios-edge-back")))
  await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
  await expect(page.locator('[data-pi-row-key="weekly"]').first()).toBeVisible()
  await expect(page).toHaveURL(/\?device=home#keep$/)
})

test("a drawer action can hand off to a sheet without leaving extra Back steps", async ({ page }) => {
  await connectToList(page, "light", false, "drawer")
  const row = page.locator('[data-pi-row-key="weekly"]').first()
  await row.click()
  await page.getByRole("button", { name: /Open sidebar/ }).click()
  await row.press("Shift+F10")
  await page.locator(".pm-longpress-card").getByRole("button", { name: "Rename", exact: true }).click()
  const input = page.locator('[data-cw-id="pi-rename-input"]')
  await expect(input).toBeVisible()
  await expect(page.locator(".pm-drawer-layer")).toHaveCount(0)
  await page.goBack()
  await expect(input).toHaveCount(0)
  await expect(page.locator(header)).toBeVisible()
  await page.goBack()
  await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
})

test("Forward cannot leave an invisible drawer blocking the next Back", async ({ page }) => {
  await connectToList(page, "dark", false, "drawer")
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await page.getByRole("button", { name: /Open sidebar/ }).click()
  const drawer = page.getByRole("dialog", { name: "Sidebar" })
  await expect(drawer).toBeVisible()
  await page.goBack()
  await expect(drawer).toHaveCount(0)
  await page.goForward()
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.__piMobileLayer))).toBe(false)
  await expect(page.locator(header)).toBeVisible()
  await page.goBack()
  await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
})

test("Android long-press menu opens on the session list and closes with Escape", async ({ page }) => {
  await connectToList(page, "dark", true)
  const row = page.locator('[data-pi-row-key="weekly"]').first()
  await row.dispatchEvent("contextmenu")
  const card = page.locator('.pm-longpress-card[role="dialog"]')
  await expect(card).toBeVisible()
  await expect(card.getByRole("button", { name: "Pin", exact: true })).toBeVisible()
  await expect(card.getByRole("button", { name: "Archive", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(card).toBeHidden()
})

for (const mode of ["list", "drawer"] as const) {
  test("the " + mode + " action card keeps keyboard focus through updates and closes one layer at a time", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    const host = await connectToList(page, "light", false, mode)
    const row = page.locator('[data-pi-row-key="weekly"]').first()
    const sidebar = page.getByRole("dialog", { name: "Sidebar" })
    if (mode === "drawer") {
      await row.click()
      await page.getByRole("button", { name: /Open sidebar/ }).click()
      await expect(sidebar).toBeVisible()
    }
    await row.press("Shift+F10")
    const card = page.locator(".pm-longpress-card")
    const pin = card.getByRole("button", { name: "Pin", exact: true })
    const last = card.getByRole("button", { name: "Delete", exact: true })
    await expect(pin).toBeFocused()
    await page.keyboard.press("Shift+Tab")
    await expect(last).toBeFocused()
    await page.keyboard.press("Tab")
    await expect(pin).toBeFocused()
    await page.keyboard.press("Tab")
    const rename = card.getByRole("button", { name: "Rename", exact: true })
    await expect(rename).toBeFocused()
    if (mode === "drawer") {
      host.event({ type: "message_end", message: { role: "assistant", content: "Update behind the card", timestamp: Date.now() } })
      await expect(page.getByText("Update behind the card", { exact: true })).toBeAttached()
      await expect(rename).toBeFocused()
    }
    await page.keyboard.press("Escape")
    await expect(card).toHaveCount(0)
    await expect(row).toBeFocused()
    if (mode === "drawer") {
      await expect(sidebar).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(sidebar).toHaveCount(0)
      await expect(page.getByRole("button", { name: /Open sidebar/ })).toBeFocused()
    }
  })
}

test("the phone action card stays inside a resized viewport and its last action remains reachable", async ({ page }) => {
  await connectToList(page, "dark", true)
  const row = page.locator('[data-pi-row-key="weekly"]').first()
  await row.press("Shift+F10")
  const card = page.locator(".pm-longpress-card")
  await expect(card).toBeVisible()
  await page.setViewportSize({ width: 520, height: 260 })
  const bounds = () => card.evaluate(element => {
    const rect = element.getBoundingClientRect()
    return rect.top >= 15 && rect.bottom <= window.innerHeight - 15
  })
  await expect.poll(bounds).toBe(true)
  await page.keyboard.press("Shift+Tab")
  const last = card.getByRole("button", { name: "Delete", exact: true })
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport({ ratio: 0.95 })
  await page.keyboard.press("Escape")
  await expect(card).toHaveCount(0)
  await expect(row).toBeFocused()
})

test("Chromium touch input opens the drawer without taking scrolling away from chat or code", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  const host = await connectToList(page, "dark", false, "drawer")
  await page.locator('[data-pi-row-key="weekly"]').first().tap()
  await expect(page.getByText("Message 29", { exact: true })).toBeInViewport()
  // Synthetic pointer events bypass Chromium's touch-action arbitration.
  // A native swipe can be cancelled by the browser before pointerup.
  const input = await page.context().newCDPSession(page)
  const swipe = async (x: number, y: number, dx: number, dy: number) => {
    const point = (t: number) => [{ x: x + dx * t, y: y + dy * t, id: 1 }]
    await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) })
    for (const t of [.1, .3, .5, .8, 1]) {
      await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(t) })
    }
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  }
  try {
    const drawer = page.getByRole("dialog", { name: "Sidebar" })
    const top = () => page.locator(scroller).evaluate(el => el.scrollTop)
    const start = await top()
    await swipe(16, 250, 0, 140)
    await expect.poll(top).toBeLessThan(start - 20)
    await expect(drawer).toHaveCount(0)
    host.replaceHistory("```\n" + "0123456789".repeat(40) + "\n```")
    const code = page.locator('[data-pi-part="code-block"] div:has(> code)').first()
    await expect(code).toBeInViewport()
    const bounds = (await code.boundingBox())!
    await swipe(bounds.x + bounds.width - 40, bounds.y + bounds.height / 2, -160, 0)
    await expect.poll(() => code.evaluate(el => el.scrollLeft)).toBeGreaterThan(20)
    await expect(drawer).toHaveCount(0)
    await swipe(16, 370, 110, 4)
    await expect(drawer).toBeVisible()
  } finally {
    await input.detach()
  }
})

test("a drawer edge swipe requires one uninterrupted horizontal pointer gesture", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await connectToList(page, "dark", false, "drawer")
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  const shell = page.locator(".pm-mobile-shell")
  const drawer = page.getByRole("dialog", { name: "Sidebar" })
  const pointer = (type: string, x: number, y: number, pointerId = 1) => shell.dispatchEvent(type,
    { pointerType: "touch", pointerId, isPrimary: true, clientX: x, clientY: y })
  await pointer("pointerdown", 16, 125)
  await pointer("pointercancel", 30, 130)
  await pointer("pointerup", 130, 125)
  await expect(drawer).toHaveCount(0)
  await pointer("pointerdown", 16, 125)
  await pointer("pointerup", 130, 125, 2)
  await expect(drawer).toHaveCount(0)
  await pointer("pointerdown", 16, 125)
  await pointer("pointermove", 31, 240)
  await pointer("pointerup", 130, 125)
  await expect(drawer).toHaveCount(0)
  await pointer("pointerdown", 16, 125)
  await pointer("pointerup", 130, 135)
  await expect(drawer).toBeVisible()
})

for (const mode of ["list", "drawer"] as const) {
  test("touch holds in the " + mode + " cancel on scroll and leave keyboard activation working", async ({ page }) => {
    await page.clock.install()
    await page.emulateMedia({ reducedMotion: "reduce" })
    await connectToList(page, "dark", true, mode)
    const row = page.locator('[data-pi-row-key="weekly"]').first()
    const drawer = page.getByRole("dialog", { name: "Sidebar" })
    if (mode === "drawer") {
      await row.click()
      await page.getByRole("button", { name: /Open sidebar/ }).click()
      await expect(drawer).toBeVisible()
    }
    const card = page.locator(".pm-longpress-card")
    const touch = (type: string, y = 120, primary = true) => row.dispatchEvent(type, {
      pointerType: "touch", pointerId: primary ? 1 : 2, isPrimary: primary, clientX: 50, clientY: y,
    })
    for (const cancel of ["pointermove", "pointercancel", "pointerdown"]) {
      await touch("pointerdown")
      await touch(cancel, 160, cancel !== "pointerdown")
      await page.clock.runFor(550)
      await expect(card).toHaveCount(0)
      await touch("pointerup")
    }
    await touch("pointerdown")
    await page.clock.runFor(550)
    await expect(card).toBeVisible()
    // Platforms can omit click after a long press. The next Enter must be
    // a fresh activation, not a suppressed pointer release.
    await touch("pointerup")
    await page.keyboard.press("Escape")
    await expect(row).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(drawer).toHaveCount(0)
    await expect(page.locator(header)).toBeVisible()
  })
}

test("the Android overlay does not change the mobile web conversation", async ({ page }) => {
  await openConversation(page, "light", false)
  const top = await page.locator(header).boundingBox()
  expect((await page.locator(scroller).boundingBox())!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
})

test("reduced motion keeps the Android fade inside the header without animating", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await openConversation(page, "dark", true)
  const top = await page.locator(header).boundingBox()
  for (const offset of [0, 100]) {
    await page.locator(scroller).evaluate((el, y) => { el.scrollTop = y }, offset)
    const mask = await page.locator(body).evaluate(el => {
      const style = getComputedStyle(el, "::after")
      return { height: parseFloat(style.height), opacity: style.opacity, animation: style.animationName, image: style.maskImage }
    })
    expect(mask.height).toBe(top!.height)
    expect(mask.opacity).toBe("1")
    expect(mask.animation).toBe("none")
    expect(mask.image).toContain("linear-gradient")
  }
})

test("in-app reduced motion attribute disables the scroll-linked Android fade", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await openConversation(page, "light", true)
  await page.locator("html").evaluate(el => el.setAttribute("data-pi-reduced-motion", "on"))
  const top = await page.locator(header).boundingBox()
  await page.locator(scroller).evaluate(el => { el.scrollTop = 0 })
  const mask = await page.locator(body).evaluate(el => {
    const style = getComputedStyle(el, "::after")
    return { height: parseFloat(style.height), opacity: style.opacity, animation: style.animationName, image: style.maskImage }
  })
  expect(mask.height).toBe(top!.height)
  expect(mask.opacity).toBe("1")
  expect(mask.animation).toBe("none")
  expect(mask.image).toContain("linear-gradient")
})

test("older WebView fallback keeps a static header fade and pill rounding without scroll-timeline or corner-shape", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await openConversation(page, "dark", true)
  const removed = await page.evaluate(() => {
    let supportsRulesRemoved = 0
    let cornerShapesRemoved = 0
    const walk = (container: CSSStyleSheet | CSSGroupingRule) => {
      const rules = container.cssRules
      for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i]
        if (rule instanceof CSSSupportsRule && rule.conditionText.includes("timeline-scope") && rule.conditionText.includes("animation-range")) {
          if (rule.cssText.includes("--pm-chat-scroll") && rule.cssText.includes("0px 36px")) {
            container.deleteRule(i)
            supportsRulesRemoved += 1
            continue
          }
        }
        if (rule instanceof CSSStyleRule && rule.selectorText.includes(".pm-topbar-heading") && rule.style.getPropertyValue("corner-shape")) {
          rule.style.removeProperty("corner-shape")
          cornerShapesRemoved += 1
        }
        if ("cssRules" in rule && rule instanceof CSSGroupingRule) walk(rule)
      }
    }
    for (const sheet of Array.from(document.styleSheets)) {
      walk(sheet)
    }
    return { supportsRulesRemoved, cornerShapesRemoved }
  })
  expect(removed.supportsRulesRemoved).toBeGreaterThanOrEqual(1)
  const pillRadius = await page.locator(header + " .pm-topbar-heading").evaluate(el => getComputedStyle(el).borderRadius)
  expect(pillRadius).toBe("999px")
  const top = await page.locator(header).boundingBox()
  for (const offset of [0, 18, 100]) {
    await page.locator(scroller).evaluate((el, y) => { el.scrollTop = y }, offset)
    const mask = await page.locator(body).evaluate(el => {
      const style = getComputedStyle(el, "::after")
      return { height: parseFloat(style.height), opacity: style.opacity, animation: style.animationName, image: style.maskImage, pointerEvents: style.pointerEvents }
    })
    expect(mask.height).toBe(top!.height)
    expect(mask.opacity).toBe("1")
    expect(mask.animation).toBe("none")
    expect(mask.image).toContain("linear-gradient")
    expect(mask.pointerEvents).toBe("none")
  }
})


for (const fallback of [false, true]) {
  test((fallback ? "WebView fallback" : "Native textarea sizing") + " keeps a draft, caret and bounded height across phone and desktop", async ({ page }) => {
    if (fallback) await page.addInitScript(() => {
      const supports = CSS.supports.bind(CSS)
      CSS.supports = (property: string, value?: string) => {
        if (property === "field-sizing") return false
        return value === undefined ? supports(property) : supports(property, value)
      }
    })
    await openConversation(page, "light", false)
    const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible').first()
    const height = () => editor.evaluate(node => node.getBoundingClientRect().height)
    const long = "Line of text ".repeat(8) + "\n" + "A long draft. ".repeat(120)
    await editor.fill("Short")
    const one = await height()
    await editor.fill("First\nSecond\nThird")
    await expect.poll(height).toBeGreaterThan(one * 2)
    await editor.fill(long)
    await expect.poll(height).toBe(132)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue(long)
    await page.setViewportSize({ width: 1390, height: 860 })
    await expect(page.locator("[data-pi-sidebar]:visible")).toBeVisible()
    await expect(editor).toHaveValue(long)
    await expect.poll(height).toBe(200)
    await editor.fill("x")
    await expect.poll(height).toBeLessThan(55)
    await editor.fill("A long single line ".repeat(16))
    await expect(page.locator('[data-slot="pi-composer-top"]:visible')).toBeVisible()
    await editor.press("End")
    await editor.press("Z")
    await expect(editor).toHaveValue("A long single line ".repeat(16) + "Z")
    await editor.fill("Brief")
    await expect(page.locator('[data-slot="pi-composer-top"]:visible')).toHaveCount(0)
    await expect(editor).toBeFocused()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator(".pm-list-page:visible, .pm-session-host:visible").first()).toBeVisible()
    if (!(await editor.count())) await page.locator('[data-pi-row-key="weekly"]').first().click()
    await expect(editor).toHaveValue("Brief")
    await expect.poll(height).toBe(one)
  })
}

for (const native of [true, false]) {
  test((native ? "Android" : "Mobile web") + " can read, search and select earlier sections while a report streams", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.name))
    const { event } = await openConversation(page, "light", native)
    const list = page.locator(scroller)
    const reading = () => list.evaluate(async el => {
      // Allow the intersection observer to prepare the visible sections.
      for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame)
      const { top, bottom } = el.getBoundingClientRect()
      const headings = Array.from(el.querySelectorAll("h4"))
      const first = headings.find(node => {
        const rect = node.getBoundingClientRect()
        return rect.top > top + 82 && rect.bottom < bottom - 45
      })
      return {
        gap: el.scrollHeight - el.scrollTop - el.clientHeight,
        title: first?.textContent, y: first?.getBoundingClientRect().top,
        rendered: headings.length,
      }
    })
    const base = { role: "assistant", timestamp: Date.now(), content: [], provider: "local", model: "test" }
    const update = (fields: object) => event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
    event({ type: "agent_start" })
    event({ type: "message_start", message: base })
    update({ type: "text_start" })
    let content = ""
    const append = async (from: number, to: number) => {
      let delta = ""
      for (let i = from; i < to; i++) {
        const n = String(i).padStart(4, "0")
        delta += "### Report " + n + "\n\n**Details " + n + "** The current report was sent. 工作记录已保存。💬\n\n"
      }
      update({ type: "text_delta", delta })
      content += delta
      await expect(list.getByRole("heading", { name: "Report " + String(to - 1).padStart(4, "0") })).toHaveCount(1)
    }
    await append(0, 130)
    await expect.poll(async () => (await reading()).gap).toBeLessThan(3)
    await append(130, 670)
    const tail = await reading()
    expect(tail.gap).toBeLessThan(3)
    expect(tail.rendered).toBeLessThan(100)

    // Only one case has a touch event. Browser find, keyboard and assistive
    // scrolling must also be able to move away from the newest paragraph.
    if (!native) await list.dispatchEvent("touchstart")
    await list.evaluate(el => { el.scrollTop = el.scrollHeight * 0.72 })
    await expect(list.locator('[data-pi-stick="free"]')).toBeAttached()
    const anchor = await reading()
    expect(anchor.title).toBeTruthy()
    const input = page.locator('textarea[data-cw-id="pi-composer-input"]')
    await input.fill("Keep me")
    await append(670, 1050)
    const verifyPosition = async () => {
      const visible = await reading()
      expect(visible.title).toBe(anchor.title)
      expect(Math.abs(visible.y! - anchor.y!)).toBeLessThan(3)
    }
    await verifyPosition()
    content += "Report saved."
    update({ type: "text_end", content })
    event({ type: "message_end", message: { ...base, content: [{ type: "text", text: content }], stopReason: "stop" } })
    event({ type: "agent_end" })
    await expect(list.getByText("Report saved.", { exact: true })).toBeAttached()
    await verifyPosition()
    await expect(input).toHaveValue("Keep me")
    expect(await list.evaluate(el => {
      const all = Array.from(el.textContent!.matchAll(/Report (\d{4})/g), m => Number(m[1]))
      return all.length === 1050 && all.every((n, i) => n === i)
    })).toBe(true)

    const query = "Report 0090"
    expect(await page.evaluate(q => {
      if (!("find" in window) || typeof window.find !== "function" || !window.find(q, true, false, true)) return false
      getSelection()?.anchorNode?.parentElement?.scrollIntoView({ block: "center" })
      return true
    }, query)).toBe(true)
    await reading()
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(query)
    await page.evaluate(() => getSelection()?.removeAllRanges())
    await expect(list.getByRole("heading", { name: query })).toHaveCount(1)
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect.poll(async () => (await reading()).gap).toBeLessThan(3)
    await expect(list.getByText("Report saved.", { exact: true })).toBeInViewport()
    expect(errors).toEqual([])
  })
}

for (const width of [390, 1440]) {
  test("a continuous reply stays pinned when earlier paragraphs change height at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const { event } = await connectToList(page, "light", width === 390)
    await page.locator('[data-pi-row-key="weekly"]').first().click()
    await expect(page.getByText("Message 0", { exact: true })).toBeAttached()
    const list = page.locator('[data-pi-part="transcript"]:visible').first()
    await expect(list).toHaveAttribute("data-pi-stick", "bottom")
    const lostPin = await list.evaluateHandle(el => {
      let detached = false
      const observer = new MutationObserver(() => {
        if (el.getAttribute("data-pi-stick") === "free") detached = true
      })
      observer.observe(el, { attributes: true, attributeFilter: ["data-pi-stick"] })
      return () => { observer.disconnect(); return detached }
    })
    const base = { role: "assistant", timestamp: Date.now(), content: [], provider: "local", model: "test" }
    const update = (fields: object) => event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
    event({ type: "agent_start" })
    event({ type: "message_start", message: base })
    update({ type: "text_start" })
    let content = ""
    for (let i = 0; i < 32; i++) {
      const delta = Array.from({ length: 24 }, (_, j) =>
        "**Line " + (i * 24 + j) + "**. This report covers the current project and its next steps. 工作进度已更新。\n\n").join("")
      content += delta
      update({ type: "text_delta", delta })
      // Synchronize to the actual render, not to the speed of the test server.
      await page.waitForFunction(n => document.body.textContent?.includes("Line " + n), i * 24 + 23)
    }
    content += "Ready to review."
    update({ type: "text_end", content })
    event({ type: "message_end", message: { ...base, content: [{ type: "text", text: content }], stopReason: "stop" } })
    event({ type: "agent_end" })
    await expect(list.getByText("Ready to review.", { exact: true })).toBeInViewport()
    expect(await lostPin.evaluate(read => read())).toBe(false)
    await lostPin.dispose()
    const numbers = await list.evaluate(el => Array.from(el.textContent!.matchAll(/Line (\d+)/g), m => Number(m[1])))
    expect(numbers).toHaveLength(768)
    expect(numbers.every((n, i) => n === i)).toBe(true)
  })
}

type HistoryRequest = {
  view: string
  sessionId: string
  limit: number
  branchRevision?: string
  afterEntryId?: string
  tail?: { kind: string; timestamp?: number; text: string }[]
  beforeEntryId?: string
  head?: { kind: string; timestamp?: number; text: string }[]
}

function historyFixture(count: number, initial: number, options: { largeTools?: "output" | "stderr"; staleOnce?: boolean; missingOnce?: boolean; hold?: boolean; holdRefresh?: boolean } = {}) {
  const calls: HistoryRequest[] = []
  const entries: { type: "message"; id: string; parentId: string | null; message: { timestamp: number; role: string; content: unknown } }[] = []
  const add = (item: { role: string; content: unknown; toolName?: string; toolCallId?: string; details?: { stderr: string } }) => {
    const index = entries.length
    entries.push({
      id: "m" + index, parentId: entries.at(-1)?.id ?? null, type: "message",
      message: { ...item, timestamp: 1700000000000 + index * 1000 },
    })
  }
  for (let i = 0; i < count; i++) {
    add({ role: "user", content: "Record " + i })
    if (options.largeTools) {
      const stderr = options.largeTools === "stderr"
      const toolName = stderr ? "bash" : "read"
      const toolCallId = toolName + "-" + i
      const payload = "a".repeat(130 * 1024)
      add({ role: "assistant", content: [
        { type: "text", text: "Note " + i },
        { type: "toolCall", name: toolName, id: toolCallId, arguments: { path: "note-" + i + ".md" } },
      ] })
      add({ role: "toolResult", toolName, toolCallId, content: stderr ? "ok" : payload,
        ...(stderr && { details: { stderr: payload } }) })
    }
  }
  let subscriptions = 0
  const held: (() => void)[] = []
  return {
    calls,
    reply(send: () => void, kind: "read" | "snapshot" = "read") {
      const pause = kind === "read" ? options.hold : options.holdRefresh && subscriptions > 1
      if (pause) held.push(send)
      else send()
    },
    release() { held.shift()?.() },
    drop() { held.shift() },
    append(item: { role: string; content: unknown }) {
      add(item)
      return entries.at(-1)!.message
    },
    get truncated() { return initial < count || !!options.missingOnce && subscriptions === 0 },
    subscriptions: () => subscriptions,
    snapshot: () => {
      subscriptions++
      if (subscriptions === 1 && options.missingOnce) return []
      return entries.slice(-initial * (options.largeTools ? 3 : 1)).map(e => e.message)
    },
    read(args: HistoryRequest) {
      calls.push(args)
      const branchRevision = "bc".repeat(16)
      if (args.view === "newer") {
        const at = entries.findIndex(e => args.afterEntryId ? e.id === args.afterEntryId : e.message.timestamp === args.tail?.at(-1)?.timestamp)
        if (at < 0) return null
        const rows = entries.slice(at + 1, at + 1 + Math.min(16, args.limit))
        const reachedLeaf = at + 1 + rows.length === entries.length
        return {
          view: "newer", branchRevision, sessionId: "weekly", afterEntryId: entries[at].id,
          leafId: entries.at(-1)?.id, newestEntryId: rows.at(-1)?.id ?? null, entries: rows, reachedLeaf, limited: !reachedLeaf,
        }
      }
      const stop = entries.findIndex(e => args.beforeEntryId ? e.id === args.beforeEntryId : e.message.timestamp === args.head?.[0].timestamp)
      if (stop < 0) return null
      const anchor = entries[stop]
      const size = options.largeTools ? 3 * Math.floor(args.limit / 2) : entries.length > count ? 16 : args.limit
      const start = Math.max(0, stop - size)
      const rows = entries.slice(start, stop)
      return {
        view: "history", branchRevision, sessionId: "weekly", beforeEntryId: anchor.id, oldestEntryId: rows[0]?.id ?? null,
        anchorParentId: options.staleOnce && calls.length === 1 ? "different-parent" : anchor.parentId,
        entries: rows, limited: start > 0, reachedRoot: start === 0,
      }
    },
  }
}

async function readHistory(page: Page, history: ReturnType<typeof historyFixture>, latest: number, native = true) {
  const host = await connectToList(page, "light", native, "list", history)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  const list = page.locator(scroller)
  await expect(list.getByText("Record " + latest, { exact: true })).toBeAttached()
  await page.locator(".pm-session-host").evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished))
  })
  const move = async (tail = false) => {
    await list.dispatchEvent("touchstart")
    await list.evaluate((el, end) => { el.scrollTop = end ? el.scrollHeight : 0 }, tail)
  }
  const measure = () => list.evaluate(async el => {
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
    const rows = Array.from(el.querySelectorAll('[data-pi-part="user-turn"]'))
    const id = (row?: Element) => Number(row?.textContent?.match(/Record (\d+)/)?.[1])
    return {
      count: rows.length, first: id(rows[0]), last: id(rows.at(-1)),
      gap: el.scrollHeight - el.scrollTop - el.clientHeight,
    }
  })
  await move()
  const load = list.getByText("Load", { exact: true })
  return { list, move, measure, load, host }
}

test("earlier history keeps the reading position, uses local rows first, and only mounts one page", async ({ page }) => {
  const history = historyFixture(880, 500)
  const { list, move, measure, load } = await readHistory(page, history, 879)
  expect(await measure()).toMatchObject({ first: 580, last: 879, count: 300 })
  await expect(load).toHaveCount(0)
  await list.getByText("Show 200 earlier messages").click()
  await move()
  const before = await measure()
  expect(before.first).toBe(380)
  const anchor = list.getByText("Record 380", { exact: true })
  const y = (await anchor.boundingBox())!.y
  expect(history.calls).toEqual([])
  await load.click()
  await expect(list.getByText("Record 320", { exact: true })).toBeAttached()
  const older = await measure()
  expect(older.first).toBe(320)
  expect(Math.abs((await anchor.boundingBox())!.y - y)).toBeLessThan(3)
  expect(older.count).toBeLessThanOrEqual(336)
  expect(history.calls).toHaveLength(1)
  expect(history.calls[0]).toMatchObject({ view: "history", sessionId: "weekly", limit: 60 })
  expect(history.calls[0].head?.[0]).toEqual({ kind: "user", text: "Record 380", timestamp: 1700000380000 })
  await move()
  await load.click()
  await expect(list.getByText("Record 260", { exact: true })).toBeAttached()
  expect(history.calls[1]).toEqual({ view: "history", sessionId: "weekly", limit: 60, beforeEntryId: "m320", branchRevision: "bc".repeat(16) })
  await move(true)
  await list.getByText(/^Show \d+ newer messages/).click()
  expect((await measure()).last).toBe(879)
  await move()
  await list.getByText(/^Show \d+ earlier messages/).click()
  await page.getByRole("button", { name: "Scroll to bottom" }).first().click()
  const latest = await measure()
  expect(latest.last).toBe(879)
  expect(latest.gap).toBeLessThan(3)
  expect(history.calls).toHaveLength(2)
})

for (const largeTools of ["output", "stderr"] as const) {
  test("earlier history is recoverable after a complete snapshot evicts large tool " + largeTools + " locally", async ({ page }) => {
    const history = historyFixture(36, 36, { largeTools })
    const { list, measure, load, move } = await readHistory(page, history, 35)
    const collected = new Set<number>()
    for (let i = 0; i < 12; i++) {
      const position = await measure()
      for (let row = position.first; row <= position.last; row++) collected.add(row)
      if (position.first === 0) break
      await move()
      const earlier = list.getByText(/^Show \d+ earlier/)
      if (await earlier.count()) await earlier.click()
      else await load.click()
    }
    await expect(list.getByText("Reached the beginning of the session")).toBeVisible()
    expect(collected.size).toBe(36)
    expect(history.calls.length).toBeGreaterThan(0)
  })
}

test("two turns reusing a tool ID show their own result, including an early result", async ({ page }) => {
  const call = (path: string) => ({ role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path } }] })
  const result = (content: string) => ({ role: "toolResult", toolCallId: "call_1", toolName: "read", truncated: true, content })
  const history = historyFixture(0, 0)
  history.snapshot = () => [
    { role: "user", content: "First check" }, call("first.md"), result("First excerpt"),
    { role: "user", content: "Second check" }, result("Second excerpt"), call("second.md"),
    { role: "user", content: "Third check" }, call("third.md"),
  ].map((message, index) => ({ ...message, timestamp: 1700000000000 + 1000 * index }))
  const host = await connectToList(page, "light", true, "list", history)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await expect(page.getByText("Third check", { exact: true })).toBeVisible()
  const partial = page.locator('[data-pi-part="partial-tool"]')
  await expect(partial).toHaveCount(2)
  for (const [i, text] of ["First excerpt", "Second excerpt"].entries()) {
    const card = partial.nth(i)
    await card.getByRole("button").first().click()
    await expect(card.getByText(text, { exact: true })).toBeVisible()
  }
  expect(host.sends).toEqual([])
})

test("a mismatched history page is discarded and a refresh requests a new snapshot without sending the draft", async ({ page }) => {
  const history = historyFixture(50, 25, { staleOnce: true })
  const { list, measure, load, host } = await readHistory(page, history, 49)
  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await editor.fill("Keep this for later")
  const subscriptions = history.subscriptions()
  await load.click()
  await expect(list.getByText(/Earlier messages no longer match/)).toBeVisible()
  expect(await measure()).toMatchObject({ first: 25, count: 25 })
  await list.getByText("Refresh", { exact: true }).click()
  await expect.poll(history.subscriptions).toBeGreaterThan(subscriptions)
  await expect(load).toBeVisible()
  expect(history.calls).toHaveLength(1)
  await expect(editor).toHaveValue("Keep this for later")
  expect(host.sends).toEqual([])
  await load.click()
  await expect(list.getByText("Record 0", { exact: true })).toBeAttached()
  expect(await measure()).toMatchObject({ first: 0, last: 49, count: 50 })
  expect(history.calls).toHaveLength(2)
})

test("a fast Load after a delayed refresh keeps its anchor until the older page arrives", async ({ page }) => {
  const history = historyFixture(50, 25, { staleOnce: true, hold: true, holdRefresh: true })
  const { list, load, host, measure } = await readHistory(page, history, 49)
  const transcript = list.locator('[data-pi-part="transcript"]')
  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await editor.fill("Keep this for later")
  await expect(transcript).toHaveAttribute("data-pi-stick", "free")
  await load.click()
  await expect.poll(() => history.calls.length).toBe(1)
  history.release()
  await list.getByText("Refresh", { exact: true }).click()
  await expect.poll(history.subscriptions).toBe(2)
  await expect(load).toHaveCount(0)
  history.release()
  await expect(load).toBeAttached()
  await expect(transcript).toHaveAttribute("data-pi-stick", "bottom")
  const anchor = list.locator('[data-pi-part="user-turn"]').filter({ hasText: "Record 25" })
  // Scroll and activate in one task before the queued scroll event reports
  // leaving the tail. Hold the reply until that report has committed.
  const top = await load.evaluate(link => {
    const action = link as HTMLElement
    const scroller = action.closest<HTMLElement>("[data-pi-scroller]")!
    scroller.scrollTop = 0
    const y = scroller.querySelector('[data-pi-part="user-turn"]')!.getBoundingClientRect().top
    action.click()
    return y
  })
  await expect.poll(() => history.calls.length).toBe(2)
  await expect(transcript).toHaveAttribute("data-pi-stick", "free")
  await expect(list.getByText("Loading earlier messages…")).toBeVisible()
  history.release()
  await expect(list.getByText("Record 0", { exact: true })).toBeAttached()
  expect(await measure()).toMatchObject({ first: 0, last: 49, count: 50 })
  expect(Math.abs((await anchor.boundingBox())!.y - top)).toBeLessThan(3)
  await expect(editor).toHaveValue("Keep this for later")
  expect(host.sends).toEqual([])
})

test("reversing a pending history read honors the newer direction even if the earlier reply arrives first", async ({ page }) => {
  const history = historyFixture(400, 25, { hold: true })
  const { list, measure, load, move, host } = await readHistory(page, history, 399)
  // Page past the initial snapshot so both directions need a computer read.
  for (let n = 1; n <= 6; n++) {
    await move()
    await load.click()
    await expect.poll(() => history.calls.length).toBe(n)
    history.release()
    await expect(list.getByText("Record " + (375 - n * 60), { exact: true })).toBeAttached()
  }
  expect(await measure()).toMatchObject({ first: 15, last: 350, count: 336 })
  await move()
  await load.click()
  await expect.poll(() => history.calls.length).toBe(7)
  await expect(list.getByText("Loading earlier messages…")).toBeVisible()
  await move(true)
  await list.getByText("Load newer messages", { exact: true }).click()
  await expect.poll(() => history.calls.at(-1)?.view).toBe("newer")
  expect(history.calls.at(-1)?.afterEntryId).toBe("m350")
  history.release()
  host.event({ type: "message_end", message: history.append({ role: "user", content: "Record 400" }) })
  await expect(list.locator('[data-pi-part="transcript"]')).toHaveAttribute("data-pi-new-count", "1")
  await expect(list.getByText("Loading newer messages…")).toBeVisible()
  expect(await measure()).toMatchObject({ first: 15, last: 350, count: 336 })
  history.release()
  await expect(list.getByText("Record 366", { exact: true })).toBeAttached()
  expect(await measure()).toMatchObject({ first: 31, last: 366, count: 336 })
  expect(history.calls).toHaveLength(8)
})

test("Refresh gives feedback, ignores duplicate taps and offers another try after a lost snapshot", async ({ page }) => {
  await page.clock.install()
  const history = historyFixture(2, 2, { missingOnce: true, holdRefresh: true })
  const host = await connectToList(page, "light", true, "list", history)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  const list = page.locator(scroller)
  const refresh = list.getByText("Refresh", { exact: true })
  await refresh.tap({ trial: true })
  const box = (await refresh.boundingBox())!
  const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
  await tap()
  await expect.poll(history.subscriptions).toBe(2)
  history.drop()
  await page.clock.fastForward(2000)
  // Repeat the tap at the same screen position on a slow connection.
  await tap()
  await page.evaluate(() => new Promise(requestAnimationFrame))
  expect(history.subscriptions()).toBe(2)
  await expect(list.getByText("Refreshing…", { exact: true })).toBeVisible()
  await expect(refresh).toHaveCount(0)
  await page.clock.fastForward(8100)
  await expect(refresh).toBeVisible()
  expect(history.subscriptions()).toBe(2)
  await refresh.click()
  await expect.poll(history.subscriptions).toBe(3)
  history.release()
  await expect(list.getByText("Record 1", { exact: true })).toBeVisible()
  await page.clock.fastForward(10_100)
  await expect(refresh).toHaveCount(0)
  await expect(list.getByText("Refreshing…", { exact: true })).toHaveCount(0)
  expect(history.subscriptions()).toBe(3)
  expect(history.calls).toEqual([])
  expect(host.sends).toEqual([])
})

test("a send from an older page returns to the live turn while remote arrivals leave the reader in place", async ({ page }) => {
  const history = historyFixture(650, 650)
  const { list, measure, host } = await readHistory(page, history, 649)
  const transcript = list.locator('[data-pi-part="transcript"]')
  await list.getByText("Show 300 earlier messages").click()
  const before = await measure()
  expect(before.last).toBeLessThan(649)
  const reply = { role: "assistant", timestamp: 1700000649100, provider: "local", model: "test" }
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { ...reply, content: [] } })
  host.event({ type: "message_end", message: {
    ...reply, content: [{ type: "text", text: "Background reply" }], stopReason: "stop", durationMs: 2900,
  } })
  await expect(transcript).toHaveAttribute("data-pi-new-count", "1")
  expect(await measure()).toMatchObject({ first: before.first, last: before.last })
  await expect(list.getByText("Background reply")).toHaveCount(0)
  await expect(list.getByLabel("Working")).toHaveCount(0)
  await expect(list.getByRole("button", { name: "Regenerate" })).toHaveCount(0)

  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await editor.fill("Keep working")
  await page.locator('[data-cw-id="pi-composer-send"]:visible').click()
  await expect.poll(() => host.sends.map(s => s.message)).toEqual(["Keep working"])
  await expect(list.getByText("Keep working", { exact: true })).toBeInViewport()
  await expect(list.getByText("Background reply", { exact: true })).toBeInViewport()
  await expect(transcript).toHaveAttribute("data-pi-new-count", "0")
  await expect(transcript).toHaveAttribute("data-pi-stick", "bottom")
  await expect(list.getByLabel("Working")).toBeInViewport()
  const priorTurn = list.locator('[data-pi-part="turn"]').filter({ hasText: "Background reply" })
  await expect(priorTurn.getByText(/Worked for/)).toHaveCount(0)
  host.event({ type: "remote_message_delivered", cid: host.sends[0].cid, at: Date.now() })
  host.event({ type: "agent_end" })
  await expect(priorTurn.getByText(/Worked for 3s/)).toBeInViewport()
  await expect(list.getByLabel("Working")).toHaveCount(0)
  expect((await measure()).gap).toBeLessThan(3)
  expect(history.calls).toHaveLength(0)
})

test("an empty truncated snapshot offers a fresh read instead of treating the session as empty", async ({ page }) => {
  const history = historyFixture(2, 2, { missingOnce: true })
  const host = await connectToList(page, "light", true, "list", history)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  const list = page.locator(scroller)
  await expect(list.getByText(/Recent messages are unavailable/)).toBeVisible()
  await expect(list.getByText("Load", { exact: true })).toHaveCount(0)
  await list.getByText("Refresh", { exact: true }).click()
  await expect(list.getByText("Record 1")).toBeVisible()
  await expect(list.getByText(/Recent messages are unavailable/)).toHaveCount(0)
  expect(history.subscriptions()).toBe(2)
  expect(history.calls).toEqual([])
  expect(host.sends).toEqual([])
})

test("remote turns cannot dislodge a reading page and the missing interval can be paged in both directions", async ({ page }) => {
  const history = historyFixture(44, 44)
  const { list, measure, host, move } = await readHistory(page, history, 43)
  const transcript = list.locator('[data-pi-part="transcript"]')
  await list.evaluate(el => { el.scrollTop = 760 })
  await expect(transcript).toHaveAttribute("data-pi-stick", "free")
  const anchor = list.getByText("Record 16", { exact: true })
  const initial = await anchor.boundingBox()
  const text = "reading ".repeat(8192)
  for (let i = 44; i < 164; i++) {
    host.event({ type: "message_end", message: history.append({ role: "user", content: "Record " + i }) })
    host.event({ type: "message_end", message: history.append({ role: "assistant", content: text + " Response " + i }) })
  }
  await expect(transcript).toHaveAttribute("data-pi-new-count", "240", { timeout: 20000 })
  await expect(anchor).toBeInViewport()
  expect(Math.abs((await anchor.boundingBox())!.y - initial!.y)).toBeLessThan(3)
  expect(await measure()).toMatchObject({ first: 0, last: 43 })
  const newer = list.getByText("Load newer messages", { exact: true })
  let last = 43
  for (let step = 0; step < 5; step++) {
    await move(true)
    await newer.click()
    await expect.poll(async () => (await measure()).last).toBeGreaterThan(last)
    const position = await measure()
    expect(position.first).toBeLessThanOrEqual(last + 1)
    expect(position.last - position.first + 1).toBe(position.count)
    last = position.last
  }
  expect(history.calls[0].tail?.at(-1)?.text).toBe("Record 43")
  expect(history.calls.length).toBeLessThan(5) // reuse large rows from each received page
  expect(history.calls.length).toBeGreaterThan(1)
  for (const command of history.calls.slice(1)) {
    expect(command).toMatchObject({ view: "newer", branchRevision: "bc".repeat(16) })
    expect(command.afterEntryId).toBeTruthy()
    expect(command.tail).toBeUndefined()
  }
  await move()
  const prior = (await measure()).first
  await list.getByText("Load", { exact: true }).click()
  await expect.poll(async () => (await measure()).first).toBeLessThan(prior)
  const older = history.calls.at(-1)!
  expect(older.view).toBe("history")
  expect(older.beforeEntryId).toBeTruthy()
  expect(older.branchRevision).toBe("bc".repeat(16))
  await page.getByRole("button", { name: "Scroll to bottom" }).click()
  await expect(transcript).toHaveAttribute("data-pi-stick", "bottom")
  await expect.poll(async () => (await measure()).gap).toBeLessThan(3)
  expect((await measure()).last).toBe(163)
})

test("a final reply remains final and can be copied when a reader outlives the live tail", async ({ page }) => {
  const history = historyFixture(44, 44)
  await page.addInitScript(() => {
    const local = { writeText: async (s: string) => {
      document.documentElement.dataset.copied = s === "Finished work" ? "final" : "other"
    } }
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: local })
  })
  const { host, list, move } = await readHistory(page, history, 43, false)
  await page.getByRole("button", { name: "Scroll to bottom" }).click()
  await expect(list.locator('[data-pi-part="transcript"]')).toHaveAttribute("data-pi-stick", "bottom")
  const stamp = Date.now()
  const message = { role: "assistant", timestamp: stamp, provider: "test", model: "small" }
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { ...message, content: [] } })
  host.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Not finished" } })
  await expect(list.getByText("Not finished", { exact: true })).toBeAttached()
  await move()
  await expect(list.locator('[data-pi-part="transcript"]')).toHaveAttribute("data-pi-stick", "free")
  host.event({ type: "message_end", message: { ...message, content: "Finished work", stopReason: "stop" } })
  host.event({ type: "agent_end" })
  await expect(list.getByText("Finished work", { exact: true })).toBeAttached()
  const text = "later ".repeat(11300)
  for (let i = 0; i < 90; i++) {
    host.event({ type: "message_end", message: { role: "user", content: text + i, timestamp: stamp + i + 1 } })
  }
  await expect(list.locator('[data-pi-part="transcript"]')).toHaveAttribute("data-pi-new-count", "90")
  await expect(list.getByText("Finished work", { exact: true })).toBeAttached()
  await expect(list.getByText("Not finished", { exact: true })).toHaveCount(0)
  await move(true)
  await list.locator('[data-cw-id="pi-reply-copy"]').last().click()
  await expect(page.locator("html")).toHaveAttribute("data-copied", "final")
})

test("scrolling away from a pending Load keeps the chosen turn and allows a new read", async ({ page }) => {
  const history = historyFixture(100, 40, { hold: true })
  const { list, measure, load, move } = await readHistory(page, history, 99)
  await load.click()
  await expect.poll(() => history.calls.length).toBe(1)
  await expect(list.getByText("Loading earlier messages…")).toBeVisible()
  const chosen = list.getByText("Record 75", { exact: true })
  await chosen.evaluate(turn => turn.scrollIntoView({ block: "center" }))
  await expect(chosen).toBeInViewport()
  const top = (await chosen.boundingBox())!.y
  history.release()
  await expect(load).toBeAttached()
  expect(await measure()).toMatchObject({ first: 60, last: 99, count: 40 })
  expect(Math.abs((await chosen.boundingBox())!.y - top)).toBeLessThan(3)
  await move()
  await load.click()
  await expect.poll(() => history.calls.length).toBe(2)
  history.release()
  await expect(list.getByText("Record 0", { exact: true })).toBeAttached()
  expect(await measure()).toMatchObject({ first: 0, last: 99, count: 100 })
})

test("returning to the tail retires a page that is still loading", async ({ page }) => {
  const history = historyFixture(100, 40, { hold: true })
  const { list, measure, host, load } = await readHistory(page, history, 99)
  await load.click()
  await expect(list.getByText("Loading earlier messages…")).toBeVisible()
  await page.getByRole("button", { name: "Scroll to bottom" }).click()
  await expect(list.locator('[data-pi-part="transcript"]')).toHaveAttribute("data-pi-stick", "bottom")
  history.release()
  host.event({ type: "message_end", message: { role: "user", content: "Record 100", timestamp: Date.now() } })
  await expect(list.getByText("Record 100", { exact: true })).toBeInViewport()
  expect(await measure()).toMatchObject({ first: 60, last: 100 })
  await expect(load).toBeAttached()
  expect(history.calls).toHaveLength(1)
})

test("the phone composer height cap follows an unfocused resize and keyboard dismissal", async ({ page }) => {
  await openConversation(page, "light", true)
  const dock = page.locator("[data-pi-dock]")
  await expect(dock).toHaveAttribute("data-pi-dock-max", "422")
  await page.setViewportSize({ width: 390, height: 634 })
  await expect(dock).toHaveAttribute("data-pi-dock-max", "317")
  const editor = dock.locator("textarea:visible").first()
  await editor.fill("Keep this draft")
  await page.setViewportSize({ width: 390, height: 400 })
  await expect(dock).toHaveAttribute("data-pi-dock-max", "240")
  await editor.blur()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(dock).toHaveAttribute("data-pi-dock-max", "422")
  await expect(editor).toHaveValue("Keep this draft")
})

test("keyboard geometry follows visual viewport changes while a reply arrives and the user types", async ({ page }) => {
  const host = await openConversation(page, "light", true)
  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible').first()
  const root = page.locator('[data-pi-root][data-pi-mode="product"]').first()
  const resize = (height: number, offsetTop: number) => page.evaluate(({ height, offsetTop }) => {
    const view = window.visualViewport!
    Object.defineProperties(view, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: offsetTop },
    })
    view.dispatchEvent(new Event("resize"))
    view.dispatchEvent(new Event("scroll"))
  }, { height, offsetTop })
  const frame = () => root.evaluate(el => ({
    top: el.getBoundingClientRect().top, active: el.hasAttribute("data-pi-keyboard"),
    keyboard: getComputedStyle(el).getPropertyValue("--cw-pi-keyboard-h").trim(),
  }))
  await editor.fill("Keep this text")
  await editor.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(5, 9))
  await resize(508, 30)
  await expect.poll(frame).toEqual({ top: 30, active: true, keyboard: "306px" })

  const timestamp = Date.now()
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { role: "assistant", timestamp, content: [], model: "local" } })
  host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "text_start" } })
  const text = "An update from another device."
  for (const delta of ["An update ", "from another ", "device."]) {
    host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "text_delta", delta } })
  }
  await expect(page.getByText(text, { exact: true })).toBeVisible()
  await resize(460, 42)
  await expect.poll(frame).toEqual({ top: 42, active: true, keyboard: "342px" })
  await expect(editor).toBeFocused()
  await page.keyboard.insertText("my")
  await expect(editor).toHaveValue("Keep my text")
  await resize(844, 0)
  await expect.poll(frame).toEqual({ top: 0, active: false, keyboard: "0px" })
  await expect(editor).toHaveValue("Keep my text")
  host.event({ type: "message_end", message: { role: "assistant", timestamp, content: text, stopReason: "stop" } })
  host.event({ type: "agent_end" })
  await expect(page.locator(scroller + ' [data-pi-part="transcript"]')).toHaveAttribute("data-pi-stick", "bottom")
  await expect.poll(() => page.locator(scroller).evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3)
})

test("streaming table fragments preserve a selected earlier cell and finish with the full Markdown reply", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const host = await openConversation(page, "light", true)
  const draft = page.locator('[data-cw-id="pi-composer-input"]:visible').first()
  await draft.fill("Keep this draft")
  const stamp = Date.now()
  const base = { role: "assistant", timestamp: stamp, provider: "local", model: "test" }
  const update = (fields: object) => host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
  host.event({ type: "message_end", message: { role: "user", timestamp: stamp - 10, content: "Show the table" } })
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { ...base, content: [] } })
  update({ type: "text_start" })
  let source = ""
  const append = (delta: string) => {
    source += delta
    update({ type: "text_delta", delta })
  }
  append([
    "### Review\n\n| Task | Status | Budget | Days |",
    "| --- | --- | --- | --- |",
    ...Array.from({ length: 180 }, (_, n) => "| 项目 " + n + " | Ready | 50 | 2 |"),
  ].join("\n"))
  const panel = page.locator(scroller + ' [data-pi-part="table"]')
  const rows = panel.locator("tbody tr")
  await expect(rows).toHaveCount(180)
  await expect(page.locator(scroller).getByRole("heading", { name: "Review", exact: true })).toHaveCount(1)
  await draft.blur()
  const cell = rows.nth(23).locator("td").first()
  const reading = await cell.evaluate(async cell => {
    await document.fonts.ready
    cell.scrollIntoView({ block: "center" })
    const panel = cell.closest('[data-pi-part="table"]')!
    panel.scrollLeft = 40
    const selection = getSelection()!
    selection.selectAllChildren(cell)
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    return { y: cell.getBoundingClientRect().top, x: panel.scrollLeft, text: selection.toString() }
  })
  expect(reading.x).toBeGreaterThan(0)
  expect(reading.text).toBe("项目 23")
  append("\n|")
  append(" 新项目 | Pre")
  await expect(rows.last().locator("td")).toHaveText(["新项目", "Pre", "", ""])
  append("pare | 90 | 3 |\n")
  await expect(rows.last().locator("td")).toHaveText(["新项目", "Prepare", "90", "3"])
  const held = await cell.evaluate(cell => ({
    y: cell.getBoundingClientRect().top, x: cell.closest('[data-pi-part="table"]')!.scrollLeft, text: getSelection()?.toString(),
  }))
  expect(held).toMatchObject({ text: reading.text, x: reading.x })
  expect(Math.abs(held.y - reading.y)).toBeLessThan(3)
  await page.keyboard.press("Control+c")
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("项目 23")
  await page.evaluate(() => getSelection()?.removeAllRanges())
  // A different cell now needs the complete Markdown parser. Its escaped
  // pipe stays inside the inline code and the next paragraph is not a row.
  append("| Detail | \x60")
  await expect(rows.last().locator("td").first()).toHaveText("Detail")
  append("left\\|right\x60 | **完成** | 1 |\n\nThe next paragraph.")
  await expect(rows.last().locator("strong")).toHaveText("完成")
  update({ type: "text_end", content: source })
  host.event({ type: "message_end", message: { ...base, content: [{ type: "text", text: source }], stopReason: "stop" } })
  host.event({ type: "agent_end" })
  await expect(rows).toHaveCount(182)
  await expect(rows.last().locator("td")).toHaveText(["Detail", "left|right", "完成", "1"])
  await expect(page.locator(scroller + " p").filter({ hasText: "The next paragraph." })).toHaveCount(1)
  await expect(draft).toHaveValue("Keep this draft")
})

function streamReply(host: Awaited<ReturnType<typeof connectToList>>) {
  const stamp = Date.now()
  const base = { role: "assistant", timestamp: stamp, provider: "local", model: "test" }
  const update = (fields: object) => host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
  host.event({ type: "message_end", message: { role: "user", content: "Read the report", timestamp: stamp - 1 } })
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { ...base, content: [] } })
  update({ type: "text_start" })
  let text = ""
  return {
    append(delta: string) {
      text += delta
      update({ type: "text_delta", delta })
    },
    finish(final = text) {
      update({ type: "text_end", content: final })
      host.event({ type: "message_end", message: { ...base, content: [{ type: "text", text: final }], stopReason: "stop" } })
      host.event({ type: "agent_end" })
    },
  }
}

test("dates, fractions and file paths keep earlier table cells and horizontal position through completion", async ({ page }) => {
  const host = await openConversation(page, "light", true)
  const reply = streamReply(host)
  const list = page.locator(scroller)
  const panel = list.locator('[data-pi-part="table"]')
  const rows = panel.locator("tbody tr")
  reply.append([
    "### Progress\n\n| Item | Date | Checks | Report |",
    "| --- | --- | --- | --- |",
    ...Array.from({ length: 160 }, (_, n) => "| Item " + n + " | 2026/11/01 | 3/5 | src/report.ts |"),
  ].join("\n"))
  await expect(rows).toHaveCount(160)
  const cell = rows.nth(24).locator("td").nth(1)
  const snapshot = await cell.evaluateHandle(async el => {
    await document.fonts.ready
    el.scrollIntoView({ block: "center" })
    const box = el.closest('[data-pi-part="table"]')!
    box.scrollLeft = 45
    getSelection()!.selectAllChildren(el)
    await new Promise(requestAnimationFrame)
    return { el, x: box.scrollLeft, y: el.getBoundingClientRect().top }
  })
  const check = async () => {
    const state = await cell.evaluate((el, before) => ({
      reused: before.el === el, selected: getSelection()?.toString(),
      x: el.closest('[data-pi-part="table"]')!.scrollLeft, original: before.x,
      shift: Math.abs(el.getBoundingClientRect().top - before.y),
    }), snapshot)
    expect(state.reused).toBe(true)
    expect(state.selected).toBe("2026/11/01")
    expect(state.x).toBeGreaterThan(0)
    expect(state.x).toBe(state.original)
    expect(state.shift).toBeLessThan(3)
  }
  reply.append("\n| Added | 2026/11/")
  await expect(rows.last().locator("td").nth(1)).toHaveText("2026/11/")
  await check()
  reply.append("02 | 4/5 | src/next.ts:42 |")
  await expect(rows.last().locator("[data-pi-citation-pill]")).toHaveAttribute("title", "src/next.ts:42")
  reply.finish()
  await expect(list.locator('[data-pi-part="assistant"]').filter({ hasText: "Added" })
    .locator('[data-pi-part="reply-actions"]')).toBeAttached()
  await check()
  await snapshot.dispose()
})

for (const width of [320, 1440]) test.describe("reading code at " + width, () => {
  const desktop = width === 1440
  test.use({ viewport: { width, height: desktop ? 860 : 568 }, hasTouch: !desktop })
  test("expanding live code holds the preview line, and collapsing an earlier example keeps its control visible", async ({ page }) => {
    const host = desktop ? await connectToList(page, "light", false) : await openConversation(page, "light", false)
    if (desktop) await page.locator('[data-pi-row-key="weekly"]').first().click()
    const reply = streamReply(host)
    const list = page.locator(desktop ? '[data-pi-part="transcript"]:visible [data-cw-scroller]' : scroller).first()
    const gap = () => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    const latest = page.getByRole("button", { name: "Scroll to bottom", exact: true })
    const blocks = list.locator('[data-pi-part="code-block"]')
    const first = blocks.first()
    const code = first.locator("code")
    const toggle = first.locator('[data-pi-part="card-foot"]')
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) =>
      "row " + (i + from) + " — " + "review these release details ".repeat(5) + "交付").join("\n")
    const previewLine = () => code.evaluate(el => {
      const text = el.firstChild as Text
      const offset = text.data.indexOf("row 12 ")
      const range = new Range()
      range.setStart(text, offset)
      range.setEnd(text, offset + 6)
      return range.getBoundingClientRect().top
    })
    reply.append("### Report\n\n~~~text\n" + rows(1, 180))
    await expect(toggle).toBeInViewport()
    await page.evaluate(() => document.fonts.ready)
    await expect.poll(gap).toBeLessThan(3)
    const y = await previewLine()
    if (desktop) await toggle.press("Enter")
    else await toggle.tap()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(latest).toBeVisible()
    expect(Math.abs(await previewLine() - y)).toBeLessThan(3)
    if (desktop) {
      expect(await code.evaluate(el => document.activeElement === el.parentElement)).toBe(true)
      await page.keyboard.press("ArrowRight")
      await expect.poll(() => code.evaluate(el => el.parentElement!.scrollLeft)).toBeGreaterThan(0)
    }
    reply.append("\n" + rows(181, 42))
    await expect(code).toContainText("row 222 ")
    expect(Math.abs(await previewLine() - y)).toBeLessThan(3)

    if (desktop) await page.keyboard.press("End")
    else await latest.tap()
    await expect.poll(gap).toBeLessThan(3)
    reply.append("\n" + rows(223, 30))
    await expect(code).toContainText("row 252 ")
    await expect.poll(gap).toBeLessThan(3)
    reply.append("\n~~~\n\nAnother example\n\n~~~text\n" + rows(1, 26) + "\n~~~\n\nComplete.")
    await expect(blocks).toHaveCount(2)
    await toggle.evaluate(el => el.scrollIntoView({ block: "center" }))
    await expect(latest).toBeVisible()
    const before = (await toggle.boundingBox())!.y
    if (desktop) await toggle.press("Space")
    else await toggle.tap()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect.poll(async () => Math.abs((await toggle.boundingBox())!.y - before)).toBeLessThan(3)
    await expect(toggle).toBeInViewport({ ratio: 1 })
    reply.finish()
    await expect(list.locator('[data-pi-part="assistant"]').filter({ hasText: "Complete." })
      .locator('[data-pi-part="reply-actions"]')).toBeAttached()
    await expect(toggle).toBeInViewport({ ratio: 1 })
  })
})

test("an expanded live code block keeps its selected line and horizontal position when the fence closes", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const host = await openConversation(page, "light", false)
  const reply = streamReply(host)
  const list = page.locator(scroller)
  const block = list.locator('[data-pi-part="code-block"]')
  const code = Array.from({ length: 180 }, (_, i) =>
    "notice " + i + " — values pending review under new project logs for this month").join("\n")
  reply.append("### Report\n\n~~~text\n" + code)
  await block.getByRole("button", { name: "Expand code" }).tap()
  const selected = await block.locator("code").evaluate(async el => {
    await document.fonts.ready
    const selection = getSelection()!
    const offset = el.textContent!.indexOf("notice 57")
    selection.setBaseAndExtent(el.firstChild!, offset, el.firstChild!, offset + 9)
    const scroll = el.closest<HTMLElement>("[data-pi-scroller]")!
    scroll.scrollTop += selection.getRangeAt(0).getBoundingClientRect().top - scroll.clientHeight / 2
    el.parentElement!.scrollLeft = 42
    await new Promise(requestAnimationFrame)
    return { y: selection.getRangeAt(0).getBoundingClientRect().top, x: el.parentElement!.scrollLeft }
  })
  expect(selected.x).toBeGreaterThan(0)
  const verify = async () => {
    await expect(block.getByRole("button", { name: "Collapse code" })).toBeAttached()
    const current = await block.locator("code").evaluate(el => ({
      text: getSelection()?.toString(), y: getSelection()?.getRangeAt(0).getBoundingClientRect().top,
      x: el.parentElement!.scrollLeft,
    }))
    expect(current.text).toBe("notice 57")
    expect(Math.abs(current.y! - selected.y)).toBeLessThan(3)
    expect(current.x).toBe(selected.x)
  }
  reply.append("\nlast line\n~~~\n\nClosing detail.")
  await expect(list.getByText("Closing detail.", { exact: true })).toBeAttached()
  await verify()
  reply.finish()
  await expect(list.locator('[data-pi-part="assistant"]').filter({ hasText: "Closing detail." })
    .locator('[data-pi-part="reply-actions"]')).toBeAttached()
  await verify()
  await block.getByRole("button", { name: "Copy code" }).tap()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code + "\nlast line")
})

test("identical fences keep independent choices and a replacement history starts collapsed", async ({ page }) => {
  const host = await openConversation(page, "light", true)
  const reply = streamReply(host)
  const list = page.locator(scroller)
  const blocks = list.locator('[data-pi-part="code-block"]')
  const snippet = Array.from({ length: 24 }, (_, i) => "const sample" + i + " = " + i).join("\n")
  const open = "\x60\x60\x60js\n" + snippet
  const close = "\n\x60\x60\x60\n\n"
  reply.append("Examples\n\n" + open)
  await blocks.first().getByRole("button", { name: "Expand code" }).tap()
  reply.append(close + open)
  await expect(blocks).toHaveCount(2)
  const toggles = blocks.locator('[data-pi-part="card-foot"]')
  const state = () => toggles.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-expanded")))
  await expect.poll(state).toEqual(["true", "false"])
  await toggles.nth(1).tap()
  await toggles.first().tap()
  reply.append(close + "~~~text\nA short example\n~~~\n\nDone.")
  await expect(blocks).toHaveCount(3)
  await expect.poll(state).toEqual(["false", "true"])
  reply.finish()
  await expect(list.locator('[data-pi-part="assistant"]').filter({ hasText: "Done." })
    .locator('[data-pi-part="reply-actions"]')).toBeAttached()
  await expect.poll(state).toEqual(["false", "true"])
  await expect(blocks.last().locator("code")).toHaveText("A short example")
  host.replaceHistory("Examples\n\n" + open + close + open + close + "New copy.")
  await expect(list.getByText("New copy.", { exact: true })).toBeAttached()
  await expect.poll(state).toEqual(["false", "false"])
})

test("a selection across bold text stays on the same line through long-reply layout and finalization", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const host = await openConversation(page, "light", true)
  const reply = streamReply(host)
  const phrase = "The first decision is ready."
  reply.append("The **first decision** is ready.\n\n" + "More words and dates. ".repeat(145))
  const paragraph = page.locator(scroller + " p").filter({ hasText: phrase })
  await expect(paragraph).toHaveCount(1)
  const y = await paragraph.evaluate(async element => {
    await document.fonts.ready
    element.scrollIntoView({ block: "center" })
    getSelection()!.selectAllChildren(element)
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    return element.getBoundingClientRect().top
  })
  const verify = async () => {
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(phrase)
    await expect(paragraph).toBeInViewport()
    expect(Math.abs((await paragraph.boundingBox())!.y - y)).toBeLessThan(3)
  }
  reply.append("\n\n" + "Closing detail. ".repeat(125) + "\n\nEnd of report.")
  await expect(page.locator(scroller).getByText("End of report.", { exact: true })).toBeAttached()
  await verify()
  reply.finish()
  await expect(page.locator(scroller + ' [data-pi-part="reply-actions"]').last()).toBeAttached()
  await verify()
  await page.keyboard.press("Control+c")
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(phrase)
})

for (const action of ["type", "scroll", "blur"] as const) {
  test("a short reading pause at the tail followed by " + action + " preserves the user's scroll choice", async ({ page }) => {
    const host = await openConversation(page, "light", false)
    const reply = streamReply(host)
    const list = page.locator(scroller)
    const gap = () => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    reply.append("Choose these words.\n\nCurrent detail.")
    const phrase = list.getByText("Choose these words.", { exact: true })
    await expect(phrase).toBeInViewport()
    await expect.poll(gap).toBeLessThan(3)
    await phrase.evaluate(el => getSelection()!.selectAllChildren(el))
    reply.append("\n\nExtra detail.")
    await expect.poll(gap).toBeGreaterThan(12)
    expect(await gap()).toBeLessThan(65)
    const draft = page.locator('[data-cw-id="pi-composer-input"]:visible').first()
    if (action === "type") {
      await draft.focus()
      await page.keyboard.insertText("Finish later")
    } else {
      await list.evaluate((el, action) => {
        if (action === "scroll") {
          el.dispatchEvent(new WheelEvent("wheel", { deltaY: -22 }))
          el.scrollTop -= 22
        } else window.dispatchEvent(new Event("blur"))
        getSelection()?.removeAllRanges()
      }, action)
    }
    const before = await list.evaluate(el => el.scrollTop)
    reply.append("\n\n" + "More details from the current reply. ".repeat(55) + "\n\nReport completed.")
    await expect(list.getByText("Report completed.", { exact: true })).toBeAttached()
    if (action === "type") {
      await expect.poll(gap).toBeLessThan(3)
      await expect(draft).toHaveValue("Finish later")
      await expect(draft).toBeFocused()
    } else {
      await expect.poll(gap).toBeGreaterThan(500)
      expect(await list.evaluate(el => el.scrollTop)).toBe(before)
      await page.getByRole("button", { name: "Scroll to bottom", exact: true }).click()
      await expect.poll(gap).toBeLessThan(3)
    }
  })
}

test.describe("desktop quote and copy", () => {
  test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false })

  for (const state of ["final", "revision", "history", "clear", "quote"] as const) {
    test("a repeated phrase stays bound to its exact selection after " + state, async ({ page }) => {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
      const host = await connectToList(page, "light", false)
      if (!(await page.locator('[data-pi-part="transcript"]').isVisible())) {
        await page.locator('[data-pi-row-key="weekly"]').first().click()
      }
      await expect(page.getByText("Message 29", { exact: true })).toBeAttached()
      const reply = streamReply(host)
      const paragraph = "Repeat words, leave the rest."
      const body = ["### Report", paragraph, paragraph, paragraph].join("\n\n")
      reply.append(body)
      const copies = page.locator('[data-pi-part="assistant"] p').filter({ hasText: paragraph })
      await expect(copies).toHaveCount(3)
      const target = copies.nth(1)
      const point = await target.evaluate(async p => {
        await document.fonts.ready
        p.scrollIntoView({ block: "center" })
        await new Promise(requestAnimationFrame)
        await new Promise(requestAnimationFrame)
        const r = document.createRange()
        r.setStart(p.firstChild!, 0)
        r.setEnd(p.firstChild!, "Repeat words".length)
        const rect = r.getBoundingClientRect()
        return { x: rect.left + 1, y: rect.top + rect.height / 2, end: rect.right - 1 }
      })
      await page.mouse.move(point.x, point.y)
      await page.mouse.down()
      await page.mouse.move(point.end, point.y, { steps: 5 })
      await page.mouse.up()
      const toolbar = page.locator("[data-pi-selection-toolbar]")
      await expect(toolbar).toBeVisible()
      const editor = page.locator('[data-cw-id="pi-composer-input"]:visible').first()
      const quote = toolbar.getByRole("button", { name: "Quote in follow-up" })
      if (state === "clear") {
        // The click can beat the browser's asynchronous selectionchange.
        await quote.evaluate(button => {
          getSelection()?.removeAllRanges()
          ;(button as HTMLButtonElement).click()
        })
      } else if (state === "quote") {
        reply.append(" A new note.")
        await expect(page.getByText(/A new note\./)).toBeAttached()
        await quote.click()
        await expect(editor).toHaveValue(/Repeat words/)
        expect(host.sends).toEqual([])
        return
      } else if (state === "history") host.replaceHistory(body)
      else if (state === "revision") reply.finish("Replaced by a corrected answer.")
      else {
        reply.append(" A final note.")
        reply.finish()
      }
      if (state === "final") {
        await expect(page.getByText(/A final note\./)).toBeAttached()
        expect(await target.evaluate(el => el.contains(getSelection()?.anchorNode ?? null))).toBe(true)
        await page.keyboard.press("Control+c")
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Repeat words")
      } else {
        await expect(toolbar).toBeHidden()
        await expect(editor).toHaveValue("")
      }
    })
  }
})

for (const action of ["reflow", "scroll"] as const) {
  test("a delayed " + action + " before the next stream commit preserves the reader's intent", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    // Hold only the deliveries for this scroller. Chromium can batch both
    // callbacks while a deferred paragraph shrinks between two stream commits.
    await page.addInitScript(() => {
      const viewport = () => document.querySelector<HTMLElement>("[data-pi-clamp]")
      const Native = window.ResizeObserver
      window.ResizeObserver = class extends Native {
        constructor(cb: ResizeObserverCallback) {
          super((entries, observer) => {
            const held = viewport()
            if (!held || !entries.some(entry => held.contains(entry.target))) cb(entries, observer)
          })
        }
      }
      document.addEventListener("scroll", event => {
        const held = viewport()
        if (held && event.target === held) event.stopImmediatePropagation()
      }, true)
    })
    const host = await connectToList(page, "light", false)
    await page.locator('[data-pi-row-key="weekly"]').first().click()
    const reply = streamReply(host)
    const list = page.locator('[data-pi-part="transcript"]:visible').first()
    const root = list.locator("[data-cw-scroller]")
    const gap = () => root.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)
    reply.append("Review started.\n\nWorking.")
    await expect(list.getByText("Working.", { exact: true })).toBeInViewport()
    await expect.poll(gap).toBeLessThan(2)
    const moved = await root.evaluate(async (el, action) => {
      await document.fonts.ready
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      const start = el.scrollTop
      el.setAttribute("data-pi-clamp", "")
      if (action === "scroll") el.scrollTop -= 25
      else for (const turn of Array.from(el.querySelectorAll<HTMLElement>('[data-pi-part="turn"]')).slice(0, 3)) {
        turn.style.display = "none"
      }
      const observer = new MutationObserver(() => {
        if (!el.textContent?.includes("Detail appended.")) return
        observer.disconnect()
        el.removeAttribute("data-pi-clamp")
        el.dispatchEvent(new Event("scroll"))
      })
      observer.observe(el, { subtree: true, childList: true, characterData: true })
      return start - el.scrollTop
    }, action)
    if (action === "scroll") expect(moved).toBe(25)
    else expect(moved).toBeGreaterThan(80)
    reply.append("\n\nDetail appended.")
    await expect(list.getByText("Detail appended.", { exact: true })).toBeAttached()
    reply.append("\n\n" + "This reply continues with more text. ".repeat(60) + "\n\nReady now.")
    const answer = list.getByText("Ready now.", { exact: true })
    if (action === "scroll") {
      await expect(answer).toBeAttached()
      await expect.poll(gap).toBeGreaterThan(300)
      await expect(list).toHaveAttribute("data-pi-stick", "free")
    } else {
      await expect(answer).toBeInViewport()
      await expect.poll(gap).toBeLessThan(2)
      await expect(list).toHaveAttribute("data-pi-stick", "bottom")
    }
  })
}

test("confirming a long list keeps unchanged rows and shows corrections and literal final markers", async ({ page }) => {
  const host = await openConversation(page, "dark", true)
  const reply = streamReply(host)
  const list = page.locator(scroller + " ol")
  const items = list.locator(":scope > li")
  const rows = Array.from({ length: 96 }, (_, i) => (7 + i) + ". **Step " + i + "** Review _pending_ updates in the project report.")
  reply.append(rows.join("\n"))
  await expect(items).toHaveCount(rows.length)
  const first = await items.first().elementHandle()
  const middle = await items.nth(70).elementHandle()
  rows[40] = rows[40].replace("Step 40", "Confirmed 40")
  rows[95] += " Keep **literal"
  reply.finish(rows.join("\n"))
  await expect(list).toHaveAttribute("start", "7")
  await expect(items.nth(40).locator("strong")).toHaveText("Confirmed 40")
  await expect(items.last()).toContainText("Keep **literal")
  await expect(items).toHaveCount(rows.length)
  expect(await first.evaluate(node => node.isConnected)).toBe(true)
  expect(await middle.evaluate(node => node.isConnected)).toBe(true)
  expect(host.sends).toEqual([])
})

test("a streaming list keeps numbering and the draft across a large indented gap", async ({ page }) => {
  const host = await openConversation(page, "dark", true)
  const editor = page.locator('[data-cw-id="pi-composer-input"]:visible').first()
  const reply = streamReply(host)
  const lines = page.locator(scroller + " ol li")
  reply.append("First check the report.\r\n\r\n1. Read the baseline.\r\n")
  await expect(lines.first()).toHaveText("Read the baseline.")
  await editor.fill("Keep the comparison")
  reply.append("  \r\n\t\r\n".repeat(2048))
  // The gap is still an incomplete answer. Preserve the original list
  // when the next item arrives and keep the composer available throughout.
  await editor.press("End")
  await editor.press("!")
  reply.append("2. Check the updated results.\r\n")
  await expect(lines).toHaveCount(2)
  await expect(page.locator(scroller + " ol")).toHaveCount(1)
  reply.finish()
  await expect(lines.last()).toHaveText("Check the updated results.")
  await expect(page.locator(scroller + " ol")).toHaveCount(1)
  await expect(editor).toHaveValue("Keep the comparison!")
})

test.describe("desktop selection actions", () => {
  test.use({ viewport: { width: 1440, height: 960 }, hasTouch: false })

  async function prepare(page: Page, restore = false) {
    const host = await connectToList(page, "light", false, "list", undefined, restore)
    if (!(await page.locator('[data-pi-part="transcript"]').isVisible())) {
      await page.locator('[data-pi-row-key="weekly"]').first().click()
    }
    await expect(page.getByText("Message 29", { exact: true })).toBeAttached()
    return { host, editor: page.locator('[data-cw-id="pi-composer-input"]:visible').first() }
  }

  async function select(page: Page, selector: string, expected: string) {
    const source = page.locator('[data-pi-part="assistant"] ' + selector).last()
    await expect(source).toHaveText(expected, { useInnerText: true })
    expect(await source.evaluate(async element => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      element.scrollIntoView({ block: "center" })
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
      const selection = getSelection()!
      selection.selectAllChildren(element)
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
      return selection.toString()
    })).toBe(expected)
    const bar = page.locator("[data-pi-selection-toolbar]")
    await expect(bar).toBeVisible()
    return {
      copy: bar.getByRole("button", { name: "Copy", exact: true }),
      quote: bar.getByRole("button", { name: "Quote in follow-up", exact: true }),
    }
  }

  test("wrapped text and indented code reach the draft and clipboard without losing any characters", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const { host, editor } = await prepare(page)
    const original = "My previous draft.  \n  "
    await editor.fill(original)
    const text = "x".repeat(1199) + "👩🏽‍💻" + "中英混排 ".repeat(90) + "end."
    streamReply(host).finish(text)
    await (await select(page, "p", text)).quote.click()
    const quoted = original + "\n\n> " + text + "\n\n"
    await expect(editor).toHaveValue(quoted)
    await page.keyboard.insertText("Continue.")
    await expect(editor).toHaveValue(quoted + "Continue.")
    const code = "    const sample = 'value';  "
    streamReply(host).finish("\x60\x60\x60js\n" + code + "\n\x60\x60\x60")
    const block = await select(page, '[data-pi-part="code-block"] code', code)
    await block.copy.click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code)
    await (await select(page, '[data-pi-part="code-block"] code', code)).quote.click()
    await expect(editor).toHaveValue(quoted + "Continue.\n\n> " + code + "\n\n")
    expect(host.sends).toEqual([])
  })

  test("an oversized quote leaves the original draft and selection available for plain-text copy", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const { host, editor } = await prepare(page)
    await editor.fill("Keep my draft")
    const text = "z".repeat(120002) + "⚙️"
    streamReply(host).finish("\x60\x60\x60text\n" + text + "\n\x60\x60\x60")
    const actions = await select(page, '[data-pi-part="code-block"] code', text)
    await actions.quote.click()
    await expect(page.getByText(/This selection is too long to quote/).first()).toBeVisible()
    await expect(editor).toHaveValue("Keep my draft")
    expect(await page.evaluate(() => getSelection()?.toString().length)).toBe(text.length)
    await actions.copy.click()
    await expect.poll(() => page.evaluate(async text => (await navigator.clipboard.readText()) === text, text)).toBe(true)
    expect(host.sends).toEqual([])
  })

  test("selection copy survives a denied clipboard write and reports when both paths fail", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const { host } = await prepare(page)
    const text = "    retain whitespace  "
    streamReply(host).finish("\x60\x60\x60text\n" + text + "\n\x60\x60\x60")
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: () => Promise.reject(new DOMException("Blocked", "NotAllowedError")),
      })
    })
    const selector = '[data-pi-part="code-block"] code'
    await (await select(page, selector, text)).copy.click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text)
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(text)
    await page.evaluate(() => { document.execCommand = () => false })
    await (await select(page, selector, text)).copy.click()
    await expect(page.locator('[data-pi-selection-toolbar] [role="status"]')).toContainText("Copy failed")
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(text)
  })

  test("a peer can edit independently, and leaving the login cancels a pending clipboard fallback", async ({ page, context }) => {
    const { host, editor } = await prepare(page)
    await editor.fill("Original local draft")
    await expect.poll(() => page.evaluate(() => localStorage.getItem("pi_remote_drafts_v1"))).toContain("Original local draft")
    const peer = await context.newPage()
    const { editor: other } = await prepare(peer, true)
    await expect(other).toHaveValue("Original local draft")
    await other.fill("Separate review")
    await expect.poll(() => peer.evaluate(() => localStorage.getItem("pi_remote_drafts_v1"))).toContain("Separate review")
    await page.bringToFront()
    const ending = "Select the final paragraph."
    streamReply(host).finish("More observations.\n\n".repeat(350) + ending)
    await (await select(page, "p", ending)).quote.click()
    await expect(editor).toHaveValue("Original local draft\n\n> " + ending + "\n\n")
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("pi_remote_tab_drafts_v1"))).toContain(ending)
    await expect(other).toHaveValue("Separate review")

    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: () => new Promise((_, reject) => {
        document.addEventListener("deny-copy", () => reject(new Error("Permission denied")), { once: true })
        document.body.dataset.pendingCopy = "yes"
      }) } })
      document.execCommand = () => { document.body.dataset.fallback = "called"; return true }
    })
    await (await select(page, "p", ending)).copy.click()
    await expect(page.locator("body")).toHaveAttribute("data-pending-copy", "yes")
    await peer.getByRole("button", { name: "Settings", exact: true }).click()
    await peer.getByRole("button", { name: "Switch server", exact: true }).click()
    await page.bringToFront()
    await expect(page.locator("[data-pi-login-card]").first()).toBeVisible()
    await page.evaluate(async () => {
      document.dispatchEvent(new Event("deny-copy"))
      await new Promise(requestAnimationFrame)
    })
    await expect(page.locator("[data-pi-selection-toolbar]")).toHaveCount(0)
    await expect(page.getByText(ending)).toHaveCount(0)
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("")
    expect(await page.locator("body").getAttribute("data-fallback")).toBeNull()
    await peer.close()
  })
})
