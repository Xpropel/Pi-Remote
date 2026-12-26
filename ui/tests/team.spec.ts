import { expect, test, type Page } from "@playwright/test"
import { createRequire } from "node:module"
import { join } from "node:path"
import { writeFileSync } from "node:fs"

const load = createRequire(import.meta.url)
const { service } = load("../../test/helpers/team.js")
const { enrollHost, startHost } = load("../../team/host.js")
const { testModel } = load("../../test/helpers/team-model.js")

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true })
const dialog = (page: Page) => page.getByRole("dialog")
const confirm = (page: Page, name: string) => dialog(page).getByRole("button", { name, exact: true }).click()
async function login(page: Page, key: string) {
  await field(page, "Member login key").fill(key)
  await button(page, "Sign in to team").click()
  await expect(page.getByRole("heading", { name: "Shared projects" })).toBeVisible()
}
// Commit the first mutation on the real service and lose only its receipt.
// The paged sidebar may concurrently GET the same /sessions URL.
async function loseFirstReceipt(page: Page, url: string) {
  const requests: string[] = []
  await page.route(url, async route => {
    if (route.request().method() !== "POST") return route.continue()
    requests.push(route.request().postDataJSON().request)
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    if (requests.length === 1) return route.abort("failed")
    return route.fulfill({ response })
  })
  return () => {
    expect(requests).toHaveLength(2)
    expect(requests[0]).toBeTruthy()
    expect(requests[1]).toBe(requests[0])
  }
}

async function noCredentials(page: Page) {
  const exposed = await page.evaluate(() => /pt[miehs]1\.[a-f0-9]{32}\./.test(
    JSON.stringify([localStorage, sessionStorage, location.href, performance.getEntriesByType("resource").map(e => e.name)])))
  expect(exposed).toBe(false)
}

const after: (() => void | Promise<void>)[] = []
const setup = () => service({ after: (fn: () => void) => after.push(fn) })
test.afterEach(async () => {
  while (after.length) await after.pop()!()
})

test("switching services, mistyped addresses and wrong-team keys never forward credentials", async ({ page }) => {
  const a = await setup()
  const b = await setup()
  const posts: string[] = []
  page.on("request", req => { if (req.method() === "POST") posts.push(req.url()) })
  await page.goto(a.base)
  await expect(field(page, "Team server address")).toHaveValue(a.base)
  await field(page, "Member login key").fill(b.owner.key)
  await button(page, "Sign in to team").click()
  await expect(page.getByRole("alert")).toContainText("different team")
  expect(posts).toEqual([])
  await field(page, "Team server address").fill("192.168.1.20:8443")
  await expect(page.getByText("https://192.168.1.20:8443")).toBeVisible()
  await expect(field(page, "Member login key")).toHaveValue("")
  await field(page, "Team server address").fill("http://192.168.1.20:8443")
  await field(page, "Member login key").fill(b.owner.key)
  await expect(button(page, "Sign in to team")).toBeDisabled()
  await button(page, "Personal").click()
  await expect(field(page, "Viewer token")).toHaveValue("")
  await expect(field(page, "Relay server address")).toHaveValue("")
  await field(page, "Relay server address").fill(a.base)
  await field(page, "Viewer token").fill(a.owner.key)
  await button(page, "Connect").click()
  await expect(page.getByRole("alert")).toContainText("Choose Team")
  await button(page, "Team").click()
  await expect(field(page, "Member login key")).toHaveValue("")
  await expect(field(page, "Team server address")).toHaveValue(a.base)
  await field(page, "Team server address").fill("localhost:8443")
  await expect(page.locator(".pt-destination")).toContainText("http://localhost:8443")
  await field(page, "Team server address").fill("127.0.0.1:8443")
  await expect(page.locator(".pt-destination")).toContainText("http://127.0.0.1:8443")
  await field(page, "Team server address").fill("[::1]:8443")
  await expect(page.locator(".pt-destination")).toContainText("http://[::1]:8443")
  await field(page, "Team server address").fill("localhost")
  await expect(page.locator(".pt-destination")).toContainText("http://localhost")
  await field(page, "Team server address").fill("127.0.0.1")
  await expect(page.locator(".pt-destination")).toContainText("http://127.0.0.1")
  await field(page, "Team server address").fill("[::1]")
  await expect(page.locator(".pt-destination")).toContainText("http://[::1]")
  await field(page, "Team server address").fill("https://localhost:8443")
  await expect(page.locator(".pt-destination")).toContainText("https://localhost:8443")
  await field(page, "Team server address").fill("localhost.example:8443")
  await expect(page.locator(".pt-destination")).toContainText("https://localhost.example:8443")
  await field(page, "Team server address").fill(a.base + "/?team=1&other=yes")
  await expect(field(page, "Team server address")).toHaveValue("")
  await field(page, "Team server address").fill(a.base + "/?team=1")
  await expect(field(page, "Team server address")).toHaveValue(a.base)
  await field(page, "Member login key").fill("personal-credential")
  await button(page, "Sign in to team").click()
  await expect(page.getByRole("alert")).toContainText("member key")
  expect(posts).toEqual([])
  await login(page, a.owner.key)
  await noCredentials(page)
  await button(page, "Sign out").click()
  await expect(field(page, "Member login key")).toHaveValue("")
  await page.reload()
  await expect(field(page, "Team server address")).toHaveValue(a.base)
  await expect(field(page, "Member login key")).toHaveValue("")
  await noCredentials(page)
})

