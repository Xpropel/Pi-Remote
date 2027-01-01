// Source contract checks for P4 lane a (session menu, session rows, title search, "More N", rename / delete / pairing dialogs) (R2/p4-lanes.md §1, §2, §6 lane a).
// Interactive behavior itself (menu open/close, focus management, Esc, long-press, search) is verified on #/play by R2/tools/ui-interact.mjs interact-cases/p4-a.mjs.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip /* *\/ and // comments */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
/** Slice from start marker to before end marker (slice first, then strip comments) */
function section(file, start, end) {
  const raw = read(file)
  const i = raw.indexOf(start)
  const j = end ? raw.indexOf(end, i + start.length) : raw.length
  assert.ok(i >= 0 && j > i, `${file}: ${start} … ${end}`)
  return code(raw.slice(i, j))
}

const MENU = "ui/src/components/pi/shell/PiSessionMenu.tsx"
const SIDEBAR = "ui/src/components/pi/shared/PiSidebar.tsx"
const PLAY_A = "ui/src/pi/dev/play/a.tsx"

describe("P4 lane a: session menu (PiSessionMenu)", () => {
  test("menu content: accepts PiOverlayControl static prop, spreads usePiMenuSurface() on MenuSurface, rows use onSelect", () => {
    const src = code(read(MENU))
    assert.match(src, /export interface PiSessionMenuProps extends Pick<PiOverlayControl, "static">/)
    assert.match(src, /const isStatic = usePiStatic\(staticProp\)/)
    assert.match(src, /const context = usePiMenuSurface\(\)/)
    // Static mode always uses static surface (gallery screenshots unaffected by outer PiMenu)
    assert.match(src, /const surface = isStatic \? undefined : context/)
    assert.match(src, /<MenuSurface\s+\{\.\.\.surface\}/)
    assert.match(src, /onSelect=\{onSelect && \(\(\) => onSelect\(item\.key\)\)\}/)
    // All ten menu items invoke callback (data-pi-menu-item and onSelect share the same keys)
    for (const key of ["open", "rename", "fork", "clone", "export", "tab", "tree", "compact", "copy-id", "delete"]) assert.match(src, new RegExp(`key: "${key}"`), key)
  })

  test("inside phone sheet (static interactive surface): first enabled item enters Tab order; Up/Down/Home/End/Enter/Space handled by onSheetMenuKeyDown", () => {
    const src = code(read(MENU))
    assert.match(src, /const keyboard = !isStatic && context\.kind === "static"/)
    assert.match(src, /onKeyDown=\{keyboard \? onSheetMenuKeyDown : undefined\}/)
    assert.match(src, /item\.key === firstEnabled \? \{ tabIndex: 0 \} : \{\}/)
    const keys = code(read("ui/src/components/pi/shared/sheetMenuKeys.ts"))
    assert.match(keys, /export function onSheetMenuKeyDown/)
    assert.match(code(read("ui/src/pi/containers/PhoneApp.tsx")), /onKeyDown=\{isStatic \? undefined : onSheetMenuKeyDown\}/)
    for (const k of ['"ArrowDown"', '"ArrowUp"', '"Home"', '"End"', '"Enter"', '" "']) assert.ok(keys.includes(k), k)
    assert.match(keys, /event\.preventDefault\(\)/)
  })

  test("gallery screen session-menu passes static to both PiSessionMenu instances", () => {
    const src = code(read("ui/src/pi/dev/screens/a/session-menu.tsx"))
    const uses = [...src.matchAll(/<PiSessionMenu\b[^>]*>/g)].map((m) => m[0])
    assert.equal(uses.length, 2)
    for (const tag of uses) assert.match(tag, /\sstatic\b/, tag)
  })
})

