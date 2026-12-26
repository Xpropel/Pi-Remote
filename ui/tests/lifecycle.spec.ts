import { test, expect } from "@playwright/test"
import { resolve } from "node:path"
import { build } from "vite"

// Render real settings and event handlers. Hold the device responses until
// after a navigation that reuses a local device ID on another server.
const files = new Map<string, string | Buffer>()
test.beforeAll(async () => {
  const root = resolve(import.meta.dirname, "..")
  const result = await build({
    root, configFile: false, publicDir: false, logLevel: "error",
    resolve: { alias: { "@": resolve(root, "src") } },
    build: { write: false, target: "esnext", rolldownOptions: {
      input: resolve(root, "tests/lifecycle.fixture.tsx"),
      external: ["shiki"], output: { entryFileNames: "main.js" },
    } },
  })
  if (!("output" in result)) throw new Error("Missing fixture")
  for (const file of result.output) files.set("/" + file.fileName, file.type === "chunk" ? file.code : Buffer.from(file.source))
})
test.afterAll(() => files.clear())
test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => {
    const { pathname } = new URL(route.request().url())
    if (pathname === "/") return route.fulfill({ contentType: "text/html",
      body: '<!doctype html><div id="root"></div><script src="/main.js" type="module"></script>' })
    const body = files.get(pathname)
    return body ? route.fulfill({ contentType: "text/javascript", body }) : route.abort()
  })
  await page.goto("http://127.0.0.1/")
})

for (const action of ["finish", "reject"]) {
  test("a late sleep-prevention " + action + " cannot settle a different computer's save", async ({ page }) => {
    const sleep = page.getByRole("button", { name: "Prevent sleep" })
    const change = page.getByRole("button", { name: "Switch server" })
    await sleep.click()
    await expect(sleep).toBeDisabled()
    await change.click()
    await expect(page.locator("#owner")).toHaveText("Second")
    await expect(sleep).toBeEnabled()
    await expect(sleep).toHaveAttribute("aria-pressed", "false")
    await sleep.click()
    await page.evaluate(async which => {
      Reflect.get(window, "pending").get("First")[which]()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, action)
    await expect(sleep).toBeDisabled()
    await expect(page.locator("#notice")).toHaveText("")
    expect(await page.evaluate(() => [...Reflect.get(window, "counts")])).toEqual([["First", 1], ["Second", 1]])
    await page.evaluate(() => Reflect.get(window, "pending").get("Second").finish())
    await expect(sleep).toBeEnabled()
    await expect(sleep).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator("#notice")).toContainText("Sleep prevention enabled")
    await change.click()
    await expect(page.locator("#owner")).toHaveText("First")
    await expect(sleep).toBeEnabled()
    await expect(sleep).toHaveAttribute("aria-pressed", String(action === "finish"))
    expect(await page.evaluate(() => [...Reflect.get(window, "counts")])).toEqual([["First", 2], ["Second", 2]])
  })
}

