import assert from "node:assert/strict"
import { test } from "node:test"
import { saveDownload } from "../ui/src/platform/download.ts"
import { downloadTextFile } from "../ui/src/pi/settings/pages/dataTools.ts"

function environment(t, options = {}) {
  const urls = []
  const clicks = []
  const removals = []
  const timers = []
  const released = []
  const before = [globalThis.window, globalThis.document]
  t.after(() => {
    if (before[0]) globalThis.window = before[0]
    else delete globalThis.window
    if (before[1]) globalThis.document = before[1]
    else delete globalThis.document
  })
  globalThis.window = { setTimeout: cb => timers.push(cb), ...options }
  globalThis.document = {
    body: { appendChild() {} },
    createElement(tag) {
      assert.equal(tag, "a")
      return {
        style: {},
        click() { clicks.push(this.download) },
        remove() { removals.push(this.href) },
      }
    },
  }
  t.mock.method(URL, "createObjectURL", blob => "blob:mock-" + urls.push(blob))
  t.mock.method(URL, "revokeObjectURL", url => released.push(url))
  return { urls, clicks, removals, timers, released }
}

test("a browser export stays available until the browser handles the click and keeps arbitrary bytes", async t => {
  const { urls, clicks, removals, timers, released } = environment(t)
  const text = "Project 📝\n恢复\n"
  const pending = downloadTextFile("项目.txt", text, "text/plain")
  assert.deepEqual(clicks, ["项目.txt"], "the click stays in the original user gesture")
  assert.ok(await pending)
  const binary = Uint8Array.of(0, 77, 192, 255, 33)
  const saved = await saveDownload({ name: "output.bin", data: Buffer.from(binary).toString("base64"), encoding: "base64", mimeType: "application/octet-stream" })
  assert.equal(saved.ok, true)
  assert.equal(await urls[0].text(), text)
  assert.deepEqual(new Uint8Array(await urls[1].arrayBuffer()), binary)
  assert.deepEqual(clicks, ["项目.txt", "output.bin"])
  assert.deepEqual(removals, ["blob:mock-1", "blob:mock-2"])
  assert.deepEqual(released, [])
  for (const run of timers) run()
  assert.deepEqual(released, removals)
})

test("an interrupted click or malformed binary leaves no prepared download behind", async t => {
  const { urls, removals, timers, released } = environment(t)
  document.body.appendChild = node => { node.click = () => { throw Error("unavailable") } }
  assert.equal(await downloadTextFile("report.txt", "example", "text/plain"), false)
  assert.equal((await saveDownload({ name: "empty.png", data: "invalid-data", encoding: "base64", mimeType: "image/png" })).ok, false)
  assert.equal(urls.length, 1)
  assert.deepEqual(removals, ["blob:mock-1"])
  for (const run of timers) run()
  assert.deepEqual(released, removals)
})

test("native document export awaits the share bridge and never reports a browser fallback as saved", async t => {
  const { urls, clicks } = environment(t, { webkit: { messageHandlers: { bridge: {} } } })
  assert.equal(await downloadTextFile("summary.json", "{}"), false)
  const input = []
  const completions = []
  const shareFile = file => {
    input.push(file)
    return new Promise(resolve => completions.push(resolve))
  }
  const previous = globalThis.Capacitor
  t.after(() => {
    if (previous === undefined) delete globalThis.Capacitor
    else globalThis.Capacitor = previous
  })
  globalThis.Capacitor = { Plugins: { PiFileShare: { shareFile } } }
  for (const ok of [false, true]) {
    const result = downloadTextFile("summary.json", "📝")
    assert.equal(input.length, 1)
    assert.deepEqual(input.pop(), { name: "summary.json", data: "📝", encoding: "utf8", mimeType: "application/json" })
    completions.pop()({ ok })
    assert.equal(await result, ok)
  }
  assert.deepEqual(urls, [])
  assert.deepEqual(clicks, [])
})
