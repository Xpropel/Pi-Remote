import { expect, test, type Page } from "@playwright/test"
import { once } from "node:events"
import { createRequire } from "node:module"
import { computer } from "./profileComputer"
import { qrImage } from "./qrImage"

const WS = createRequire(import.meta.url)("ws")

async function claim(port: number, code: string, name: string) {
  const socket = new WS("ws://127.0.0.1:" + port)
  try {
    await once(socket, "open")
    const reply = once(socket, "message")
    socket.send(JSON.stringify({ type: "pair", proto: 5, code, device: { name, platform: "linux" } }))
    const [raw] = await reply
    return JSON.parse(String(raw))
  } finally { socket.close() }
}

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " cancels an unused pairing, resumes the same intent and revokes the reviewed registration", async ({ page }) => {
    const offers: { key: string; replacing?: string }[] = []
    const cancellations: string[] = []
    const revocations: string[] = []
    const replies: { code: string; pairRef: string }[] = []
    let drop = "pairings.create"
    const unexpected: string[] = []
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, viewer => {
      const relay = viewer.connectToServer()
      viewer.onMessage(raw => {
        const f = JSON.parse(String(raw))
        if (f.op === "pairings.create") offers.push({ key: f.idempotencyKey, replacing: f.params.replacePairRef })
        if (f.op === "pairings.cancel") cancellations.push(f.idempotencyKey)
        if (f.op === "devices.revoke") revocations.push(f.params.ifPairRef)
        const managing = f.op === "viewers.list" || (f.type === "mutation" &&
          ["pairings.create", "pairings.cancel", "devices.revoke"].includes(f.op))
        if (f.type === "pair_create" || f.type === "device_revoke" || (f.adminToken && !managing)) unexpected.push(f.type)
        relay.send(raw)
      })
      relay.onMessage(raw => {
        const f = JSON.parse(String(raw))
        if (f.type === "result" && f.ok && f.op === "pairings.create") replies.push(f.data)
        if (f.type === "result" && f.ok && f.op === drop) {
          // The relay committed the change, but the viewer cannot use the
          // receipt. Do not wait for a wall clock timeout to test retries.
          drop = ""
          viewer.send(JSON.stringify({ ...f, data: {} }))
        } else viewer.send(raw)
      })
    })
    const { host, credential, close } = await computer(page, phone)
    try {
      await page.getByRole("button", { name: "Device", exact: true }).first().click()
      const panel = page.locator(phone ? '[data-sm-page="devices"]' : '[data-settings-page="devices"]')
      const open = () => panel.getByText("Add device", { exact: true }).first().click()
      const dialog = page.locator("[data-pi-device-pairing]")
      const button = (name: string) => dialog.getByRole("button", { name, exact: true })
      const shown = dialog.locator("[data-pi-pair-code]")
      await open()
      await expect(button("Generate pairing code")).toBeDisabled()
      await dialog.getByLabel("Admin token", { exact: true }).fill(credential)
      await button("Use in this tab").click()
      await button("Generate pairing code").click()
      await expect(dialog.getByRole("alert")).toContainText("No confirmation")
      await expect(shown).toHaveCount(0)
      expect(offers.length).toBe(1)
      await button("Check previous request").click()
      await expect(shown).toHaveAttribute("aria-label", replies[0].code)
      expect(offers[1]).toEqual(offers[0])
      expect(replies[1].pairRef).toBe(replies[0].pairRef)
      await page.getByRole("button", { name: "Done", exact: true }).last().click()
      await expect(dialog).toHaveCount(0)
      await open()
      await expect(shown).toHaveCount(0)
      await button("Check previous request").click()
      await expect(shown).toHaveAttribute("aria-label", replies[0].code)
      expect(offers[2]).toEqual(offers[0])
      await button("Regenerate").click()
      await expect.poll(() => replies.length).toBe(4)
      await expect(shown).toHaveAttribute("aria-label", replies[3].code)
      expect(offers[3].replacing).toBe(replies[0].pairRef)
      expect(offers[3].key).not.toEqual(offers[0].key)
      expect((await claim(host.relay.localPort, replies[0].code, "Old offer")).ok).toBe(false)
      drop = "pairings.cancel"
      await button("Cancel pairing code").click()
      await expect(shown).toHaveCount(0)
      await button("Retry cancellation").click()
      await expect(dialog.getByRole("status")).toContainText("Pairing code cancelled")
      expect(cancellations).toEqual([cancellations[0], cancellations[0]])
      expect((await claim(host.relay.localPort, replies[3].code, "Cancelled")).ok).toBe(false)
      await button("Generate pairing code").click()
      await expect(shown).toBeVisible()
      await expect.poll(() => replies.length).toBe(5)
      const current = replies[4]
      const foreign = await host.connect()
      const unrelated = await foreign.mutate("pairings.create", { ifBoot: foreign.auth.boot, ifAccountId: "admin" }, { adminToken: credential })
      expect((await claim(host.relay.localPort, unrelated.data.code, "Other computer")).ok).toBe(true)
      await expect(dialog.getByText("Other computer", { exact: true })).toBeVisible()
      await expect(shown).toHaveAttribute("aria-label", current.code)
      const registration = await claim(host.relay.localPort, current.code, "Laptop")
      expect(registration.ok).toBe(true)
      await expect(dialog.locator("[data-pi-pair-done]")).toContainText("Laptop")
      await expect(shown).toHaveCount(0)
      const laptop = dialog.locator('[data-pi-roster="' + registration.deviceId + '"]')
      await laptop.getByRole("button", { name: "Revoke", exact: true }).click()
      expect(revocations).toEqual([])
      await laptop.getByRole("button", { name: "Click revoke again" }).click()
      await expect.poll(() => revocations).toEqual([current.pairRef])
      await expect.poll(() => host.relay.index.hasDeviceToken("admin", registration.deviceId)).toBe(false)
      await expect(dialog.locator("[data-pi-pair-done]")).toHaveCount(0)
      expect(unexpected).toEqual([])
      expect(await page.evaluate(secrets => [location.href, ...Object.values(localStorage), ...Object.values(sessionStorage)]
        .some(entry => secrets.some(value => String(entry).includes(value))), [credential, ...replies.map(r => r.code)])).toBe(false)
    } finally { await close() }
  })
}

