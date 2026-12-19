// P12 bug gating regression: settings/new are not suppressed by connecting.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"

const ROOT = new URL("../", import.meta.url)
const read = (path) => fs.readFile(new URL(path, ROOT), "utf8")
const { phonePageOf } = await import("../ui/src/pi/model/phoneRoute.ts")

test("P12 high-2: settings/new stay routable during connecting (not suppressed by connecting gate)", () => {
  const base = { boot: "connecting", view: "settings", pane: null, phonePage: "list", search: null, roomId: "", opening: false }
  assert.equal(phonePageOf(base), "settings")
  assert.equal(phonePageOf({ ...base, view: "new" }), "new")
  // Regular session view still routes to list during connecting (connecting only gates session view)
  assert.equal(phonePageOf({ ...base, view: "session" }), "list")
})

test("P12 high-1: Cursor DesktopApp settings/new branch comes before connecting", async () => {
  const file = await read("ui/src/pi/containers/DesktopApp.tsx")
  const settings = file.indexOf('ui.view === "settings"')
  const connecting = file.indexOf('boot === "connecting"')
  assert.ok(settings >= 0 && connecting >= 0)
  assert.ok(settings < connecting, "settings branch should precede connecting")
})
