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

async function setup(
  page: Page, phone: boolean, size = 81, prefix = "model-", settings: Record<string, unknown> = {},
) {
  let root = ""
  const local = { baseUrl: "http://127.0.0.1:31000/v1", api: "openai-completions" }
  const width = String(size - 1).length
  const names = Array.from({ length: size }, (_, index) => prefix + String(index).padStart(width, "0"))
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
    writeFileSync(join(folder, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: names[0], ...settings }))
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

test("a catalog with more than two hundred models can hide one choice without dropping later providers", async ({ page }) => {
  const host = await setup(page, false, 302)
  try {
    const local = host.body.locator('[data-settings-provider="local"]')
    await local.locator("button[aria-expanded]").click()
    const toggle = local.getByRole("switch", { name: "Enable model-001", exact: true })
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect.poll(() => host.profile().enabledModels?.length).toBe(host.names.length)
    const choices = [...host.names.map(id => "local/" + id), "second/other"]
    expect(host.profile().enabledModels.slice().sort()).toEqual(choices.filter(id => id !== "local/model-001").sort())
    await expect(toggle).not.toBeChecked()
    await expect(toggle).toBeEnabled()
    const reads = host.count("models.list")
    await toggle.click()
    await expect.poll(() => host.profile().enabledModels?.length).toBe(choices.length)
    expect(host.profile().enabledModels.slice().sort()).toEqual(choices.sort())
    await expect(toggle).toBeChecked()
    expect(host.count("models.list")).toBe(reads)
    expect(host.count("profile.update")).toBe(2)
    expect(host.count("models.discover")).toBe(0)
  } finally { await host.close() }
})

test("an oversized model selection leaves local settings unchanged and stops after the first choice page", async ({ page }) => {
  const host = await setup(page, true, 4097)
  try {
    const local = host.body.locator('[data-settings-provider="local"]')
    await local.locator("button[aria-expanded]").click()
    const toggle = local.getByRole("switch", { name: "Enable model-0001", exact: true })
    await toggle.click()
    await expect(local.getByRole("alert")).toContainText("Edit settings.json on the computer.")
    await expect(toggle).toBeChecked()
    await expect(toggle).toBeEnabled()
    expect(host.profile()).toEqual({ defaultProvider: "local", defaultModel: "model-0000" })
    expect(host.count("models.list")).toBe(2)
    expect(host.count("profile.update")).toBe(0)
    expect(host.count("models.discover")).toBe(0)
  } finally { await host.close() }
})

test("the negotiated byte limit also protects a shorter list with long multilingual model IDs", async ({ page }) => {
  const host = await setup(page, false, 700, "模型".repeat(65))
  try {
    const local = host.body.locator('[data-settings-provider="local"]')
    await local.locator("button[aria-expanded]").click()
    const toggle = local.getByRole("switch", { name: "Enable " + host.names[1], exact: true })
    await toggle.click()
    await expect(page.getByText(/These settings are too large to save remotely/).first()).toBeVisible()
    await expect(toggle).toBeChecked()
    await expect(toggle).toBeEnabled()
    expect(host.profile()).toEqual({ defaultProvider: "local", defaultModel: host.names[0] })
    expect(host.count("profile.update")).toBe(0)
    // The connection stays open. An unrelated edit still works.
    await local.getByRole("combobox", { name: "Thinking level for " + host.names[1] }).selectOption("high")
    await expect.poll(() => host.profile().modelThinkingLevels).toEqual({ ["local/" + host.names[1]]: "high" })
    expect(host.count("profile.update")).toBe(1)
    expect(host.count("models.discover")).toBe(0)
  } finally { await host.close() }
})

