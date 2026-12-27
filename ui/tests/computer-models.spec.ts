import { expect, test, type Locator, type Page } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { notebook } from "./personalComputer"

async function android(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } })
    localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
  })
}

async function setup(page: Page, phone: boolean) {
  let root = ""
  const local = { baseUrl: "http://127.0.0.1:31000/v1", api: "openai-completions" }
  const names = Array.from({ length: 81 }, (_, index) => "model-" + String(index).padStart(2, "0"))
  const saved = randomUUID()
  const host = await notebook(page, phone, false, folder => {
    root = folder
    const providers = {
      local: { ...local, name: "Local workspace", models: names.map(id => ({ id, input: ["text"], untouched: true })) },
      second: { ...local, name: "Another provider", models: [{ id: "other" }] },
    }
    writeFileSync(join(folder, "models.json"), JSON.stringify({ providers, untouched: true }))
    writeFileSync(join(folder, "auth.json"), JSON.stringify({
      local: { type: "api_key", key: saved }, second: { type: "api_key", key: saved },
    }))
    writeFileSync(join(folder, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: names[0] }))
  })
  try {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Models & sessions", exact: true }).click()
    const body = page.locator("[data-model-catalog]:visible")
    await expect(body).toContainText("Local workspace")
    const count = (op: string) => host.operations.filter(item => item === op).length
    const file = join(root, "models.json")
    const data = () => JSON.parse(readFileSync(file, "utf8"))
    const profile = () => JSON.parse(readFileSync(join(root, "settings.json"), "utf8"))
    const edit = (name: string) => {
      const config = data()
      config.providers.local.name = name
      writeFileSync(file, JSON.stringify(config))
    }
    return { ...host, body, count, data, profile, edit, names,
      leaked: async () => (await page.locator("body").innerText()).includes(saved.slice(-5)) }
  } catch (error) {
    await host.close()
    throw error
  }
}

