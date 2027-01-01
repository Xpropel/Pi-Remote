import { test } from "@playwright/test"
import { resolve } from "node:path"
import { build } from "vite"

/** Compile only the test entry in memory. Unhandled network requests stay
 * blocked, including on fixture pages using the native platform adapters. */
export function browserFixture(entry: string, { openDefault = false, development = false } = {}) {
  let styles = ""
  const files = new Map<string, string | Buffer>()
  test.beforeAll(async () => {
    const root = resolve(import.meta.dirname, "..")
    const result = await build({
      root, configFile: false, publicDir: false, logLevel: "error",
      define: development ? { "process.env.NODE_ENV": JSON.stringify("development") } : undefined,
      resolve: { alias: { "@": resolve(root, "src") } },
      build: { write: false, target: "esnext", rolldownOptions: {
        input: resolve(root, "tests", entry),
        external: ["shiki"], output: { entryFileNames: "main.js" },
      } },
    })
    if (!("output" in result)) throw new Error("Missing fixture")
    styles = result.output.filter(file => file.fileName.endsWith(".css"))
      .map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join("")
    for (const file of result.output) files.set("/" + file.fileName, file.type === "chunk" ? file.code : Buffer.from(file.source))
  })
  test.afterAll(() => files.clear())
  test.beforeEach(async ({ page }) => {
    await page.route("**/*", route => {
      const { pathname } = new URL(route.request().url())
      if (pathname === "/") return route.fulfill({ contentType: "text/html",
        body: `<!doctype html>${styles}<div id="root"></div><script src="/main.js" type="module"></script>` })
      const body = files.get(pathname)
      const contentType = pathname.endsWith(".css") ? "text/css" : "text/javascript"
      return body ? route.fulfill({ contentType, body }) : route.abort()
    })
    if (openDefault) await page.goto("http://127.0.0.1/")
  })
}
