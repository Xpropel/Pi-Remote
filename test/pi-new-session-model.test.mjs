// Model menu Auto option was completely removed (2026-11-13 user decision: "we don't have an auto model"):
// the menu now shows only search + configured models, and the button beside the composer always displays the actual model name.
// Auto-specific rules and wiring assertions from pi-model-auto.test.mjs were deleted with Auto; this file keeps two groups:
// 1. Regression pins ensuring Auto does not return to the menu, containers, or storage layer;
// 2. New-session page tests moved from pi-model-auto.test.mjs (displaying the device default model read-only is separate from Auto).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

describe("model menu no longer has Auto", () => {
  test("PiModelMenu: no Auto row, no Auto toggle, props no longer accept defaultModel / auto / onAutoChange", () => {
    const src = read("components/pi/composer/PiModelMenu.tsx")
    assert.doesNotMatch(src, /pi-model-auto/)
    assert.doesNotMatch(src, /ModelAutoRow|modelAutoOn|autoOn|showAuto/)
    assert.doesNotMatch(src, /Auto: use device default model/)
    assert.doesNotMatch(src, /defaultModel\?|auto\?:|onAutoChange\?:/)
  })

  test("Auto rule module is deleted and containers/shared layer no longer contain Auto wiring or storage", () => {
    assert.equal(fs.existsSync(new URL("../ui/src/components/pi/composer/modelAuto.ts", import.meta.url)), false)
    const container = read("pi/containers/ComposerContainer.tsx")
    assert.doesNotMatch(container, /useModelAuto|modelAuto|onAutoChange/)
    assert.doesNotMatch(container, /name: "Auto"/)
    const shared = read("pi/containers/cShared.ts")
    assert.doesNotMatch(shared, /useModelAuto|MODEL_AUTO|modelAuto/)
  })

  test("composer model button always displays the active model via modelPillOf, never Auto", () => {
    const src = read("pi/containers/ComposerContainer.tsx")
    assert.match(src, /model=\{modelPillOf\(relay\)\}/)
  })
})

