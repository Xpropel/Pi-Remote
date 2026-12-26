// S4 round 5: new-session flow (running-session hint for selected directory, phone folder browser registered as a sheet,
// frozen preselection on page entry, HMR preserves selection) and polish (display-options settings keycap,
// folder-browser initial focus, regenerate dialog copy, phone status row avoids repeating device name).
// Pure functions run directly; wiring is checked against source.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { hasRunningRoom, recentFoldersOf } from "../ui/src/pi/model/newSession.ts"
import { PI_SHORTCUT_KEYS, piPlatformOf } from "../ui/src/pi/model/shortcuts.ts"
import { regenerateTargetOf } from "../ui/src/components/pi/composer/regenerateTarget.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
const between = (src, from, to) => {
  const at = src.indexOf(from)
  assert.ok(at >= 0, `not found: ${from}`)
  return src.slice(at, to ? src.indexOf(to, at) : undefined)
}

describe("new session: warn when selected folder already has a running session", () => {
  const room = (cwd, online = true, deviceId = "pc") => ({ id: "r", cwd, online, deviceId })
  test("matching rule = hasRunningRoom (same rule as attach findOnline / already_running)", () => {
    assert.equal(hasRunningRoom([room("D:\\pi-e2e\\s4\\r5")], "pc", "d:/pi-e2e/s4/r5/"), true)
    assert.equal(hasRunningRoom([room("D:\\pi-e2e\\s4\\r5", false)], "pc", "D:\\pi-e2e\\s4\\r5"), false)
    assert.equal(hasRunningRoom([room("D:\\pi-e2e\\s4")], "pc", "D:\\pi-e2e\\s4\\r5"), false, "session in parent directory does not count")
  })
  test("NewComposer: online device + selected folder has online room -> role=status hint below input; starting/error/offline take precedence", () => {
    const src = code(read("pi/containers/NewSessionContainer.tsx"))
    assert.match(src, /import \{[^}]*\brunningRoomOf\b[^}]*\} from "@\/pi\/model\/newSession"/)
    assert.match(src, /const runningRoom = !isStatic && !starting && !state\.error && device\?\.online && folder \? runningRoomOf\(liveRooms, device\.id, folder\) : null/)
    const notes = between(src, "let note: ReactNode = null", "const pickSuggestion")
    assert.ok(notes.indexOf("if (starting)") < notes.indexOf("} else if (state.error)"))
    assert.ok(notes.indexOf("} else if (device && !device.online)") < notes.indexOf("} else if (runningRoom)"))
    assert.match(notes, /<span role="status">\{t\("A session is already open here\. Your text will be kept as a draft in that session\."\)\}<\/span>/)
    assert.match(src, /const below = runningRoom && pills \? <div className="flex min-w-0 flex-col gap-3">\{note\}\{pills\}<\/div> : \(note \?\? pills\)/, "desktop hint and suggestion pills stay stacked together")
  })
  test("synthetic room of a clicked unloaded session does not count as running: hint and preselection use liveRooms without it", () => {
    const lazy = read("relay/lazySession.ts")
    assert.match(between(lazy, "export function lazyRoomFromRow(", "\n}\n"), /online: true,/, "precondition: synthetic room online = device online")
    const sel = between(code(read("pi/containers/NewSessionContainer.tsx")), "function useSelection(", "\n}\n")
    assert.match(between(lazy, "export function lazyRoomFromRow(", "\n}\n"), /previewOnly: true,/)
    assert.match(sel, /relay\.rooms\.filter\(room => !room\.previewOnly\)/, "a real process on a different computer can use the same ID")
    assert.match(sel, /rooms: liveRooms, sessionsByDevice/)
    assert.doesNotMatch(sel, /rooms: relay\.rooms/)
  })
  test("recentFoldersOf deduplicates by device platform: Windows treats D:/x and D:\\x as the same folder; Linux is case-sensitive", () => {
    const win = { projects: [], browseRoots: ["D:\\"], platform: "win32" }
    const at = (cwd, updatedAt) => ({ cwd, updatedAt })
    const sessions = [at("D:/pi-e2e/s2", 9), at("D:\\pi-e2e\\s3\\c", 8), at("D:/pi-e2e/s2", 7), at("d:\\PI-E2E\\s2\\", 6), at("D:\\pi-e2e\\s6\\r3", 5), at("D:\\pi-e2e\\s4\\r5", 4), at("D:\\pi-e2e\\s4", 3)]
    assert.deepEqual(recentFoldersOf(sessions, win), ["D:/pi-e2e/s2", "D:\\pi-e2e\\s3\\c", "D:\\pi-e2e\\s6\\r3", "D:\\pi-e2e\\s4\\r5", "D:\\pi-e2e\\s4"])
    const linux = { projects: [], browseRoots: ["/home/a"], platform: "linux" }
    assert.deepEqual(recentFoldersOf([at("/home/a/Proj", 2), at("/home/a/proj", 1), at("/home/a/Proj/", 0)], linux), ["/home/a/Proj", "/home/a/proj"])
  })
})