test("desktop administrator, phone member, enrollment, shared Pi turn, revocation and key reset", async ({ page, browser }) => {
  const f = await setup()
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" })
  after.push(() => phone.close())
  const errors: string[] = []
  for (const p of [page, phone]) p.on("pageerror", e => errors.push(e.name))
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Manage members/ }).click()
  await button(page, "Invite member").click()
  await field(page, "Invited name").fill("Rin")
  await field(page, "Your member key").fill(f.owner.key)
  await confirm(page, "Invite member")
  const invitation = await field(page, "Invitation code").inputValue()
  await button(page, "Done").click()
  await phone.goto(f.base)
  await button(phone, "Claim a key with an invitation").click()
  await field(phone, "Invited name").fill("Rin")
  await field(phone, "Invitation code").fill(invitation)
  await button(phone, "Claim my key").click()
  const key = await field(phone, "Member login key").inputValue()
  await button(phone, "I saved my key").click()
  await button(phone, "Sign in to team").click()
  await expect(phone.getByText("No shared projects yet")).toBeVisible()
  await expect(phone.getByRole("button", { name: /Manage members/ })).toHaveCount(0)
  await noCredentials(phone)

  await button(page, "Projects").click()
  await button(page, "Register project").click()
  await field(page, "Device name").fill("Studio")
  await field(page, "Project name").fill("Atlas")
  await field(page, "Your member key").fill(f.owner.key)
  await confirm(page, "Register project")
  const code = await field(page, "Enrollment code").inputValue()
  await button(page, "Done").click()
  const dir = join(f.root, "worker")
  writeFileSync(join(f.root, "notes.txt"), "Local snapshot")
  await enrollHost({
    server: f.base, dir, code, root: f.root, grantOwner: true, share: ["notes.txt"],
    confirm: ({ project }: { project: { name: string } }) => project.name === "Atlas",
  })
  const real = process.env.PI_TEAM_TEST_LOCAL_PI === "1"
  const model = real ? await testModel(dir) : null
  if (model) after.push(() => model.close())
  const host = startHost({
    dir, execute: real ? undefined : (job: { message: string }, delta: (text: string) => void, signal: AbortSignal) => {
      delta("Team reply ")
      if (job.message.includes("keep stream open")) {
        return new Promise(resolve => signal.addEventListener("abort", () => resolve({ state: "interrupted" })))
      }
      return { state: "done", text: "Team reply confirmed" }
    },
  })
  after.push(() => host.close())
  await expect(page.getByText(/Studio.*Online/)).toBeVisible()
  await button(page, "Members").click()
  const edit = async (permissions: string[]) => {
    for (let attempt = 0; ; attempt++) {
      await page.getByRole("button", { name: /Rin/ }).first().click()
      for (const label of permissions) await dialog(page).getByRole("checkbox", { name: label, exact: true }).click()
      // A live running count refresh can legitimately invalidate the snapshot while the dialog is open.
      if (attempt < 2 && await dialog(page).getByText("The server changed.").isVisible()) {
        await button(page, "Cancel").click()
        continue
      }
      await confirm(page, "Review changes")
      break
    }
    await field(page, "Your member key").fill(f.owner.key)
    await confirm(page, "Apply changes")
    await expect(dialog(page)).toHaveCount(0)
  }
  await edit(["Start sessions", "Open shared files"])
  await expect(phone.getByRole("alert")).toContainText("sign-in")
  await login(phone, key)
  await phone.getByRole("button", { name: /Atlas/ }).click()
  await button(phone, "notes.txt").click()
  await expect(dialog(phone)).toContainText("Local snapshot")
  await button(phone, "Close").click()
  await button(phone, "New session").click()
  await field(phone, "Session title").fill("Roadmap")
  await confirm(phone, "Create session")
  await field(phone, "Message").fill("Team browser test")
  await button(phone, "Send").click()
  await expect(phone.getByText("Team reply confirmed")).toBeVisible({ timeout: 12000 })
  await field(phone, "Message").fill("keep stream open")
  await button(phone, "Send").click()
  await expect(phone.getByText("Team reply", { exact: true })).toBeVisible({ timeout: 12000 })
  await edit(["Send messages", "Open shared files"])
  await expect(phone.getByRole("alert")).toContainText("sign-in")
  await expect(phone.getByText("Team reply confirmed")).toHaveCount(0)
  await login(phone, key)
  await phone.getByRole("button", { name: /Atlas/ }).click()
  await expect(button(phone, "New session")).toHaveCount(0)
  await expect(button(phone, "notes.txt")).toHaveCount(0)
  await button(phone, "Roadmap").click()
  await expect(phone.getByText(/Read only\./)).toBeVisible()
  await expect(field(phone, "Message")).toHaveCount(0)
  await expect(phone.getByText("Team reply confirmed")).toBeVisible()
  await button(page, "Reset login key").click()
  await field(page, "Your member key").fill(f.owner.key)
  await confirm(page, "Reset login key")
  await expect(field(page, "Invitation code")).toBeVisible()
  await expect(phone.getByRole("alert")).toContainText("sign-in")
  await field(phone, "Member login key").fill(key)
  await button(phone, "Sign in to team").click()
  await expect(phone.getByRole("alert")).toContainText("Check your member key")
  await noCredentials(phone)
  await noCredentials(page)
  expect(errors).toEqual([])
  if (model) {
    expect(model.requests.length).toBe(2)
    expect(model.requests.every((r: { tools?: object[] }) => !r.tools?.length)).toBe(true)
    expect(JSON.stringify(model.requests[1])).toContain("Team browser test")
    expect(JSON.stringify(model.requests)).not.toContain("Local snapshot")
  }
})

test("a sleeping phone drops stale work and remains signed out if its key was reset while offline", async ({ page, context }) => {
  const f = await setup()
  const p = await f.project("Desktop")
  const member = await f.member("Phone user")
  await f.owner.edit(member.member.id, { [p.id]: 7 })
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Old thread" })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(f.base)
  await login(page, member.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await button(page, "Old thread").click()
  await field(page, "Message").fill("unsent draft")
  await context.setOffline(true)
  await expect(page.getByText(/Connection lost/)).toBeVisible()
  await context.setOffline(false)
  await expect(field(page, "Message")).toHaveValue("unsent draft")
  expect((await f.owner.call("sessions/" + thread.id)).messages).toEqual([])
  expect((await f.owner.call("projects/" + p.id)).pending).toEqual([])
  await context.setOffline(true)
  await expect(page.getByText(/Connection lost/)).toBeVisible()
  await f.owner.call("sessions/" + thread.id, { proof: f.owner.key }, 200, "DELETE")
  await context.setOffline(false)
  await expect(page.getByText("No sessions yet")).toBeVisible()
  await expect(button(page, "New session")).toBeVisible()
  await expect(page.getByText(/unsent draft/)).toHaveCount(0)
  await context.setOffline(true)
  await expect(page.getByText(/Connection lost/)).toBeVisible()
  await f.owner.call("members/" + member.member.id + "/reset", await f.owner.guard())
  await context.setOffline(false)
  await expect(page.getByRole("alert")).toContainText("sign-in")
  await expect(page.getByText("No sessions yet")).toHaveCount(0)
  await expect(field(page, "Member login key")).toHaveValue("")
  await noCredentials(page)
})

test("an obsolete administrator form cannot overwrite a newer role decision", async ({ page }) => {
  const f = await setup()
  const user = await f.member("Colleague")
  const second = await f.member("Second")
  await f.owner.edit(second.member.id, {}, { role: "admin" })
  const reviewer = await f.login(second.key)
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Manage members/ }).click()
  await page.getByRole("button", { name: /Colleague/ }).click()
  await dialog(page).getByRole("checkbox", { name: "Account enabled" }).uncheck()
  await confirm(page, "Review changes")
  await reviewer.edit(user.member.id, {}, { role: "admin" })
  await expect(dialog(page).getByRole("alert")).toContainText("The server changed")
  await expect(dialog(page).getByRole("button", { name: "Apply changes" })).toBeDisabled()
  await confirm(page, "Cancel")
  await page.getByRole("button", { name: /Colleague/ }).click()
  await expect(dialog(page).getByRole("checkbox", { name: "Account enabled" })).toBeChecked()
  await expect(dialog(page).getByRole("checkbox", { name: "Administrator" })).toBeChecked()
})

