import { expect, test, type Page } from "@playwright/test"
import { viewerHello } from "./personalFrames"

/** The first credential screen must work before any workspace is selected.
 * A cached returning login or a direct session link can take the fast path. */
function watchEntries(page: Page) {
  const scripts: string[] = []
  const connections: string[] = []
  page.on("request", req => {
    const path = new URL(req.url()).pathname
    if (/\/assets\/[^/]+\.js$/.test(path)) scripts.push(path)
  })
  page.on("websocket", ws => connections.push(ws.url()))
  return { scripts, connections }
}

for (const width of [390, 1440]) {
  test("a fresh login does not fetch the workspace before Connect at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const { scripts, connections } = watchEntries(page)
    const attempts: string[] = []
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1/, socket => {
      socket.onMessage(data => {
        const message = JSON.parse(String(data))
        if (message.type === "auth") {
          attempts.push(message.token)
          socket.send(JSON.stringify({ ...viewerHello, devices: [], rooms: [], serverName: "Local" }))
        }
      })
    })
    await page.goto("/")
    const input = page.getByLabel("Viewer token", { exact: true })
    await expect(input).toBeVisible()
    await input.fill("synthetic-credential")
    expect(scripts.filter(path => /\/(vendor-markdown|PiReply|TeamApp|SessionSurface)-/.test(path))).toEqual([])
    expect(connections).toEqual([])
    expect(attempts).toEqual([])
    await input.press("Enter")
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible()
    expect(attempts).toEqual(["synthetic-credential"])
    expect(scripts.filter(url => /\/vendor-markdown-/.test(url))).toHaveLength(1)
  })
}

test("a failure to fetch the conversation renderer leaves the login form and Team switch usable", async ({ page }) => {
  const { scripts } = watchEntries(page)
  await page.route(/\/assets\/vendor-markdown-.*\.js$/, route => route.abort())
  await page.goto("/")
  await expect(page.getByLabel("Viewer token", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Team", exact: true }).click()
  await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
  expect(scripts.filter(path => /\/vendor-markdown-/.test(path))).toEqual([])
})
