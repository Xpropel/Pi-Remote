import { createRequire } from "node:module"
import { rmSync } from "node:fs"
import { expect, type Page } from "@playwright/test"
import { randomBytes, randomUUID } from "node:crypto"
import { sealRoomKey } from "../src/relay/contentDecrypt"
import { createIdentityBackup } from "../src/pi/settings/pages/identityBackup"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"

type TestRelay = Awaited<ReturnType<typeof openDataRelay>>["relay"]
type Controller = Pick<Awaited<ReturnType<Awaited<ReturnType<typeof openDataRelay>>["connect"]>>, "auth" | "send" | "next">

// Use an independent local administrator to change a reviewed enrollment
// through the same operations as a browser. Keep the original socket open.
export async function changeViewer(relay: TestRelay, controller: Controller, viewerId: string, admin: boolean | null) {
  const { auth, send, next } = controller
  const scope = { ifAccountId: auth.accountId, ifBoot: auth.boot }
  const adminToken = relay.cfg.adminToken
  const request = async (frame: Record<string, unknown>) => {
    const id = randomUUID()
    send({ ...frame, id, adminToken })
    const reply = await next((message: { id?: string }) => message.id === id)
    expect(reply.ok).toBe(true)
    return reply.data
  }
  const { viewers } = await request({ type: "query", op: "viewers.list", params: scope })
  const { registration, name } = viewers.find((v: { viewerId: string }) => v.viewerId === viewerId)
  const params = { ...scope, viewerId, ifRegistration: registration }
  const mutation = { type: "mutation", idempotencyKey: randomUUID() }
  if (admin === null) return request({ ...mutation, op: "viewers.revoke", params })
  return request({ ...mutation, op: "viewers.update", params: { ...params, name, admin } })
}

export async function register(page: Page, relay: TestRelay, admin: string, enrollment: { administrator?: boolean; name?: string } = {}) {
  const requests: string[] = []
  const received: string[] = []
  // Observe protocol decisions only. Never collect credentials, public-key
  // frames, transport signatures or application content in the trace.
  const attempts: string[] = []
  const authority: string[] = []
  const policyAuth: string[] = []
  const access: boolean[] = []
  const failures: string[] = []
  let viewerId = ""
  let holdList = false
  let resume: (() => void) | undefined
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
    const server = client.connectToServer()
    client.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type } = frame
      if (type === "auth") attempts.push(frame.keyFp ? "key" : "token")
      if (type === "mutation" && frame.op === "viewers.register") {
        viewerId = frame.params.viewerId
        requests.push(frame.op)
      }
      if (type === "approval_gate_switch" || (type === "command" &&
          ["get_active_tools", "get_all_tools", "get_approval_policy", "set_active_tools", "set_approval_policy"].includes(frame.command))) {
        const signed = !!frame.adminSig && !!frame.adminNonce && frame.adminBy === viewerId &&
          Number.isSafeInteger(frame.adminTs) && !!frame.id && !("adminToken" in frame)
        policyAuth.push((frame.command ?? type) + ":" + (signed ? "signature" :
          ("adminToken" in frame || "adminSig" in frame) ? "other" : "none"))
      }
      if (frame.op === "viewers.list" || frame.op === "viewers.revoke" || frame.op === "viewers.update") {
        const signed = !!frame.adminSig && !!frame.adminNonce && frame.adminBy === viewerId && Number.isSafeInteger(frame.adminTs)
        authority.push(frame.op + ":" + (signed && !("adminToken" in frame) ? "signature" :
          !("adminSig" in frame) && !!frame.adminToken ? "token" : "invalid"))
      }
      if (["ack_report", "content_key_request", "content_key_grant"].includes(type)) requests.push(type)
      server.send(raw)
    })
    server.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type } = frame
      if (type === "update" && frame.op === "viewer.access") access.push(frame.data.viewerAdmin)
      if (type === "auth_result" && !frame.ok) failures.push(frame.code)
      if (type === "result" && frame.op === "viewers.list" && holdList) {
        holdList = false
        resume = () => client.send(raw)
        return
      }
      if (["content_key_request", "content_key_grant"].includes(type)) received.push(type)
      client.send(raw)
    })
  })
  const home = "http://127.0.0.1:" + relay.viewerPort + "/"
  await page.goto(home)
  await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const open = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Device", exact: true }).click()
  }
  await open()
  await page.getByRole("button", { name: "Enable viewer identity", exact: true }).click()
  await page.locator("[data-pi-registration] input").fill(admin)
  const role = page.locator("[data-viewer-enrollment]").getByRole("checkbox", { name: "Administrator" })
  await expect(role).not.toBeChecked()
  if (enrollment.name) await page.getByLabel("Display name (optional)", { exact: true }).fill(enrollment.name)
  if (enrollment.administrator !== false) await role.check()
  await page.getByRole("checkbox", { name: /I understand the risk/ }).check()
  await page.getByRole("button", { name: "Confirm enable", exact: true }).click()
  await expect.poll(() => requests.filter(t => t === "content_key_request").length).toBe(1)
  await expect(page.getByText(/waiting for the account content key/).first()).toBeVisible()
  return {
    requests, received, open, attempts, authority, access, failures, policyAuth, viewerId,
    holdNextList: () => { holdList = true },
    held: () => !!resume,
    release: () => { resume?.(); resume = undefined },
  }
}