test("Android-sized Chinese login works at narrow widths in both color schemes", async ({ page }) => {
  const f = await setup()
  await page.addInitScript(() => Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } }))
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(f.base)
  await field(page, "Interface language").selectOption("zh-CN")
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
  await expect(page.locator("html")).toHaveAttribute("data-pi-platform", "android")
  const server = page.locator("#pt-address")
  await server.fill("192.168.1.20:8443")
  await expect(page.locator(".pt-destination")).toContainText("https://192.168.1.20:8443")
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(page.locator(".pt-login")).toBeVisible()
    await expect(page.locator("html")).toHaveAttribute("data-pi-theme", colorScheme)
    expect(await page.locator(".pt-login").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.locator(".pt-login .pt-link").click()
    await expect(page.locator(".pt-login fieldset input")).toHaveCount(3)
    await page.locator(".pt-login .pt-link").click()
  }
})

test("a separate trusted web origin can select a team and remembers only that address", async ({ page }) => {
  const web = await setup()
  const team = await service({ after: (fn: () => void) => after.push(fn) }, undefined, { allowedOrigins: [web.base] })
  await page.goto(web.base)
  await field(page, "Team server address").fill(team.base + "/?team=1")
  await login(page, team.owner.key)
  await expect(page.locator(".pt-header small")).toContainText(new URL(team.base).host)
  await button(page, "Sign out").click()
  await expect(field(page, "Member login key")).toHaveValue("")
  await page.reload()
  await expect(field(page, "Team server address")).toHaveValue(web.base)
  await field(page, "Member login key").fill(web.owner.key)
  await button(page, new URL(team.base).host).click()
  await expect(field(page, "Team server address")).toHaveValue(team.base)
  await expect(field(page, "Member login key")).toHaveValue("")
  await noCredentials(page)
  await login(page, team.owner.key)
  await button(page, "Sign out").click()
  await button(page, "Remove saved server").click()
  await expect(field(page, "Team server address")).toHaveValue("")
  await expect(page.locator(".pt-addresses")).toHaveCount(0)
})

test("separate approval, author cancellation of a schedule and deletion with fresh proof", async ({ page, browser }) => {
  const f = await setup()
  const project = await f.project("Desk", true)
  const reviewer = await f.member("Reviewer")
  await f.owner.edit(reviewer.member.id, { [project.id]: 35 })
  const session = await f.owner.call("projects/" + project.id + "/sessions", { title: "Planning" })
  const work = await f.connect(project.key, true)
  const peer = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
  after.push(() => peer.close())
  for (const [p, key] of [[page, f.owner.key], [peer, reviewer.key]] as const) {
    await p.goto(f.base)
    await login(p, key)
    await p.getByRole("button", { name: /Workspace/ }).click()
    await button(p, "Planning").click()
    await expect(field(p, "Message")).toBeVisible()
  }
  const tasks = (p: Page) => p.getByRole("button", { name: /Tasks 1/ })
  await field(page, "Message").fill("Review before delivery")
  await button(page, "Send").click()
  await tasks(page).click()
  await expect(dialog(page)).toContainText("Awaiting approval")
  await expect(dialog(page).getByRole("button", { name: "Approve" })).toHaveCount(0)
  await confirm(page, "Close")
  expect(work.frames.some((frame: { type: string }) => frame.type === "offer")).toBe(false)
  await tasks(peer).click()
  await expect(dialog(peer)).toContainText("Review before delivery")
  await confirm(peer, "Approve")
  const next = await work.wait("offer")
  work.send({ type: "claim", id: next.id })
  const run = await work.wait("run")
  expect(run.message).toBe("Review before delivery")
  work.send({ type: "result", id: next.id, state: "done", text: "A reviewed answer" })
  await expect(dialog(peer)).toContainText("No pending tasks")
  await confirm(peer, "Close")
  await expect(peer.getByText("A reviewed answer")).toBeVisible()
  await expect(page.getByText("A reviewed answer")).toBeVisible()
  await button(page, "Schedule message").click()
  await field(page, "Send at local time").fill("2099-01-15T09:05")
  await field(page, "Message").fill("A future message")
  await button(page, "Schedule").click()
  await tasks(page).click()
  await expect(dialog(page)).toContainText("A future message")
  await confirm(page, "Cancel")
  await expect(dialog(page)).toContainText("No pending tasks")
  await confirm(page, "Close")
  await expect(button(peer, "Delete session")).toHaveCount(0)
  await button(page, "Delete session").click()
  await field(page, "Your member key").fill(reviewer.key)
  await confirm(page, "Delete session")
  await expect(dialog(page).getByRole("alert")).toContainText("own member key")
  await field(page, "Your member key").fill(f.owner.key)
  await confirm(page, "Delete session")
  await expect(peer.getByText("No sessions yet")).toBeVisible()
  await expect(page.getByText("No sessions yet")).toBeVisible()
  await f.owner.call("sessions/" + session.id, null, 404)
})