test("losing a delegated administrator role retires its open code only", async ({ page }) => {
  const { changeViewer, register } = await import("./keyedRoom")
  const { randomUUID } = await import("node:crypto")
  const { openDataRelay } = await import("../../test/helpers/data-relay.mjs")
  const adminToken = randomUUID()
  const host = await openDataRelay({ adminToken, requireAdminForCommands: false })
  try {
    const { viewerId, access } = await register(page, host.relay, adminToken)
    const controller = await host.connect()
    const other = await controller.mutate("pairings.create", {
      ifAccountId: controller.auth.accountId, ifBoot: controller.auth.boot,
    }, { adminToken })
    await page.getByText("Add device", { exact: true }).first().click()
    const dialog = page.locator("[data-pi-device-pairing]")
    const code = dialog.locator("[data-pi-pair-code]")
    const generate = dialog.getByRole("button", { name: "Generate pairing code", exact: true })
    await expect(dialog.getByText("Using this viewer’s administrator access.")).toBeVisible()
    await generate.click()
    await expect(code).toBeVisible()
    const issued = (await code.getAttribute("aria-label"))!
    await changeViewer(host.relay, controller, viewerId, false)
    await expect.poll(() => access.at(-1)).toBe(false)
    await expect(code).toHaveCount(0)
    await expect(generate).toBeDisabled()
    expect((await claim(host.relay.localPort, issued, "Withdrawn")).ok).toBe(false)
    expect((await claim(host.relay.localPort, other.data.code, "Independent")).ok).toBe(true)
  } finally {
    await page.close()
    await host.close()
  }
})

