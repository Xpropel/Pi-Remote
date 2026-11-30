// 模型菜单 Auto 已整体移除（2026-11-13 用户裁决：「我们就没有 auto 模型」）：
// 菜单只剩搜索 + 已配置模型列表，输入框旁的按钮永远写当前实际模型名；
// 原 pi-model-auto.test.mjs 的 Auto 规则与接线断言随 Auto 一起删除，本文件只留两组：
// 1. 「没有 Auto 了」的回归钉（菜单 / 容器 / 存储层都不许再出现 Auto）；
// 2. 从 pi-model-auto.test.mjs 搬来的新会话页一组——新会话页只读显示设备默认模型，
//    那是另一回事（不是 Auto 行），行为不变、断言原样保留。
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

describe("模型菜单不再有 Auto", () => {
  test("PiModelMenu：没有 Auto 行、没有 Auto 开关、props 不再收 defaultModel / auto / onAutoChange", () => {
    const src = read("components/pi/composer/PiModelMenu.tsx")
    assert.doesNotMatch(src, /pi-model-auto/)
    assert.doesNotMatch(src, /ModelAutoRow|modelAutoOn|autoOn|showAuto/)
    assert.doesNotMatch(src, /Auto：使用设备默认模型/)
    assert.doesNotMatch(src, /defaultModel\?|auto\?:|onAutoChange\?:/)
  })

  test("Auto 规则模块已删除，容器与共享层不再有 Auto 接线与存储", () => {
    assert.equal(fs.existsSync(new URL("../ui/src/components/pi/composer/modelAuto.ts", import.meta.url)), false)
    const container = read("pi/containers/ComposerContainer.tsx")
    assert.doesNotMatch(container, /useModelAuto|modelAuto|onAutoChange/)
    assert.doesNotMatch(container, /name: "Auto"/)
    const shared = read("pi/containers/cShared.ts")
    assert.doesNotMatch(shared, /useModelAuto|MODEL_AUTO|modelAuto/)
  })

  test("输入框旁的模型按钮永远显示当前实际模型（modelPillOf），不写 Auto", () => {
    const src = read("pi/containers/ComposerContainer.tsx")
    assert.match(src, /model=\{modelPillOf\(relay\)\}/)
  })
})

describe("新会话页的模型：本地暂选目标模型，创建新房间后再应用，绝不改动已有房间", () => {
  const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  const fnBody = (src, head) => {
    const at = src.indexOf(head)
    assert.ok(at >= 0, `找不到 ${head}`)
    const next = src.slice(at + head.length).search(/\n(?:export )?(?:function|const) /)
    return next < 0 ? src.slice(at) : src.slice(at, at + head.length + next)
  }

  test("NewSessionContainer：NewModelMenu 只更新本地 store，不调用 set_model / set_thinking_level；新房间就绪后发首条消息前才应用", () => {
    const src = code(read("pi/containers/NewSessionContainer.tsx"))
    assert.doesNotMatch(src, /useModelAuto|useModelActions|ModelMenuContent/, "新会话页不得引入 Auto 或直改已有房间的 useModelActions")
    const menuBody = fnBody(src, "function NewModelMenu(")
    assert.doesNotMatch(menuBody, /set_model|set_thinking_level/, "点选新会话模型时绝不能向已有房间发切换命令")
    assert.match(menuBody, /useDeviceModelData\(/)
    assert.match(menuBody, /setStore\(\{/)
    const flowBody = fnBody(src, "function useStartFlow(")
    const setModelAt = flowBody.indexOf('"set_model"')
    const sendTextAt = flowBody.indexOf("relay.sendText(promptText)")
    assert.ok(setModelAt > 0 && sendTextAt > setModelAt, "新房间就绪后必须先 set_model 再 sendText")
    assert.match(src, /const defaultModelName = useDeviceDefaultModelName\(relay, device\?\.id \?\? null\) \?\? EMPTY_MODEL_FALLBACK/)
    assert.match(src, /modelMenu=\{/)
    assert.match(src, /id === C_IDS\.newModel/)
  })

  test("useDeviceDefaultModelName 与 useDeviceModelData：均只发只读 get_available_models", () => {
    const shared = read("pi/containers/cShared.ts")
    const defBody = code(fnBody(shared, "export function useDeviceDefaultModelName("))
    assert.match(defBody, /currentRoomDeviceId\((?:relay|cur)\) === deviceId && commandsReady\((?:relay|cur)\)/)
    assert.match(defBody, /runDeviceCommand/)
    assert.match(defBody, /mode !== "off" \? "get_available_models" : null/)
    assert.deepEqual(defBody.match(/"[a-z]+_[a-z_]+"/g), ['"get_available_models"'], "只有这一条命令")
    assert.doesNotMatch(defBody, /set_model|set_thinking_level/)
    assert.match(defBody, /return name \? modelPillName\(\{ model: name \}\) : null/)

    const dataBody = code(fnBody(shared, "export function useDeviceModelData("))
    assert.match(dataBody, /open && mode !== "off" \? "get_available_models" : null/)
    assert.doesNotMatch(dataBody, /set_model|set_thinking_level/)
    assert.match(shared, /newModel:\s*"c:new-model"/)
  })

  test("PiEmptyComposer：可交互时支持点击选择模型（桌面菜单 / 手机 sheet），静态态保持只读文字且无废话", () => {
    const src = code(read("components/pi/composer/PiEmptyComposer.tsx"))
    assert.match(src, /withMenu\(\s*"model"/)
    assert.match(src, /sheetClick\("model"/)
    assert.match(src, /<TextSelector[\s\S]*?data-cw-id="pi-new-model"/)
    assert.match(src, /<div data-cw-id="pi-new-model"/)
    assert.match(src, /export const EMPTY_MODEL_FALLBACK = "设备默认模型"/)
    assert.match(src, /export const EMPTY_MODEL_NOTE = ""/)
    assert.doesNotMatch(src, /开始后可在输入框里切换/)
  })
})