test("a team file citation only opens a snapshot the server grants to that viewer", async ({ page }) => {
  const f = await setup()
  const names = ["复审结论.md", "13-审查发现与修复验收.csv", "79-剩余22字段触发与保护条件.csv"]
  const registration = await f.owner.call("projects", { ...await f.owner.guard(), name: "Review", device: "Desk" })
  const { key } = await f.anonymous("host/enroll", {
    code: registration.code, project: registration.id, approval: false, grant: { name: "Owner", bits: 127 },
    files: names.map((name, i) => ({ name, content: "Snapshot " + i + "\nTrusted second line\nLast line" })),
  })
  const session = await f.owner.call("projects/" + registration.id + "/sessions", { title: "Results" })
  const worker = await f.connect(key, true)
  const member = await f.member("Reader")
  await f.owner.edit(member.member.id, { [registration.id]: 1 })
  const reads: string[] = []
  page.on("request", req => { if (req.url().includes("/files/")) reads.push(req.url()) })
  await page.goto(f.base)
  await login(page, f.owner.key)
  const open = async () => {
    await page.getByRole("button", { name: /Review/ }).click()
    await button(page, "Results").click()
  }
  await open()
  await f.owner.call("sessions/" + session.id + "/messages", { message: "Files", request: crypto.randomUUID() })
  const offer = await worker.wait("offer")
  worker.send({ type: "claim", id: offer.id })
  await worker.wait("run")
  const body = names.join("、") + "。\n\n[Second line](./" + encodeURIComponent(names[1]) + "#L2) · hidden.csv · ../" + names[0]
  worker.send({ type: "delta", id: offer.id, text: body })
  const refs = page.locator("[data-pi-citation-pill]")
  await expect(refs).toHaveCount(4)
  worker.send({ type: "result", id: offer.id, state: "done", text: body })
  await expect(page.locator(".pt-thread")).not.toContainText("Pi · Running")
  await expect(refs).toHaveCount(4)
  expect(reads).toEqual([])
  for (const [i, name] of names.entries()) {
    await page.getByRole("link", { name, exact: true }).click()
    await expect(dialog(page).locator("pre")).toContainText("Snapshot " + i)
    await confirm(page, "Close")
  }
  await page.getByRole("link", { name: "Second line" }).click()
  await expect(dialog(page).locator("mark")).toHaveText("Trusted second line")
  expect(reads).toHaveLength(4)
  expect(reads.every(url => /\/files\/[0-9a-f]{32}$/.test(url))).toBe(true)
  await confirm(page, "Close")
  await button(page, "Sign out").click()
  await login(page, member.key)
  await open()
  await expect(page.locator(".pt-thread")).toContainText(names[0])
  await expect(refs).toHaveCount(0)
  await expect(page.locator(".pt-thread a")).toHaveCount(0)
  expect(reads).toHaveLength(4)
})

test("pagination never silently drops messages when more than 40 arrive and trims before 32 KB check", async ({ page, context }) => {
  const f = await setup()
  const project = await f.project("Busy")
  const session = await f.owner.call("projects/" + project.id + "/sessions", { title: "Long" })
  const worker = await f.connect(project.key, true)
  const addBatch = async (start: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const label = "msg-" + String(start + i).padStart(3, "0")
      await f.owner.call("sessions/" + session.id + "/messages", { message: label, request: crypto.randomUUID() })
      const offer = await worker.wait("offer")
      worker.send({ type: "claim", id: offer.id })
      await worker.wait("run")
      worker.send({ type: "result", id: offer.id, state: "interrupted", text: "" })
    }
  }
  await addBatch(1, 40)
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await button(page, "Long").click()
  await expect(page.getByText("msg-001")).toBeVisible()
  await expect(page.getByText("msg-040")).toBeVisible()

  // While scrolled up reading earlier messages, a burst of >40 new messages surfaces an explicit gap loader.
  await page.locator(".pt-transcript").evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")) })
  await context.setOffline(true)
  await expect(page.getByText(/Connection lost/)).toBeVisible()
  await addBatch(41, 45)
  await context.setOffline(false)
  await expect(page.getByText("msg-085")).toBeVisible()
  await expect(page.getByText("Earlier messages haven't loaded yet")).toBeVisible()
  await expect(page.getByText("msg-042")).toHaveCount(0)
  await button(page, "Load").click()
  await expect(page.getByText("msg-042")).toBeVisible()
  await expect(page.getByText("msg-045")).toBeVisible()
  await expect(page.getByText("Earlier messages haven't loaded yet")).toHaveCount(0)

  // Composer trims whitespace before checking the 32 KB UTF-8 byte limit.
  const sent: string[] = []
  page.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/messages")) {
      sent.push((req.postDataJSON() as { message: string }).message)
    }
  })
  const over = "  " + "a".repeat(32769) + "  "
  await field(page, "Message").fill(over)
  await button(page, "Send").click()
  await expect(page.getByRole("alert")).toContainText("32 KB")
  const overUtf8 = "  " + "中".repeat(10923) + "  "
  await field(page, "Message").fill(overUtf8)
  await button(page, "Send").click()
  await expect(page.getByRole("alert")).toContainText("32 KB")
  expect(sent).toEqual([])

  const exact = "  " + "a".repeat(32768) + "  "
  await field(page, "Message").fill(exact)
  await button(page, "Send").click()
  await expect(field(page, "Message")).toHaveValue("")
  expect(sent).toHaveLength(1)
  expect(sent[0].length).toBe(32768)
})

test("relative-path citations resolve unique shared snapshot basenames and disambiguate collisions", async ({ page }) => {
  const f = await setup()
  const registration = await f.owner.call("projects", { ...await f.owner.guard(), name: "Citations", device: "Desk" })
  const { key } = await f.anonymous("host/enroll", {
    code: registration.code, project: registration.id, approval: false, grant: { name: "Owner", bits: 127 },
    files: [
      { name: "notes.txt", content: "Unique line 1\nUnique line 2" },
      { name: "Report.md", content: "Upper report" },
      { name: "report.md", content: "Lower report" },
    ],
  })
  const session = await f.owner.call("projects/" + registration.id + "/sessions", { title: "Refs" })
  const worker = await f.connect(key, true)
  const reads: string[] = []
  page.on("request", req => { if (req.url().includes("/files/")) reads.push(req.url()) })
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Citations/ }).click()
  await button(page, "Refs").click()
  await f.owner.call("sessions/" + session.id + "/messages", { message: "Check", request: crypto.randomUUID() })
  const offer = await worker.wait("offer")
  worker.send({ type: "claim", id: offer.id })
  await worker.wait("run")
  const body = "[Nested notes](./docs/notes.txt#L2) · [Ambiguous](./docs/REPORT.MD) · [Traversal](../notes.txt) · [Abs](/etc/notes.txt) · missing.txt"
  worker.send({ type: "result", id: offer.id, state: "done", text: body })
  await expect(page.locator("[data-pi-citation-pill]")).toHaveCount(2)
  expect(reads).toEqual([])

  // Relative path with unique basename resolves to the server-issued snapshot ID.
  await page.getByRole("link", { name: "Nested notes" }).click()
  await expect(dialog(page).locator("mark")).toHaveText("Unique line 2")
  expect(reads).toHaveLength(1)
  expect(reads[0]).toMatch(/\/files\/[0-9a-f]{32}$/)
  await confirm(page, "Close")

  // Ambiguous basename opens disambiguation without guessing or pre-fetching.
  await page.getByRole("link", { name: "Ambiguous" }).click()
  await expect(dialog(page).getByRole("alert")).toContainText("Multiple shared files match")
  expect(reads).toHaveLength(1)
  await dialog(page).getByRole("button", { name: "Report.md", exact: true }).click()
  await expect(dialog(page).locator("pre")).toContainText("Upper report")
  expect(reads).toHaveLength(2)
  expect(reads[1]).toMatch(/\/files\/[0-9a-f]{32}$/)
  await confirm(page, "Close")
})