export async function restoreBackup(page: Page, ack = randomBytes(32)) {
  // Generate in memory only. The real browser import path must report
  // the recovered key before an existing waiter can receive a grant.
  const passphrase = randomUUID()
  const pkg = await createIdentityBackup({ ack, passphrase })
  await page.getByRole("button", { name: "Import backup", exact: true }).click()
  const picker = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "Choose backup file", exact: true }).click()
  await (await picker).setFiles({ name: "test-backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(pkg)) })
  await page.getByLabel("Backup password", { exact: true }).fill(passphrase)
  await page.getByRole("button", { name: "Import and restore content key", exact: true }).click()
  await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
  return pkg.ackFp
}

/** Real disposable authenticated host and viewer. No remote Pi or
 * machine profile is needed for browser protocol tests. */
export async function openKeyedRoom(page: Page, requireAdminForCommands = false) {
  const load = createRequire(import.meta.url)
  const { boot, control, genDeviceKeys, pairDeviceWithKeys, deviceKeyAuth, reportKey, keyBarrier } = load("../../test/helpers/key-room.cjs")
  const { sealAckText } = load("../../deploy/lib/attach-launch.cjs")
  const relay = await boot({ viewerHost: "127.0.0.1", localHost: "127.0.0.1", persistTranscripts: true, requireAdminForCommands })
  const cleanup: Array<() => void> = []
  const room = "notebook", deviceId = "laptop"
  try {
    const viewer = await register(page, relay, relay.cfg.adminToken)
    const accountKey = randomBytes(32)
    const ackFp = await restoreBackup(page, accountKey)
    await expect.poll(() => viewer.requests.at(-1)).toBe("ack_report")
    const admin = await control({ after: (close: () => void) => cleanup.push(close) }, relay)
    const registration = genDeviceKeys()
    await pairDeviceWithKeys(relay, admin, deviceId, registration)
    const { conn: computer } = await deviceKeyAuth(relay, deviceId, registration)
    cleanup.push(() => computer.close())
    await reportKey(computer, ackFp)
    computer.send({ type: "device_register", device: {
      id: deviceId, name: "Laptop", platform: "linux", requiresSealedContent: true, sessionAccess: "all", projects: ["/laptop"],
    } })
    await computer.type("room_list")
    const { conn: host } = await deviceKeyAuth(relay, deviceId, registration)
    cleanup.push(() => host.close())
    await reportKey(host, ackFp)
    const roomKey = randomBytes(32)
    const key = await crypto.subtle.importKey("raw", accountKey, { name: "AES-GCM" }, false, ["encrypt"])
    const rckWrap = await sealRoomKey(key, roomKey)
    host.send({ type: "room_register", room: {
      id: room, accountId: "admin", deviceId, cwd: "/laptop", platform: "linux", epoch: 1,
      instance: "laptop-1", sessionName: "Notebook", enc: 1, ackFp, rckWrap,
    } })
    await host.type("room_registered")
    const show = async () => {
      await page.getByRole("button", { name: "Return to session", exact: true }).click()
      const row = page.locator('[data-pi-row-key="notebook"]:visible').first()
      await expect(page.locator('.sb-wsrow-main:visible, [data-pi-row-key="notebook"]:visible').first()).toBeVisible()
      if (!await row.isVisible()) await page.locator('.sb-wsrow-main[aria-expanded="false"]').first().click()
      await row.click()
    }
    return { control: admin, relay, host, room, roomKey, deviceId, viewer, show, sealAckText, keyBarrier, close }
  } catch (error) {
    await close()
    throw error
  }

  async function close() {
    await page.close()
    for (const close of cleanup.reverse()) close()
    await relay.close()
    rmSync(relay.__dir, { recursive: true, force: true })
  }
}
