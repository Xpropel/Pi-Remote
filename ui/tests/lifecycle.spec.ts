import { test, expect } from "@playwright/test"
import { browserFixture } from "./browserFixture"

// Render real settings and event handlers. Hold the device responses until
// after a navigation that reuses a local device ID on another server.
browserFixture("lifecycle.fixture.tsx", { openDefault: true })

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

const speechConfig = {
  configured: true, activeProviderId: "first", updatedAt: 100,
  providers: [{ id: "first", name: "Provider", protocol: "openai_whisper", baseUrl: "http://127.0.0.1/",
    model: "standard", models: ["standard"], prompt: "", builtin: false, hasApiKey: true }],
}

for (const action of ["Turn off", "Block", "Switch room", "Log in again"]) {
  test(action + " retires the old recognizer before the new screen can receive speech", async ({ page }) => {
    await page.goto("http://127.0.0.1/?case=voice")
    await page.getByText("Listen", { exact: true }).click()
    await expect(page.locator("#listening")).toHaveText("true")
    await page.getByText(action, { exact: true }).click()
    await expect(page.locator("#draft")).toHaveText("")
    await expect(page.locator("#listening")).toHaveText("false")
    expect(await page.evaluate(() => Reflect.get(window, "abortCount")())).toBe(1)
  })
}

test("the first frame for another viewer never shows the previous speech provider", async ({ page }) => {
  await page.route("**/api/stt/config", route => route.fulfill({
    json: route.request().headers().authorization?.includes("other")
      ? { configured: false, providers: [] } : speechConfig,
  }))
  await page.goto("http://127.0.0.1/?case=voice")
  await expect(page.locator("#provider")).toHaveText("Provider")
  await page.evaluate(() => { Reflect.get(window, "snapshots").length = 0 })
  await page.getByText("Change viewer").click()
  await expect(page.locator("#provider")).toBeEmpty()
  expect(await page.evaluate(() => Reflect.get(window, "snapshots"))).toEqual([""])
})