test("disconnecting mid-stream preserves partial chunks as reconnecting and reconciles on finish", async ({ page, context }) => {
  const f = await setup()
  const project = await f.project("Stream")
  const session = await f.owner.call("projects/" + project.id + "/sessions", { title: "Live" })
  const worker = await f.connect(project.key, true)
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await button(page, "Live").click()
  await f.owner.call("sessions/" + session.id + "/messages", { message: "Go", request: crypto.randomUUID() })
  const offer = await worker.wait("offer")
  worker.send({ type: "claim", id: offer.id })
  await worker.wait("run")
  worker.send({ type: "delta", id: offer.id, text: "Partial chunk preserved" })
  await expect(page.getByText("Partial chunk preserved")).toBeVisible()
  await expect(page.getByText("Pi · Running")).toBeVisible()

  await context.setOffline(true)
  await expect(page.getByText(/Connection lost/)).toBeVisible()
  await expect(page.getByText("Partial chunk preserved")).toBeVisible()
  await expect(page.getByText("Pi · Reconnecting…")).toBeVisible()

  await context.setOffline(false)
  await expect(page.getByText(/Connection lost/)).toHaveCount(0, { timeout: 12000 })
  worker.send({ type: "delta", id: offer.id, text: " tail" })
  await expect(page.locator('article[data-interrupted="true"]')).toContainText("Partial chunk preserved tail")
  await expect(page.locator('article[data-interrupted="true"] small')).toContainText("Pi · Running · …")
  expect(await page.locator('article[data-interrupted="true"]').innerText()).not.toContain(" … tail")

  worker.send({ type: "result", id: offer.id, state: "done", text: "Authoritative completed reply" })
  await expect(page.getByText("Authoritative completed reply")).toBeVisible({ timeout: 12000 })
  await expect(page.getByText("Partial chunk preserved")).toHaveCount(0)
  await expect(page.locator('article[data-interrupted="true"]')).toHaveCount(0)
  await expect(page.getByText(/Reconnecting…/)).toHaveCount(0)
})

test("administrator can replace a lost device without losing conversations", async ({ page }) => {
  const f = await setup()
  const p = await f.project("Lost laptop")
  await f.owner.call("projects/" + p.id + "/sessions", { title: "Keep our work" })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Manage members/ }).click()
  await button(page, "Projects").click()
  await button(page, "Replace device").click()
  await expect(dialog(page)).toContainText("Keep the conversations")
  await expect(dialog(page).getByRole("button", { name: "Replace device" })).toBeDisabled()
  await field(page, "Your member key").fill(f.owner.key)
  await confirm(page, "Replace device")
  await expect(field(page, "Enrollment code")).toBeVisible()
  const code = await field(page, "Enrollment code").inputValue()
  await button(page, "Done").click()
  await expect(button(page, "New enrollment code")).toBeVisible()
  await f.anonymous("host/enroll", { code, project: p.id, approval: false, grant: { name: "Owner", bits: 127 } })
  await expect(button(page, "Replace device")).toBeVisible()
  expect((await f.owner.call("projects/" + p.id)).threads.map((x: { title: string }) => x.title)).toEqual(["Keep our work"])
})

test("a phone reviewer can reach and approve the oldest of 201 requests", async ({page}) => {
  const f = await setup()
  const p = await f.project("Desk", true)
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Review" })
  let n = 0
  for (const name of ["First","Second","Third"]) {
    const member = await f.member(name)
    await f.owner.edit(member.member.id, { [p.id]: 3 })
    const author = await f.login(member.key)
    const count = n ? 100 : 1
    for (let i=0; i<count; i++) {
      await author.call("sessions/" + thread.id + "/messages", {request: crypto.randomUUID(), message: "Request " + (++n)})
    }
  }
  await page.setViewportSize({width:390,height:844})
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button",{name:/Workspace/}).click()
  await page.getByRole("button",{name:/Tasks 201/}).click()
  const list = dialog(page).locator('[data-task-section="reviews"]')
  for (const first of [201,161,121,81,41,1]) {
    await expect(list.getByText("Request " + first, {exact:true})).toBeVisible()
    if (first !== 1) await button(page,"Older").click()
  }
  await confirm(page,"Approve")
  await expect(list).toContainText("Review requests · 200")
  await expect(list.getByText("Request 41", {exact:true})).toBeVisible()
  expect((await f.owner.call("projects/" + p.id)).reviews.total).toBe(200)
})

test("retrying after losing a session creation response reopens the committed session", async ({page}) => {
  const f = await setup()
  const project = await f.project("Mobile")
  await page.goto(f.base)
  await login(page,f.owner.key)
  await page.getByRole("button",{name:/Workspace/}).click()
  await button(page,"New session").click()
  await field(page,"Session title").fill("One conversation")
  const expectRetry = await loseFirstReceipt(page, f.api + "projects/" + project.id + "/sessions")
  await confirm(page,"Create session")
  await expect(dialog(page).getByRole("alert")).toBeVisible()
  const before = await f.owner.call("projects/" + project.id)
  expect(before.threads).toHaveLength(1)
  await confirm(page,"Create session")
  await expect(field(page,"Message")).toBeVisible()
  expectRetry()
  expect((await f.owner.call("projects/" + project.id)).threads).toEqual(before.threads)
})

test("truncated replies survive reopening and continuing creates an editable draft only", async ({page}) => {
  const f = await setup()
  const p = await f.project("Worker")
  const thread = await f.owner.call("projects/" + p.id + "/sessions", {title:"Large reply"})
  const host = await f.connect(p.key,true)
  const job = await f.owner.call("sessions/"+thread.id+"/messages",{request:crypto.randomUUID(), message:"Write"})
  await host.wait("offer")
  host.send({type:"claim",id:job.id})
  await host.wait("run")
  host.send({type:"result",state:"done",text:"A partial answer",stopReason:"length",id:job.id})
  await page.goto(f.base)
  await login(page,f.owner.key)
  await page.getByRole("button",{name:/Workspace/}).click()
  await button(page,"Large reply").click()
  await expect(page.getByText("Length limit reached; reply was truncated")).toBeVisible()
  await button(page,"Continue").click()
  await expect(field(page,"Message")).toHaveValue(/Continue the previous answer/)
  await expect(field(page,"Message")).toBeFocused()
  expect((await f.owner.call("projects/"+p.id)).pending).toHaveLength(0)
})