for (const phone of [false, true]) {
  const screen = phone ? "phone" : "desktop"
  test((phone ? "Android" : screen) + " retains the filtered model and focus across a catalog edit", async ({ page }) => {
    if (phone) await android(page)
    const host = await setup(page, phone)
    try {
      await expect(page.locator("html")).toHaveAttribute("data-pi-platform", phone ? "android" : "web")
      const local = host.body.locator('[data-settings-provider="local"]')
      await local.locator("button[aria-expanded]").click()
      await expect(local.locator("[data-model-id]")).toHaveCount(50)
      const search = local.getByRole("searchbox", { name: "Search models" })
      await search.fill("model-80")
      const row = local.locator('[data-model-id="model-80"]')
      const edit = row.getByRole("button", { name: "Edit" })
      await edit.press("Enter")
      const modal = page.locator(".settings-modal:visible")
      await modal.getByLabel("Display name (optional)").fill("Daily model")
      await modal.getByRole("button", { name: "Save", exact: true }).click()
      await expect(modal).toHaveCount(0)
      await expect.poll(() => host.data().providers.local.models[80].name).toBe("Daily model")
      await expect(search).toHaveValue("model-80")
      await expect(row).toContainText("Daily model")
      await expect(local.locator("[data-model-id]")).toHaveCount(1)
      await expect(edit).toBeFocused()
      await expect(edit).toBeInViewport()
      expect(host.count("models.list")).toBe(3)
      const second = host.body.locator('[data-settings-provider="second"]')
      await second.locator("button[aria-expanded]").click()
      await expect(second.getByRole("searchbox", { name: "Search models" })).toHaveValue("")
      await expect(second.locator('[data-model-id="other"]')).toBeVisible()
      expect(host.count("models.list")).toBe(4)
      expect(host.count("models.update")).toBe(1)
      expect(host.count("models.discover")).toBe(0)
    } finally { await host.close() }
  })

  test(`${screen} opens provider summaries without loading every model and pages through the selected provider`, async ({ page }) => {
    const host = await setup(page, phone)
    try {
      const { body, count } = host
      const local = body.locator('[data-settings-provider="local"]')
      expect(count("models.providers")).toBe(1)
      expect(count("models.list")).toBe(0)
      expect(count("models.discover")).toBe(0)
      await expect(body).toContainText("82 available models")
      await local.locator("button[aria-expanded]").click()
      await expect(local.locator("[data-model-id]")).toHaveCount(50)
      await local.getByRole("button", { name: /Show more/ }).click()
      await expect(local.locator("[data-model-id]")).toHaveCount(81)
      expect(count("models.list")).toBe(2)
      const filter = local.getByRole("searchbox", { name: "Search models" })
      await filter.fill("model-80")
      await expect(local.locator("[data-model-id]")).toHaveCount(1)
      await expect(local.locator('[data-model-id="model-80"]')).toBeVisible()
      await local.getByRole("switch", { name: "Enable model-80" }).click()
      await expect.poll(() => host.profile().enabledModels?.length).toBe(81)
      const enabled = new Set(host.profile().enabledModels)
      expect(enabled.has("second/other")).toBe(true)
      expect(enabled.has("local/model-79")).toBe(true)
      expect(enabled.has("local/model-80")).toBe(false)
      await expect(local.getByRole("switch", { name: "Enable model-80" })).not.toBeChecked()
      await local.getByRole("button", { name: "Configure" }).click()
      const modal = page.getByRole("dialog").filter({ hasText: "Configure provider" })
      await expect(modal.locator('input[type="password"]')).toBeDisabled()
      await expect(modal.locator('input[type="password"]')).toHaveValue("")
      expect(await host.leaked()).toBe(false)
      await modal.getByRole("button", { name: "Close dialog" }).click()
      expect(count("models.discover")).toBe(0)
      expect(host.controller.spawnedBySession.size).toBe(0)
    } finally { await host.close() }
  })

  test(`${screen} updates the device default and edits a single model without overwriting another writer`, async ({ page }) => {
    const host = await setup(page, phone)
    try {
      const { body, count } = host
      const choice = page.getByRole("button", { name: "Default model", exact: true })
      await choice.click()
      const dialog = page.getByRole("dialog", { name: "Default model" })
      await dialog.getByRole("searchbox", { name: "Search models" }).fill("model-80")
      await dialog.locator("button.catalog-choice", { hasText: "model-80" }).click()
      await expect(choice).toContainText("local/model-80")
      expect(host.profile().defaultModel).toBe("model-80")
      const local = body.locator('[data-settings-provider="local"]')
      await local.locator("button[aria-expanded]").click()
      const model = local.locator('[data-model-id="model-01"]')
      await model.getByRole("button", { name: "Edit" }).click()
      const modal = page.locator(".settings-modal:visible")
      await modal.getByLabel("Display name (optional)").fill("First edit")
      await modal.getByRole("button", { name: "Save", exact: true }).click()
      await expect(modal).toHaveCount(0)
      await expect(model).toContainText("First edit")
      const state = host.data()
      expect(state.untouched).toBe(true)
      expect(state.providers.local.models[1]).toMatchObject({ id: "model-01", name: "First edit", input: ["text"], untouched: true })
      expect(count("models.update")).toBe(1)
      await local.getByRole("button", { name: "Configure" }).click()
      await modal.getByLabel("Display name (optional)").fill("Stale title")
      host.edit("Changed elsewhere")
      await modal.getByRole("button", { name: "Save", exact: true }).click()
      await expect(modal.getByRole("alert")).toContainText("catalog changed")
      expect(host.data().providers.local.name).toBe("Changed elsewhere")
      expect(count("models.update")).toBe(2)
      await modal.getByRole("button", { name: "Close dialog" }).click()
      await expect(body).toContainText("Changed elsewhere")
      expect(count("models.discover")).toBe(0)
    } finally { await host.close() }
  })
}

