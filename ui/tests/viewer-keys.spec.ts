import { expect, test } from "@playwright/test"
import { randomBytes, randomUUID } from "node:crypto"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"
import { openKeyedRoom, register, restoreBackup } from "./keyedRoom"

test("a newly trusted viewer receives one key without a room, then reconnects with only a report", async ({ page, browser }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin })
  const extra = await browser.newContext()
  const holder = await extra.newPage()
  try {
    const waiting = await register(page, host.relay, admin)
    const provider = await register(holder, host.relay, admin)
    await restoreBackup(holder)
    await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
    await expect.poll(() => waiting.requests.at(-1)).toBe("ack_report")
    expect(waiting.received).toEqual(["content_key_grant"])
    expect(waiting.requests).toEqual(["viewer_register", "content_key_request", "ack_report"])
    expect(provider.received).toEqual(["content_key_request"])
    expect(provider.requests).toEqual(["viewer_register", "content_key_request", "ack_report", "content_key_grant"])
    await holder.close()
    await page.reload()
    await expect.poll(() => waiting.requests.length).toBe(4)
    expect(waiting.requests.at(-1)).toBe("ack_report")
    await waiting.open()
    await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
    expect(waiting.received).toEqual(["content_key_grant"])
  } finally {
    await page.close()
    await extra.close()
    await host.close()
  }
})

// A real authenticated relay and browser, with a disposable keyed
// publisher standing in for Pi. Hold the final message until the DOM
// proves that each intermediate fragment has actually been decrypted.
test("joining or reloading an encrypted live reply resumes a single bubble before completion", async ({ page }) => {
  const { host, room, roomKey, show, sealAckText, keyBarrier, close } = await openKeyedRoom(page)
  try {
    const timestamp = Date.now()
    const update = (event: object) => host.send({ type: "event", room, event })
    const message = (text: string, stopReason = "pending") => ({
      enc: 1, role: "assistant", h: randomBytes(32).toString("hex"),
      ct: sealAckText(roomKey, JSON.stringify({ role: "assistant", content: [{ type: "text", text }], timestamp, stopReason })),
    })
    const part = (text: string) => update({ type: "message_update", assistantMessageEvent: {
      type: "text_delta", contentIndex: 0, enc: 1, delta: sealAckText(roomKey, text),
    } })
    const resume = async (text: string) => {
      const { requestId } = await host.type("live_preview_request", (frame: { room: string }) => frame.room === room, 6000)
      host.send({ type: "live_preview_result", room, requestId, ok: true, message: message(text) })
      await expect(page.getByText(text, { exact: true })).toHaveCount(1)
      await expect(page.getByText(text, { exact: true })).toBeVisible()
    }
    host.send({ type: "state", room, busy: true })
    update({ type: "message_start", message: message("") })
    part("Reading")
    await keyBarrier(host)
    await show()
    await resume("Reading")
    part(" the document")
    await expect(page.getByText("Reading the document", { exact: true })).toBeVisible()
    await page.reload()
    await resume("Reading the document")
    part(" again")
    const answer = "Reading the document again"
    await expect(page.getByText(answer, { exact: true })).toHaveCount(1)
    update({ type: "message_end", message: message(answer, "stop") })
    host.send({ type: "state", room, busy: false })
    await keyBarrier(host)
    await page.reload()
    await expect(page.getByText(answer, { exact: true })).toHaveCount(1)
    expect(host.frames.filter((frame: { type: string }) => frame.type === "live_preview_request")).toHaveLength(2)
  } finally {
    await close()
  }
})