for (const leave of ["New login", "Disconnect", "Leave settings"]) {
  test(leave + " retires an old save even if the next page reuses the same device", async ({ page }) => {
    const sleep = page.getByRole("button", { name: "Prevent sleep" })
    await sleep.click()
    await expect(sleep).toBeDisabled()
    await page.getByRole("button", { name: leave }).click()
    if (leave === "Disconnect") {
      await expect(sleep).toBeDisabled()
      await page.getByRole("button", { name: "Reconnect" }).click()
    }
    if (leave === "Leave settings") {
      await expect(sleep).toHaveCount(0)
      await page.getByRole("button", { name: "Open settings" }).click()
    }
    await expect(sleep).toBeEnabled()
    await page.evaluate(async () => {
      Reflect.get(window, "pending").get("First").reject()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await expect(page.locator("#notice")).toHaveText("")
    expect(await page.evaluate(() => Reflect.get(window, "counts").get("First"))).toBe(2)
  })
}

test("a confirmed preference stays visible during its refresh without crossing servers", async ({ page }) => {
  const sleep = page.getByRole("button", { name: "Prevent sleep" })
  await sleep.click()
  await page.evaluate(() => {
    Reflect.get(window, "gate").hold = true
    Reflect.get(window, "pending").get("First").finish()
  })
  await page.waitForFunction(() => !!Reflect.get(window, "gate").release)
  await expect(sleep).toHaveAttribute("aria-pressed", "true")
  await page.getByRole("button", { name: "Switch server" }).click()
  await expect(sleep).toBeEnabled()
  await expect(sleep).toHaveAttribute("aria-pressed", "false")
  await page.evaluate(async () => {
    Reflect.get(window, "gate").release()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await expect(sleep).toHaveAttribute("aria-pressed", "false")
  expect(await page.evaluate(() => [...Reflect.get(window, "counts")])).toEqual([["First", 2], ["Second", 1]])
})

test("a cancelled restart does not claim feedback from another settings control", async ({ page }) => {
  await page.clock.install()
  await page.goto("http://127.0.0.1/?case=restart")
  const note = page.locator("#note")
  const dialog = page.getByRole("dialog")
  await note.getByRole("button", { name: "Restart Pi" }).click()
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await page.getByRole("button", { name: "Open restart" }).click()
  await dialog.getByRole("button", { name: "Restart Pi" }).click()
  await expect(page.locator("#phase")).toHaveText("running")
  await page.clock.fastForward(2010)
  await expect(page.locator("#phase")).toHaveText("succeeded")
  await expect(note).not.toContainText("Pi has restarted")
  await note.getByRole("button", { name: "Restart Pi" }).click()
  await dialog.getByRole("button", { name: "Restart Pi" }).click()
  await expect(page.locator("#phase")).toHaveText("running")
  await page.clock.fastForward(2010)
  await expect(note).toContainText("Pi has restarted")
})

test("reopening a confirmed restart does not leave the next confirmation busy", async ({ page }) => {
  await page.clock.install()
  await page.goto("http://127.0.0.1/?case=restart")
  const open = page.getByRole("button", { name: "Open restart" })
  const confirm = page.getByRole("dialog").getByRole("button", { name: "Restart Pi" })
  await open.click()
  await confirm.click()
  await expect(page.locator("#phase")).toHaveText("running")
  await page.clock.fastForward(2010)
  await expect(page.locator("#phase")).toHaveText("succeeded")
  await open.click()
  await expect(confirm).toBeEnabled()
})

for (const action of ["finish", "reject"]) {
  test("an older update cannot close or set an error on a new confirmation after " + action, async ({ page }) => {
    await page.goto("http://127.0.0.1/?case=restart")
    const open = page.getByRole("button", { name: "Open update" })
    const dialog = page.getByRole("dialog")
    const confirm = dialog.getByRole("button", { name: "Update Pi" })
    await open.click()
    await confirm.click()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await open.click()
    await expect(confirm).toBeEnabled()
    await page.evaluate(async method => {
      Reflect.get(window, "pending").get("update")[method]()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, action)
    await expect(confirm).toBeEnabled()
    await expect(dialog).not.toContainText("Stale error")
  })
}

for (const layout of ["desktop", "phone"]) {
  test(layout + " never commits the previous login's versions or downloads its diagnostics", async ({ page }) => {
    await page.goto("http://127.0.0.1/?case=diag-" + layout)
    const version = page.locator("#version")
    const device = page.locator("#versions > :last-child")
    const save = page.getByRole("button", { name: "Export" })
    await expect(version).toHaveText("1.10.1")
    await expect(device).toContainText("1.10.1")
    const downloads: string[] = []
    page.on("download", file => downloads.push(file.suggestedFilename()))
    await page.evaluate(() => { Reflect.get(window, "gate").hold = true })
    await save.click()
    await expect(save).toBeDisabled()
    await page.getByRole("button", { name: "New login" }).click()
    await expect(version).toHaveText("1.10.2")
    await expect(device).toContainText("1.10.2")
    const samples = await page.evaluate(() => Reflect.get(window, "firstView") as string[])
    expect(samples).toHaveLength(1)
    expect.soft(samples[0]).not.toContain("1.10.1")
    await page.evaluate(async () => {
      Reflect.get(window, "gate").release()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await expect(save).toBeEnabled()
    expect(downloads).toEqual([])
    await expect(page.locator("#notice")).toHaveText("")
    const downloaded = page.waitForEvent("download")
    await save.click()
    expect((await downloaded).suggestedFilename()).toContain("diagnostic")
    expect(downloads).toHaveLength(1)
  })
}

// The trigger lives outside the portal. Simulate the background catalog
// being replaced while real input, submission and Escape events are active.
for (const kind of ["provider", "model", "resource"]) {
  test(kind + " edits survive a refresh but do not leak into another target", async ({ page }) => {
    await page.goto("http://127.0.0.1/?case=" + kind)
    const dialog = page.getByRole("dialog")
    const name = kind === "resource" ? dialog.locator("input[type=text]") : dialog.locator('input[type=text]').nth(1)
    const key = dialog.locator("input[type=password]")
    await name.fill("pending")
    if (kind === "provider") await key.fill("write-only-sample")
    await page.getByText("Refresh", { exact: true }).dispatchEvent("click")
    await expect(page.locator("#version")).toHaveText("1")
    await expect(name).toHaveValue("pending")
    if (kind === "provider") await expect(key).toHaveValue("write-only-sample")
    await dialog.locator("button[type=submit]").click()
    await page.waitForFunction(() => !!Reflect.get(window, "finishSave"))
    if (kind === "provider") await expect(page.locator("#source")).toHaveText("credential included")
    await page.keyboard.press("Escape")
    await expect(dialog).toBeVisible()
    await page.getByText("Change target").dispatchEvent("click")
    await expect(name).toHaveValue(kind === "resource" ? "" : "beta initial")
    if (kind === "provider") await expect(key).toHaveValue("")
    await page.evaluate(async () => {
      Reflect.get(window, "finishSave")()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await expect(dialog).toBeVisible()
    await name.fill("discard")
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await page.getByText("Reopen").click()
    await expect(name).toHaveValue(kind === "resource" ? "" : "beta initial")
  })
}

test("model discovery keeps choices and filters when props refresh and excludes newly existing IDs", async ({ page }) => {
  await page.goto("http://127.0.0.1/?case=discovery")
  const dialog = page.getByRole("dialog")
  const search = dialog.getByRole("searchbox")
  await expect(dialog).toContainText("2 / 3 selected")
  await search.fill("m-2")
  await page.getByText("Refresh", { exact: true }).dispatchEvent("click")
  await expect(page.locator("#version")).toHaveText("1")
  await expect(search).toHaveValue("m-2")
  await page.getByText("Replace existing IDs").dispatchEvent("click")
  await expect(dialog).toContainText("1 / 3 selected")
  await dialog.locator("button[type=submit]").click()
  await expect(page.locator("#source")).toHaveText("m-3")
  await page.getByText("Show more").click()
  await page.getByText("Reopen").click()
  await expect(dialog).toContainText("12 / 14 selected")
  await expect(search).toHaveValue("")
})

test("losing credential access retires the secret draft without losing a provider name", async ({ page }) => {
  await page.goto("http://127.0.0.1/?case=provider")
  const dialog = page.getByRole("dialog")
  const name = dialog.getByLabel("Display name (optional)")
  const key = dialog.locator("input[type=password]")
  await name.fill("Keep this label")
  await key.fill("write-only-sample")
  const toggle = page.getByText("Toggle encryption")
  await toggle.dispatchEvent("click")
  await expect(key).toBeDisabled()
  await expect(key).toHaveValue("")
  await toggle.dispatchEvent("click")
  await expect(key).toBeEnabled()
  await expect(key).toHaveValue("")
  await expect(name).toHaveValue("Keep this label")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.locator("#source")).toHaveText("name only")
  await page.evaluate(() => Reflect.get(window, "finishSave")())
  await expect(dialog).toHaveCount(0)
})

test("large discovery results require explicit selections and skip already added models", async ({ page }) => {
  await page.goto("http://127.0.0.1/?case=discovery")
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("searchbox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await page.getByText("Show more").click()
  await page.getByText("Reopen").click()
  await expect(dialog).toContainText("0 / 14 selected")
  await expect(dialog.locator(".settings-fetch-item input").first()).toBeDisabled()
  await dialog.getByRole("button", { name: "Select all not added" }).click()
  await expect(dialog).toContainText("13 / 14 selected")
  await dialog.getByRole("button", { name: "Clear selection" }).click()
  await expect(dialog.locator("button[type=submit]")).toBeDisabled()
})