describe("phone folder browser: registered as a sheet layer so system back closes only it", () => {
  test("cShared: new sheet id c:new-browse", () => {
    assert.match(code(read("pi/containers/cShared.ts")), /newBrowse: "c:new-browse",/)
  })
  test("NewSheets: browser renders from ui.sheet (no longer module store browsing); cancel returns to folder sheet, pick closes sheet", () => {
    const src = code(read("pi/containers/NewSessionContainer.tsx"))
    const sheets = between(src, "function NewSheets(", "export function NewSessionContainer(")
    assert.doesNotMatch(sheets, /state\.browsing/)
    assert.match(sheets, /if \(id === C_IDS\.newBrowse && device\) \{/)
    assert.match(sheets, /const closeBrowser = \(open: boolean\) => \{\s*if \(!open\) act\.openSheet\(\{ id: C_IDS\.newFolder \}\)\s*\}/)
    assert.match(sheets, /onPick=\{\(path\) => \{\s*setStore\(\{ folder: path, error: null \}\)\s*close\(\)\s*\}\}/)
    assert.match(sheets, /returnFocus=\{byCwId\("pi-new-folder"\)\}/)
  })
  test("Open folder switches to browser sheet: skips the immediate host close call from PiFolderPicker", () => {
    const picker = code(read("components/pi/composer/PiFolderPicker.tsx"))
    assert.match(picker, /const browse = \(\) => \{\s*onBrowse\?\.\(\)\s*close\?\.\(\)\s*\}/, "precondition: onBrowse before close")
    const sheets = between(code(read("pi/containers/NewSessionContainer.tsx")), "function NewSheets(", "export function NewSessionContainer(")
    assert.match(sheets, /const closeFolder = \(\) => \{\s*if \(keepSheet\.current\) keepSheet\.current = false\s*else close\(\)\s*\}/)
    assert.match(sheets, /const openBrowser = \(\) => \{\s*keepSheet\.current = true\s*act\.openSheet\(\{ id: C_IDS\.newBrowse \}\)\s*queueMicrotask\(/)
    assert.match(sheets, /<SheetHost close=\{closeFolder\}>/)
    assert.match(sheets, /onBrowse=\{openBrowser\}/)
  })
  test("phone nav tracks ui.sheet: when open, phoneLayersOf adds sheet layer and closeTopOverlay calls act.closeSheet()", () => {
    const nav = code(read("pi/hooks/usePiPhoneNav.ts"))
    assert.match(nav, /phoneLayersOf\(\{ page, paletteOpen: ui\.paletteOpen, sheet: ui\.sheet != null \}\)/)
    assert.match(nav, /if \(top === "sheet"\) act\.closeSheet\(\)/)
  })
})

describe("new session: freeze preselection on entry and preserve selection across HMR", () => {
  const src = code(read("pi/containers/NewSessionContainer.tsx"))
  test("useSelection: manual > frozen auto > live provisional; release frozen folder once proven missing", () => {
    const sel = between(src, "function useSelection(", "\n}\n")
    assert.match(sel, /state\.deviceId \?\? auto\?\.deviceId \?\? provisional\.deviceId/)
    assert.match(sel, /state\.folder \?\? auto\?\.folder \?\? provisional\.folder/)
    assert.match(sel, /const autoFolder = auto\?\.folder && !missing\.has\(auto\.folder\) \? auto\.folder : null/)
  })
  test("NewComposer: freeze once session list arrives; clear on unmount (along with desktop browser flag)", () => {
    const comp = between(src, "function NewComposer(", "function NewSheets(")
    assert.match(comp, /const sessionsKnown = !!device && relay\.sessionsByDevice\[device\.id\] !== undefined/)
    assert.match(comp, /if \(isStatic \|\| state\.deviceId \|\| state\.folder \|\| !device \|\| !sessionsKnown\) return/)
    assert.match(comp, /setStore\(\{ auto: \{ deviceId: device\.id, folder \} \}\)/)
    assert.match(comp, /return \(\) => setStore\(\{ auto: null, browsing: false \}\)/)
  })
  test("module store persists in import.meta.hot.data so HMR preserves selection (no hot in production build)", () => {
    assert.match(src, /\.\.\.\(import\.meta\.hot\?\.data\.newSession as Partial<NewState> \| undefined\)/)
    assert.match(src, /if \(import\.meta\.hot\) import\.meta\.hot\.data\.newSession = store/)
  })
})

describe("polish", () => {
  test("Display options 'All settings...' keycap uses PI_SHORTCUT_KEYS: Ctrl+, on Windows/Linux, mac in static gallery", () => {
    assert.equal(PI_SHORTCUT_KEYS.settings[piPlatformOf({ platform: "Win32" })], "Ctrl+,")
    assert.equal(PI_SHORTCUT_KEYS.settings[piPlatformOf({ platform: "MacIntel" })], "⌘,")
    const src = code(read("components/pi/composer/PiDisplayOptions.tsx"))
    assert.match(src, /const settingsKeys = PI_SHORTCUT_KEYS\.settings\[isStatic \? "mac" : piPlatformOf\(typeof navigator === "undefined" \? null : navigator\)\]/)
    assert.match(src, /shortcut=\{phone \? undefined : settingsKeys\}/)
    assert.doesNotMatch(src, /"⌘,"/)
  })
  test("folder browser: initial focus lands in list container (data-pi-autofocus), not hidden-folders switch; moves to first subfolder after load", () => {
    const src = code(read("components/pi/composer/PiFolderBrowser.tsx"))
    const list = between(src, "ref={listRef}", ">")
    assert.match(list, /role="group"/)
    assert.match(list, /tabIndex=\{isStatic \? undefined : -1\}/)
    assert.match(list, /data-pi-autofocus=\{isStatic \? undefined : ""\}/)
    assert.ok(src.indexOf("ref={listRef}") < src.indexOf("<PiDialogStatus"), "list container wraps loading status")
    assert.match(src, /active === listRef\.current/)
    assert.doesNotMatch(src, /getAttribute\("role"\) === "switch"/)
    assert.match(src, /root\.querySelector\('\[role="option"\]'\)/)
  })
  test("regenerate dialog copy is honest: resends previous message text and keeps original answer (cmdRegenerate resends instead of replacing)", () => {
    const src = read("components/pi/composer/PiRegenerateDialog.tsx")
    assert.match(src, /Resend the text of the previous message\. pi will generate another response afterward; the original response will remain in the conversation\./)
    assert.doesNotMatch(src, /replace the previous|discard the previous/i)
    const ext = fs.readFileSync(new URL("../extension/pi-remote-sync.ts", import.meta.url), "utf8")
    assert.match(between(ext, "async cmdRegenerate(args) {", "\n  }\n"), /this\.deliverText\(text, "steer"\)/)
  })
  test("regenerateTargetOf quotes the last delivered user message (skips failed/sending/queued); image-only yields empty text", () => {
    const user = (text, extra = {}) => ({ kind: "user", key: text, text, images: [], ...extra })
    const reply = { kind: "assistant", key: "a", blocks: [] }
    assert.deepEqual(regenerateTargetOf([user("First"), reply, user(" Second \n"), reply]), { text: "Second", images: 0 })
    assert.deepEqual(
      regenerateTargetOf([user("Delivered"), reply, user("Failed", { failed: "Send failed" }), user("Sending", { status: "sending" }), user("Awaiting", { status: "awaiting" }), user("Queued view", { queued: true })]),
      { text: "Delivered", images: 0 },
    )
    assert.deepEqual(regenerateTargetOf([user("", { images: [{}, {}] }), reply]), { text: "", images: 2 })
    assert.equal(regenerateTargetOf([reply]), null)
  })
  test("regenerate dialog wiring: quotes text only when runnable; image-only disables confirm with reason; images note explains text-only resend", () => {
    const dialog = code(read("components/pi/composer/PiRegenerateDialog.tsx"))
    assert.match(dialog, /const noText = !!resend && !resend\.text/)
    assert.match(dialog, /disabled=\{busy \|\| !!offline \|\| noText\}/)
    assert.match(dialog, /\{resend\?\.text && \(\s*<blockquote[^>]*data-slot="pi-regenerate-quote"[\s\S]*?\{resend\.text\}\s*<\/blockquote>/)
    assert.match(dialog, /\{noText && <PiDialogNote variant=\{v\}>\{t\("The previous message contains only an image, with no text to resend\."\)\}<\/PiDialogNote>\}/)
    assert.match(dialog, /resend\.images > 0 && <PiDialogNote variant=\{v\}>\{t\("Images in this message won't be resent; only the text will be sent\."\)\}<\/PiDialogNote>/)
    const dialogs = code(read("pi/containers/DialogsContainer.tsx"))
    assert.match(dialogs, /<PiRegenerateDialog \{\.\.\.common\} resend=\{offline \? null : regenerateTargetOf\(relay\.transcript\.items\)\} \/>/)
    const clone = dialogs.match(/<PiCloneDialog\b[\s\S]*?\/>/)?.[0]
    assert.ok(clone)
    assert.doesNotMatch(clone, /resend=|regenerateTargetOf\(/, "only Regenerate quotes the last question")
  })
  test("phone status row omits duplicate device name and top bar keeps only session title; static gallery unchanged", () => {
    const src = code(read("pi/containers/ComposerContainer.tsx"))
    assert.match(src, /const status = phone && !isStatic && view\.status\.device \? \{ \.\.\.view\.status, device: undefined \} : view\.status/)
    assert.match(src, /status=\{status\}/)
    const phoneApp = code(read("pi/containers/PhoneApp.tsx"))
    assert.equal(/sessionSubtitle=/.test(phoneApp), false, "phone session header hides device name")
    assert.equal(/sessionAttentionCount=/.test(phoneApp), false, "phone session header hides unread attention count badge")
  })
})