test("a peer edit refreshes the open default chooser and a late result cannot replace it", async ({ page, context }) => {
  const host = await setup(page, false)
  const viewer = await context.newPage()
  try {
    // Hold only the real filtered responses from the computer. The second
    // tab receives the revision update before its original read completes.
    const release: (() => void)[] = []
    const operations: string[] = []
    await viewer.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const socket = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (["models.list", "profile.update", "models.discover"].includes(frame.op)) {
          operations.push(frame.type + " " + frame.op)
        }
        socket.send(raw)
      })
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op === "models.list" && frame.data?.models?.length === 1) release.push(() => client.send(raw))
        else client.send(raw)
      })
    })
    await viewer.goto(page.url())
    await viewer.getByRole("button", { name: "Settings", exact: true }).click()
    await viewer.getByRole("button", { name: "Models & sessions", exact: true }).click()
    const choice = viewer.getByRole("button", { name: "Default model", exact: true })
    await choice.click()
    const dialog = viewer.getByRole("dialog", { name: "Default model" })
    const search = dialog.getByRole("searchbox", { name: "Search models" })
    const options = dialog.locator("button.catalog-choice")
    await expect(options).toHaveCount(50)
    await search.fill("model-80")
    await expect.poll(() => release.length).toBe(1)

    const local = host.body.locator('[data-settings-provider="local"]')
    await local.locator("button[aria-expanded]").click()
    await local.getByRole("searchbox", { name: "Search models" }).fill("model-80")
    await local.locator('[data-model-id="model-80"]').getByRole("button", { name: "Edit" }).click()
    const edit = page.locator(".settings-modal:visible")
    await edit.getByLabel("Display name (optional)").fill("Peer revision")
    await edit.getByRole("button", { name: "Save", exact: true }).click()
    await expect(edit).toHaveCount(0)
    await expect.poll(() => release.length).toBe(2)
    await expect(search).toHaveValue("model-80")
    await expect(search).toBeFocused()
    await expect(options).toHaveCount(0)
    release[1]()
    await expect(options).toContainText("Peer revision")
    release[0]()
    await options.filter({ hasText: "Peer revision" }).click()
    await expect(choice).toContainText("local/model-80")
    expect(host.profile().defaultModel).toBe("model-80")
    expect(operations).toEqual([
      "query models.list", "query models.list", "cancel models.list", "query models.list", "mutation profile.update",
    ])
  } finally {
    await viewer.close()
    await host.close()
  }
})

test("Android provider controls and settings search stay above the keyboard as it moves", async ({ page }) => {
  await android(page)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.route("**/api/stt/config", route => route.fulfill({ json: {
    configured: true, activeProviderId: "voice", updatedAt: 100,
    providers: [{ id: "voice", name: "Voice", protocol: "openai_whisper", baseUrl: "http://127.0.0.1/",
      model: "standard", models: ["standard"], prompt: "", builtin: false, hasApiKey: true }],
  } }))
  const host = await setup(page, true)
  const resize = (height: number, offsetTop: number) => page.evaluate(({ height, offsetTop }) => {
    const view = window.visualViewport!
    Object.defineProperties(view, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: offsetTop },
    })
    view.dispatchEvent(new Event("resize"))
    view.dispatchEvent(new Event("scroll"))
  }, { height, offsetTop })
  const reachable = (control: Locator) => control.evaluate(el => {
    const box = el.getBoundingClientRect()
    const view = window.visualViewport!
    return box.top >= view.offsetTop && box.bottom <= view.offsetTop + view.height &&
      [.2, .5, .8].every(ratio => el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height * ratio)))
  })
  try {
    const settings = page.locator("[data-pi-settings-mobile]")
    await host.body.getByRole("button", { name: "Add provider" }).click()
    const dialog = settings.locator(".settings-modal:visible")
    const endpoint = dialog.getByLabel("Endpoint URL (Base URL)")
    const save = dialog.getByRole("button", { name: "Save", exact: true })
    await endpoint.fill("http://127.0.0.1:31000/v1")
    await endpoint.evaluate(el => (el as HTMLInputElement).setSelectionRange(17, 22))
    for (const [height, top] of [[408, 30], [280, 46]]) {
      await resize(height, top)
      await expect(page.locator('[data-pi-root][data-pi-mode="product"]').first()).toHaveAttribute("data-pi-keyboard")
      await expect.poll(() => dialog.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(top + height)
      await expect.poll(() => dialog.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(top)
      await expect.poll(() => reachable(save)).toBe(true)
      await expect.poll(() => reachable(endpoint)).toBe(true)
      await expect(endpoint).toBeFocused()
    }
    await page.keyboard.insertText("32000")
    await expect(endpoint).toHaveValue("http://127.0.0.1:32000/v1")
    await resize(844, 0)
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
    await settings.locator(".sm-back").click()
    const search = settings.getByRole("searchbox", { name: "Search settings" })
    await search.fill("Model")
    await resize(392, 34)
    await expect.poll(() => reachable(search)).toBe(true)
    await expect(search).toHaveValue("Model")

    // The speech form has two more actions than the model provider form.
    // All four and the active field should fit even on a narrow device.
    await resize(660, 0)
    await page.setViewportSize({ width: 320, height: 660 })
    await search.clear()
    await settings.getByRole("button", { name: "General", exact: true }).click()
    await settings.getByTitle("Configure Voice", { exact: true }).click()
    const base = dialog.getByLabel("Base URL *")
    await base.fill("http://127.0.0.1:31000/")
    await resize(280, 30)
    await expect.poll(() => reachable(base)).toBe(true)
    await expect(base).toBeFocused()
    const buttons = dialog.locator(".settings-modal-foot button")
    await expect(buttons).toHaveCount(4)
    for (const button of await buttons.all()) await expect.poll(() => reachable(button)).toBe(true)
    expect(host.count("models.update")).toBe(0)
    expect(host.count("models.discover")).toBe(0)
  } finally { await host.close() }
})