test("a real disconnect after issuance waits for an explicit retry and returns the same code", async ({ page }) => {
  let logins = 0
  const keys: string[] = []
  let lost: string | undefined
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, viewer => {
    const relay = viewer.connectToServer()
    viewer.onMessage(raw => {
      const f = JSON.parse(String(raw))
      if (f.op === "pairings.create") keys.push(f.idempotencyKey)
      relay.send(raw)
    })
    relay.onMessage(raw => {
      const f = JSON.parse(String(raw))
      if (f.type === "auth_result" && f.ok) logins++
      if (!lost && f.type === "result" && f.op === "pairings.create" && f.ok) {
        lost = f.data.code
        void viewer.close({ code: 1012, reason: "Service interruption" })
        void relay.close()
      } else viewer.send(raw)
    })
  })
  const { credential, close } = await computer(page, true)
  try {
    await page.getByRole("button", { name: "Device", exact: true }).first().click()
    const open = () => page.locator('[data-sm-page="devices"]').getByText("Add device", { exact: true }).first().click()
    await open()
    const dialog = page.locator("[data-pi-device-pairing]")
    await dialog.getByLabel("Admin token", { exact: true }).fill(credential)
    await dialog.getByRole("button", { name: "Use in this tab" }).click()
    await dialog.getByRole("button", { name: "Generate pairing code", exact: true }).click()
    await expect.poll(() => logins, { timeout: 15_000 }).toBeGreaterThan(1)
    if (!(await dialog.isVisible())) await open()
    await expect(dialog.locator("[data-pi-pair-code]")).toHaveCount(0)
    const retry = dialog.getByRole("button", { name: "Check previous request", exact: true })
    await expect(retry).toBeEnabled()
    expect(keys.length).toBe(1)
    await retry.click()
    await expect(dialog.locator("[data-pi-pair-code]")).toHaveAttribute("aria-label", lost!)
    expect(keys).toEqual([keys[0], keys[0]])
  } finally { await close() }
})