test("Pi uses the full cycle for an empty selection and keeps the last switch on", async ({ page }) => {
  const host = await setup(page, false, 2, "model-", { enabledModels: [] })
  try {
    const local = host.body.locator('[data-settings-provider="local"]')
    await local.locator("button[aria-expanded]").click()
    const toggle = (n: number) => local.getByRole("switch", { name: "Enable model-" + n, exact: true })
    await expect(toggle(0)).toBeChecked()
    await toggle(1).click()
    await expect.poll(() => host.profile().enabledModels).toEqual(["local/model-0", "second/other"])
    const second = host.body.locator('[data-settings-provider="second"]')
    await second.locator("button[aria-expanded]").click()
    const other = second.getByRole("switch", { name: "Enable other" })
    await other.click()
    await expect.poll(() => host.profile().enabledModels).toEqual(["local/model-0"])
    await local.locator("button[aria-expanded]").click()
    await toggle(0).click()
    await expect(local.getByRole("alert")).toContainText("Select another model first")
    await expect(toggle(0)).toBeChecked()
    expect(host.count("profile.update")).toBe(2)
    expect(host.profile().enabledModels).toEqual(["local/model-0"])
    await toggle(1).click()
    await expect.poll(() => host.profile().enabledModels).toEqual(["local/model-0", "local/model-1"])
    await expect(local.getByRole("alert")).toHaveCount(0)
  } finally { await host.close() }
})

