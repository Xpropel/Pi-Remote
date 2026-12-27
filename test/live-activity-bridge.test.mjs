import assert from "node:assert/strict"
import { after, afterEach, before, test } from "node:test"
import {
  androidLiveUpdateClear as clear,
  androidLiveUpdatePush as push,
  androidLiveUpdateRunDemo as demo,
  getLiveCapsuleSnapshot as snapshot,
  subscribeLiveCapsule,
  androidLiveUpdateRequestPermission as requestPermission,
} from "../ui/src/platform/liveActivity.ts"

// Use Capacitor's real plugin proxy and replace only its device transport.
// Calls through the proxy yield a microtask, like initial WebView startup.
const sent = []
let permission
let update
let previewResult
let requests = 0
const original = { androidBridge: globalThis.androidBridge, Capacitor: globalThis.Capacitor }
before(() => {
  globalThis.androidBridge = {}
  globalThis.Capacitor = {
    PluginHeaders: [{
      name: "PiLiveUpdate",
      methods: ["update", "clear", "runDemo", "requestPermission"].map(name => ({ name, rtype: "promise" })),
    }],
    nativePromise: async (plugin, method, args) => {
      assert.equal(plugin, "PiLiveUpdate")
      if (method === "requestPermission") {
        requests++
        return permission ?? { granted: true }
      }
      sent.push([method, args])
      if (method === "update" && update) return update
      if (method === "runDemo" && previewResult) return previewResult
      return { ok: true }
    },
  }
})
afterEach(async () => {
  await clear()
  sent.length = requests = 0
  permission = update = previewResult = undefined
})
after(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete globalThis[key]
    else globalThis[key] = value
  }
})

test("the first preview loses to a real update even while the plugin is loading", async () => {
  const preview = demo("asking")
  const next = push({ phase: "running", roomId: "local-only", taskLines: ["**run**", "2", "3", "4"] })
  const [result, ok] = await Promise.all([preview, next])
  assert.equal(ok, true)
  assert.deepEqual(sent.map(([method]) => method), ["update"])
  assert.deepEqual(result, { ok: false, reason: "superseded" })
  assert.equal(snapshot().roomId, "local-only")
  assert.equal(snapshot().demo, undefined)
  assert.equal(sent[0][1].roomId, undefined)
  assert.deepEqual(sent[0][1].taskLines, ["run", "2", "3"])
  assert.equal(sent[0][1].detail, "run\n2\n3")
})

test("a clear cancels both pending previews and pending details", async () => {
  const detail = push({ phase: "thinking", sessionTitle: "local-title" })
  const preview = demo()
  const stop = clear()
  await Promise.all([detail, preview, stop])
  assert.deepEqual(sent.map(([method]) => method), ["clear"])
  assert.equal(snapshot().phase, "idle")
})

test("revoking detail permission before delivery clears the local card as well", async () => {
  let allowed = true
  const delivery = push({ phase: "working", sessionTitle: "private title" }, () => allowed)
  allowed = false
  assert.equal(await delivery, false)
  assert.equal(snapshot().phase, "idle")
  assert.deepEqual(sent.map(([method]) => method), ["clear"])
})

test("late revocation does not clear a newer card or skip an explicit sign-out", async () => {
  let allowed = true
  const older = push({ phase: "working", detail: "older" }, () => allowed)
  allowed = false
  const stop = clear()
  const newer = push({ phase: "thinking" })
  await Promise.all([older, stop, newer])
  assert.deepEqual(sent.map(([method]) => method), ["clear", "update"])
  assert.equal(sent[1][1].phase, "thinking")
  assert.equal(snapshot().phase, "thinking")
})

test("a standalone preview reaches the plugin and can be stopped", async () => {
  assert.equal((await demo("asking")).ok, true)
  assert.equal(snapshot().demo, true)
  await clear()
  assert.equal(snapshot().phase, "idle")
  assert.deepEqual(sent, [["runDemo", { phase: "asking" }], ["clear", undefined]])
})

test("permission and preview share a prompt and a clear while it is open wins", async () => {
  const gate = Promise.withResolvers()
  permission = gate.promise
  const prompt = requestPermission()
  const preview = demo()
  await new Promise(resolve => setImmediate(resolve))
  await clear()
  gate.resolve({ granted: true })
  assert.equal((await prompt).granted, true)
  assert.equal((await preview).reason, "superseded")
  assert.equal(requests, 1)
  assert.equal(snapshot().phase, "idle")
  assert.deepEqual(sent.map(([method]) => method), ["clear"])
})

test("a rejected notification permission leaves an existing task alone", async () => {
  assert.equal(await push({ phase: "working" }), true)
  permission = { granted: false }
  assert.deepEqual(await demo(), { ok: false, reason: "notification_permission_denied" })
  assert.equal(snapshot().phase, "working")
  assert.deepEqual(sent.map(([method]) => method), ["update"])
})

test("a delayed native acknowledgement checks permission again", async () => {
  const gate = Promise.withResolvers()
  update = gate.promise
  let allowed = true
  const posted = push({ phase: "thinking", detail: "private" }, () => allowed)
  await new Promise(resolve => setImmediate(resolve))
  allowed = false
  gate.resolve({ ok: true })
  assert.equal(await posted, false)
  assert.deepEqual(sent.map(([method]) => method), ["update", "clear"])
  assert.equal(snapshot().phase, "idle")
})

test("a listener reacting to a clear cannot reorder it after its replacement", async () => {
  await push({ phase: "thinking" })
  let newer
  const stop = subscribeLiveCapsule(() => {
    if (snapshot().phase === "idle") newer = push({ phase: "working" })
  })
  try {
    await clear()
    await newer
    assert.deepEqual(sent.map(([method]) => method), ["update", "clear", "update"])
    assert.equal(snapshot().phase, "working")
  } finally {
    stop()
  }
})

test("an unavailable Android service closes the synthetic preview immediately", async () => {
  previewResult = { ok: false, reason: "service_unavailable" }
  assert.deepEqual(await demo(), previewResult)
  assert.equal(snapshot().phase, "idle")
  assert.equal(snapshot().demo, undefined)
})

test("a failed preview response cannot dismiss a replacement task", async () => {
  const gate = Promise.withResolvers()
  previewResult = gate.promise
  await push({ phase: "thinking" })
  const preview = demo("asking")
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(snapshot().phase, "thinking")
  await push({ phase: "running" })
  gate.resolve({ ok: false, reason: "service_unavailable" })
  assert.equal((await preview).reason, "superseded")
  assert.equal(snapshot().phase, "running")
})

test("a rejected preview keeps a running Android card visible", async () => {
  await push({ phase: "running", roomId: "active" })
  const running = snapshot()
  previewResult = { ok: false, reason: "service_unavailable" }
  assert.deepEqual(await demo(), previewResult)
  assert.equal(snapshot(), running)
})