test.describe("local team time", () => {
  test.use({timezoneId:"America/New_York"})
  test("rejects skipped times and requires a choice for repeated times", async ({page}) => {
    const f = await setup()
    const p = await f.project("Clock")
    await f.owner.call("projects/" + p.id + "/sessions",{title:"DST"})
    await page.goto(f.base)
    await login(page,f.owner.key)
    await page.getByRole("button",{name:/Workspace/}).click()
    await button(page,"DST").click()
    await button(page,"Schedule message").click()
    await field(page,"Message").fill("Scheduled request")
    await field(page,"Send at local time").fill("2099-03-08T02:30")
    await button(page,"Schedule").click()
    await expect(page.getByRole("alert")).toContainText("does not exist")
    await field(page,"Send at local time").fill("2099-11-01T01:30")
    await button(page,"Schedule").click()
    await expect(page.getByRole("alert")).toContainText("occurs twice")
    expect((await f.owner.call("projects/"+p.id)).pending).toHaveLength(0)
    const second = Date.parse("2099-11-01T06:30:00Z")
    await field(page,"UTC offset").selectOption(String(second))
    await button(page,"Schedule").click()
    await expect(field(page,"Message")).toHaveValue("")
    expect((await f.owner.call("projects/"+p.id)).pending[0].due).toBe(second)
  })
})

test("switching sessions during a reply marks missing chunks until the final answer arrives", async ({ page }) => {
  const f = await setup()
  const p = await f.project("Live")
  const a = await f.owner.call("projects/" + p.id + "/sessions", { title: "Alpha" })
  const b = await f.owner.call("projects/" + p.id + "/sessions", { title: "Bravo" })
  const worker = await f.connect(p.key, true)
  let watching: string | null = null
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
    const frame = JSON.parse(String(payload))
    if (frame.type === "watch") watching = frame.thread
  }))
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await button(page, "Alpha").click()
  await expect.poll(() => watching).toBe(a.id)
  const job = await f.owner.call("sessions/" + a.id + "/messages", { request: crypto.randomUUID(), message: "Check" })
  await worker.wait("offer")
  worker.send({ type: "claim", id: job.id })
  await worker.wait("run")
  const delta = (text: string) => worker.send({ type: "delta", id: job.id, text })
  delta("答复 · This is ")
  await expect(page.getByText("答复 · This is", { exact: true })).toBeVisible()
  await expect(page.locator('article[data-interrupted="true"]')).toHaveCount(0)

  await button(page, "Bravo").click()
  await expect.poll(() => watching).toBe(b.id)
  await field(page, "Message").fill("Bravo draft")
  delta("not ")
  await button(page, "Alpha").click()
  await expect.poll(() => watching).toBe(a.id)
  await expect(field(page, "Message")).toHaveValue("")
  delta("correct")
  await expect(page.locator('article[data-interrupted="true"]')).toContainText(/This is\s*…\s*correct/)
  await expect(page.locator('article[data-interrupted="true"] small')).toContainText("Pi · Running · …")
  worker.send({ type: "result", id: job.id, state: "done", text: "答复 · This is not correct" })
  await expect(page.getByText("答复 · This is not correct", { exact: true })).toBeVisible()
  await expect(page.locator('article[data-interrupted="true"]')).toHaveCount(0)
  await button(page, "Bravo").click()
  await expect(field(page, "Message")).toHaveValue("Bravo draft")
  await expect(page.locator(".pt-transcript")).not.toContainText("This is")
})

test("other projects and sidebar changes never reload the active transcript or member profile", async ({ page }) => {
  const f = await setup()
  const [a, b, c] = [await f.project("First box"), await f.project("Second box"), await f.project("Third box")]
  const create = (project: { id: string }, title: string) => f.owner.call("projects/" + project.id + "/sessions", { title })
  const selected = await create(a, "Original session")
  const worker = await f.connect(a.key, true)
  const answer = async (message: string, text: string) => {
    const job = await f.owner.call("sessions/" + selected.id + "/messages", { request: crypto.randomUUID(), message })
    await worker.wait("offer")
    worker.send({ type: "claim", id: job.id })
    await worker.wait("run")
    worker.send({ type: "result", id: job.id, state: "done", text })
  }
  await answer("First prompt", "A long answer. ".repeat(800))
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /First box/ }).click()
  await button(page, "Original session").click()
  await expect(page.getByText("First prompt", { exact: true })).toBeVisible()
  await expect(page.getByText(/^A long answer/)).toBeVisible()
  const reads: URL[] = []
  page.on("request", request => {
    if (request.method() === "GET" && request.url().startsWith(f.api)) reads.push(new URL(request.url()))
  })
  await create(b, "Second box session")
  await create(c, "Third box session")
  await create(a, "New sibling")
  await expect(button(page, "New sibling")).toBeVisible()
  await expect(button(page, "Second box session")).toHaveCount(0)
  await expect(button(page, "Third box session")).toHaveCount(0)
  const sessionReads = () => reads.filter(url => url.pathname === "/team/v1/sessions/" + selected.id)
  expect(sessionReads()).toHaveLength(0)
  expect(reads.some(url => url.pathname === "/team/v1/self" || url.pathname.includes(b.id) || url.pathname.includes(c.id))).toBe(false)

  await answer("Second prompt", "New answer")
  await expect(page.getByText("New answer", { exact: true })).toBeVisible()
  await expect(page.getByText("First prompt", { exact: true })).toHaveCount(1)
  await expect(page.getByText("Second prompt", { exact: true })).toHaveCount(1)
  expect(sessionReads().length).toBeGreaterThan(0)
  expect(sessionReads().every(url => Number(url.searchParams.get("after")) > 0)).toBe(true)
})

