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
    const setModelAt = flowBody.indexOf('"set_model"')
    const sendTextAt = flowBody.indexOf("relay.sendText(promptText)")
    assert.ok(setModelAt > 0 && sendTextAt > setModelAt, "after new room is ready, set_model must run before sendText")
    assert.match(src, /const defaultModelName = useDeviceDefaultModelName\(relay, device\?\.id \?\? null\) \?\? EMPTY_MODEL_FALLBACK/)
    assert.match(src, /modelMenu=\{/)
    assert.match(src, /id === C_IDS\.newModel/)
  })

  test("useDeviceDefaultModelName and useDeviceModelData: both send only read-only get_available_models", () => {
    const shared = read("pi/containers/cShared.ts")
    const defBody = code(fnBody(shared, "export function useDeviceDefaultModelName("))
    assert.match(defBody, /currentRoomDeviceId\((?:relay|cur)\) === deviceId && commandsReady\((?:relay|cur)\)/)
    assert.match(defBody, /runDeviceCommand/)
    assert.match(defBody, /mode !== "off" \? "get_available_models" : null/)
    assert.deepEqual(defBody.match(/"[a-z]+_[a-z_]+"/g), ['"get_available_models"'], "only this command should be sent")
    assert.doesNotMatch(defBody, /set_model|set_thinking_level/)
    assert.match(defBody, /return name \? modelPillName\(\{ model: name \}\) : null/)

    const dataBody = code(fnBody(shared, "export function useDeviceModelData("))
    assert.match(dataBody, /open && mode !== "off" \? "get_available_models" : null/)
    assert.doesNotMatch(dataBody, /set_model|set_thinking_level/)
    assert.match(shared, /newModel:\s*"c:new-model"/)
  })

  test("PiEmptyComposer: interactive model selector works (desktop menu / phone sheet); static state remains read-only with no boilerplate", () => {
    const src = code(read("components/pi/composer/PiEmptyComposer.tsx"))
    assert.match(src, /withMenu\(\s*"model"/)
    assert.match(src, /sheetClick\("model"/)
    assert.match(src, /<TextSelector[\s\S]*?data-cw-id="pi-new-model"/)
    assert.match(src, /<div data-cw-id="pi-new-model"/)
    assert.match(src, /export const EMPTY_MODEL_FALLBACK = t\("Device default model"\)/)
    assert.match(src, /export const EMPTY_MODEL_NOTE = ""/)
    assert.doesNotMatch(src, /You can switch in the composer after starting/)
  })
})
