// Production regression guard: settings is a global view and must remain reachable with no devices / all offline.
import test from "node:test"
import assert from "node:assert/strict"

test("phone route: ui.view=settings resolves to settings page even with no devices or all offline", async () => {
  const { phonePageOf } = await import("../ui/src/pi/model/phoneRoute.ts")
  const base = { view: "settings", pane: null, phonePage: "list", search: null, roomId: "" }
  assert.equal(phonePageOf({ ...base, boot: "no-devices" }), "settings")
  assert.equal(phonePageOf({ ...base, boot: "all-offline" }), "settings")
  assert.equal(phonePageOf({ ...base, boot: "ready" }), "settings")
})