test("task counts load without prompt bodies until the member opens Tasks", async ({ page }) => {
  const f = await setup()
  const p = await f.project("Approvals", true)
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Shared" })
  const peer = await f.member("Reviewer")
  await f.owner.edit(peer.member.id, { [p.id]: 35 })
  const reviewer = await f.login(peer.key)
  const path = "sessions/" + thread.id + "/messages"
  const rejected = await f.owner.call(path, { request: crypto.randomUUID(), message: "Body in history" })
  await reviewer.call("jobs/" + rejected.id, { action: "reject" })
  await reviewer.call(path, { request: crypto.randomUUID(), message: "Body in review" })
  await f.owner.call(path, { request: crypto.randomUUID(), message: "Body in progress" })
  const requests: string[] = []
  const bodies: Promise<string>[] = []
  let collecting = true
  page.on("response", response => {
    if (response.request().method() === "GET" && response.url().startsWith(f.api + "projects/")) {
      requests.push(new URL(response.url()).pathname.split("/").at(-1)!)
      if (collecting) bodies.push(response.text())
    }
  })
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await expect(button(page, "Shared")).toBeVisible()
  const tasks = page.getByRole("button", { name: /Tasks 3/ })
  await expect(tasks).toBeVisible()
  collecting = false
  expect(requests).toContain("tasks")
  expect(requests.filter(name => ["active", "reviews", "history"].includes(name))).toEqual([])
  expect((await Promise.all(bodies)).some(text => text.includes("Body in "))).toBe(false)
  await tasks.click()
  for (const text of ["Body in history", "Body in review", "Body in progress"]) {
    await expect(dialog(page).getByText(text, { exact: true })).toBeVisible()
  }
  expect(requests).toEqual(expect.arrayContaining(["active", "reviews", "history"]))
  await confirm(page, "Dismiss")
  await expect(dialog(page).getByText("Body in history")).toHaveCount(0)
  await expect(dialog(page).getByText("Body in review")).toBeVisible()
})


test("paging the session sidebar keeps separate drafts when new sessions arrive", async ({ page }) => {
  const f = await setup()
  const project = await f.project("Desktop")
  const path = "projects/" + project.id + "/sessions"
  for (let i = 1; i <= 46; i++) await f.owner.call(path, { title: "Thread " + i })
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  const pager = page.locator("[data-session-page]")
  const older = pager.getByRole("button", { name: "Older" })
  const newer = pager.getByRole("button", { name: "Newer" })
  await expect(older).toBeVisible()
  await expect(page.getByRole("button", { name: /^Thread \d+$/ })).toHaveCount(40)
  await button(page, "Thread 46").click()
  await field(page, "Message").fill("Draft on first page")
  await older.click()
  await expect(button(page, "Thread 1")).toBeVisible()
  await expect(field(page, "Message")).toHaveValue("Draft on first page")
  await button(page, "Thread 1").click()
  await expect(field(page, "Message")).toHaveValue("")
  await field(page, "Message").fill("Draft on older page")
  await f.owner.call(path, { title: "New arrival" })
  await newer.click()
  await expect(button(page, "Thread 46")).toBeVisible()
  await expect(field(page, "Message")).toHaveValue("Draft on older page")
  await button(page, "Thread 46").click()
  await expect(field(page, "Message")).toHaveValue("Draft on first page")
  await older.click()
  await button(page, "Thread 1").click()
  await expect(field(page, "Message")).toHaveValue("Draft on older page")
  expect((await f.owner.call("projects/" + project.id)).pending).toHaveLength(0)
})

test("a lost send receipt can be retried after switching sessions without resubmitting the job", async ({ page }) => {
  const f = await setup()
  const p = await f.project("Desktop")
  const a = await f.owner.call("projects/" + p.id + "/sessions", { title: "First" })
  await f.owner.call("projects/" + p.id + "/sessions", { title: "Second" })
  const path = f.api + "sessions/" + a.id + "/messages"
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await button(page, "First").click()
  await field(page, "Message").fill("Only once")
  const expectRetry = await loseFirstReceipt(page, path)
  await button(page, "Send").click()
  await expect(page.getByRole("alert")).toBeVisible()
  await button(page, "Second").click()
  await field(page, "Message").fill("Other notes")
  await button(page, "First").click()
  await expect(field(page, "Message")).toHaveValue("Only once")
  await button(page, "Send").click()
  await expect(field(page, "Message")).toHaveValue("")
  expectRetry()
  expect((await f.owner.call("projects/" + p.id)).pending).toMatchObject([{ thread: a.id, prompt: "Only once" }])
  await button(page, "Second").click()
  await expect(field(page, "Message")).toHaveValue("Other notes")
})

test("revoking access cancels a pending transcript and discards drafts across the old login", async ({ page }) => {
  const f = await setup()
  const a = await f.project("Desk A")
  const b = await f.project("Desk B")
  await f.owner.call("projects/" + a.id + "/sessions", { title: "First" })
  const thread = await f.owner.call("projects/" + b.id + "/sessions", { title: "Second" })
  const member = await f.member("Editor")
  const grants = { [a.id]: 3, [b.id]: 3 }
  await f.owner.edit(member.member.id, grants)
  await page.goto(f.base)
  await login(page, member.key)
  await page.getByRole("button", { name: /Desk A/ }).click()
  await button(page, "First").click()
  await field(page, "Message").fill("A private draft")
  await button(page, "Back").click()
  const path = "/team/v1/sessions/" + thread.id
  let aborted = 0
  page.on("requestfailed", request => {
    if (new URL(request.url()).pathname === path) aborted++
  })
  for (const action of ["leave", "revoke"]) {
    const gate = Promise.withResolvers<void>()
    let delayed = false
    await page.route(url => url.pathname === path, async route => {
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      delayed = true
      await gate.promise
      await route.fulfill({ response })
    }, { times: 1 })
    try {
      await page.getByRole("button", { name: /Desk B/ }).click()
      await button(page, "Second").click()
      await expect.poll(() => delayed).toBe(true)
      if (action === "leave") {
        await field(page, "Message").fill("A different draft")
        await button(page, "Back").click()
        await expect.poll(() => aborted).toBe(1)
      } else {
        await expect(field(page, "Message")).toHaveValue("A different draft")
        await f.owner.edit(member.member.id, { [a.id]: 3 })
        await expect(field(page, "Member login key")).toBeVisible()
        await expect.poll(() => aborted).toBe(2)
      }
      await expect(page.locator(".pt-conversation")).toHaveCount(0)
    } finally {
      gate.resolve()
    }
  }
  await f.owner.edit(member.member.id, grants)
  await login(page, member.key)
  for (const [box, title] of [["Desk A", "First"], ["Desk B", "Second"]]) {
    await page.getByRole("button", { name: new RegExp(box) }).click()
    await button(page, title).click()
    await expect(field(page, "Message")).toHaveValue("")
    await button(page, "Back").click()
  }
  await noCredentials(page)
})