test("phone preserves Pi model patterns until the user confirms a return to all models", async ({ page }) => {
  const original = { enabledModels: ["local/*:high", "other"], modelThinkingLevels: { "local/model-1": "medium" } }
  const host = await setup(page, true, 2, "model-", original)
  try {
    const local = host.body.locator('[data-settings-provider="local"]')
    await local.locator("button[aria-expanded]").click()
    await expect(local.locator("[data-model-id]")).toHaveCount(2)
    await expect(host.body).toContainText("/scoped-models")
    await expect(local.getByRole("switch")).toHaveCount(0)
    await expect(local.getByRole("combobox", { name: "Thinking level for model-1" })).toHaveValue("medium")
    const reset = host.body.getByRole("button", { name: "Use all available models", exact: true })
    await reset.click()
    const dialog = page.getByRole("dialog", { name: "Use all available models?" })
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(host.profile()).toMatchObject(original)
    expect(host.count("profile.update")).toBe(0)
    await reset.click()
    await dialog.getByRole("button", { name: "Use all available models", exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => host.profile()).toEqual({
      defaultProvider: "local", defaultModel: "model-0", modelThinkingLevels: original.modelThinkingLevels,
    })
    await expect(local.getByRole("switch", { name: "Enable model-0" })).toBeChecked()
    await expect(reset).toHaveCount(0)
    await expect(host.body.getByText("Ctrl+P cycles through all available models.")).toBeFocused()
    expect(host.count("models.list")).toBe(1)
    expect(host.count("profile.update")).toBe(1)
    expect(host.count("models.discover")).toBe(0)
  } finally { await host.close() }
})

test("a second viewer retires a pending cycle reset before it can clear new choices", async ({ page, context }) => {
  const host = await setup(page, false, 2, "model-", { enabledModels: ["local/model-0"] })
  const peer = await context.newPage()
  try {
    const reset = host.body.getByRole("button", { name: "Use all available models", exact: true })
    await reset.click()
    const dialog = page.getByRole("dialog", { name: "Use all available models?" })
    await expect(dialog).toBeVisible()
    await peer.goto(page.url())
    await peer.getByRole("button", { name: "Settings", exact: true }).click()
    await peer.getByRole("button", { name: "Models & sessions", exact: true }).click()
    const other = peer.locator('[data-settings-provider="second"]')
    await other.locator("button[aria-expanded]").click()
    const add = other.getByRole("switch", { name: "Enable other" })
    await expect(add).not.toBeChecked()
    await add.click()
    await expect.poll(() => host.profile().enabledModels).toEqual(["local/model-0", "second/other"])
    await expect(dialog).toHaveCount(0)
    await expect(reset).toBeEnabled()
    await expect(reset).toBeFocused()
    expect(host.count("profile.update")).toBe(0)
    expect(host.profile().enabledModels).toEqual(["local/model-0", "second/other"])
  } finally {
    await peer.close()
    await host.close()
  }
})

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
      const more = local.getByRole("button", { name: /Show more/ })
      if (phone) await more.click()
      else await more.press("Enter")
      await expect(local.locator("[data-model-id]")).toHaveCount(81)
      if (!phone) {
        const edit = local.locator("[data-model-id]").nth(50).getByRole("button", { name: "Edit" })
        await expect(edit).toBeFocused()
        await expect(edit).toBeInViewport({ ratio: 1 })
        // Changing a row from the first page must keep a later page's
        // choice, even after a navigation search refreshes the shell.
        const level = (id: string) => local.getByRole("combobox", { name: "Thinking level for " + id })
        await level("model-80").selectOption("high")
        await expect.poll(() => host.profile().modelThinkingLevels).toEqual({ "local/model-80": "high" })
        await expect(level("model-01")).toBeEnabled()
        const rail = page.getByRole("searchbox", { name: "Search settings" })
        await rail.fill("model")
        await rail.press("Escape")
        await level("model-01").selectOption("medium")
        await expect.poll(() => host.profile().modelThinkingLevels).toEqual({
          "local/model-80": "high", "local/model-01": "medium",
        })
        await expect(level("model-80")).toHaveValue("high")
        expect(count("profile.update")).toBe(2)
      }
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

test("Android starts with an empty catalog and guides corrections before writing a provider and model", async ({ page }) => {
  await android(page)
  await page.emulateMedia({ reducedMotion: "reduce" })
  let file = ""
  const host = await notebook(page, true, false, dir => { file = join(dir, "models.json") })
  const writes = () => host.operations.filter(op => op === "models.update")
  try {
    await page.setViewportSize({ width: 320, height: 660 })
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Models & sessions", exact: true }).click()
    const catalog = page.locator("[data-model-catalog]:visible")
    await expect(catalog).toContainText("No entries yet")
    await catalog.getByRole("button", { name: "Add provider" }).click()
    const dialog = page.locator(".settings-modal:visible")
    const save = dialog.getByRole("button", { name: "Save", exact: true })
    const warning = dialog.getByRole("alert")
    const invalid = async (control: Locator, description: RegExp) => {
      await dialog.locator(".settings-modal-body").evaluate(el => { el.scrollTop = el.scrollHeight })
      await save.click()
      await expect(warning).toContainText(description)
      await expect(warning).toBeInViewport({ ratio: 1 })
      await expect(control).toBeFocused()
      await expect(control).toBeInViewport({ ratio: 1 })
      await expect(control).toHaveAttribute("aria-invalid", "true")
      await expect(control).toHaveAccessibleDescription(description)
    }
    const id = dialog.getByLabel("Provider ID *")
    const endpoint = dialog.getByLabel("Endpoint URL (Base URL)")
    await endpoint.fill("missing-scheme")
    await invalid(id, /enter a provider ID/)
    await id.fill("desk")
    await expect(warning).toHaveCount(0)
    await expect(endpoint).toHaveValue("missing-scheme")
    await invalid(endpoint, /Endpoint URL/)
    await endpoint.clear()
    await invalid(endpoint, /Enter the endpoint Base URL/)
    await expect(id).toHaveValue("desk")
    expect(writes()).toHaveLength(0)
    await endpoint.fill("http://127.0.0.1:31000/v1")
    await save.click()
    await expect(dialog).toHaveCount(0)

    const provider = catalog.locator('[data-settings-provider="desk"]')
    await provider.locator("button[aria-expanded]").click()
    await provider.getByRole("button", { name: "Add model" }).click()
    await dialog.getByLabel("Model ID *").fill("daily")
    await dialog.getByRole("combobox", { name: /Context window/ }).selectOption("__custom__")
    const context = dialog.getByRole("spinbutton", { name: /Context window/ })
    await context.fill("0")
    await invalid(context, /Context window must/)
    expect(writes()).toHaveLength(1)
    await context.fill("8192")
    await expect(warning).toHaveCount(0)
    const preset = dialog.getByRole("combobox", { name: /Maximum output tokens/ })
    await preset.selectOption("__custom__")
    const output = dialog.getByRole("spinbutton", { name: /Maximum output tokens/ })
    await output.fill("-1")
    await invalid(output, /Maximum output tokens must/)
    await preset.selectOption({ index: 0 })
    await expect(warning).toHaveCount(0)
    await expect(output).toHaveCount(0)
    await expect(context).toHaveValue("8192")
    await save.click()
    await expect(dialog).toHaveCount(0)
    await expect(provider.locator('[data-model-id="daily"]')).toBeVisible()
    expect(JSON.parse(readFileSync(file, "utf8")).providers.desk.models).toMatchObject([{ id: "daily", contextWindow: 8192 }])
    expect(writes()).toHaveLength(2)
    expect(host.operations).not.toContain("models.discover")
    expect(host.controller.spawnedBySession.size).toBe(0)
  } finally { await host.close() }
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
    // A mouse or pen press spans multiple frames. Blurring on press can
    // dismiss the keyboard and move the action before the user releases.
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true })
    const point = await cancel.evaluate(el => {
      const box = el.getBoundingClientRect()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    })
    // Dragging away still abandons the click and keeps the current edit.
    await page.mouse.move(point.x, point.y)
    await page.mouse.down()
    await page.mouse.move(point.x, point.y - 56)
    await page.mouse.up()
    await expect(endpoint).toBeFocused()
    await expect(endpoint).toHaveValue("http://127.0.0.1:32000/v1")
    await page.mouse.move(point.x, point.y)
    await page.mouse.down()
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    await page.mouse.up()
    await expect(dialog).toHaveCount(0)
    await resize(844, 0)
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
    // Focus the URL as soon as the dialog mounts, before its first paint.
    // A deferred default focus must not jump back to Display name.
    await settings.evaluate(root => {
      const opening = new MutationObserver(() => {
        const url = root.querySelector<HTMLInputElement>('.settings-modal input[type="url"]')
        if (!url) return
        opening.disconnect()
        url.focus()
        const caret = url.value.lastIndexOf("/")
        url.setSelectionRange(caret, caret)
      })
      opening.observe(root, { childList: true, subtree: true })
    })
    await settings.getByTitle("Configure Voice", { exact: true }).click()
    const base = dialog.getByLabel("Base URL *")
    await resize(280, 30)
    await expect.poll(() => dialog.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(310)
    await expect(base).toBeFocused()
    await expect.poll(() => reachable(base)).toBe(true)
    await page.keyboard.insertText(":31000")
    await expect(base).toHaveValue("http://127.0.0.1:31000/")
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

test("keyboard browsing keeps the focused choice visible across wrapping, paging and filtering", async ({ page }) => {
  const host = await setup(page, false)
  try {
    const choice = page.getByRole("button", { name: "Default model", exact: true })
    await choice.press("Enter")
    const dialog = page.getByRole("dialog", { name: "Default model" })
    const search = dialog.getByRole("searchbox", { name: "Search models" })
    const options = dialog.locator("button.catalog-choice")
    const more = dialog.getByRole("button", { name: /Show more/ })
    const active = async (control: Locator) => {
      await expect(control).toBeFocused()
      await expect(control).toBeInViewport({ ratio: 1 })
    }
    await expect(options).toHaveCount(50)
    await active(search)
    await page.keyboard.press("Shift+Tab")
    await active(dialog.getByRole("button", { name: "Close dialog" }))
    await page.keyboard.press("Shift+Tab")
    await active(more)
    await page.keyboard.press("Enter")
    await expect(options).toHaveCount(82)
    await active(options.nth(50))
    await page.keyboard.press("End")
    await active(options.last())
    await page.keyboard.press("Home")
    await active(options.first())
    await page.keyboard.press("ArrowUp")
    await active(search)
    await search.fill("model-80")
    await expect(options).toHaveCount(1)
    await search.dispatchEvent("keydown", { key: "ArrowDown", isComposing: true })
    await active(search)
    await page.keyboard.press("ArrowDown")
    await active(options)
    expect(host.count("profile.update")).toBe(0)
    await page.keyboard.press("Enter")
    await expect(choice).toContainText("local/model-80")
    await active(choice)
    expect(host.count("profile.update")).toBe(1)
    expect(host.count("models.list")).toBe(3)

    const first = page.locator(".settings-back:visible")
    const last = page.getByRole("switch", { name: "Automatically generate titles for new sessions" })
    await first.focus()
    await page.keyboard.press("Shift+Tab")
    await active(last)
    await page.keyboard.press("Tab")
    await active(first)
  } finally { await host.close() }
})