test.describe("Android touch", () => {
  test.use({ hasTouch: true })
  test("model switches and long provider actions remain reachable on a small screen", async ({ page }) => {
    await android(page)
    await page.emulateMedia({ reducedMotion: "reduce" })
    const host = await setup(page, true)
    try {
      await page.setViewportSize({ width: 320, height: 660 })
      const local = host.body.locator('[data-settings-provider="local"]')
      await local.locator("button[aria-expanded]").click()
      const toggle = local.getByRole("switch", { name: "Enable model-01" })
      await expect(toggle).toBeChecked()
      const point = await toggle.evaluate(el => {
        el.scrollIntoView({ block: "center" })
        const box = el.getBoundingClientRect()
        const target = (el.closest("label") ?? el).getBoundingClientRect()
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, size: Math.min(target.width, target.height) }
      })
      expect(point.size).toBeGreaterThanOrEqual(44)
      // A tap near the edge of the target should reach the compact icon.
      await page.touchscreen.tap(point.x + 19, point.y)
      await expect(toggle).not.toBeChecked()
      await expect.poll(() => host.profile().enabledModels?.length).toBe(81)
      expect(host.profile().enabledModels).not.toContain("local/model-01")

      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 660 })
        await local.getByRole("button", { name: "Configure" }).tap()
        const dialog = page.locator(".settings-modal:visible")
        const buttons = dialog.getByRole("button")
        const fits = () => buttons.evaluateAll(controls => controls.every(control => {
          const box = control.getBoundingClientRect()
          const panel = control.closest(".settings-modal")!.getBoundingClientRect()
          return box.width >= 44 && box.height >= 44 && box.left >= panel.left && box.right <= panel.right &&
            [.1, .5, .9].every(fraction => control.contains(document.elementFromPoint(box.x + box.width * fraction, box.y + box.height / 2)))
        }))
        const remove = dialog.getByRole("button", { name: "Delete provider", exact: true })
        await expect(remove).toBeVisible()
        expect(await fits()).toBe(true)
        await remove.tap()
        await expect(dialog.getByRole("button", { name: "Confirm provider deletion?" })).toBeVisible()
        expect(await fits()).toBe(true)
        await dialog.getByRole("button", { name: "Cancel" }).tap()
        await expect(dialog).toHaveCount(0)
      }
      expect(host.count("models.update")).toBe(0)
      expect(host.count("models.discover")).toBe(0)
    } finally { await host.close() }
  })
})