for (const keyed of [false, true]) {
  test((keyed ? "desktop key" : "phone token") + " approves the reviewed QR request and checks a lost receipt without pairing twice", async ({ page }) => {
    const { randomUUID, sign } = await import("node:crypto")
    const { openDataRelay } = await import("../../test/helpers/data-relay.mjs")
    const { register, restoreBackup } = await import("./keyedRoom")
    const load = createRequire(import.meta.url)
    const { genDeviceKeys, client } = load("../../test/helpers/key-room.cjs")
    const { newPairCode } = load("../../relay/pairing.js")
    const adminToken = randomUUID()
    const host = await openDataRelay({ adminToken, requireAdminForCommands: false })
    const { relay } = host
    const device = client(relay.localPort)
    const wire = { reviews: 0, legacy: false, leaked: false, approvals: [] as string[], keys: [] as string[], grants: [] as boolean[] }
    try {
      if (keyed) {
        await register(page, relay, adminToken)
        await restoreBackup(page)
        await page.goto("about:blank")
      } else {
        await page.setViewportSize({ width: 320, height: 750 })
      }
      await device.opened
      const code = newPairCode(new Map())
      const { signPriv, signPub, boxPub } = genDeviceKeys()
      const keys = { signPub, boxPub, pop: sign(null, Buffer.from(code), signPriv).toString("base64") }
      device.send({ type: "pair_request", proto: 5, code, keys,
        device: { id: "link-test", name: "Studio computer", platform: "linux" } })
      const ticket = await device.type("pair_request_result")
      expect(ticket.ok).toBe(true)
      let drop = true
      await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
        const server = client.connectToServer()
        client.onMessage(raw => {
          const f = JSON.parse(String(raw))
          if (["pair_lookup", "pair_approve"].includes(f.type)) wire.legacy = true
          if (f.op === "pairings.lookup") {
            wire.reviews++
            if (f.params.code !== code || f.adminToken || f.adminSig) wire.leaked = true
          }
          if (f.op === "pairings.approve") {
            if (f.code || f.params.code || !f.params.ifPairRef) wire.leaked = true
            wire.approvals.push(f.adminSig && !f.adminToken ? "signature" : f.adminToken === adminToken && !f.adminSig ? "token" : "invalid")
            wire.keys.push(f.idempotencyKey)
            wire.grants.push(!!f.params.contentKeyGrant)
          }
          server.send(raw)
        })
        server.onMessage(raw => {
          const f = JSON.parse(String(raw))
          if (f.type === "result" && f.op === "pairings.approve" && f.ok) {
            if ("deviceToken" in f.data || "contentKeyGrant" in f.data || "code" in f.data) wire.leaked = true
            if (drop) {
              drop = false
              client.send(JSON.stringify({ ...f, data: {} }))
              return
            }
          }
          client.send(raw)
        })
      })
      await page.goto("http://127.0.0.1:" + relay.viewerPort + "/#pair=" + ticket.code)
      await expect(page.getByRole("heading", { name: "Link a new device" })).toBeVisible()
      if (!keyed) {
        await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
        await page.getByRole("button", { name: "Sign in", exact: true }).click()
      }
      await expect(page.getByText("Studio computer", { exact: true })).toBeVisible()
      await expect(page.getByText(ticket.checkDigits.split("").join(" "), { exact: true })).toBeVisible()
      expect(await page.evaluate(() => location.hash)).toBe("")
      expect(wire.approvals).toHaveLength(0)
      const confirm = page.getByRole("button", { name: "Confirm link", exact: true })
      if (keyed) {
        await expect(page.getByText("Using this viewer’s administrator access.")).toBeVisible()
        await expect(page.getByLabel("Admin token", { exact: true })).toHaveCount(0)
      } else {
        await expect(confirm).toBeDisabled()
        await page.getByLabel("Admin token", { exact: true }).fill(adminToken)
        await page.getByRole("button", { name: "Use in this tab" }).click()
      }
      await confirm.click()
      const paired = await device.type("pair_result")
      expect(paired.ok).toBe(true)
      expect(paired.keyRegistered).toBe(true)
      expect(!!paired.contentKeyGrant).toBe(keyed)
      await page.getByRole("button", { name: "Check previous request", exact: true }).click()
      await expect(page.getByRole("status")).toHaveText("Linked")
      expect(new Set(wire.keys).size).toBe(1)
      expect(wire.approvals).toEqual(keyed ? ["signature", "signature"] : ["token", "token"])
      expect(wire.grants).toEqual([keyed, keyed])
      expect(wire.reviews).toBe(1)
      expect(wire.legacy || wire.leaked).toBe(false)
      expect(device.frames.filter((f: { type: string }) => f.type === "pair_result")).toHaveLength(1)
      expect(await page.evaluate(secrets => [location.href, ...Object.values(localStorage), ...Object.values(sessionStorage)]
        .some(value => secrets.some(secret => String(value).includes(secret))), [code, ticket.code, adminToken])).toBe(false)
    } finally {
      await page.close()
      device.close()
      await host.close()
    }
  })
}

async function pairingDevices(page: Page, count: number) {
  const { sign } = await import("node:crypto")
  const { openDataRelay } = await import("../../test/helpers/data-relay.mjs")
  const load = createRequire(import.meta.url)
  const { genDeviceKeys, client } = load("../../test/helpers/key-room.cjs")
  const { newPairCode } = load("../../relay/pairing.js")
  const host = await openDataRelay()
  const { relay } = host
  const devices = Array.from({ length: count }, () => client(relay.localPort))
  const origin = "http://127.0.0.1:" + relay.viewerPort + "/"
  const seen: string[] = []
  const close = async () => {
    await page.close()
    for (const device of devices) device.close()
    await host.close()
  }
  try {
    const tickets = await Promise.all(devices.map(async (device, i) => {
      await device.opened
      const code = newPairCode(new Map())
      const { signPriv, signPub, boxPub } = genDeviceKeys()
      const keys = { signPub, boxPub, pop: sign(null, Buffer.from(code), signPriv).toString("base64") }
      device.send({ type: "pair_request", proto: 5, code, keys,
        device: { id: "scan-" + i, name: "Computer " + i, platform: "linux" } })
      const ticket = await device.type("pair_request_result")
      expect(ticket.ok).toBe(true)
      return ticket
    }))
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, socket => {
      const server = socket.connectToServer()
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op?.startsWith("pairings.")) seen.push(frame.op)
        server.send(raw)
      })
    })
    return { devices, tickets, origin, seen, relay, close }
  } catch (error) {
    await close()
    throw error
  }
}