describe("P4 lane a: session row and sidebar (PiSidebar)", () => {
  test("PiSessionRow: interactive uses PiMenu context on right-click and dropdown on trailing ...; static passes events through", () => {
    const row = section(SIDEBAR, "export function PiSessionRow(", "/* ======================= Account Footer")
    assert.match(row, /const isStatic = usePiStatic\(staticProp\)/)
    assert.match(row, /const withMenu = !isStatic && !phone && menu != null/)
    assert.match(row, /<PiMenu kind="dropdown" trigger=\{dots\}[^>]*onOpenChange=\{onDotsOpenChange\}>/)
    // Keep ... visible on dropdown close (Radix restores focus in setTimeout), then collapse once focus leaves row
    assert.match(row, /const onDotsOpenChange = \(open: boolean\) => \{[\s\S]*?setKeyFocus\(true\)[\s\S]*?settle\(/)
    assert.match(row, /<PiMenu kind="context" trigger=\{rowEl\} onOpenChange=\{setContextOpen\}>/)
    assert.match(row, /const handlers = isStatic\s*\?\s*\{ onClick, onKeyDown, onFocus, onBlur, onContextMenu, onPointerDown, onPointerMove, onPointerUp, onPointerCancel \}/)
    // Keep ... visible while menu is open and selected highlight on context target; keyboard focus also reveals ...
    assert.match(row, /const hover = !phone && \(hovered \|\| forced === "hover" \|\| \(!isStatic && \(keyFocus \|\| dotsOpen\)\)\)/)
    assert.match(row, /const context = forced === "context" \|\| \(withMenu && contextOpen\)/)
    // Enter / Space only handles the row itself (dropdown owns ...)
    assert.match(row, /event\.target !== event\.currentTarget/)
  })

  test("phone long press: 500ms touch timer (mouse uses contextmenu), swallows follow-up mousedown/mouseup/click after opening sheet", () => {
    const lp = section(SIDEBAR, "const LONG_PRESS_MS", "function Highlighted")
    assert.match(lp, /const LONG_PRESS_MS = 500/)
    assert.match(lp, /event\.pointerType === "mouse"\) return/)
    assert.match(lp, /const GHOST_EVENTS = \["mousedown", "mouseup", "click"\] as const/)
    assert.match(lp, /window\.addEventListener\(type, block, true\)/)
    assert.match(lp, /if \(fired\.current\) \{\s*fired\.current = false\s*swallowNextClick\(\)/)
  })

  test("session row accessible name joins title, marker label, and trailing time (leading marker and trailing time are aria-hidden)", () => {
    const name = section(SIDEBAR, "function piSessionRowName", "/** Whether focus came from keyboard")
    assert.match(name, /row\.trailingText \?\? row\.timeLabel/)
    assert.match(name, /join\(__piT\(", "\)\)/)
    const row = section(SIDEBAR, "export function PiSessionRow(", "/* ======================= Account Footer")
    assert.match(row, /aria-label=\{piSessionRowName\(row\)\}/)
  })

  test("PiSidebar: row callbacks passed only when interactive; data-pi-row-key disambiguates the same session under Needs Attention", () => {
    const groups = section(SIDEBAR, "function SidebarGroups(", "const KBD_TEXT_3")
    assert.match(groups, /\.\.\.\(isStatic\s*\?\s*\{\}\s*:\s*\{\s*"data-pi-row-key": target,/)
    assert.match(groups, /menu: rowMenu\?\.\(row, target\)/)
    assert.match(groups, /onLongPress: onRowLongPress && \(\(\) => onRowLongPress\(row, target\)\)/)
    const sidebar = section(SIDEBAR, "export function PiSidebar(", null)
    assert.match(sidebar, /const isStatic = usePiStatic\(staticProp\)/)
  })

  test("\"More N\" / \"Collapse\" share one toggle: onToggleMore(group.key), aria-expanded false / true", () => {
    const groups = section(SIDEBAR, "function SidebarGroups(", "const KBD_TEXT_3")
    const more = groups.slice(groups.indexOf("label={tpl`More ${group.more}`}") - 200, groups.indexOf("label={tpl`More ${group.more}`}") + 300)
    assert.match(more, /aria-expanded=\{false\}/)
    assert.match(more, /onClick=\{toggle\(group\.key\)\}/)
    const fold = groups.slice(groups.indexOf('label={__piT("Collapse")}') - 200, groups.indexOf('label={__piT("Collapse")}') + 200)
    assert.match(fold, /aria-expanded\b/)
    assert.match(fold, /onClick=\{toggle\(group\.key\)\}/)
    assert.equal((groups.match(/key="more-toggle"/g) ?? []).length, 2)
    assert.match(groups, /const toggle = \(groupKey: string\) => \(!isStatic && onToggleMore \? \(\) => onToggleMore\(groupKey\) : undefined\)/)
  })

  test("search row: data-pi-nav=\"search\" still has no kbd (Cmd+K opens command palette only, D-01)", () => {
    const src = code(read(SIDEBAR))
    const tag = src.match(/<SidebarNavRow data-pi-nav="search"[^>]*\/>/)
    assert.ok(tag, "search row")
    assert.doesNotMatch(tag[0], /\bkbd=/)
  })

  test("layering: lane-a files do not use raw numeric z-index; expanded hit areas use --cw-pi-z-raised (R2/p4-lanes.md §2)", () => {
    const files = [SIDEBAR, ...fs.readdirSync(path.join(ROOT, "ui/src/components/pi/shell")).filter((f) => f.endsWith(".tsx")).map((f) => `ui/src/components/pi/shell/${f}`), PLAY_A]
    for (const file of files) assert.doesNotMatch(code(read(file)), /\bz-(?:\d+|\[\d+\])(?![\w-])/, file)
    assert.equal((code(read(SIDEBAR)).match(/z-\(--cw-pi-z-raised\)/g) ?? []).length, 3)
  })
})

describe("P4 lane a: search field, pairing, #/play dialogs", () => {
  test("ASearchField: controlled when interactive, Esc exits search (preventDefault), clear keeps focus in input; static stays defaultValue", () => {
    const field = section("ui/src/components/pi/shell/parts.tsx", "export function ASearchField(", "export interface AAnchoredProps")
    assert.match(field, /const live = !isStatic && onValueChange != null/)
    assert.match(field, /:\s*\{ defaultValue: value \}/)
    assert.match(field, /event\.key !== "Escape"/)
    assert.match(field, /event\.preventDefault\(\)\s*onEscape\(\)/)
    assert.match(field, /inputRef\.current\?\.focus\(\)/)
  })

  test("PiDevicePairing: command platform tabs switchable via onCommandPlatformChange; PaneTabBar has no callback when omitted", () => {
    const src = code(read("ui/src/components/pi/shell/PiDevicePairing.tsx"))
    assert.match(src, /onSelectedIdChange=\{onCommandPlatformChange && \(/)
  })

  test("#/play lane-a dialogs: rename focuses input and Enter saves; delete is danger with Cancel marked data-pi-autofocus; focus returns to remembered row", () => {
    const rename = section(PLAY_A, "function RenameDialog(", "/** Delete confirmation")
    assert.match(rename, /<PiDialog\b/)
    assert.match(rename, /returnFocus=\{returnToTarget\}/)
    assert.match(rename, /disabled=\{!next\}/)
    assert.match(rename, /event\.key !== "Enter" \|\| event\.nativeEvent\.isComposing/)
    const del = section(PLAY_A, "function DeleteDialog(", "/** Devices & pairing")
    assert.match(del, /<PiDialog\s+title="Delete session"\s+danger\b/)
    assert.match(del, /returnFocus=\{returnToTarget\}/)
    assert.match(del, /data-pi-autofocus=""[^>]*>\s*Cancel/)
    const play = code(read(PLAY_A))
    for (const id of ["A_SHEET_SESSION_INFO", "A_SESSION_MENU", "A_RENAME", "A_DELETE", "A_PAIRING"]) assert.match(play, new RegExp(`export const ${id} = "a:`), id)
  })

  test("presets-a: lane-a initial states use known ids, and sheet/dialog use lane-a constants", () => {
    const src = code(read("ui/src/pi/dev/play/presets-a.ts"))
    for (const id of ["session-search", "session-menu", "session-info", "device-pairing"]) assert.match(src, new RegExp(`"${id}":`), id)
    assert.match(src, /sheet: A_SESSION_MENU/)
    assert.match(src, /dialog: A_PAIRING, sheet: A_PAIRING/)
  })
})
