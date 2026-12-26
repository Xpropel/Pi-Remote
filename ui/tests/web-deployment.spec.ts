import { expect, test } from "@playwright/test"
import { cpSync, copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"

// The verification page is served with exactly the same CSP and framing
// policy as the production UI. A 200 response does not prove it can run.
for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " verifies the deployed viewer without sharing a login with any other origin", async ({ page }) => {
    const root = mkdtempSync(join(tmpdir(), "viewer-check-"))
    try {
      const webRoot = join(root, "web")
      cpSync(resolve("../web"), webRoot, { recursive: true })
      for (const file of ["verify.html", "verify.js"]) {
        const source = resolve("../deploy", file)
        copyFileSync(source, join(webRoot, file))
      }
      const relay = await openDataRelay({ webRoot })
      const origin = "http://127.0.0.1:" + relay.relay.viewerPort
      const blocked: string[] = [], sockets: string[] = [], errors: string[] = []
      page.on("pageerror", error => errors.push(error.name))
      page.on("console", message => {
        if (message.type() === "error" && /Content Security Policy|frame-ancestors/i.test(message.text())) errors.push("CSP")
      })
      page.on("websocket", ws => sockets.push(ws.url()))
      await page.route("**/*", route => {
        const url = new URL(route.request().url())
        if (url.origin === origin || url.protocol === "data:") return route.continue()
        blocked.push(url.host)
        return route.abort()
      })
      try {
        await page.setViewportSize(phone ? { width: 320, height: 568 } : { width: 1280, height: 860 })
        const response = await page.goto(origin + "/verify.html?base=/unused#discard")
        expect(page.url()).toBe(origin + "/verify.html")
        const headers = response!.headers()
        expect(headers["x-frame-options"]).toBe("DENY")
        expect(headers["content-security-policy"].split("script-src ")[1].split(";")[0]).not.toContain("unsafe-inline")
        expect(errors).toEqual([])
        await expect(page.locator("#health")).toHaveAttribute("data-state", "ok")
        await expect(page.locator("#assets")).toHaveAttribute("data-state", "ok")
        expect(sockets).toEqual([])
        // A stale relay may serve new files while it is still restarting.
        // Never offer credentials to a relay with another protocol.
        await page.route(origin + "/healthz", route => route.fulfill({ json: { ok: true, proto: 4 } }), { times: 1 })
        await page.locator("#retry").click()
        await expect(page.locator("#health")).toHaveAttribute("data-state", "bad")
        await expect(page.locator("#retry")).toBeEnabled()
        await expect(page.locator("#go")).toBeDisabled()
        expect(sockets).toEqual([])

        // A healthy service can still be behind a cache serving an earlier
        // viewer. Require both parts of the sign-in path to be current.
        await page.route(origin + "/", async route => {
          const response = await route.fetch()
          const body = (await response.text()).replace('name="pi-relay-protocol" content="5"', 'name="pi-relay-protocol" content="4"')
          await route.fulfill({ response, body })
        }, { times: 1 })
        await page.locator("#retry").click()
        await expect(page.locator("#health")).toHaveAttribute("data-state", "ok")
        await expect(page.locator("#assets")).toHaveAttribute("data-state", "bad")
        await expect(page.locator("#go")).toBeDisabled()
        await expect(page.locator("#retry")).toBeEnabled()
        await page.route(origin + "/assets/*.js", route => route.fulfill({ contentType: "text/html", body: "Fallback" }), { times: 1 })
        await page.locator("#retry").click()
        await expect(page.locator("#retry")).toBeEnabled()
        await expect(page.locator("#assets")).toHaveAttribute("data-state", "bad")
        await expect(page.locator("#go")).toBeDisabled()
        expect(sockets).toEqual([])

        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        await page.route(origin + "/assets/*.js", async route => { await gate; await route.continue() }, { times: 1 })
        await page.locator("#retry").click()
        try {
          await expect(page.locator("#health")).toHaveAttribute("data-state", "ok")
          await expect(page.locator("#assets")).toHaveAttribute("data-state", "pending")
          await expect(page.locator("#go")).toBeDisabled()
        } finally { release() }
        await expect(page.locator("#assets")).toHaveAttribute("data-state", "ok")
        await page.locator("#tok").fill(relay.relay.cfg.viewerToken)
        await page.locator("#go").click()
        await expect(page.locator("#auth")).toHaveAttribute("data-state", "ok")
        expect(sockets).toEqual([origin.replace("http:", "ws:") + "/"])
        await expect(page.locator("#tok")).toHaveValue("")
        expect(await page.evaluate(value => [location.href, document.body.innerText,
          ...Object.values(localStorage), ...Object.values(sessionStorage)].some(v => String(v).includes(value)),
          relay.relay.cfg.viewerToken)).toBe(false)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        expect(blocked).toEqual([])
        expect(errors).toEqual([])
      } finally { await relay.close() }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}