test("a second scan replaces the pairing review even on the same native login", async ({ page }) => {
  const { devices, tickets, origin, seen, relay, close } = await pairingDevices(page, 2)
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.addInitScript(() => {
      localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
      Object.assign(window, {
        androidBridge: { postMessage() {} },
        Capacitor: {
          PluginHeaders: [{ name: "App", methods: [
            { name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" },
            { name: "getLaunchUrl", rtype: "promise" },
          ] }],
          nativeCallback(plugin: string, method: string, opts: { eventName: string }, callback: unknown) {
            if (plugin === "App" && method === "addListener" && opts.eventName === "appUrlOpen") {
              Object.assign(window, { scan: callback })
            }
            return opts.eventName
          },
          async nativePromise() { return {} },
        },
      })
    })
    const token = relay.cfg.viewerToken
    await page.goto(origin + "#" + new URLSearchParams({ t: token, pair: tickets[0].code }))
    await expect(page.getByText("Computer 0", { exact: true })).toBeVisible()
    await page.getByLabel("Admin token", { exact: true }).fill("first-draft")
    await page.waitForFunction(() => typeof Reflect.get(window, "scan") === "function")
    await page.evaluate(url => Reflect.get(window, "scan")({ url }),
      "pi-remote://connect?" + new URLSearchParams({ url: origin, token, pair: tickets[1].code }))
    await expect(page.getByText("Computer 1", { exact: true })).toBeVisible()
    await expect(page.getByText("Computer 0", { exact: true })).toHaveCount(0)
    await expect(page.getByText(tickets[1].checkDigits.split("").join(" "), { exact: true })).toBeVisible()
    await expect(page.getByLabel("Admin token", { exact: true })).toHaveValue("")
    expect(seen).toEqual(["pairings.lookup", "pairings.lookup"])
    for (const device of devices) expect(device.frames.some((f: { type: string }) => f.type === "pair_result")).toBe(false)
  } finally {
    await close()
  }
})

for (const source of ["pasted address", "pasted viewer field", "album", "album with viewer token"] as const) {
  test("sign-in keeps a computer pairing for explicit review via " + source, async ({ page }) => {
    const { devices, tickets, origin, seen, relay, close } = await pairingDevices(page, 1)
    const ticket = tickets[0]
    try {
      const automatic = source === "album with viewer token"
      const url = origin + "#" + new URLSearchParams({ pair: ticket.code, ...(automatic ? { t: relay.cfg.viewerToken } : {}) })
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto("/")
      const token = page.getByLabel("Viewer token", { exact: true })
      const address = page.getByLabel("Relay server address", { exact: true })
      if (source === "pasted viewer field") {
        await token.fill(url)
      } else {
        await page.getByRole("button", { name: "Switch server", exact: true }).click()
        if (source === "pasted address") {
          await address.fill(url)
        } else {
          await page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles(await qrImage(page, url, true))
        }
      }
      if (!automatic) {
        await expect(address).toHaveValue(origin.replace("http:", "ws:"))
        await expect(page.getByText("Sign in to review this computer before granting access.")).toBeVisible()
        await expect(token).toHaveValue("")
        expect(seen).toEqual([])
        await token.fill(relay.cfg.viewerToken)
        await token.press("Enter")
      }
      await expect(page.getByText("Computer 0", { exact: true })).toBeVisible()
      await expect(page.getByText(ticket.checkDigits.split("").join(" "), { exact: true })).toBeVisible()
      await expect(page.getByText(new URL(origin).host, { exact: true })).toBeVisible()
      expect(await page.evaluate(code => [location.href, JSON.stringify(history.state), JSON.stringify(localStorage),
        JSON.stringify(sessionStorage), document.body.innerText].some(text => text.includes(code)), ticket.code)).toBe(false)
      expect(seen).toEqual(["pairings.lookup"])
      await page.getByRole("button", { name: "Not this device" }).click()
      await expect(page.getByRole("heading", { name: "Link a new device" })).toHaveCount(0)
      expect(devices[0]!.frames.some((f: { type: string }) => f.type === "pair_result")).toBe(false)
      expect(seen).toEqual(["pairings.lookup"])
    } finally {
      await close()
    }
  })
}