test("replacing a host invalidates only its drafts even when access is immediately restored", async ({ page }) => {
  const f = await setup()
  const a = await f.project("Replaced")
  const b = await f.project("Unchanged")
  await f.owner.call("projects/" + a.id + "/sessions", { title: "First" })
  await f.owner.call("projects/" + b.id + "/sessions", { title: "Second" })
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Replaced/ }).click()
  await button(page, "First").click()
  await field(page, "Message").fill("Bound to the original host")
  await button(page, "Back").click()
  await page.getByRole("button", { name: /Unchanged/ }).click()
  await button(page, "Second").click()
  await field(page, "Message").fill("Keep this draft")
  const replace = await f.owner.call("projects/" + a.id + "/reset-host", { ...await f.owner.guard(), revision: a.revision })
  await f.anonymous("host/enroll", { code: replace.code, project: a.id, approval: false, grant: { name: "Owner", bits: 127 } })
  await button(page, "Back").click()
  await page.getByRole("button", { name: /Replaced/ }).click()
  await button(page, "First").click()
  await expect(field(page, "Message")).toHaveValue("")
  await button(page, "Back").click()
  await page.getByRole("button", { name: /Unchanged/ }).click()
  await button(page, "Second").click()
  await expect(field(page, "Message")).toHaveValue("Keep this draft")
})

test("a reviewer can replay a lost approval receipt while live updates are delayed", async ({ page }) => {
  const f = await setup()
  const p = await f.project("Review", true)
  const t = await f.owner.call("projects/" + p.id + "/sessions", { title: "Discussion" })
  const member = await f.member("Author")
  await f.owner.edit(member.member.id, { [p.id]: 3 })
  const author = await f.login(member.key)
  const job = await author.call("sessions/" + t.id + "/messages", { request: crypto.randomUUID(), message: "One approval" })
  // Keep the stale row visible, as on a phone receiving the HTTP result
  // before its live updates resume. Authentication and watch remain real.
  await page.routeWebSocket("**/team/v1/events", client => {
    const server = client.connectToServer()
    server.onMessage(raw => {
      if (JSON.parse(String(raw)).type !== "refresh") client.send(raw)
    })
  })
  const expectRetry = await loseFirstReceipt(page, f.api + "jobs/" + job.id)
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await page.getByRole("button", { name: /Tasks 1/ }).click()
  await confirm(page, "Approve")
  await expect(dialog(page).getByRole("alert")).toBeVisible()
  await confirm(page, "Approve")
  await expect(dialog(page)).toContainText("No pending tasks")
  expectRetry()
  expect((await author.call("projects/" + p.id)).pending).toMatchObject([{ id: job.id, state: "queued" }])
})

test("a late creation receipt from a replaced host cannot redirect another project's draft", async ({ page }) => {
  const f = await setup()
  const a = await f.project("Original device")
  const b = await f.project("Current device")
  const path = f.api + "projects/" + a.id + "/sessions"
  await f.owner.call("projects/" + b.id + "/sessions", { title: "Stay here" })
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Original device/ }).click()
  await button(page, "New session").click()
  await field(page, "Session title").fill("Late result")
  const gate = Promise.withResolvers<void>()
  let committed = false
  let aborted = false
  page.on("requestfailed", request => {
    if (request.method() === "POST" && request.url() === path) aborted = true
  })
  await page.route(path, async route => {
    if (route.request().method() !== "POST") return route.continue()
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    committed = true
    await gate.promise
    if (!aborted) await route.fulfill({ response })
  })
  try {
    await confirm(page, "Create session")
    await expect.poll(() => committed).toBe(true)
    const reset = await f.owner.call("projects/" + a.id + "/reset-host", { ...await f.owner.guard(), revision: a.revision })
    await f.anonymous("host/enroll", { code: reset.code, project: a.id, approval: false, grant: { name: "Owner", bits: 127 } })
    await page.getByRole("button", { name: /Current device/ }).click()
    await button(page, "Stay here").click()
    await field(page, "Message").fill("Keep this draft")
  } finally {
    gate.resolve()
  }
  // Observe a fresh update to the current project after releasing the old POST.
  await f.owner.call("projects/" + b.id + "/sessions", { title: "New sibling" })
  await expect(button(page, "New sibling")).toBeVisible()
  await expect(page.locator(".pt-chat-title strong")).toHaveText("Stay here")
  await expect(field(page, "Message")).toHaveValue("Keep this draft")
  await expect.poll(() => aborted).toBe(true)
})

test("a slow transcript coalesces live updates and preserves the earlier history", async ({ page }) => {
  const f = await setup()
  const p = await f.project("Busy device")
  const path = "projects/" + p.id + "/sessions"
  const session = await f.owner.call(path, { title: "Active" })
  const worker = await f.connect(p.key, true)
  const turn = async (i: number) => {
    const job = await f.owner.call("sessions/" + session.id + "/messages", { request: crypto.randomUUID(), message: "Question " + i })
    await worker.wait("offer")
    worker.send({ type: "claim", id: job.id })
    await worker.wait("run")
    worker.send({ type: "result", id: job.id, state: "done", text: "Answer " + i })
  }
  await turn(1)
  await page.goto(f.base)
  await login(page, f.owner.key)
  await page.getByRole("button", { name: /Workspace/ }).click()
  await button(page, "Active").click()
  await expect(page.getByText("Answer 1", { exact: true })).toBeVisible()

  let reads = 0
  const gate = Promise.withResolvers<void>()
  await page.route(url => url.pathname === "/team/v1/sessions/" + session.id && url.searchParams.has("after"), async route => {
    const response = await route.fetch()
    if (++reads === 1) await gate.promise
    await route.fulfill({ response })
  })
  try {
    await turn(2)
    await expect.poll(() => reads).toBe(1)
    for (let i = 3; i <= 10; i++) {
      await turn(i)
      // Observe each refresh through the sidebar independently of the held
      // transcript. This keeps the test independent of the debounce duration.
      await f.owner.call(path, { title: "Checkpoint " + i })
      await expect(button(page, "Checkpoint " + i)).toBeVisible()
    }
    expect(reads).toBe(1)
  } finally {
    gate.resolve()
  }
  const rows = page.locator(".pt-transcript article")
  await expect(page.getByText("Answer 10", { exact: true })).toBeVisible()
  await expect(rows).toHaveCount(20)
  expect(reads).toBe(2)

  for (let i = 11; i <= 31; i++) await turn(i)
  await expect(page.getByText("Answer 31", { exact: true })).toBeVisible()
  expect(await rows.count()).toBeLessThanOrEqual(41)
  await button(page, "Earlier messages").click()
  await expect(rows).toHaveCount(62)
  await expect(rows).toContainText(Array.from({ length: 31 }, (_, i) => ["Question " + (i + 1), "Answer " + (i + 1)]).flat())
})
