import { createDecipheriv, randomBytes } from "node:crypto"
import { expect, test } from "@playwright/test"
import { openKeyedRoom } from "./keyedRoom"

function unseal(key: Buffer, encoded: string) {
  const buf = Buffer.from(encoded, "base64")
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12))
  decipher.setAuthTag(buf.subarray(-16))
  return Buffer.concat([decipher.update(buf.subarray(12, -16)), decipher.final()]).toString("utf8")
}

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " encrypted terminal preserves ordered input across delayed replies", async ({ page }) => {
    const { host, room, roomKey, show, close, sealAckText } = await openKeyedRoom(page)
    let inputId = randomBytes(16).toString("hex")
    let shellId = "sh_a0b1c2d3e4f5"
    const chunks: string[] = []
    const arrived: number[] = []
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const ackDelay = 80
    try {
      await show()
      if (phone) {
        await page.setViewportSize({ width: 390, height: 844 })
        await page.locator('[data-cw-id="pi-phone-pane-trigger"]:visible').click()
        await page.getByText("Shell", { exact: true }).first().click({ timeout: 3500 })
      } else {
        const tab = page.locator('[data-cw-id="pi-pane-rail-shell"]:visible,[data-cw-id="pi-pane-tab-shell"]:visible').first()
        await tab.click({ timeout: 5000 })
      }
      const open = await host.type("command", (frame: { command: string }) => frame.command === "shell_open")
      expect(open.args.enc).toBe(1)
      const reply = (id: string, data: object) => host.send({ type: "command_result", room, id, ok: true, data })
      const opened = (id: string, reused = false) => {
        const bufferEnc = sealAckText(roomKey, JSON.stringify({ type: "shell.buffer", room, shellId, inputId, seq: 0, data: "" }))
        reply(id, { shellId, inputId, pty: true, shell: "sh", cwd: "/laptop", cols: 80, rows: 24,
          buffer: "", enc: 1, bufferEnc, seq: 0, reused })
      }
      opened(open.id)
      host.ws.on("message", (bytes: Buffer) => {
        const frame = JSON.parse(String(bytes))
        if (frame.type !== "command" || !frame.command.startsWith("shell_")) return
        if (frame.command === "shell_input") {
          arrived.push(performance.now())
          const seq = chunks.length + 1
          const body = JSON.parse(unseal(roomKey, frame.args.ct))
          expect(frame.args).toEqual({ shellId, inputId, seq, ct: expect.any(String), enc: 1 })
          expect(body).toEqual({ type: "shell.input", room, shellId, inputId, seq, data: expect.any(String) })
          chunks.push(body.data)
          const timer = setTimeout(() => {
            timers.delete(timer)
            reply(frame.id, { ok: true, inputId, shellId, seq })
          }, ackDelay)
          timers.add(timer)
        } else if (frame.command !== "shell_open") reply(frame.id, { ok: true })
      })
      await expect(page.locator('[data-cw-id="pi-shell-encrypted"]:visible')).toHaveCount(1)
      const terminal = page.locator('[data-cw-id="pi-shell-viewport"]:visible')
      await terminal.click()
      const input = "abcdefghijklmnpqrstuvwxyz"
      await page.keyboard.type(input, { delay: 9 })
      await page.keyboard.insertText("自测📚")
      await page.keyboard.press("ArrowLeft")
      await page.keyboard.press("Control+c")
      await expect.poll(() => chunks.join(""), { timeout: 6000 }).toBe(input + "自测📚\x1b[D\x03")
      const elapsed = Math.round(arrived.at(-1)! - arrived[0])
      console.log(JSON.stringify({ phone, ackDelay, elapsed, frames: chunks.length }))
      expect(chunks.length).toBeLessThan(16)
      if (phone) {
        await expect.poll(() => timers.size).toBe(0)
        await page.evaluate(() => {
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
            readText: () => new Promise<string>(resolve => {
              Object.assign(window, { resolveClipboard: resolve })
              document.documentElement.setAttribute("data-clipboard-requested", "")
            }),
          } })
        })
        await page.locator('[data-cw-id="pi-shell-key-paste"]').click()
        await expect(page.locator("html[data-clipboard-requested]")).toHaveCount(1)
        await page.locator('[data-cw-id="pi-shell-restart"]').click()
        const restart = await host.type("command", (frame: { command: string }) => frame.command === "shell_open")
        expect(restart.args.reset).toBe(true)
        chunks.length = 0
        shellId = "sh_000011112222"
        inputId = randomBytes(16).toString("hex")
        opened(restart.id)
        await expect(page.locator('[data-cw-id="pi-shell-encrypted"]:visible')).toHaveCount(1)
        await page.evaluate(() => (window as unknown as { resolveClipboard(text: string): void }).resolveClipboard("old clipboard"))
        await terminal.click()
        await page.keyboard.type("fresh")
        await expect.poll(() => chunks.join("")).toBe("fresh")
        await expect.poll(() => timers.size).toBe(0)
        expect(chunks.join("")).toBe("fresh")
      }
    } finally {
      for (const timer of timers) clearTimeout(timer)
      await close()
    }
  })
}