for (const action of ["cancel", "change the relay", "paste another link"] as const) {
  test("the form forgets the previous pairing when you " + action, async ({ page }) => {
    const { tickets, origin, seen, relay, close } = await pairingDevices(page, 2)
    try {
      await page.goto("/")
      await page.getByRole("button", { name: "Switch server", exact: true }).click()
      const address = page.getByLabel("Relay server address", { exact: true })
      const token = page.getByLabel("Viewer token", { exact: true })
      const pending = page.getByText("Sign in to review this computer before granting access.")
      await address.fill(origin)
      await token.fill("earlier-draft")
      await address.fill(origin + "#pair=" + tickets[0].code)
      await expect(token).toHaveValue("")
      await expect(pending).toBeVisible()
      if (action === "cancel") {
        await page.getByRole("button", { name: "Cancel", exact: true }).click()
      } else if (action === "change the relay") {
        await address.fill("https://other.example/")
        await expect(pending).toHaveCount(0)
        await address.fill(origin)
      } else {
        await token.fill(origin + "#pair=" + tickets[1].code)
      }
      if (action !== "paste another link") await expect(pending).toHaveCount(0)
      await token.fill(relay.cfg.viewerToken)
      await token.press("Enter")
      if (action === "paste another link") {
        await expect(page.getByText("Computer 1", { exact: true })).toBeVisible()
        expect(seen).toEqual(["pairings.lookup"])
      } else {
        await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible()
        expect(seen).toEqual([])
      }
    } finally {
      await close()
    }
  })
}

test("a rejected first sign-in can retry without reconnecting the failed credential", async ({ page }) => {
  const { openDataRelay } = await import("../../test/helpers/data-relay.mjs")
  const { relay, close } = await openDataRelay()
  const attempts: string[] = []
  try {
    const endpoint = "http://127.0.0.1:" + relay.viewerPort + "/"
    await page.routeWebSocket(endpoint.replace("http:", "ws:"), socket => {
      const server = socket.connectToServer()
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "auth") attempts.push(frame.token === relay.cfg.viewerToken ? "correct" : "incorrect")
        server.send(raw)
      })
    })
    await page.goto("/")
    await page.getByRole("button", { name: "Switch server", exact: true }).click()
    await page.getByLabel("Relay server address", { exact: true }).fill(endpoint)
    const input = page.getByLabel("Viewer token", { exact: true })
    await input.fill("rejected-credential")
    await input.press("Enter")
    await expect(page.getByRole("alert")).toContainText("Incorrect token")
    await expect(input).toHaveValue("")
    expect(await page.evaluate(() => JSON.stringify(localStorage).includes("rejected-credential"))).toBe(false)
    await input.fill(relay.cfg.viewerToken)
    await input.press("Enter")
    await expect.poll(() => page.evaluate(expected =>
      JSON.parse(localStorage.getItem("pi_remote_login_v2") || "{}").viewer === expected, relay.cfg.viewerToken)).toBe(true)
    expect(attempts).toEqual(["incorrect", "correct"])
  } finally {
    await page.close()
    await close()
  }
})