for (const step of ["permission", "stop", "same room"]) {
  test("Android dictation uploads only for its original room – " + step, async ({ page }) => {
    let uploads = 0
    await page.route("**/api/stt/config", route => route.fulfill({ json: speechConfig }))
    await page.route("**/api/stt/transcribe*", route => {
      uploads++
      return route.fulfill({ json: { ok: true, text: "old room", model: "standard", latencyMs: 1, providerId: "first" } })
    })
    await page.goto("http://127.0.0.1/?case=voice-android")
    await expect(page.locator("#provider")).toHaveText("Provider")
    await page.getByText("Listen", { exact: true }).click()
    expect(await page.evaluate(() => Reflect.get(window, "native").starts)).toBe(1)
    if (step !== "permission") {
      await page.evaluate(() => Reflect.get(window, "allow")())
      await expect(page.locator("#listening")).toHaveText("true")
      await page.getByText("Stop", { exact: true }).click()
      expect(await page.evaluate(() => Reflect.get(window, "native").stops)).toBe(1)
    }
    if (step === "same room") {
      await page.evaluate(() => Reflect.get(window, "release")())
      await expect(page.locator("#draft")).toHaveText("old room")
      expect(uploads).toBe(1)
      return
    }
    await page.getByText("Switch room").click()
    await page.evaluate(async step => {
      Reflect.get(window, step === "stop" ? "release" : "allow")()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, step)
    if (step === "permission") expect(await page.evaluate(() => Reflect.get(window, "native").cancels)).toBe(1)
    await expect(page.locator("#listening")).toHaveText("false")
    await expect(page.locator("#draft")).toBeEmpty()
    expect(uploads).toBe(0)
  })
}

for (const view of ["stt", "stt-phone"]) {
  test(view + " focuses incomplete speech settings and clears a test result when the endpoint changes", async ({ page }) => {
    const writes: string[] = []
    let checks = 0
    await page.route("**/api/stt/test", route => {
      checks++
      return route.fulfill({ json: { ok: true, providerId: "first", model: "standard", latencyMs: 12 } })
    })
    await page.route("**/api/stt/config", route => {
      if (route.request().method() === "GET") return route.fulfill({ json: speechConfig })
      writes.push(route.request().method())
      return route.abort()
    })
    await page.goto("http://127.0.0.1/?case=" + view)
    await page.getByTitle("Configure Provider", { exact: true }).click()
    const dialog = page.getByRole("dialog")
    const save = dialog.getByRole("button", { name: "Save", exact: true })
    const name = dialog.getByLabel("Display name", { exact: true })
    const base = dialog.getByLabel("Base URL *")
    await name.fill("My draft")
    await base.clear()
    await save.click()
    await expect(base).toBeFocused()
    await expect(base).toHaveAccessibleDescription("Enter the endpoint Base URL")
    await base.fill("http://127.0.0.1/")
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    await dialog.getByRole("button", { name: "Test endpoint", exact: true }).click()
    await expect(dialog.getByRole("status")).toContainText("Test passed")
    await base.fill("http://127.0.0.1:31000/")
    await expect(dialog.getByRole("status")).toHaveCount(0)
    const model = dialog.getByRole("combobox", { name: "Speech model", exact: true })
    await model.selectOption({ label: "Custom model name…" })
    await save.click()
    const custom = dialog.getByLabel("Custom model ID *")
    await expect(custom).toBeFocused()
    await expect(custom).toHaveAccessibleDescription("Enter the speech recognition model name")
    await model.selectOption("standard")
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    await expect(name).toHaveValue("My draft")
    expect(checks).toBe(1)
    expect(writes).toEqual([])
  })

  test(view + " keeps provider drafts across active changes and clears them at logout", async ({ page }) => {
    await page.route("**/api/stt/config", route => route.fulfill({ json: speechConfig }))
    await page.goto("http://127.0.0.1/?case=" + view)
    await page.getByTitle("Configure Provider", { exact: true }).click()
    const name = page.getByLabel("Display name", { exact: true })
    const active = page.getByLabel("Set as default speech recognition provider after saving")
    await expect(active).toBeChecked()
    await name.fill("Working")
    await page.getByText("Change default", { exact: true }).evaluate((button: HTMLButtonElement) => button.click())
    await expect(active).not.toBeChecked()
    await expect(name).toHaveValue("Working")
    await page.getByText("New login", { exact: true }).evaluate((button: HTMLButtonElement) => button.click())
    await expect(name).toHaveCount(0)
  })
}

test("two settings views merge edits, reject outdated imports and handle a remote clear", async ({ page }) => {
  await page.goto("http://127.0.0.1/?case=local")
  await page.evaluate(() => {
    const frame = document.createElement("iframe")
    frame.src = "/?case=local"
    document.body.appendChild(frame)
  })
  const peer = page.frameLocator("iframe")
  await expect(peer.locator("#current")).toHaveText("public-enter")
  await page.getByRole("button", { name: "Privacy" }).click()
  await expect(peer.locator("#current")).toHaveText("private-enter")
  await expect(peer.locator("#host")).toHaveText("private-enter")
  await peer.getByRole("button", { name: "Import" }).click()
  await expect(peer.locator("#result")).toHaveText("stale")
  await expect(page.locator("#current")).toHaveText("private-enter")
  await peer.getByRole("button", { name: "Shortcut" }).click()
  await expect(page.locator("#current")).toHaveText("private-ctrl-enter")
  await expect(page.locator("#host")).toHaveText("private-ctrl-enter")
  await page.evaluate(() => localStorage.clear())
  await expect(peer.locator("#current")).toHaveText("public-enter")
  expect(await page.evaluate(() => localStorage.getItem(Reflect.get(window, "settingsKey")))).toBeNull()
})

test("a different storage area cannot publish an unrelated change, and previews stay isolated", async ({ page }) => {
  for (const scenario of ["local", "preview"]) {
    await page.goto("http://127.0.0.1/?case=" + scenario)
    await page.getByRole("button", { name: "Privacy" }).click()
    await expect(page.locator("#current")).toHaveText("private-enter")
    const isolated = scenario === "preview"
    const state = await page.evaluate(() => {
      const key = Reflect.get(window, "settingsKey")
      const stored = localStorage.getItem(key)
      localStorage.removeItem(key)
      window.dispatchEvent(new StorageEvent("storage", { key, storageArea: sessionStorage }))
      return { saved: stored !== null, events: Reflect.get(window, "events").length }
    })
    expect(state).toEqual({ saved: !isolated, events: isolated ? 0 : 1 })
    await expect(page.locator("#current")).toHaveText("private-enter")
    await expect(page.locator("#host")).toHaveText(isolated ? "public-enter" : "private-enter")
    await page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: localStorage })))
    await expect(page.locator("#host")).toHaveText("public-enter")
    await expect(page.locator("#current")).toHaveText(isolated ? "private-enter" : "public-enter")
  }
})