describe("new-session model selection: stage locally, apply after room creation, never mutate existing rooms", () => {
  const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  const fnBody = (src, head) => {
    const at = src.indexOf(head)
    assert.ok(at >= 0, `Could not find ${head}`)
    const next = src.slice(at + head.length).search(/\n(?:export )?(?:function|const) /)
    return next < 0 ? src.slice(at) : src.slice(at, at + head.length + next)
  }

  test("NewSessionContainer: NewModelMenu updates only local store without set_model / set_thinking_level; applied before first send once room is ready", () => {
    const src = code(read("pi/containers/NewSessionContainer.tsx"))
    assert.doesNotMatch(src, /useModelAuto|useModelActions|ModelMenuContent/, "new session page must not import Auto or useModelActions that mutate existing rooms")
    const menuBody = fnBody(src, "function NewModelMenu(")
    assert.doesNotMatch(menuBody, /set_model|set_thinking_level/, "picking a new-session model must never send switch commands to an existing room")
    assert.match(menuBody, /useDeviceModelData\(/)
    assert.match(menuBody, /setStore\(\{/)
    const flowBody = fnBody(src, "function useStartFlow(")
    const prepareAt = flowBody.indexOf("await prepareInitialPrompt(")
    const sendTextAt = flowBody.indexOf("await relay.sendText(")
    assert.ok(prepareAt > 0 && sendTextAt > prepareAt, "new room must confirm the model before sendText")
    assert.match(flowBody, /if \(!expected \|\| !draft\.unchanged\(\)\) return/)
    assert.match(src, /const defaultModel = useDeviceDefaultModel\(relay, device\?\.id \?\? null\)/)
    assert.match(src, /defaultModelName = modelPillName\(\{ model: defaultModel\?\.name \}\) \?\? EMPTY_MODEL_FALLBACK/)
    assert.match(src, /modelMenu=\{/)
    assert.match(src, /id === C_IDS\.newModel/)
  })

  test("useDeviceDefaultModel and useDeviceModelData: both send only read-only get_available_models", () => {
    const shared = read("pi/containers/cShared.ts")
    const defBody = code(fnBody(shared, "export function useDeviceDefaultModel("))
    assert.match(defBody, /useAppliedDefaultModel\(relay, deviceId\)/)
    assert.match(defBody, /effectiveDeviceDefaultOf\(undefined, applied\)/)
    assert.doesNotMatch(defBody, /runDeviceCommand|runCommand|get_available_models|set_model|set_thinking_level/)
    const dataBody = code(fnBody(shared, "export function useDeviceModelData("))
    assert.match(dataBody, /useComputerChoices\(relay, deviceId, open && mode === "device"\)/)
    assert.doesNotMatch(dataBody, /runDeviceCommand|runCommand|get_available_models|set_model|set_thinking_level/)
    const choices = code(fnBody(shared, "function useComputerChoices("))
    assert.match(choices, /availableModels\(request\.deviceId, controller\.signal\)/)
    assert.match(choices, /controller\.abort\(\)/)
    assert.match(shared, /newModel:\s*"c:new-model"/)
  })

  test("PiEmptyComposer: interactive model selector works (desktop menu / phone sheet); static state remains read-only with no boilerplate", async () => {
    const src = code(read("components/pi/composer/PiEmptyComposer.tsx"))
    assert.match(src, /withMenu\(\s*"model"/)
    assert.match(src, /sheetClick\("model"/)
    assert.match(src, /<TextSelector[\s\S]*?data-cw-id="pi-new-model"/)
    assert.match(src, /<div data-cw-id="pi-new-model"/)
    const options = await import("../ui/src/components/pi/composer/options.ts")
    assert.equal(options.EMPTY_MODEL_FALLBACK, "Device default model")
    assert.equal(options.EMPTY_PLACEHOLDER, "What should pi do?")
    assert.equal(options.BLOCKED_PLACEHOLDER, "Input disabled")
    assert.equal(options.FOLLOW_UP_PLACEHOLDER, "Continue asking…")
    assert.match(src, /export const EMPTY_MODEL_NOTE = ""/)
    assert.doesNotMatch(src, /You can switch in the composer after starting/)
  })
})

const { prepareInitialPrompt } = await import("../ui/src/relay/initialPrompt.ts")
const { createDraftActions, bindNewSessionDraft, newSessionDraftOf, keepStartingDraft, setNewSessionDraft } = await import("../ui/src/relay/drafts.ts")

test("first prompt requires confirmed provider, model, reasoning and restricted tool list in the original room", async () => {
  const model = { provider: "local", modelId: "one", name: "Friendly" }
  const input = { model, roomId: "start", thinkingLevel: "high", askOnly: true, canSetTools: true, active: () => true }
  const ack = { set_model: { model }, set_thinking_level: { level: "high" }, set_active_tools: { tools: ["read"] } }
  const correct = { model: { provider: "local", modelId: "one" }, thinkingLevel: "high", askOnly: true }
  const calls = []
  const prepared = await prepareInitialPrompt({ ...input, run: async (command, args, room) => {
    calls.push(command)
    assert.equal(room, input.roomId)
    if (command === "set_model") assert.deepEqual(args, correct.model)
    return ack[command]
  } })
  assert.deepEqual(prepared, correct)
  assert.deepEqual(calls, ["set_model", "set_thinking_level", "set_active_tools"])
  for (const [fail, reply] of [
    ["set_model", { model: { ...model, provider: "unintended" } }],
    ["set_model", { model: { ...model, modelId: "different" } }],
    ["set_model", { ok: false, model }],
    ["set_thinking_level", { level: "off" }],
    ["set_active_tools", { tools: ["read", "write"] }],
  ]) {
    const seen = []
    await assert.rejects(prepareInitialPrompt({ ...input, run: async name => {
      seen.push(name)
      return name === fail ? reply : ack[name]
    } }))
    assert.equal(seen.at(-1), fail)
  }
  const legacy = []
  const verified = await prepareInitialPrompt({ ...input, run: async (cmd, _args, room) => {
    assert.equal(room, input.roomId)
    legacy.push(cmd)
    if (cmd === "get_state") return { model: { id: "one", provider: "local" }, thinkingLevel: "high" }
    if (cmd === "get_active_tools") return { tools: [] }
    return { ok: true }
  } })
  assert.deepEqual(verified, correct)
  assert.deepEqual(legacy, ["set_model", "get_state", "set_thinking_level", "get_state", "set_active_tools", "get_active_tools"])
})

test("selection, return to the same session, or newer text during any startup await invalidates the handoff", async () => {
  const model = { provider: "local", modelId: "one" }
  const commands = ["set_model", "get_state", "set_thinking_level", "get_state", "set_active_tools", "get_active_tools"]
  for (const change of ["switch", "edit"]) for (let at = 0; at < commands.length; at++) {
    const actions = createDraftActions()
    const ticket = actions.capture()
    const seen = []
    const result = await prepareInitialPrompt({
      roomId: "one", active: ticket.unchanged, model, thinkingLevel: "high", askOnly: true, canSetTools: true,
      run: async (command, _, room) => {
        assert.equal(room, "one")
        if (seen.length === at) {
          if (change === "switch") { actions.switched(); actions.switched() }
          else actions.edited()
        }
        seen.push(command)
        return command.startsWith("get_") ? { model, thinkingLevel: "high", tools: [] } : {}
      },
    })
    assert.equal(result, null)
    assert.deepEqual(seen, commands.slice(0, at + 1))
  }
})

test("new session recovery is scoped to tab, relay and account, restores text only and clears on sign out", () => {
  const map = new Map()
  const storage = { get: k => map.get(k) ?? null, remove: k => map.delete(k), set: (k,v) => { map.set(k,v); return true } }
  bindNewSessionDraft("relay-1", "member-a", storage)
  setNewSessionDraft("notes to keep")
  assert.equal(map.size, 0)
  keepStartingDraft(storage)
  assert.equal(map.size, 1)
  for (const [relay, account] of [["relay-2", "member-a"], ["relay-1", "member-b"]]) {
    bindNewSessionDraft(relay, account, storage)
    assert.equal(newSessionDraftOf(), "")
  }
  bindNewSessionDraft("relay-1", "member-a", storage)
  assert.equal(newSessionDraftOf(), "notes to keep")
  bindNewSessionDraft("", "", storage)
  assert.equal(map.size, 0)
  assert.equal(newSessionDraftOf(), "")
})

test("Ask only never allows a first message before the host has authorized and confirmed the tool set", async () => {
  const calls = []
  const initial = {
    roomId: "new-session", active: () => true, askOnly: true, model: { provider: "fixture", modelId: "one" },
    run: async command => {
      calls.push(command)
      if (command === "set_model") return { model: initial.model }
      if (command === "set_active_tools") throw Object.assign(new Error("denied"), { code: "admin_required" })
      throw new Error("unexpected command")
    },
  }
  const submit = async options => {
    const confirmed = await prepareInitialPrompt(options)
    if (confirmed) calls.push("prompt")
  }
  await assert.rejects(submit(initial), /Admin token required/)
  await assert.rejects(submit({ ...initial, canSetTools: false }), /Admin token required/)
  assert.deepEqual(calls, [])
  await assert.rejects(submit({ ...initial, canSetTools: true }), { code: "admin_required" })
  assert.deepEqual(calls, ["set_model", "set_active_tools"])
})

test("new-session launches and model selections retire together on a change of login even with an empty draft", async () => {
  const { newSessionSnapshot, updateNewSession, subscribeNewSession } = await import("../ui/src/relay/newSessionState.ts")
  const storage = { get: () => null, set: () => true, remove: () => true }
  bindNewSessionDraft("laptop", "owner", storage)
  const initial = newSessionSnapshot()
  const launch = { text: "Private", deviceId: "same", phase: "start" }
  updateNewSession({ deviceId: "same", folder: "/files", model: { provider: "local", modelId: "one" }, error: "earlier", starting: launch })
  const seen = []
  const detach = subscribeNewSession(() => seen.push([newSessionSnapshot(), newSessionDraftOf()]))
  try {
    bindNewSessionDraft("laptop", "owner", storage)
    assert.equal(newSessionSnapshot().starting, launch)
    assert.deepEqual(seen, [])
    bindNewSessionDraft("laptop", "another", storage)
    assert.deepEqual(seen, [[initial, ""]])
    setNewSessionDraft("Second account")
    updateNewSession({ folder: "/other", browsing: true })
    bindNewSessionDraft("another-relay", "another", storage)
    assert.deepEqual(seen.at(-1), [initial, ""])
    updateNewSession({ deviceId: "same", folder: "/project" })
    bindNewSessionDraft("", "", storage)
    assert.deepEqual(newSessionSnapshot(), initial)
  } finally {
    detach()
    bindNewSessionDraft("", "", storage)
  }
})

test("layout changes preserve the new-session visit and real navigation cancels one active request", async () => {
  const { attachNewSessionView, newSessionSnapshot, updateNewSession } = await import("../ui/src/relay/newSessionState.ts")
  const cancellations = []
  const cancel = id => cancellations.push(id)
  const desktop = attachNewSessionView(cancel)
  const initial = newSessionSnapshot()
  updateNewSession({ deviceId: "desk", auto: { deviceId: "desk", folder: "/example" }, starting: { deviceId: "desk" } })
  const pending = newSessionSnapshot()
  desktop()
  const phone = attachNewSessionView(cancel)
  await Promise.resolve()
  assert.equal(newSessionSnapshot(), pending)
  assert.deepEqual(cancellations, [])
  phone()
  phone()
  await Promise.resolve()
  assert.deepEqual(cancellations, ["desk"])
  assert.deepEqual(newSessionSnapshot(), initial)
})
