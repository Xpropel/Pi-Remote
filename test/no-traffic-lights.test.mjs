// Product requirement: UI must not render fake macOS-style window traffic-light dots (the web app is not a native window, so decorative dots mislead users).
import test from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else if (/\.(tsx?|css)$/.test(entry.name)) out.push(full)
  }
  return out
}

const FORBIDDEN = [
  { needle: "TrafficLights", why: "Cursor kit traffic-light component must no longer be rendered or exported" },
  { needle: "data-slot=\"traffic-lights\"", why: "must not render traffic-lights DOM" },
  { needle: "--cw-traffic", why: "Cursor traffic token has been removed" },
]

test("Product code no longer contains any traffic-light implementation", async () => {
  const roots = [fileURLToPath(new URL("../ui/src/components/", import.meta.url)), fileURLToPath(new URL("../ui/src/pi/variants/", import.meta.url))]
  const files = (await Promise.all(roots.map((dir) => walk(dir)))).flat()
  assert.ok(files.length > 20)
  for (const file of files) {
    const text = await readFile(file, "utf8")
    for (const { needle, why } of FORBIDDEN) {
      assert.equal(text.includes(needle), false, `${path.relative(ROOT, file)} still contains ${needle} (${why})`)
    }
  }
})

test("Cursor traffic token has been removed from tokens/theme", async () => {
  for (const file of ["../ui/src/pi/styles/tokens.css", "../ui/src/pi/styles/tokens.local.css", "../ui/src/pi/styles/theme.css"]) {
    const text = await readFile(new URL(file, import.meta.url), "utf8")
    assert.equal(text.includes("--cw-traffic"), false, `${file} still contains --cw-traffic token`)
  }
})
