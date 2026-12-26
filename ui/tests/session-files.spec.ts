import { expect, test } from "@playwright/test"
import { existsSync, readFileSync } from "node:fs"
import { notebook } from "./personalComputer"

for (const phone of [false, true]) {
  const platform = phone ? "phone" : "desktop"
  test(`${platform} keeps the opened version on a conflicting rename and awaits a new confirmation`, async ({ page }) => {
    const host = await notebook(page, phone)
    try {
      const { files, first, action, deviceId, sessionId } = host
      await action("rename")
      const input = page.locator('[data-cw-id="pi-rename-input"]')
      const save = page.locator('[data-cw-id="pi-rename-save"]')
      await expect(input).toHaveValue("Sample notebook")
      await input.fill("Do not overwrite")
      const second = await host.edit()
      expect(second).not.toBe(first)
      await save.click()
      const check = page.getByRole("button", { name: "Check latest version" })
      await expect(check).toBeVisible()
      expect(files).toEqual([{ op: "sessions.rename", params: { deviceId, sessionId, accessRevision: host.accessRevision, fileRevision: first, clearedAt: 0, name: "Do not overwrite" } }])
      expect(host.lookup().name).toBe("Edited elsewhere")
      await check.click()
      await expect(input).toHaveValue("Edited elsewhere")
      expect(files.map(f => f.op)).toEqual(["sessions.rename", "sessions.get"])
      await input.fill("Reviewed notebook")
      await save.click()
      await expect(input).toHaveCount(0)
      await expect.poll(() => host.lookup().name).toBe("Reviewed notebook")
      expect(files.at(-1)?.params).toEqual({ deviceId, sessionId, accessRevision: host.accessRevision, fileRevision: second, clearedAt: 0, name: "Reviewed notebook" })
      expect(readFileSync(host.file, "utf8")).not.toContain("Do not overwrite")
      await expect(page.getByText("Reviewed notebook", { exact: true }).first()).toBeVisible()
    } finally { await host.close() }
  })

  test(`${platform} exports a single branch or the exact raw file, then selects a confirmed fork`, async ({ page }) => {
    const host = await notebook(page, phone)
    try {
      const { files, action, deviceId, sessionId, first } = host
      await action("export")
      const dialog = page.locator('[data-slot="pi-export-dialog"]:visible')
      await expect(dialog).toContainText("This branch")
      await expect(dialog).not.toContainText("Alternative branch")
      await expect(dialog).not.toContainText("Private tool output")
      await dialog.getByText("JSONL (raw)", { exact: true }).click()
      await expect(dialog).toContainText("all branches")
      await expect(dialog).toContainText("Alternative branch")
      await expect(dialog).toContainText("Private tool output")
      const download = page.waitForEvent("download")
      await page.getByRole("button", { name: /Download \.jsonl/ }).click()
      expect(readFileSync(await (await download).path(), "utf8")).toBe(readFileSync(host.file, "utf8"))
      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await action("fork")
      await page.getByRole("button", { name: "Start fork" }).click()
      await expect.poll(() => host.controller.publishedSessions.size).toBe(2)
      const id = [...host.controller.publishedSessions.keys()].find(item => item !== sessionId)
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem("pi_lazy_session"))).toContain(id)
      const target = { deviceId, sessionId, accessRevision: host.accessRevision, fileRevision: first, clearedAt: 0 }
      expect(files).toEqual([
        { op: "sessions.export", params: { ...target, format: "text" } },
        { op: "sessions.export", params: { ...target, format: "jsonl" } },
        { op: "sessions.fork", params: target },
      ])
      expect(host.controller.spawnedBySession.size).toBe(0)
    } finally { await host.close() }
  })
}

test("permanent deletion needs explicit authorization and confirmation for the opened revision", async ({ page }) => {
  const host = await notebook(page, false, true)
  try {
    await host.action("delete")
    const input = page.getByLabel("Admin token", { exact: true })
    await input.fill(host.credential)
    await page.getByRole("button", { name: "Use in this tab" }).click()
    await expect(page.getByText(/cannot be recovered after deletion/)).toBeVisible()
    expect(existsSync(host.file)).toBe(true)
    expect(host.files).toEqual([])
    await page.locator('[data-cw-id="pi-delete-confirm"]').click()
    await expect.poll(() => existsSync(host.file)).toBe(false)
    await expect(page.locator('[data-pi-row-key="notes"]')).toHaveCount(0)
    expect(host.files).toEqual([{ op: "sessions.delete", params: {
      deviceId: host.deviceId, accessRevision: host.accessRevision, sessionId: host.sessionId, fileRevision: host.first, clearedAt: 0, requireTrash: false,
    } }])
  } finally { await host.close() }
})
